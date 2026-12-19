-- 015: Un mismo servicio no se repite para el paciente el mismo día, y el
-- Super Admin puede eliminar un servicio realizado.
--
--   * servicios_realizados_no_repetido: al registrar, o al cambiar el servicio o
--     la fecha, rechaza el mismo servicio (servicio_id igual) para el mismo
--     paciente en la misma fecha si ya hay uno vigente (registrado). Los anulados
--     y "Otros" sin servicio no cuentan. Es un trigger y no un índice único para
--     no invalidar registros antiguos que ya estuvieran repetidos; la
--     unificación de pacientes solo cambia paciente_id y no lo dispara.
--   * app_eliminar_servicio_realizado(id): borrado físico, solo Super Admin de la
--     misma organización. Borra el servicio y su historial y devuelve una copia
--     completa (con el historial), que la API guarda en auditoría (inmutable).
--     Las guardas de no borrado se desactivan solo dentro de su transacción.

CREATE FUNCTION servicios_realizados_no_repetido() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_nombre text;
BEGIN
  IF NEW.servicio_id IS NULL OR NEW.estado <> 'registrado' THEN
    RETURN NEW;
  END IF;
  -- Serializa los registros del mismo paciente para que dos a la vez no se cuelen.
  PERFORM pg_advisory_xact_lock(hashtext('servicios_realizados:' || NEW.paciente_id::text));
  IF EXISTS (
    SELECT 1 FROM servicios_realizados
    WHERE paciente_id = NEW.paciente_id AND servicio_id = NEW.servicio_id AND fecha = NEW.fecha
      AND estado = 'registrado' AND id <> NEW.id
  ) THEN
    SELECT nombre INTO v_nombre FROM servicios WHERE id = NEW.servicio_id;
    RAISE EXCEPTION 'El paciente ya tiene registrado "%" el %. No se puede registrar el mismo servicio dos veces el mismo día.',
      v_nombre, to_char(NEW.fecha, 'DD/MM/YYYY') USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER servicios_realizados_no_repetido BEFORE INSERT OR UPDATE OF servicio_id, fecha
  ON servicios_realizados FOR EACH ROW EXECUTE FUNCTION servicios_realizados_no_repetido();

CREATE FUNCTION app_eliminar_servicio_realizado(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_org uuid := app_current_org_id();
  v_sr servicios_realizados;
  v_historial jsonb;
BEGIN
  IF v_org IS NULL OR coalesce(app_current_role(), '') <> 'Super Admin' THEN
    RAISE EXCEPTION 'No autorizado' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_sr FROM servicios_realizados WHERE id = p_id AND organization_id = v_org FOR UPDATE;
  IF v_sr.id IS NULL THEN
    RAISE EXCEPTION 'Servicio no encontrado' USING ERRCODE = '42501';
  END IF;

  SELECT coalesce(jsonb_agg(to_jsonb(h) ORDER BY h.id), '[]'::jsonb) INTO v_historial
  FROM servicios_realizados_historial h WHERE h.servicio_realizado_id = p_id;

  ALTER TABLE servicios_realizados_historial DISABLE TRIGGER servicios_realizados_historial_no_update;
  DELETE FROM servicios_realizados_historial WHERE servicio_realizado_id = p_id;
  ALTER TABLE servicios_realizados_historial ENABLE TRIGGER servicios_realizados_historial_no_update;

  ALTER TABLE servicios_realizados DISABLE TRIGGER servicios_realizados_no_delete;
  DELETE FROM servicios_realizados WHERE id = p_id;
  ALTER TABLE servicios_realizados ENABLE TRIGGER servicios_realizados_no_delete;

  RETURN jsonb_build_object('servicio', to_jsonb(v_sr), 'historial', v_historial);
END $$;

REVOKE ALL ON FUNCTION app_eliminar_servicio_realizado(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_eliminar_servicio_realizado(uuid) TO crm_app;

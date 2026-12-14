-- 013: Pacientes duplicados.
--
-- Un paciente puede quedar registrado dos veces con cédulas distintas (un dígito
-- mal digitado, o se creó de nuevo porque no se encontró). Esta migración agrega:
--   * app_nombre_normalizado(): nombre comparable (sin tildes, mayúsculas, un solo
--     espacio). La API lo usa para no crear un paciente que ya existe y para
--     listar los posibles duplicados.
--   * app_unificar_pacientes(conservar, duplicado): pasa citas, servicios
--     realizados y felicitaciones del duplicado al paciente que se conserva,
--     completa los datos que le falten, conserva la fecha de registro más
--     antigua y elimina el duplicado. Solo Super Admin y Gerente, de la misma
--     organización. La API la registra en auditoría con la ficha del eliminado.
--
-- Las guardas de citas, servicios realizados y pacientes impiden cambiar el
-- paciente, la fecha de registro y borrar pacientes. La función las desactiva
-- solo dentro de su transacción: ALTER TABLE ... DISABLE TRIGGER toma un bloqueo
-- que impide escribir en esas tablas a otras transacciones hasta el COMMIT, y las
-- guardas se reactivan antes de terminar. El historial inmutable de servicios
-- realizados sigue activo y registra el cambio de paciente.

CREATE FUNCTION app_nombre_normalizado(p text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT upper(regexp_replace(btrim(translate(p, 'áéíóúüñÁÉÍÓÚÜÑ', 'aeiouunAEIOUUN')), '\s+', ' ', 'g'))
$$;
GRANT EXECUTE ON FUNCTION app_nombre_normalizado(text) TO crm_app;

CREATE INDEX pacientes_org_nombre_norm_idx
  ON pacientes (organization_id, app_nombre_normalizado(nombre || ' ' || apellido));

CREATE FUNCTION app_unificar_pacientes(p_conservar uuid, p_duplicado uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_org uuid := app_current_org_id();
  v_keep pacientes;
  v_dup pacientes;
  v_citas int;
  v_servicios int;
  v_felicitaciones int;
BEGIN
  IF v_org IS NULL OR NOT app_is_admin() THEN
    RAISE EXCEPTION 'No autorizado' USING ERRCODE = '42501';
  END IF;
  IF p_conservar = p_duplicado THEN
    RAISE EXCEPTION 'Seleccione dos pacientes distintos' USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_keep FROM pacientes WHERE id = p_conservar AND organization_id = v_org FOR UPDATE;
  SELECT * INTO v_dup FROM pacientes WHERE id = p_duplicado AND organization_id = v_org FOR UPDATE;
  IF v_keep.id IS NULL OR v_dup.id IS NULL THEN
    RAISE EXCEPTION 'Paciente no encontrado' USING ERRCODE = '42501';
  END IF;

  ALTER TABLE citas DISABLE TRIGGER citas_guard;
  UPDATE citas SET paciente_id = v_keep.id WHERE paciente_id = v_dup.id;
  GET DIAGNOSTICS v_citas = ROW_COUNT;
  ALTER TABLE citas ENABLE TRIGGER citas_guard;

  ALTER TABLE servicios_realizados DISABLE TRIGGER servicios_realizados_guard;
  UPDATE servicios_realizados SET paciente_id = v_keep.id WHERE paciente_id = v_dup.id;
  GET DIAGNOSTICS v_servicios = ROW_COUNT;
  ALTER TABLE servicios_realizados ENABLE TRIGGER servicios_realizados_guard;

  -- Felicitaciones: una por año; si ambos la tienen, cuenta como felicitado si
  -- cualquiera de los dos lo fue.
  INSERT INTO felicitaciones_cumpleanos AS f (organization_id, paciente_id, anio, felicitado)
  SELECT organization_id, v_keep.id, anio, felicitado FROM felicitaciones_cumpleanos WHERE paciente_id = v_dup.id
  ON CONFLICT (paciente_id, anio) DO UPDATE SET felicitado = f.felicitado OR EXCLUDED.felicitado;
  DELETE FROM felicitaciones_cumpleanos WHERE paciente_id = v_dup.id;
  GET DIAGNOSTICS v_felicitaciones = ROW_COUNT;

  ALTER TABLE pacientes DISABLE TRIGGER pacientes_guard;
  UPDATE pacientes SET
    fecha_nacimiento = coalesce(v_keep.fecha_nacimiento, v_dup.fecha_nacimiento),
    genero = coalesce(v_keep.genero, v_dup.genero),
    barrio = coalesce(v_keep.barrio, v_dup.barrio),
    fecha_registro = least(v_keep.fecha_registro, v_dup.fecha_registro)
  WHERE id = v_keep.id;
  ALTER TABLE pacientes ENABLE TRIGGER pacientes_guard;

  ALTER TABLE pacientes DISABLE TRIGGER pacientes_no_delete;
  DELETE FROM pacientes WHERE id = v_dup.id;
  ALTER TABLE pacientes ENABLE TRIGGER pacientes_no_delete;

  RETURN jsonb_build_object(
    'conservado', jsonb_build_object('id', v_keep.id, 'cedula', v_keep.cedula),
    'eliminado', to_jsonb(v_dup),
    'citas', v_citas,
    'servicios', v_servicios,
    'felicitaciones', v_felicitaciones
  );
END $$;

REVOKE ALL ON FUNCTION app_unificar_pacientes(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_unificar_pacientes(uuid, uuid) TO crm_app;

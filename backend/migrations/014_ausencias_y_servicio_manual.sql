-- 014: Ausencias desde el registro de servicios y servicio opcional en "Otros".
--
--   * ausencias_paciente: desde Registrar servicios se marca que el paciente no
--     asistió en la fecha de atención, con lo que decidió (Cancela o Re-Agenda) y
--     una observación. No depende de una cita. Inmutable: se registra quién y
--     cuándo. Se consulta en Inasistencias y en el historial del paciente.
--   * servicios_realizados.servicio_id pasa a ser opcional, pero solo en los
--     registros de valor manual ("Otros"). Sin servicio no hay puntos ni costo.
--   * app_unificar_pacientes() también pasa las ausencias al paciente conservado.

CREATE TABLE ausencias_paciente (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  paciente_id      uuid NOT NULL REFERENCES pacientes(id),
  fecha            date NOT NULL,
  accion           text NOT NULL CHECK (accion IN ('Cancela', 'Re-Agenda')),
  observacion      text CHECK (length(observacion) <= 1000),
  usuario_id       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ausencias_paciente_org_fecha_idx ON ausencias_paciente (organization_id, fecha);
CREATE INDEX ausencias_paciente_paciente_idx ON ausencias_paciente (paciente_id);

CREATE FUNCTION ausencias_paciente_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM app_assert_same_org('pacientes', NEW.paciente_id, NEW.organization_id);
  IF NEW.fecha > app_today() THEN
    RAISE EXCEPTION 'La fecha de la ausencia no puede ser futura' USING ERRCODE = '23514';
  END IF;
  NEW.usuario_id := coalesce(app_current_user_id(), NEW.usuario_id);
  NEW.created_at := now();
  RETURN NEW;
END $$;

CREATE TRIGGER ausencias_paciente_guard BEFORE INSERT ON ausencias_paciente
  FOR EACH ROW EXECUTE FUNCTION ausencias_paciente_guard();
CREATE TRIGGER ausencias_paciente_immutable BEFORE UPDATE OR DELETE ON ausencias_paciente
  FOR EACH ROW EXECUTE FUNCTION audit_logs_immutable();

ALTER TABLE ausencias_paciente ENABLE ROW LEVEL SECURITY;
ALTER TABLE ausencias_paciente FORCE ROW LEVEL SECURITY;
CREATE POLICY ausencias_paciente_select ON ausencias_paciente FOR SELECT TO crm_app
  USING (organization_id = app_current_org_id() AND app_is_staff());
CREATE POLICY ausencias_paciente_insert ON ausencias_paciente FOR INSERT TO crm_app
  WITH CHECK (organization_id = app_current_org_id() AND app_is_staff());
GRANT SELECT, INSERT ON ausencias_paciente TO crm_app;

-- Servicio opcional solo con valor manual.
ALTER TABLE servicios_realizados ALTER COLUMN servicio_id DROP NOT NULL;
ALTER TABLE servicios_realizados ADD CONSTRAINT servicios_realizados_servicio_o_manual
  CHECK (servicio_id IS NOT NULL OR valor_manual);

CREATE OR REPLACE FUNCTION app_unificar_pacientes(p_conservar uuid, p_duplicado uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_org uuid := app_current_org_id();
  v_keep pacientes;
  v_dup pacientes;
  v_citas int;
  v_servicios int;
  v_felicitaciones int;
  v_ausencias int;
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

  ALTER TABLE ausencias_paciente DISABLE TRIGGER ausencias_paciente_immutable;
  UPDATE ausencias_paciente SET paciente_id = v_keep.id WHERE paciente_id = v_dup.id;
  GET DIAGNOSTICS v_ausencias = ROW_COUNT;
  ALTER TABLE ausencias_paciente ENABLE TRIGGER ausencias_paciente_immutable;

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
    'felicitaciones', v_felicitaciones,
    'ausencias', v_ausencias
  );
END $$;

REVOKE ALL ON FUNCTION app_unificar_pacientes(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_unificar_pacientes(uuid, uuid) TO crm_app;

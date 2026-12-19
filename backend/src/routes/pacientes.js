import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db.js';
import { HttpError, badRequest, requireFound } from '../lib/errors.js';
import { parse, txRoute } from '../lib/txRoute.js';
import { hasPermission } from '../lib/permissions.js';
import { requirePermission } from '../middleware/authorize.js';
import { monthBounds, todayParts } from '../services/metrics.js';

export const pacientesRouter = Router();

export const MEDIOS_ORIGEN = ['Redes Sociales', 'Televisión', 'Referido', 'Otro'];

const fechaHoy = () => {
  const { anio, mes, dia } = todayParts();
  return `${anio}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
};

export const cedulaField = z
  .string()
  .trim()
  .toUpperCase()
  .transform((v) => v.replace(/[.\s-]/g, ''))
  .pipe(z.string().regex(/^[0-9A-Z]{4,15}$/, 'Cédula inválida (4 a 15 caracteres alfanuméricos)'));

export const pacienteDatosSchema = z.object({
  nombre: z.string().trim().min(2, 'Nombre muy corto').max(80),
  apellido: z.string().trim().min(2, 'Apellido muy corto').max(80),
  telefono: z
    .string()
    .trim()
    .regex(/^\+?[0-9 ]{7,20}$/, 'Teléfono inválido'),
  medioOrigen: z.enum(MEDIOS_ORIGEN, { message: 'Seleccione el medio de origen' }),
  fechaNacimiento: z
    .iso.date('Ingrese la fecha de nacimiento')
    .refine((f) => f >= '1900-01-01' && f <= fechaHoy(), 'La fecha de nacimiento no es válida'),
  genero: z.enum(['F', 'M'], { message: 'Seleccione el género' }),
  barrio: z
    .string('Ingrese el barrio')
    .trim()
    .min(2, 'Ingrese el barrio')
    .max(80, 'Barrio muy largo')
    .regex(/^[\p{L}\p{N} .,#°-]+$/u, 'El barrio solo admite letras, números y signos básicos'),
});

// Editar: son opcionales porque los pacientes antiguos pueden no tenerlos.
const pacienteEdicionSchema = pacienteDatosSchema.partial({ fechaNacimiento: true, genero: true, barrio: true });

const idParam = z.object({ id: z.uuid('Identificador inválido') });
// Con anio y mes: solo pacientes atendidos (con algún servicio vigente) en ese mes.
const searchQuery = z.object({
  q: z.string().trim().max(80).default(''),
  anio: z.coerce.number().int().min(2020).max(2100).optional(),
  mes: z.coerce.number().int().min(1).max(12).optional(),
});

export const mapPaciente = (r) => ({
  id: r.id,
  cedula: r.cedula,
  nombre: r.nombre,
  apellido: r.apellido,
  telefono: r.telefono,
  fechaRegistro: r.fecha_registro,
  fechaNacimiento: r.fecha_nacimiento,
  genero: r.genero,
  barrio: r.barrio,
  medioOrigen: r.medio_origen,
});

// Día en que el paciente usó el convenio Cumpleaños en el mes de `fecha` (null si
// no lo ha usado). Un servicio anulado no cuenta. `excluirId`: el servicio en edición.
export async function usoConvenioCumpleanos(pacienteId, fecha, excluirId = null) {
  const { desde, hasta } = monthBounds(Number(fecha.slice(0, 4)), Number(fecha.slice(5, 7)));
  const { rows } = await db.query(
    `SELECT min(sr.fecha) AS fecha
     FROM servicios_realizados sr JOIN convenios c ON c.id = sr.convenio_id
     WHERE sr.paciente_id = $1 AND c.tipo = 'cumpleanos' AND sr.estado = 'registrado'
       AND sr.fecha >= $2::date AND sr.fecha < $3::date AND ($4::uuid IS NULL OR sr.id <> $4)`,
    [pacienteId, desde, hasta, excluirId],
  );
  return rows[0].fecha;
}

export async function findPacienteByCedula(cedula) {
  return (await db.query('SELECT * FROM pacientes WHERE cedula = $1', [cedula])).rows[0];
}

// Un paciente ya registrado no se crea de nuevo con otra cédula: mismo nombre
// completo (sin tildes ni mayúsculas) y misma fecha de nacimiento, o uno antiguo
// con ese nombre y sin fecha de nacimiento.
export async function findPacienteMismaPersona(datos) {
  const { rows } = await db.query(
    `SELECT * FROM pacientes
     WHERE app_nombre_normalizado(nombre || ' ' || apellido) = app_nombre_normalizado($1::text || ' ' || $2::text)
       AND (fecha_nacimiento IS NULL OR fecha_nacimiento = $3::date)
     ORDER BY fecha_registro, created_at
     LIMIT 1`,
    [datos.nombre, datos.apellido, datos.fechaNacimiento],
  );
  return rows[0];
}

const fechaDMY = (ymd) => (ymd ? `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}` : '');

export async function insertPaciente(organizationId, cedula, datos) {
  const existente = await findPacienteMismaPersona(datos);
  if (existente) {
    throw new HttpError(
      409,
      `${existente.nombre} ${existente.apellido} ya está registrado con la cédula ${existente.cedula} (desde el ${fechaDMY(existente.fecha_registro)}). Use esa cédula para agregarle servicios.`,
      'PATIENT_EXISTS',
    );
  }
  const { rows } = await db.query(
    `INSERT INTO pacientes (organization_id, cedula, nombre, apellido, telefono, medio_origen, fecha_nacimiento, genero, barrio)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [organizationId, cedula, datos.nombre, datos.apellido, datos.telefono, datos.medioOrigen, datos.fechaNacimiento, datos.genero, datos.barrio],
  );
  return rows[0];
}

// RF-08: consulta por cédula única (primera casilla del formulario).
pacientesRouter.get(
  '/cedula/:cedula',
  requirePermission('SEARCH_PATIENTS', 'REGISTER_SERVICES', 'MANAGE_APPOINTMENTS'),
  txRoute(async (req) => {
    const { cedula } = parse(z.object({ cedula: cedulaField }), req.params);
    const p = await findPacienteByCedula(cedula);
    return { existe: Boolean(p), paciente: p ? mapPaciente(p) : null };
  }),
);

pacientesRouter.get(
  '/',
  requirePermission('SEARCH_PATIENTS'),
  txRoute(async (req) => {
    const { q, anio, mes } = parse(searchQuery, req.query);
    const term = q.replace(/[.\s-]/g, '').toUpperCase();
    const periodo = anio && mes ? monthBounds(anio, mes) : null;
    const { rows } = await db.query(
      `SELECT p.*, a.servicios_mes, a.ultima_atencion
       FROM pacientes p
       LEFT JOIN LATERAL (
         SELECT count(*)::int AS servicios_mes, max(sr.fecha)::text AS ultima_atencion
         FROM servicios_realizados sr
         WHERE sr.paciente_id = p.id AND sr.estado = 'registrado' AND sr.fecha >= $3::date AND sr.fecha < $4::date
       ) a ON $3::date IS NOT NULL
       WHERE ($1 = '' OR p.cedula LIKE $2 || '%' OR (p.nombre || ' ' || p.apellido) ILIKE '%' || $1 || '%')
         AND ($3::date IS NULL OR a.servicios_mes > 0)
       ORDER BY p.apellido, p.nombre
       LIMIT $5`,
      [q, term, periodo?.desde ?? null, periodo?.hasta ?? null, periodo ? 500 : 50],
    );
    return {
      pacientes: rows.map((r) => ({ ...mapPaciente(r), ...(periodo && { serviciosMes: r.servicios_mes, ultimaAtencion: r.ultima_atencion }) })),
    };
  }),
);

// Estado del descuento en el año en curso: el mes de cumpleaños ya pasó, es este o aún no llega.
const estadoDescuento = (aplicado, mes, mesActual) => {
  if (aplicado) return 'Aplicado';
  if (mes < mesActual) return 'Vencido';
  return mes === mesActual ? 'Pendiente' : 'No aplica';
};

// Cumpleañeros de un mes (va antes de '/:id'). Sin datos de contacto.
pacientesRouter.get(
  '/cumpleanos',
  requirePermission('SEARCH_PATIENTS'),
  txRoute(async (req) => {
    const hoy = todayParts();
    const { mes } = parse(z.object({ mes: z.coerce.number().int().min(1).max(12).default(hoy.mes) }), req.query);
    const { desde, hasta } = monthBounds(hoy.anio, mes);
    const { rows } = await db.query(
      `SELECT p.id, p.nombre, p.apellido, extract(day FROM p.fecha_nacimiento)::int AS dia,
              $2::int - extract(year FROM p.fecha_nacimiento)::int AS anios,
              coalesce(f.felicitado, false) AS felicitado,
              EXISTS (SELECT 1 FROM servicios_realizados sr JOIN convenios c ON c.id = sr.convenio_id
                      WHERE sr.paciente_id = p.id AND c.tipo = 'cumpleanos' AND sr.estado = 'registrado'
                        AND sr.fecha >= $3::date AND sr.fecha < $4::date) AS descuento_aplicado
       FROM pacientes p
       LEFT JOIN felicitaciones_cumpleanos f ON f.paciente_id = p.id AND f.anio = $2
       WHERE extract(month FROM p.fecha_nacimiento) = $1
       ORDER BY dia, p.nombre, p.apellido`,
      [mes, hoy.anio, desde, hasta],
    );
    const sinFecha = (await db.query('SELECT count(*)::int AS n FROM pacientes WHERE fecha_nacimiento IS NULL')).rows[0].n;
    return {
      mes,
      anio: hoy.anio,
      cumpleaneros: rows.map((r) => ({
        id: r.id,
        nombre: `${r.nombre} ${r.apellido}`,
        dia: r.dia,
        anios: r.anios,
        felicitado: r.felicitado,
        descuento: estadoDescuento(r.descuento_aplicado, mes, hoy.mes),
      })),
      sinFecha,
    };
  }),
);

// Resumen del año en curso: por mes, cuántos cumplen años, cuántos fueron
// felicitados y cuántos usaron el convenio Cumpleaños.
pacientesRouter.get(
  '/cumpleanos/resumen',
  requirePermission('SEARCH_PATIENTS'),
  txRoute(async () => {
    const { anio } = todayParts();
    const { rows } = await db.query(
      `SELECT m.mes, count(p.id)::int AS cumpleaneros,
              count(*) FILTER (WHERE f.felicitado)::int AS felicitados,
              count(*) FILTER (WHERE EXISTS (
                SELECT 1 FROM servicios_realizados sr JOIN convenios c ON c.id = sr.convenio_id
                WHERE sr.paciente_id = p.id AND c.tipo = 'cumpleanos' AND sr.estado = 'registrado'
                  AND extract(year FROM sr.fecha) = $1 AND extract(month FROM sr.fecha) = m.mes))::int AS descuentos
       FROM generate_series(1, 12) AS m(mes)
       LEFT JOIN pacientes p ON extract(month FROM p.fecha_nacimiento) = m.mes
       LEFT JOIN felicitaciones_cumpleanos f ON f.paciente_id = p.id AND f.anio = $1
       GROUP BY m.mes ORDER BY m.mes`,
      [anio],
    );
    return { anio, meses: rows };
  }),
);

// Posibles duplicados: pacientes con el mismo nombre completo (sin tildes ni
// mayúsculas), con cédula, fechas y cuántos servicios y citas tiene cada uno,
// para decidir cuál se conserva. Va antes de '/:id'.
pacientesRouter.get(
  '/duplicados',
  requirePermission('MERGE_PATIENTS'),
  txRoute(async () => {
    const { rows } = await db.query(
      `WITH p AS (
         SELECT p.*, app_nombre_normalizado(p.nombre || ' ' || p.apellido) AS clave
         FROM pacientes p
       ), dup AS (
         SELECT clave FROM p GROUP BY clave HAVING count(*) > 1
       )
       SELECT p.*,
              (SELECT count(*)::int FROM servicios_realizados sr WHERE sr.paciente_id = p.id AND sr.estado = 'registrado') AS servicios,
              (SELECT count(*)::int FROM citas c WHERE c.paciente_id = p.id) AS citas,
              (SELECT max(sr.fecha)::text FROM servicios_realizados sr WHERE sr.paciente_id = p.id AND sr.estado = 'registrado') AS ultimo_servicio
       FROM p JOIN dup USING (clave)
       ORDER BY p.clave, p.fecha_registro, p.created_at`,
    );
    const grupos = new Map();
    for (const r of rows) {
      if (!grupos.has(r.clave)) grupos.set(r.clave, []);
      grupos.get(r.clave).push({
        ...mapPaciente(r),
        creadoEn: r.created_at,
        servicios: r.servicios,
        citas: r.citas,
        ultimoServicio: r.ultimo_servicio,
      });
    }
    return { grupos: [...grupos.values()] };
  }),
);

// Unifica: el paciente :id se conserva y absorbe al duplicado, que se elimina.
pacientesRouter.post(
  '/:id/unificar',
  requirePermission('MERGE_PATIENTS'),
  txRoute(
    async (req, res) => {
      const { id } = parse(idParam, req.params);
      const { duplicadoId } = parse(z.object({ duplicadoId: z.uuid('Identificador inválido') }), req.body ?? {});
      const { rows } = await db.query('SELECT app_unificar_pacientes($1, $2) AS r', [id, duplicadoId]);
      const r = rows[0].r;
      res.locals.audit = { entityId: id, metadata: r };
      return {
        paciente: mapPaciente(requireFound((await db.query('SELECT * FROM pacientes WHERE id = $1', [id])).rows[0])),
        movidos: { citas: r.citas, servicios: r.servicios, felicitaciones: r.felicitaciones },
        cedulaEliminada: r.eliminado.cedula,
      };
    },
    { audit: 'PACIENTES_UNIFICADOS', entityType: 'paciente' },
  ),
);

// Si el paciente ya usó el convenio Cumpleaños en el mes de la fecha indicada.
pacientesRouter.get(
  '/:id/cumpleanos-uso',
  requirePermission('REGISTER_SERVICES'),
  txRoute(async (req) => {
    const { id } = parse(idParam, req.params);
    const { fecha } = parse(z.object({ fecha: z.iso.date('Fecha inválida') }), req.query);
    requireFound((await db.query('SELECT id FROM pacientes WHERE id = $1', [id])).rows[0]);
    return { usadoEn: await usoConvenioCumpleanos(id, fecha) };
  }),
);

// Marca o desmarca la felicitación del año en curso.
pacientesRouter.patch(
  '/:id/felicitacion',
  requirePermission('SEARCH_PATIENTS'),
  txRoute(
    async (req, res) => {
      const { id } = parse(idParam, req.params);
      const { felicitado } = parse(z.object({ felicitado: z.boolean() }), req.body ?? {});
      const paciente = requireFound((await db.query('SELECT id, fecha_nacimiento FROM pacientes WHERE id = $1', [id])).rows[0]);
      if (!paciente.fecha_nacimiento) throw badRequest('El paciente no tiene fecha de nacimiento');
      const { anio } = todayParts();
      await db.query(
        `INSERT INTO felicitaciones_cumpleanos (organization_id, paciente_id, anio, felicitado) VALUES ($1, $2, $3, $4)
         ON CONFLICT (paciente_id, anio) DO UPDATE SET felicitado = EXCLUDED.felicitado`,
        [req.user.organizationId, id, anio, felicitado],
      );
      res.locals.audit = { entityId: id, metadata: { anio, felicitado } };
      return { felicitado };
    },
    { audit: 'PACIENTE_FELICITADO', entityType: 'paciente' },
  ),
);

pacientesRouter.get(
  '/:id',
  requirePermission('SEARCH_PATIENTS'),
  txRoute(async (req) => {
    const { id } = parse(idParam, req.params);
    return { paciente: mapPaciente(requireFound((await db.query('SELECT * FROM pacientes WHERE id = $1', [id])).rows[0])) };
  }),
);

pacientesRouter.get(
  '/:id/historial',
  requirePermission('VIEW_PATIENT_HISTORY'),
  txRoute(async (req) => {
    const { id } = parse(idParam, req.params);
    const p = requireFound((await db.query('SELECT * FROM pacientes WHERE id = $1', [id])).rows[0]);
    const servicios = await db.query(
      `SELECT sr.id, sr.fecha, sr.valor_cobrado, sr.estado, sr.puntos, sr.servicio_id, sr.colaborador_id, sr.convenio_id,
              sr.valor_manual, sr.motivo_valor_manual, sr.costo_aplicado, coalesce(s.nombre, 'Otros (valor manual)') AS servicio,
              u.full_name AS colaborador, cv.nombre AS convenio
       FROM servicios_realizados sr
       LEFT JOIN servicios s ON s.id = sr.servicio_id
       JOIN users u ON u.id = sr.colaborador_id
       LEFT JOIN convenios cv ON cv.id = sr.convenio_id
       WHERE sr.paciente_id = $1
       ORDER BY sr.fecha DESC, sr.created_at DESC`,
      [id],
    );
    const citas = await db.query(
      `SELECT c.id, c.fecha, to_char(c.hora, 'HH24:MI') AS hora, c.estado, c.tipo, c.resultado, s.nombre AS servicio
       FROM citas c LEFT JOIN servicios s ON s.id = c.servicio_id
       WHERE c.paciente_id = $1
       ORDER BY c.fecha DESC, c.hora DESC`,
      [id],
    );
    const verCosto = hasPermission(req.user.role, 'MANAGE_SERVICES');
    const ausencias = await db.query(
      `SELECT a.id, a.fecha, a.accion, a.observacion, a.created_at, u.full_name AS usuario
       FROM ausencias_paciente a JOIN users u ON u.id = a.usuario_id
       WHERE a.paciente_id = $1
       ORDER BY a.fecha DESC, a.created_at DESC`,
      [id],
    );
    return {
      paciente: mapPaciente(p),
      servicios: servicios.rows.map((r) => ({
        id: r.id,
        fecha: r.fecha,
        servicioId: r.servicio_id,
        servicio: r.servicio,
        colaboradorId: r.colaborador_id,
        colaborador: r.colaborador,
        convenioId: r.convenio_id,
        convenio: r.convenio,
        valorCobrado: Number(r.valor_cobrado),
        // El costo para la clínica solo lo ve quien administra el catálogo.
        ...(verCosto && { costoAplicado: Number(r.costo_aplicado) }),
        valorManual: r.valor_manual,
        motivoValorManual: r.motivo_valor_manual,
        estado: r.estado,
      })),
      citas: citas.rows,
      ausencias: ausencias.rows.map((a) => ({
        id: a.id,
        fecha: a.fecha,
        accion: a.accion,
        observacion: a.observacion,
        registradoPor: a.usuario,
        registradoEn: a.created_at,
      })),
    };
  }),
);

pacientesRouter.post(
  '/',
  requirePermission('REGISTER_SERVICES', 'MANAGE_APPOINTMENTS'),
  txRoute(
    async (req, res) => {
      const data = parse(pacienteDatosSchema.extend({ cedula: cedulaField }), req.body ?? {});
      const p = await insertPaciente(req.user.organizationId, data.cedula, data);
      res.locals.status = 201;
      res.locals.audit = { entityId: p.id, metadata: { cedula: p.cedula } };
      return { paciente: mapPaciente(p) };
    },
    { audit: 'PACIENTE_CREATED', entityType: 'paciente' },
  ),
);

// La cédula es inmutable (también en BD). Edición de datos de contacto.
pacientesRouter.put(
  '/:id',
  requirePermission('REGISTER_SERVICES'),
  requirePermission('SEARCH_PATIENTS'),
  txRoute(
    async (req, res) => {
      const { id } = parse(idParam, req.params);
      const data = parse(pacienteEdicionSchema, req.body ?? {});
      const prev = requireFound((await db.query('SELECT * FROM pacientes WHERE id = $1', [id])).rows[0]);
      const { rows } = await db.query(
        `UPDATE pacientes SET nombre = $1, apellido = $2, telefono = $3, medio_origen = $4,
           fecha_nacimiento = coalesce($5, fecha_nacimiento), genero = coalesce($6, genero), barrio = coalesce($7, barrio)
         WHERE id = $8 RETURNING *`,
        [data.nombre, data.apellido, data.telefono, data.medioOrigen, data.fechaNacimiento ?? null, data.genero ?? null, data.barrio ?? null, id],
      );
      res.locals.audit = { metadata: { before: mapPaciente(prev), after: data } };
      return { paciente: mapPaciente(rows[0]) };
    },
    { audit: 'PACIENTE_UPDATED', entityType: 'paciente' },
  ),
);

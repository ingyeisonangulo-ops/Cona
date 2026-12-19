import { useState } from 'react';
import { CalendarDays, History, Pencil, Search, Trash2, UserRound, Users } from 'lucide-react';
import { EstadoBadge, GeneroField, MEDIOS_ORIGEN, MESES, MonthPicker, colaboradoresPara, formatFecha, nombreConCargo, todayBogota, useCatalogos, usePeriodo } from '../components/business.jsx';
import { Alert, Badge, Button, Card, ConfirmModal, EmptyState, IconButton, Input, Modal, PageHeader, Segmented, Select, Spinner, TableWrap, td, th } from '../components/ui.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { post, put } from '../lib/api.js';
import { formatCOP, formatDateTime } from '../lib/format.js';
import { useResource } from '../lib/useResource.js';
import { useDebounced } from './catalog/shared.jsx';
import { EliminarServicioModal } from './registro/Recientes.jsx';

function HistorialModal({ paciente, onClose }) {
  const { can } = useAuth();
  const res = useResource(`/pacientes/${paciente.id}/historial`);
  const [eliminar, setEliminar] = useState(null);
  const d = res.data;
  if (eliminar)
    return (
      <EliminarServicioModal
        sr={eliminar}
        onClose={() => setEliminar(null)}
        onSaved={() => {
          setEliminar(null);
          res.reload();
        }}
      />
    );
  return (
    <Modal open size="lg" onClose={onClose} title={`${paciente.nombre} ${paciente.apellido}`} description={`Cédula ${paciente.cedula} · ${paciente.telefono}`}>
      {res.loading ? (
        <Spinner />
      ) : res.error ? (
        <Alert>{res.error}</Alert>
      ) : (
        <div className="flex flex-col gap-6">
          <section>
            <h3 className="mb-2 font-bold">Servicios realizados ({d.servicios.length})</h3>
            {d.servicios.length === 0 ? (
              <p className="text-sm text-muted">Sin servicios registrados.</p>
            ) : (
              <ul className="divide-y divide-line rounded-xl border border-line">
                {d.servicios.map((s) => (
                  <li key={s.id} className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm ${s.estado === 'anulado' ? 'opacity-60' : ''}`}>
                    <div>
                      <p className="font-semibold">{s.servicio}</p>
                      <p className="text-xs text-muted">
                        {formatFecha(s.fecha)} · {s.colaborador}
                        {s.convenio ? ` · ${s.convenio}` : ''}
                      </p>
                    </div>
                    <span className="flex items-center gap-2 font-semibold">
                      {formatCOP(s.valorCobrado)} {s.estado === 'anulado' && <Badge tone="secondary">Anulado</Badge>}
                      {can('DELETE_SERVICES') && <IconButton label="Eliminar servicio" icon={Trash2} className="hover:text-secondary" onClick={() => setEliminar(s)} />}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {d.ausencias?.length > 0 && (
            <section>
              <h3 className="mb-2 font-bold">Ausencias ({d.ausencias.length})</h3>
              <ul className="divide-y divide-line rounded-xl border border-line">
                {d.ausencias.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm">
                    <div>
                      <p className="font-semibold">{formatFecha(a.fecha)}</p>
                      {a.observacion && <p className="text-xs text-muted">{a.observacion}</p>}
                      <p className="text-xs text-muted">Registró {a.registradoPor}</p>
                    </div>
                    <Badge tone={a.accion === 'Cancela' ? 'secondary' : 'primary'}>{a.accion}</Badge>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <section>
            <h3 className="mb-2 font-bold">Citas ({d.citas.length})</h3>
            {d.citas.length === 0 ? (
              <p className="text-sm text-muted">Sin citas.</p>
            ) : (
              <ul className="divide-y divide-line rounded-xl border border-line">
                {d.citas.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm">
                    <span>
                      {formatFecha(c.fecha)} · {c.hora} {c.servicio && `· ${c.servicio}`} {c.tipo !== 'normal' && <Badge tone="muted">{c.tipo}</Badge>}
                    </span>
                    <EstadoBadge estado={c.estado} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </Modal>
  );
}

// Servicios vigentes del paciente con su valor; se puede cambiar el servicio
// (el valor se recalcula en el servidor). Si el colaborador no realiza el nuevo
// servicio, hay que elegir otro.
function ServiciosPaciente({ servicios, catalogo, cambios, setCambios, onEliminar }) {
  if (servicios.length === 0) return <p className="text-sm text-muted">Sin servicios registrados.</p>;
  const setCambio = (sr, patch) =>
    setCambios((c) => {
      const next = { ...c[sr.id], ...patch };
      if (next.servicioId === (sr.servicioId ?? '') && (next.colaboradorId ?? sr.colaboradorId) === sr.colaboradorId) {
        const { [sr.id]: _, ...rest } = c;
        return rest;
      }
      return { ...c, [sr.id]: next };
    });
  return (
    <ul className="divide-y divide-line rounded-xl border border-line">
      {servicios.map((sr) => {
        const cambio = cambios[sr.id];
        const servicioId = cambio?.servicioId ?? sr.servicioId ?? '';
        const aptos = colaboradoresPara(servicioId, catalogo.servicios, catalogo.colaboradores);
        const colaboradorId = cambio?.colaboradorId ?? (aptos.some((c) => c.id === sr.colaboradorId) ? sr.colaboradorId : '');
        // Un servicio inactivo, o "Otros" sin servicio, sigue apareciendo como opción.
        const opciones = catalogo.servicios.some((s) => s.id === sr.servicioId) ? catalogo.servicios : [{ id: sr.servicioId ?? '', nombre: sr.servicio }, ...catalogo.servicios];
        return (
          <li key={sr.id} className="grid gap-3 px-3 py-3 text-sm md:grid-cols-[1fr_auto] md:items-end">
            <div className="grid gap-3 md:grid-cols-2">
              <Select
                label={`${formatFecha(sr.fecha)}${sr.convenio ? ` · ${sr.convenio}` : ''}`}
                value={servicioId}
                onChange={(e) => {
                  const nuevo = e.target.value;
                  const ok = colaboradoresPara(nuevo, catalogo.servicios, catalogo.colaboradores).some((c) => c.id === sr.colaboradorId);
                  setCambio(sr, { servicioId: nuevo, colaboradorId: ok ? sr.colaboradorId : '' });
                }}
              >
                {opciones.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.nombre}
                  </option>
                ))}
              </Select>
              {cambio && colaboradorId !== sr.colaboradorId ? (
                <Select label="Colaborador" required value={colaboradorId} onChange={(e) => setCambio(sr, { servicioId, colaboradorId: e.target.value })}>
                  <option value="">Seleccione…</option>
                  {aptos.map((c) => (
                    <option key={c.id} value={c.id}>
                      {nombreConCargo(c)}
                    </option>
                  ))}
                </Select>
              ) : (
                <p className="self-end pb-2 text-muted">{sr.colaborador}</p>
              )}
            </div>
            <div className="flex items-center gap-2 md:pb-2">
              <p className="font-semibold md:text-right">
                {formatCOP(sr.valorCobrado)}
                {sr.costoAplicado != null && <span className="block text-xs font-normal text-muted">Costo {formatCOP(sr.costoAplicado)}</span>}
                {sr.valorManual && <span className="block text-xs font-normal text-secondary">Valor manual</span>}
                {cambio && <span className="block text-xs font-normal text-muted">Se recalcula al guardar</span>}
              </p>
              {onEliminar && <IconButton label="Eliminar servicio" icon={Trash2} className="hover:text-secondary" onClick={() => onEliminar(sr)} />}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function EditModal({ paciente, onClose, onSaved }) {
  const { can } = useAuth();
  const verServicios = can('VIEW_PATIENT_HISTORY');
  const hist = useResource(verServicios ? `/pacientes/${paciente.id}/historial` : null);
  const catalogo = useCatalogos({ convenios: false });
  const servicios = (hist.data?.servicios ?? []).filter((s) => s.estado === 'registrado');
  const [cambios, setCambios] = useState({}); // { [servicioRealizadoId]: { servicioId, colaboradorId } }
  const [eliminar, setEliminar] = useState(null);
  const [eliminados, setEliminados] = useState(0);
  const [form, setForm] = useState({
    nombre: paciente.nombre,
    apellido: paciente.apellido,
    telefono: paciente.telefono,
    fechaNacimiento: paciente.fechaNacimiento ?? '',
    genero: paciente.genero ?? '',
    barrio: paciente.barrio ?? '',
    medioOrigen: paciente.medioOrigen,
  });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  async function save(e) {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const pendientes = servicios.filter((sr) => cambios[sr.id]);
      if (pendientes.some((sr) => !cambios[sr.id].colaboradorId)) throw new Error('Seleccione el colaborador que realiza el nuevo servicio');
      await put(`/pacientes/${paciente.id}`, { ...form, fechaNacimiento: form.fechaNacimiento || undefined, genero: form.genero || undefined, barrio: form.barrio.trim() || undefined });
      for (const sr of pendientes) {
        await put(`/servicios-realizados/${sr.id}`, {
          servicioId: cambios[sr.id].servicioId || null,
          colaboradorId: cambios[sr.id].colaboradorId,
          convenioId: sr.convenioId,
          fecha: sr.fecha,
          otros: sr.valorManual ? { valor: sr.valorCobrado, motivo: sr.motivoValorManual } : null,
        });
      }
      onSaved();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }
  // Si se eliminó algún servicio, al cerrar se recarga la lista.
  const cerrar = eliminados ? onSaved : onClose;
  if (eliminar)
    return (
      <EliminarServicioModal
        sr={eliminar}
        onClose={() => setEliminar(null)}
        onSaved={() => {
          setCambios(({ [eliminar.id]: _, ...rest }) => rest);
          setEliminar(null);
          setEliminados((n) => n + 1);
          hist.reload();
        }}
      />
    );
  return (
    <Modal
      open
      size={verServicios ? 'lg' : undefined}
      onClose={cerrar}
      title="Editar paciente"
      description={`Cédula ${paciente.cedula} (no modificable)`}
      footer={
        <>
          <Button variant="outline" onClick={cerrar}>
            Cancelar
          </Button>
          <Button type="submit" form="pac-edit" loading={saving}>
            Guardar
          </Button>
        </>
      }
    >
      <form id="pac-edit" onSubmit={save} className="grid gap-4 md:grid-cols-2">
        {error && <Alert className="md:col-span-2">{error}</Alert>}
        <Input label="Nombre" value={form.nombre} onChange={set('nombre')} />
        <Input label="Apellido" value={form.apellido} onChange={set('apellido')} />
        <Input label="Teléfono" type="tel" value={form.telefono} onChange={set('telefono')} />
        <Input label="Fecha de nacimiento" type="date" min="1900-01-01" max={todayBogota()} value={form.fechaNacimiento} onChange={set('fechaNacimiento')} />
        <GeneroField value={form.genero} onChange={(genero) => setForm((f) => ({ ...f, genero }))} />
        <Input label="Barrio" maxLength={80} value={form.barrio} onChange={set('barrio')} />
        <Select label="Medio de origen" className="md:col-span-2" value={form.medioOrigen} onChange={set('medioOrigen')}>
          {MEDIOS_ORIGEN.map((m) => (
            <option key={m}>{m}</option>
          ))}
        </Select>
        {verServicios && (
          <section className="md:col-span-2">
            <h3 className="mb-2 font-bold">Servicios del paciente</h3>
            {hist.loading || catalogo.loading ? (
              <Spinner />
            ) : hist.error || catalogo.error ? (
              <Alert>{hist.error || catalogo.error}</Alert>
            ) : (
              <ServiciosPaciente servicios={servicios} catalogo={catalogo} cambios={cambios} setCambios={setCambios} onEliminar={can('DELETE_SERVICES') ? setEliminar : null} />
            )}
          </section>
        )}
      </form>
    </Modal>
  );
}

// Un grupo de posibles duplicados (mismo nombre). Se elige cuál conservar: por
// defecto el registrado primero. Los demás le pasan sus servicios, citas y
// felicitaciones y se eliminan.
const dmy = (ymd) => (ymd ? `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}` : 'sin dato');

function GrupoDuplicado({ grupo, onUnificado }) {
  const [conservar, setConservar] = useState(grupo[0].id);
  const [confirmar, setConfirmar] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const keep = grupo.find((p) => p.id === conservar);
  const otros = grupo.filter((p) => p.id !== conservar);
  const nacimientos = new Set(grupo.map((p) => p.fechaNacimiento).filter(Boolean));

  async function unificar() {
    setSaving(true);
    setError('');
    try {
      for (const d of otros) await post(`/pacientes/${conservar}/unificar`, { duplicadoId: d.id });
      setConfirmar(false);
      onUnificado();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rounded-xl border border-line">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <h3 className="font-bold">
          {grupo[0].nombre} {grupo[0].apellido}
        </h3>
        {nacimientos.size > 1 && <p className="text-xs font-semibold text-warning">Fechas de nacimiento distintas: revise si es la misma persona.</p>}
      </header>
      <ul className="divide-y divide-line">
        {grupo.map((p) => (
          <li key={p.id}>
            <label className="flex cursor-pointer items-start gap-3 px-4 py-3 text-sm hover:bg-subtle/60">
              <input type="radio" name={`conservar-${grupo[0].id}`} className="mt-1 size-4 accent-primary" checked={conservar === p.id} onChange={() => setConservar(p.id)} />
              <span className="grid flex-1 gap-x-6 gap-y-1 sm:grid-cols-2">
                <span>
                  Cédula <span className="font-mono font-semibold">{p.cedula}</span>
                  {conservar === p.id && (
                    <Badge tone="success" className="ml-2">
                      Se conserva
                    </Badge>
                  )}
                </span>
                <span className="text-muted">Registro: {dmy(p.fechaRegistro)} · creado {formatDateTime(p.creadoEn)}</span>
                <span className="text-muted">
                  Nacimiento: {dmy(p.fechaNacimiento)} · Tel. {p.telefono}
                </span>
                <span className="text-muted">
                  {p.servicios} servicio(s) · {p.citas} cita(s){p.ultimoServicio ? ` · último ${dmy(p.ultimoServicio)}` : ''}
                </span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      <footer className="flex justify-end px-4 py-3">
        <Button onClick={() => setConfirmar(true)}>Unificar en la cédula {keep.cedula}</Button>
      </footer>
      <ConfirmModal
        open={confirmar}
        title="Unificar pacientes"
        message={`Se conservará ${keep.nombre} ${keep.apellido} con la cédula ${keep.cedula}. Los servicios, citas y felicitaciones de ${otros.map((o) => `la cédula ${o.cedula}`).join(' y ')} pasarán a este paciente y ese registro se eliminará. Queda en Auditoría, pero no se puede deshacer.`}
        confirmLabel="Unificar"
        tone="danger"
        loading={saving}
        error={error}
        onConfirm={unificar}
        onClose={() => setConfirmar(false)}
      />
    </section>
  );
}

function DuplicadosModal({ onClose, onChanged }) {
  const res = useResource('/pacientes/duplicados');
  const grupos = res.data?.grupos ?? [];
  return (
    <Modal open size="lg" onClose={onClose} title="Pacientes duplicados" description="Pacientes con el mismo nombre. Compare cédula y fechas y elija cuál conservar.">
      {res.loading && !res.data ? (
        <Spinner />
      ) : res.error ? (
        <Alert>{res.error}</Alert>
      ) : grupos.length === 0 ? (
        <EmptyState icon={Users} title="No hay pacientes duplicados" />
      ) : (
        <div className="flex flex-col gap-4">
          {grupos.map((g) => (
            <GrupoDuplicado
              key={g.map((p) => p.id).join()}
              grupo={g}
              onUnificado={() => {
                res.reload();
                onChanged();
              }}
            />
          ))}
        </div>
      )}
    </Modal>
  );
}

export default function PacientesPage() {
  const { can } = useAuth();
  const [q, setQ] = useState('');
  const debounced = useDebounced(q);
  const [porMes, setPorMes] = useState(false);
  const [periodo, move] = usePeriodo();
  const filtroMes = porMes ? `&anio=${periodo.anio}&mes=${periodo.mes}` : '';
  const res = useResource(`/pacientes?q=${encodeURIComponent(debounced)}${filtroMes}`);
  const [modal, setModal] = useState(null);
  const list = res.data?.pacientes ?? [];

  return (
    <>
      <PageHeader
        title="Pacientes"
        description={porMes ? `Pacientes atendidos en ${MESES[periodo.mes - 1].toLowerCase()} de ${periodo.anio} (con al menos un servicio).` : 'Búsqueda por cédula o nombre (máx. 50 resultados).'}
        actions={
          can('MERGE_PATIENTS') && (
            <Button variant="outline" icon={Users} onClick={() => setModal({ kind: 'dup' })}>
              Duplicados
            </Button>
          )
        }
      />
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Segmented
          label="Filtrar pacientes"
          value={porMes ? 'mes' : 'todos'}
          onChange={(v) => setPorMes(v === 'mes')}
          options={[
            { value: 'todos', label: 'Todos' },
            { value: 'mes', label: 'Atendidos en el mes', icon: CalendarDays },
          ]}
        />
        {porMes && <MonthPicker periodo={periodo} onMove={move} />}
        {porMes && res.data && <span className="text-sm text-muted">{list.length} paciente(s)</span>}
      </div>
      <label className="relative mb-4 block">
        <span className="sr-only">Buscar paciente</span>
        <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted" aria-hidden />
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Cédula, nombre o apellido…"
          className="touch-target w-full rounded-xl border border-line bg-surface pl-10 pr-3.5 text-base focus:border-primary focus:outline-none focus:ring-4 focus:ring-primary/15 md:text-sm"
        />
      </label>
      {res.error && <Alert className="mb-4">{res.error}</Alert>}
      {res.loading && !res.data ? (
        <Spinner />
      ) : list.length === 0 ? (
        <Card>
          <EmptyState icon={UserRound} title="Sin resultados" />
        </Card>
      ) : (
        <Card flush>
          <TableWrap>
            <thead>
              <tr>
                <th className={th}>Paciente</th>
                <th className={th}>Cédula</th>
                <th className={th}>Teléfono</th>
                <th className={th}>Origen</th>
                <th className={th}>Registro</th>
                {porMes && <th className={th}>Servicios del mes</th>}
                <th className={th}>Acciones</th>
              </tr>
            </thead>
            <tbody>
              {list.map((p) => (
                <tr key={p.id} className="hover:bg-bg/60">
                  <td className={`${td} font-semibold`}>
                    {p.nombre} {p.apellido}
                  </td>
                  <td className={`${td} font-mono`}>{p.cedula}</td>
                  <td className={td}>{p.telefono}</td>
                  <td className={td}>
                    <Badge tone="muted">{p.medioOrigen}</Badge>
                  </td>
                  <td className={`${td} whitespace-nowrap text-muted`}>{formatFecha(p.fechaRegistro)}</td>
                  {porMes && (
                    <td className={`${td} whitespace-nowrap`}>
                      {p.serviciosMes}
                      <span className="block text-xs text-muted">Última: {formatFecha(p.ultimaAtencion)}</span>
                    </td>
                  )}
                  <td className={td}>
                    <div className="flex gap-1">
                      {can('VIEW_PATIENT_HISTORY') && <IconButton label="Historial" icon={History} onClick={() => setModal({ kind: 'hist', p })} />}
                      {can('REGISTER_SERVICES') && <IconButton label="Editar" icon={Pencil} onClick={() => setModal({ kind: 'edit', p })} />}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </TableWrap>
        </Card>
      )}
      {modal?.kind === 'hist' && <HistorialModal paciente={modal.p} onClose={() => setModal(null)} />}
      {modal?.kind === 'dup' && <DuplicadosModal onClose={() => setModal(null)} onChanged={res.reload} />}
      {modal?.kind === 'edit' && (
        <EditModal
          paciente={modal.p}
          onClose={() => setModal(null)}
          onSaved={() => {
            setModal(null);
            res.reload();
          }}
        />
      )}
    </>
  );
}

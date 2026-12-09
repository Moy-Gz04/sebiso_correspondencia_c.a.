/* ═══════════════════════════════════════════════════
   SBIS — Agenda (Coordinación Administrativa)
   · Próximo evento destacado con cuenta regresiva.
   · Lista de los próximos días, agrupada por día y filtrable por tipo.
   · Calendario del mes: puntos por día con eventos; al tocar un día se
     muestran solo los de ese día.
   Exclusivo de Coordinación Administrativa (y admin).
   ═══════════════════════════════════════════════════ */
const API = window.location.origin + '/api';
let TOKEN = localStorage.getItem('sbis_token');
let USUARIO = JSON.parse(localStorage.getItem('sbis_usuario') || 'null');
const AREA_CON_GESTION_COMPLETA = 'Coordinación Administrativa';
const tieneGestionCompleta = (u) => u?.rol === 'admin' || (u?.rol === 'area' && u?.area === AREA_CON_GESTION_COMPLETA);
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const TIPOS = {
  reunion:      { nombre: 'Reunión',      plural: 'Reuniones',     icono: 'ti-users' },
  evento:       { nombre: 'Evento',       plural: 'Eventos',       icono: 'ti-confetti' },
  audiencia:    { nombre: 'Audiencia',    plural: 'Audiencias',    icono: 'ti-microphone-2' },
  entrega:      { nombre: 'Entrega',      plural: 'Entregas',      icono: 'ti-file-check' },
  recordatorio: { nombre: 'Recordatorio', plural: 'Recordatorios', icono: 'ti-bell' },
  sala:         { nombre: 'Sala',         plural: 'Salas',         icono: 'ti-door' },
};
const CATS_EDITABLES = ['reunion', 'evento', 'audiencia', 'entrega', 'recordatorio'];
const DIAS_LISTA = 30;            // la lista muestra 30 días; «Ver más» llega a 90
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DSEM = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

let PROXIMOS = [];                // de hoy a +90 días
let DEL_MES = [];                 // del mes que muestra el calendario
let FILTRO = 'todos';
let DIA_SEL = null;               // 'YYYY-MM-DD' o null
let VER_TODO = false;
let MES_CAL = null;               // Date del día 1 del mes visible
let EDITANDO = null;              // evento en edición (o null si es nuevo)

/* ── Fechas (siempre en hora local; las fechas llegan como 'YYYY-MM-DD') ── */
const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const deIso = (s) => { const [a, m, d] = s.split('-').map(Number); return new Date(a, m - 1, d); };
const sumarDias = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const hoyIso = () => iso(new Date());
const inicio = (e) => { const d = deIso(e.fecha); if (e.hora_inicio) { const [h, m] = e.hora_inicio.split(':'); d.setHours(+h, +m); } return d; };
const fin = (e) => {
  const d = deIso(e.fecha);
  if (e.hora_fin) { const [h, m] = e.hora_fin.split(':'); d.setHours(+h, +m); }
  else if (e.hora_inicio) { const [h, m] = e.hora_inicio.split(':'); d.setHours(+h + 1, +m); }
  else d.setHours(23, 59);
  return d;
};
const hora12 = (h) => { if (!h) return ''; const [H, M] = h.split(':').map(Number); return `${((H + 11) % 12) + 1}:${pad(M)} ${H < 12 ? 'a.m.' : 'p.m.'}`; };
const rangoHoras = (e) => !e.hora_inicio ? 'Todo el día' : e.hora_fin ? `${hora12(e.hora_inicio)} – ${hora12(e.hora_fin)}` : hora12(e.hora_inicio);
const fechaLarga = (s) => { const d = deIso(s); return `${DSEM[d.getDay()]} ${d.getDate()} de ${MESES[d.getMonth()]}${d.getFullYear() !== new Date().getFullYear() ? ' de ' + d.getFullYear() : ''}`; };
function relativo(s) {
  const dias = Math.round((deIso(s) - deIso(hoyIso())) / 864e5);
  if (dias === 0) return 'Hoy';
  if (dias === 1) return 'Mañana';
  if (dias > 1 && dias < 7) return DSEM[deIso(s).getDay()];
  return dias < 0 ? 'Pasado' : `En ${dias} días`;
}
function cuentaRegresiva(e) {
  const ahora = new Date(), ini = inicio(e);
  if (!e.hora_inicio && e.fecha === hoyIso()) return { txt: 'Hoy', ahora: true };
  if (ini <= ahora) return { txt: 'En curso', ahora: true };
  const min = Math.round((ini - ahora) / 6e4);
  if (min < 60) return { txt: `En ${min} min` };
  const h = Math.floor(min / 60), m = min % 60;
  if (h < 24 && e.fecha === hoyIso()) return { txt: `En ${h} h${m ? ` ${m} min` : ''}` };
  const r = relativo(e.fecha);
  return { txt: r === 'Mañana' ? `Mañana · ${hora12(e.hora_inicio)}` : r.charAt(0).toUpperCase() + r.slice(1) };
}

/* ── Sesión y API ── */
function verificarAcceso() {
  TOKEN = localStorage.getItem('sbis_token');
  USUARIO = JSON.parse(localStorage.getItem('sbis_usuario') || 'null');
  if (!TOKEN || (USUARIO?.rol !== 'admin' && USUARIO?.rol !== 'area')) { window.location.href = '/login'; return false; }
  if (!tieneGestionCompleta(USUARIO)) { window.location.href = '/area'; return false; }
  return true;
}
function cerrarSesion() {
  localStorage.removeItem('sbis_token');
  localStorage.removeItem('sbis_usuario');
  window.location.href = '/login';
}
window.cerrarSesion = cerrarSesion;

async function api(ruta, opciones = {}) {
  const r = await fetch(API + ruta, {
    ...opciones,
    headers: { Authorization: 'Bearer ' + TOKEN, ...(opciones.body ? { 'Content-Type': 'application/json' } : {}), ...(opciones.headers || {}) },
  });
  let d = {}; try { d = await r.json(); } catch (e) { /* sin cuerpo */ }
  if (r.status === 401) { cerrarSesion(); throw new Error('Tu sesión venció.'); }
  if (!r.ok) throw new Error(d.mensaje || 'Error del servidor.');
  return d;
}

const ordenar = (lista) => lista.sort((a, b) => a.fecha.localeCompare(b.fecha) || (a.hora_inicio || '').localeCompare(b.hora_inicio || ''));

async function cargarProximos() {
  const hoy = new Date();
  const { eventos } = await api(`/agenda?desde=${hoyIso()}&hasta=${iso(sumarDias(hoy, 90))}`);
  PROXIMOS = ordenar(eventos);
}
async function cargarMes() {
  const ini = new Date(MES_CAL.getFullYear(), MES_CAL.getMonth(), 1);
  const ult = new Date(MES_CAL.getFullYear(), MES_CAL.getMonth() + 1, 0);
  const { eventos } = await api(`/agenda?desde=${iso(sumarDias(ini, -7))}&hasta=${iso(sumarDias(ult, 7))}`);
  DEL_MES = ordenar(eventos);
}
async function recargar() {
  try {
    await Promise.all([cargarProximos(), cargarMes()]);
    pintarTodo();
  } catch (e) {
    document.getElementById('ag-lista').innerHTML = `<div class="ag-vacio"><i class="ti ti-alert-triangle"></i>${esc(e.message)}</div>`;
  }
}

/* ── Pintado ── */
function pintarTodo() { pintarProximo(); pintarFiltros(); pintarLista(); pintarCalendario(); pintarResumen(); }

function pintarProximo() {
  const caja = document.getElementById('ag-proximo');
  const ahora = new Date();
  const sig = PROXIMOS.find(e => fin(e) > ahora);
  if (!sig) {
    caja.className = 'ag-proximo vacio';
    caja.innerHTML = `<div class="ag-proximo-eyebrow"><i class="ti ti-calendar-check"></i> Agenda despejada</div>
      <p>No hay eventos próximos. Usa «Nuevo evento» para agendar una reunión, audiencia o recordatorio.</p>`;
    return;
  }
  const c = cuentaRegresiva(sig);
  const t = TIPOS[sig.categoria] || TIPOS.reunion;
  caja.className = 'ag-proximo';
  caja.innerHTML = `
    <div class="ag-proximo-eyebrow">Próximo evento <span class="ag-cuenta${c.ahora ? ' ahora' : ''}">${esc(c.txt)}</span><span>${t.nombre}</span></div>
    <div class="ag-proximo-titulo">${esc(sig.titulo)}</div>
    <div class="ag-proximo-fila"><div class="ag-proximo-datos">
      <span><i class="ti ti-calendar"></i>${esc(fechaLarga(sig.fecha).replace(/^./, m => m.toUpperCase()))}</span>
      <span><i class="ti ti-clock"></i>${esc(rangoHoras(sig))}</span>
      ${sig.lugar ? `<span><i class="ti ti-map-pin"></i>${esc(sig.lugar)}</span>` : ''}
    </div>
    <button type="button" class="ag-btn" id="ag-ver-proximo"><i class="ti ti-eye"></i> Ver detalle</button></div>`;
  document.getElementById('ag-ver-proximo').onclick = () => abrirDetalle(sig);
}

function eventosVisibles() {
  let lista = DIA_SEL ? DEL_MES.concat(PROXIMOS).filter((e, i, a) => e.fecha === DIA_SEL && a.findIndex(x => x.origen === e.origen && x.id === e.id) === i) : PROXIMOS;
  if (!DIA_SEL && !VER_TODO) { const tope = iso(sumarDias(new Date(), DIAS_LISTA)); lista = lista.filter(e => e.fecha <= tope); }
  return lista;
}

function pintarFiltros() {
  const base = eventosVisibles();
  const cuenta = (k) => k === 'todos' ? base.length : base.filter(e => e.categoria === k).length;
  const claves = ['todos', ...Object.keys(TIPOS)].filter(k => k === 'todos' || k === FILTRO || cuenta(k) > 0);
  let html = claves.map(k => `
    <button type="button" class="ag-chip ag-c-${k}${FILTRO === k ? ' activo' : ''}" data-filtro="${k}" aria-pressed="${FILTRO === k}">
      ${k === 'todos' ? '' : '<span class="punto"></span>'}${k === 'todos' ? 'Todos' : TIPOS[k].plural}<span class="n">${cuenta(k)}</span>
    </button>`).join('');
  if (DIA_SEL) html += `<button type="button" class="ag-chip dia" id="ag-quitar-dia"><i class="ti ti-calendar"></i>${esc(fechaLarga(DIA_SEL))}<i class="ti ti-x"></i></button>`;
  const caja = document.getElementById('ag-filtros');
  caja.innerHTML = html;
  caja.querySelectorAll('[data-filtro]').forEach(b => b.onclick = () => { FILTRO = b.dataset.filtro; pintarFiltros(); pintarLista(); });
  const q = document.getElementById('ag-quitar-dia');
  if (q) q.onclick = () => { DIA_SEL = null; pintarFiltros(); pintarLista(); pintarCalendario(); };
}

function pintarLista() {
  const caja = document.getElementById('ag-lista');
  const lista = eventosVisibles().filter(e => FILTRO === 'todos' || e.categoria === FILTRO);
  if (!lista.length) {
    caja.innerHTML = `<div class="ag-vacio"><i class="ti ti-calendar-off"></i>${DIA_SEL ? 'No hay eventos este día.' : `No hay eventos en los próximos ${VER_TODO ? 90 : DIAS_LISTA} días.`}</div>
      ${DIA_SEL ? '' : masBoton()}`;
    enlazarMas();
    return;
  }
  const porDia = new Map();
  lista.forEach(e => { if (!porDia.has(e.fecha)) porDia.set(e.fecha, []); porDia.get(e.fecha).push(e); });
  const ahora = new Date();
  let html = '';
  porDia.forEach((evs, f) => {
    const rel = relativo(f);
    html += `<div class="ag-dia">
      <div class="ag-dia-cab"><span class="ag-dia-rel${rel === 'Hoy' ? ' hoy' : ''}">${esc(rel)}</span><span class="ag-dia-fecha">${esc(fechaLarga(f))}</span></div>
      <div class="ag-dia-cuerpo">${evs.map(e => filaEvento(e, ahora)).join('')}</div>
    </div>`;
  });
  caja.innerHTML = html + (DIA_SEL ? '' : masBoton());
  caja.querySelectorAll('[data-ev]').forEach(b => b.onclick = () => {
    const [origen, id] = b.dataset.ev.split(':');
    const e = lista.find(x => x.origen === origen && String(x.id) === id);
    if (e) abrirDetalle(e);
  });
  enlazarMas();
}
function filaEvento(e, ahora) {
  const t = TIPOS[e.categoria] || TIPOS.reunion;
  const hora = e.hora_inicio
    ? `${hora12(e.hora_inicio)}${e.hora_fin ? `<small>${hora12(e.hora_fin)}</small>` : ''}`
    : '<span class="todo">TODO EL DÍA</span>';
  return `<button type="button" class="ag-evento ag-c-${e.categoria}${fin(e) < ahora ? ' pasado' : ''}" data-ev="${e.origen}:${e.id}">
    <span class="ag-hora">${hora}</span>
    <span class="ag-barra"></span>
    <span class="ag-info">
      <span class="ag-titulo">${esc(e.titulo)}</span>
      <span class="ag-sub">
        ${e.lugar ? `<span><i class="ti ti-map-pin"></i>${esc(e.lugar)}</span>` : ''}
        ${e.personas ? `<span><i class="ti ti-users"></i>${e.personas}</span>` : ''}
        ${e.no_oficio ? `<span><i class="ti ti-file-text"></i>${esc(e.no_oficio)}</span>` : ''}
      </span>
    </span>
    <span class="ag-etq"><i class="ti ${t.icono}"></i> ${t.nombre}</span>
  </button>`;
}
const masBoton = () => VER_TODO ? '' : `<div class="ag-mas"><button type="button" class="ag-btn" id="ag-ver-mas"><i class="ti ti-calendar-plus"></i> Ver los próximos 90 días</button></div>`;
function enlazarMas() { const b = document.getElementById('ag-ver-mas'); if (b) b.onclick = () => { VER_TODO = true; pintarFiltros(); pintarLista(); }; }

function pintarCalendario() {
  const y = MES_CAL.getFullYear(), m = MES_CAL.getMonth();
  document.getElementById('ag-cal-mes').textContent = `${MESES[m]} ${y}`;
  const primero = new Date(y, m, 1);
  const desdeLunes = (primero.getDay() + 6) % 7;
  const ini = sumarDias(primero, -desdeLunes);
  const hoy = hoyIso();
  const porDia = {};
  DEL_MES.forEach(e => { (porDia[e.fecha] ||= []).push(e.categoria); });
  let html = ['L', 'M', 'M', 'J', 'V', 'S', 'D'].map(d => `<span class="ag-cal-dsem">${d}</span>`).join('');
  for (let i = 0; i < 42; i++) {
    const d = sumarDias(ini, i), k = iso(d);
    if (i === 35 && d.getMonth() !== m) break;      // sin 6ª fila vacía
    const cats = [...new Set(porDia[k] || [])].slice(0, 3);
    const cls = ['ag-cal-dia', d.getMonth() !== m && 'fuera', k < hoy && 'pasado', k === hoy && 'hoy', k === DIA_SEL && 'sel'].filter(Boolean).join(' ');
    const n = (porDia[k] || []).length;
    html += `<button type="button" class="${cls}" data-dia="${k}" aria-label="${fechaLarga(k)}${n ? `, ${n} evento${n > 1 ? 's' : ''}` : ''}">${d.getDate()}
      ${cats.length ? `<span class="ag-cal-puntos">${cats.map(c => `<i class="ag-c-${c}"></i>`).join('')}</span>` : ''}</button>`;
  }
  const cal = document.getElementById('ag-cal');
  cal.innerHTML = html;
  cal.querySelectorAll('[data-dia]').forEach(b => b.onclick = () => {
    DIA_SEL = DIA_SEL === b.dataset.dia ? null : b.dataset.dia;
    FILTRO = 'todos';
    pintarFiltros(); pintarLista(); pintarCalendario();
    document.getElementById('ag-filtros').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
}

function pintarResumen() {
  const hoy = hoyIso();
  const finSemana = iso(sumarDias(new Date(), 6 - ((new Date().getDay() + 6) % 7)));
  const finMes = iso(new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0));
  const n = (tope) => PROXIMOS.filter(e => e.fecha <= tope).length;
  document.getElementById('ag-resumen').innerHTML = `
    <div class="ag-num"><b>${n(hoy)}</b><span>Hoy</span></div>
    <div class="ag-num"><b>${n(finSemana)}</b><span>Esta semana</span></div>
    <div class="ag-num"><b>${n(finMes)}</b><span>Este mes</span></div>`;
}

/* ── Ventanas ── */
let ULTIMO_FOCO = null;
function abrirVentana(id) {
  ULTIMO_FOCO = document.activeElement;
  const v = document.getElementById(id);
  v.hidden = false;
  requestAnimationFrame(() => v.classList.add('abierto'));
}
function cerrarVentana(id) {
  const v = document.getElementById(id);
  if (v.hidden) return;
  v.classList.remove('abierto');
  setTimeout(() => { v.hidden = true; }, 180);
  ULTIMO_FOCO?.focus?.();
}

function abrirDetalle(e) {
  const t = TIPOS[e.categoria] || TIPOS.reunion;
  const caja = document.getElementById('ag-det');
  caja.className = `ag-ventana ag-c-${e.categoria}`;
  const esSala = e.origen === 'sala';
  caja.innerHTML = `
    <div class="ag-det-cab">
      <span class="ag-etq"><i class="ti ${t.icono}"></i> ${t.nombre}</span>
      <h2 id="ag-det-titulo">${esc(e.titulo)}</h2>
      <button type="button" class="ag-icono" data-cerrar aria-label="Cerrar"><i class="ti ti-x"></i></button>
    </div>
    <div class="ag-v-cuerpo">
      <div class="ag-det-lista">
        <div><i class="ti ti-calendar"></i><span>${esc(fechaLarga(e.fecha).replace(/^./, m => m.toUpperCase()))}</span></div>
        <div><i class="ti ti-clock"></i><span>${esc(rangoHoras(e))}</span></div>
        ${e.lugar ? `<div><i class="ti ti-map-pin"></i><span>${esc(e.lugar)}</span></div>` : ''}
        ${e.personas ? `<div><i class="ti ti-users"></i><span>${e.personas} persona${e.personas > 1 ? 's' : ''}</span></div>` : ''}
        ${e.no_oficio ? `<div><i class="ti ti-file-text"></i><span>Oficio ${esc(e.no_oficio)}</span></div>` : ''}
      </div>
      ${e.descripcion && (!esSala || e.titulo.endsWith('…')) ? `<p class="ag-det-desc">${esc(e.descripcion)}</p>` : ''}
      ${e.creado_por ? `<p class="ag-det-autor">Registrado por ${esc(e.creado_por)}</p>` : ''}
    </div>
    <div class="ag-v-pie">
      <button type="button" class="ag-btn" id="ag-ics"><i class="ti ti-calendar-down"></i> Agregar a mi calendario</button>
      <button type="button" class="ag-btn izq" id="ag-img"><i class="ti ti-photo-down"></i> Guardar imagen</button>
      ${esSala
        ? `<button type="button" class="ag-btn oro" onclick="location.href='/salas'"><i class="ti ti-door"></i> Abrir Salas</button>`
        : `<button type="button" class="ag-btn peligro" id="ag-borrar"><i class="ti ti-trash"></i> Eliminar</button>
           <button type="button" class="ag-btn oro" id="ag-editar"><i class="ti ti-pencil"></i> Editar</button>`}
    </div>`;
  caja.querySelector('[data-cerrar]').onclick = () => cerrarVentana('ag-v-det');
  document.getElementById('ag-ics').onclick = () => descargarIcs(e);
  const bImg = document.getElementById('ag-img');
  bImg.onclick = async () => {
    bImg.disabled = true;
    try { await guardarImagen(e); }
    catch (err) { window.alert('No se pudo crear la imagen: ' + err.message); }
    finally { if (bImg.isConnected) bImg.disabled = false; }
  };
  if (!esSala) {
    document.getElementById('ag-editar').onclick = () => { cerrarVentana('ag-v-det'); setTimeout(() => abrirFormulario(e), 190); };
    const borrar = document.getElementById('ag-borrar');
    borrar.onclick = async () => {
      if (!borrar.classList.contains('confirmar')) {
        borrar.classList.add('confirmar');
        borrar.innerHTML = '<i class="ti ti-alert-triangle"></i> ¿Eliminar? Confirmar';
        setTimeout(() => { if (borrar.isConnected) { borrar.classList.remove('confirmar'); borrar.innerHTML = '<i class="ti ti-trash"></i> Eliminar'; } }, 4000);
        return;
      }
      borrar.disabled = true;
      try { await api(`/agenda/${e.id}`, { method: 'DELETE' }); cerrarVentana('ag-v-det'); await recargar(); }
      catch (err) { borrar.disabled = false; window.alert(err.message); }
    };
  }
  abrirVentana('ag-v-det');
  caja.querySelector('[data-cerrar]').focus();
}

function pintarCats(sel) {
  const caja = document.getElementById('ag-cats');
  caja.innerHTML = CATS_EDITABLES.map(k => `
    <button type="button" class="ag-chip ag-c-${k}${k === sel ? ' activo' : ''}" role="radio" aria-checked="${k === sel}" data-cat="${k}">
      <span class="punto"></span>${TIPOS[k].nombre}</button>`).join('');
  caja.querySelectorAll('[data-cat]').forEach(b => b.onclick = () => pintarCats(b.dataset.cat));
  caja.dataset.valor = sel;
}

function abrirFormulario(e = null, fecha = null) {
  EDITANDO = e;
  const f = document.getElementById('ag-form');
  f.reset();
  document.getElementById('ag-form-titulo').textContent = e ? 'Editar evento' : 'Nuevo evento';
  document.getElementById('ag-form-error').textContent = '';
  f.titulo.value = e?.titulo || '';
  f.fecha.value = e?.fecha || fecha || DIA_SEL || hoyIso();
  f.hora_inicio.value = e ? (e.hora_inicio || '') : '10:00';
  f.hora_fin.value = e ? (e.hora_fin || '') : '11:00';
  f.lugar.value = e?.lugar || '';
  f.descripcion.value = e?.descripcion || '';
  f.todo_el_dia.checked = !!e && !e.hora_inicio;
  alternarHoras();
  pintarCats(e?.categoria || 'reunion');
  abrirVentana('ag-v-form');
  setTimeout(() => f.titulo.focus(), 60);
}
function alternarHoras() {
  const f = document.getElementById('ag-form');
  f.hora_inicio.disabled = f.hora_fin.disabled = f.todo_el_dia.checked;
}

async function guardar(ev) {
  ev.preventDefault();
  const f = ev.target;
  const err = document.getElementById('ag-form-error');
  const datos = {
    titulo: f.titulo.value.trim(), fecha: f.fecha.value, todo_el_dia: f.todo_el_dia.checked,
    hora_inicio: f.hora_inicio.value, hora_fin: f.hora_fin.value,
    lugar: f.lugar.value.trim(), descripcion: f.descripcion.value.trim(),
    categoria: document.getElementById('ag-cats').dataset.valor,
  };
  if (!datos.titulo) { err.textContent = 'Escribe el título del evento.'; f.titulo.focus(); return; }
  if (!datos.fecha) { err.textContent = 'Elige la fecha.'; f.fecha.focus(); return; }
  if (!datos.todo_el_dia && !datos.hora_inicio) { err.textContent = 'Indica la hora de inicio o marca «Todo el día».'; f.hora_inicio.focus(); return; }
  if (!datos.todo_el_dia && datos.hora_fin && datos.hora_fin <= datos.hora_inicio) { err.textContent = 'La hora de término debe ser posterior a la de inicio.'; f.hora_fin.focus(); return; }
  const btn = document.getElementById('ag-guardar');
  btn.disabled = true; err.textContent = '';
  try {
    await api(EDITANDO ? `/agenda/${EDITANDO.id}` : '/agenda', { method: EDITANDO ? 'PUT' : 'POST', body: JSON.stringify(datos) });
    cerrarVentana('ag-v-form');
    const d = deIso(datos.fecha);
    if (d.getMonth() !== MES_CAL.getMonth() || d.getFullYear() !== MES_CAL.getFullYear()) MES_CAL = new Date(d.getFullYear(), d.getMonth(), 1);
    await recargar();
  } catch (e) {
    err.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

/* ── Exportar a calendario (.ics: Outlook, Google, celular) ── */
function descargarIcs(e) {
  const sello = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}00`;
  const txt = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/[,;]/g, m => '\\' + m);
  const dia = e.fecha.replace(/-/g, '');
  const cuando = e.hora_inicio
    ? [`DTSTART:${sello(inicio(e))}`, `DTEND:${sello(fin(e))}`]
    : [`DTSTART;VALUE=DATE:${dia}`, `DTEND;VALUE=DATE:${iso(sumarDias(deIso(e.fecha), 1)).replace(/-/g, '')}`];
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//SEBISO//Agenda Coordinacion//ES', 'BEGIN:VEVENT',
    `UID:${e.origen}-${e.id}@sebiso-correspondencia`, `DTSTAMP:${sello(new Date())}`, ...cuando,
    `SUMMARY:${txt(e.titulo)}`, e.lugar ? `LOCATION:${txt(e.lugar)}` : '', e.descripcion ? `DESCRIPTION:${txt(e.descripcion)}` : '',
    'END:VEVENT', 'END:VCALENDAR'].filter(Boolean).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' }));
  a.download = `${e.titulo.slice(0, 50).replace(/[^\w\sáéíóúñÁÉÍÓÚÑ-]/g, '').trim() || 'evento'}.ics`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ── Imagen del evento (PNG) para mandarla por WhatsApp ──
   Se dibuja en un canvas con el estilo de la ventana de detalle. En celular
   abre «Compartir» (Guardar imagen → galería, o directo a WhatsApp); en
   computadora se descarga el PNG. */
function glifo(clase) {
  const i = document.createElement('i');
  i.className = 'ti ' + clase;
  i.style.cssText = 'position:absolute;left:-9999px';
  document.body.appendChild(i);
  const c = getComputedStyle(i, '::before').content.replace(/^["']|["']$/g, '');
  i.remove();
  return c && c !== 'none' ? c : '';
}
function partirTexto(ctx, texto, ancho) {
  const lineas = [];
  String(texto).split(/\n/).forEach(parrafo => {
    let linea = '';
    parrafo.split(/\s+/).filter(Boolean).forEach(pal => {
      const prueba = linea ? linea + ' ' + pal : pal;
      if (linea && ctx.measureText(prueba).width > ancho) { lineas.push(linea); linea = pal; }
      else linea = prueba;
    });
    lineas.push(linea);
  });
  return lineas;
}
function rectRedondo(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
async function guardarImagen(e) {
  const t = TIPOS[e.categoria] || TIPOS.reunion;
  const color = getComputedStyle(document.documentElement).getPropertyValue('--ag-' + (TIPOS[e.categoria] ? e.categoria : 'reunion')).trim() || '#5F2132';
  await Promise.all(['800 27px Montserrat', '500 16px Montserrat', '500 14px Montserrat', '700 13px Montserrat', '20px tabler-icons']
    .map(f => document.fonts.load(f).catch(() => {})));

  const W = 540, P = 34, ANCHO = W - P * 2, ESC = 2;
  const medir = document.createElement('canvas').getContext('2d');
  const filas = [
    ['ti-calendar', fechaLarga(e.fecha).replace(/^./, m => m.toUpperCase())],
    ['ti-clock', rangoHoras(e)],
    e.lugar ? ['ti-map-pin', e.lugar] : null,
    e.no_oficio ? ['ti-file-text', 'Oficio ' + e.no_oficio] : null,
  ].filter(Boolean);
  const esSala = e.origen === 'sala';
  const desc = e.descripcion && (!esSala || e.titulo.endsWith('…'))
    ? e.descripcion.split(/\n/).filter(l => !/^\s*archivo\s*:/i.test(l)).join('\n').trim() : '';

  medir.font = '800 27px Montserrat';
  const lTitulo = partirTexto(medir, e.titulo, ANCHO);
  medir.font = '500 16px Montserrat';
  const lFilas = filas.map(([, txt]) => partirTexto(medir, txt, ANCHO - 34));
  medir.font = '500 14px Montserrat';
  const lDesc = desc ? partirTexto(medir, desc, ANCHO - 36) : [];

  let H = 8 + 30;                                  // franja de color + margen
  H += 30 + 18;                                    // etiqueta
  H += lTitulo.length * 34 + 22;                   // título
  H += 1 + 22;                                     // línea
  lFilas.forEach(l => { H += l.length * 23 + 14; });
  if (lDesc.length) H += 8 + lDesc.length * 22 + 36;
  H += 24 + 44;                                    // pie

  const cv = document.createElement('canvas');
  cv.width = W * ESC; cv.height = H * ESC;
  const ctx = cv.getContext('2d');
  ctx.scale(ESC, ESC);
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = color; ctx.fillRect(0, 0, W, 8);

  let y = 38;
  const ico = glifo(t.icono);
  ctx.font = '700 13px Montserrat';
  const anchoEtq = ctx.measureText(t.nombre).width + (ico ? 46 : 26);
  ctx.save(); ctx.globalAlpha = .11; ctx.fillStyle = color; rectRedondo(ctx, P, y, anchoEtq, 30, 15); ctx.fill(); ctx.restore();
  ctx.fillStyle = color;
  let x = P + 13;
  if (ico) { ctx.font = '15px tabler-icons'; ctx.fillText(ico, x, y + 7.5); x += 20; }
  ctx.font = '700 13px Montserrat'; ctx.fillText(t.nombre, x, y + 8.5);
  y += 30 + 18;

  ctx.fillStyle = '#3D1420'; ctx.font = '800 27px Montserrat';
  lTitulo.forEach(l => { ctx.fillText(l, P, y); y += 34; });
  y += 22;
  ctx.fillStyle = '#F1E7DA'; ctx.fillRect(P, y, ANCHO, 1); y += 1 + 22;

  filas.forEach(([clase], i) => {
    const g = glifo(clase);
    if (g) { ctx.fillStyle = '#A9824C'; ctx.font = '20px tabler-icons'; ctx.fillText(g, P, y + 0.5); }
    ctx.fillStyle = '#3D1420'; ctx.font = '500 16px Montserrat';
    lFilas[i].forEach(l => { ctx.fillText(l, P + 34, y + 2); y += 23; });
    y += 14;
  });

  if (lDesc.length) {
    y += 8;
    const alto = lDesc.length * 22 + 36;
    ctx.fillStyle = '#FAF5EE'; rectRedondo(ctx, P, y, ANCHO, alto, 14); ctx.fill();
    ctx.fillStyle = '#6B5A60'; ctx.font = '500 14px Montserrat';
    let yy = y + 18;
    lDesc.forEach(l => { ctx.fillText(l, P + 18, yy); yy += 22; });
    y += alto;
  }

  y += 24;
  ctx.fillStyle = '#F1E7DA'; ctx.fillRect(0, y, W, 1);
  ctx.fillStyle = '#FDFBF8'; ctx.fillRect(0, y + 1, W, H - y - 1);
  ctx.fillStyle = '#7C5D31'; ctx.font = '700 11.5px Montserrat';
  ctx.fillText('AGENDA · COORDINACIÓN ADMINISTRATIVA · SEBISO', P, y + 16);

  const blob = await new Promise((ok, mal) => cv.toBlob(b => b ? ok(b) : mal(new Error('canvas vacío')), 'image/png'));
  const nombre = `${e.fecha} ${e.titulo.slice(0, 50).replace(/[^\w\sáéíóúñÁÉÍÓÚÑ-]/g, '').trim() || 'evento'}.png`;
  const archivo = new File([blob], nombre, { type: 'image/png' });
  const celular = window.matchMedia('(pointer: coarse)').matches;
  if (celular && navigator.canShare?.({ files: [archivo] })) {
    try { await navigator.share({ files: [archivo] }); return; }
    catch (err) { if (err.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = nombre;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ── Inicio ── */
document.addEventListener('DOMContentLoaded', () => {
  if (!verificarAcceso()) return;
  const fecha = document.getElementById('header-fecha');
  if (fecha) { const h = new Date().toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }); fecha.textContent = h.charAt(0).toUpperCase() + h.slice(1); }
  const yo = document.getElementById('header-usuario');
  if (yo) yo.innerHTML = `<i class="ti ti-user-circle"></i> ${esc(USUARIO?.nombre || USUARIO?.username || '')}`;

  MES_CAL = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  document.getElementById('ag-btn-nuevo').onclick = () => abrirFormulario();
  document.getElementById('ag-btn-hoy').onclick = async () => {
    DIA_SEL = null; FILTRO = 'todos';
    const hoy = new Date();
    if (MES_CAL.getMonth() !== hoy.getMonth() || MES_CAL.getFullYear() !== hoy.getFullYear()) { MES_CAL = new Date(hoy.getFullYear(), hoy.getMonth(), 1); await cargarMes().catch(() => {}); }
    pintarTodo();
  };
  const moverMes = async (n) => { MES_CAL = new Date(MES_CAL.getFullYear(), MES_CAL.getMonth() + n, 1); pintarCalendario(); try { await cargarMes(); pintarCalendario(); } catch (e) { /* se queda el mes sin puntos */ } };
  document.getElementById('ag-cal-ant').onclick = () => moverMes(-1);
  document.getElementById('ag-cal-sig').onclick = () => moverMes(1);

  const f = document.getElementById('ag-form');
  f.addEventListener('submit', guardar);
  f.todo_el_dia.addEventListener('change', alternarHoras);
  f.hora_inicio.addEventListener('change', () => {
    if (!f.hora_inicio.value) return;
    const [h, m] = f.hora_inicio.value.split(':').map(Number);
    if (!f.hora_fin.value || f.hora_fin.value <= f.hora_inicio.value) f.hora_fin.value = `${pad(Math.min(23, h + 1))}:${pad(m)}`;
  });
  document.querySelectorAll('#ag-v-form [data-cerrar]').forEach(b => b.onclick = () => cerrarVentana('ag-v-form'));
  ['ag-v-form', 'ag-v-det'].forEach(id => document.getElementById(id).addEventListener('mousedown', (e) => { if (e.target.id === id) cerrarVentana(id); }));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { cerrarVentana('ag-v-form'); cerrarVentana('ag-v-det'); } });

  recargar();
  setInterval(pintarProximo, 30000);   // la cuenta regresiva se mantiene al día
});
window.addEventListener('pageshow', (e) => { if (e.persisted) verificarAcceso(); });

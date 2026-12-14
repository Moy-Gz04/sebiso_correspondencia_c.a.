/* ═══════════════════════════════════════════════════
   SBIS — Control de Asistencia (Recursos Humanos)
   Captura de incidencias, catálogo de personal y RI en PDF.
   El servidor decide quién entra (/api/asistencia/acceso).
   ═══════════════════════════════════════════════════ */
const API = window.location.origin + '/api';
const POR_PAG = 12;
const MESES = ['ENERO', 'FEBRERO', 'MARZO', 'ABRIL', 'MAYO', 'JUNIO', 'JULIO', 'AGOSTO', 'SEPTIEMBRE', 'OCTUBRE', 'NOVIEMBRE', 'DICIEMBRE'];
const IMPRESO = {
  'ASISTENCIA INTERMEDIA': 'ASISTENCIA MÉDICA', 'ASISTENCIA MÉDICA COMPLETA': 'ASISTENCIA MÉDICA', 'ASISTENCIA MÉDICA SALIDA': 'ASISTENCIA MÉDICA',
  'OFICIOS DE COMISIÓN': 'COMISIÓN', 'FALTAS': 'FALTA', 'LICENCIAS MEDICAS': 'LICENCIA MÉDICA',
  'VACACIONES PRIMER PERIODO ENERO-JUNIO': 'VACACIONES', 'VACACIONES SEGUNDO PERIODO (JULIO-OCTUBRE)': 'VACACIONES',
};

let TOKEN = null, USUARIO = null;
let CAT = { tipos: [], adscripciones: [], generados: [], hoy: '', quincenaActual: '' };
let PERSONAL = [];
let INCIDENCIAS = [];
let ELEGIDAS = [];           // personas elegidas en Capturar
let SUG = [], SUG_I = -1;    // sugerencias del buscador
let EDIT_INC = null, EDIT_PER = null, HIST_PER = null;
let TAB = 'capturar';
const PAG = { i: 1, p: 1, h: 1 };
let HIST_ITEMS = [];

/* ── Utilidades ── */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sinAcentos = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
const nombreCompleto = p => [p.nombre, p.ap_paterno, p.ap_materno].filter(Boolean).join(' ');
const numSinCeros = n => String(n || '').replace(/^0+(?=\d)/, '');

function quincenaDe(f) {
  const [a, m, d] = String(f).slice(0, 10).split('-').map(Number);
  return `${a}-${String(m).padStart(2, '0')}-${d < 16 ? 1 : 2}`;
}
function etiquetaQuincena(q, corta) {
  const m = /^(\d{4})-(\d{2})-([12])$/.exec(q || '');
  if (!m) return q;
  const mes = MESES[+m[2] - 1];
  return corta ? `${m[3] === '1' ? '1ra' : '2da'} quincena de ${mes.toLowerCase()} ${m[1]}`
               : `${m[3] === '1' ? '1RA' : '2DA'} QUINCENA DE ${mes} DE ${m[1]}`;
}
function fechasTexto(ini, fin) {
  const a = new Date(ini + 'T12:00:00Z'), b = new Date((fin || ini) + 'T12:00:00Z');
  const dd = d => String(d.getUTCDate()).padStart(2, '0');
  const unirY = arr => arr.length === 1 ? arr[0] : arr.slice(0, -1).join(', ') + ' Y ' + arr[arr.length - 1];
  const dias = [];
  for (let d = new Date(a); d <= b && dias.length < 400; d.setUTCDate(d.getUTCDate() + 1)) dias.push(new Date(d));
  if (dias.length <= 1) return `${dd(a)} DE ${MESES[a.getUTCMonth()]}`;
  if (dias.length > 5) return a.getUTCMonth() === b.getUTCMonth()
    ? `DEL ${dd(a)} AL ${dd(b)} DE ${MESES[b.getUTCMonth()]}`
    : `DEL ${dd(a)} DE ${MESES[a.getUTCMonth()]} AL ${dd(b)} DE ${MESES[b.getUTCMonth()]}`;
  const g = [];
  dias.forEach(d => { const u = g[g.length - 1]; if (u && u.m === d.getUTCMonth()) u.d.push(dd(d)); else g.push({ m: d.getUTCMonth(), d: [dd(d)] }); });
  const partes = g.map(x => `${unirY(x.d)} DE ${MESES[x.m]}`);
  return partes.length === 1 ? partes[0] : partes.slice(0, -1).join(', ') + ' Y ' + partes[partes.length - 1];
}
function diasEntre(ini, fin) { return Math.round((new Date(fin) - new Date(ini)) / 86400000) + 1; }

function toast(msg, error) {
  const t = $('as-toast');
  t.innerHTML = `<i class="ti ${error ? 'ti-alert-circle' : 'ti-circle-check'}"></i> ${esc(msg)}`;
  t.classList.toggle('error', !!error);
  t.classList.add('visible');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('visible'), error ? 5000 : 3200);
}

/* ── Sesión ── */
function cerrarSesion() {
  localStorage.removeItem('sbis_token');
  localStorage.removeItem('sbis_usuario');
  window.location.href = '/login';
}
async function apiFetch(url, op = {}) {
  const res = await fetch(url, { ...op, headers: { ...(op.headers || {}), Authorization: `Bearer ${TOKEN}` } });
  if (res.status === 401) { cerrarSesion(); throw new Error('Sesión expirada'); }
  return res;
}
async function apiJSON(url, op = {}) {
  if (op.body && typeof op.body !== 'string') { op.body = JSON.stringify(op.body); op.headers = { 'Content-Type': 'application/json' }; }
  const res = await apiFetch(url, op);
  let data = {};
  try { data = await res.json(); } catch { /* respuesta no JSON */ }
  if (!res.ok) throw new Error(data.mensaje || 'No se pudo completar la acción.');
  return data;
}

/* Alturas de lo que queda fijo arriba (menú, pestañas, barra de filtros),
   para que cada capa se pegue justo debajo de la anterior. */
function fijarTope() {
  const raiz = document.documentElement.style;
  raiz.setProperty('--as-top', (document.querySelector('.barra-menu')?.offsetHeight || 0) + 'px');
  raiz.setProperty('--as-tabs-h', (document.querySelector('.as-tabs')?.offsetHeight || 0) + 14 + 'px');
  const barra = document.querySelector('.as-panel:not([hidden]) .as-barra');
  raiz.setProperty('--as-barra-h', (barra ? barra.offsetHeight + 12 : 0) + 'px');
}
async function iniciar() {
  // El encabezado de la tabla de incidencias se queda pegado debajo del menú (que también es fijo)
  fijarTope(); window.addEventListener('resize', fijarTope);
  TOKEN = localStorage.getItem('sbis_token');
  try { USUARIO = JSON.parse(localStorage.getItem('sbis_usuario') || 'null'); } catch { USUARIO = null; }
  if (!TOKEN || !USUARIO) { location.href = '/login'; return; }
  $('header-usuario').innerHTML = `<span class="ico-usuario"><i class="ti ti-user-circle"></i></span><span>${esc(USUARIO.username)}</span>`;
  $('header-fecha').textContent = new Date().toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

  const acceso = await apiJSON(API + '/asistencia/acceso').catch(() => ({ ok: false }));
  if (!acceso.ok) { location.href = '/usuario'; return; }

  try {
    [CAT, { items: PERSONAL }] = await Promise.all([apiJSON(API + '/asistencia/catalogos'), apiJSON(API + '/asistencia/personal')]);
  } catch (e) { toast(e.message, true); return; }

  llenarSelects();
  $('c-ini').value = CAT.hoy; $('c-fin').value = CAT.hoy;
  actualizarQuincenaCaptura();
  // Sugerencia: el RI que toca es el de la quincena actual
  $('r-quin').value = CAT.quincenaActual; $('i-quin').value = CAT.quincenaActual;
  const tab = (location.hash || '').slice(1);
  verTab(['capturar', 'incidencias', 'personal', 'pdfs', 'ri'].includes(tab) ? tab : 'capturar');
}

function listaQuincenas() {
  const anio = +CAT.hoy.slice(0, 4);
  const qs = [];
  for (const a of [anio + 1, anio, anio - 1]) for (let m = 12; m >= 1; m--) for (const h of [2, 1]) qs.push(`${a}-${String(m).padStart(2, '0')}-${h}`);
  // Solo hasta la quincena siguiente a la actual
  const lim = siguienteQuincena(CAT.quincenaActual);
  return qs.filter(q => q <= lim);
}
function siguienteQuincena(q) {
  const [a, m, h] = q.split('-').map(Number);
  if (h === 1) return `${a}-${String(m).padStart(2, '0')}-2`;
  return m === 12 ? `${a + 1}-01-1` : `${a}-${String(m + 1).padStart(2, '0')}-1`;
}
function llenarSelects() {
  const op = t => `<option value="${esc(t.tipo)}">${esc(t.tipo)}</option>`;
  const tipos = `<optgroup label="Incidencias · van en el RI">${CAT.tipos.filter(t => t.seccion === 'ri').map(op).join('')}</optgroup>`
              + `<optgroup label="Licencias · reporte aparte">${CAT.tipos.filter(t => t.seccion === 'lic').map(op).join('')}</optgroup>`;
  $('c-tipo').innerHTML = tipos;
  $('c-tipo').value = 'OFICIOS DE COMISIÓN';
  $('mi-tipo').innerHTML = tipos;
  $('i-tipo').innerHTML = '<option value="">Todos los tipos</option>' + tipos;
  const qs = listaQuincenas().map(q => `<option value="${q}">${etiquetaQuincena(q, true)}${q === CAT.quincenaActual ? ' (actual)' : ''}</option>`).join('');
  ['c-quin', 'mi-quin', 'i-quin', 'r-quin'].forEach(id => $(id).innerHTML = qs);
  $('lista-ads').innerHTML = CAT.adscripciones.map(a => `<option value="${esc(a)}">`).join('');
  window.asMejorarSelects?.();
}

/* ── Secciones ── */
function verTab(tab) {
  TAB = tab;
  document.querySelectorAll('.as-tab').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  ['capturar', 'incidencias', 'personal', 'pdfs', 'ri'].forEach(t => $('tab-' + t).hidden = t !== tab);
  history.replaceState(null, '', '#' + tab);
  fijarTope();
  if (tab === 'incidencias') cargarIncidencias();
  if (tab === 'personal') pintarPersonal(1);
  if (tab === 'ri') cargarResumenRI();
  if (tab === 'pdfs') cargarPdfs();
  if (tab === 'capturar') { actualizarContador(); setTimeout(() => $('c-buscar').focus(), 50); }
}

/* ═══ CAPTURAR ═══ */
function alCambiarInicio() {
  const ini = $('c-ini').value;
  if (ini && (!$('c-fin').value || $('c-fin').value < ini)) $('c-fin').value = ini;
  actualizarQuincenaCaptura();
}
/* Quincena automática: la de la fecha de inicio. Si el RI de esa quincena
   ya se generó, se manda a la quincena actual (es lo que se hacía a mano
   con las comisiones que llegan tarde). */
function actualizarQuincenaCaptura() {
  const ini = $('c-ini').value;
  const ayuda = $('c-quin-ayuda');
  if (!ini) { ayuda.textContent = ''; actualizarResumenFechas(); return; }
  let q = quincenaDe(ini);
  ayuda.textContent = 'Automática según la fecha de inicio';
  const generado = CAT.generados.find(g => g.quincena === q);
  if (generado && q < CAT.quincenaActual) {
    q = CAT.quincenaActual;
    ayuda.textContent = `El RI de ${etiquetaQuincena(quincenaDe(ini), true)} ya se generó: va en la actual`;
  }
  if (![...$('c-quin').options].some(o => o.value === q)) $('c-quin').insertAdjacentHTML('afterbegin', `<option value="${q}">${etiquetaQuincena(q, true)}</option>`);
  $('c-quin').value = q;
  actualizarResumenFechas();
}
function actualizarResumenFechas() {
  const ini = $('c-ini').value, fin = $('c-fin').value || ini;
  if (!ini) { $('c-preview').textContent = '—'; return; }
  if (fin < ini) { $('c-preview').innerHTML = '<small>La fecha de término es anterior al inicio</small>'; return; }
  const tipo = $('c-tipo').value;
  const lic = CAT.tipos.find(t => t.tipo === tipo)?.seccion === 'lic';
  $('c-preview').innerHTML = `${esc(IMPRESO[tipo] || tipo)} · ${esc(fechasTexto(ini, fin))} <small>(${diasEntre(ini, fin)} día${diasEntre(ini, fin) > 1 ? 's' : ''}${lic ? ' · reporte de licencias' : ''})</small>`;
}

function buscarPersonas(txt, soloActivos = true) {
  const q = sinAcentos(txt).trim();
  if (!q) return [];
  const palabras = q.split(/\s+/);
  const qNum = q.replace(/^0+/, '');
  return PERSONAL.filter(p => {
    if (soloActivos && !p.activo) return false;
    const base = sinAcentos(`${nombreCompleto(p)} ${p.rfc} ${p.adscripcion}`);
    return palabras.every(w => base.includes(w)) || (qNum && numSinCeros(p.num_empleado) === qNum);
  });
}
function sugerirPersonas(txt) {
  SUG = buscarPersonas(txt).filter(p => !ELEGIDAS.some(e => e.id === p.id)).slice(0, 6);
  SUG_I = SUG.length ? 0 : -1;
  pintarSugerencias();
}
function pintarSugerencias() {
  const box = $('c-sugerencias');
  if (!SUG.length) {
    box.classList.toggle('visible', !!$('c-buscar').value.trim());
    box.innerHTML = $('c-buscar').value.trim() ? '<div class="as-sug"><span class="as-sug-meta">Sin coincidencias. Si es alguien nuevo, agrégalo en «Personal».</span></div>' : '';
    return;
  }
  box.innerHTML = SUG.map((p, i) => `
    <button type="button" class="as-sug ${i === SUG_I ? 'activa' : ''}" onmousedown="event.preventDefault()" onclick="elegirPersona(${p.id})">
      <span class="as-sug-txt"><span class="as-sug-nombre">${esc(nombreCompleto(p))}</span>
      <span class="as-sug-meta">${esc(numSinCeros(p.num_empleado) || 's/n')} · ${esc(p.rfc || 'sin RFC')} · ${esc(p.adscripcion || '')}</span></span>
      ${etiquetaClas(p)}
    </button>`).join('');
  box.classList.add('visible');
}
function teclaSugerencias(e) {
  if (e.key === 'ArrowDown' && SUG.length) { e.preventDefault(); SUG_I = (SUG_I + 1) % SUG.length; pintarSugerencias(); }
  else if (e.key === 'ArrowUp' && SUG.length) { e.preventDefault(); SUG_I = (SUG_I - 1 + SUG.length) % SUG.length; pintarSugerencias(); }
  else if (e.key === 'Enter') { e.preventDefault(); if (SUG[SUG_I]) elegirPersona(SUG[SUG_I].id); }
  else if (e.key === 'Escape') { $('c-sugerencias').classList.remove('visible'); }
}
document.addEventListener('click', e => { if (!e.target.closest('.as-buscar-persona')) $('c-sugerencias')?.classList.remove('visible'); });

function elegirPersona(id) {
  const p = PERSONAL.find(x => x.id === id);
  if (p && !ELEGIDAS.some(e => e.id === id)) ELEGIDAS.push(p);
  $('c-buscar').value = ''; SUG = []; pintarSugerencias(); pintarElegidas();
  $('c-buscar').focus();
}
function quitarElegida(id) { ELEGIDAS = ELEGIDAS.filter(e => e.id !== id); pintarElegidas(); }
function pintarElegidas() {
  $('c-elegidas').innerHTML = ELEGIDAS.length
    ? ELEGIDAS.map(p => `<span class="as-chip-per">${esc(nombreCompleto(p))}<button type="button" title="Quitar" onclick="quitarElegida(${p.id})"><i class="ti ti-x"></i></button></span>`).join('')
    : '<span class="as-vacio-mini">Nadie seleccionado todavía</span>';
  $('c-guardar').innerHTML = `<i class="ti ti-device-floppy"></i> Guardar incidencia${ELEGIDAS.length > 1 ? ` (${ELEGIDAS.length} personas)` : ''}`;
}
function limpiarCaptura() {
  ELEGIDAS = []; pintarElegidas();
  $('c-obs').value = ''; $('c-buscar').value = '';
  $('c-ini').value = CAT.hoy; $('c-fin').value = CAT.hoy;
  actualizarQuincenaCaptura();
}
async function guardarCaptura() {
  if (!ELEGIDAS.length) { toast('Elige al menos a una persona.', true); $('c-buscar').focus(); return; }
  const btn = $('c-guardar'); btn.disabled = true;
  try {
    const r = await apiJSON(API + '/asistencia/incidencias', { method: 'POST', body: {
      personal_ids: ELEGIDAS.map(p => p.id), tipo: $('c-tipo').value, fecha_inicio: $('c-ini').value,
      fecha_fin: $('c-fin').value || $('c-ini').value, quincena: $('c-quin').value, observaciones: $('c-obs').value } });
    toast(`Guardado: ${r.creados} incidencia${r.creados === 1 ? '' : 's'} en la ${etiquetaQuincena(r.quincena, true)}${r.omitidos ? ` · ${r.omitidos} ya estaba${r.omitidos === 1 ? '' : 'n'} capturada${r.omitidos === 1 ? '' : 's'}` : ''}.`);
    // Se conservan tipo y fechas (lo normal es capturar varias seguidas)
    ELEGIDAS = []; pintarElegidas(); $('c-obs').value = '';
    actualizarContador(true);
    $('c-buscar').focus();
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; }
}
async function actualizarContador(recargar) {
  try {
    if (recargar || !INCIDENCIAS._q || INCIDENCIAS._q !== CAT.quincenaActual) {
      const { items } = await apiJSON(API + '/asistencia/incidencias?quincena=' + CAT.quincenaActual);
      INCIDENCIAS = items; INCIDENCIAS._q = CAT.quincenaActual;
    }
    $('c-contador').innerHTML = `<i class="ti ti-calendar-stats"></i> ${INCIDENCIAS.length} incidencias en la ${etiquetaQuincena(CAT.quincenaActual, true)}`;
  } catch { /* solo informativo */ }
}

/* ═══ INCIDENCIAS ═══ */
async function cargarIncidencias() {
  const q = $('i-quin').value;
  $('i-body').innerHTML = '<tr><td colspan="6" class="as-tabla-vacia">Cargando…</td></tr>';
  try {
    const { items } = await apiJSON(API + '/asistencia/incidencias?quincena=' + q);
    INCIDENCIAS = items; INCIDENCIAS._q = q;
    pintarIncidencias(1);
  } catch (e) { toast(e.message, true); }
}
const esHonorarios = p => /HONORARIOS/i.test(p.clasificacion || '');
/* Honorarios se identifica a simple vista; «No va en RI» solo si alguien
   que no es de honorarios también está fuera del RI. */
function etiquetaClas(p, sinHonorarios) {
  if (esHonorarios(p)) return sinHonorarios ? '' : '<span class="as-tag as-tag-hon" title="Honorarios: no va en el RI de la Oficialía Mayor"><i class="ti ti-briefcase"></i> Honorarios</span>';
  return p.en_ri ? '' : '<span class="as-tag as-tag-fuera" title="Marcado para no ir en el RI">No va en RI</span>';
}
function incidenciasFiltradas() {
  const tipo = $('i-tipo').value, txt = sinAcentos($('i-buscar').value).trim(), clas = $('i-clas').value;
  return INCIDENCIAS.filter(i => (!tipo || i.tipo === tipo) &&
    (!clas || (clas === 'hon' ? esHonorarios(i) : !esHonorarios(i))) &&
    (!txt || txt.split(/\s+/).every(w => sinAcentos(`${nombreCompleto(i)} ${i.rfc} ${i.num_empleado}`).includes(w))));
}
function pintarIncidencias(pag) {
  if (pag) PAG.i = pag;
  const lista = incidenciasFiltradas();
  const nHon = lista.filter(esHonorarios).length;
  $('i-total').textContent = `${lista.length} registro${lista.length === 1 ? '' : 's'}${nHon && nHon < lista.length ? ` · ${nHon} de honorarios` : ''}`;
  const pagina = lista; // todas de corrido, sin páginas
  $('i-body').innerHTML = pagina.length ? pagina.map(i => `
    <tr>
      <td class="as-num">${esc(numSinCeros(i.num_empleado) || '—')}</td>
      <td>${esc(nombreCompleto(i))} ${etiquetaClas(i)}<span class="as-sub">${esc(i.observaciones || '')}</span></td>
      <td>${esc(IMPRESO[i.tipo] || i.tipo)}${IMPRESO[i.tipo] && IMPRESO[i.tipo] !== i.tipo ? `<span class="as-sub">${esc(i.tipo)}</span>` : ''}</td>
      <td>${esc(fechasTexto(i.fecha_inicio, i.fecha_fin))}</td>
      <td class="as-num">${i.dias}</td>
      <td class="as-acc">
        <button class="as-btn-mini" title="Editar" onclick="abrirIncidencia(${i.id})"><i class="ti ti-edit"></i></button>
        <button class="as-btn-mini peligro" title="Eliminar" onclick="confirmarEliminarInc(${i.id})"><i class="ti ti-trash"></i></button>
      </td>
    </tr>`).join('') : '<tr><td colspan="6" class="as-tabla-vacia">No hay incidencias con esos filtros.</td></tr>';
  $('i-paginas').innerHTML = '';
}
function pintarPaginas(id, total, actual, fn) {
  const n = Math.ceil(total / POR_PAG);
  if (n <= 1) { $(id).innerHTML = ''; return; }
  const ini = Math.max(1, Math.min(actual - 3, n - 6)), fin = Math.min(n, ini + 6);
  let h = `<button class="as-pag" ${actual === 1 ? 'disabled' : ''} onclick="${fn}(${actual - 1})" title="Anterior"><i class="ti ti-chevron-left"></i></button>`;
  for (let i = ini; i <= fin; i++) h += `<button class="as-pag ${i === actual ? 'on' : ''}" onclick="${fn}(${i})">${i}</button>`;
  h += `<button class="as-pag" ${actual === n ? 'disabled' : ''} onclick="${fn}(${actual + 1})" title="Siguiente"><i class="ti ti-chevron-right"></i></button>`;
  $(id).innerHTML = h;
}
function abrirIncidencia(id) {
  const i = INCIDENCIAS.find(x => x.id === id); if (!i) return;
  EDIT_INC = i;
  $('mi-persona').textContent = nombreCompleto(i);
  $('mi-tipo').value = i.tipo; $('mi-ini').value = i.fecha_inicio; $('mi-fin').value = i.fecha_fin;
  if (![...$('mi-quin').options].some(o => o.value === i.quincena)) $('mi-quin').insertAdjacentHTML('afterbegin', `<option value="${i.quincena}">${etiquetaQuincena(i.quincena, true)}</option>`);
  $('mi-quin').value = i.quincena; $('mi-obs').value = i.observaciones || '';
  abrirModal('m-inc');
}
async function guardarEdicionInc() {
  try {
    await apiJSON(API + '/asistencia/incidencias/' + EDIT_INC.id, { method: 'PUT', body: {
      tipo: $('mi-tipo').value, fecha_inicio: $('mi-ini').value, fecha_fin: $('mi-fin').value, quincena: $('mi-quin').value, observaciones: $('mi-obs').value } });
    cerrarModal('m-inc'); toast('Incidencia actualizada.');
    const pag = PAG.i; await cargarIncidencias(); pintarIncidencias(pag);
  } catch (e) { toast(e.message, true); }
}
function confirmarEliminarInc(id) {
  const i = INCIDENCIAS.find(x => x.id === id); if (!i) return;
  $('mc-titulo').textContent = '¿Eliminar incidencia?';
  $('mc-msg').textContent = `${nombreCompleto(i)} · ${IMPRESO[i.tipo] || i.tipo} · ${fechasTexto(i.fecha_inicio, i.fecha_fin)}`;
  $('mc-ok').onclick = async () => {
    try {
      await apiJSON(API + '/asistencia/incidencias/' + id, { method: 'DELETE' });
      cerrarModal('m-conf'); toast('Incidencia eliminada.');
      INCIDENCIAS = INCIDENCIAS.filter(x => x.id !== id);
      const n = Math.max(1, Math.ceil(incidenciasFiltradas().length / POR_PAG));
      pintarIncidencias(Math.min(PAG.i, n));
    } catch (e) { toast(e.message, true); }
  };
  abrirModal('m-conf');
}

/* ═══ PERSONAL ═══ */
function personalFiltrado() {
  const f = $('p-filtro').value, txt = $('p-buscar').value;
  let lista = txt.trim() ? buscarPersonas(txt, false) : PERSONAL;
  if (f === 'activos') lista = lista.filter(p => p.activo);
  if (f === 'bajas') lista = lista.filter(p => !p.activo);
  return lista;
}
function pintarPersonal(pag) {
  if (pag) PAG.p = pag;
  const lista = personalFiltrado();
  $('p-total').textContent = `${lista.length} persona${lista.length === 1 ? '' : 's'}`;
  const pagina = lista; // de corrido, sin páginas
  $('p-body').innerHTML = pagina.length ? pagina.map(p => `
    <tr>
      <td class="as-num">${esc(numSinCeros(p.num_empleado) || '—')}</td>
      <td>${esc(nombreCompleto(p))}${p.activo ? '' : ' <span class="as-tag as-tag-baja">Baja</span>'}<span class="as-sub">${esc(p.cargo || '')}</span></td>
      <td class="as-num">${esc(p.rfc || '—')}</td>
      <td>${esHonorarios(p) ? '<span class="as-tag as-tag-hon"><i class="ti ti-briefcase"></i> Honorarios</span>' : esc(p.clasificacion || '—')} ${etiquetaClas(p, true)}</td>
      <td><span class="as-sub" style="color:var(--txt)">${esc(p.adscripcion || '—')}</span></td>
      <td class="as-acc">
        <button class="as-btn-mini" title="Historial del año" onclick="abrirHistorial(${p.id})"><i class="ti ti-history"></i></button>
        <button class="as-btn-mini" title="Editar" onclick="abrirPersona(${p.id})"><i class="ti ti-edit"></i></button>
      </td>
    </tr>`).join('') : '<tr><td colspan="6" class="as-tabla-vacia">Sin resultados.</td></tr>';
  $('p-paginas').innerHTML = '';
}
function abrirPersona(id) {
  const p = id ? PERSONAL.find(x => x.id === id) : null;
  EDIT_PER = p;
  $('mp-titulo').textContent = p ? 'Editar persona' : 'Agregar persona';
  $('mp-nombre').value = p?.nombre || ''; $('mp-ap').value = p?.ap_paterno || ''; $('mp-am').value = p?.ap_materno || '';
  $('mp-num').value = p?.num_empleado || ''; $('mp-rfc').value = p?.rfc || '';
  const clas = p?.clasificacion || 'CONFIANZA';
  $('mp-clas').value = [...$('mp-clas').options].some(o => o.value === clas) ? clas : '';
  $('mp-nivel').value = p?.nivel || ''; $('mp-ads').value = p?.adscripcion || '';
  $('mp-cargo').value = p?.cargo || ''; $('mp-horario').value = p?.horario || '';
  $('mp-enri').checked = p ? p.en_ri : true; $('mp-activo').checked = p ? p.activo : true;
  abrirModal('m-per');
  setTimeout(() => $('mp-nombre').focus(), 60);
}
function sugerirEnRI() { $('mp-enri').checked = $('mp-clas').value !== 'HONORARIOS'; }
async function guardarPersona() {
  const body = {
    nombre: $('mp-nombre').value, ap_paterno: $('mp-ap').value, ap_materno: $('mp-am').value,
    num_empleado: $('mp-num').value, rfc: $('mp-rfc').value, clasificacion: $('mp-clas').value || (EDIT_PER?.clasificacion || ''),
    nivel: $('mp-nivel').value, adscripcion: $('mp-ads').value, cargo: $('mp-cargo').value, horario: $('mp-horario').value,
    en_ri: $('mp-enri').checked, activo: $('mp-activo').checked,
  };
  try {
    const r = await apiJSON(API + '/asistencia/personal' + (EDIT_PER ? '/' + EDIT_PER.id : ''), { method: EDIT_PER ? 'PUT' : 'POST', body });
    if (EDIT_PER) Object.assign(EDIT_PER, r.item); else PERSONAL.push(r.item);
    PERSONAL.sort((a, b) => (b.activo - a.activo) || nombreCompleto(a).localeCompare(nombreCompleto(b), 'es'));
    cerrarModal('m-per'); toast(EDIT_PER ? 'Datos actualizados.' : 'Persona agregada.');
    pintarPersonal();
  } catch (e) { toast(e.message, true); }
}
async function abrirHistorial(id) {
  const p = PERSONAL.find(x => x.id === id); if (!p) return;
  HIST_PER = p;
  $('mh-titulo').textContent = nombreCompleto(p);
  $('mh-totales').innerHTML = ''; $('mh-body').innerHTML = '<tr><td colspan="4" class="as-tabla-vacia">Cargando…</td></tr>'; $('mh-paginas').innerHTML = '';
  abrirModal('m-his');
  try {
    const r = await apiJSON(`${API}/asistencia/personal/${id}/resumen?anio=${CAT.hoy.slice(0, 4)}`);
    const tot = Object.entries(r.totales).sort((a, b) => b[1] - a[1]);
    $('mh-totales').innerHTML = tot.length
      ? tot.map(([t, d]) => `<span class="as-pt">${esc(t)} <b>${d} día${d == 1 ? '' : 's'}</b></span>`).join('')
      : '<span class="as-vacio-mini">Sin incidencias en ' + r.anio + '</span>';
    HIST_ITEMS = r.items; pintarHistorial(1);
  } catch (e) { toast(e.message, true); }
}
function pintarHistorial(pag) {
  PAG.h = pag || 1;
  const porPag = 7;
  const pagina = HIST_ITEMS.slice((PAG.h - 1) * porPag, PAG.h * porPag);
  $('mh-body').innerHTML = pagina.length ? pagina.map(i => `
    <tr><td>${esc(IMPRESO[i.tipo] || i.tipo)}</td><td>${esc(fechasTexto(i.fecha_inicio, i.fecha_fin))}</td>
    <td class="as-num">${i.dias}</td><td>${esc(etiquetaQuincena(i.quincena, true))}</td></tr>`).join('')
    : '<tr><td colspan="4" class="as-tabla-vacia">Sin registros.</td></tr>';
  const n = Math.ceil(HIST_ITEMS.length / porPag);
  $('mh-paginas').innerHTML = n > 1 ? Array.from({ length: n }, (_, k) => `<button class="as-pag ${k + 1 === PAG.h ? 'on' : ''}" onclick="pintarHistorial(${k + 1})">${k + 1}</button>`).join('') : '';
}
function capturarPara() {
  const p = HIST_PER; cerrarModal('m-his'); verTab('capturar');
  if (p) elegirPersona(p.id);
}

/* ═══ GENERAR RI ═══ */
async function cargarResumenRI() {
  const q = $('r-quin').value;
  ['r-ri', 'r-lic', 'r-sin'].forEach(id => $(id).textContent = '…');
  try {
    const r = await apiJSON(`${API}/asistencia/ri/${q}/resumen`);
    $('r-ri').textContent = r.ri; $('r-lic').textContent = r.lic; $('r-sin').textContent = r.sinRi;
    $('r-tipos').innerHTML = Object.entries(r.porTipo).sort((a, b) => b[1] - a[1])
      .map(([t, n]) => `<span class="as-pt">${esc(t)} <b>${n}</b></span>`).join('');
    const est = $('r-estado');
    if (r.generado) {
      est.className = 'as-ri-estado ok';
      est.innerHTML = `<i class="ti ti-circle-check"></i> Generado el ${new Date(r.generado.generado).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' })} (${r.generado.registros} renglones)`;
    } else { est.className = 'as-ri-estado'; est.innerHTML = '<i class="ti ti-clock"></i> Aún no se genera'; }
    $('r-btn-ri').disabled = !r.ri; $('r-btn-lic').disabled = !r.lic;
    $('r-btn-ri').dataset.archivo = r.archivoRI; $('r-btn-lic').dataset.archivo = r.archivoLic;
  } catch (e) { toast(e.message, true); }
}
async function descargarPDF(seccion) {
  const q = $('r-quin').value;
  const btn = $(seccion === 'lic' ? 'r-btn-lic' : 'r-btn-ri');
  const html = btn.innerHTML;
  btn.disabled = true; btn.innerHTML = '<i class="ti ti-loader-2"></i> Generando…';
  try {
    const res = await apiFetch(`${API}/asistencia/ri/${q}/pdf?seccion=${seccion}`);
    if (!res.ok) { let m = 'No se pudo generar el PDF.'; try { m = (await res.json()).mensaje || m; } catch {} throw new Error(m); }
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = btn.dataset.archivo || 'RI.pdf';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    // El mismo registro también en Excel (formato de la Oficialía Mayor)
    const id = +res.headers.get('X-Pdf-Id');
    if (id) await descargarExcel(id, (btn.dataset.archivo || 'RI.pdf').replace(/\.pdf$/i, '.xlsx'));
    toast('PDF y Excel descargados y guardados en «PDFs generados».');
    if (seccion === 'ri') {
      const gen = CAT.generados.find(g => g.quincena === q);
      if (!gen) CAT.generados.push({ quincena: q, generado: new Date().toISOString() });
      cargarResumenRI();
    }
  } catch (e) { toast(e.message, true); }
  finally { btn.innerHTML = html; btn.disabled = false; }
}

/* ═══ PDFs GENERADOS ═══ */
let PDFS = [];
async function cargarPdfs() {
  $('f-body').innerHTML = '<tr><td colspan="6" class="as-tabla-vacia">Cargando…</td></tr>';
  try { PDFS = (await apiJSON(API + '/asistencia/pdfs')).items; pintarPdfs(); }
  catch (e) { toast(e.message, true); }
}
function pintarPdfs() {
  const f = $('f-tipo').value;
  const lista = PDFS.filter(p => !f || p.seccion === f);
  $('f-total').textContent = `${lista.length} PDF${lista.length === 1 ? '' : 's'}`;
  // El más reciente de cada quincena/tipo se marca como «Vigente»
  const vistos = new Set();
  $('f-body').innerHTML = lista.length ? lista.map(p => {
    const clave = p.quincena + p.seccion, vigente = !vistos.has(clave); vistos.add(clave);
    return `<tr>
      <td><span class="as-pdf-ico ${p.seccion}"><i class="ti ti-file-type-pdf"></i></span></td>
      <td><b class="as-pdf-nombre">${esc(p.archivo)}</b><span class="as-sub">${p.seccion === 'lic' ? 'Licencias' : 'Registro de Incidencias'} · ${(p.tamano / 1024).toFixed(0)} KB ${vigente ? '<span class="as-tag as-tag-vig">Vigente</span>' : '<span class="as-tag">Versión anterior</span>'}</span></td>
      <td>${esc(etiquetaQuincena(p.quincena, true))}</td>
      <td class="as-num">${p.registros}</td>
      <td>${new Date(p.generado).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' })}</td>
      <td class="as-acc">
        <button class="as-btn-mini" title="Ver" onclick="verPdf(${p.id})"><i class="ti ti-eye"></i></button>
        <button class="as-btn-mini" title="Descargar PDF" onclick="descargarPdfGuardado(${p.id})"><i class="ti ti-download"></i></button>
        <button class="as-btn-mini excel" title="Descargar Excel" onclick="descargarExcel(${p.id})"><i class="ti ti-file-spreadsheet"></i></button>
        <button class="as-btn-mini peligro" title="Borrar" onclick="confirmarBorrarPdf(${p.id})"><i class="ti ti-trash"></i></button>
      </td></tr>`;
  }).join('') : '<tr><td colspan="6" class="as-tabla-vacia">Aún no hay PDFs. Se guardan solos cada vez que generas uno en «Generar RI».</td></tr>';
}
async function blobPdf(id) {
  const res = await apiFetch(`${API}/asistencia/pdfs/${id}`);
  if (!res.ok) { let m = 'No se pudo abrir el PDF.'; try { m = (await res.json()).mensaje || m; } catch {} throw new Error(m); }
  return URL.createObjectURL(new Blob([await res.blob()], { type: 'application/pdf' }));
}
let VISOR_URL = null;
async function verPdf(id) {
  const p = PDFS.find(x => x.id === id); if (!p) return;
  $('mv-titulo').textContent = p.archivo.replace(/\.pdf$/i, '');
  $('mv-descargar').onclick = () => descargarPdfGuardado(id);
  abrirModal('m-pdf');
  try { VISOR_URL = await blobPdf(id); $('mv-frame').src = VISOR_URL; }
  catch (e) { cerrarVisor(); toast(e.message, true); }
}
function cerrarVisor() {
  cerrarModal('m-pdf'); $('mv-frame').src = 'about:blank';
  if (VISOR_URL) { URL.revokeObjectURL(VISOR_URL); VISOR_URL = null; }
}
async function descargarPdfGuardado(id) {
  const p = PDFS.find(x => x.id === id); if (!p) return;
  try {
    const url = await blobPdf(id);
    const a = document.createElement('a'); a.href = url; a.download = p.archivo;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (e) { toast(e.message, true); }
}
async function descargarExcel(id, nombre) {
  try {
    const res = await apiFetch(`${API}/asistencia/pdfs/${id}/xlsx`);
    if (!res.ok) { let m = 'No se pudo generar el Excel.'; try { m = (await res.json()).mensaje || m; } catch {} throw new Error(m); }
    const p = PDFS.find(x => x.id === id);
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a'); a.href = url;
    a.download = nombre || (p ? p.archivo.replace(/\.pdf$/i, '.xlsx') : 'RI.xlsx');
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (e) { toast(e.message, true); }
}
function confirmarBorrarPdf(id) {
  const p = PDFS.find(x => x.id === id); if (!p) return;
  $('mc-titulo').textContent = '¿Borrar este PDF?';
  $('mc-msg').textContent = `${p.archivo} — generado el ${new Date(p.generado).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short' })}. Las incidencias no se borran; puedes volver a generarlo.`;
  $('mc-ok').onclick = async () => {
    try {
      await apiJSON(`${API}/asistencia/pdfs/${id}`, { method: 'DELETE' });
      cerrarModal('m-conf'); toast('PDF borrado.');
      PDFS = PDFS.filter(x => x.id !== id); pintarPdfs();
      CAT = await apiJSON(API + '/asistencia/catalogos').catch(() => CAT);
    } catch (e) { toast(e.message, true); }
  };
  abrirModal('m-conf');
}

/* ── Modales ── */
function abrirModal(id) { $(id).classList.add('visible'); }
function cerrarModal(id) { $(id).classList.remove('visible'); }
document.addEventListener('keydown', e => { if (e.key === 'Escape') { if ($('m-pdf').classList.contains('visible')) cerrarVisor(); document.querySelectorAll('.as-overlay.visible').forEach(m => m.classList.remove('visible')); } });
document.querySelectorAll('.as-overlay').forEach(o => o.addEventListener('mousedown', e => { if (e.target === o) o.classList.remove('visible'); }));

window.addEventListener('pageshow', e => { if (e.persisted && !localStorage.getItem('sbis_token')) location.href = '/login'; });
iniciar();

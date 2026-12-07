/* ═══════════════════════════════════════════════════
   SBIS — Minutario
   Misma tabla que No. de Oficio; aquí solo se captura
   Fecha de Sello / Fecha de Firma / Nota por registro, con
   guardado automático al cambiar cada campo. Exclusivo de
   Coordinación Administrativa (o el admin legado).
   ═══════════════════════════════════════════════════ */

const API = window.location.origin + '/api';

let TOKEN   = localStorage.getItem('sbis_token');
// Las áreas (rol «area») ven solo sus registros y únicamente capturan la Fecha de Sello
let MODO_AREA = false;
let USUARIO = JSON.parse(localStorage.getItem('sbis_usuario') || 'null');

const AREA_CON_GESTION_COMPLETA = 'Coordinación Administrativa';
function tieneGestionCompleta(usuario) {
  return usuario?.rol === 'admin' ||
    (usuario?.rol === 'area' && usuario?.area === AREA_CON_GESTION_COMPLETA);
}

function verificarAcceso() {
  TOKEN   = localStorage.getItem('sbis_token');
  USUARIO = JSON.parse(localStorage.getItem('sbis_usuario') || 'null');

  if (!TOKEN || !['admin', 'area', 'usuario_area'].includes(USUARIO?.rol)) {
    window.location.href = '/login';
    return false;
  }
  MODO_AREA = !tieneGestionCompleta(USUARIO);
  return true;
}

function cerrarSesion() {
  localStorage.removeItem('sbis_token');
  localStorage.removeItem('sbis_usuario');
  window.location.href = '/login';
}

function pintarUsuarioHeader(username) {
  const el = document.getElementById('header-usuario');
  if (!el) return;
  el.innerHTML = `<span class="ico-usuario"><i class="ti ti-user-circle"></i></span><span>${username}</span>`;
}

function mostrarFecha() {
  const el = document.getElementById('header-fecha');
  if (!el) return;
  const txt = new Date().toLocaleDateString('es-MX', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  el.textContent = txt.charAt(0).toUpperCase() + txt.slice(1);
}

function iniciarHeartbeat() {
  const ping = () => fetch(`${API}/heartbeat`, { method: 'POST', headers: { 'Authorization': `Bearer ${TOKEN}` } }).catch(() => {});
  ping();
  setInterval(ping, 60000);
}

/* ── Modal genérico de aviso (solo para errores) ── */
function sbisAlert({ titulo = 'Aviso', mensaje = '', btnOk = 'Aceptar', tipo = 'info' } = {}) {
  return new Promise(resolve => {
    const overlay = document.getElementById('sbis-overlay');
    document.getElementById('sbis-title').textContent = titulo;
    document.getElementById('sbis-msg').textContent   = mensaje;
    const MAP = {
      success: ['ico-success', 'ti-circle-check',  'sbis-btn-success'],
      error:   ['ico-error',   'ti-alert-circle',  'sbis-btn-danger'],
      warning: ['ico-warning', 'ti-alert-triangle','sbis-btn-primary'],
      info:    ['ico-info',    'ti-info-circle',   'sbis-btn-primary'],
    };
    const [cls, icoName, btnCls] = MAP[tipo] || MAP.info;
    document.getElementById('sbis-ico-circle').className = `ico-circle ${cls}`;
    document.getElementById('sbis-ico').className        = `ti ${icoName}`;
    document.getElementById('sbis-btns').innerHTML = `
      <button class="sbis-btn ${btnCls}" id="sbis-ok">
        <i class="ti ti-check"></i> ${btnOk}
      </button>`;
    overlay.classList.add('visible');
    const cerrar = () => { overlay.classList.remove('visible'); resolve(); };
    document.getElementById('sbis-ok').onclick = cerrar;
    overlay.onclick = e => { if (e.target === overlay) cerrar(); };
  });
}

/* ════════════════════════════════════════════════════
   Módulos disponibles dentro del submenú del Minutario.
   Cada uno tiene su propia tabla/API/consecutivo, pero
   comparten exactamente la misma mecánica de captura de
   sello, filtros y tabla — solo cambia de dónde se leen
   y a dónde se guardan los datos.
   ════════════════════════════════════════════════════ */
const MODULOS = {
  'no-oficio': {
    api: 'no-oficio',
    campoNumero: 'no_oficio',
    columna: 'No. Oficio',
    vacioMsg: 'Sin registros todavía. Créalos desde "No. de Oficio".',
  },
  'circular': {
    api: 'circular',
    campoNumero: 'no_circular',
    columna: 'No. Circular',
    vacioMsg: 'Sin registros todavía. Créalos desde "No. Circular".',
  },
  'tarjeta-informativa': {
    api: 'tarjeta-informativa',
    campoNumero: 'no_tarjeta',
    columna: 'No. Tarjeta Informativa',
    vacioMsg: 'Sin registros todavía. Créalos desde "No. Tarjeta Informativa".',
  },
};

let TIPO_ACTIVO = 'no-oficio';

function moduloActivo() {
  return MODULOS[TIPO_ACTIVO];
}

/* ════════════════════════════════════════════════════
   Datos
   ════════════════════════════════════════════════════ */
let REGISTROS = [];

/* Estado de los filtros (búsqueda + rango de fechas). Se aplican en
   conjunto sobre REGISTROS cada vez que se repinta la tabla. */
let FILTRO_TEXTO  = '';
let FILTRO_DESDE  = '';
let FILTRO_HASTA  = '';

function formatearFecha(f) {
  if (!f) return '';
  const d = new Date(f);
  if (isNaN(d.getTime())) return f;
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}

function formatearHora(h) {
  if (!h) return '';
  return h.slice(0, 5);
}

/* Valor listo para un <input type="date"> / <input type="time">:
   a diferencia de formatearFecha/formatearHora (que son solo para
   mostrar texto), estos deben quedar en formato ISO (yyyy-mm-dd /
   HH:mm) para que el propio input los entienda. */
function valorFechaInput(f) {
  if (!f) return '';
  const d = new Date(f);
  if (isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
function valorHoraInput(h) {
  if (!h) return '';
  return h.slice(0, 5);
}

/* Alias de valorFechaInput usado también para comparar contra el
   rango de fechas del filtro (mismo formato ISO yyyy-mm-dd). */
function fechaISO(f) {
  return valorFechaInput(f);
}

/* Escapa el valor de una nota para poder insertarlo dentro del
   atributo value="" del input sin romper el HTML si el usuario
   escribió comillas, & o < / >. */
function escaparAtributo(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}


function actualizarBadge(tipo, cantidad) {
  const el = document.getElementById(`tab-badge-${tipo}`);
  if (el) el.textContent = cantidad;
}

async function cargarModulo(tipo) {
  const cfg = MODULOS[tipo];
  const res = await fetch(`${API}/${cfg.api}?limite=1`, { headers: { 'Authorization': `Bearer ${TOKEN}` } });
  if (res.status === 401) { cerrarSesion(); return; }
  const data = await res.json();
  if (!res.ok) throw new Error(data.mensaje || 'Error al cargar los registros.');
  actualizarBadge(tipo, data.totalGeneral);
}

async function cargarTabla() {
  await pintarTabla();
}

/* Cambia el tipo de registro visible en el submenú (No. de Oficio /
   Circular / Tarjeta Informativa) sin salir de la página. */
async function cambiarTipo(tipo) {
  if (!MODULOS[tipo] || tipo === TIPO_ACTIVO) return;
  TIPO_ACTIVO = tipo;

  document.querySelectorAll('#minutario-tabs .minutario-tab').forEach(btn => {
    btn.classList.toggle('activo', btn.dataset.tipo === tipo);
  });
  document.getElementById('th-numero').textContent = MODULOS[tipo].columna;

  limpiarFiltros(); // también vuelve a pedir la tabla del tipo nuevo
}

/* Precarga en segundo plano los otros dos módulos solo para mostrar
   el contador en cada pestaña del submenú, sin bloquear la vista
   principal ni afectar la tabla visible. */
function precargarBadges() {
  Object.keys(MODULOS).forEach(tipo => {
    if (tipo === TIPO_ACTIVO) return;
    cargarModulo(tipo).catch(() => {});
  });
}

/* Aplica búsqueda de texto libre (sobre todos los campos visibles,
   incluidos Fecha de Sello/Fecha de Firma/Nota) y el rango de fechas
   seleccionado (sobre la fecha del oficio). */
/* (La búsqueda y el rango de fechas los aplica el servidor: ver paginador) */

function onFiltroChange() {
  FILTRO_TEXTO = document.getElementById('buscador').value;
  FILTRO_DESDE = document.getElementById('filtro-desde').value;
  FILTRO_HASTA = document.getElementById('filtro-hasta').value;
  clearTimeout(TIMER_BUSQUEDA);
  TIMER_BUSQUEDA = setTimeout(pintarTabla, 300);
}

function limpiarFiltros() {
  document.getElementById('buscador').value = '';
  document.getElementById('filtro-desde').value = '';
  document.getElementById('filtro-hasta').value = '';
  FILTRO_TEXTO = '';
  FILTRO_DESDE = '';
  FILTRO_HASTA = '';
  pintarTabla();
}

/* ── Tabla por partes (ver js/paginacion.js) ──
   El servidor manda 15 registros del tipo activo con la búsqueda y el
   rango de fechas aplicados (GET /api/<tipo>?limite=…); los siguientes
   llegan al bajar. REGISTROS = lo ya cargado en pantalla. */
let PAGINADOR = null;
let TIMER_BUSQUEDA = null;

function filaRegistro(r) {
  const cfg = moduloActivo();
  return `
    <tr data-id="${r.id}">
      <td class="td-numero">
        ${r[cfg.campoNumero]}
        ${MODO_AREA
          ? (r.folio ? `<span class="folio-lectura" title="Folio del documento">${escaparAtributo(r.folio)}</span>` : '')
          : `<input type="text" class="input-folio" maxlength="400" value="${escaparAtributo(r.folio)}"
                   placeholder="Folio…" title="Folio completo del documento (p. ej. SEBISO/CA/DRF/167/2026)"
                   aria-label="Folio del oficio ${r[cfg.campoNumero]}"
                   onchange="guardarSello(${r.id}, 'folio', this)"/>`}
      </td>
      <td>${formatearFecha(r.fecha)}</td>
      <td class="td-dirige">${r.a_quien_se_dirige || ''}</td>
      <td class="td-asunto">${r.asunto || '<span class="td-vacio">—</span>'}</td>
      <td>${r.area_solicitante || '<span class="td-vacio">—</span>'}</td>
      <td>${r.solicitante || '<span class="td-vacio">—</span>'}</td>
      <td>${formatearHora(r.hora) || '<span class="td-vacio">—</span>'}</td>
      <td class="td-sello">
        <span class="sello-campo${!r.fecha_sello ? ' sello-pendiente' : ''}">
          <input type="date" class="input-sello" value="${valorFechaInput(r.fecha_sello)}"
                 title="${r.fecha_sello ? 'Fecha de sello' : 'Falta capturar la fecha de sello'}"
                 onchange="guardarSello(${r.id}, 'fecha_sello', this)"/>
          <i></i><i></i><i></i><i></i>
        </span>
      </td>
      ${MODO_AREA ? `
      <td>${formatearFecha(r.fecha_firma) || '<span class="td-vacio">—</span>'}</td>
      <td class="td-nota td-nota-lectura">${pdfFirmado(r) || (r.nota ? escaparAtributo(r.nota) : '<span class="td-vacio">—</span>')}</td>` : `
      <td class="td-sello">
        <span class="sello-campo${!r.fecha_firma ? ' sello-pendiente' : ''}">
          <input type="date" class="input-sello${r.fecha_firma ? ' sello-lleno' : ''}" value="${valorFechaInput(r.fecha_firma)}"
                 title="${r.fecha_firma ? 'Fecha de firma' : 'Falta capturar la fecha de firma'}"
                 onchange="guardarSello(${r.id}, 'fecha_firma', this)"/>
          <i></i><i></i><i></i><i></i>
        </span>
      </td>
      <td class="td-nota">${pdfFirmado(r) || `
        <textarea class="input-nota" maxlength="500" placeholder="Agregar nota…" rows="1"
                  onchange="guardarSello(${r.id}, 'nota', this)"
                  oninput="autoCrecerNota(this)">${escaparAtributo(r.nota)}</textarea>`}
      </td>`}
    </tr>`;
}

function paginador() {
  if (PAGINADOR) return PAGINADOR;
  PAGINADOR = crearPaginador({
    contenedor: 'tabla-body',
    columnas: 10,
    pedir: (url) => fetch(url, { headers: { 'Authorization': `Bearer ${TOKEN}` } }),
    url: (desde, limite) => {
      const params = new URLSearchParams({ desde, limite });
      if (FILTRO_TEXTO.trim()) params.set('q', FILTRO_TEXTO.trim());
      if (FILTRO_DESDE) params.set('f_desde', FILTRO_DESDE);
      if (FILTRO_HASTA) params.set('f_hasta', FILTRO_HASTA);
      return `${API}/${moduloActivo().api}?${params}`;
    },
    pintar: (r) => filaRegistro(r),
    vacio: () => (PAGINADOR?.totalGeneral === 0
      ? `<tr class="fila-vacia"><td colspan="10">${moduloActivo().vacioMsg}</td></tr>`
      : `<tr class="fila-vacia"><td colspan="10">Ningún registro coincide con la búsqueda o el rango de fechas.</td></tr>`),
    alRecibir: (data) => {
      REGISTROS = PAGINADOR.items;
      PAGINADOR.totalGeneral = data.totalGeneral;
      const hayFiltro = !!(FILTRO_TEXTO.trim() || FILTRO_DESDE || FILTRO_HASTA);
      document.getElementById('tot').textContent = data.totalGeneral;
      document.getElementById('tot-filtrado').textContent = data.total;
      document.getElementById('tot-filtrado-wrap').style.display = hayFiltro ? 'inline' : 'none';
      actualizarBadge(TIPO_ACTIVO, data.totalGeneral);
    },
  });
  return PAGINADOR;
}

function pintarTabla() {
  return paginador().reiniciar();
}

/* Ajusta la altura del textarea de Nota a su contenido mientras se
   escribe (crece hacia abajo en vez de esconder el texto con scroll
   horizontal). No se llama en bloque para todas las filas al pintar la
   tabla -- con miles de registros (ej. No. de Oficio) eso forzaba miles
   de recálculos de layout seguidos y congelaba la pestaña. Las notas ya
   guardadas se ven completas igual, gracias al scroll vertical interno
   del textarea (ver .input-nota en no-oficio.css). */
function autoCrecerNota(el) {
  el.style.height = 'auto';
  el.style.height = el.scrollHeight + 'px';
}

/* Guardado automático de un campo de sello (o de la Nota) al
   cambiarlo: PUT solo con ese campo, sin necesidad de un botón
   "Guardar" por fila. En el caso de "Fecha de Firma", además se
   marca (o desmarca) la clase .sello-lleno para que el separador "/"
   se pinte de verde en cuanto ya quedó capturada una fecha — ver
   no-oficio.css. */
/* PDF firmado (registrado desde Mi App → Firma): ocupa el lugar de la Nota */
function pdfFirmado(r) {
  const ruta = r.ruta_firma || '';
  if (!ruta || /^error:/.test(ruta)) return '';
  if (/^pendiente:/.test(ruta)) return '<span class="firma-subiendo"><i class="ti ti-loader-2"></i> Subiendo PDF…</span>';
  return `<button type="button" class="btn-firma-pdf" onclick="verPdfFirmado(${r.id}, '${escaparAtributo(r.no_oficio)}')" title="Ver el oficio firmado"><i class="ti ti-file-type-pdf"></i> Ver PDF firmado</button>`;
}

function verPdfFirmado(id, numero) {
  abrirVisorDocumento({
    titulo: 'Oficio firmado',
    etiqueta: numero ? `No. de Oficio ${numero}` : '',
    obtenerUrl: async () => {
      const resp = await fetch(`/api/no-oficio/${id}/firma-token`, { headers: { 'Authorization': `Bearer ${TOKEN}` } });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data.mensaje || 'No se pudo abrir el PDF.');
      return data.url;
    },
  });
}
window.verPdfFirmado = verPdfFirmado;

async function guardarSello(id, campo, input) {
  input.classList.add('guardando');
  try {
    const res = await fetch(`${API}/${moduloActivo().api}/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${TOKEN}` },
      body: JSON.stringify({ [campo]: input.value }),
    });
    if (res.status === 401) { cerrarSesion(); return; }
    const data = await res.json();
    if (!res.ok) throw new Error(data.mensaje || 'No se pudo guardar.');

    // Refleja el dato guardado en memoria, sin repintar toda la tabla
    // (así no se pierde el foco si el usuario sigue capturando).
    const idx = REGISTROS.findIndex(r => r.id === id);
    if (idx !== -1) REGISTROS[idx] = data;

    if (campo === 'fecha_firma') {
      input.classList.toggle('sello-lleno', !!input.value);
    }
    // Las fechas vacías brillan para pedir que se capturen; al llenarlas se apagan
    if (campo === 'fecha_sello' || campo === 'fecha_firma') {
      input.closest('.sello-campo')?.classList.toggle('sello-pendiente', !input.value);
    }
  } catch (err) {
    await sbisAlert({ titulo: 'No se pudo guardar', mensaje: err.message, tipo: 'error' });
  } finally {
    input.classList.remove('guardando');
  }
}

/* ════════════════════════════════════════════════════
   Inicio
   ════════════════════════════════════════════════════ */
document.addEventListener('DOMContentLoaded', () => {
  if (!verificarAcceso()) return;

  pintarUsuarioHeader(USUARIO?.username || '');
  if (MODO_AREA) {
    // Menú de área (sin las opciones de Coordinación) y aviso de qué puede hacer aquí
    document.body.classList.add('minutario-area');
    // Los usuarios de área regresan a «Mi Bandeja» (/usuario), no a la bandeja del jefe
    if (USUARIO?.rol === 'usuario_area') {
      document.querySelectorAll('.menu-lista .menu-item').forEach(a => {
        if ((a.getAttribute('onclick') || '').includes("'/area'")) { a.setAttribute('onclick', "location.href='/usuario'"); a.textContent = 'Mi Bandeja'; }
      });
    }
    document.querySelectorAll('.menu-solo-gestion').forEach(el => el.remove());
    document.getElementById('minutario-area').textContent = ` — ${USUARIO?.area || ''}`;
    document.getElementById('minutario-aviso-area').hidden = false;
  }
  mostrarFecha();
  iniciarHeartbeat();
  cargarTabla();
  precargarBadges();
});

window.addEventListener('pageshow', (evento) => {
  if (evento.persisted) verificarAcceso();
});
/* ═══════════════════════════════════════════════════
   SBIS — Historial de Oficios (Admin)
   Flujo: por_turnar → turnado → atendido → completado
                                    ↳ rechazado (con nota) → atendido
   ═══════════════════════════════════════════════════ */
const API = window.location.origin + '/api';

const BADGE = {
  por_turnar: ['b-portu', 'Por Turnar'],
  turnado:    ['b-tur',   'Turnado'],
  sub_turnado:['b-sub',   'Sub-turnado'],
  atendido:   ['b-ate',   'Atendido'],
  rechazado:  ['b-rech',  'Rechazado'],
  completado: ['b-comp',  'Completado'],
};

/* Áreas a las que se puede turnar un oficio (debe reflejar las mismas
   opciones que los selects de turnado en captura.html/historial.html). */
const AREAS_TURNADO = [
  'Coordinación Administrativa',
  'R. Humanos',
  'R. Financieros',
  'Seguimiento de Auditorías',
  'Informática',
  'R. Materiales',
  'Archivo',
];

/* Solo Coordinación Administrativa (o el admin legado) tiene acceso a
   Historial y a Nuevo Registro. El resto de las áreas se maneja
   exclusivamente desde Bandeja de Oficios (área.html). */
const AREA_CON_GESTION_COMPLETA = 'Coordinación Administrativa';
function tieneGestionCompleta(usuario) {
  return usuario?.rol === 'admin' ||
    (usuario?.rol === 'area' && usuario?.area === AREA_CON_GESTION_COMPLETA);
}

let DATOS        = [];
let filtroActual = 'todos';
let filtroPersona = null;    // id del usuario al que se sub-turnó (solo con el chip Sub-turnado)
let filtroPersonaNombre = '';
let filtroArea   = 'todas'; // 'todas' o el nombre exacto de un área (columna turnado_a)
let TOKEN        = null;
let USUARIO      = null;
let SELECCION    = []; // ids de oficios seleccionados, en orden de selección (máx. 4)
let SELECCION_PDF = []; // ids de PDFs generados seleccionados para eliminación masiva

/* ════════════════════════════════════════════════════
   SISTEMA DE MODALES GENÉRICO
   ════════════════════════════════════════════════════ */
function inyectarModales() {
  if (document.getElementById('sbis-modal-root')) return;
  const div = document.createElement('div');
  div.id = 'sbis-modal-root';
  div.innerHTML = `
    <style>
      .sbis-overlay {
        display: none;
        position: fixed; inset: 0;
        background: rgba(0,0,0,0.48);
        backdrop-filter: blur(2px);
        z-index: 10000;
        align-items: center;
        justify-content: center;
        padding: 20px;
      }
      .sbis-overlay.visible { display: flex; }
      .sbis-modal {
        background: #fff;
        border-radius: 14px;
        width: 100%; max-width: 400px;
        font-family: 'Montserrat', sans-serif;
        overflow: hidden;
        animation: sbisSlide .22s cubic-bezier(.22,1,.36,1);
      }
      @keyframes sbisSlide {
        from { transform: translateY(-18px) scale(.97); opacity: 0; }
        to   { transform: translateY(0)     scale(1);   opacity: 1; }
      }
      .sbis-modal-icon {
        display: flex; align-items: center; justify-content: center;
        padding: 28px 0 16px;
      }
      .sbis-modal-icon .ico-circle {
        width: 58px; height: 58px; border-radius: 50%;
        display: flex; align-items: center; justify-content: center;
        font-size: 26px;
        box-shadow: 0 4px 12px rgba(0,0,0,.12);
      }
      .ico-confirm  { background: #fff3e0; color: #e65100; }
      .ico-success  { background: #e8f5e9; color: #2e7d32; }
      .ico-error    { background: #fce4ec; color: #c62828; }
      .ico-info     { background: #e3f2fd; color: #1565c0; }
      .ico-warning  { background: #fff8e1; color: #f57f17; }
      .sbis-modal-body { padding: 0 28px 20px; text-align: center; }
      .sbis-modal-title {
        font-family: 'Montserrat', sans-serif;
        font-size: 1.35rem; font-weight: 700;
        color: #1a1a1a; margin: 0 0 8px;
      }
      .sbis-modal-msg {
        font-size: 0.92rem; color: #555;
        line-height: 1.5; margin: 0;
      }
      .sbis-modal-btns {
        padding: 0 20px 22px;
        display: flex; gap: 10px; justify-content: center;
      }
      .sbis-btn {
        padding: 10px 26px; border-radius: 999px;
        font-size: 13.5px; font-weight: 600;
        font-family: 'Montserrat', sans-serif;
        cursor: pointer; border: none;
        display: inline-flex; align-items: center; gap: 7px;
        transition: background .18s, transform .1s;
      }
      .sbis-btn:active { transform: scale(.97); }
      .sbis-btn-primary   { background: #6B0F2B; color: #fff; }
      .sbis-btn-primary:hover { background: #8B1535; }
      .sbis-btn-danger    { background: #c62828; color: #fff; }
      .sbis-btn-danger:hover  { background: #b71c1c; }
      .sbis-btn-secondary { background: #eeeeee; color: #333; }
      .sbis-btn-secondary:hover { background: #e0e0e0; }
      .sbis-btn-success   { background: #2e7d32; color: #fff; }
      .sbis-btn-success:hover { background: #1b5e20; }
    </style>

    <div class="sbis-overlay" id="sbis-overlay">
      <div class="sbis-modal" id="sbis-modal">
        <div class="sbis-modal-icon">
          <div class="ico-circle" id="sbis-ico-circle">
            <i id="sbis-ico" class="ti ti-alert-triangle"></i>
          </div>
        </div>
        <div class="sbis-modal-body">
          <p class="sbis-modal-title" id="sbis-title">Título</p>
          <p class="sbis-modal-msg"   id="sbis-msg">Mensaje</p>
        </div>
        <div class="sbis-modal-btns" id="sbis-btns"></div>
      </div>
    </div>
  `;
  document.body.appendChild(div);
}

function sbisConfirm({
  titulo  = '¿Estás seguro?',
  mensaje = '',
  btnOk   = 'Aceptar',
  btnCancel = 'Cancelar',
  tipo    = 'confirm'
} = {}) {
  return new Promise(resolve => {
    const overlay = document.getElementById('sbis-overlay');
    document.getElementById('sbis-title').textContent = titulo;
    document.getElementById('sbis-msg').textContent   = mensaje;

    const circle = document.getElementById('sbis-ico-circle');
    const ico    = document.getElementById('sbis-ico');
    circle.className = `ico-circle ${tipo === 'danger' ? 'ico-error' : 'ico-warning'}`;
    ico.className    = `ti ${tipo === 'danger' ? 'ti-trash' : 'ti-alert-triangle'}`;

    const btns = document.getElementById('sbis-btns');
    btns.innerHTML = `
      <button class="sbis-btn sbis-btn-secondary" id="sbis-cancel">
        <i class="ti ti-x"></i> ${btnCancel}
      </button>
      <button class="sbis-btn ${tipo === 'danger' ? 'sbis-btn-danger' : 'sbis-btn-primary'}" id="sbis-ok">
        <i class="ti ${tipo === 'danger' ? 'ti-trash' : 'ti-check'}"></i> ${btnOk}
      </button>`;

    overlay.classList.add('visible');

    const cerrar = (val) => {
      overlay.classList.remove('visible');
      resolve(val);
    };
    document.getElementById('sbis-ok').onclick     = () => cerrar(true);
    document.getElementById('sbis-cancel').onclick = () => cerrar(false);
    overlay.onclick = e => { if (e.target === overlay) cerrar(false); };
  });
}

function sbisAlert({
  titulo  = 'Aviso',
  mensaje = '',
  btnOk   = 'Aceptar',
  tipo    = 'info',
  onClose = null
} = {}) {
  return new Promise(resolve => {
    const overlay = document.getElementById('sbis-overlay');
    document.getElementById('sbis-title').textContent = titulo;
    document.getElementById('sbis-msg').textContent   = mensaje;

    const circle = document.getElementById('sbis-ico-circle');
    const ico    = document.getElementById('sbis-ico');

    const MAP = {
      success: ['ico-success', 'ti-circle-check', 'sbis-btn-success'],
      error:   ['ico-error',   'ti-alert-circle',  'sbis-btn-danger'],
      warning: ['ico-warning', 'ti-alert-triangle','sbis-btn-primary'],
      info:    ['ico-info',    'ti-info-circle',   'sbis-btn-primary'],
    };
    const [cls, icoName, btnCls] = MAP[tipo] || MAP.info;
    circle.className = `ico-circle ${cls}`;
    ico.className    = `ti ${icoName}`;

    const btns = document.getElementById('sbis-btns');
    btns.innerHTML = `
      <button class="sbis-btn ${btnCls}" id="sbis-ok">
        <i class="ti ti-check"></i> ${btnOk}
      </button>`;

    overlay.classList.add('visible');

    const cerrar = () => {
      overlay.classList.remove('visible');
      if (onClose) onClose();
      resolve();
    };
    document.getElementById('sbis-ok').onclick = cerrar;
    overlay.onclick = e => { if (e.target === overlay) cerrar(); };
  });
}

/* ── Sesión ── */
function iniciarSesion() {
  TOKEN   = localStorage.getItem('sbis_token');
  const u = localStorage.getItem('sbis_usuario');
  USUARIO = u ? JSON.parse(u) : null;

  if (!TOKEN || !USUARIO) { window.location.href = '/login'; return false; }
  if (USUARIO.rol !== 'admin' && USUARIO.rol !== 'area') { window.location.href = '/area'; return false; }

  /* Historial es exclusivo de Coordinación Administrativa (y del admin
     legado). Cualquier otra área que intente entrar directo por URL
     es redirigida a su Bandeja de Oficios: aquí no tiene nada que ver. */
  if (!tieneGestionCompleta(USUARIO)) { window.location.href = '/area'; return false; }

  const navBandeja = document.getElementById('nav-bandeja');
  if (navBandeja && USUARIO.rol === 'area') navBandeja.style.display = '';

  pintarUsuarioHeader(USUARIO.username);
  return true;
}

/* Icono elegante en vez de emoji para el usuario del header */
function pintarUsuarioHeader(username) {
  const elUser = document.getElementById('header-usuario');
  if (!elUser) return;
  elUser.innerHTML = `<span class="ico-usuario"><i class="ti ti-user-circle"></i></span><span>${username}</span>`;
}

/* ── Usuarios Activos ──
   heartbeat: avisa al servidor cada minuto que esta sesión sigue
   abierta (ver detalle en server.js, /api/heartbeat). */
function iniciarHeartbeat() {
  apiFetch(`${API}/heartbeat`, { method: 'POST' }).catch(() => {});
  setInterval(() => apiFetch(`${API}/heartbeat`, { method: 'POST' }).catch(() => {}), 60000);
}

/* ── Usuarios Activos: badge discreto en el header con panel al pasar
   el cursor ──
   Se inyecta una sola vez el CSS del panel (inyectarEstilosUsuariosActivos)
   y luego, cada vez que se actualiza el contador, se repinta la lista
   de usuario + área/rol dentro del panel. El panel se muestra por CSS
   (:hover / :focus-within), sin depender del title nativo del navegador. */
function inyectarEstilosUsuariosActivos() {
  if (document.getElementById('estilos-usuarios-activos')) return;
  const style = document.createElement('style');
  style.id = 'estilos-usuarios-activos';
  style.textContent = `
    .badge-usuarios-activos {
      position: relative;
      display: flex; align-items: center; gap: 5px;
      color: #6b6b6b; font-size: 12.5px; font-weight: 600;
      font-family: 'Montserrat', sans-serif; white-space: nowrap;
      cursor: default; padding: 3px 6px; border-radius: 6px;
      transition: background .15s;
    }
    .badge-usuarios-activos:hover,
    .badge-usuarios-activos:focus-within { background: #f4eef0; }
    .badge-usuarios-activos:hover .panel-usuarios-activos,
    .badge-usuarios-activos:focus-within .panel-usuarios-activos {
      opacity: 1; visibility: visible; transform: translateY(0);
    }
    .panel-usuarios-activos {
      position: absolute; top: calc(100% + 8px); right: 0;
      min-width: 220px; max-width: 280px;
      background: #fff; border: 1px solid #e6dde1; border-radius: 10px;
      box-shadow: 0 10px 26px rgba(0,0,0,.14);
      padding: 10px 12px; z-index: 20000;
      opacity: 0; visibility: hidden; transform: translateY(-4px);
      transition: opacity .15s ease, transform .15s ease, visibility .15s;
      text-align: left; white-space: normal; cursor: default;
    }
    .panel-usuarios-activos-titulo {
      font-size: 10.5px; font-weight: 700; text-transform: uppercase;
      letter-spacing: .5px; color: #999; margin-bottom: 7px;
    }
    .panel-usuarios-activos-lista {
      display: flex; flex-direction: column; gap: 6px;
      max-height: 190px; overflow-y: auto;
    }
    .panel-usuarios-activos-fila {
      display: flex; align-items: center; gap: 7px;
      font-size: 12px; color: #333;
    }
    .panel-usuarios-activos-nombre {
      font-weight: 600; color: #222;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .panel-usuarios-activos-area {
      color: #918a8d; font-size: 10.5px; margin-left: auto;
      text-align: right; flex-shrink: 0; max-width: 120px;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .punto-activo {
      width: 6px; height: 6px; border-radius: 50%;
      background: #2e7d32; flex-shrink: 0;
    }
    .chip-sesiones {
      display: inline-flex; align-items: center; justify-content: center;
      min-width: 16px; height: 16px; padding: 0 4px;
      border-radius: 999px; background: #fff3e0; color: #b45309;
      border: 1px solid #f3d9a8; font-size: 9.5px; font-weight: 700;
      flex-shrink: 0; cursor: help;
    }
    .panel-usuarios-activos-vacio { font-size: 12px; color: #999; font-style: italic; }
  `;
  document.head.appendChild(style);
}

function pintarPanelUsuariosActivos(usuarios) {
  const listaEl = document.getElementById('lista-usuarios-activos');
  if (!listaEl) return;
  listaEl.innerHTML = usuarios.length
    ? usuarios.map(u => `
        <div class="panel-usuarios-activos-fila">
          <span class="punto-activo"></span>
          <span class="panel-usuarios-activos-nombre">${u.username}</span>
          ${u.sesiones > 1 ? `<span class="chip-sesiones" title="Esta cuenta tiene ${u.sesiones} sesiones activas al mismo tiempo (posiblemente en distintos dispositivos)">×${u.sesiones}</span>` : ''}
          <span class="panel-usuarios-activos-area">${u.area || (u.rol === 'admin' ? 'Administración' : u.rol)}</span>
        </div>`).join('')
    : '<span class="panel-usuarios-activos-vacio">Sin usuarios activos en este momento</span>';
}

function iniciarContadorUsuariosActivos() {
  inyectarEstilosUsuariosActivos();

  const badge = document.createElement('div');
  badge.id = 'badge-usuarios-activos';
  badge.className = 'badge-usuarios-activos';
  badge.tabIndex = 0;
  badge.innerHTML = `
    <span style="position:relative; display:inline-flex;">
      <i class="ti ti-users" style="font-size:17px; line-height:1;"></i>
      <span style="position:absolute; bottom:-1px; right:-2px; width:7px; height:7px;
                   background:#2e7d32; border:1.5px solid #fff; border-radius:50%;"></span>
    </span>
    <span id="txt-usuarios-activos">—</span>
    <div class="panel-usuarios-activos">
      <div class="panel-usuarios-activos-titulo">Usuarios activos</div>
      <div class="panel-usuarios-activos-lista" id="lista-usuarios-activos">
        <span class="panel-usuarios-activos-vacio">Cargando…</span>
      </div>
    </div>`;

  const headerDerecha = document.querySelector('.header-derecha');
  if (headerDerecha) headerDerecha.prepend(badge);

  const actualizar = async () => {
    try {
      const res  = await apiFetch(`${API}/usuarios-activos`);
      const data = await res.json();
      const txt  = document.getElementById('txt-usuarios-activos');
      if (txt) txt.textContent = data.total;
      pintarPanelUsuariosActivos(data.usuarios || []);
    } catch { /* silencioso: no debe interrumpir el resto de la página */ }
  };

  actualizar();
  setInterval(actualizar, 30000);
}

function cerrarSesion() {
  localStorage.removeItem('sbis_token');
  localStorage.removeItem('sbis_usuario');
  window.location.href = '/login';
}

async function apiFetch(url, opciones = {}) {
  const pedir = () => fetch(url, {
    ...opciones,
    headers: { ...opciones.headers, 'Authorization': `Bearer ${TOKEN}` }
  });
  // Un corte breve de red (Wi-Fi o reinicio del servidor) da "Failed to fetch":
  // se reintenta hasta 2 veces antes de mostrar error.
  let res;
  for (let intento = 0; ; intento++) {
    try { res = await pedir(); break; }
    catch (e) {
      if (intento >= 2) throw new Error('Sin conexión con el servidor. Revisa tu internet e intenta de nuevo.');
      await new Promise(r => setTimeout(r, 1500 * (intento + 1)));
    }
  }
  if (res.status === 401) { cerrarSesion(); throw new Error('Sesión expirada'); }
  return res;
}

/* ── Filtro por área (además del filtro por estatus / búsqueda) ──
   Se pinta como un <select id="filtro-area"> en la barra de filtros:
   "Todas las áreas" o una en específico, sobre la columna turnado_a.
   Se combina con el filtro de estatus (chips) y con la búsqueda de
   texto, aplicándose siempre sobre los datos ya cargados (DATOS). */
function poblarFiltroArea() {
  const sel = document.getElementById('filtro-area');
  if (!sel) return;
  sel.innerHTML = '<option value="todas">Todas las áreas</option>' +
    AREAS_TURNADO.map(a => `<option value="${a}">${a}</option>`).join('');
  sel.value = filtroArea;
}

function filtrarPorArea(valor) {
  filtroArea = valor || 'todas';
  aplicarFiltrosLocales();
}

/* ── Historial por partes ──
   Ya no se descargan todos los oficios de golpe: el servidor manda 15
   (GET /api/oficios/historial) y los siguientes 15 llegan solos al bajar
   hasta el final de la lista (o con «Cargar más»). La búsqueda de texto y
   el filtro de área se resuelven en el servidor. */
const POR_PAGINA   = 15;
let HIST_TOTAL     = 0;     // total de oficios que cumplen el filtro actual
let HIST_SIGUIENTE = 0;     // desde dónde pedir la siguiente parte (null = ya no hay)
let HIST_PETICION  = 0;     // descarta respuestas viejas si el filtro cambió
let HIST_CARGANDO  = false;
let TIMER_BUSQUEDA = null;

function urlHistorial(desde, limite = POR_PAGINA) {
  const params = new URLSearchParams({ desde, limite });
  if (filtroActual !== 'todos') params.set('estatus', filtroActual);
  if (filtroArea !== 'todas') params.set('area', filtroArea);
  if (filtroPersona && filtroActual === 'sub_turnado') params.set('persona', filtroPersona);
  const q = (document.getElementById('buscador')?.value || '').trim();
  if (q) params.set('q', q);
  return `${API}/oficios/historial?${params}`;
}

/* Búsqueda de texto + filtro de área: vuelven a pedir desde el principio.
   (La búsqueda espera a que se deje de escribir un momento.) */
function aplicarFiltrosLocales() {
  clearTimeout(TIMER_BUSQUEDA);
  TIMER_BUSQUEDA = setTimeout(() => cargarOficios(filtroActual), 300);
}

/* ── Cargar oficios (primera parte, con el filtro actual) ── */
async function cargarOficios(estatus = 'todos') {
  filtroActual = estatus;
  const lista = document.getElementById('lista');
  lista.innerHTML = `<div class="cargando-msg">
    <i class="ti ti-loader-2 spin"></i> Cargando registros...
  </div>`;
  DATOS = [];
  HIST_SIGUIENTE = 0;
  const peticion = ++HIST_PETICION;
  HIST_CARGANDO = false;
  await cargarMasOficios(peticion);
}

/* Pide la siguiente parte y la agrega al final de la lista */
async function cargarMasOficios(peticion = HIST_PETICION) {
  if (HIST_CARGANDO || HIST_SIGUIENTE === null) return;
  HIST_CARGANDO = true;
  const boton = document.getElementById('btn-cargar-mas');
  if (boton) { boton.disabled = true; boton.innerHTML = '<i class="ti ti-loader-2 spin"></i> Cargando…'; }
  try {
    const url = urlHistorial(HIST_SIGUIENTE);
    const res = await apiFetch(url);
    if (!res.ok) throw new Error();
    const data = await res.json();
    if (peticion !== HIST_PETICION) return; // el filtro cambió mientras llegaba
    const inicio = DATOS.length;
    DATOS = DATOS.concat(data.items);
    HIST_TOTAL = data.total;
    HIST_SIGUIENTE = data.siguiente;
    ULTIMA_URL_OFICIOS = url;
    renderLista(DATOS, inicio);
    vigilarDocsPendientes();
  } catch {
    if (peticion !== HIST_PETICION) return;
    if (!DATOS.length) {
      document.getElementById('lista').innerHTML = `<div class="cargando-msg error">
        <i class="ti ti-alert-circle"></i> No se pudo conectar con el servidor.
      </div>`;
    } else if (boton) {
      boton.disabled = false; boton.innerHTML = 'No se pudo cargar. Intentar de nuevo';
    }
  } finally {
    if (peticion === HIST_PETICION) HIST_CARGANDO = false;
  }
}

/* Al acercarse al final de la lista se pide la siguiente parte sola */
const OBSERVADOR_FINAL = 'IntersectionObserver' in window
  ? new IntersectionObserver(entradas => {
      if (entradas.some(e => e.isIntersecting)) cargarMasOficios();
    }, { rootMargin: '400px 0px' })
  : null;

/* ── Render ── */
function construirTarjeta(r, i) {
  const [cls, lbl] = BADGE[r.estatus] || ['b-tur', 'Turnado'];

  const badgeHTML = r.turnado_a
    ? `<span class="badge ${cls}">${lbl}</span>
       <span style="font-size:10px;color:var(--txt2);margin-top:2px;">→ ${r.turnado_a}</span>
       ${r.turnado_por ? `<span style="font-size:9.5px;color:var(--txt2);opacity:.85;">por ${r.turnado_por}</span>` : ''}
       ${r.estatus === 'sub_turnado' && r.usuario_asignado_nombre ? `<span style="font-size:10px;color:#8A5F1E;font-weight:600;"><i class="ti ti-user"></i> Asignado a ${r.usuario_asignado_nombre}</span>` : ''}`
    : `<span class="badge ${cls}">${lbl}</span>`;

  const doc1HTML = r.doc1
    ? `<button class="btn-doc" onclick="verDocSeguro(${r.id}, 'doc1')">
         <i class="ti ti-file-type-pdf"></i> ${r.doc1.nombre}
       </button>`
    : null;

  const doc2HTML = r.doc2
    ? `<button class="btn-doc" onclick="verDocSeguro(${r.id}, 'doc2')">
         <i class="ti ti-file-type-pdf"></i> ${r.doc2.nombre}
       </button>`
    : null;

  const docsAdminHTML = (doc1HTML || doc2HTML)
    ? (doc1HTML || '') + (doc2HTML || '')
    : '<span style="font-size:12.5px;color:#999;font-style:italic;display:flex;align-items:center;gap:6px;"><i class=\'ti ti-file-off\'></i> No se proporcionaron archivos al momento de registrar</span>';

  // Documentos de respuesta del área: Turno (doc3) y Seguimiento (doc4),
  // con el nombre del archivo y quién lo adjuntó, cuando el servidor lo
  // reporta (doc3_subido_por / doc4_subido_por).
  const doc3HTML = r.doc3
    ? `<div class="doc-area-card" onclick="verDocSeguro(${r.id}, 'doc3')">
         <div class="doc-area-icon"><i class="ti ti-file-type-pdf"></i></div>
         <div class="doc-area-info">
           <span class="doc-area-nombre">Turno</span>
           <span class="doc-area-meta">${r.doc3.nombre}</span>
           ${r.doc3.subido_por ? `<span class="doc-area-subido-por"><i class="ti ti-user"></i> Subido por ${r.doc3.subido_por}</span>` : ''}
         </div>
         <div class="doc-area-abrir"><i class="ti ti-external-link"></i></div>
       </div>` : '';

  const doc4HTML = r.doc4
    ? `<div class="doc-area-card" onclick="verDocSeguro(${r.id}, 'doc4')">
         <div class="doc-area-icon"><i class="ti ti-file-type-pdf"></i></div>
         <div class="doc-area-info">
           <span class="doc-area-nombre">Seguimiento</span>
           <span class="doc-area-meta">${r.doc4.nombre}</span>
           ${r.doc4.subido_por ? `<span class="doc-area-subido-por"><i class="ti ti-user"></i> Subido por ${r.doc4.subido_por}</span>` : ''}
         </div>
         <div class="doc-area-abrir"><i class="ti ti-external-link"></i></div>
       </div>` : '';

  const cdHTML = r.cd
    ? `<div class="doc-area-card" onclick="verDocSeguro(${r.id}, 'cd')">
         <div class="doc-area-icon"><i class="ti ti-disc"></i></div>
         <div class="doc-area-info">
           <span class="doc-area-nombre">CD${r.numero_cd ? ` No. ${String(r.numero_cd).replace(/[&<>"]/g, '')}` : ''}</span>
           <span class="doc-area-meta">${r.cd.nombre}</span>
           ${r.cd.subido_por ? `<span class="doc-area-subido-por"><i class="ti ti-user"></i> Subido por ${r.cd.subido_por}</span>` : ''}
         </div>
         <div class="doc-area-abrir"><i class="ti ti-external-link"></i></div>
       </div>` : '';

  const extrasHTML = DocsExtra.tarjetas(r, 'doc-area');
  const docsAreaHTML = (doc3HTML || doc4HTML || cdHTML || extrasHTML)
    ? `<p class="t-docs-titulo" style="margin-top:14px">Documentos del Área</p>
       <div class="docs-area-grid">${doc3HTML}${doc4HTML}${cdHTML}${extrasHTML}</div>`
    : '';

  /* Nota de rechazo enviada al área (visible también para admin como referencia) */
  const notaRechazoHTML = (r.estatus === 'rechazado' && r.nota_rechazo)
    ? `<div class="obs-bloque" style="grid-column:1/-1;margin-bottom:14px;">
         <span class="obs-label" style="color:var(--alerta);">
           <i class="ti ti-alert-triangle"></i> Nota de corrección enviada al área
         </span>
         <div class="nota-rechazo-box">${r.nota_rechazo}</div>
       </div>`
    : '';

  let botonesHTML = '';
  if (r.estatus === 'por_turnar') {
    botonesHTML = `
      <button class="btn-accion btn-turnar" onclick="abrirTurnar(${r.id})">
        <i class="ti ti-arrow-forward"></i> Turnar a Área
      </button>`;
  } else if (r.estatus === 'atendido') {
    botonesHTML = `
      <button class="btn-accion btn-enviar" onclick="abrirRechazar(${r.id})">
        <i class="ti ti-arrow-back-up"></i> Rechazar
      </button>
      <button class="btn-accion btn-finalizar" onclick="finalizar(${r.id})">
        <i class="ti ti-circle-check"></i> Finalizar
      </button>`;
  } else if (r.estatus === 'completado') {
    botonesHTML = `<span style="font-size:11px;color:var(--verde-ok);font-weight:600;">
      <i class="ti ti-circle-check"></i> Completado
    </span>`;
  } else if (r.estatus === 'rechazado') {
    botonesHTML = `<span style="font-size:11px;color:var(--alerta);font-weight:600;">
      <i class="ti ti-clock"></i> Esperando corrección del área
    </span>`;
  } else {
    botonesHTML = `<span style="font-size:11px;color:var(--txt2);">
      <i class="ti ti-clock"></i> Pendiente de área
    </span>`;
  }

  // Oficio marcado con CD en Registro Automático: botón para subir la
  // información del CD, igual que "Turnar a Área" — independiente del
  // estatus, y disponible mientras no se haya subido ya.
  if (r.tiene_cd && !r.cd) {
    botonesHTML += `
      <button class="btn-accion btn-turnar" onclick="subirCd(${r.id})">
        <i class="ti ti-disc"></i> Subir CD
      </button>`;
  }

  /* Días transcurridos desde creación (turnado o por_turnar) */
  const enConteo   = (r.estatus === 'turnado' || r.estatus === 'sub_turnado' || r.estatus === 'por_turnar');
  /* dias_entrega: 0 o null = "No aplica" (sin plazo). Si tiene plazo,
     se muestran los días RESTANTES (plazo - transcurridos), no los
     transcurridos — antes se mostraban mal como si fueran lo mismo. */
  const tienePlazo    = enConteo && r.dias_entrega != null && r.dias_entrega > 0;
  const diasRestantes = tienePlazo ? (r.dias_entrega - (r.dias_transcurridos ?? 0)) : null;
  const esUrgente      = tienePlazo && diasRestantes <= 3;

  const textoVencimiento = diasRestantes == null ? '—'
    : diasRestantes < 0
      ? `<span style="color:var(--alerta);font-weight:700;">Vencido (${Math.abs(diasRestantes)} día${Math.abs(diasRestantes) !== 1 ? 's' : ''} tarde) 🔴</span>`
    : diasRestantes === 0
      ? '<span style="color:var(--alerta);font-weight:700;">¡Hoy!</span>'
      : diasRestantes + ' día' + (diasRestantes !== 1 ? 's' : '') + (esUrgente ? ' 🔴' : '');

  const bannerTexto = diasRestantes == null ? ''
    : diasRestantes < 0 ? `Vencido desde hace ${Math.abs(diasRestantes)} día${Math.abs(diasRestantes) !== 1 ? 's' : ''}`
    : diasRestantes === 0 ? '¡Vence hoy!'
    : `Atender en ${diasRestantes} día${diasRestantes !== 1 ? 's' : ''}`;

  const claseExtra = `${esUrgente ? 'tarjeta-urgente' : ''} ${r.estatus === 'rechazado' ? 'tarjeta-rechazada' : ''}`.trim();

  return `
  <div class="tarjeta ${claseExtra}" id="tarjeta-${i}">
    <div class="t-header-row" onclick="toggleTarjeta(${i})" role="button" aria-expanded="false">
      <label class="th-check" onclick="event.stopPropagation();" title="Seleccionar para generar PDF">
        <input type="checkbox" data-oficio-id="${r.id}" onchange="toggleSeleccion(${r.id}, this)"/>
      </label>
      <div class="t-header">
      <div class="th-bloque">
        <span class="th-label">N. Control</span>
        <span class="th-val mono">${r.n_control}</span>
        ${esUrgente ? `<span class="tag-prioridad"><i class="ti ti-clock"></i> ${bannerTexto}</span>` : ''}
      </div>
      <div class="th-bloque th-remitente">
        <span class="th-label">Remitente / Dependencia</span>
        <span class="th-val">${r.remitente || '—'}</span>
        <span class="th-val muted">${r.dependencia || ''}</span>
      </div>
      <div class="th-bloque">
        <span class="th-label">F. Sello</span>
        <span class="th-val">${formatFecha(r.f_sello)}</span>
      </div>
      <div class="th-bloque">
        <span class="th-label">F. Oficio</span>
        <span class="th-val">${formatFecha(r.f_oficio)}</span>
      </div>
      <div class="th-bloque">
        <span class="th-label">Días</span>
        <span class="th-val" style="${esUrgente ? 'color:var(--alerta);font-weight:700;' : ''}">
          ${textoVencimiento}
        </span>
      </div>
      <div class="th-bloque">
        <span class="th-label">Estatus</span>
        <div style="display:flex;flex-direction:column;gap:2px;">${badgeHTML}</div>
      </div>
      <button class="btn-toggle" aria-label="Expandir">
        <i class="ti ti-chevron-down"></i>
      </button>
      </div>
    </div>

    <div class="t-body" id="cuerpo-${i}">
      <div class="t-extra">
        <div class="t-extra-item">
          <span class="t-extra-label">N. Referencia</span>
          <span class="t-extra-val">${r.n_referencia || '—'}</span>
        </div>
        <div class="t-extra-item">
          <span class="t-extra-label">Turnado a</span>
          <span class="t-extra-val" style="font-weight:600;color:var(--guinda)">
            ${r.turnado_a || '—'}
          </span>
        </div>
        <div class="t-extra-item">
          <span class="t-extra-label">Turnado por</span>
          <span class="t-extra-val">${r.turnado_por || '—'}</span>
        </div>
        ${r.tiene_cd ? `<div class="t-extra-item">
          <label class="t-extra-label" for="cdnum-${r.id}">No. de CD</label>
          <span class="t-extra-val cd-num">
            <input id="cdnum-${r.id}" class="cd-num-input" type="text" maxlength="60" value="${String(r.numero_cd || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))}"
                   placeholder="Sin número" onclick="event.stopPropagation()" onkeydown="event.stopPropagation(); if (event.key === 'Enter') guardarNumeroCd(${r.id})"/>
            <button type="button" class="cd-num-btn" onclick="event.stopPropagation(); guardarNumeroCd(${r.id})" title="Guardar No. de CD"><i class="ti ti-device-floppy"></i> Guardar</button>
          </span>
        </div>` : `<div class="t-extra-item">
          <label class="t-extra-label" for="cdnum-${r.id}">CD</label>
          <span class="t-extra-val cd-num">
            <input id="cdnum-${r.id}" class="cd-num-input" type="text" maxlength="60" placeholder="No. de CD (opcional)"
                   onclick="event.stopPropagation()" onkeydown="event.stopPropagation(); if (event.key === 'Enter') agregarCd(${r.id})"/>
            <button type="button" class="cd-num-btn" onclick="event.stopPropagation(); agregarCd(${r.id})" title="Marcar este oficio con CD"><i class="ti ti-disc"></i> Agregar CD</button>
          </span>
        </div>`}
        <div class="t-extra-item">
          <span class="t-extra-label">F. Registro</span>
          <span class="t-extra-val">${formatFecha(r.f_registro)}</span>
        </div>
        <div class="t-extra-item">
          <span class="t-extra-label">Registrado el</span>
          <span class="t-extra-val">${formatFechaHora(r.created_at)}</span>
        </div>
        <div class="t-extra-item">
          <span class="t-extra-label">Hora Recibido</span>
          <span class="t-extra-val">${r.hora_recibido || '—'}</span>
        </div>
        <div class="t-extra-item">
          <span class="t-extra-label">Folio Despacho</span>
          <span class="t-extra-val">${r.folio_despacho || '—'}</span>
        </div>
        <div class="t-extra-item t-extra-instruccion">
          <span class="t-extra-label">Instrucción</span>
          <span class="t-extra-val">${r.instruccion || '—'}</span>
        </div>
      </div>

      <div class="t-docs-bloque">
        <p class="t-docs-titulo">Documentos adjuntos</p>
        <div class="t-docs">${docsAdminHTML}</div>
        ${docsAreaHTML}
      </div>

      <div class="t-inferior">
        ${notaRechazoHTML}
        <div class="obs-bloque">
          <span class="obs-label">Descripción del Asunto</span>
          <div style="
            background: var(--fondo-par, #faf5f7);
            border: 0.5px solid var(--borde, #e8d8de);
            border-radius: 5px;
            padding: 10px 12px;
            font-size: 13px;
            color: #333;
            line-height: 1.55;
            min-height: 60px;
            font-family: 'Montserrat', sans-serif;
          ">${r.descripcion || '<span style="color:#aaa;font-style:italic;">Sin descripción</span>'}</div>
        </div>
        <div class="obs-bloque">
          <span class="obs-label">Observaciones del Área</span>
          <div style="
            background: var(--fondo-par, #faf5f7);
            border: 0.5px solid var(--borde, #e8d8de);
            border-radius: 5px;
            padding: 10px 12px;
            font-size: 13px;
            color: #333;
            line-height: 1.55;
            min-height: 60px;
            font-family: 'Montserrat', sans-serif;
          ">${r.obs_area || '<span style="color:#aaa;font-style:italic;">Aún no hay observaciones</span>'}</div>
        </div>
        <div class="obs-bloque">
          <span class="obs-label">Observaciones Administración</span>
          <textarea class="obs-area" placeholder="Observaciones administración..."
            onblur="guardarObs(${r.id}, this.value)">${r.obs_admin || ''}</textarea>
        </div>
        <div class="acciones-col">
          <span class="acc-titulo">Acciones</span>
          ${botonesHTML}
          <button class="btn-accion btn-editar" onclick="abrirEditar(${r.id}); event.stopPropagation();">
            <i class="ti ti-edit"></i> Editar
          </button>
          <button class="btn-accion btn-eliminar" onclick="eliminar(${r.id}); event.stopPropagation();">
            <i class="ti ti-trash"></i> Eliminar
          </button>
        </div>
      </div>
    </div>
  </div>`;
}

/* Pinta la lista. Con `desde` > 0 solo agrega las tarjetas nuevas al final
   (las que ya estaban no se vuelven a dibujar). */
function renderLista(lista, desde = 0) {
  const el = document.getElementById('lista');
  document.getElementById('fin-lista')?.remove();
  if (!lista.length) {
    el.innerHTML = '<div class="cargando-msg">No hay registros con ese filtro.</div>';
  } else if (desde > 0) {
    el.insertAdjacentHTML('beforeend', lista.slice(desde).map((r, k) => construirTarjeta(r, desde + k)).join(''));
  } else {
    el.innerHTML = lista.map((r, i) => construirTarjeta(r, i)).join('');
  }
  if (lista.length && HIST_SIGUIENTE !== null) {
    el.insertAdjacentHTML('beforeend', `
      <div id="fin-lista" class="cargar-mas-wrap">
        <button type="button" id="btn-cargar-mas" class="btn-cargar-mas" onclick="cargarMasOficios()">
          <i class="ti ti-chevrons-down"></i> Cargar ${Math.min(POR_PAGINA, HIST_TOTAL - lista.length)} más
        </button>
      </div>`);
    OBSERVADOR_FINAL?.observe(document.getElementById('fin-lista'));
  }
  document.getElementById('tot').textContent = HIST_TOTAL;
  document.getElementById('pie-txt').textContent = lista.length
    ? `Mostrando 1–${lista.length} de ${HIST_TOTAL} registros`
    : 'Sin registros';
  actualizarBarraSeleccion(); // conserva la selección al cambiar de filtro/búsqueda
}

/* ── Toggle tarjeta ── */
function toggleTarjeta(i) {
  const t = document.getElementById(`tarjeta-${i}`);
  const a = t.classList.toggle('abierta');
  t.querySelector('.t-header').setAttribute('aria-expanded', a);
}

function filtrar(btn, estatus) {
  document.querySelectorAll('.chip').forEach(b => b.classList.remove('on'));
  btn.classList.add('on');
  filtroActual = estatus;
  if (estatus !== 'sub_turnado') { filtroPersona = null; filtroPersonaNombre = ''; }
  pintarFiltroPersona();
  const buscador = document.getElementById('buscador');
  if (buscador) buscador.value = '';
  const btnLimpiar = document.getElementById('btn-limpiar-busqueda');
  if (btnLimpiar) btnLimpiar.style.display = 'none';
  cargarOficios(estatus);
  if (estatus === 'sub_turnado') abrirVentanaSubturnado();
}

/* ── Búsqueda en tiempo real (filtra sobre DATOS ya cargados, junto
   con el filtro de área) ── */
function buscar(texto) {
  const btnLimpiar = document.getElementById('btn-limpiar-busqueda');
  if (btnLimpiar) btnLimpiar.style.display = texto.trim() ? 'flex' : 'none';
  aplicarFiltrosLocales();
}

function limpiarBusqueda() {
  const buscador = document.getElementById('buscador');
  if (buscador) buscador.value = '';
  const btnLimpiar = document.getElementById('btn-limpiar-busqueda');
  if (btnLimpiar) btnLimpiar.style.display = 'none';
  aplicarFiltrosLocales();
}

async function guardarObs(id, valor) {
  try {
    await apiFetch(`${API}/oficios/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ obs_admin: valor })
    });
  } catch (err) { console.error('[guardarObs]', err); }
}

/* ── Finalizar ── */
async function finalizar(id) {
  const ok = await sbisConfirm({
    titulo:  'Finalizar oficio',
    mensaje: '¿Marcar este oficio como Completado? Esta acción es definitiva.',
    btnOk:   'Finalizar',
    tipo:    'confirm'
  });
  if (!ok) return;
  try {
    const res = await apiFetch(`${API}/oficios/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ estatus: 'completado' })
    });
    if (res.ok) {
      await sbisAlert({ titulo: 'Completado', mensaje: 'El oficio fue marcado como completado.', tipo: 'success', btnOk: 'Aceptar' });
      cargarOficios(filtroActual);
    } else {
      const d = await res.json();
      await sbisAlert({ titulo: 'Error', mensaje: d.mensaje || 'No se pudo finalizar.', tipo: 'error' });
    }
  } catch (err) {
    await sbisAlert({ titulo: 'Error de conexión', mensaje: err.message, tipo: 'error' });
  }
}

/* ── No. de CD (opcional) de un oficio que trae CD ── */
async function agregarCd(id) {
  const campo = document.getElementById('cdnum-' + id);
  try {
    const res = await apiFetch(`${API}/oficios/${id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tiene_cd: true, numero_cd: campo ? campo.value.trim() : '' })
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.mensaje || 'No se pudo agregar el CD.');
    sbisAlert({ titulo: 'CD agregado', mensaje: 'El oficio quedó marcado con CD.', tipo: 'success', btnOk: 'Aceptar' });
    cargarOficios(filtroActual);
  } catch (err) {
    sbisAlert({ titulo: 'Error', mensaje: err.message, tipo: 'error', btnOk: 'Aceptar' });
  }
}

async function guardarNumeroCd(id) {
  const campo = document.getElementById(`cdnum-${id}`);
  if (!campo) return;
  try {
    const res = await apiFetch(`${API}/oficios/${id}/numero-cd`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ numero_cd: campo.value })
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return sbisAlert({ titulo: 'Error', mensaje: d.mensaje || 'No se pudo guardar el No. de CD.', tipo: 'error' });
    const r = (typeof DATOS !== 'undefined' ? DATOS : []).find(x => x.id === id);
    if (r) r.numero_cd = d.numero_cd;
    sbisAlert({ titulo: 'No. de CD guardado', mensaje: d.numero_cd ? `Quedó registrado el CD ${d.numero_cd}.` : 'Se quitó el No. de CD.', tipo: 'success', btnOk: 'Aceptar' });
  } catch (err) {
    sbisAlert({ titulo: 'Error de conexión', mensaje: err.message, tipo: 'error' });
  }
}

/* ── Subir CD (oficios marcados con tiene_cd en Registro Automático) ── */
function subirCd(id) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.pdf,.doc,.docx,image/*';
  input.onchange = async () => {
    const archivo = input.files?.[0];
    if (!archivo) return;
    try {
      const fd = new FormData();
      fd.append('cd', archivo);
      const res = await apiFetch(`${API}/oficios/${id}/cd`, { method: 'POST', body: fd });
      if (res.ok) {
        await sbisAlert({ titulo: 'CD subido', mensaje: 'La información del CD se adjuntó al oficio.', tipo: 'success', btnOk: 'Aceptar' });
        cargarOficios(filtroActual);
      } else {
        const d = await res.json();
        await sbisAlert({ titulo: 'Error', mensaje: d.mensaje || 'No se pudo subir el CD.', tipo: 'error' });
      }
    } catch (err) {
      await sbisAlert({ titulo: 'Error de conexión', mensaje: err.message, tipo: 'error' });
    }
  };
  input.click();
}

/* ── Eliminar ── */
async function eliminar(id) {
  // MiniSEBISO pregunta (salta junto a la ventana y la ventana es su globo);
  // si no está disponible, se usa la ventana de confirmación de siempre.
  const oficio = DATOS.find(o => String(o.id) === String(id));
  const numero = oficio && oficio.n_control ? oficio.n_control : '';
  const ok = window.MiniSEBISO && window.MiniSEBISO.preguntar
    ? await window.MiniSEBISO.preguntar({
        titulo:    '¡Hola!',
        pregunta:  numero ? `¿Eliminamos el Oficio No. ${numero}?` : '¿Eliminamos este oficio?',
        detalle:   'Esta acción no se puede deshacer.',
        btnOk:     'Sí, eliminar',
        btnCancel: 'Cancelar'
      })
    : await sbisConfirm({
        titulo:   'Eliminar oficio',
        mensaje:  'Esta acción no se puede deshacer. ¿Confirmas eliminar este registro?',
        btnOk:    'Eliminar',
        btnCancel:'Cancelar',
        tipo:     'danger'
      });
  if (!ok) return;
  try {
    const res = await apiFetch(`${API}/oficios/${id}`, { method: 'DELETE' });
    if (res.ok) {
      await sbisAlert({ titulo: 'Eliminado', mensaje: 'El registro fue eliminado correctamente.', tipo: 'success', btnOk: 'Aceptar' });
      cargarOficios(filtroActual);
    } else {
      const d = await res.json();
      await sbisAlert({ titulo: 'Error', mensaje: d.mensaje || 'No se pudo eliminar.', tipo: 'error' });
    }
  } catch (err) {
    await sbisAlert({ titulo: 'Error de conexión', mensaje: err.message, tipo: 'error' });
  }
}

/* ── Ver documento de forma segura ── */
let ULTIMA_URL_OFICIOS = null;
/* ── Documentos que se están subiendo a Drive en segundo plano ──
   Al registrar un oficio el PDF puede tardar unos segundos en subirse. Mientras
   haya alguno "Generando PDF…" se revisa la lista en silencio cada 7 s y, en
   cuanto alguno termina, se vuelve a pintar (se detiene solo al no quedar
   ninguno, o tras ~7 min). */
let TIMER_DOCS = null;
let INTENTOS_DOCS = 0;
const SLOTS_DOC = ['doc1', 'doc2', 'doc3', 'doc4'];
const firmaDocsPendientes = (lista) => (lista || [])
  .filter(r => SLOTS_DOC.some(s => r[s]?.tipo === 'pendiente'))
  .map(r => r.id).join(',');

function vigilarDocsPendientes() {
  clearTimeout(TIMER_DOCS);
  if (!firmaDocsPendientes(DATOS)) { INTENTOS_DOCS = 0; return; }
  if (INTENTOS_DOCS >= 60) return;
  TIMER_DOCS = setTimeout(async () => {
    if (!document.hidden) {
      INTENTOS_DOCS++;
      try {
        // Se vuelve a pedir lo ya mostrado (hasta 50) y se actualizan esas tarjetas
        const res = await apiFetch(urlHistorial(0, Math.min(50, Math.max(DATOS.length, POR_PAGINA))));
        if (res.ok) {
          const { items } = await res.json();
          if (firmaDocsPendientes(items) !== firmaDocsPendientes(DATOS)) {
            const porId = new Map(items.map(o => [o.id, o]));
            DATOS = DATOS.map(o => porId.get(o.id) || o);
            renderLista(DATOS);
          }
        }
      } catch { /* sin red: se reintenta en el siguiente ciclo */ }
    }
    vigilarDocsPendientes();
  }, 7000);
}

/* Abre el documento en el visor de la misma página (js/visor-documento.js),
   al centro de la pantalla y con botones de Descargar e Imprimir. */
const NOMBRE_SLOT_DOC = { doc1: 'Documento del registro', doc2: 'Documento del registro', doc3: 'Turno', doc4: 'Seguimiento' };
async function verDocSeguro(oficioId, slot) {
  const oficio = (typeof DATOS !== 'undefined' ? DATOS : []).find(o => o.id === oficioId);
  abrirVisorDocumento({
    titulo: NOMBRE_SLOT_DOC[slot] || 'Documento adicional',
    etiqueta: oficio?.n_control ? `N. Control ${oficio.n_control}` : '',
    obtenerUrl: async () => {
      const res = await apiFetch(`${API}/oficios/${oficioId}/doc-token/${slot}`);
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.mensaje || 'No se pudo abrir el documento.');
      }
      return (await res.json()).url;
    },
  });
}

function formatFecha(iso) {
  if (!iso) return '—';
  const [y, m, d] = iso.split('T')[0].split('-');
  return `${d}/${m}/${y}`;
}

/* Fecha + hora de un timestamp (ej. created_at), en horario de México */
function formatFechaHora(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  const fecha = d.toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit', month: '2-digit', year: 'numeric' });
  const hora  = d.toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City', hour: '2-digit', minute: '2-digit', hour12: true });
  return `${fecha} — ${hora}`;
}

function mostrarFecha() {
  const el = document.getElementById('header-fecha');
  if (!el) return;
  const txt = new Date().toLocaleDateString('es-MX',
    { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  el.textContent = txt.charAt(0).toUpperCase() + txt.slice(1);
}

/* ════════════════════════════════════════════════════
   MODAL DE EDICIÓN
   ════════════════════════════════════════════════════ */
let editandoId = null;

function abrirEditar(id) {
  const r = DATOS.find(o => o.id === id);
  if (!r) return;
  editandoId = id;

  document.getElementById('edit-f-oficio').value      = r.f_oficio?.split('T')[0] || '';
  document.getElementById('edit-f-sello').value       = r.f_sello?.split('T')[0]  || '';
  document.getElementById('edit-remitente').value     = r.remitente    || '';
  document.getElementById('edit-dependencia').value   = r.dependencia  || '';
  document.getElementById('edit-numero').value        = r.numero       || '';
  document.getElementById('edit-n-referencia').value  = r.n_referencia || '';
  document.getElementById('edit-instruccion').value   = r.instruccion  || '';
  document.getElementById('edit-folio').value         = r.folio_despacho || '';
  document.getElementById('edit-hora').value          = r.hora_recibido  || '';
  document.getElementById('edit-dias').value          = r.dias_entrega != null ? String(r.dias_entrega) : '';
  document.getElementById('edit-descripcion').value   = r.descripcion    || '';
  document.getElementById('edit-turnado').value       = r.turnado_a      || '';
  document.getElementById('edit-tiene-cd').value      = r.tiene_cd ? 'si' : 'no';
  document.getElementById('edit-numero-cd').value     = r.numero_cd || '';
  mostrarEditNumeroCd();
  document.getElementById('edit-error').textContent   = '';

  // Si aún no se turna, "Actualizar cambios" también lo turna al área elegida
  const porTurnar = r.estatus === 'por_turnar';
  editandoPorTurnar = porTurnar;

  // Sugerencia del historial (se calcula al generar el PDF del turno): llena
  // Área e Instrucción si aún están vacías, y lo avisa debajo de cada campo.
  document.querySelectorAll('.edit-sugerido').forEach(el => el.remove());
  if (porTurnar) {
    const marcar = (id) => {
      const nota = document.createElement('small');
      nota.className = 'edit-sugerido';
      nota.innerHTML = '<i class="ti ti-sparkles"></i> Sugerido según el historial';
      document.getElementById(id).insertAdjacentElement('afterend', nota);
    };
    if (!r.turnado_a && r.area_sugerida) { document.getElementById('edit-turnado').value = r.area_sugerida; marcar('edit-turnado'); }
    if (!r.instruccion && r.instruccion_sugerida) { document.getElementById('edit-instruccion').value = r.instruccion_sugerida; marcar('edit-instruccion'); }
  }

  document.getElementById('modal-editar').style.display = 'flex';
  // MiniSEBISO (con lentes) abre la ventana y acompaña mientras se edita;
  // su mensaje se queda fijo y sus ojos siguen el cursor
  if (window.MiniSEBISO && window.MiniSEBISO.ayudarEditar) {
    window.MiniSEBISO.ayudarEditar(document.getElementById('modal-editar'), {
      texto: porTurnar
        ? '¡Hola! Agrega la Instrucción, la Hora y el Área a turnar. Yo me encargo del resto.'
        : (r.n_control ? `¡Te ayudo a editar el Oficio No. ${r.n_control}!` : '¡Te ayudo a editar este oficio!'),
      persistente: true
    });
  }
}

function cerrarEditar() {
  document.getElementById('modal-editar').style.display = 'none';
  editandoId = null;
}

let editandoPorTurnar = false;

function mostrarEditNumeroCd() {
  const si = document.getElementById('edit-tiene-cd').value === 'si';
  document.getElementById('edit-campo-numero-cd').hidden = !si;
  if (!si) document.getElementById('edit-numero-cd').value = '';
}

async function guardarEdicion() {
  if (!editandoId) return;
  const turnar = editandoPorTurnar;

  const errEl     = document.getElementById('edit-error');

  // Se puede guardar con campos vacíos; solo turnar exige el Área.
  if (turnar && !document.getElementById('edit-turnado').value) {
    const campo = document.getElementById('edit-turnado');
    const mensaje = 'Selecciona el Área para turnar';
    const senalo = window.MiniSEBISO && window.MiniSEBISO.senalar ? window.MiniSEBISO.senalar(campo, mensaje) : false;
    if (!senalo) errEl.textContent = mensaje + '.';
    campo.focus();
    return;
  }
  errEl.textContent = '';

  const payload = {
    f_oficio:       document.getElementById('edit-f-oficio').value      || null,
    f_sello:        document.getElementById('edit-f-sello').value       || null,
    remitente:      document.getElementById('edit-remitente').value     || null,
    dependencia:    document.getElementById('edit-dependencia').value   || null,
    numero:         document.getElementById('edit-numero').value        || null,
    n_referencia:   document.getElementById('edit-n-referencia').value  || null,
    instruccion:    document.getElementById('edit-instruccion').value   || null,
    folio_despacho: document.getElementById('edit-folio').value         || null,
    hora_recibido:  document.getElementById('edit-hora').value          || null,
    dias_entrega:   document.getElementById('edit-dias').value ? Number(document.getElementById('edit-dias').value) : null,
    descripcion:    document.getElementById('edit-descripcion').value   || null,
    turnado_a:      document.getElementById('edit-turnado').value       || null,
  };
  payload.tiene_cd  = document.getElementById('edit-tiene-cd').value === 'si';
  payload.numero_cd = payload.tiene_cd ? (document.getElementById('edit-numero-cd').value.trim() || null) : null;
  const areaTurnar = document.getElementById('edit-turnado').value;
  if (turnar) payload.estatus = 'turnado';

  const btnGuardar = document.getElementById('edit-btn-guardar');
  const textoBoton = btnGuardar.innerHTML;
  btnGuardar.disabled     = true;
  btnGuardar.textContent  = turnar ? 'Turnando...' : 'Actualizando...';

  try {
    const res = await apiFetch(`${API}/oficios/${editandoId}`, {
      method:  'PUT',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(payload)
    });
    if (!res.ok) {
      const d = await res.json();
      throw new Error(d.mensaje || 'Error al guardar');
    }
    cerrarEditar();
    cargarOficios(filtroActual);
    // MiniSEBISO avisa (después de regresar a su esquina tras cerrar la ventana)
    if (window.MiniSEBISO && window.MiniSEBISO.preguntar) {
      await new Promise(r => setTimeout(r, 600));
      await window.MiniSEBISO.preguntar({
        titulo:   '¡Listo!',
        pregunta: turnar
          ? `He agregado la información y turnado a ${areaTurnar}.`
          : 'He agregado la información del oficio.',
        btnOk:    'Continuar…',
        iconoOk:  'ti-arrow-right',
        soloOk:   true,
        saludoOk: '¡Perfecto!',
        textoOk:  'Sigamos trabajando…'
      });
      return;
    }
    await sbisAlert(turnar ? {
      titulo:  'Oficio turnado',
      mensaje: `Cambios guardados y turnado correctamente a: ${areaTurnar}`,
      tipo:    'success',
      btnOk:   'Aceptar'
    } : {
      titulo:  'Cambios guardados',
      mensaje: 'El registro fue actualizado correctamente.',
      tipo:    'success',
      btnOk:   'Aceptar'
    });
  } catch (err) {
    errEl.textContent = err.message || 'No se pudo guardar.';
    await sbisAlert({
      titulo:  'Error al guardar',
      mensaje: err.message || 'No se pudo actualizar el registro.',
      tipo:    'error'
    });
  } finally {
    btnGuardar.disabled  = false;
    btnGuardar.innerHTML = textoBoton;
  }
}

/* ════════════════════════════════════════════════════
   MODAL: TURNAR A ÁREA  (por_turnar → turnado)
   ════════════════════════════════════════════════════ */
let turnandoId = null;

function abrirTurnar(id) {
  turnandoId = id;
  document.getElementById('turnar-area').value  = '';
  document.getElementById('turnar-hora').value  = '';
  document.getElementById('turnar-error').textContent = '';
  document.getElementById('modal-turnar').style.display = 'flex';
}

function cerrarTurnar() {
  document.getElementById('modal-turnar').style.display = 'none';
  turnandoId = null;
}

async function guardarTurnado() {
  if (!turnandoId) return;

  const area  = document.getElementById('turnar-area').value;
  const hora  = document.getElementById('turnar-hora').value;
  const errEl = document.getElementById('turnar-error');

  if (!area) {
    errEl.textContent = 'Selecciona un área para turnar el oficio.';
    return;
  }
  errEl.textContent = '';

  const btn = document.getElementById('turnar-btn-guardar');
  btn.disabled    = true;
  btn.textContent = 'Turnando...';

  try {
    const res = await apiFetch(`${API}/oficios/${turnandoId}`, {
      method:  'PUT',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ estatus: 'turnado', turnado_a: area, hora_recibido: hora || null })
    });
    if (!res.ok) {
      const d = await res.json();
      throw new Error(d.mensaje || 'No se pudo turnar el oficio.');
    }
    cerrarTurnar();
    cargarOficios(filtroActual);
    await sbisAlert({
      titulo:  'Oficio turnado',
      mensaje: `Turnado correctamente a: ${area}`,
      tipo:    'success',
      btnOk:   'Aceptar'
    });
  } catch (err) {
    errEl.textContent = err.message || 'No se pudo turnar el oficio.';
  } finally {
    btn.disabled    = false;
    btn.innerHTML   = '<i class="ti ti-arrow-forward"></i> Turnar';
  }
}

/* ════════════════════════════════════════════════════
   MODAL: RECHAZAR / SOLICITAR CORRECCIÓN (atendido → rechazado)
   ════════════════════════════════════════════════════ */
let rechazandoId = null;

function abrirRechazar(id) {
  rechazandoId = id;
  document.getElementById('rechazar-nota').value = '';
  document.getElementById('rechazar-error').textContent = '';
  document.getElementById('modal-rechazar').style.display = 'flex';
}

function cerrarRechazar() {
  document.getElementById('modal-rechazar').style.display = 'none';
  rechazandoId = null;
}

async function guardarRechazo() {
  if (!rechazandoId) return;

  const nota  = document.getElementById('rechazar-nota').value.trim();
  const errEl = document.getElementById('rechazar-error');

  if (!nota) {
    errEl.textContent = 'Describe el motivo de la corrección.';
    return;
  }
  errEl.textContent = '';

  const btn = document.getElementById('rechazar-btn-guardar');
  btn.disabled  = true;
  btn.innerHTML = 'Enviando...';

  try {
    const res = await apiFetch(`${API}/oficios/${rechazandoId}`, {
      method:  'PUT',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ estatus: 'rechazado', nota_rechazo: nota })
    });
    if (!res.ok) {
      const d = await res.json();
      throw new Error(d.mensaje || 'No se pudo rechazar el oficio.');
    }
    cerrarRechazar();
    cargarOficios(filtroActual);
    await sbisAlert({
      titulo:  'Oficio rechazado',
      mensaje: 'Se notificó al área para que realice las correcciones indicadas.',
      tipo:    'warning',
      btnOk:   'Aceptar'
    });
  } catch (err) {
    errEl.textContent = err.message || 'No se pudo rechazar el oficio.';
  } finally {
    btn.disabled  = false;
    btn.innerHTML = '<i class="ti ti-arrow-back-up"></i> Rechazar y enviar nota';
  }
}

/* ════════════════════════════════════════════════════
   SELECCIÓN DE HASTA 4 REGISTROS → GENERAR PDF (Sheets)
   ════════════════════════════════════════════════════ */
function toggleSeleccion(id, checkbox) {
  if (checkbox.checked) {
    if (SELECCION.length >= 4) {
      checkbox.checked = false;
      sbisAlert({
        titulo:  'Máximo 4 registros',
        mensaje: 'Solo puedes seleccionar hasta 4 registros para generar el PDF.',
        tipo:    'warning'
      });
      return;
    }
    SELECCION.push(id);
  } else {
    SELECCION = SELECCION.filter(x => x !== id);
  }
  actualizarBarraSeleccion();
}

function actualizarBarraSeleccion() {
  const barra   = document.getElementById('barra-seleccion');
  const count   = document.getElementById('bs-count');
  const btnGen  = document.getElementById('bs-btn-generar');

  count.textContent = SELECCION.length;
  btnGen.disabled    = SELECCION.length === 0;
  barra.classList.toggle('visible', SELECCION.length > 0);

  // Marcar visualmente las tarjetas seleccionadas y deshabilitar checkboxes
  // cuando ya se alcanzó el máximo, para que no confunda al usuario.
  document.querySelectorAll('[data-oficio-id]').forEach(cb => {
    const id = Number(cb.getAttribute('data-oficio-id'));
    const marcado = SELECCION.includes(id);
    cb.checked = marcado;
    cb.disabled = !marcado && SELECCION.length >= 4;
    const tarjeta = cb.closest('.tarjeta');
    if (tarjeta) tarjeta.classList.toggle('seleccionada', marcado);
  });
}

function limpiarSeleccion() {
  SELECCION = [];
  actualizarBarraSeleccion();
}

async function generarPdfSeleccion() {
  if (!SELECCION.length) return;

  const btn = document.getElementById('bs-btn-generar');
  btn.disabled  = true;
  btn.innerHTML = '<i class="ti ti-loader-2 spin"></i> Generando...';

  try {
    const res = await apiFetch(`${API}/oficios/generar-pdf`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ ids: SELECCION })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.mensaje || 'No se pudo generar el PDF.');

    agregarPdfAlPanel(data);
    limpiarSeleccion();

    await sbisAlert({
      titulo:  'PDF generado',
      mensaje: `Se generó correctamente el PDF con los N. de Control: ${data.folios.join(', ')}.`,
      tipo:    'success',
      btnOk:   'Aceptar'
    });
  } catch (err) {
    await sbisAlert({
      titulo:  'Error al generar PDF',
      mensaje: err.message || 'Ocurrió un error al generar el PDF.',
      tipo:    'error'
    });
  } finally {
    btn.disabled  = false;
    btn.innerHTML = '<i class="ti ti-file-type-pdf"></i> Generar PDF';
  }
}

/* ════════════════════════════════════════════════════
   PANEL DE PDFs GENERADOS (historial persistente)
   Selección múltiple + eliminación masiva, sin botón
   de eliminar por cada PDF individual.
   ════════════════════════════════════════════════════ */
async function cargarPdfsGenerados() {
  try {
    const res = await apiFetch(`${API}/pdfs-generados`);
    if (!res.ok) return;
    const rows = await res.json();
    const panel = document.getElementById('panel-pdfs');
    const lista = document.getElementById('panel-pdfs-lista');
    lista.innerHTML = '';
    SELECCION_PDF = [];
    rows.forEach(row => lista.appendChild(crearBotonPdf(row)));
    panel.classList.toggle('visible', rows.length > 0);
    actualizarPdfBarraSeleccion();
  } catch (err) {
    console.error('[cargarPdfsGenerados]', err);
  }
}

function crearBotonPdf(row) {
  const wrap = document.createElement('div');
  wrap.className = 'pdf-item';
  wrap.dataset.pdfId = row.id;

  const chk = document.createElement('input');
  chk.type = 'checkbox';
  chk.className = 'pdf-chk';
  chk.title = 'Seleccionar este PDF';
  chk.addEventListener('change', () => togglePdfSeleccion(row.id, chk, wrap));

  const a = document.createElement('a');
  a.href = row.url;
  a.target = '_blank';
  a.rel = 'noopener';
  a.className = 'btn-ver-pdf';
  const controles = (row.folios || []).join(', ');
  a.innerHTML = `<i class="ti ti-eye"></i> Ver PDF N. Control ${controles}`;
  // Se abre en el visor de la misma página (js/visor-documento.js); el enlace
  // a Drive se conserva por si se abre con clic central / "abrir en pestaña".
  a.addEventListener('click', (e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    abrirVisorDocumento({
      titulo: 'Listado PDF',
      etiqueta: (row.folios || []).length > 1 ? `${row.folios.length} oficios` : '',
      subtitulo: `N. Control ${controles}`,
      obtenerUrl: async () => {
        const r = await apiFetch(`${API}/pdfs-generados/${row.id}/token`);
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw new Error(d.mensaje || 'No se pudo abrir el PDF.');
        }
        return (await r.json()).url;
      },
    });
  });

  wrap.appendChild(chk);
  wrap.appendChild(a);
  return wrap;
}

function togglePdfSeleccion(id, checkbox, wrapEl) {
  if (checkbox.checked) {
    if (!SELECCION_PDF.includes(id)) SELECCION_PDF.push(id);
  } else {
    SELECCION_PDF = SELECCION_PDF.filter(x => x !== id);
  }
  wrapEl.classList.toggle('seleccionado', checkbox.checked);
  actualizarPdfBarraSeleccion();
}

function togglePdfSeleccionarTodos(checkboxTodos) {
  const marcar = checkboxTodos.checked;
  document.querySelectorAll('#panel-pdfs-lista .pdf-item').forEach(wrap => {
    const chk = wrap.querySelector('.pdf-chk');
    const id  = Number(wrap.dataset.pdfId);
    chk.checked = marcar;
    wrap.classList.toggle('seleccionado', marcar);
    if (marcar) {
      if (!SELECCION_PDF.includes(id)) SELECCION_PDF.push(id);
    }
  });
  if (!marcar) SELECCION_PDF = [];
  actualizarPdfBarraSeleccion();
}

function actualizarPdfBarraSeleccion() {
  const btn   = document.getElementById('btn-eliminar-pdfs-sel');
  const count = document.getElementById('pdf-sel-count');
  const chkTodos = document.getElementById('pdf-chk-todos');
  if (!btn || !count) return;

  count.textContent = SELECCION_PDF.length;
  btn.classList.toggle('visible', SELECCION_PDF.length > 0);

  const total = document.querySelectorAll('#panel-pdfs-lista .pdf-item').length;
  if (chkTodos) {
    chkTodos.checked = total > 0 && SELECCION_PDF.length === total;
    chkTodos.indeterminate = SELECCION_PDF.length > 0 && SELECCION_PDF.length < total;
  }
}

async function eliminarPdfsSeleccionados() {
  if (!SELECCION_PDF.length) return;

  const ok = await sbisConfirm({
    titulo:   `Eliminar ${SELECCION_PDF.length} PDF${SELECCION_PDF.length !== 1 ? 's' : ''}`,
    mensaje:  'Se eliminarán del sistema y, si es posible, también los archivos en Drive. Esta acción no se puede deshacer.',
    btnOk:    'Eliminar',
    btnCancel:'Cancelar',
    tipo:     'danger'
  });
  if (!ok) return;

  const btn = document.getElementById('btn-eliminar-pdfs-sel');
  btn.disabled  = true;
  const idsAEliminar = [...SELECCION_PDF];

  try {
    const resultados = await Promise.allSettled(
      idsAEliminar.map(id => apiFetch(`${API}/pdfs-generados/${id}`, { method: 'DELETE' }))
    );
    const fallidos = resultados.filter(r => r.status === 'rejected' || (r.value && !r.value.ok)).length;

    idsAEliminar.forEach(id => {
      const wrap = document.querySelector(`#panel-pdfs-lista .pdf-item[data-pdf-id="${id}"]`);
      if (wrap) wrap.remove();
    });
    SELECCION_PDF = [];

    const lista = document.getElementById('panel-pdfs-lista');
    const panel = document.getElementById('panel-pdfs');
    if (!lista.children.length) panel.classList.remove('visible');
    actualizarPdfBarraSeleccion();

    if (fallidos > 0) {
      await sbisAlert({ titulo: 'Eliminación parcial', mensaje: `${fallidos} PDF(s) no se pudieron eliminar.`, tipo: 'warning' });
    } else {
      await sbisAlert({ titulo: 'PDFs eliminados', mensaje: 'Los PDFs seleccionados se eliminaron correctamente.', tipo: 'success' });
    }
  } catch (err) {
    await sbisAlert({ titulo: 'Error', mensaje: err.message || 'No se pudieron eliminar los PDFs.', tipo: 'error' });
  } finally {
    btn.disabled = false;
  }
}

function agregarPdfAlPanel(row) {
  const panel = document.getElementById('panel-pdfs');
  const lista = document.getElementById('panel-pdfs-lista');
  lista.prepend(crearBotonPdf(row));
  panel.classList.add('visible');
  actualizarPdfBarraSeleccion();
}

document.addEventListener('DOMContentLoaded', () => {
  if (!iniciarSesion()) return;
  inyectarModales();
  mostrarFecha();
  poblarFiltroArea();
  cargarOficios();
  cargarPdfsGenerados();
  iniciarHeartbeat();
  iniciarContadorUsuariosActivos();

  document.getElementById('modal-editar').addEventListener('click', function(e) {
    if (e.target === this) cerrarEditar();
  });
  document.getElementById('modal-turnar').addEventListener('click', function(e) {
    if (e.target === this) cerrarTurnar();
  });
  document.getElementById('modal-rechazar').addEventListener('click', function(e) {
    if (e.target === this) cerrarRechazar();
  });
});

/* ── Romper el acceso vía botón "Atrás" tras cerrar sesión ── */
window.addEventListener('pageshow', (evento) => {
  if (evento.persisted) {
    if (!iniciarSesion()) return;
    cargarOficios(filtroActual);
    cargarPdfsGenerados();
  }
});

/* ── Ventanita de Sub-turnado: «Selecciona área» → personas del área ──
   Al abrir el chip Sub-turnado se elige un área y, de su desplegable,
   una persona para ver solo lo que tiene sub-turnado.
   Los desplegables son propios (no <select>) para poder darles diseño. */

/* Desplegable con estilo: botón + lista. Devuelve { el, setOpciones, setActivo, valor, etiqueta }.
   Opciones: [{ valor, texto, detalle? }]. Teclado: ↑ ↓ Enter Esc. */
function crearDesplegable({ id, placeholder, onChange }) {
  const el = document.createElement('div');
  el.className = 'dd';
  el.innerHTML = `
    <button type="button" class="dd-btn" id="${id}" aria-haspopup="listbox" aria-expanded="false">
      <span class="dd-txt dd-vacio">${placeholder}</span>
      <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M7 10l5 5 5-5z"/></svg>
    </button>
    <ul class="dd-lista" role="listbox" tabindex="-1" hidden></ul>`;
  const btn = el.querySelector('.dd-btn'), txt = el.querySelector('.dd-txt'), ul = el.querySelector('.dd-lista');
  let opciones = [], valor = '', etiqueta = '', indice = -1;

  const pintarSeleccion = () => {
    const o = opciones.find(x => String(x.valor) === String(valor));
    txt.textContent = o ? o.texto : placeholder;
    txt.classList.toggle('dd-vacio', !o);
    etiqueta = o ? (o.nombre || o.texto) : '';
    ul.querySelectorAll('li').forEach(li => li.setAttribute('aria-selected', String(li.dataset.valor === String(valor))));
  };
  const cerrar = () => { ul.hidden = true; btn.setAttribute('aria-expanded', 'false'); el.classList.remove('abierto'); };
  const abrir = () => {
    if (btn.disabled) return;
    ul.hidden = false; btn.setAttribute('aria-expanded', 'true'); el.classList.add('abierto');
    indice = Math.max(0, opciones.findIndex(x => String(x.valor) === String(valor)));
    resaltar();
  };
  const resaltar = () => {
    ul.querySelectorAll('li').forEach((li, i) => li.classList.toggle('dd-foco', i === indice));
    ul.querySelector('.dd-foco')?.scrollIntoView({ block: 'nearest' });
  };
  const elegir = (v) => { valor = v; pintarSeleccion(); cerrar(); onChange && onChange(valor); btn.focus(); };

  btn.addEventListener('click', () => (ul.hidden ? abrir() : cerrar()));
  btn.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (ul.hidden) return abrir();
      indice = (indice + (e.key === 'ArrowDown' ? 1 : -1) + opciones.length) % opciones.length; resaltar();
    } else if ((e.key === 'Enter' || e.key === ' ') && !ul.hidden) {
      e.preventDefault(); if (opciones[indice]) elegir(opciones[indice].valor);
    } else if (e.key === 'Escape' && !ul.hidden) { e.stopPropagation(); cerrar(); }
  });
  document.addEventListener('click', e => { if (!el.contains(e.target)) cerrar(); });

  return {
    el,
    get valor() { return valor; },
    get etiqueta() { return etiqueta; },
    setOpciones(lista, nuevoValor = '') {
      opciones = lista; valor = nuevoValor;
      ul.innerHTML = lista.map(o => `
        <li role="option" data-valor="${o.valor}" aria-selected="false">
          <span>${o.texto}</span>${o.detalle != null ? `<em>${o.detalle}</em>` : ''}
        </li>`).join('');
      ul.querySelectorAll('li').forEach((li, i) => {
        li.addEventListener('click', () => elegir(opciones[i].valor));
        li.addEventListener('mousemove', () => { indice = i; resaltar(); });
      });
      pintarSeleccion();
    },
    setActivo(on, textoInactivo) {
      btn.disabled = !on; el.classList.toggle('inactivo', !on);
      if (!on) { txt.textContent = textoInactivo || placeholder; txt.classList.add('dd-vacio'); cerrar(); }
    },
    cerrar,
  };
}

function abrirVentanaSubturnado() {
  document.getElementById('vsub')?.remove();
  if (!document.getElementById('vsub-css')) {
    const st = document.createElement('style');
    st.id = 'vsub-css';
    st.textContent = `
      .vsub-fondo { position:fixed; inset:0; background:rgba(32,16,23,.45); backdrop-filter:blur(2px); display:flex; align-items:center; justify-content:center; z-index:9999; padding:16px; animation:vsub-in .18s ease-out; }
      @keyframes vsub-in { from { opacity:0 } to { opacity:1 } }
      .vsub-caja { background:#fff; border:1px solid var(--borde,#E4D6C8); border-top:4px solid var(--guinda,#5F2132); border-radius:16px; width:100%; max-width:400px; padding:22px 22px 18px; box-shadow:0 22px 60px rgba(61,20,32,.32); font-family:'Montserrat',sans-serif; }
      .vsub-caja h3 { margin:0 0 4px; font-size:16px; letter-spacing:.01em; color:var(--guinda,#5F2132); }
      .vsub-caja p { margin:0 0 6px; font-size:12px; line-height:1.45; color:var(--txt2,#6B5563); }
      .vsub-caja .vsub-lbl { display:block; font-size:10.5px; font-weight:700; letter-spacing:.07em; text-transform:uppercase; color:var(--dorado-oscuro,#7C5D31); margin:14px 0 6px; }
      .dd { position:relative; }
      .dd-btn { width:100%; display:flex; align-items:center; justify-content:space-between; gap:10px; text-align:left; border:1px solid #d8ccd0; border-radius:12px; padding:10px 14px; background:#fff; font:600 13px 'Montserrat',sans-serif; color:var(--txt,#201017); cursor:pointer; transition:border-color .15s, box-shadow .15s, background .15s; }
      .dd-btn:hover:not(:disabled) { border-color:var(--dorado,#A9824C); background:var(--fondo-par,#FFFDF9); }
      .dd-btn:focus-visible, .dd.abierto .dd-btn { outline:none; border-color:var(--guinda,#6B0F2B); box-shadow:0 0 0 3px rgba(107,15,43,.10); }
      .dd-btn svg { flex:none; color:var(--dorado-oscuro,#7C5D31); transition:transform .18s; }
      .dd.abierto .dd-btn svg { transform:rotate(180deg); }
      .dd-vacio { color:#9b8b92; font-weight:500; }
      .dd.inactivo .dd-btn { background:#f7f3f1; cursor:default; }
      .dd-lista { position:absolute; left:0; right:0; top:calc(100% + 6px); z-index:10; margin:0; padding:6px; list-style:none; max-height:220px; overflow-y:auto; background:#fff; border:1px solid var(--borde,#E4D6C8); border-radius:12px; box-shadow:0 14px 34px rgba(61,20,32,.20); animation:dd-in .14s ease-out; }
      @keyframes dd-in { from { opacity:0; transform:translateY(-4px) } to { opacity:1; transform:none } }
      .dd-lista li { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:9px 11px; border-radius:8px; font-size:13px; font-weight:500; color:var(--txt,#201017); cursor:pointer; }
      .dd-lista li em { font-style:normal; font-size:11px; font-weight:700; color:#8A5F1E; background:var(--dorado-claro,#F6EEDD); border-radius:999px; padding:2px 8px; }
      .dd-lista li.dd-foco { background:var(--guinda-claro,#f9f0f3); }
      .dd-lista li[aria-selected="true"] { color:#fff; background:var(--guinda,#5F2132); font-weight:700; }
      .dd-lista li[aria-selected="true"] em { background:rgba(255,255,255,.18); color:#fff; }
      .dd-lista::-webkit-scrollbar { width:8px; } .dd-lista::-webkit-scrollbar-thumb { background:#dccfd3; border-radius:8px; }
      .vsub-acc { display:flex; gap:8px; justify-content:flex-end; margin-top:20px; }
      .vsub-acc button { border-radius:999px; padding:9px 20px; font:700 12px 'Montserrat',sans-serif; cursor:pointer; border:1px solid #d8ccd0; background:#fff; color:#444; transition:background .15s; }
      .vsub-acc button:hover:not(:disabled) { background:var(--guinda-claro,#f9f0f3); }
      .vsub-acc .vsub-ver { background:var(--guinda,#5F2132); border-color:var(--guinda,#5F2132); color:#fff; }
      .vsub-acc .vsub-ver:hover:not(:disabled) { background:var(--guinda-oscuro,#3D1420); }
      .vsub-acc .vsub-ver:disabled { opacity:.45; cursor:default; }
      .filtro-persona-pill { display:inline-flex; align-items:center; gap:6px; background:var(--dorado-claro,#F6EEDD); color:#8A5F1E; border:1px solid #E3C98A; border-radius:999px; padding:6px 8px 6px 12px; font:700 12px 'Montserrat',sans-serif; }
      .filtro-persona-pill button { border:0; background:transparent; color:inherit; cursor:pointer; font-size:14px; line-height:1; padding:0 4px; }
      @media (prefers-reduced-motion: reduce) { .vsub-fondo, .dd-lista { animation:none } .dd-btn svg { transition:none } }`;
    document.head.appendChild(st);
  }
  const fondo = document.createElement('div');
  fondo.id = 'vsub';
  fondo.className = 'vsub-fondo';
  fondo.innerHTML = `
    <div class="vsub-caja" role="dialog" aria-modal="true" aria-labelledby="vsub-t">
      <h3 id="vsub-t">Sub-turnado</h3>
      <p>Elige un área y después una persona para ver lo que tiene sub-turnado.</p>
      <label class="vsub-lbl" for="vsub-area">Selecciona área</label>
      <div id="vsub-slot-area"></div>
      <label class="vsub-lbl" for="vsub-persona">Persona</label>
      <div id="vsub-slot-persona"></div>
      <div class="vsub-acc">
        <button type="button" class="vsub-cerrar">Cerrar</button>
        <button type="button" class="vsub-ver" disabled>Ver</button>
      </div>
    </div>`;
  document.body.appendChild(fondo);
  const ver = fondo.querySelector('.vsub-ver');
  const esc = e => { if (e.key === 'Escape') cerrar(); };
  const cerrar = () => { fondo.remove(); document.removeEventListener('keydown', esc); };
  document.addEventListener('keydown', esc);
  fondo.addEventListener('click', e => { if (e.target === fondo) cerrar(); });
  fondo.querySelector('.vsub-cerrar').onclick = cerrar;

  const ddPersona = crearDesplegable({ id: 'vsub-persona', placeholder: 'Primero elige un área' });
  const ddArea = crearDesplegable({
    id: 'vsub-area', placeholder: '— Selecciona área —',
    onChange: async (area) => {
      ver.disabled = !area;
      ddPersona.setActivo(false, 'Cargando…');
      try {
        const res = await apiFetch(`${API}/oficios/subturnados/personas?area=${encodeURIComponent(area)}`);
        if (!res.ok) throw new Error();
        const { personas } = await res.json();
        const total = personas.reduce((n, p) => n + p.subturnados, 0);
        ddPersona.setOpciones([
          { valor: '', texto: 'Todas las personas', nombre: '', detalle: total },
          ...personas.map(p => ({ valor: p.id, nombre: p.nombre, texto: p.nombre + (area === 'todas' ? ' · ' + p.area : ''), detalle: p.subturnados })),
        ], '');
        ddPersona.setActivo(true);
      } catch {
        ddPersona.setActivo(false, 'No se pudo cargar');
      }
    },
  });
  ddArea.setOpciones([
    { valor: 'todas', texto: 'Todas las áreas' },
    ...AREAS_TURNADO.map(a => ({ valor: a, texto: a })),
  ], '');
  ddPersona.setOpciones([], ''); ddPersona.setActivo(false, 'Primero elige un área');
  fondo.querySelector('#vsub-slot-area').appendChild(ddArea.el);
  fondo.querySelector('#vsub-slot-persona').appendChild(ddPersona.el);

  ver.onclick = () => {
    filtroArea = ddArea.valor || 'todas';
    filtroPersona = ddPersona.valor ? Number(ddPersona.valor) : null;
    filtroPersonaNombre = filtroPersona ? ddPersona.etiqueta : '';
    const sel = document.getElementById('filtro-area');
    if (sel) sel.value = filtroArea;
    pintarFiltroPersona();
    cerrar();
    cargarOficios('sub_turnado');
  };
  fondo.querySelector('#vsub-area').focus();
}

/* Etiqueta «Persona ✕» junto al filtro de área */
function pintarFiltroPersona() {
  document.getElementById('filtro-persona-pill')?.remove();
  if (!filtroPersona || filtroActual !== 'sub_turnado') return;
  const sel = document.getElementById('filtro-area');
  if (!sel) return;
  const pill = document.createElement('span');
  pill.id = 'filtro-persona-pill';
  pill.className = 'filtro-persona-pill';
  pill.innerHTML = `<i class="ti ti-user"></i> ${filtroPersonaNombre} <button type="button" title="Quitar persona" aria-label="Quitar persona">×</button>`;
  pill.querySelector('button').onclick = () => { filtroPersona = null; filtroPersonaNombre = ''; pintarFiltroPersona(); cargarOficios('sub_turnado'); };
  sel.after(pill);
}

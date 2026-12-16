/* ═══════════════════════════════════════════════════
   SBIS — Backend API REST
   Node.js + Express + NeonDB (PostgreSQL)
   ═══════════════════════════════════════════════════ */

import express           from 'express';
import cors              from 'cors';
import helmet            from 'helmet';
import rateLimit         from 'express-rate-limit';
import multer             from 'multer';
import path              from 'path';
import fsCaido           from 'fs';
import { fileURLToPath } from 'url';
import { neon }          from '@neondatabase/serverless';
import dotenv            from 'dotenv';
import bcrypt             from 'bcryptjs';
import jwt                from 'jsonwebtoken';
import { randomUUID, randomBytes } from 'crypto';
import { registrarAsistencia } from './asistencia.js';
import { registrarAgenda } from './agenda.js';
import { registrarAgendaPersonal } from './agenda-personal.js';

dotenv.config();

/* Usuarios bloqueados con la pantalla "Sistema caído" (temporal). 80 = Sara. */
const USUARIOS_CAIDOS = [];

/* Normaliza APPS_SCRIPT_URL: algunos paneles (p. ej. Render) dejan pegar
   el valor con el nombre de la variable delante ("APPS_SCRIPT_URL = https://…")
   o con un salto de línea / espacios al final, lo que hacía reventar a
   `new URL()` dentro de fetch (ERR_INVALID_URL). Se deja solo la URL. */
if (process.env.APPS_SCRIPT_URL) {
  const m = process.env.APPS_SCRIPT_URL.match(/https?:\/\/\S+/);
  process.env.APPS_SCRIPT_URL = m ? m[0].replace(/['"]+$/, '').trim() : '';
}
/* Mismo saneo para el Apps Script dedicado a generar el PDF de la Nota
   al apartar una Sala (proyecto separado de APPS_SCRIPT_URL). */
if (process.env.APPS_SCRIPT_NOTA_URL) {
  const m = process.env.APPS_SCRIPT_NOTA_URL.match(/https?:\/\/\S+/);
  process.env.APPS_SCRIPT_NOTA_URL = m ? m[0].replace(/['"]+$/, '').trim() : '';
}

if (!process.env.DATABASE_URL) { console.error('❌  Falta DATABASE_URL'); process.exit(1); }
if (!process.env.JWT_SECRET)   { console.error('❌  Falta JWT_SECRET');   process.exit(1); }

const PROD = process.env.NODE_ENV === 'production';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const sql = neon(process.env.DATABASE_URL);
/* Las fotos pendientes (Registro Automático) pesan mucho más que el resto de
   los datos. Si existe DATABASE_URL_FOTOS, esa tabla (oficios_pendientes_ia)
   vive en OTRA base de Neon, para repartir la transferencia de datos y no
   gastar la cuota de la base principal. Sin la variable, todo sigue en la
   misma base como antes. */
const sqlFotos = process.env.DATABASE_URL_FOTOS ? neon(process.env.DATABASE_URL_FOTOS) : sql;

/* Las fotos pendientes sirven para dos pantallas: Registro Automático de
   oficios ('oficio') y Apartado de Salas ('sala'). Cada foto lleva su tipo
   para que cada pantalla vea solo las suyas y la IA lea lo que corresponde.
   Migración mínima e idempotente: las filas existentes quedan como 'oficio'. */
const ESQUEMA_FOTOS_LISTO = sqlFotos`
  ALTER TABLE oficios_pendientes_ia ADD COLUMN IF NOT EXISTS tipo VARCHAR(20) NOT NULL DEFAULT 'oficio'`
  /* Un registro puede llevar una SEGUNDA foto (2ª hoja del mismo oficio). Columnas opcionales:
     las filas existentes quedan con una sola hoja. */
  .then(() => sqlFotos`
    ALTER TABLE oficios_pendientes_ia
      ADD COLUMN IF NOT EXISTS imagen2 BYTEA,
      ADD COLUMN IF NOT EXISTS imagen2_mime VARCHAR(60)`)
  .catch(err => console.error('⚠️  No se pudo asegurar las columnas tipo/imagen2 de oficios_pendientes_ia:', err.message));

/* Folio completo tal como va impreso en el documento (p. ej. «SEBISO/CA/DRF/167/2026»).
   El consecutivo solo guarda el número; el folio sirve para ligar listas externas
   (como «oficios para firma.xlsx») y para buscarlo pegándolo tal cual. */
sql`ALTER TABLE oficios ADD COLUMN IF NOT EXISTS area_sugerida VARCHAR(120), ADD COLUMN IF NOT EXISTS instruccion_sugerida VARCHAR(200)`
  .catch(e => console.warn('⚠️  Columnas de sugerencia de turno:', e.message));
const ESQUEMA_FOLIO_LISTO = sql`ALTER TABLE no_oficio ADD COLUMN IF NOT EXISTS folio VARCHAR(400)`
  .then(() => sql`ALTER TABLE circular ADD COLUMN IF NOT EXISTS folio VARCHAR(400)`)
  .then(() => sql`ALTER TABLE tarjeta_informativa ADD COLUMN IF NOT EXISTS folio VARCHAR(400)`)
  .catch(err => console.error('⚠️  No se pudo asegurar la columna folio:', err.message));

/* La app corre detrás del proxy de Render (u otro similar): sin esto,
   express-rate-limit y cualquier lógica basada en IP ven siempre la IP
   interna del proxy, no la del cliente real. */
app.set('trust proxy', 1);

/* ── Cabeceras de seguridad ──
   CSP se deja desactivado porque el frontend actual usa atributos
   onclick="" inline en el HTML generado (no scripts inline sueltos),
   y una CSP estricta rompería esos manejadores sin una migración a
   addEventListener. El resto de cabeceras de helmet (X-Content-Type-
   Options, X-Frame-Options/frame-ancestors, Referrer-Policy, HSTS,
   etc.) se mantienen activas. */
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));

/* ── Servicio cerrado ──
   El mismo repo corre en dos servicios de Render. Solo uno debe estar en
   uso: en el host cerrado se bloquea la API (las sesiones dejan de valer) y
   toda página muestra el aviso que manda al portal. El resto de hosts no se
   afecta. /api/ping se deja abierto para los health checks.
   2026-10-29: se regresa al servicio original porque el "-054n" agotó su
   transferencia gratis del mes en Render. */
const HOSTS_CERRADOS = ['sebiso-correspondencia-c-a-054n.onrender.com'];
app.use((req, res, next) => {
  if (!HOSTS_CERRADOS.includes(req.hostname)) return next();
  if (req.path === '/api/ping') return next();
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  if (req.path.startsWith('/api/')) {
    return res.status(410).json({ mensaje: 'Correspondencia ahora se abre desde el portal: https://sebiso-coordinacion-administrativa.netlify.app/' });
  }
  return res.status(410).sendFile(path.join(__dirname, 'public', 'migrado.html'));
});

/* ── Cachés en memoria para reducir la transferencia de datos de Neon ──
   Neon cobra por los datos que SALEN de la base hacia el servidor. Lo que
   más pesaba eran lecturas repetidas de lo mismo:
   · GET /api/oficios bajaba TODA la lista (~1,200 filas) en cada carga y
     tras cada acción de cada persona.
   · Las fotos pendientes se leían completas (~700 KB) de la base solo para
     mostrar la miniatura o la vista previa.
   La lista de oficios se guarda por rol/área/usuario/filtro hasta que
   alguien escribe algo (cualquier POST/PUT/PATCH/DELETE la invalida) o
   pasan 2 minutos. Hay una sola instancia del servidor, así que la caché
   no puede quedar desincronizada entre instancias. */
const CACHE_OFICIOS = new Map();          // clave -> { rows, exp }
const CACHE_OFICIOS_TTL = 2 * 60 * 1000;
const CACHE_OFICIOS_MAX = 40;
let GENERACION_OFICIOS = 0;               // sube con cada escritura: una lectura que empezó antes no puede guardar datos viejos
function guardarCacheOficios(clave, rows) {
  if (CACHE_OFICIOS.size >= CACHE_OFICIOS_MAX) CACHE_OFICIOS.delete(CACHE_OFICIOS.keys().next().value);
  CACHE_OFICIOS.set(clave, { rows, exp: Date.now() + CACHE_OFICIOS_TTL });
}
app.use('/api', (req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) res.on('close', () => { GENERACION_OFICIOS++; CACHE_OFICIOS.clear(); });
  next();
});

const CACHE_MINIATURAS = new Map();       // id de foto pendiente -> Buffer (~16 KB c/u)
const CACHE_FOTOS = new Map();            // id -> { imagen, imagen_mime } (LRU corto: pesan ~700 KB)
const CACHE_FOTOS_MAX = 6;
function guardarEnCacheLimitada(mapa, max, clave, valor) {
  mapa.delete(clave);
  if (mapa.size >= max) mapa.delete(mapa.keys().next().value);
  mapa.set(clave, valor);
}

/* ── CORS restringido ──
   Antes: origin: '*' permitía que cualquier sitio hiciera peticiones
   autenticadas contra la API si robaba un token. Ahora solo se acepta
   el/los orígenes indicados en ALLOWED_ORIGINS (coma-separado). Si no
   se configura, se asume que el frontend se sirve desde el mismo
   origen que la API (caso típico de este despliegue) y se rechaza
   cualquier origen cross-site. */
const ORIGENES_PERMITIDOS = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(o => o.trim()).filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    // Sin header Origin (llamadas same-origin, curl, health checks) → permitir.
    if (!origin) return callback(null, true);
    if (ORIGENES_PERMITIDOS.length === 0 || ORIGENES_PERMITIDOS.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Origen no permitido por CORS.'));
  },
}));

app.use(express.json({ limit: '2mb' }));
// NOTA: los archivos subidos por usuarios ya NO se guardan en disco local
// (Render borra el disco en cada reinicio/redeploy). Ahora se suben a
// Google Drive vía Apps Script — ver subirArchivoADrive() más abajo.

/* ── Límite de intentos de login (fuerza bruta) ──
   10 intentos cada 15 minutos por IP. Las respuestas de login ya son
   genéricas ("Usuario o contraseña incorrectos"), esto añade una
   segunda capa contra ataques automatizados de adivinanza. */
const limitadorLogin = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { mensaje: 'Demasiados intentos. Intenta de nuevo en unos minutos.' },
});

/* Límite general, más holgado, para el resto de la API. */
const limitadorApi = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { mensaje: 'Demasiadas solicitudes. Intenta de nuevo en unos minutos.' },
});
app.use('/api', limitadorApi);

/* ══ URLs LIMPIAS (sin .html) ══
   El frontend son páginas estáticas servidas por el propio Express.
   Antes se accedía como /historial.html, /area.html, etc. — ahora cada
   una también responde en su ruta "limpia" (/historial, /area...), y
   la versión .html redirige de forma permanente (301) a esa ruta, para
   no romper enlaces o marcadores ya guardados.

   Estas rutas se registran ANTES de express.static para que intercepten
   la petición: si static fuera primero, serviría el archivo .html
   directo y el redirect nunca se ejecutaría.

   También se envían cabeceras que impiden que el navegador guarde
   estas páginas en caché — ni en el caché HTTP normal ni en el
   "back/forward cache" (bfcache) que algunos navegadores usan para el
   botón Atrás/Adelante. Esto se combina con la revalidación de sesión
   en el evento "pageshow" de cada página (ver historial.js, area.js,
   usuario.js, captura.js, no-oficio.js, minutario.js): así, después de
   Cerrar Sesión, la tecla Atrás no puede dejar visible una versión
   cacheada de una pantalla que ya no debería ser accesible. */
const PAGINAS = ['login', 'historial', 'area', 'captura', 'captura-auto', 'captura-movil', 'usuario', 'no-oficio', 'circular', 'tarjeta-informativa', 'minutario', 'salas', 'turnos', 'rubrica', 'asistencia', 'agenda'];

function sinCache(res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
}

/* ══ SISTEMA CAÍDO (temporal) ══
   Usuarios que solo ven la pantalla "Sistema caído" y no pueden hacer
   nada (toda la API les responde 503). Para quitarlo: vaciar la lista. */
const SCRIPT_CAIDO = `<script>window.SBIS_CAIDOS=${JSON.stringify(USUARIOS_CAIDOS)};</script><script src="/js/sistema-caido.js"></script>`;

app.get('/sistema-caido', (req, res) => {
  if (!USUARIOS_CAIDOS.length) return res.redirect('/login');
  sinCache(res);
  res.sendFile(path.join(__dirname, 'public', 'sistema-caido.html'));
});

PAGINAS.forEach(pagina => {
  app.get(`/${pagina}`, (req, res) => {
    sinCache(res);
    const archivo = path.join(__dirname, 'public', `${pagina}.html`);
    if (!USUARIOS_CAIDOS.length) return res.sendFile(archivo);
    const html = fsCaido.readFileSync(archivo, 'utf8').replace('<head>', '<head>' + SCRIPT_CAIDO);
    res.type('html').send(html);
  });
  // Compatibilidad con enlaces/marcadores antiguos que usaban .html
  app.get(`/${pagina}.html`, (req, res) => res.redirect(301, `/${pagina}`));
});

app.get('/', (req, res) => res.redirect('/login'));

app.use(express.static(path.join(__dirname, 'public')));

/* ── Tipos de documento permitidos ──
   Antes solo se aceptaban PDF y Word (.pdf, .doc, .docx). Ahora también
   se aceptan imágenes de cualquier tipo común (fotos de oficios tomadas
   con celular, capturas de pantalla, escaneos exportados como imagen,
   etc.), validando tanto la extensión del archivo como su MIME type
   real reportado por el navegador, para mayor robustez. */
const EXTENSIONES_PERMITIDAS = [
  '.pdf', '.doc', '.docx',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp',
  '.tif', '.tiff', '.heic', '.heif', '.svg',
];

const TAMANO_MAXIMO_MB = 50;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: TAMANO_MAXIMO_MB * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const esImagen = file.mimetype?.startsWith('image/');
    if (esImagen || EXTENSIONES_PERMITIDAS.includes(ext)) return cb(null, true);
    // Antes: cb(null, false) descartaba el archivo en silencio y la
    // petición seguía como si no se hubiera adjuntado nada, dejando al
    // usuario sin ninguna explicación de por qué "no se subió" su
    // archivo. Ahora se rechaza con un error explícito, capturado por
    // el manejador de errores de multer definido más abajo.
    cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname));
  }
});

/* Sube un archivo (buffer en memoria) a la carpeta de Drive dedicada
   a documentos, a través del mismo Apps Script que ya usamos para los
   PDFs de Sheets. Devuelve la URL pública del archivo, o null si no
   había archivo que subir. */
/* Llama al Apps Script principal (APPS_SCRIPT_URL) con reintentos.
   Google a veces responde una página HTML de error en vez del JSON del
   script (fallo pasajero de su infraestructura, no del código). Antes eso
   reventaba con "SyntaxError: Unexpected token '<'" en cuanto pasaba una
   sola vez y el registro completo se perdía. Ahora: 3 intentos con espera
   creciente, tiempo límite por intento y un error CLARO (esDrive) si al
   final no se logra. Un reintento tras una respuesta perdida podría dejar
   un archivo repetido en Drive; es preferible a perder el registro. */
async function llamarAppsScript(payload, { intentos = 3, timeoutMs = 60000 } = {}) {
  const url = process.env.APPS_SCRIPT_URL;
  const falla = (mensaje) => { const e = new Error(mensaje); e.esDrive = true; return e; };
  if (!url) throw falla('El servidor no tiene configurada la conexión con Drive (APPS_SCRIPT_URL).');

  const cuerpo = JSON.stringify(payload);
  let motivo = 'Drive no respondió.';
  for (let intento = 1; intento <= intentos; intento++) {
    if (intento > 1) await new Promise(r => setTimeout(r, 1500 * (intento - 1)));
    const controller = new AbortController();
    const limite = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: cuerpo, redirect: 'follow', signal: controller.signal,
      });
      if (!(resp.headers.get('content-type') || '').includes('json')) {
        const texto = await resp.text();
        motivo = `Drive respondió una página de error (HTTP ${resp.status}).`;
        console.error(`⚠️  Apps Script ${intento}/${intentos}: respuesta que no es JSON (HTTP ${resp.status}):`, texto.slice(0, 200).replace(/\s+/g, ' '));
        continue;
      }
      const data = await resp.json();
      if (!data.ok) {
        motivo = String(data.error || 'Drive devolvió un error.').slice(0, 200);
        console.error(`⚠️  Apps Script ${intento}/${intentos}: ${motivo}`);
        continue;
      }
      return data;
    } catch (err) {
      motivo = err.name === 'AbortError' ? 'Drive tardó demasiado en responder.' : `No se pudo conectar con Drive (${err.message}).`;
      console.error(`⚠️  Apps Script ${intento}/${intentos}: ${motivo}`);
    } finally {
      clearTimeout(limite);
    }
  }
  throw falla(motivo);
}

/* `carpeta` = área dueña del documento: el Apps Script lo guarda en
   📁 CORRESPONDENCIA · Archivos por Área / 📁 <área> (la crea si no existe).
   Sin área, va a la carpeta GENERAL de siempre. */
async function subirArchivoADrive(file, carpeta = null) {
  if (!file) return null;
  const data = await llamarAppsScript({
    action:          'subirDocumento',
    nombre:          file.originalname,
    mimeType:        file.mimetype,
    contenidoBase64: file.buffer.toString('base64'),
    carpeta:         carpeta ? String(carpeta).trim() : undefined,
  });
  return data.url;
}

/* Área a la que pertenecen los documentos de un oficio: la que lo atiende
   (turnado_a) o, si aún no se turna, la que lo registró. */
const areaDeOficio = (o, respaldo = null) => o?.turnado_a || o?.area_origen || respaldo || null;

/* ══ DOCUMENTOS EN SEGUNDO PLANO ══
   Subir un archivo a Drive (Apps Script) tarda varios segundos, y antes el
   registro NO se guardaba hasta que terminaban todas las subidas: por eso
   "Guardar" se sentía lento. Ahora el registro se inserta al instante con un
   marcador en la columna del documento (ruta_docN = 'pendiente:<ms>'), se
   responde con el N. de control y la subida sigue en segundo plano. Al
   terminar, el marcador se reemplaza por el enlace real (o por 'error:<ms>'
   si Drive falló incluso tras reintentar). Un marcador 'pendiente' que lleva
   más de PENDIENTE_VIGENCIA_MS se muestra como error (p. ej. si el servidor
   se reinició a media subida y la tarea se perdió). */
const RE_PENDIENTE = /^pendiente:(\d+)$/;
const RE_ERROR = /^error:\d+$/;
const PENDIENTE_VIGENCIA_MS = 15 * 60 * 1000;
const marcaPendiente = () => `pendiente:${Date.now()}`;
// ¿La columna tiene (o está por tener) un documento? 'error' cuenta como sin documento.
const tieneDoc = (ruta) => !!ruta && !RE_ERROR.test(ruta);

const COLA_SUBIDAS_DOCS = [];
let subiendoDocs = false;

function encolarSubidaDoc(tarea) {
  COLA_SUBIDAS_DOCS.push(tarea);
  if (!subiendoDocs) procesarColaSubidas();
}

async function procesarColaSubidas() {
  subiendoDocs = true;
  let tarea;
  while ((tarea = COLA_SUBIDAS_DOCS.shift())) {
    try { await procesarSubidaDoc(tarea); }
    catch (err) { console.error('⚠️  Subida en segundo plano falló de forma inesperada:', err); }
  }
  subiendoDocs = false;
}

async function procesarSubidaDoc({ id, slot, file, marca, carpeta = null, ronda = 1 }) {
  let url = null;
  // Hasta 3 rondas (cada una ya reintenta 3 veces dentro de llamarAppsScript).
  try { url = await subirArchivoADrive(file, carpeta); }
  catch (err) { console.error(`⚠️  Subida de ${slot} (registro ${id}), ronda ${ronda}/3: ${err.message}`); }
  if (!url && ronda < 3) {
    // Se reprograma SIN ocupar la cola: los demás documentos siguen saliendo mientras tanto.
    setTimeout(() => encolarSubidaDoc({ id, slot, file, marca, carpeta, ronda: ronda + 1 }), ronda * 20000);
    return;
  }
  const valor = url || `error:${Date.now()}`;
  // Documento de Rúbrica: vive en su propia tabla, no en oficios.
  if (slot === 'rubrica') {
    const filasR = await sql`UPDATE rubricas SET ruta_doc = ${valor} WHERE id = ${id} AND ruta_doc = ${marca} RETURNING id`;
    if (filasR.length && url) console.log(`📎  Documento de la rúbrica ${id} listo en Drive.`);
    else if (filasR.length) console.error(`❌  Documento de la rúbrica ${id} no se pudo subir a Drive (marcado como error).`);
    return;
  }
  // PDF de Mi App en espera de «Integrado»: se guarda en el historial, no en el Minutario.
  if (slot === 'historial') {
    const filasH = await sql`UPDATE mi_app_historial SET ruta_doc = ${valor} WHERE id = ${id} AND ruta_doc = ${marca} RETURNING id`;
    if (filasH.length && url) console.log(`📎  PDF del historial de Mi App ${id} listo en Drive.`);
    else if (filasH.length) console.error(`❌  PDF del historial de Mi App ${id} no se pudo subir a Drive.`);
    return;
  }
  // PDF firmado (Mi App → Firma): vive en no_oficio.ruta_firma y se ve desde el Minutario.
  if (slot === 'firma') {
    const filasF = await sql`UPDATE no_oficio SET ruta_firma = ${valor} WHERE id = ${id} AND ruta_firma = ${marca} RETURNING id`;
    if (filasF.length && url) console.log(`📎  PDF firmado del No. de Oficio ${id} listo en Drive.`);
    else if (filasF.length) console.error(`❌  PDF firmado del No. de Oficio ${id} no se pudo subir a Drive (marcado como error).`);
    return;
  }
  // Solo si la columna sigue con NUESTRO marcador: si mientras tanto alguien subió otro
  // documento a mano (p. ej. el área), ese es el que manda y esta subida se descarta.
  let filas;
  if (slot === 'doc1')      filas = await sql`UPDATE oficios SET ruta_doc1 = ${valor} WHERE id = ${id} AND ruta_doc1 = ${marca} RETURNING id`;
  else if (slot === 'doc2') filas = await sql`UPDATE oficios SET ruta_doc2 = ${valor} WHERE id = ${id} AND ruta_doc2 = ${marca} RETURNING id`;
  else                      filas = await sql`UPDATE oficios SET ruta_doc3 = ${valor} WHERE id = ${id} AND ruta_doc3 = ${marca} RETURNING id`;
  // El cambio ocurrió fuera de una petición: se invalida la caché de la lista de oficios.
  GENERACION_OFICIOS++;
  CACHE_OFICIOS.clear();
  if (!filas.length) console.log(`ℹ️  ${slot} del oficio ${id} fue reemplazado mientras se subía; se descarta esta subida.`);
  else if (url) console.log(`📎  ${slot} del oficio ${id} listo en Drive.`);
  else console.error(`❌  ${slot} del oficio ${id} no se pudo subir a Drive (marcado como error).`);
}

/* ══ NOTA DE APARTADO DE SALA ══
   Al apartar una sala se genera un PDF (plantilla de Google Docs llenada
   vía Apps Script, ver APPS_SCRIPT_NOTA_URL) con folio <<NOTJ>> propio,
   consecutivo y automático — nota_seq nunca retrocede, igual que
   no_oficio_seq/circular_seq. La última Nota en papel (fuera del
   sistema) fue la 0076, por eso la secuencia arranca en 77. */
const MESES_ES = ['enero','febrero','marzo','abril','mayo','junio','julio',
  'agosto','septiembre','octubre','noviembre','diciembre'];

/* Igual mecánica que no_oficio/circular: antes de gastar un folio nuevo
   de nota_seq, revisa si hay alguno liberado (nota_liberados — se llena
   al eliminar PERMANENTEMENTE un registro del historial que traía Nota,
   ver DELETE /api/salas/historial/:id) y reutiliza el más chico. Así
   "0077" liberado se vuelve a asignar en la siguiente sala apartada, en
   vez de dejarlo perdido para siempre. */
async function siguienteNotaAutomatica() {
  const [liberado] = await sql`
    DELETE FROM nota_liberados
    WHERE folio_nota = (SELECT folio_nota FROM nota_liberados ORDER BY folio_nota ASC LIMIT 1)
    RETURNING folio_nota`;
  if (liberado) return liberado.folio_nota;

  const [{ siguiente }] = await sql`SELECT nextval('nota_seq') AS siguiente`;
  return String(siguiente).padStart(4, '0');
}

/* Normaliza el número de tarjeta que la persona escribió a mano en el
   formulario: si es puramente numérico se rellena a 4 dígitos (igual
   formato que el automático, "76" -> "0076"); si trae letras u otro
   formato se deja tal cual. Vacío/undefined -> null (cae al automático
   en el caller). */
function normalizarFolioNota(valor) {
  const t = valor == null ? '' : String(valor).trim();
  if (!t) return null;
  return /^\d+$/.test(t) ? t.padStart(4, '0') : t;
}

/* "15:00" -> "en un horario de 15:00 a 17:00 horas" */
function formatearHoraNota(horaInicio, horaFin) {
  const corta = (h) => String(h).slice(0, 5); // "15:00:00" -> "15:00"
  return `en un horario de ${corta(horaInicio)} a ${corta(horaFin)} horas`;
}

/* Date/"YYYY-MM-DD" -> "el próximo 18 de septiembre de 2026" */
function formatearFechaNota(fechaISO) {
  const fecha = typeof fechaISO === 'string' ? fechaISO.slice(0, 10) : fechaISO.toISOString().slice(0, 10);
  const [anio, mes, dia] = fecha.split('-').map(Number);
  return `el próximo ${dia} de ${MESES_ES[mes - 1]} de ${anio}`;
}

/* Igual que formatearFechaNota pero acepta una lista de fechas (apartado
   de varios días a la misma hora): ["2026-09-29","2026-09-30","2026-10-01"]
   -> "los próximos días 29 y 30 de septiembre y 1 de octubre de 2026".
   Con una sola fecha (o un string suelto) da exactamente el texto de siempre. */
function formatearFechasNota(fechaOLista) {
  if (!Array.isArray(fechaOLista)) return formatearFechaNota(fechaOLista);
  const lista = [...new Set(fechaOLista.map(f => (typeof f === 'string' ? f : f.toISOString()).slice(0, 10)))].sort();
  if (lista.length === 1) return formatearFechaNota(lista[0]);

  const grupos = []; // días consecutivos del mismo mes/año van juntos
  for (const f of lista) {
    const [a, m, d] = f.split('-').map(Number);
    const g = grupos[grupos.length - 1];
    if (g && g.a === a && g.m === m) g.dias.push(d); else grupos.push({ a, m, dias: [d] });
  }
  const mismoAnio = grupos.every(g => g.a === grupos[0].a);
  const unir = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} y ${xs[xs.length - 1]}` : String(xs[0]));
  const tramos = grupos.map(g => `${unir(g.dias)} de ${MESES_ES[g.m - 1]}${mismoAnio ? '' : ' de ' + g.a}`);
  return `los próximos días ${unir(tramos)}${mismoAnio ? ' de ' + grupos[0].a : ''}`;
}

/* Fecha en que se CREA el registro, para <<FECHAREG>> de la Nota:
   "a 23 de octubre del 2026". Siempre en hora de México — el servidor de
   Render corre en UTC y de noche caería en el día siguiente. */
function formatearFechaRegistroNota(fecha = new Date()) {
  const partes = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', day: 'numeric', month: 'numeric', year: 'numeric' })
      .formatToParts(new Date(fecha)).map(p => [p.type, p.value])
  );
  return `a ${Number(partes.day)} de ${MESES_ES[Number(partes.month) - 1]} del ${partes.year}`;
}

const MAX_DIAS_APARTADO = 31;

/* Body del apartado -> lista ordenada y sin repetidos de "YYYY-MM-DD".
   Acepta `fechas` (varios días) o `fecha` (uno, como siempre). null = alguna inválida. */
function normalizarFechasApartado(fechas, fechaUnica) {
  const crudas = Array.isArray(fechas) && fechas.length ? fechas : (fechaUnica ? [fechaUnica] : []);
  const lista = [...new Set(crudas.map(f => String(f).slice(0, 10)))].sort();
  if (lista.some(f => !/^\d{4}-\d{2}-\d{2}$/.test(f) || Number.isNaN(Date.parse(f)))) return null;
  return lista;
}

/* La "Descripción del evento" la escribe cualquier persona, en cualquier
   forma: desde una frase corta ("Reunión de área") hasta un oficio
   completo ya redactado a mano, con SU PROPIA fecha/hora/número de
   personas — que puede no coincidir con lo que esa misma persona
   capturó en los campos estructurados de arriba (fecha, hora, personas).
   Antes de pegarla tal cual después de "Lo anterior, con la finalidad
   de...", se manda a limpiar con Gemini: que la reduzca a una sola frase
   coherente, sin repetir ni contradecir los datos estructurados (esos
   datos, no lo que diga el texto libre, son la fuente de verdad). Si no
   hay GEMINI_API_KEY, o la IA falla o tarda más de 12s, se usa la
   descripción tal cual (mismo comportamiento que antes) — nunca bloquea
   el apartado de la sala. */
async function limpiarDescripcionConIA(descripcionCruda, { fecha, horaInicio, horaFin, personas }) {
  if (!process.env.GEMINI_API_KEY) return descripcionCruda;

  const prompt = `Eres un asistente que ayuda a redactar oficios de gobierno en México.

Se va a generar un oficio con dos párrafos. El PRIMER párrafo (ya redactado, no lo tocas) dice algo como:
"...con capacidad para ${personas} personas, en un horario de ${formatearHoraNota(horaInicio, horaFin)}, ${formatearFechasNota(fecha)}."

El SEGUNDO párrafo empieza con "Lo anterior, con la finalidad de " y tú debes completarlo. Te doy la descripción del evento tal como la escribió la persona que apartó la sala (puede venir corta y limpia, o puede venir como un oficio completo ya redactado, con su propia fecha/hora/número de personas que puede NO coincidir con los datos de arriba):

"""${descripcionCruda.trim()}"""

Tu tarea: escribe UNA SOLA frase corta en español formal que complete naturalmente "Lo anterior, con la finalidad de ___." Reglas estrictas:
- Los datos verdaderos son los del primer párrafo (fecha ${formatearFechasNota(fecha)}, horario ${formatearHoraNota(horaInicio, horaFin)}, ${personas} personas). Si el texto de la persona menciona otra fecha, hora o número de personas, IGNÓRALOS — no los repitas ni los seas fiel a ellos.
- No inventes datos (nombres, cargos, motivos) que no estén en el texto.
- No repitas la fecha, la hora ni el número de personas — ya están en el primer párrafo.
- Devuelve SOLO la frase (sin comillas, sin "Lo anterior...", sin punto final si ya no hace falta, sin explicaciones ni notas).`;

  /* gemini-3.1-flash-lite: se probaron primero gemini-3.6-flash (modelo
     "razonador" — gastaba cientos de tokens "pensando" antes de escribir
     la respuesta, con latencias de 4 a 30+ segundos y errores 503 de
     "alta demanda" por ser un modelo preview) y gemini-2.5-flash/-lite
     (ya no disponibles para cuentas nuevas). flash-lite no "piensa", responde
     consistente en ~1s y con buena calidad para una frase corta como
     esta — se queda con timeout generoso (15s) solo como red de
     seguridad, no porque se espere tardar tanto. */
  async function intentar() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent?key=${process.env.GEMINI_API_KEY}`,
        {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: 1024 },
          }),
          signal: controller.signal,
        }
      );
      const data = await resp.json();
      const texto = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('')?.trim();
      if (!texto) {
        console.warn('⚠️  Gemini no devolvió texto útil (finishReason=' + data?.candidates?.[0]?.finishReason + '):', JSON.stringify(data).slice(0, 300));
        return null;
      }
      return texto.replace(/^["']|["']$/g, ''); // por si la envuelve en comillas
    } finally {
      clearTimeout(timeout);
    }
  }

  // Un reintento antes de rendirse: la variabilidad del modelo hace que un
  // segundo intento tenga buenas probabilidades de salir rápido y limpio
  // aunque el primero se haya ido a MAX_TOKENS o al timeout.
  for (let intento = 1; intento <= 2; intento++) {
    try {
      const texto = await intentar();
      if (texto) return texto;
    } catch (err) {
      console.error(`⚠️  Intento ${intento}/2 al limpiar la descripción con Gemini falló:`, err.message);
    }
  }
  console.warn('⚠️  No se pudo limpiar la descripción con Gemini tras 2 intentos, se usa tal cual.');
  return descripcionCruda;
}

/* Descripción del evento (ya limpia, ver limpiarDescripcionConIA) ->
   "Lo anterior, con la finalidad de <descripción>" */
function construirAsuntoNota(descripcion) {
  return `Lo anterior, con la finalidad de ${descripcion.trim()}`;
}

/* Préstamo (opcional) -> "Asimismo, solicitamos el préstamo de <préstamo>." */
function construirSolicitudNota(prestamo) {
  const texto = prestamo?.trim();
  if (!texto) return '';
  return `Asimismo, solicitamos el préstamo de ${texto}.`;
}

/* Llama al Apps Script dedicado (Tarjeta_sala) para llenar la plantilla y
   generar el PDF. Si APPS_SCRIPT_NOTA_URL no está configurada, o Drive
   falla, no se revienta el apartado completo: se registra el aviso y el
   apartado queda sin nota_pdf_url (se puede reintentar más adelante). */
async function generarNotaSalaPDF({ notj, sala, np, horaInicio, horaFin, fecha, descripcion, prestamo, fechaRegistro }) {
  // Devuelve { url, motivo }: url si se generó; si no, motivo dice POR QUÉ
  // (el frontend lo muestra y queda en los logs), en vez de un "no se pudo" mudo.
  if (!process.env.APPS_SCRIPT_NOTA_URL) {
    console.warn('⚠️  APPS_SCRIPT_NOTA_URL no configurada: no se genera el PDF de la Nota.');
    return { url: null, motivo: 'El servidor no tiene configurada la conexión con Drive (APPS_SCRIPT_NOTA_URL).' };
  }

  const descripcionLimpia = await limpiarDescripcionConIA(descripcion, { fecha, horaInicio, horaFin, personas: np });
  const payload = {
    action:    'generarNota',
    notj,
    sala,
    np:        String(np),
    hora:      formatearHoraNota(horaInicio, horaFin),
    fecha:     formatearFechasNota(fecha),
    // <<FECHAREG>>: cuándo se creó el registro (al regenerar, la del apartado original)
    fechareg:  formatearFechaRegistroNota(fechaRegistro ?? new Date()),
    asunto:    construirAsuntoNota(descripcionLimpia),
    solicitud: construirSolicitudNota(prestamo),
  };

  // Igual que con Gemini: Apps Script a veces responde con una página de
  // error HTML de Google en vez de mi JSON (visto en producción — fallo
  // de infraestructura pasajero, no del código). Un segundo intento casi
  // siempre lo resuelve.
  // 3 intentos con espera creciente y tiempo límite por intento (antes eran
  // 2 seguidos y sin límite: una respuesta colgada bloqueaba el apartado).
  const INTENTOS = 3;
  let motivo = 'Drive no respondió.';
  for (let intento = 1; intento <= INTENTOS; intento++) {
    if (intento > 1) await new Promise(r => setTimeout(r, 1500 * (intento - 1)));
    const controller = new AbortController();
    const limite = setTimeout(() => controller.abort(), 40000);
    try {
      const resp = await fetch(process.env.APPS_SCRIPT_NOTA_URL, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify(payload),
        redirect: 'follow',
        signal:  controller.signal,
      });
      const contentType = resp.headers.get('content-type') || '';
      if (!contentType.includes('json')) {
        const texto = await resp.text();
        motivo = `Drive respondió una página de error (HTTP ${resp.status}), no la Nota.`;
        console.error(`⚠️  Intento ${intento}/${INTENTOS}: Apps Script respondió algo que no es JSON (status ${resp.status}):`, texto.slice(0, 300));
        continue;
      }
      const data = await resp.json();
      if (!data.ok) {
        motivo = `Drive no pudo generar la Nota: ${String(data.error || 'error desconocido').slice(0, 200)}`;
        console.error(`⚠️  Intento ${intento}/${INTENTOS}: Apps Script no pudo generar la Nota:`, data.error);
        continue;
      }
      return { url: data.url, motivo: null };
    } catch (err) {
      motivo = err.name === 'AbortError' ? 'Drive tardó demasiado en responder.' : `No se pudo conectar con Drive (${err.message}).`;
      console.error(`⚠️  Intento ${intento}/${INTENTOS} al llamar a APPS_SCRIPT_NOTA_URL falló:`, err.message);
    } finally {
      clearTimeout(limite);
    }
  }
  console.error(`⚠️  No se pudo generar el PDF de la Nota tras ${INTENTOS} intentos. Motivo: ${motivo}`);
  return { url: null, motivo };
}


/* ══ REGISTRO AUTOMÁTICO — extracción de datos de oficio desde foto ══
   Recibe la imagen de un oficio (tomada con el celular) y le pide a
   Gemini que lea el documento y devuelva los mismos campos que el
   formulario de "Nuevo Registro" — para que la persona solo tenga que
   revisar/completar en vez de transcribir todo a mano. Usa
   responseMimeType 'application/json' (en vez de pedir JSON en texto
   libre) para no depender de que el modelo respete el formato por su
   cuenta. Mismo modelo y patrón de reintento que limpiarDescripcionConIA. */
// "instruccion" y "n_referencia" se quitaron a propósito: Instrucción
// es un campo que llena la persona a mano (nunca la IA), y N.
// Referencia siempre debe quedar igual a Número de Oficio -- eso ya
// no lo decide la IA, se copia directo en el frontend (ver
// seleccionarPendiente en captura-auto.js).
const CAMPOS_EXTRAIBLES = [
  'f_oficio', 'f_sello', 'numero',
  'remitente', 'dependencia', 'descripcion',
];

/* ── Solicitudes de SALA (Apartado de Salas → fotos pendientes tipo 'sala') ──
   La persona fotografía el oficio/tarjeta donde piden una sala y la IA
   propone lo que va en el formulario de "Apartar Sala". Igual que en
   Registro Automático: solo propone, la persona revisa antes de apartar. */
function construirPromptSala() {
  const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return `Eres un asistente que ayuda a una oficina de gobierno en México a apartar salas de juntas.

Te voy a dar la foto de un oficio o tarjeta informativa en el que alguien SOLICITA el uso de una sala. Léelo con cuidado (puede estar inclinado, con sombras o con sellos y notas a mano encima) y extrae SOLO estos datos, en este formato JSON exacto:

{
  "fechas": ["YYYY-MM-DD", "..."],
  "hora_inicio": "HH:MM en 24 horas, o cadena vacía",
  "hora_fin": "HH:MM en 24 horas, o cadena vacía",
  "personas": número entero de personas que ocuparán la sala, o null,
  "descripcion": "frase corta para completar 'Lo anterior, con la finalidad de ___', o cadena vacía",
  "sala": "la sala que piden, tal como aparece (ej. 'sala de juntas (A o B)'), o cadena vacía",
  "no_oficio": "número/folio del documento SOLO si el propio documento trae uno visible (ej. 'SEBISO/SSID/953/2026'), o cadena vacía",
  "prestamo": "equipo o material que piden prestado (ej. '1 micrófono y un proyector'), o cadena vacía"
}

Contexto: hoy es ${hoy} (formato YYYY-MM-DD).

Reglas estrictas:
- "fechas" lleva CADA día en que se usará la sala, uno por elemento. Si piden "los días 29 y 30 de septiembre y 1 de octubre" son tres fechas. Si dice "del presente año" o "del año en curso", usa el año de hoy. Si solo viene el día y el mes, usa el año de hoy, o el siguiente si esa fecha ya pasó hace mucho. Si NO se pide ningún día concreto, deja la lista vacía []. NO uses la fecha del oficio ni la de un sello de recibido como día de uso.
- Las horas SIEMPRE en 24 horas y formato HH:MM ("9:00 a 13:00 horas" → "09:00" y "13:00"; "de 11 a 2 de la tarde" → "11:00" y "14:00"). Si no hay horario, cadenas vacías.
- "descripcion": redáctala para que continúe la frase 'Lo anterior, con la finalidad de ' y EMPIEZA CON UN VERBO EN INFINITIVO escrito con minúscula inicial (pero CONSERVA las mayúsculas de nombres propios, programas, dependencias y siglas: "Xantolo 2025", "Secretaría de Contraloría"), sin punto final (ej. "llevar a cabo la capacitación dirigida a los Servidores del Pueblo de nuevo ingreso"). Resume el motivo/evento; NO repitas fechas, horas ni el número de personas.
- "personas": solo si el documento dice cuántas; si no, null. Nunca lo inventes.
- Ignora anotaciones a mano y sellos; no las uses como datos.
- Si un dato no aparece o no se alcanza a leer, déjalo vacío ("" o [] o null). NUNCA inventes ni adivines.
- Devuelve ÚNICAMENTE el objeto JSON, sin explicaciones ni texto adicional.`;
}

/* Deja solo los campos de sala, con el tipo correcto y valores válidos. */
function normalizarExtraccionSala(p) {
  const texto = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const hora = (v) => (typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim()) ? v.trim() : '');
  const fechas = [...new Set((Array.isArray(p.fechas) ? p.fechas : [])
    .map(f => String(f).trim().slice(0, 10))
    .filter(f => /^\d{4}-\d{2}-\d{2}$/.test(f) && !Number.isNaN(Date.parse(f))))].sort().slice(0, MAX_DIAS_APARTADO);
  const n = Number.parseInt(p.personas, 10);
  return {
    fechas,
    hora_inicio: hora(p.hora_inicio),
    hora_fin: hora(p.hora_fin),
    personas: Number.isInteger(n) && n > 0 && n < 1000 ? n : null,
    descripcion: texto(p.descripcion, 2000),
    sala: texto(p.sala, 150),
    no_oficio: texto(p.no_oficio, 60),
    prestamo: texto(p.prestamo, 500),
  };
}

/* "extras": hojas adicionales del MISMO documento ([{ base64, mimeType }]); viajan en la misma
   petición para que la IA lea el oficio completo (p. ej. la firma suele quedar en la 2ª hoja). */
/* Todas las cuentas de Gemini configuradas en Render: GEMINI_API_KEY y
   cualquier GEMINI_API_KEY_N (_2, _3, _4, _5…). Se usan todas en rotación,
   la principal primero; así una clave nueva en Render se aprovecha sola. */
function clavesGemini() {
  const nombres = Object.keys(process.env).filter(k => /^GEMINI_API_KEY(_\d+)?$/.test(k))
    .sort((a, b) => (Number(a.split('_')[3]) || 0) - (Number(b.split('_')[3]) || 0));
  return [...new Set(nombres.map(k => String(process.env[k] || '').trim()).filter(Boolean))];
}
async function extraerDatosOficioDeImagen(base64, mimeType, tipo = 'oficio', extras = []) {
  const promptOficio = `Eres un asistente que ayuda a digitalizar correspondencia oficial de gobierno en México.

Te voy a dar la foto de un oficio (documento físico, puede estar inclinado, con sombras, escrito a mano o a máquina). Léelo con cuidado y extrae SOLO estos datos, en este formato JSON exacto:

{
  "f_oficio": "fecha del oficio en formato YYYY-MM-DD, o cadena vacía si no aparece",
  "f_sello": "fecha del sello de recibido, si hay uno visible, en formato YYYY-MM-DD, o cadena vacía",
  "numero": "el número/folio del oficio (normalmente aparece justo DEBAJO de la fecha, ej. 'DGA/112/2026'). Si el documento no trae ningún número/folio visible, escribe exactamente 'SN' (sin número) — nunca lo dejes en blanco ni inventes uno",
  "remitente": "nombre completo y cargo de quien firma el oficio, tal como aparece en la firma (ej. 'Lic. Marlen Elva Arista Amador, Directora de Gestión Institucional'), o cadena vacía",
  "dependencia": "la institución/secretaría de la que proviene, seguida del área o dirección específica de quien firma, separadas por coma. El área sale del cargo del firmante convertido a nombre de área (ej. si firma 'Directora de Gestión Institucional' el área es 'Dirección de Gestión Institucional'). Ejemplo completo: 'SEBISO, Dirección de Gestión Institucional'. Si no hay cargo/área identificable, deja solo la institución. IMPORTANTE: máximo 110 caracteres en total — usa siglas o el nombre corto de la institución (ej. 'SEBISO' en vez de 'Secretaría de Bienestar e Inclusión Social') si con el nombre completo no cabe junto con el área",
  "descripcion": "un resumen breve (2-3 líneas) del asunto/contenido del oficio, en tus propias palabras, o cadena vacía si no se alcanza a leer nada"
}

Reglas estrictas:
- Si un dato no aparece o no se alcanza a leer, deja el campo como cadena vacía "" (excepto "numero", que en ese caso lleva "SN") — NUNCA inventes ni adivines.
- Las fechas SIEMPRE en formato YYYY-MM-DD. Si el año no es visible pero el resto sí, no adivines el año.
- NUNCA extraigas ni inventes un campo de "instrucción" o nota manuscrita añadida al margen — eso no se pide aquí y no debe aparecer en ningún campo.
- Devuelve ÚNICAMENTE el objeto JSON, sin explicaciones ni texto adicional.`;
  const promptTurno = promptOficio.replace(
    '  "descripcion":',
    '  "responde_a": "si el oficio contesta, atiende o hace referencia a una circular u oficio anterior (ej. «en atención a la circular SEBISO/CA/DRM/121/2026», «en respuesta a su oficio…»), escribe el tipo y el número tal cual vienen (ej. Circular SEBISO/CA/DRM/121/2026) y, si lo dice, quién lo emitió (ej. Dirección de Recursos Materiales); cadena vacía si no hace referencia a ninguno",\n  "turno": "junto al sello de recibido (o muy cerca) viene escrito, normalmente a mano, un número de Turno con formato T- seguido de dígitos (ej. T-6026). Escribe SOLO los dígitos (ej. 6026), o cadena vacía si no se alcanza a leer. No inventes dígitos",\n  "descripcion":');
  const promptBase = tipo === 'sala' ? construirPromptSala() : tipo === 'turno' ? promptTurno : promptOficio;
  const prompt = extras.length
    ? `${promptBase}\n\nIMPORTANTE: te doy ${extras.length + 1} fotos, en orden. Son las hojas de UN MISMO documento (hoja 1, hoja 2…). Léelas juntas y devuelve UN solo JSON con los datos del documento completo (la firma y el cargo suelen venir en la última hoja).`
    : promptBase;

  // Varios modelos en rotación, no solo dos: cada uno tiene su propia
  // cuota/disponibilidad en Google, así que cuando uno está caído (503
  // "alta demanda") o agotó su cuota (429) casi siempre otro sí
  // responde. Verificado en vivo el 2026-09-23: -flash-lite y
  // -flash-preview cayeron a la vez (503 y 429 respectivamente) pero
  // flash-lite-latest y 3.6-flash sí contestaron. Orden: los rápidos
  // primero, los "razonadores" (más lentos, ~10s) al final como último
  // recurso.
  const MODELOS_VISION = [
    'gemini-3.1-flash-lite',
    'gemini-flash-lite-latest',
    'gemini-3.6-flash',
    'gemini-3-flash-preview',
  ];

  // Además de rotar modelo, rotamos CUENTA: cada API key tiene su propia
  // cuota diaria en Google, así que si la cuenta principal se queda sin
  // cuota, se sigue intentando con la(s) cuenta(s) extra antes de darse
  // por vencido. GEMINI_API_KEY_3 (y cualquier GEMINI_API_KEY_N futura)
  // son opcionales -- si no están configuradas simplemente no se usan.
  const CUENTAS = clavesGemini()
    .filter(Boolean);

  // Combinación completa modelo x cuenta: primero se agota cada modelo
  // en la cuenta principal, y si con ninguno de los 4 hubo suerte recién
  // ahí se pasa a repetir la ronda con la siguiente cuenta.
  const COMBOS = [];
  for (const key of CUENTAS) {
    for (const modelo of MODELOS_VISION) COMBOS.push({ modelo, key });
  }

  // El Turno se lee con el usuario esperando en vivo (a diferencia del
  // Registro Automático, que es en segundo plano) — se acorta el tiempo
  // máximo por intento y cuántos combos se recorren, para no dejarlo
  // esperando varios minutos si los primeros modelos fallan o están lentos.
  const esEnVivo = tipo === 'turno';

  async function intentar(modelo, apiKey) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), esEnVivo ? 12000 : 30000); // imagen (y el modelo de respaldo) tardan mas que texto
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent?key=${apiKey}`,
        {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({
            contents: [{
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType, data: base64 } },
                ...extras.map(h => ({ inline_data: { mime_type: h.mimeType, data: h.base64 } })),
              ],
            }],
            generationConfig: {
              maxOutputTokens: 2048,
              responseMimeType: 'application/json',
            },
          }),
          signal: controller.signal,
        }
      );
      const data = await resp.json();
      const texto = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('')?.trim();
      if (!texto) {
        console.warn(`⚠️  Gemini Vision (${modelo}) no devolvió texto útil (finishReason=` + data?.candidates?.[0]?.finishReason + '):', JSON.stringify(data).slice(0, 300));
        return null;
      }
      const parseado = JSON.parse(texto);
      if (tipo === 'sala') return normalizarExtraccionSala(parseado);
      if (tipo === 'turno') {
        const limpioT = {};
        for (const campo of CAMPOS_EXTRAIBLES) limpioT[campo] = typeof parseado[campo] === 'string' ? parseado[campo] : '';
        limpioT.turno = (typeof parseado.turno === 'string' ? parseado.turno : String(parseado.turno ?? '')).replace(/\D/g, '');
        return limpioT;
      }
      // Solo nos quedamos con los campos que conocemos, y como string.
      const limpio = {};
      for (const campo of CAMPOS_EXTRAIBLES) {
        limpio[campo] = typeof parseado[campo] === 'string' ? parseado[campo] : '';
      }
      return limpio;
    } finally {
      clearTimeout(timeout);
    }
  }

  // La extracción de imagen (a diferencia de limpiarDescripcionConIA) se
  // deja con más intentos y una pequeña espera entre cada uno: es un
  // flujo en segundo plano (no hay usuario esperando en vivo), así que
  // vale la pena recorrer TODAS las combinaciones de modelo x cuenta
  // antes de rendirse (una vuelta extra por si el primer combo vuelve a
  // estar disponible).
  // En vivo se recorren TODOS los combos (para no perder cobertura cuando
  // el primer modelo falla), solo sin la vuelta extra de respaldo.
  // En vivo (Turno / Identificar área): de dos en dos A LA VEZ y gana el
  // primero que conteste bien, sin pausas entre rondas. Antes se esperaba
  // a cada modelo uno por uno (hasta 12 s cada uno + 1 s de pausa), y un
  // solo modelo lento o saturado dejaba a la persona esperando.
  if (esEnVivo) {
    // Una lectura vacía (sin remitente, dependencia ni asunto) no gana la carrera
    const util = async (c) => {
      const d = await intentar(c.modelo, c.key);
      if (!d || ![d.remitente, d.dependencia, d.descripcion].some(v => String(v || '').trim())) throw new Error('lectura vacía');
      return d;
    };
    // Pareja = dos modelos distintos y, si hay, dos cuentas distintas
    const orden = [];
    for (let i = 0; i < MODELOS_VISION.length; i++) for (let k = 0; k < CUENTAS.length; k++)
      orden.push({ modelo: MODELOS_VISION[i], key: CUENTAS[(k + i) % CUENTAS.length] });
    for (let i = 0; i < orden.length; i += 2) {
      const ronda = orden.slice(i, i + 2);
      try { return await Promise.any(ronda.map(util)); }
      catch (e) { console.error(`⚠️  Ronda en vivo (${ronda.map(c => c.modelo).join(' + ')}) falló:`, (e.errors || [e]).map(x => x.name === 'AbortError' ? 'tardó demasiado' : x.message).join(' | ')); }
    }
    throw new Error(`No se pudo leer la imagen con IA tras probar los ${orden.length} combos de modelo/cuenta disponibles.`);
  }

  const INTENTOS = COMBOS.length + 1;
  for (let intento = 1; intento <= INTENTOS; intento++) {
    const { modelo, key } = COMBOS[(intento - 1) % COMBOS.length];
    try {
      const datos = await intentar(modelo, key);
      if (datos) return datos;
    } catch (err) {
      console.error(`⚠️  Intento ${intento}/${INTENTOS} (${modelo}) de extraer datos con Gemini Vision falló:`, err.message);
    }
    if (intento < INTENTOS) await new Promise(r => setTimeout(r, esEnVivo ? 1000 : 3000));
  }
  throw new Error(`No se pudo leer la imagen con IA tras probar los ${COMBOS.length} combos de modelo/cuenta disponibles.`);
}

/* Procesa un registro pendiente: llama a Gemini Vision y actualiza su
   estado. */
async function procesarRegistroPendienteIA(id, base64, mimeType, tipo = 'oficio', extras = []) {
  try {
    const datos = await extraerDatosOficioDeImagen(base64, mimeType, tipo, extras);
    await sqlFotos`
      UPDATE oficios_pendientes_ia
      SET estado = 'listo', datos_json = ${JSON.stringify(datos)}::jsonb
      WHERE id = ${id}`;
    console.log(`✅  Registro pendiente IA #${id} listo.`);
  } catch (err) {
    await sqlFotos`
      UPDATE oficios_pendientes_ia
      SET estado = 'error', error_mensaje = ${err.message}
      WHERE id = ${id}`;
    console.error(`⚠️  Registro pendiente IA #${id} falló:`, err.message);
  }
}

/* Cola en memoria para procesar los registros pendientes de UNO EN UNO.
   Antes cada foto disparaba su propia llamada a Gemini sin esperar a
   las demás, así que si llegaban varias fotos casi juntas se mandaban
   peticiones en paralelo y eso saturaba la API (más 429/503 de los
   normales). Encolar no la hace más lenta en el caso normal (una foto
   a la vez de todos modos), y evita ese pico cuando llegan varias
   juntas. */
const COLA_PENDIENTES_IA = [];
let procesandoColaIA = false;

function encolarRegistroPendienteIA(id, base64, mimeType, tipo = 'oficio', extras = []) {
  COLA_PENDIENTES_IA.push({ id, base64, mimeType, tipo, extras });
  if (!procesandoColaIA) procesarColaIA();
}

async function procesarColaIA() {
  procesandoColaIA = true;
  let item;
  while ((item = COLA_PENDIENTES_IA.shift())) {
    await procesarRegistroPendienteIA(item.id, item.base64, item.mimeType, item.tipo, item.extras);
  }
  procesandoColaIA = false;
}

/* ── JWT ── */
function verifyToken(req, res, next) {
  const token = req.headers['authorization']?.startsWith('Bearer ')
    ? req.headers['authorization'].slice(7) : null;
  if (!token) return res.status(401).json({ mensaje: 'Token requerido.' });
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    if (USUARIOS_CAIDOS.includes(req.user.id))
      return res.status(503).json({ mensaje: 'Sistema caído.', sistemaCaido: true });
    registrarActividad(req.user);
    next();
  }
  catch { return res.status(401).json({ mensaje: 'Token inválido o expirado.' }); }
}

/* ══ USUARIOS ACTIVOS (en memoria) ══
   "Activo" = tuvo alguna petición autenticada (o un heartbeat, ver
   /api/heartbeat) en los últimos VENTANA_ACTIVO_MS. No se necesita
   tabla en la base de datos: como registrarActividad() se llama en
   CADA petición que pasa por verifyToken, cualquier uso normal del
   sistema ya alimenta el contador; el heartbeat solo cubre el caso de
   alguien con la pestaña abierta pero sin interactuar.
   Vive en memoria del proceso: si el servidor se reinicia el registro
   se vacía (no importa, solo interesa la actividad reciente) y, si
   algún día se despliegan varias instancias a la vez, cada una vería
   solo a sus propios usuarios — para el tamaño actual de este sistema
   (una sola instancia en Render) es la solución correcta y más simple.

   El mapa se indexa por "sid" (identificador de SESIÓN, uno por cada
   login — ver /api/login) y no por username, para poder distinguir dos
   sesiones simultáneas de la MISMA cuenta (p. ej. la misma cuenta
   abierta en dos dispositivos a la vez): cada sesión queda su propia
   entrada, y obtenerUsuariosActivos() las agrupa por username al
   final para reportar cuántas sesiones tiene abiertas cada cuenta. Un
   token emitido antes de este cambio no trae "sid": se le asigna uno
   basado en su username como resguardo, para no romper sesiones ya
   abiertas (esas cuentas viejas simplemente cuentan como una sola
   sesión hasta que vuelvan a iniciar sesión). */
const VENTANA_ACTIVO_MS = 3 * 60 * 1000; // 3 min sin actividad → ya no cuenta como activo
const usuariosActivos = new Map(); // sid -> { username, area, rol, sid, ultimaVez }

function registrarActividad(user) {
  if (!user?.username) return;
  const sid = user.sid || `legacy-${user.username}`;
  usuariosActivos.set(sid, {
    username:  user.username,
    area:      user.area || null,
    rol:       user.rol,
    sid,
    ultimaVez: Date.now(),
  });
}

function obtenerUsuariosActivos() {
  const ahora = Date.now();
  const sesiones = [];
  for (const [sid, datos] of usuariosActivos) {
    if (ahora - datos.ultimaVez <= VENTANA_ACTIVO_MS) sesiones.push(datos);
    else usuariosActivos.delete(sid); // limpieza perezosa de sesiones ya inactivas
  }

  // Agrupar por username: la misma cuenta activa en varios dispositivos
  // aparece como UNA sola fila con "sesiones" > 1, en vez de duplicarse
  // en la lista — así el frontend puede marcarla con un "×2", "×3", etc.
  const porUsuario = new Map(); // username -> { username, area, rol, sesiones }
  for (const s of sesiones) {
    const existente = porUsuario.get(s.username);
    if (existente) {
      existente.sesiones += 1;
      // Se conserva el área/rol más reciente entre sus sesiones.
      if (s.ultimaVez >= existente._ultimaVez) {
        existente.area = s.area;
        existente.rol  = s.rol;
        existente._ultimaVez = s.ultimaVez;
      }
    } else {
      porUsuario.set(s.username, {
        username: s.username,
        area:     s.area,
        rol:      s.rol,
        sesiones: 1,
        _ultimaVez: s.ultimaVez,
      });
    }
  }

  return [...porUsuario.values()]
    .map(({ _ultimaVez, ...resto }) => resto)
    .sort((a, b) => a.username.localeCompare(b.username));
}

function onlyAdmin(req, res, next) {
  if (req.user?.rol !== 'admin')
    return res.status(403).json({ mensaje: 'Solo administradores.' });
  next();
}

/* Área que concentra la administración de correspondencia. Solo esta
   área (y el admin legado) puede crear Nuevos Registros y consultar
   el Historial; el resto de las áreas trabaja exclusivamente desde su
   Bandeja de Oficios. */
const AREA_CON_GESTION_COMPLETA = 'Coordinación Administrativa';
function tieneGestionCompleta(user) {
  return user?.rol === 'admin' ||
    (user?.rol === 'area' && user?.area === AREA_CON_GESTION_COMPLETA);
}

/* ── Roles que pueden RECIBIR un oficio dentro de un área ──
   Son 'usuario_area' (usuarios operativos) y 'area' (encargados de
   turnar): así un encargado puede sub-turnarle a OTRO encargado de su
   MISMA área, no solo a los usuarios operativos. Se escribe literal en
   cada consulta (rol IN ('area','usuario_area')) para que Postgres no
   tenga que inferir el tipo de un parámetro de arreglo.
   El turnado hacia OTRA área sigue siendo exclusivo de Coordinación
   Administrativa (ver onlyCoordOrAdmin y la rama "origen" del PUT). */

/* Solo Coordinación Administrativa (o el admin legado) puede crear
   registros nuevos. Las demás áreas ya no tienen esta capacidad: solo
   gestionan lo que se les turna, desde su Bandeja de Oficios. */
function onlyCoordOrAdmin(req, res, next) {
  if (!tieneGestionCompleta(req.user))
    return res.status(403).json({ mensaje: 'Solo Coordinación Administrativa puede crear Nuevos Registros.' });
  next();
}

/* Mismo criterio que onlyCoordOrAdmin, con mensaje genérico: protege
   TODAS las rutas de No. de Oficio / Minutario (ver más abajo), que
   son exclusivas de Coordinación Administrativa (o el admin legado),
   igual que Nuevo Registro e Historial. */
/* Minutario por área: el «Área solicitante» es texto libre («Humanos», «Recursos
   Humanos», «humanos», «Informatica», «Seguimiento a Auditorias»…), así que cada
   área se reconoce por palabras clave, sin acentos ni mayúsculas. */
const PATRON_AREA_MINUTARIO = {
  'R. Humanos':                '(humanos|^rh$)',
  'R. Financieros':            '(financier|^rf$)',
  'R. Materiales':             '(materiales|recursos m\\.?$|^rm$)',
  'Seguimiento de Auditorías': '(auditor|audiria)',
  'Informática':               'informatica',
  'Transparencia':             'transparencia',
  'Archivo':                   '(archivo|^sici$)',
};
const normalizarArea = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
function coincideAreaMinutario(areaSolicitante, patron) {
  return new RegExp(patron).test(normalizarArea(areaSolicitante));
}
function gestionOMinutarioArea(req, res, next) {
  if (tieneGestionCompleta(req.user)) { req.areaPatron = null; return next(); }
  // Jefes de área (rol «area») y sus usuarios (rol «usuario_area») ven el Minutario de su área
  const patron = ['area', 'usuario_area'].includes(req.user?.rol) ? PATRON_AREA_MINUTARIO[req.user.area] : null;
  if (!patron) return res.status(403).json({ mensaje: 'Sin acceso al Minutario.' });
  req.areaPatron = patron;
  next();
}
/* Un área solo puede capturar la Fecha de Sello de SUS registros */
function validarSelloDeArea(req, res, existente) {
  if (!req.areaPatron) return true;
  if (!coincideAreaMinutario(existente.area_solicitante, req.areaPatron)) {
    res.status(403).json({ mensaje: 'Ese registro no pertenece a tu área.' });
    return false;
  }
  const otros = Object.keys(req.body || {}).filter(k => k !== 'fecha_sello');
  if (otros.length) {
    res.status(403).json({ mensaje: 'Desde tu área solo se captura la Fecha de Sello.' });
    return false;
  }
  return true;
}

function onlyGestionCompleta(req, res, next) {
  if (!tieneGestionCompleta(req.user))
    return res.status(403).json({ mensaje: 'Sin acceso a No. de Oficio / Minutario.' });
  next();
}

/* Calcula el siguiente N. Control PROPIO de un área: un número
   secuencial simple (0001, 0002...), independiente por cada área
   (dos áreas distintas pueden tener ambas un "0001" sin problema —
   lo único que debe ser único es la combinación área + número). */
async function siguienteNControl(area) {
  const [{ max }] = await sql`
    SELECT COALESCE(MAX(
      CAST(NULLIF(regexp_replace(n_control, '[^0-9]', '', 'g'), '') AS INTEGER)
    ), 0) AS max
    FROM oficios
    WHERE area_origen = ${area}`;

  return String(max + 1).padStart(4, '0');
}

/* ══ SEGURIDAD DE DOCUMENTOS ══
   Las columnas ruta_doc1..4 pueden contener enlaces directos de
   Google Drive (o, en registros heredados, un nombre de archivo local).
   Antes esos enlaces viajaban tal cual en cualquier respuesta de
   /api/oficios, quedando visibles en el DevTools de cualquiera con
   sesión y reenviables sin control alguno. Ahora:
     1) Nunca se exponen las rutas crudas en las respuestas de la API;
        se sustituyen por un objeto { tipo, nombre } sin URL.
     2) Para abrir un documento, el frontend primero pide un token de
        un solo uso y corta duración (ver /doc-token/:slot), y luego
        navega a /api/docs/:token, que valida el token y recién ahí
        redirige al documento real.

   Adicionalmente, ruta_doc3 (Turno) y ruta_doc4 (Seguimiento) tienen
   cada uno una columna hermana *_subido_por con el username de quien
   adjuntó ese archivo (quien lo sub-turnó, o quien lo atendió), para
   que en la tarjeta quede claro quién subió cada documento. */
function sanitizarDoc(ruta, subidoPor) {
  if (!ruta) return null;
  let base;
  const pend = RE_PENDIENTE.exec(ruta);
  if (pend) {
    // Subiéndose a Drive en segundo plano (o, si lleva demasiado, la tarea se perdió)
    base = (Date.now() - Number(pend[1]) > PENDIENTE_VIGENCIA_MS)
      ? { tipo: 'error', nombre: 'No se pudo generar el PDF' }
      : { tipo: 'pendiente', nombre: 'Generando PDF…' };
  } else if (RE_ERROR.test(ruta)) {
    base = { tipo: 'error', nombre: 'No se pudo generar el PDF' };
  } else {
    base = /^https?:\/\//i.test(ruta)
      ? { tipo: 'externo', nombre: 'Ver documento' }
      : { tipo: 'local', nombre: String(ruta).replace(/^\d+_/, '') };
  }
  return subidoPor ? { ...base, subido_por: subidoPor } : base;
}

function sanitizarOficio(o) {
  if (!o) return o;
  const { ruta_doc1, ruta_doc2, ruta_doc3, ruta_doc4, doc3_subido_por, doc4_subido_por, ruta_cd, cd_subido_por, docs_extra, ...resto } = o;
  return {
    ...resto,
    doc1: sanitizarDoc(ruta_doc1),
    doc2: sanitizarDoc(ruta_doc2),
    doc3: sanitizarDoc(ruta_doc3, doc3_subido_por),
    doc4: sanitizarDoc(ruta_doc4, doc4_subido_por),
    cd: sanitizarDoc(ruta_cd, cd_subido_por),
    // Contestaciones adicionales: mismas reglas (sin URL), con su nombre de archivo real
    docs_extra: (Array.isArray(docs_extra) ? docs_extra : []).map(d => {
      const base = sanitizarDoc(d.ruta, d.subido_por);
      return base && { ...base, id: d.id, nombre: base.tipo === 'externo' ? (d.nombre || base.nombre) : base.nombre };
    }).filter(Boolean),
  };
}

/* ══ DOCUMENTOS EXTRA DE CONTESTACIÓN ══
   Además del Turno (doc3) y el Seguimiento (doc4), quien atiende puede
   subir los documentos de contestación que necesite. Se guardan en
   oficios.docs_extra (JSONB): [{ id, ruta, nombre, subido_por, fecha }].
   Para abrirlos se usa el mismo doc-token, con slot "extra-<id>". */
const RE_SLOT_EXTRA = /^extra-([0-9a-f]{8})$/;
const slotValido = (slot) => ['doc1', 'doc2', 'doc3', 'doc4', 'cd'].includes(slot) || RE_SLOT_EXTRA.test(slot);
function rutaDeSlot(oficio, slot) {
  const m = RE_SLOT_EXTRA.exec(slot);
  if (!m) return oficio[`ruta_${slot}`];
  const d = (Array.isArray(oficio.docs_extra) ? oficio.docs_extra : []).find(x => x.id === m[1]);
  return d?.ruta || null;
}

/* Lista final de docs extra: quita los que el usuario eliminó
   (docs_extra_quitar = JSON con ids) y agrega los archivos nuevos
   (campo multipart "docs_extra", varios). Devuelve null si no cambió. */
async function calcularDocsExtra(oficio, files, body, username, carpeta = null) {
  let quitar = [];
  try { quitar = JSON.parse(body.docs_extra_quitar || '[]'); } catch { quitar = []; }
  const nuevos = files.docs_extra || [];
  if (!nuevos.length && !quitar.length) return null;
  const actuales = (Array.isArray(oficio.docs_extra) ? oficio.docs_extra : []).filter(d => !quitar.includes(d.id));
  for (const f of nuevos) {
    actuales.push({
      id: randomBytes(4).toString('hex'),
      ruta: await subirArchivoADrive(f, carpeta || areaDeOficio(oficio)),
      nombre: String(f.originalname || 'documento').slice(0, 200),
      subido_por: username,
      fecha: new Date().toISOString(),
    });
  }
  return JSON.stringify(actuales);
}

/* Misma regla de acceso que ya usa GET /api/oficios/:id, extraída
   para reutilizarla también al emitir un doc-token. */
function puedeVerOficio(user, oficio) {
  const { rol, area, id } = user;
  if (rol === 'admin') return true;
  if (rol === 'area')  return oficio.turnado_a === area || oficio.area_origen === area;
  if (rol === 'usuario_area') return oficio.usuario_asignado_id === id;
  return false;
}

/* ══ POST /api/oficios/:id/doc-token/:slot ══
   Requiere el mismo Bearer token de sesión que el resto de la API.
   Si el usuario tiene acceso al oficio y el documento existe, emite
   un JWT de un solo propósito (oficio + slot), válido 3 minutos, para
   canjear en /api/docs/:token. Así la URL real de Drive nunca se
   envía en las respuestas normales de la API. ══ */
app.get('/api/oficios/:id/doc-token/:slot', verifyToken, async (req, res) => {
  try {
    const { id, slot } = req.params;
    if (!slotValido(slot))
      return res.status(400).json({ mensaje: 'Documento no válido.' });

    const [oficio] = await sql`SELECT * FROM oficios WHERE id = ${id}`;
    if (!oficio) return res.status(404).json({ mensaje: 'No encontrado.' });
    if (!puedeVerOficio(req.user, oficio))
      return res.status(403).json({ mensaje: 'Sin acceso.' });

    const ruta = rutaDeSlot(oficio, slot);
    if (!ruta) return res.status(404).json({ mensaje: 'Este oficio no tiene ese documento.' });
    if (RE_PENDIENTE.test(ruta)) return res.status(409).json({ mensaje: 'El PDF todavía se está generando. Se anexa solo en cuanto esté listo; vuelve a intentarlo en unos segundos.' });
    if (RE_ERROR.test(ruta)) return res.status(409).json({ mensaje: 'No se pudo generar el PDF de este documento. Vuelve a subirlo.' });

    const token = jwt.sign(
      { propósito: 'doc', oficioId: oficio.id, slot },
      process.env.JWT_SECRET,
      { expiresIn: '3m' }
    );

    res.json({ url: `/api/docs/${token}` });
  } catch (err) {
    manejarError(res, err, 'No se pudo generar el enlace del documento.');
  }
});

/* ══ GET /api/docs/:token ══
   Endpoint público (sin Authorization header) pero solo aceptable con
   un token de un solo propósito y corta vida emitido arriba. Verifica
   la firma, revalida que el documento siga existiendo y redirige al
   destino real (Drive, o el servidor legado de /uploads). ══ */
app.get('/api/docs/:token', async (req, res) => {
  try {
    let payload;
    try {
      payload = jwt.verify(req.params.token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).send('Enlace inválido o expirado.');
    }
    if (payload?.propósito !== 'doc') return res.status(401).send('Enlace inválido.');

    const [oficio] = await sql`SELECT * FROM oficios WHERE id = ${payload.oficioId}`;
    if (!oficio) return res.status(404).send('No encontrado.');

    const ruta = rutaDeSlot(oficio, payload.slot);
    if (!ruta || RE_PENDIENTE.test(ruta) || RE_ERROR.test(ruta)) return res.status(404).send('Documento no disponible.');

    if (/^https?:\/\//i.test(ruta)) {
      // Los archivos en Drive son privados (la cuenta institucional no deja
      // compartirlos con "cualquiera con el enlace"), así que mandar al usuario
      // al enlace le pedía acceso. Ahora el servidor le pide el archivo al Apps
      // Script (que sí es dueño) y lo entrega él mismo. Si no se puede, se cae
      // al comportamiento de antes: redirigir a Drive.
      const fileId = idArchivoDrive(ruta);
      // 1) Rápido: descarga directa de Drive con la llave temporal del Apps Script
      if (fileId && await enviarDesdeDrive(res, fileId)) return;
      if (fileId) {
        try {
          const doc = await llamarAppsScript({ action: 'obtenerDocumento', fileId }, { intentos: 2, timeoutMs: 45000 });
          const nombre = String(doc.nombre || 'documento').replace(/["\r\n]/g, '');
          res.set('Content-Type', doc.mimeType || 'application/octet-stream');
          res.set('Content-Disposition', `inline; filename="${nombre.replace(/[^\x20-\x7E]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(nombre)}`);
          res.set('Cache-Control', 'private, no-store');
          return res.send(Buffer.from(doc.contenidoBase64, 'base64'));
        } catch (errDrive) {
          console.warn(`⚠️  No se pudo entregar el documento desde Drive (${errDrive.message}); se redirige al enlace.`);
        }
      }
      return res.redirect(302, ruta);
    }
    return res.redirect(302, `/uploads/${ruta}`);
  } catch (err) {
    manejarError(res, err, 'No se pudo abrir el documento.');
  }
});

/* ══ Descarga directa de Drive ══
   El Apps Script (dueño de los archivos) presta una llave temporal de Drive
   (tokenDrive, protegida con APPS_SCRIPT_SECRETO) y el servidor descarga el
   archivo con la API de Drive: 1–2 s y sin el límite de tamaño de pasar el
   archivo por el script. La llave se guarda en memoria ~50 min y nunca se
   envía al navegador. Solo se entregan archivos de las carpetas de
   Correspondencia (GENERAL, las de cada área y la de listados). */
const CARPETAS_CORRESPONDENCIA = new Set([
  '1S6ameXMlEgzxtBkKHDmZipAaX51MqtLJ', // GENERAL
  '1_YlxxuwdBQHa4SkZp8lnzETcNg9rMJpP', // PDFs de listados
  '10qz6yJC_ENBWtuRLPV4htQaE_E_7QHCV', // Archivo
  '1LDvalB_L0RpJhRMFW9EyqwjVEh4czIBL', // Coordinación Administrativa
  '1OhyjGE8gFX8g-n3ClpPKcqq6OWR1cYSB', // Informática
  '1cUHqb6mYED--GXqLtQHEaC6QcfUnGbgb', // R. Financieros
  '1ZPtjkjxO_2Ju9d9eCSk8HbKq83_fvbT8', // R. Humanos
  '1BCv5KqPr36OEYYd9KVvHRYckjLhvcr6W', // R. Materiales
  '1qa-U1iiJHcCf-uERjh6ACqS773XjVw3z', // Seguimiento de Auditorías
]);
let LLAVE_DRIVE = { token: null, vence: 0 };

async function llaveDrive(forzar = false) {
  if (!forzar && LLAVE_DRIVE.token && LLAVE_DRIVE.vence > Date.now()) return LLAVE_DRIVE.token;
  if (!process.env.APPS_SCRIPT_SECRETO) return null;
  const data = await llamarAppsScript({ action: 'tokenDrive', secreto: process.env.APPS_SCRIPT_SECRETO }, { intentos: 2, timeoutMs: 20000 });
  LLAVE_DRIVE = { token: data.token, vence: Date.now() + Math.min(Number(data.expiraEnSeg) || 3000, 3000) * 1000 };
  return LLAVE_DRIVE.token;
}

async function enviarDesdeDrive(res, fileId, reintento = false) {
  try {
    const token = await llaveDrive(reintento);
    if (!token) return false;
    const auth = { Authorization: `Bearer ${token}` };
    const base = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`;
    const meta = await fetch(`${base}?fields=name,mimeType,parents,size&supportsAllDrives=true`, { headers: auth });
    if (meta.status === 401 && !reintento) return enviarDesdeDrive(res, fileId, true); // llave vencida
    if (!meta.ok) { console.warn(`⚠️  Drive (metadatos ${fileId}): HTTP ${meta.status}`); return false; }
    const info = await meta.json();
    if (!(info.parents || []).some(p => CARPETAS_CORRESPONDENCIA.has(p))) {
      // Puede estar en una subcarpeta (p. ej. las creadas por la versión anterior del script): se permite un nivel más
      let permitido = false;
      for (const p of info.parents || []) {
        const r = await fetch(`https://www.googleapis.com/drive/v3/files/${p}?fields=parents&supportsAllDrives=true`, { headers: auth });
        if (r.ok && ((await r.json()).parents || []).some(x => CARPETAS_CORRESPONDENCIA.has(x))) { permitido = true; break; }
      }
      if (!permitido) { console.warn(`⚠️  Drive: ${fileId} no está en carpetas de Correspondencia`); return false; }
    }
    const arch = await fetch(`${base}?alt=media&supportsAllDrives=true`, { headers: auth });
    if (!arch.ok) { console.warn(`⚠️  Drive (descarga ${fileId}): HTTP ${arch.status}`); return false; }
    const nombre = String(info.name || 'documento').replace(/["\r\n]/g, '');
    res.set('Content-Type', info.mimeType || arch.headers.get('content-type') || 'application/octet-stream');
    res.set('Content-Disposition', `inline; filename="${nombre.replace(/[^\x20-\x7E]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(nombre)}`);
    res.set('Cache-Control', 'private, max-age=600');
    if (arch.headers.get('content-length')) res.set('Content-Length', arch.headers.get('content-length'));
    const { Readable } = await import('stream');
    Readable.fromWeb(arch.body).pipe(res);
    return true;
  } catch (err) {
    console.warn('⚠️  Descarga directa de Drive falló:', err.message);
    return false;
  }
}

/* "https://drive.google.com/file/d/<ID>/view…" o "…?id=<ID>" -> <ID> */
function idArchivoDrive(url) {
  const m = /\/d\/([A-Za-z0-9_-]{20,})/.exec(url) || /[?&]id=([A-Za-z0-9_-]{20,})/.exec(url);
  return m ? m[1] : null;
}

/* Log completo en servidor siempre; al cliente, en producción, solo un
   mensaje genérico (evita filtrar detalles internos de la base de
   datos u otras integraciones en el mensaje de error). */
function manejarError(res, err, mensajeGenerico, status = 500) {
  console.error(err);
  // Fallo de Google Drive (ya reintentado): se dice claro y se pide repetir,
  // en vez del genérico "Error al guardar".
  if (err.esDrive) {
    return res.status(502).json({ mensaje: `No se pudo subir el documento a Drive (${err.message}) No se guardó nada: vuelve a intentarlo en unos segundos.` });
  }
  res.status(status).json({ mensaje: PROD ? mensajeGenerico : `${mensajeGenerico} ${err.message}` });
}

/* Recorta un texto al límite de una columna varchar antes de guardarlo
   -- así un valor más largo de lo esperado (typeo manual, o la IA de
   Registro Automático leyendo un dato más largo de lo usual) nunca
   tumba el guardado con un error de Postgres (22001, "value too long
   for type character varying"), solo se guarda recortado. */
function truncar(valor, maximo) {
  if (valor == null) return valor;
  const texto = String(valor);
  return texto.length > maximo ? texto.slice(0, maximo) : texto;
}

/* ══ HEALTH CHECK ══ */
app.get('/api/ping', (req, res) => res.json({ ok: true, ts: new Date() }));

/* ══ LOGIN ══ */
app.post('/api/login', limitadorLogin, async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password)
      return res.status(400).json({ mensaje: 'Usuario y contraseña requeridos.' });

    const [usuario] = await sql`
      SELECT * FROM usuarios
      WHERE LOWER(username) = LOWER(${username.trim()}) AND activo = TRUE
      ORDER BY id ASC
      LIMIT 1`;

    if (!usuario) return res.status(401).json({ mensaje: 'Usuario o contraseña incorrectos.' });

    const coincide = await bcrypt.compare(password, usuario.password);
    if (!coincide) return res.status(401).json({ mensaje: 'Usuario o contraseña incorrectos.' });

    const token = jwt.sign(
      { id: usuario.id, username: usuario.username, area: usuario.area, rol: usuario.rol, sid: randomUUID() },
      process.env.JWT_SECRET,
      { expiresIn: '8h' }
    );

    console.log(`🔐  Login: ${usuario.username} (${usuario.rol})`);
    res.json({ token, usuario: { id: usuario.id, username: usuario.username, area: usuario.area, rol: usuario.rol } });
  } catch (err) {
    manejarError(res, err, 'Error en el servidor.');
  }
});

/* ══ ME ══ */
app.get('/api/me', verifyToken, (req, res) => res.json({ usuario: req.user }));

/* ══ PREFERENCIAS DEL ASISTENTE (por usuario) ══
   Encendido/apagado y apariencia (color, estrella, ropa, lentes). Se
   guardan en el servidor para verse igual en cualquier equipo. */
const PREFERENCIAS_LISTAS = sql`CREATE TABLE IF NOT EXISTS usuario_preferencias (
  usuario_id INTEGER PRIMARY KEY,
  asistente  JSONB NOT NULL DEFAULT '{}'::jsonb,
  actualizado TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`.catch(err => console.error('No se pudo preparar usuario_preferencias:', err.message));

app.get('/api/preferencias', verifyToken, async (req, res) => {
  try {
    await PREFERENCIAS_LISTAS;
    const filas = await sql`SELECT asistente FROM usuario_preferencias WHERE usuario_id = ${req.user.id}`;
    res.json({ ok: true, asistente: filas[0]?.asistente || {} });
  } catch (err) {
    manejarError(res, err, 'No se pudieron leer tus preferencias.');
  }
});

app.put('/api/preferencias', verifyToken, async (req, res) => {
  const a = req.body?.asistente || {};
  const asistente = {};
  const valido = (k, lista) => a[k] === undefined || lista.includes(a[k]);
  if (a.activo !== undefined) asistente.activo = !!a.activo;
  if (a.color !== undefined) {
    if (a.color !== null && a.color !== 'galaxia' && !/^#[0-9a-f]{6}$/i.test(String(a.color))) return res.status(400).json({ ok: false, mensaje: 'El color no es válido.' });
    asistente.color = a.color;
  }
  if (!valido('estrella', ['guinda', 'dorada']) || !valido('ropa', ['ninguna', 'mono', 'corbata', 'bufanda', 'saco'])
    || !valido('gafas', ['ninguno', 'redondos', 'cuadrados', 'sol', 'corazon', 'gato', 'dorados'])) {
    return res.status(400).json({ ok: false, mensaje: 'Alguna opción del asistente no es válida.' });
  }
  ['estrella', 'ropa', 'gafas'].forEach(k => { if (a[k] !== undefined) asistente[k] = a[k]; });
  try {
    await PREFERENCIAS_LISTAS;
    const filas = await sql`
      INSERT INTO usuario_preferencias (usuario_id, asistente) VALUES (${req.user.id}, ${JSON.stringify(asistente)}::jsonb)
      ON CONFLICT (usuario_id) DO UPDATE SET asistente = usuario_preferencias.asistente || EXCLUDED.asistente, actualizado = NOW()
      RETURNING asistente`;
    res.json({ ok: true, asistente: filas[0].asistente });
  } catch (err) {
    manejarError(res, err, 'No se pudieron guardar tus preferencias.');
  }
});

/* ══ POST /api/heartbeat ══ */
app.post('/api/heartbeat', verifyToken, (req, res) => res.sendStatus(204));

/* ══ GET /api/usuarios-activos ══ */
app.get('/api/usuarios-activos', verifyToken, (req, res) => {
  const usuarios = obtenerUsuariosActivos();
  res.json({ total: usuarios.length, usuarios });
});

/* ══ GET /api/usuarios/area/:area ══ */
app.get('/api/usuarios/area/:area', verifyToken, async (req, res) => {
  try {
    const { area } = req.params;
    if (req.user.rol !== 'admin' && req.user.area !== area)
      return res.status(403).json({ mensaje: 'Sin acceso.' });

    const rows = await sql`
      SELECT DISTINCT ON (LOWER(username)) id, username, area, rol
      FROM usuarios
      WHERE area = ${area}
        AND rol IN ('area', 'usuario_area')
        AND activo = TRUE
      ORDER BY LOWER(username), id ASC`;

    rows.sort((a, b) => {
      if (a.rol !== b.rol) return a.rol === 'area' ? -1 : 1;
      return a.username.localeCompare(b.username);
    });

    res.json(rows);
  } catch (err) {
    manejarError(res, err, 'No se pudieron obtener los usuarios.');
  }
});

/* ══ GET /api/oficios ══ */
/* ══ GET /api/oficios/historial — Historial por partes ══
   En vez de mandar los ~1,400 oficios de golpe, entrega de a `limite`
   (15 por defecto) a partir de `desde`, con el filtro de estatus, de área
   turnada y la búsqueda de texto hechos en la base de datos. Responde
   { items, total, siguiente } — `siguiente` es null cuando ya no hay más.
   Mismas reglas de acceso que el Historial de siempre: admin ve todo;
   Coordinación ve lo que ella registró. */
app.get('/api/oficios/historial', verifyToken, async (req, res) => {
  try {
    const { rol, area } = req.user;
    if (rol !== 'admin' && !(rol === 'area' && area === AREA_CON_GESTION_COMPLETA))
      return res.status(403).json({ mensaje: 'Sin acceso al Historial.' });

    const limite  = Math.min(50, Math.max(1, parseInt(req.query.limite, 10) || 15));
    const desde   = Math.max(0, parseInt(req.query.desde, 10) || 0);
    const estatusQ = req.query.estatus && req.query.estatus !== 'todos' ? String(req.query.estatus) : null;
    const porVencer = estatusQ === 'por_vencer';   // pendientes, del más vencido al que menos días le quedan; sin plazo al final
    const estatus = porVencer ? null : estatusQ;
    const areaF   = req.query.area && req.query.area !== 'todas' ? String(req.query.area) : null;
    const personaF = parseInt(req.query.persona, 10) || null;   // usuario al que se sub-turnó
    const q       = String(req.query.q || '').trim().slice(0, 100);
    const patron  = q ? `%${q.replace(/[\\%_]/g, m => '\\' + m)}%` : null;
    const origen  = rol === 'admin' ? null : area;

    const filas = await sql`
      SELECT *,
        CASE WHEN estatus IN ('turnado','por_turnar','sub_turnado')
          THEN GREATEST(0, EXTRACT(DAY FROM NOW() - created_at)::int)
          ELSE NULL END AS dias_transcurridos,
        COUNT(*) OVER() AS total_filtrado
      FROM oficios
      WHERE (${origen}::text  IS NULL OR area_origen = ${origen})
        AND (${estatus}::text IS NULL OR estatus = ${estatus})
        AND (NOT ${porVencer} OR estatus IN ('por_turnar','turnado','sub_turnado'))
        AND (${areaF}::text   IS NULL OR turnado_a = ${areaF})
        AND (${personaF}::int IS NULL OR usuario_asignado_id = ${personaF})
        AND (${patron}::text  IS NULL OR
             n_control ILIKE ${patron} OR n_referencia ILIKE ${patron} OR turnado_a ILIKE ${patron} OR
             remitente ILIKE ${patron} OR dependencia ILIKE ${patron} OR descripcion ILIKE ${patron})
      ORDER BY
        CASE WHEN ${porVencer} AND COALESCE(dias_entrega, 0) > 0
          THEN dias_entrega - GREATEST(0, EXTRACT(DAY FROM NOW() - created_at)::int) END ASC NULLS LAST,
        CAST(NULLIF(regexp_replace(n_control, '[^0-9]', '', 'g'), '') AS BIGINT) DESC NULLS LAST, created_at DESC, id DESC
      LIMIT ${limite} OFFSET ${desde}`;

    const total = filas.length ? Number(filas[0].total_filtrado) : 0;
    const items = filas.map(({ total_filtrado, ...r }) => sanitizarOficio(r));
    res.json({ items, total, siguiente: desde + items.length < total ? desde + items.length : null });
  } catch (err) {
    manejarError(res, err, 'No se pudo cargar el historial.');
  }
});

/* ══ GET /api/oficios/subturnados/personas — Personas de un área y cuántos
   oficios sub-turnados tiene cada una (para el filtro "Sub-turnado" del
   Historial). `area` = 'todas' o el nombre de un área. Mismas reglas de
   acceso que el Historial. ══ */
app.get('/api/oficios/subturnados/personas', verifyToken, async (req, res) => {
  try {
    const { rol, area } = req.user;
    if (rol !== 'admin' && !(rol === 'area' && area === AREA_CON_GESTION_COMPLETA))
      return res.status(403).json({ mensaje: 'Sin acceso al Historial.' });
    const areaF  = req.query.area && req.query.area !== 'todas' ? String(req.query.area) : null;
    const origen = rol === 'admin' ? null : area;
    const filas = await sql`
      SELECT u.id, u.username AS nombre, u.area,
             COUNT(o.id) FILTER (WHERE o.estatus = 'sub_turnado'
               AND (${origen}::text IS NULL OR o.area_origen = ${origen})
               AND (${areaF}::text  IS NULL OR o.turnado_a = ${areaF}))::int AS subturnados
      FROM usuarios u
      LEFT JOIN oficios o ON o.usuario_asignado_id = u.id
      WHERE u.rol = 'usuario_area' AND u.activo
        AND (${areaF}::text IS NULL OR u.area = ${areaF})
      GROUP BY u.id, u.username, u.area
      ORDER BY u.area, u.username`;
    res.json({ personas: filas });
  } catch (err) {
    manejarError(res, err, 'No se pudieron cargar las personas del área.');
  }
});

/* Parámetros comunes de las listas por partes: `desde` y `limite` (15 por
   defecto, máx. 50) y el texto de búsqueda como patrón ILIKE ya escapado. */
function leerPaginado(query) {
  const limite = Math.min(50, Math.max(1, parseInt(query.limite, 10) || 15));
  const desde  = Math.max(0, parseInt(query.desde, 10) || 0);
  const q      = String(query.q || '').trim().slice(0, 100);
  const patron = q ? `%${q.replace(/[\\%_]/g, m => '\\' + m)}%` : null;
  return { limite, desde, patron };
}
const respuestaPaginada = (filas, desde, extra = {}) => {
  const total = filas.length ? Number(filas[0].total_filtrado) : 0;
  const items = filas.map(({ total_filtrado, ...r }) => r);
  return { items, total, siguiente: desde + items.length < total ? desde + items.length : null, ...extra };
};

/* ══ GET /api/oficios/bandeja — Bandeja de oficios por partes ══
   Área (rol 'area'): lo turnado a su área. Usuario (rol 'usuario_area'):
   lo asignado a él. `filtro` = 'todos' | un estatus | 'asignados_mi'
   (asignados a mí y pendientes: sub_turnado o rechazado). Además de la
   parte pedida, manda `conteos` sobre TODA la bandeja (no solo lo visible)
   para los numeritos de los chips. */
app.get('/api/oficios/bandeja', verifyToken, async (req, res) => {
  try {
    const { rol, area, id } = req.user;
    if (rol !== 'area' && rol !== 'usuario_area') return res.status(403).json({ mensaje: 'Sin acceso a la bandeja.' });
    const { limite, desde, patron } = leerPaginado(req.query);
    const filtro  = String(req.query.filtro || 'todos');
    const estatus = !['todos', 'asignados_mi', 'por_vencer', 'mi_personal'].includes(filtro) ? filtro : null;
    const soloMios = filtro === 'asignados_mi';
    // 'mi_personal' (solo encargados): todo lo que se turnó a alguien del área, incluido el propio encargado
    const miPersonal = filtro === 'mi_personal' && rol === 'area';
    const personaF = miPersonal ? (parseInt(req.query.persona, 10) || null) : null;   // una sola persona del personal
    // 'por_vencer': oficios pendientes, del más vencido al que menos días le quedan; los "No aplica" (sin plazo) van al final
    const porVencer = filtro === 'por_vencer';
    const deArea  = rol === 'area' ? area : null;   // bandeja del área
    const deUser  = rol === 'usuario_area' ? id : null; // bandeja del usuario

    const [filas, [conteos]] = await Promise.all([
      sql`
        SELECT *,
          CASE WHEN estatus IN ('turnado','por_turnar','sub_turnado')
            THEN GREATEST(0, EXTRACT(DAY FROM NOW() - created_at)::int)
            ELSE NULL END AS dias_transcurridos,
          COUNT(*) OVER() AS total_filtrado
        FROM oficios
        WHERE (${deArea}::text IS NULL OR turnado_a = ${deArea})
          AND (${deUser}::int  IS NULL OR usuario_asignado_id = ${deUser})
          AND (${estatus}::text IS NULL OR estatus = ${estatus})
          AND (NOT ${soloMios} OR (usuario_asignado_id = ${id} AND estatus IN ('sub_turnado','rechazado')))
          AND (NOT ${miPersonal} OR usuario_asignado_id IS NOT NULL)
          AND (${personaF}::int IS NULL OR usuario_asignado_id = ${personaF})
          AND (NOT ${porVencer} OR estatus IN ('turnado','sub_turnado'))
          AND (${patron}::text IS NULL OR
               n_control ILIKE ${patron} OR n_referencia ILIKE ${patron} OR
               remitente ILIKE ${patron} OR descripcion ILIKE ${patron})
        ORDER BY
          CASE WHEN ${porVencer} AND COALESCE(dias_entrega, 0) > 0
            THEN dias_entrega - GREATEST(0, EXTRACT(DAY FROM NOW() - created_at)::int) END ASC NULLS LAST,
          CAST(NULLIF(regexp_replace(n_control, '[^0-9]', '', 'g'), '') AS BIGINT) DESC NULLS LAST, created_at DESC, id DESC
        LIMIT ${limite} OFFSET ${desde}`,
      sql`
        SELECT
          COUNT(*) FILTER (WHERE estatus = 'rechazado')::int   AS rechazado,
          COUNT(*) FILTER (WHERE estatus = 'sub_turnado')::int AS sub_turnado,
          COUNT(*) FILTER (WHERE usuario_asignado_id = ${id} AND estatus IN ('sub_turnado','rechazado'))::int AS asignados_mi
        FROM oficios
        WHERE (${deArea}::text IS NULL OR turnado_a = ${deArea})
          AND (${deUser}::int  IS NULL OR usuario_asignado_id = ${deUser})`,
    ]);
    const r = respuestaPaginada(filas, desde, { conteos });
    r.items = r.items.map(sanitizarOficio);
    if (miPersonal) {
      // Avance del personal: turnados (aún pendientes), atendidos y completados, total y por persona
      r.personal = await sql`
        SELECT u.id, u.username AS nombre, (u.id = ${id}) AS yo,
               COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE o.estatus IN ('sub_turnado','rechazado','turnado'))::int AS turnados,
               COUNT(*) FILTER (WHERE o.estatus = 'atendido')::int   AS atendidos,
               COUNT(*) FILTER (WHERE o.estatus = 'completado')::int AS completados
        FROM oficios o JOIN usuarios u ON u.id = o.usuario_asignado_id
        WHERE o.turnado_a = ${area}
        GROUP BY u.id, u.username
        ORDER BY (u.id = ${id}) DESC, COUNT(*) DESC, u.username`;
    }
    res.json(r);
  } catch (err) {
    manejarError(res, err, 'No se pudo cargar la bandeja.');
  }
});

/* Tablero de oficios (botón de gráfica del encabezado).
   Coordinación Administrativa y admin ven el total general con el desglose
   por área; cada área ve solo los oficios que le turnaron. */
/* ══ CAPTURA DE TURNOS ══
   Cada foto de Turno es un oficio que se registra con todos sus datos
   (como el Registro Automático). Junto al sello viene escrito «T-número»:
   ese número es su N. de control. El registro se guarda directo en
   «completado», con la foto como su documento de Turno. Solo C.A. / admin. */
const soloDigitos = (v) => String(v ?? '').replace(/\D/g, '');
async function oficioConControl(numero) {
  if (!numero) return null;
  const [o] = await sql`SELECT id, n_control, numero, remitente, estatus FROM oficios
    WHERE regexp_replace(n_control, '[^0-9]', '', 'g') = ${numero} ORDER BY id DESC LIMIT 1`;
  return o || null;
}
/* Acepta una o varias hojas ("imagen" repetido, hoja 1 primero): el
   remitente y la firma muchas veces quedan en la 2ª hoja (o siguientes),
   así que se le mandan todas juntas a la IA para que lea el Turno
   completo — igual que ya hace el Registro Automático con su 2ª hoja. */
app.post('/api/turnos/leer', verifyToken, onlyCoordOrAdmin, upload.array('imagen', 10), async (req, res) => {
  try {
    const [img, ...resto] = req.files || [];
    if (!img) return res.status(400).json({ mensaje: 'No se recibió ninguna imagen.' });
    const extras = resto.map(h => ({ base64: h.buffer.toString('base64'), mimeType: h.mimetype }));
    let datos = null, mensaje = null;
    try { datos = await extraerDatosOficioDeImagen(img.buffer.toString('base64'), img.mimetype, 'turno', extras); }
    catch (e) { mensaje = 'No se pudo leer la foto con IA. Llena los datos a mano.'; }
    const existente = await oficioConControl(datos?.turno);
    res.json({ datos: datos || {}, existente, mensaje });
  } catch (err) {
    manejarError(res, err, 'Error al leer el Turno.');
  }
});

/* ═══ Identificar Área e Instrucción ═══
   Lee la foto de un oficio y, con base en los oficios ya turnados del
   historial (los más parecidos por remitente, dependencia y asunto),
   sugiere a qué área va y con qué instrucción. */
let cacheHistTurnos = { t: 0, filas: [] };
const normTxt = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9ñ ]/g, ' ');
const PALABRAS_VACIAS = new Set('de la el los las y en a por para con del al que se su sus un una o es lo como mas sin sobre entre oficio solicita solicitud mediante cual numero no fecha'.split(' '));
const tokensTxt = (s) => new Set(normTxt(s).split(/\s+/).filter(w => w.length > 2 && !PALABRAS_VACIAS.has(w)));
/* El historial (6000 oficios) se arma al arrancar y se renueva en segundo
   plano: nadie espera la consulta y el conteo de palabras al analizar. */
let cargandoHistTurnos = null;
async function historialTurnos() {
  if (cacheHistTurnos.filas.length) {
    if (Date.now() - cacheHistTurnos.t > 10 * 60 * 1000 && !cargandoHistTurnos)
      cargandoHistTurnos = armarHistTurnos().catch(e => console.warn('⚠️  Renovar historial de turnos:', e.message)).finally(() => { cargandoHistTurnos = null; });
    return cacheHistTurnos.filas;
  }
  if (!cargandoHistTurnos) cargandoHistTurnos = armarHistTurnos().finally(() => { cargandoHistTurnos = null; });
  return cargandoHistTurnos;
}
async function armarHistTurnos() {
  const filas = await sql`SELECT remitente, dependencia, descripcion, turnado_a, instruccion
    FROM oficios WHERE turnado_a IS NOT NULL AND turnado_a <> '' ORDER BY id DESC LIMIT 6000`;
  for (const f of filas) { f._d = tokensTxt(f.descripcion); f._r = tokensTxt(`${f.remitente} ${f.dependencia}`); }
  // Palabras "decisivas": las que en el historial casi siempre van a la misma área
  const porPalabra = {};
  for (const f of filas) for (const w of new Set([...f._d, ...f._r])) {
    const m = (porPalabra[w] ||= { _n: 0 }); m._n++; m[f.turnado_a] = (m[f.turnado_a] || 0) + 1;
  }
  filas._decisivas = {};
  for (const [w, m] of Object.entries(porPalabra)) {
    if (m._n < 8) continue;
    const [area, c] = Object.entries(m).filter(([k]) => k !== "_n").sort((a, b) => b[1] - a[1])[0];
    if (c / m._n >= 0.75) filas._decisivas[w] = { area, c, n: m._n };
  }
  cacheHistTurnos = { t: Date.now(), filas };
  return filas;
}
function oficiosParecidos(datos, filas, n = 30) {
  const d = tokensTxt(datos.descripcion), r = tokensTxt(`${datos.remitente} ${datos.dependencia}`);
  const jac = (a, b) => { if (!a.size || !b.size) return 0; let c = 0; for (const x of a) if (b.has(x)) c++; return c / (a.size + b.size - c); };
  return filas.map(f => ({ f, s: jac(d, f._d) * 0.7 + jac(r, f._r) * 0.3 }))
    .filter(x => x.s > 0.04).sort((a, b) => b.s - a.s).slice(0, n);
}
async function geminiJSON(prompt) {
  const CUENTAS = clavesGemini().filter(Boolean);
  if (!CUENTAS.length) return null;
  async function uno(modelo, key) {
    const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 10000);
    try {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent?key=${key}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0, maxOutputTokens: 1024, responseMimeType: 'application/json' } }),
      });
      const data = await resp.json();
      const texto = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
      if (!texto) throw new Error(data?.error?.message || data?.promptFeedback?.blockReason || `HTTP ${resp.status}`);
      return JSON.parse(texto);
    } catch (e) {
      console.warn(`⚠️  Sugerir turno (${modelo}):`, e.name === 'AbortError' ? 'tardó demasiado' : e.message);
      throw e;
    } finally { clearTimeout(to); }
  }
  // Dos a la vez (modelos y cuentas distintas) y gana el primero; antes se
  // esperaba a cada uno por turno, hasta 15 s cada uno.
  const RONDAS = [['gemini-3.1-flash-lite', 'gemini-flash-lite-latest'], ['gemini-3.6-flash', 'gemini-3-flash-preview']];
  for (const ronda of RONDAS) {
    try { return await Promise.any(ronda.map((m, i) => uno(m, CUENTAS[i % CUENTAS.length]))); }
    catch { /* los dos fallaron: siguiente ronda */ }
  }
  return null;
}
/* Reglas fijas del turno (texto ya normalizado: sin acentos, puntos → espacios).
   Todo lo de SICI (también «S.I.C.I.») y todo lo del OIC (Órgano Interno de
   Control, también «O.I.C.») es de Archivo (Archivo-Transparencia), salvo
   combustible, que siempre es de R. Materiales. La primera regla que coincide manda. */
const REGLAS_AREA_FIJAS = [
  // Combustible es de R. Materiales (lo lleva Víctor), aunque lo pida el OIC: va antes que la regla del OIC
  { re: /combustible|gasolina|diesel|vales? de gas|tarjetas? de (gas|combustible)/, area: 'R. Materiales', razon: 'Todo lo de combustible se turna a R. Materiales (lo atiende Víctor), aunque venga del OIC.' },
  { re: /\bs ?i ?c ?i\b/, area: 'Archivo', razon: 'Todo lo relacionado con SICI se turna a Archivo (Archivo-Transparencia).' },
  { re: /\bo ?i ?c\b|organo interno de control/, area: 'Archivo', razon: 'Todo lo relacionado con el OIC (Órgano Interno de Control) se turna a Archivo.' },
];
/* Contestaciones: un oficio que responde a una circular u oficio de la C.A. va
   al área que lo pidió. Primero se busca el documento en el Minutario
   (circular / no_oficio → «Área solicitante»); si no está, se usan las siglas
   o el nombre del área que vienen en la referencia (SEBISO/CA/DRM/… → R. Materiales). */
const SIGLAS_AREA = [
  { re: /\bdrm\b|recursos materiales|bienes muebles/, area: 'R. Materiales' },
  { re: /\bdrf\b|recursos financieros/, area: 'R. Financieros' },
  { re: /\bdrh\b|recursos humanos/, area: 'R. Humanos' },
  { re: /\bsici\b|\barchivo\b|transparencia/, area: 'Archivo' },
  { re: /auditor/, area: 'Seguimiento de Auditorías' },
  { re: /informatica|\bdti\b|\btic\b/, area: 'Informática' },
];
function areaDeSolicitante(a, areas) {
  const t = normalizarArea(a);
  if (!t) return '';
  if (/^c ?a\.?$|^c\.a\.?$|coordinacion administrativa/.test(t)) return 'Coordinación Administrativa';
  if (/transparencia/.test(t)) return 'Archivo';
  if (/^info/.test(t)) return 'Informática';
  return Object.keys(PATRON_AREA_MINUTARIO).find(k => areas.includes(k) && coincideAreaMinutario(t, PATRON_AREA_MINUTARIO[k])) || '';
}
async function areaDeDocumentoReferido(datos, areas) {
  const pedazos = [datos.responde_a || ''];
  // También lo que el resumen diga de la referencia («en atención a la circular … de la DRM»)
  for (const m of normTxt(datos.descripcion).matchAll(/(atencion|respuesta|contestacion|alusion|referencia|seguimiento) (a|al|de) [^]{0,160}/g)) pedazos.push(m[0]);
  const ref = normTxt(pedazos.join(' ')).replace(/\s+/g, ' ').trim();
  if (!ref || !/circular|oficio|\bca\b/.test(ref)) return null;
  const esCircular = /circular/.test(ref);
  const deCA = /\bca\b|coordinacion administrativa/.test(ref) || (esCircular && !/sebiso \w+/.test(ref));
  // Número del documento: el que va antes del año (…/121/2026) o el primero que aparezca
  const anio = (ref.match(/\b(20\d\d)\b/) || [])[1];
  const num = ((ref.match(/\b0*(\d{1,5}) (20\d\d)\b/) || ref.match(/\b0*(\d{1,5})\b/) || [])[1]);
  if (num && deCA) {
    try {
      const filas = esCircular
        ? await sql`SELECT area_solicitante, asunto FROM circular WHERE ltrim(no_circular, '0') = ${num}
            AND (${anio || null}::int IS NULL OR EXTRACT(YEAR FROM fecha) = ${anio || null}::int) ORDER BY id DESC LIMIT 1`
        : await sql`SELECT area_solicitante, asunto FROM no_oficio WHERE ltrim(no_oficio, '0') = ${num}
            AND (${anio || null}::int IS NULL OR EXTRACT(YEAR FROM fecha) = ${anio || null}::int) ORDER BY id DESC LIMIT 1`;
      const area = areaDeSolicitante(filas[0]?.area_solicitante, areas);
      if (area) return { area, razon: `Contesta la ${esCircular ? 'circular' : 'oficio'} ${num}${anio ? '/' + anio : ''} («${String(filas[0].asunto || '').slice(0, 80)}»), que pidió ${area}.` };
    } catch (e) { console.warn('⚠️  Buscar documento referido:', e.message); }
  }
  const sig = SIGLAS_AREA.find(x => x.re.test(ref) && areas.includes(x.area));
  if (sig) return { area: sig.area, razon: `Contesta un documento emitido por ${sig.area}; la respuesta va a esa área.` };
  return null;
}
/* Temas de cada área (para el respaldo sin IA). */
const TEMAS_AREA = [
  { area: 'R. Materiales', re: /mantenimiento|inmueble|bienes muebles|inventario|resguardo|vehicul|combustible|\bsedes?\b|instalaciones|servicios generales|mobiliario|parque vehicular/g },
  { area: 'R. Financieros', re: /financier|cuenta publica|presupuest|viatico|\bpagos?\b|requisicion|comprobacion|informe trimestral|recurso estatal|recurso federal/g },
  { area: 'R. Humanos', re: /nomina|\bplazas?\b|altas y bajas|incidencias|vacaciones|licencia medica|prestaciones|servicio social|personal de base|sindicato|recursos humanos/g },
  { area: 'Seguimiento de Auditorías', re: /auditor|observaciones|control interno|\bptci\b|administracion de riesgos|acciones de mejora/g },
  { area: 'Informática', re: /computo|sistema informatico|\bredes\b|internet|correo electronico|\btic\b|software|equipo informatico/g },
  { area: 'Archivo', re: /archivo de tramite|transparencia|solicitud de informacion|\bsici\b/g },
];
async function sugerirTurnoDeTexto(datos) {
  const filas = await historialTurnos();
  const parecidos = oficiosParecidos(datos, filas);
  const areas = [...new Set(filas.map(f => f.turnado_a))];

  // Respaldo sin IA: voto ponderado de los oficios más parecidos
  const votoA = {}, votoI = {};
  for (const { f, s } of parecidos) {
    votoA[f.turnado_a] = (votoA[f.turnado_a] || 0) + s;
    if (f.instruccion) { const k = f.instruccion.trim(); votoI[k] = (votoI[k] || 0) + s; }
  }
  // Pistas fuertes: palabras del oficio que en el historial van casi siempre a una área
  const pistas = [...tokensTxt(`${datos.descripcion} ${datos.remitente} ${datos.dependencia}`)]
    .map(w => ({ w, ...(filas._decisivas?.[w] || {}) })).filter(p => p.area).sort((a, b) => b.c - a.c).slice(0, 12);
  for (const p of pistas) votoA[p.area] = (votoA[p.area] || 0) + p.c / p.n;
  // R. Humanos tiene casi la mitad del historial: sin este ajuste ganaba casi siempre por volumen
  const cuantos = {}; for (const f of filas) cuantos[f.turnado_a] = (cuantos[f.turnado_a] || 0) + 1;
  for (const a of Object.keys(votoA)) votoA[a] /= Math.sqrt((cuantos[a] || 1) * areas.length / (filas.length || 1));
  // El tema del trámite pesa más que el parecido con el historial
  const txtTema = normTxt(`${datos.descripcion} ${datos.responde_a || ''}`);
  const totalVotos = Object.values(votoA).reduce((a, b) => a + b, 0) || 1;
  for (const t of TEMAS_AREA) if (areas.includes(t.area)) {
    const hits = (txtTema.match(t.re) || []).length;
    if (hits) votoA[t.area] = (votoA[t.area] || 0) + totalVotos * 0.6 * hits;
  }
  const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  let sugerencia = { area: top(votoA), instruccion: top(votoI) || 'Seguimiento', confianza: parecidos.length ? 'media' : 'baja', razon: 'Según los oficios más parecidos del historial.' };

  const ejemplos = parecidos.slice(0, 25).map((x, i) =>
    `${i + 1}. De: ${x.f.dependencia || x.f.remitente || '—'} | Asunto: ${String(x.f.descripcion || '').slice(0, 220)} → Área: ${x.f.turnado_a} | Instrucción: ${x.f.instruccion || '—'}`).join('\n');
  const ia = await geminiJSON(`Eres quien turna la correspondencia de la Coordinación Administrativa de SEBISO (Hidalgo). Con base en la EXPERIENCIA del historial (cómo se turnaron oficios parecidos), decide a qué área va el oficio nuevo y con qué instrucción.

Áreas válidas (usa exactamente uno de estos nombres): ${areas.join(', ')}.

QUÉ ATIENDE CADA ÁREA (decide por el TEMA del trámite, no por quién lo firma):
- R. Humanos: personal, nómina, plazas, altas y bajas, incidencias, vacaciones, licencias, prestaciones, servicio social, capacitación del personal.
- R. Materiales (DRM): bienes muebles e inmuebles, inventarios y resguardos, vehículos y combustible (lo atiende Víctor), mantenimiento de sedes e instalaciones, servicios generales, adquisiciones de bienes.
- R. Financieros (DRF): presupuesto, pagos, viáticos, requisiciones, comprobaciones, gestión financiera, cuenta pública, informes trimestrales financieros.
- Seguimiento de Auditorías: auditorías, observaciones, control interno, PTCI, administración de riesgos, acciones de mejora.
- Archivo: archivo de trámite, SICI, transparencia y solicitudes de información, todo lo del OIC.
- Informática: equipos de cómputo, sistemas, redes, correo, TIC.
- Coordinación Administrativa: asuntos del Coordinador que no son de una sola área.
CONTESTACIONES: si el oficio responde a una circular u oficio anterior, va al área que emitió ese documento (p. ej. contesta una circular de la DRM → R. Materiales), aunque el oficio mencione personas, enlaces o directorios.
OJO: R. Humanos es el área con más oficios en el historial; NO la elijas por ser la más común ni solo porque el oficio designe un enlace, mande un directorio o nombre a una persona: decide por el tema del trámite.${datos.responde_a ? `\nEste oficio hace referencia a: ${datos.responde_a}` : ''}
Instrucciones más usadas: Seguimiento, Revisión y Seguimiento, Atender, Conocimiento, Atención y Seguimiento, Revisar si se puede atender, Agendar. Usa la que corresponda según los ejemplos (puede ser otra si los ejemplos lo indican claramente).

OFICIO NUEVO:
De: ${datos.dependencia || '—'} (${datos.remitente || '—'})
Asunto: ${datos.descripcion || '—'}

PALABRAS DECISIVAS (en el historial casi siempre se turnan a la misma área; pesan MÁS que el tema general — p. ej. si el oficio trata del PTCI o Acciones de Mejora va a Seguimiento de Auditorías aunque mencione TIC):
${pistas.map(p => `- "${p.w}" → ${p.area} (${p.c} de ${p.n})`).join("\n") || "(ninguna)"}
REGLAS FIJAS: todo lo relacionado con SICI va SIEMPRE a Archivo (Archivo-Transparencia). Todo lo que tenga que ver con el OIC (Órgano Interno de Control) va SIEMPRE a Archivo, EXCEPTO combustible: todo lo de combustible (gasolina, vales, suministro, dotación) va SIEMPRE a R. Materiales, aunque lo pida el OIC; si el oficio menciona a Víctor junto con combustible o vehículos, es de R. Materiales.

OFICIOS PARECIDOS DEL HISTORIAL:
${ejemplos || '(no hay parecidos; decide por el asunto)'}

Devuelve SOLO JSON: {"area":"...","instruccion":"...","confianza":"alta|media|baja","razon":"1-2 líneas explicando en qué te basaste","alternativa":"otra área posible o cadena vacía"}`);
  if (ia && areas.includes(ia.area)) sugerencia = { ...sugerencia, ...ia };

  // Reglas fijas: mandan sobre el historial y la IA
  const todoTxt = normTxt(`${datos.descripcion} ${datos.remitente} ${datos.dependencia} ${datos.asunto || ''}`);
  const fija = REGLAS_AREA_FIJAS.find(r => r.re.test(todoTxt));
  const referida = fija ? null : await areaDeDocumentoReferido(datos, areas);
  const regla = fija || referida;
  if (regla && sugerencia.area !== regla.area) {
    sugerencia = { ...sugerencia, alternativa: sugerencia.area || '', area: regla.area, confianza: 'alta', razon: regla.razon };
  }

  return { sugerencia, parecidos };
}
/* Descarga un archivo de Drive a memoria (uso interno: análisis con IA). */
async function bajarDeDrive(fileId, reintento = false) {
  const token = await llaveDrive(reintento);
  if (!token) return null;
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${token}` } });
  if (r.status === 401 && !reintento) return bajarDeDrive(fileId, true);
  if (!r.ok) return null;
  return { buffer: Buffer.from(await r.arrayBuffer()), mimeType: (r.headers.get("content-type") || "").split(";")[0] };
}

/* Mismo análisis inteligente que el botón "Identificar Área e Instrucción":
   lee el documento escaneado del oficio y con eso sugiere con el historial. */
async function sugerirTurnoDeOficio(o) {
  let datos = o;
  const ruta = [o.ruta_doc1, o.ruta_doc3].find(r => /^https?:/i.test(r || ""));
  const id = ruta ? idArchivoDrive(ruta) : null;
  if (id) {
    try {
      const arch = await bajarDeDrive(id);
      if (arch && /^(image|application.pdf)/.test(arch.mimeType)) {
        const leido = await extraerDatosOficioDeImagen(arch.buffer.toString("base64"), arch.mimeType, "turno");
        datos = { ...o, ...Object.fromEntries(Object.entries(leido || {}).filter(([, v]) => v)) };
      }
    } catch (e) { console.warn(`⚠️  Lectura del oficio ${o.id} para sugerir turno:`, e.message); }
  }
  return sugerirTurnoDeTexto(datos);
}
/* Calcula y guarda la sugerencia de área/instrucción de un oficio por turnar. */
const SUGIRIENDO = new Map(); // id -> promesa (no se calcula dos veces el mismo oficio a la vez)
function sugerirYGuardar(o) {
  if (SUGIRIENDO.has(o.id)) return SUGIRIENDO.get(o.id);
  const p = (async () => {
    try {
      const { sugerencia } = await sugerirTurnoDeOficio(o);
      if (!sugerencia?.area) return null;
      await sql`UPDATE oficios SET area_sugerida = ${sugerencia.area.slice(0, 120)},
        instruccion_sugerida = ${String(sugerencia.instruccion || '').slice(0, 200) || null}
        WHERE id = ${o.id} AND (turnado_a IS NULL OR turnado_a = '')`;
      return sugerencia;
    } catch (e) { console.warn(`⚠️  Sugerencia de turno (oficio ${o.id}):`, e.message); return null; }
    finally { SUGIRIENDO.delete(o.id); }
  })();
  SUGIRIENDO.set(o.id, p);
  return p;
}
/* En segundo plano: los oficios por turnar recién registrados reciben su
   sugerencia antes de que alguien genere el PDF del Turno (así «Generar PDF»
   ya no espera a la IA). Uno a la vez para no saturar la cuota de Gemini.
   Se espera a que el documento esté en Drive (o 10 min) para leerlo completo. */
const SUGERENCIA_FALLIDA = new Set();
let precalculando = false;
async function precalcularSugerencias() {
  if (precalculando) return;
  precalculando = true;
  try {
    const filas = await sql`SELECT * FROM oficios
      WHERE estatus = 'por_turnar' AND (turnado_a IS NULL OR turnado_a = '') AND area_sugerida IS NULL
        AND created_at > NOW() - INTERVAL '30 days'
        AND (ruta_doc1 ~* '^https?:' OR ruta_doc3 ~* '^https?:' OR created_at < NOW() - INTERVAL '10 minutes')
      ORDER BY id DESC LIMIT 10`;
    for (const o of filas) {
      if (SUGERENCIA_FALLIDA.has(o.id)) continue;
      if (!(await sugerirYGuardar(o))) SUGERENCIA_FALLIDA.add(o.id);
    }
  } catch (e) { console.warn('⚠️  Precalcular sugerencias de turno:', e.message); }
  finally { precalculando = false; }
}
setInterval(precalcularSugerencias, 60 * 1000);

app.post('/api/oficios/sugerir-turno', verifyToken, onlyCoordOrAdmin, upload.array('imagen', 10), async (req, res) => {
  try {
    const [img, ...resto] = req.files || [];
    if (!img) return res.status(400).json({ mensaje: 'No se recibió ninguna foto.' });
    const extras = resto.map(h => ({ base64: h.buffer.toString('base64'), mimeType: h.mimetype }));
    let datos;
    try { datos = await extraerDatosOficioDeImagen(img.buffer.toString('base64'), img.mimetype, 'turno', extras); }
    catch { return res.status(502).json({ mensaje: 'No se pudo leer la foto. Intenta con una foto más clara.' }); }

    const { sugerencia, parecidos } = await sugerirTurnoDeTexto(datos);

    res.json({
      datos,
      sugerencia,
      parecidos: parecidos.slice(0, 5).map(({ f }) => ({ dependencia: f.dependencia, descripcion: String(f.descripcion || '').slice(0, 160), area: f.turnado_a, instruccion: f.instruccion })),
    });
  } catch (err) {
    manejarError(res, err, 'Error al identificar área e instrucción.');
  }
});
app.get('/api/turnos/existe/:numero', verifyToken, onlyCoordOrAdmin, async (req, res) => {
  try { res.json({ existente: await oficioConControl(soloDigitos(req.params.numero)) }); }
  catch (err) { manejarError(res, err, 'Error al revisar el número.'); }
});
app.post('/api/turnos/registrar', verifyToken, onlyCoordOrAdmin, upload.single('doc3'), async (req, res) => {
  try {
    const { f_sello, f_oficio, numero, remitente, dependencia, descripcion, turnado_a } = req.body;
    const n_control = soloDigitos(req.body.n_control);
    if (!n_control) return res.status(400).json({ mensaje: 'Falta el número de Turno (T-…).' });
    if (!f_oficio || !remitente?.trim()) return res.status(400).json({ mensaje: 'F. Oficio y Remitente son obligatorios.' });
    if (!req.file) return res.status(400).json({ mensaje: 'Falta la foto del Turno.' });
    const ya = await oficioConControl(n_control);
    if (ya) return res.status(409).json({ mensaje: `Ya existe un oficio con el N. de control ${ya.n_control}.`, existente: ya });

    const areaOrigen = req.user.area || 'Coordinación Administrativa';
    const marca = marcaPendiente();
    const [nuevo] = await sql`
      INSERT INTO oficios (
        n_control, f_sello, f_oficio, dias_entrega, numero, n_referencia, remitente, dependencia,
        f_registro, turnado_a, turnado_por, estatus, descripcion, ruta_doc3, doc3_subido_por, area_origen
      ) VALUES (
        ${n_control}, ${f_sello || null}, ${f_oficio}, 0, ${truncar(numero, 60) || null}, ${truncar(numero, 80) || null},
        ${truncar(remitente.trim(), 300)}, ${truncar(dependencia, 120) || null},
        ${new Date().toISOString().split('T')[0]}, ${truncar(turnado_a, 120) || null}, ${turnado_a ? req.user.username : null},
        'completado', ${descripcion || null}, ${marca}, ${req.user.username}, ${areaOrigen}
      ) RETURNING *`;
    console.log(`✅  Turno registrado por ${req.user.username}: N. Control ${n_control} → completado`);
    res.status(201).json(sanitizarOficio(nuevo));
    encolarSubidaDoc({ id: nuevo.id, slot: 'doc3', file: req.file, marca, carpeta: areaDeOficio(nuevo) });
  } catch (err) {
    manejarError(res, err, 'No se pudo registrar el Turno.');
  }
});

/* ══ RÚBRICA ══
   Historial de documentos para rúbrica. Se captura igual que el Registro
   Automático: foto → la IA lee los mismos datos de un oficio → la persona
   revisa → se guarda en la tabla «rubricas» con la foto como documento.
   La foto se sube a Drive en segundo plano (misma cola que los oficios) y
   se abre como los demás documentos: con un enlace de un solo uso, porque
   los archivos de Drive son privados. Solo C.A. / admin. */
const RUBRICAS_LISTA = sql`
  CREATE TABLE IF NOT EXISTS rubricas (
    id           SERIAL PRIMARY KEY,
    f_oficio     DATE,
    f_sello      DATE,
    numero       VARCHAR(60),
    remitente    VARCHAR(300) NOT NULL,
    dependencia  VARCHAR(120),
    descripcion  TEXT,
    ruta_doc     TEXT,
    creado_por   VARCHAR(80),
    area_origen  VARCHAR(120),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`.catch(err => console.error('⚠️  No se pudo asegurar la tabla rubricas:', err.message));

/* Estado del documento para la tabla, sin exponer la URL real de Drive */
function sanitizarRubrica(r) {
  const { ruta_doc, ...resto } = r;
  const pendiente = RE_PENDIENTE.exec(ruta_doc || '');
  let doc = 'sin';
  if (pendiente) doc = Date.now() - Number(pendiente[1]) > PENDIENTE_VIGENCIA_MS ? 'error' : 'subiendo';
  else if (RE_ERROR.test(ruta_doc || '')) doc = 'error';
  else if (ruta_doc) doc = 'listo';
  return { ...resto, doc };
}

/* No se permiten dos rúbricas con el mismo No. de Oficio. Se compara sin
   espacios y sin distinguir mayúsculas; "SN" (sin número) o vacío no cuentan. */
const claveNumero = (n) => String(n ?? '').replace(/\s+/g, '').toUpperCase();
async function rubricaConNumero(numero) {
  const clave = claveNumero(numero);
  if (!clave || clave === 'SN' || clave === 'S/N') return null;
  await RUBRICAS_LISTA;
  const [r] = await sql`SELECT id, numero, remitente, created_at, creado_por FROM rubricas
    WHERE upper(regexp_replace(coalesce(numero, ''), '\\s+', '', 'g')) = ${clave} ORDER BY id LIMIT 1`;
  return r || null;
}

app.get('/api/rubricas/existe', verifyToken, onlyGestionCompleta, async (req, res) => {
  try { res.json({ existente: await rubricaConNumero(req.query.numero) }); }
  catch (err) { manejarError(res, err, 'Error al revisar el número.'); }
});

app.post('/api/rubricas/leer', verifyToken, onlyGestionCompleta, upload.single('imagen'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ mensaje: 'No se recibió ninguna imagen.' });
    let datos = null, mensaje = null;
    try { datos = await extraerDatosOficioDeImagen(req.file.buffer.toString('base64'), req.file.mimetype, 'oficio'); }
    catch (e) { mensaje = 'No se pudo leer la foto con IA. Llena los datos a mano.'; }
    res.json({ datos: datos || {}, mensaje });
  } catch (err) {
    manejarError(res, err, 'Error al leer el documento.');
  }
});

app.post('/api/rubricas', verifyToken, onlyGestionCompleta, upload.single('documento'), async (req, res) => {
  try {
    await RUBRICAS_LISTA;
    const { f_oficio, f_sello, numero, remitente, dependencia, descripcion } = req.body;
    if (!f_oficio || !remitente?.trim()) return res.status(400).json({ mensaje: 'F. Oficio y Remitente son obligatorios.' });
    if (!req.file) return res.status(400).json({ mensaje: 'Falta la foto del documento.' });
    const ya = await rubricaConNumero(numero);
    if (ya) return res.status(409).json({ mensaje: `Ya existe una rúbrica con el No. de Oficio ${ya.numero}.`, existente: ya });
    const marca = marcaPendiente();
    const area = req.user.area || AREA_CON_GESTION_COMPLETA;
    const [nueva] = await sql`
      INSERT INTO rubricas (f_oficio, f_sello, numero, remitente, dependencia, descripcion, ruta_doc, creado_por, area_origen)
      VALUES (${f_oficio}, ${f_sello || null}, ${truncar(numero, 60) || null}, ${truncar(remitente.trim(), 300)},
              ${truncar(dependencia, 120) || null}, ${descripcion || null}, ${marca}, ${req.user.username}, ${area})
      RETURNING *`;
    console.log(`✅  Rúbrica ${nueva.id} registrada por ${req.user.username}`);
    res.status(201).json(sanitizarRubrica(nueva));
    encolarSubidaDoc({ id: nueva.id, slot: 'rubrica', file: req.file, marca, carpeta: area });
  } catch (err) {
    manejarError(res, err, 'No se pudo guardar la rúbrica.');
  }
});

app.get('/api/rubricas', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    await RUBRICAS_LISTA;
    const filas = await sql`SELECT * FROM rubricas ORDER BY created_at DESC, id DESC LIMIT 1000`;
    res.json(filas.map(sanitizarRubrica));
  } catch (err) {
    manejarError(res, err, 'No se pudo cargar el historial de rúbricas.');
  }
});

app.delete('/api/rubricas/:id', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const [borrada] = await sql`DELETE FROM rubricas WHERE id = ${req.params.id} RETURNING id`;
    if (!borrada) return res.status(404).json({ mensaje: 'No encontrado.' });
    console.log(`🗑️  Rúbrica ${borrada.id} eliminada por ${req.user.username}`);
    res.json({ ok: true });
  } catch (err) {
    manejarError(res, err, 'No se pudo eliminar la rúbrica.');
  }
});

/* Enlace de un solo uso (3 min) para abrir el documento de una rúbrica */
app.get('/api/rubricas/:id/doc-token', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const [r] = await sql`SELECT id, ruta_doc FROM rubricas WHERE id = ${req.params.id}`;
    if (!r) return res.status(404).json({ mensaje: 'No encontrado.' });
    const estado = sanitizarRubrica(r).doc;
    if (estado === 'subiendo') return res.status(409).json({ mensaje: 'El documento todavía se está subiendo. Vuelve a intentarlo en unos segundos.' });
    if (estado !== 'listo') return res.status(409).json({ mensaje: 'Este registro no tiene documento disponible.' });
    const token = jwt.sign({ propósito: 'rubrica', id: r.id }, process.env.JWT_SECRET, { expiresIn: '3m' });
    res.json({ url: `/api/rubricas-doc/${token}` });
  } catch (err) {
    manejarError(res, err, 'No se pudo generar el enlace del documento.');
  }
});

app.get('/api/rubricas-doc/:token', async (req, res) => {
  try {
    let payload;
    try { payload = jwt.verify(req.params.token, process.env.JWT_SECRET); }
    catch { return res.status(401).send('Enlace inválido o expirado.'); }
    if (payload?.propósito !== 'rubrica') return res.status(401).send('Enlace inválido.');
    const [r] = await sql`SELECT ruta_doc FROM rubricas WHERE id = ${payload.id}`;
    const ruta = r?.ruta_doc;
    if (!ruta || RE_PENDIENTE.test(ruta) || RE_ERROR.test(ruta)) return res.status(404).send('Documento no disponible.');
    const fileId = idArchivoDrive(ruta);
    if (fileId && await enviarDesdeDrive(res, fileId)) return;
    if (fileId) {
      try {
        const doc = await llamarAppsScript({ action: 'obtenerDocumento', fileId }, { intentos: 2, timeoutMs: 45000 });
        const nombre = String(doc.nombre || 'rubrica').replace(/["\r\n]/g, '');
        res.set('Content-Type', doc.mimeType || 'application/octet-stream');
        res.set('Content-Disposition', `inline; filename="${nombre.replace(/[^\x20-\x7E]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(nombre)}`);
        res.set('Cache-Control', 'private, no-store');
        return res.send(Buffer.from(doc.contenidoBase64, 'base64'));
      } catch (errDrive) {
        console.warn(`⚠️  No se pudo entregar la rúbrica desde Drive (${errDrive.message}); se redirige al enlace.`);
      }
    }
    return res.redirect(302, ruta);
  } catch (err) {
    manejarError(res, err, 'No se pudo abrir el documento.');
  }
});

/* ══ MI APP · ANÁLISIS DE DOCUMENTOS Y FIRMA ══
   Mi App (app personal, en Netlify) usa estas rutas con la misma sesión de
   Correspondencia. Rúbrica y Firma suben un documento y la IA devuelve un
   resumen, los errores de ortografía y el folio que trae impreso. En Firma,
   si el documento está bien, se busca su No. de Oficio, se guarda la Fecha de
   Firma y el PDF (columna ruta_firma) para verlo desde el Minutario. */
const ESQUEMA_FIRMA_LISTO = sql`ALTER TABLE no_oficio ADD COLUMN IF NOT EXISTS ruta_firma TEXT`
  .catch(err => console.error('⚠️  No se pudo asegurar la columna ruta_firma:', err.message));

const PROMPT_ANALISIS = `Eres un corrector de estilo profesional y asistente de una oficina de gobierno en México. Te doy un documento (normalmente un oficio, circular o tarjeta informativa; puede ser otro tipo). Léelo COMPLETO, página por página, y devuelve SOLO este JSON:

{
  "resumen": "UN resumen corto, de 1 o 2 frases (máximo 35 palabras), para explicarlo en voz alta al pasarlo a firma: a quién va y qué pide o informa, en lenguaje sencillo. NO reescribas el documento, NO enumeres sus partes ni copies párrafos. Ej.: 'Pide a Recursos Materiales los resguardos de los bienes del DIF para el contrato de comodato.'",
  "puntos": [],
  "tipo": "oficio | circular | tarjeta informativa | otro",
  "folio": "el folio completo de la línea 'Oficio No.' del encabezado, tal como viene impreso (ej. 'SEBISO/CA/INF/3059/2026'), o cadena vacía",
  "consecutivo": "solo los dígitos del número que va justo antes del año en ese folio (en 'SEBISO/CA/INF/3059/2026' es '3059'), o cadena vacía",
  "fecha": "fecha del documento en formato YYYY-MM-DD, o cadena vacía",
  "remitente": "nombre y cargo de quien firma, o cadena vacía",
  "destinatario": "nombre y cargo de a quién va dirigido, o cadena vacía",
  "asunto": "el asunto en una frase corta de 4 a 10 palabras, como se anotaría en un libro de registro",
  "urgencia": "rapida | normal. 'rapida' si el documento requiere firma y atención pronta: tiene un plazo o fecha límite dentro de 5 días hábiles o ya vencido (cuenta desde HOY), responde a una auditoría, al Órgano Interno de Control, a un requerimiento judicial o de una autoridad superior, o dice 'urgente', 'a la brevedad', 'de inmediato', 'improrrogable' o advierte sanciones. Si nada de eso aplica, 'normal'",
  "urgencia_motivo": "en una frase corta, por qué (ej. 'Vence el 10 de diciembre' o 'Responde a observación de auditoría' o 'Informativo, sin plazo')",
  "f_sello": "fecha del sello de recibido si hay uno visible, en formato YYYY-MM-DD, o cadena vacía",
  "dependencia": "la institución de la que proviene seguida del área o dirección de quien firma, separadas por coma (el área sale del cargo del firmante: 'Director de Gestión Institucional' → 'Dirección de Gestión Institucional'). Ej.: 'SEBISO, Secretaría de Bienestar e Inclusión Social'. Máximo 110 caracteres: usa siglas si no cabe",
  "descripcion_breve": "resumen breve del asunto en 2 o 3 líneas (máximo 300 caracteres), con los datos clave (qué envía o pide, cifras, municipios, programa)",
  "evento": {
    "titulo": "si el documento convoca o invita a algo (reunión, evento, mesa de trabajo, audiencia, capacitación, entrega, inauguración…): nombre corto y claro, ej. 'Reunión de seguimiento del programa PUTS'. Si no convoca a nada, cadena vacía",
    "fecha": "fecha EN QUE OCURRE el evento (no la fecha del oficio) en formato YYYY-MM-DD, o cadena vacía",
    "hora_inicio": "hora de inicio en formato 24 h HH:MM (ej. '10:00 hrs' → '10:00', '4:30 p.m.' → '16:30'), o cadena vacía",
    "hora_fin": "hora de término en HH:MM SOLO si el documento la dice expresamente, si no cadena vacía",
    "lugar": "lugar o sede completa (salón, edificio, dirección, o 'Videoconferencia' + liga), o cadena vacía",
    "categoria": "reunion | evento | audiencia | entrega | recordatorio",
    "detalle": "lo que hay que saber para asistir: quién convoca, orden del día, qué llevar, a quién se pide asistir"
  },
  "errores": [
    {
      "tipo": "ortografía | acentuación | puntuación | sintaxis | concordancia | redacción",
      "original": "el fragmento EXACTO como está escrito (palabra o frase corta)",
      "correccion": "cómo debe quedar ese mismo fragmento",
      "explicacion": "por qué, en una frase breve"
    }
  ]
}

Cómo revisar (esto es lo más importante; hazlo con el rigor de un corrector de la RAE):
- Revisa TODAS las oraciones del documento, incluidos encabezado, saludo, cuerpo, despedida, cargos y pie.
- ortografía y acentuación: letras equivocadas, tildes faltantes o sobrantes (incluye mayúsculas: «Óscar», «Índice»), «sólo»/«solo», «éste»/«este», «aún»/«aun», «porque»/«por qué», etc.
- puntuación: comas que separan sujeto y verbo, comas faltantes en incisos o vocativos, punto y coma, dos puntos, espacios dobles o antes de signos.
- sintaxis y concordancia: género, número, tiempos verbales, preposiciones («en base a» → «con base en», «de acuerdo a» → «de acuerdo con»), dequeísmo y queísmo, gerundios mal usados.
- redacción: repeticiones cercanas, frases ambiguas o demasiado largas, redundancias («volver a reiterar»), uso indebido de mayúsculas en cargos o meses, muletillas administrativas mal construidas. Propón la versión corregida del fragmento.
- No marques como error los nombres propios, siglas o nombres de instituciones bien escritos.
- No te limites a pocos errores: anota todos los que encuentres (hasta 40), del más grave al más leve. Si de verdad no hay, deja la lista vacía [].
- Nunca inventes datos del documento: si algo no aparece, cadena vacía.
- Devuelve ÚNICAMENTE el objeto JSON.`;

/* Evento detectado en el documento, listo para la Agenda. Si el documento no
   dice la hora de término, se pone una hora después del inicio. */
function normalizarEvento(e) {
  const s = (v) => (typeof v === 'string' ? v.trim() : '');
  const hora = (v) => {
    const m = /^(\d{1,2})[:.](\d{2})/.exec(s(v));
    if (!m || +m[1] > 23 || +m[2] > 59) return '';
    return `${m[1].padStart(2, '0')}:${m[2]}`;
  };
  const ev = e && typeof e === 'object' ? e : {};
  const hi = hora(ev.hora_inicio);
  let hf = hora(ev.hora_fin);
  if (hi && (!hf || hf <= hi)) {
    const [h, m] = hi.split(':').map(Number);
    hf = h >= 23 ? '23:59' : `${String(h + 1).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  const cats = ['reunion', 'evento', 'audiencia', 'entrega', 'recordatorio'];
  const cat = s(ev.categoria).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return {
    titulo: s(ev.titulo).slice(0, 200),
    fecha: /^\d{4}-\d{2}-\d{2}$/.test(s(ev.fecha)) ? s(ev.fecha) : '',
    hora_inicio: hi, hora_fin: hi ? hf : '',
    hora_fin_del_documento: !!hora(ev.hora_fin),
    lugar: s(ev.lugar).slice(0, 200),
    categoria: cats.includes(cat) ? cat : 'reunion',
    detalle: s(ev.detalle).slice(0, 2000),
  };
}

async function analizarDocumentoConIA(base64, mimeType) {
  const CUENTAS = clavesGemini().filter(Boolean);
  if (!CUENTAS.length) throw new Error('El servidor no tiene configurada la IA.');
  const s = (v) => (typeof v === 'string' ? v.trim() : '');

  async function intentar(modelo, key, ms, completo) {
    const controller = new AbortController();
    const limite = setTimeout(() => controller.abort(), ms);
    const inicio = Date.now();
    try {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent?key=${key}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: PROMPT_ANALISIS + '\n\nHOY es ' + new Date().toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }) + '.' }, { inline_data: { mime_type: mimeType, data: base64 } }] }],
          generationConfig: { maxOutputTokens: 16384, temperature: 0.2, responseMimeType: 'application/json' },
        }),
      });
      const data = await resp.json();
      const texto = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
      if (!texto) throw new Error(`sin texto (HTTP ${resp.status}, ${data?.candidates?.[0]?.finishReason || data?.error?.status || ''})`);
      const p = JSON.parse(texto);
      // Una respuesta «vacía» (sin resumen o sin ningún dato del documento) no gana la carrera:
      // se descarta para que conteste el otro modelo.
      const conDatos = [p.folio, p.fecha, p.remitente, p.destinatario].some(v => typeof v === 'string' && v.trim());
      if (!s(p.resumen) || (!conDatos && !(Array.isArray(p.puntos) && p.puntos.length))) throw new Error('respuesta sin datos');
      console.log(`🧠  Análisis con ${modelo} en ${Math.round((Date.now() - inicio) / 1000)} s`);
      return {
        modelo, revisionCompleta: completo,
        resumen: s(p.resumen), tipo: s(p.tipo), folio: s(p.folio), fecha: s(p.fecha),
        remitente: s(p.remitente), destinatario: s(p.destinatario), asunto: s(p.asunto),
        urgencia: /r[aá]pida|urgente/i.test(s(p.urgencia)) ? 'rapida' : 'normal', urgencia_motivo: s(p.urgencia_motivo).slice(0, 200),
        f_sello: /^\d{4}-\d{2}-\d{2}$/.test(s(p.f_sello)) ? s(p.f_sello) : '',
        dependencia: s(p.dependencia).slice(0, 120), descripcion_breve: s(p.descripcion_breve).slice(0, 600),
        puntos: (Array.isArray(p.puntos) ? p.puntos : []).map(s).filter(Boolean).slice(0, 12),
        evento: normalizarEvento(p.evento),
        // El No. de Oficio es el número antes del año en el folio (SEBISO/CA/INF/3059/2026 → 3059);
        // se toma del folio directamente y solo si no se puede, del que dio la IA.
        // Sin «…/año» en el folio NO hay No. de Oficio (p. ej. una Nota «0166»): no se adivina.
        consecutivo: (s(p.folio).match(/(\d+)\s*\/\s*(?:19|20)\d{2}\s*$/) || [])[1] || '',
        errores: (Array.isArray(p.errores) ? p.errores : [])
          .map(e => ({ tipo: s(e?.tipo).toLowerCase(), original: s(e?.original), correccion: s(e?.correccion), explicacion: s(e?.explicacion) }))
          .filter(e => e.original && e.correccion && e.original !== e.correccion).slice(0, 40),
      };
    } catch (err) {
      console.warn(`⚠️  Análisis (${modelo}) falló: ${err.name === 'AbortError' ? 'tardó demasiado' : err.message}`);
      throw err;
    } finally {
      clearTimeout(limite);
    }
  }

  // 1) Los dos modelos completos a la vez (con cuentas distintas si las hay): gana el primero.
  const COMPLETOS = ['gemini-3.6-flash', 'gemini-3-flash-preview'];
  for (let ronda = 0; ronda < CUENTAS.length; ronda++) {
    try {
      return await Promise.any(COMPLETOS.map((m, i) => intentar(m, CUENTAS[(ronda + i) % CUENTAS.length], 150000, true)));
    } catch { /* ambos fallaron con estas cuentas: siguiente ronda */ }
  }
  // 2) Respaldo: modelos ligeros (revisión rápida).
  for (const key of CUENTAS) {
    for (const m of ['gemini-3.1-flash-lite', 'gemini-flash-lite-latest']) {
      try { return await intentar(m, key, 60000, false); } catch { /* siguiente */ }
    }
  }
  throw new Error('La IA no pudo analizar el documento. Intenta de nuevo en un momento.');
}

/* ══ ¿A qué registro del Minutario corresponde el documento? ══
   El No. de Oficio es un consecutivo único, pero el folio impreso casi nunca
   está capturado y a veces el documento trae un número viejo (borrador). Por
   eso no basta con el número: se juntan candidatos (mismo número, mismo folio,
   o registros cercanos en fecha dirigidos a la misma persona) y se califican
   por número, destinatario, asunto y fecha. El mejor se propone como el que
   corresponde, con las razones a la vista. */
const VACIAS_FIRMA = new Set(('de del la las los el en y a al para por con sin sobre que se su sus un una uno ' +
  'lic licenciado licenciada mtro mtra maestro maestra dr dra ing arq cp lae c ' +
  'director directora general subdirector subdirectora jefe jefa coordinador coordinadora secretario secretaria ' +
  'titular encargado encargada departamento direccion unidad area oficio sebiso remito solicito envio informo').split(' '));
function clavesFirma(texto) {
  return new Set(String(texto || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9ñ]+/).filter(w => w.length >= 3 && !VACIAS_FIRMA.has(w)));
}
function parecidoFirma(a, b) {            // proporción de palabras de «a» que aparecen en «b»
  const A = clavesFirma(a), B = clavesFirma(b);
  if (!A.size || !B.size) return 0;
  let n = 0; A.forEach(w => { if (B.has(w)) n++; });
  return n / Math.sqrt(A.size * B.size);   // una sola palabra en común con un asunto corto no basta
}
const diasEntreFirma = (a, b) => Math.abs((new Date(a) - new Date(b)) / 86400000);

async function buscarNoOficioParaFirma({ folio = '', consecutivo = '', destinatario = '', asunto = '', resumen = '', fecha = '' }) {
  await ESQUEMA_FIRMA_LISTO;
  // Solo un folio con «…/año» identifica un oficio; un número suelto no basta
  const f = /\d+\s*\/\s*(?:19|20)\d{2}\s*$/.test(String(folio).trim()) ? String(folio).trim().slice(0, 400) : '';
  const n = String(consecutivo).replace(/\D/g, '').slice(0, 10);
  const fechaDoc = /^\d{4}-\d{2}-\d{2}$/.test(fecha) ? fecha : null;
  const nombres = [...clavesFirma(String(destinatario).split(',')[0])].slice(0, 4);
  if (!f && !n && !nombres.length) return [];
  const patronFolio = f ? `%${f.replace(/\s+/g, '').replace(/[\\%_]/g, m => '\\' + m)}%` : null;
  const patronNombre = nombres.length ? `(${nombres.join('|')})` : null;
  const filas = await sql`
    SELECT id, no_oficio, folio, fecha, a_quien_se_dirige, asunto, area_solicitante, fecha_firma, ruta_firma
    FROM no_oficio
    WHERE (${patronFolio}::text IS NOT NULL AND replace(coalesce(folio, ''), ' ', '') ILIKE ${patronFolio})
       OR (${n || null}::text IS NOT NULL AND
           CAST(NULLIF(regexp_replace(no_oficio, '[^0-9].*$', ''), '') AS INTEGER) = ${n ? Number(n) : null}::int)
       OR (${patronNombre}::text IS NOT NULL
           AND translate(lower(coalesce(a_quien_se_dirige, '')), 'áéíóúüñ', 'aeiouun') ~ ${patronNombre}
           AND fecha BETWEEN COALESCE(${fechaDoc}::date, CURRENT_DATE) - 45 AND COALESCE(${fechaDoc}::date, CURRENT_DATE) + 20)
    ORDER BY fecha DESC NULLS LAST, id DESC
    LIMIT 150`;

  const califica = (r) => {
    const razones = [];
    let p = 0;
    const numero = String(r.no_oficio || '').replace(/\D.*$/, '');
    if (n && numero && Number(numero) === Number(n)) { p += 45; razones.push('número'); }
    if (f && r.folio && r.folio.replace(/\s+/g, '').toUpperCase().includes(f.replace(/\s+/g, '').toUpperCase())) { p += 45; razones.push('folio'); }
    // Destinatario: qué parte del NOMBRE del documento aparece en el registro (el cargo no cuenta)
    const nombreDoc = clavesFirma(String(destinatario).split(',')[0]), dest = clavesFirma(r.a_quien_se_dirige);
    let enComun = 0; nombreDoc.forEach(w => { if (dest.has(w)) enComun++; });
    const pd = nombreDoc.size ? enComun / nombreDoc.size : 0;
    if (pd >= 0.5) { p += 25 * pd; razones.push('destinatario'); }
    const pa = Math.max(parecidoFirma(asunto, r.asunto), 0.8 * parecidoFirma(r.asunto, resumen));
    if (pa >= 0.34) { p += 25 * Math.min(1, pa); razones.push('asunto'); }
    if (fechaDoc && r.fecha) {
      const d = diasEntreFirma(fechaDoc, r.fecha);
      if (d <= 1) { p += 12; razones.push('fecha'); }
      else if (d <= 7) { p += 7; razones.push('fecha cercana'); }
      else if (d > 60) p -= 15;
    }
    if (r.fecha_firma) p -= 6;     // ya firmado: menos probable que sea este
    return { p: Math.round(p), razones };
  };

  const lista = filas.map(({ ruta_firma, ...r }) => {
    const { p, razones } = califica(r);
    return { ...r, firma_pdf: !!ruta_firma && !RE_ERROR.test(ruta_firma), puntos: p, razones };
  }).filter(r => r.puntos > 10 || r.razones.includes("número")).sort((a, b) => b.puntos - a.puntos);
  // Se propone solo si es claro: buena calificación y bien separado del segundo
  // El número del «Oficio No.» manda: si existe ese No. de Oficio en el Minutario, es ese
  // (aunque el asunto capturado no se parezca). El contenido solo decide cuando no hay número.
  const porNumero = lista.filter(r => r.razones.includes('número') || r.razones.includes('folio'));
  if (porNumero.length) {
    porNumero[0].sugerido = true;
    return [porNumero[0]];   // el número antes del año decide: solo puede ser ese
  }
  if (lista[0] && lista[0].puntos >= 40 && (!lista[1] || lista[0].puntos - lista[1].puntos >= 12)) lista[0].sugerido = true;
  lista.splice(5);
  return lista;
}

/* ══ MI APP · HISTORIAL (control interno personal) ══
   Cada documento que se analiza en Rúbrica o Firma queda aquí, por usuario.
   Al registrar la firma se le agrega el No. de Oficio y a quién se le entrega
   (solicitante / área del Minutario); la persona lo marca como Entregado. */
const HISTORIAL_LISTO = sql`
  CREATE TABLE IF NOT EXISTS mi_app_historial (
    id            SERIAL PRIMARY KEY,
    usuario       VARCHAR(80) NOT NULL,
    tipo          VARCHAR(10) NOT NULL,
    archivo       VARCHAR(200),
    folio         VARCHAR(400),
    asunto        TEXT,
    remitente     VARCHAR(300),
    errores       INTEGER NOT NULL DEFAULT 0,
    no_oficio_id  INTEGER,
    no_oficio     VARCHAR(60),
    entregar_a    VARCHAR(300),
    fecha_firma   DATE,
    entregado_en  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`
  .then(() => sql`ALTER TABLE mi_app_historial ADD COLUMN IF NOT EXISTS ruta_doc TEXT, ADD COLUMN IF NOT EXISTS integrado_en TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS resumen TEXT, ADD COLUMN IF NOT EXISTS destinatario VARCHAR(300), ADD COLUMN IF NOT EXISTS fecha_doc DATE, ADD COLUMN IF NOT EXISTS correcciones JSONB, ADD COLUMN IF NOT EXISTS urgencia VARCHAR(10), ADD COLUMN IF NOT EXISTS urgencia_motivo VARCHAR(200)`)
  .catch(err => console.error('⚠️  No se pudo asegurar la tabla mi_app_historial:', err.message));

async function guardarEnHistorial(usuario, tipo, archivo, a) {
  if (tipo === 'agenda') return null;
  try {
    await HISTORIAL_LISTO;
    const [h] = await sql`
      INSERT INTO mi_app_historial (usuario, tipo, archivo, folio, asunto, remitente, errores, resumen, destinatario, fecha_doc, correcciones, urgencia, urgencia_motivo)
      VALUES (${usuario}, ${tipo === 'rubrica' ? 'rubrica' : 'firma'}, ${truncar(archivo, 200) || null}, ${truncar(a.folio, 400) || null},
              ${a.asunto || a.resumen?.slice(0, 200) || null}, ${truncar(a.remitente, 300) || null}, ${a.errores?.length || 0},
              ${a.resumen || null}, ${truncar(a.destinatario, 300) || null}, ${/^\d{4}-\d{2}-\d{2}$/.test(a.fecha || '') ? a.fecha : null},
              ${JSON.stringify(a.errores || [])}::jsonb, ${a.urgencia || null}, ${a.urgencia_motivo || null})
      RETURNING id`;
    return h.id;
  } catch (err) {
    console.error('⚠️  No se pudo guardar en el historial de Mi App:', err.message);
    return null;
  }
}

app.get('/api/mi-app/historial', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    await HISTORIAL_LISTO;
    const entregados = req.query.estado === 'entregado';
    const filas = await sql`
      SELECT * FROM mi_app_historial
      WHERE usuario = ${req.user.username} AND (entregado_en IS NOT NULL) = ${entregados}
      ORDER BY COALESCE(entregado_en, created_at) DESC
      LIMIT 300`;
    const [{ pendientes, entregados: hechos }] = await sql`
      SELECT count(*) FILTER (WHERE entregado_en IS NULL)::int AS pendientes,
             count(*) FILTER (WHERE entregado_en IS NOT NULL)::int AS entregados
      FROM mi_app_historial WHERE usuario = ${req.user.username}`;
    const estadoPdf = (r) => { const p = RE_PENDIENTE.exec(r || ''); return !r ? 'sin' : p ? (Date.now() - Number(p[1]) > PENDIENTE_VIGENCIA_MS ? 'error' : 'subiendo') : RE_ERROR.test(r) ? 'error' : 'listo'; };
    res.json({ items: filas.map(({ ruta_doc, ...r }) => ({ ...r, pdf: estadoPdf(ruta_doc) })), pendientes, entregados: hechos });
  } catch (err) {
    manejarError(res, err, 'No se pudo cargar el historial.');
  }
});

/* Eliminar un registro del historial personal (no toca el Minutario) */
app.delete('/api/mi-app/historial/:id', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    await HISTORIAL_LISTO;
    const [h] = await sql`DELETE FROM mi_app_historial WHERE id = ${req.params.id} AND usuario = ${req.user.username} RETURNING id`;
    if (!h) return res.status(404).json({ mensaje: 'No encontrado.' });
    res.json({ ok: true });
  } catch (err) {
    manejarError(res, err, 'No se pudo eliminar del historial.');
  }
});

app.put('/api/mi-app/historial/:id', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    await HISTORIAL_LISTO;
    const entregado = req.body?.entregado === true;
    const [h] = await sql`
      UPDATE mi_app_historial SET entregado_en = ${entregado ? new Date().toISOString() : null}
      WHERE id = ${req.params.id} AND usuario = ${req.user.username} RETURNING *`;
    if (!h) return res.status(404).json({ mensaje: 'No encontrado.' });
    res.json(h);
  } catch (err) {
    manejarError(res, err, 'No se pudo actualizar el historial.');
  }
});

/* El análisis tarda de 30 s a 2 min: corre en segundo plano y Mi App pregunta
   cada pocos segundos (así ninguna petición queda abierta tanto tiempo que el
   proxy de Render la corte). Los trabajos viven en memoria 30 minutos. */
const TRABAJOS_ANALISIS = new Map();
app.post('/api/mi-app/analizar', verifyToken, onlyGestionCompleta, upload.single('documento'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ mensaje: 'No se recibió ningún documento.' });
    if (req.file.size > 18 * 1024 * 1024) return res.status(400).json({ mensaje: 'El documento pesa más de 18 MB; la IA no puede leerlo.' });
    const id = randomUUID();
    const trabajo = { usuario: req.user.username, estado: 'trabajando', creado: Date.now() };
    TRABAJOS_ANALISIS.set(id, trabajo);
    res.status(202).json({ trabajo: id });
    const { username } = req.user, tipo = req.body?.tipo, archivo = req.file.originalname;
    const base64 = req.file.buffer.toString('base64'), mime = req.file.mimetype || 'application/pdf';
    (async () => {
      try {
        const analisis = await analizarDocumentoConIA(base64, mime);
        const candidatos = await buscarNoOficioParaFirma(analisis);
        // «Subir de nuevo» desde el detalle del Historial: se actualiza ESA tarjeta (no se crea otra)
        const reId = parseInt(req.body?.historial_id, 10) || null;
        let historial_id = null;
        if (reId) {
          await HISTORIAL_LISTO;
          const [act] = await sql`UPDATE mi_app_historial SET correcciones = ${JSON.stringify(analisis.errores || [])}::jsonb,
                 urgencia = ${analisis.urgencia || null}, urgencia_motivo = ${analisis.urgencia_motivo || null},
                 errores = ${analisis.errores?.length || 0}, resumen = COALESCE(${analisis.resumen || null}, resumen),
                 destinatario = COALESCE(destinatario, ${truncar(analisis.destinatario, 300) || null}),
                 fecha_doc = COALESCE(fecha_doc, ${/^\d{4}-\d{2}-\d{2}$/.test(analisis.fecha || '') ? analisis.fecha : null})
            WHERE id = ${reId} AND usuario = ${username} RETURNING id`;
          historial_id = act?.id || null;
        } else {
          historial_id = await guardarEnHistorial(username, tipo, archivo, analisis);
        }
        Object.assign(trabajo, { estado: 'listo', resultado: { analisis, candidatos, historial_id } });
      } catch (err) {
        console.error('⚠️  Análisis de Mi App falló:', err.message);
        Object.assign(trabajo, { estado: 'error', mensaje: /IA/.test(err.message) ? err.message : 'No se pudo analizar el documento.' });
      }
    })();
    for (const [k, t] of TRABAJOS_ANALISIS) if (Date.now() - t.creado > 30 * 60 * 1000) TRABAJOS_ANALISIS.delete(k);
  } catch (err) {
    manejarError(res, err, 'No se pudo analizar el documento.');
  }
});

app.get('/api/mi-app/analizar/:id', verifyToken, onlyGestionCompleta, (req, res) => {
  const t = TRABAJOS_ANALISIS.get(req.params.id);
  if (!t || t.usuario !== req.user.username) return res.status(404).json({ mensaje: 'El análisis ya no existe; vuelve a subir el documento.' });
  if (t.estado === 'trabajando') return res.json({ estado: 'trabajando', segundos: Math.round((Date.now() - t.creado) / 1000) });
  if (t.estado === 'error') return res.status(502).json({ mensaje: t.mensaje });
  res.json({ estado: 'listo', ...t.resultado });
});

app.get('/api/mi-app/no-oficio', verifyToken, onlyGestionCompleta, async (req, res) => {
  try { res.json({ candidatos: await buscarNoOficioParaFirma({ folio: req.query.folio, consecutivo: req.query.numero, destinatario: req.query.destinatario || '', asunto: req.query.asunto || '', fecha: req.query.fecha || '' }) }); }
  catch (err) { manejarError(res, err, 'No se pudo buscar el No. de Oficio.'); }
});

/* Registra la firma: Fecha de Firma + PDF (subida a Drive en segundo plano) */
/* Firma: guarda oficio, fecha de firma y PDF en el HISTORIAL. El Minutario no
   se toca hasta que la persona marca «Integrado» (ver /integrar más abajo). */
app.post('/api/mi-app/firma', verifyToken, onlyGestionCompleta, upload.single('documento'), async (req, res) => {
  try {
    await ESQUEMA_FIRMA_LISTO; await HISTORIAL_LISTO;
    const { id, fecha_firma } = req.body;
    let historialId = parseInt(req.body.historial_id, 10) || null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha_firma || '')) return res.status(400).json({ mensaje: 'Falta la fecha de firma.' });
    if (!req.file) return res.status(400).json({ mensaje: 'Falta el PDF.' });
    // Sin No. de Oficio (id vacío o 0): documento propio, se queda SOLO en el historial
    const sinOficio = !parseInt(id, 10);
    let o = { id: null, no_oficio: null, solicitante: null, area_solicitante: null, asunto: null };
    if (!sinOficio) {
      [o] = await sql`SELECT id, no_oficio, area_solicitante, solicitante, asunto FROM no_oficio WHERE id = ${id}`;
      if (!o) return res.status(404).json({ mensaje: 'Ese No. de Oficio ya no existe.' });
    }
    if (!historialId) {
      const [n] = await sql`INSERT INTO mi_app_historial (usuario, tipo, archivo, asunto) VALUES (${req.user.username}, 'firma', ${truncar(req.file.originalname, 200)}, ${o.asunto}) RETURNING id`;
      historialId = n.id;
    }
    const marca = marcaPendiente();
    const entregarA = sinOficio
      ? (await sql`SELECT entregar_a, remitente FROM mi_app_historial WHERE id = ${historialId}`.then(([x]) => x?.entregar_a || x?.remitente || null))
      : ([o.solicitante, o.area_solicitante].filter(Boolean).join(' · ') || null);
    const [h] = await sql`
      UPDATE mi_app_historial SET no_oficio_id = ${o.id}, no_oficio = ${o.no_oficio}, entregar_a = ${truncar(entregarA, 300)},
             fecha_firma = ${fecha_firma}, ruta_doc = ${marca}, integrado_en = NULL
      WHERE id = ${historialId} AND usuario = ${req.user.username} RETURNING id`;
    if (!h) return res.status(404).json({ mensaje: 'No encontré el registro en tu historial.' });
    console.log(`✍️  Firma guardada por ${req.user.username}: ${sinOficio ? "sin No. de Oficio (solo historial)" : "No. de Oficio " + o.no_oficio + " (sin integrar)"} (${fecha_firma})`);
    res.json({ ok: true, no_oficio: o.no_oficio, historial_id: h.id });
    encolarSubidaDoc({ id: h.id, slot: 'historial', file: req.file, marca, carpeta: AREA_CON_GESTION_COMPLETA });
  } catch (err) {
    manejarError(res, err, 'No se pudo guardar la firma.');
  }
});

/* «Integrado»: ahora sí pasa al Minutario la Fecha de Firma y el PDF (Ver PDF firmado) */
app.post('/api/mi-app/historial/:id/integrar', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    await ESQUEMA_FIRMA_LISTO; await HISTORIAL_LISTO;
    const [h] = await sql`SELECT * FROM mi_app_historial WHERE id = ${req.params.id} AND usuario = ${req.user.username}`;
    if (!h) return res.status(404).json({ mensaje: 'No encontrado.' });
    if (!h.no_oficio_id || !h.fecha_firma) return res.status(400).json({ mensaje: 'Primero registra la firma (oficio y fecha) desde Firma.' });
    const p = RE_PENDIENTE.exec(h.ruta_doc || '');
    if (p && Date.now() - Number(p[1]) < PENDIENTE_VIGENCIA_MS) return res.status(409).json({ mensaje: 'El PDF todavía se está subiendo. Intenta en unos segundos.' });
    if (!h.ruta_doc || p || RE_ERROR.test(h.ruta_doc)) return res.status(409).json({ mensaje: 'El PDF no se pudo guardar. Vuelve a subirlo desde Firma.' });
    const [o] = await sql`UPDATE no_oficio SET fecha_firma = ${h.fecha_firma}, ruta_firma = ${h.ruta_doc}, updated_at = NOW()
      WHERE id = ${h.no_oficio_id} RETURNING no_oficio`;
    if (!o) return res.status(404).json({ mensaje: 'Ese No. de Oficio ya no existe en el Minutario.' });
    const [act] = await sql`UPDATE mi_app_historial SET integrado_en = NOW() WHERE id = ${h.id} RETURNING *`;
    console.log(`✅  Integrado al Minutario por ${req.user.username}: No. de Oficio ${o.no_oficio}`);
    res.json(act);
  } catch (err) {
    manejarError(res, err, 'No se pudo integrar al Minutario.');
  }
});

/* Enlace de un solo uso (3 min) para ver el PDF firmado desde el Minutario */
app.get('/api/no-oficio/:id/firma-token', verifyToken, gestionOMinutarioArea, async (req, res) => {
  try {
    await ESQUEMA_FIRMA_LISTO;
    const [r] = await sql`SELECT id, ruta_firma, area_solicitante FROM no_oficio WHERE id = ${req.params.id}`;
    if (!r) return res.status(404).json({ mensaje: 'No encontrado.' });
    if (req.areaPatron && !coincideAreaMinutario(r.area_solicitante, req.areaPatron)) return res.status(403).json({ mensaje: 'Sin acceso.' });
    const p = RE_PENDIENTE.exec(r.ruta_firma || '');
    if (p && Date.now() - Number(p[1]) < PENDIENTE_VIGENCIA_MS) return res.status(409).json({ mensaje: 'El PDF todavía se está subiendo. Vuelve a intentarlo en unos segundos.' });
    if (!r.ruta_firma || p || RE_ERROR.test(r.ruta_firma)) return res.status(409).json({ mensaje: 'Este oficio no tiene PDF firmado disponible.' });
    const token = jwt.sign({ propósito: 'firma', id: r.id }, process.env.JWT_SECRET, { expiresIn: '3m' });
    res.json({ url: `/api/firma-doc/${token}` });
  } catch (err) {
    manejarError(res, err, 'No se pudo generar el enlace del PDF.');
  }
});

app.get('/api/firma-doc/:token', async (req, res) => {
  try {
    let payload;
    try { payload = jwt.verify(req.params.token, process.env.JWT_SECRET); }
    catch { return res.status(401).send('Enlace inválido o expirado.'); }
    if (payload?.propósito !== 'firma') return res.status(401).send('Enlace inválido.');
    const [r] = await sql`SELECT ruta_firma FROM no_oficio WHERE id = ${payload.id}`;
    const ruta = r?.ruta_firma;
    if (!ruta || RE_PENDIENTE.test(ruta) || RE_ERROR.test(ruta)) return res.status(404).send('Documento no disponible.');
    const fileId = idArchivoDrive(ruta);
    if (fileId && await enviarDesdeDrive(res, fileId)) return;
    if (fileId) {
      try {
        const doc = await llamarAppsScript({ action: 'obtenerDocumento', fileId }, { intentos: 2, timeoutMs: 45000 });
        const nombre = String(doc.nombre || 'oficio-firmado.pdf').replace(/["\r\n]/g, '');
        res.set('Content-Type', doc.mimeType || 'application/pdf');
        res.set('Content-Disposition', `inline; filename="${nombre.replace(/[^\x20-\x7E]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(nombre)}`);
        res.set('Cache-Control', 'private, no-store');
        return res.send(Buffer.from(doc.contenidoBase64, 'base64'));
      } catch (errDrive) {
        console.warn(`⚠️  No se pudo entregar el PDF firmado desde Drive (${errDrive.message}); se redirige al enlace.`);
      }
    }
    return res.redirect(302, ruta);
  } catch (err) {
    manejarError(res, err, 'No se pudo abrir el documento.');
  }
});

app.get('/api/oficios/resumen', verifyToken, async (req, res) => {
  try {
    const { rol, area } = req.user;
    const general = rol === 'admin' || area === AREA_CON_GESTION_COMPLETA;
    if (!general && !area) return res.status(403).json({ mensaje: 'Sin área asignada.' });
    const filas = general
      ? await sql`SELECT COALESCE(NULLIF(turnado_a, ''), 'Sin turnar') AS area, estatus, count(*)::int AS n FROM oficios GROUP BY 1, 2`
      : await sql`SELECT turnado_a AS area, estatus, count(*)::int AS n FROM oficios WHERE turnado_a = ${area} GROUP BY 1, 2`;
    const vacio = () => ({ total: 0, por_turnar: 0, turnado: 0, sub_turnado: 0, atendido: 0, completado: 0, rechazado: 0 });
    const totales = vacio();
    const porArea = {};
    for (const f of filas) {
      const a = (porArea[f.area] ||= vacio());
      for (const o of [totales, a]) { o.total += f.n; if (f.estatus in o) o[f.estatus] += f.n; }
    }
    /* Por persona: lo que tiene cada usuario del área (pendientes = subturnados o por corregir).
       Los oficios «turnados» al área que aún no se subturnan los tiene el titular del área. */
    const areaF = general ? null : area;
    const [usuarios, titulares, sinSub] = await Promise.all([
      sql`SELECT u.area, u.username AS nombre,
                 COUNT(o.id) FILTER (WHERE o.estatus IN ('sub_turnado','rechazado'))::int AS pendientes,
                 COUNT(o.id) FILTER (WHERE o.estatus IN ('atendido','completado'))::int AS atendidos
          FROM usuarios u LEFT JOIN oficios o ON o.usuario_asignado_id = u.id AND o.turnado_a = u.area
          WHERE u.rol = 'usuario_area' AND u.activo AND (${areaF}::text IS NULL OR u.area = ${areaF})
          GROUP BY u.area, u.username`,
      sql`SELECT area, string_agg(username, ' / ' ORDER BY username) AS nombre
          FROM usuarios WHERE rol = 'area' AND activo AND (${areaF}::text IS NULL OR area = ${areaF})
          GROUP BY area`,
      sql`SELECT turnado_a AS area, count(*)::int AS n FROM oficios
          WHERE estatus = 'turnado' AND usuario_asignado_id IS NULL AND turnado_a IS NOT NULL AND turnado_a <> ''
            AND (${areaF}::text IS NULL OR turnado_a = ${areaF})
          GROUP BY turnado_a`,
    ]);
    const personas = [
      ...titulares.map(t => ({ area: t.area, nombre: 'Encargados de Correspondencia del Área', titular: true,
        pendientes: (sinSub.find(s => s.area === t.area) || {}).n || 0, atendidos: 0 })),
      ...sinSub.filter(s => !titulares.some(t => t.area === s.area))
        .map(s => ({ area: s.area, nombre: 'Encargados de Correspondencia del Área', titular: true, pendientes: s.n, atendidos: 0 })),
      ...usuarios.map(u => ({ ...u, titular: false })),
    ];
    res.json({
      general,
      area: general ? 'Todas las áreas' : area,
      totales,
      personas,
      areas: general ? Object.entries(porArea).map(([nombre, v]) => ({ nombre, ...v })).sort((x, y) => y.total - x.total) : [],
      actualizado: new Date().toISOString(),
    });
  } catch (err) {
    manejarError(res, err, 'Error al obtener el resumen de oficios.');
  }
});

app.get('/api/oficios', verifyToken, async (req, res) => {
  try {
    const { estatus, origen } = req.query;
    const { rol, area, id } = req.user;
    let rows;

    const generacion = GENERACION_OFICIOS;
    const claveCache = [rol, area, id, estatus ?? '', origen ?? ''].join('|');
    const enCache = CACHE_OFICIOS.get(claveCache);
    if (enCache && enCache.exp > Date.now()) return res.json(enCache.rows.map(sanitizarOficio));

    if (rol === 'admin') {
      rows = estatus && estatus !== 'todos'
        ? await sql`
            SELECT *,
              CASE WHEN estatus IN ('turnado','por_turnar','sub_turnado')
                THEN GREATEST(0, EXTRACT(DAY FROM NOW() - created_at)::int)
                ELSE NULL END AS dias_transcurridos
            FROM oficios WHERE estatus = ${estatus} ORDER BY CAST(NULLIF(regexp_replace(n_control, '[^0-9]', '', 'g'), '') AS BIGINT) DESC NULLS LAST, created_at DESC`
        : await sql`
            SELECT *,
              CASE WHEN estatus IN ('turnado','por_turnar','sub_turnado')
                THEN GREATEST(0, EXTRACT(DAY FROM NOW() - created_at)::int)
                ELSE NULL END AS dias_transcurridos
            FROM oficios ORDER BY CAST(NULLIF(regexp_replace(n_control, '[^0-9]', '', 'g'), '') AS BIGINT) DESC NULLS LAST, created_at DESC`;

    } else if (rol === 'area' && origen === 'mio') {
      if (area !== AREA_CON_GESTION_COMPLETA)
        return res.status(403).json({ mensaje: 'Sin acceso al Historial.' });

      rows = estatus && estatus !== 'todos'
        ? await sql`
            SELECT *,
              CASE WHEN estatus IN ('turnado','por_turnar','sub_turnado')
                THEN GREATEST(0, EXTRACT(DAY FROM NOW() - created_at)::int)
                ELSE NULL END AS dias_transcurridos
            FROM oficios WHERE area_origen = ${area} AND estatus = ${estatus} ORDER BY CAST(NULLIF(regexp_replace(n_control, '[^0-9]', '', 'g'), '') AS BIGINT) DESC NULLS LAST, created_at DESC`
        : await sql`
            SELECT *,
              CASE WHEN estatus IN ('turnado','por_turnar','sub_turnado')
                THEN GREATEST(0, EXTRACT(DAY FROM NOW() - created_at)::int)
                ELSE NULL END AS dias_transcurridos
            FROM oficios WHERE area_origen = ${area} ORDER BY CAST(NULLIF(regexp_replace(n_control, '[^0-9]', '', 'g'), '') AS BIGINT) DESC NULLS LAST, created_at DESC`;

    } else if (rol === 'area') {
      rows = estatus && estatus !== 'todos'
        ? await sql`
            SELECT *,
              CASE WHEN estatus IN ('turnado','por_turnar','sub_turnado')
                THEN GREATEST(0, EXTRACT(DAY FROM NOW() - created_at)::int)
                ELSE NULL END AS dias_transcurridos
            FROM oficios WHERE turnado_a = ${area} AND estatus = ${estatus} ORDER BY CAST(NULLIF(regexp_replace(n_control, '[^0-9]', '', 'g'), '') AS BIGINT) DESC NULLS LAST, created_at DESC`
        : await sql`
            SELECT *,
              CASE WHEN estatus IN ('turnado','por_turnar','sub_turnado')
                THEN GREATEST(0, EXTRACT(DAY FROM NOW() - created_at)::int)
                ELSE NULL END AS dias_transcurridos
            FROM oficios WHERE turnado_a = ${area} ORDER BY CAST(NULLIF(regexp_replace(n_control, '[^0-9]', '', 'g'), '') AS BIGINT) DESC NULLS LAST, created_at DESC`;

    } else if (rol === 'usuario_area') {
      rows = estatus && estatus !== 'todos'
        ? await sql`
            SELECT *,
              CASE WHEN estatus IN ('turnado','por_turnar','sub_turnado')
                THEN GREATEST(0, EXTRACT(DAY FROM NOW() - created_at)::int)
                ELSE NULL END AS dias_transcurridos
            FROM oficios WHERE usuario_asignado_id = ${id} AND estatus = ${estatus} ORDER BY CAST(NULLIF(regexp_replace(n_control, '[^0-9]', '', 'g'), '') AS BIGINT) DESC NULLS LAST, created_at DESC`
        : await sql`
            SELECT *,
              CASE WHEN estatus IN ('turnado','por_turnar','sub_turnado')
                THEN GREATEST(0, EXTRACT(DAY FROM NOW() - created_at)::int)
                ELSE NULL END AS dias_transcurridos
            FROM oficios WHERE usuario_asignado_id = ${id} ORDER BY CAST(NULLIF(regexp_replace(n_control, '[^0-9]', '', 'g'), '') AS BIGINT) DESC NULLS LAST, created_at DESC`;

    } else {
      return res.status(403).json({ mensaje: 'Rol no reconocido.' });
    }

    if (generacion === GENERACION_OFICIOS) guardarCacheOficios(claveCache, rows);
    res.json(rows.map(sanitizarOficio));
  } catch (err) {
    manejarError(res, err, 'Error al obtener registros.');
  }
});

/* ══════════════════════════════════════════════════════
   REGISTRO AUTOMÁTICO (IA) — captura de oficio por foto
   Flujo: el celular sube la foto (este endpoint responde de
   inmediato, sin esperar a Gemini) -> se procesa en segundo plano
   -> la PC (Nuevo Registro Automático) lista los pendientes y, al
   elegir uno ya "listo", rellena el formulario con datos_json.
   Mismo permiso que Nuevo Registro (Coordinación Administrativa).
   ══════════════════════════════════════════════════════ */

/* ══ POST /api/oficios/pendientes — subir una foto para procesar ══
   Recibe DOS archivos: "imagen" (la foto, ya comprimida por el propio
   navegador del celular antes de subirla — ver captura-movil.js) y
   "imagen_thumb" (una miniatura de ~240px generada también en el
   navegador con <canvas>, para pintar la lista de "Fotos por
   procesar" sin tener que descargar la foto completa). Se genera del
   lado del cliente y no en el servidor a propósito: así no se necesita
   ninguna librería de procesamiento de imágenes con binarios nativos
   (riesgo real de incompatibilidad entre el Windows donde se
   desarrolla y el Linux donde corre Render). "imagen_thumb" es
   opcional por si un navegador viejo no soporta canvas.toBlob: en ese
   caso simplemente no hay miniatura y se sirve la imagen completa. */
app.post('/api/oficios/pendientes', verifyToken, onlyCoordOrAdmin,
  upload.fields([{ name: 'imagen', maxCount: 1 }, { name: 'imagen2', maxCount: 1 }, { name: 'imagen_thumb', maxCount: 1 }]),
  async (req, res) => {
  try {
    const archivoImagen = req.files?.imagen?.[0];
    // 2ª hoja del mismo oficio (opcional)
    const archivoImagen2 = req.files?.imagen2?.[0] || null;
    if (!archivoImagen) return res.status(400).json({ mensaje: 'No se recibió ninguna imagen.' });
    const archivoThumb = req.files?.imagen_thumb?.[0];
    const tipo = req.body?.tipo === 'sala' ? 'sala' : 'oficio';
    await ESQUEMA_FOTOS_LISTO;

    const [nuevo] = await sqlFotos`
      INSERT INTO oficios_pendientes_ia (imagen, imagen_mime, imagen2, imagen2_mime, imagen_thumb, creado_por, tipo)
      VALUES (${archivoImagen.buffer}, ${archivoImagen.mimetype}, ${archivoImagen2?.buffer ?? null}, ${archivoImagen2?.mimetype ?? null},
              ${archivoThumb?.buffer ?? null}, ${req.user.username}, ${tipo})
      RETURNING id, estado, creado_en`;

    // Se encola (no se procesa directo) para que, si llegan varias fotos
    // casi juntas, no se disparen todas a la vez contra Gemini — quien
    // tomó la foto no espera de todos modos, la cola corre en segundo
    // plano.
    const extras = archivoImagen2 ? [{ base64: archivoImagen2.buffer.toString('base64'), mimeType: archivoImagen2.mimetype }] : [];
    encolarRegistroPendienteIA(nuevo.id, archivoImagen.buffer.toString('base64'), archivoImagen.mimetype, tipo, extras);

    res.status(201).json({ id: nuevo.id, estado: nuevo.estado, creado_en: nuevo.creado_en });
  } catch (err) {
    manejarError(res, err, 'No se pudo subir la imagen.');
  }
});

/* ══ GET /api/oficios/pendientes — lista para elegir en "Registro Automático"
   La miniatura (imagen_thumb, ya de por sí ~5-10 KB) va incluida aquí
   mismo como data URI -- antes el frontend tenía que pedir, por cada
   foto, un token aparte (GET /imagen-token) y luego la imagen
   (GET /pendientes-imagen/:token): dos viajes de red extra por
   miniatura, solo para pintar la lista. Con 10 fotos eso eran hasta 20
   peticiones antes de ver algo. Ahora todo llega en esta única
   respuesta; la foto COMPLETA sigue pidiéndose aparte (con token) y
   solo al pasar el cursor encima, para la vista previa grande.
   Solo los últimos 3 días y los que no se hayan usado ya. ══ */
app.get('/api/oficios/pendientes', verifyToken, onlyCoordOrAdmin, async (req, res) => {
  try {
    const tipo = req.query?.tipo === 'sala' ? 'sala' : 'oficio';
    await ESQUEMA_FOTOS_LISTO;
    const rows = await sqlFotos`
      SELECT id, estado, datos_json, error_mensaje, creado_por, creado_en,
             (imagen_thumb IS NOT NULL) AS tiene_miniatura,
             CASE WHEN imagen2 IS NOT NULL THEN 2 ELSE 1 END AS hojas
      FROM oficios_pendientes_ia
      WHERE usado = FALSE AND tipo = ${tipo} AND creado_en > NOW() - INTERVAL '3 days'
      ORDER BY creado_en DESC`;
    // Las miniaturas se leen de la base una sola vez y luego se sirven de
    // memoria; antes viajaban desde Neon en cada consulta de la lista.
    const faltan = rows.filter(r => r.tiene_miniatura && !CACHE_MINIATURAS.has(r.id)).map(r => r.id);
    if (faltan.length) {
      const nuevas = await sqlFotos`SELECT id, imagen_thumb FROM oficios_pendientes_ia WHERE id = ANY(${faltan})`;
      for (const n of nuevas) guardarEnCacheLimitada(CACHE_MINIATURAS, 200, n.id, n.imagen_thumb);
    }
    const conMiniatura = rows.map(({ tiene_miniatura, ...resto }) => {
      const thumb = tiene_miniatura ? CACHE_MINIATURAS.get(resto.id) : null;
      return { ...resto, miniatura: thumb ? `data:image/jpeg;base64,${thumb.toString('base64')}` : null };
    });
    res.json(conMiniatura);
  } catch (err) {
    manejarError(res, err, 'No se pudieron obtener los registros pendientes.');
  }
});

/* ══ GET /api/oficios/pendientes/:id/imagen — sirve la foto original ══ */
/* Un <img src="..."> nunca puede mandar el header Authorization, así que
   servir la foto directo detrás de verifyToken no funciona (se probó y
   dio 401 en cada miniatura). Mismo patrón que ya usa el sistema para
   documentos (ver /doc-token/:slot + /api/docs/:token más abajo en el
   archivo): este endpoint SÍ pide Bearer token y solo entrega una URL
   de un solo propósito, corta vida, que el <img> puede usar directo. */
app.get('/api/oficios/pendientes/:id/imagen-token', verifyToken, onlyCoordOrAdmin, async (req, res) => {
  try {
    const [row] = await sqlFotos`SELECT id FROM oficios_pendientes_ia WHERE id = ${req.params.id}`;
    if (!row) return res.status(404).json({ mensaje: 'No encontrado.' });

    // ?tipo=mini (miniatura ligera, para la lista) o "full" (foto
    // completa, para la vista previa al pasar el cursor). Por defecto
    // "full" para no romper a nadie que no mande el parámetro.
    const tipo = req.query.tipo === 'mini' ? 'mini' : 'full';
    const hoja = req.query.hoja === '2' ? 2 : 1;   // 2ª hoja del mismo oficio
    const token = jwt.sign(
      { propósito: 'imagen_pendiente', pendienteId: row.id, tipo, hoja },
      process.env.JWT_SECRET,
      { expiresIn: '30m' }
    );
    res.json({ url: `/api/pendientes-imagen/${token}` });
  } catch (err) {
    manejarError(res, err, 'No se pudo generar el enlace de la imagen.');
  }
});

/* ══ GET /api/pendientes-imagen/:token — sirve la foto para un <img src>.
   Público (sin Authorization header) pero solo aceptable con el token
   de un solo propósito emitido arriba. ══ */
app.get('/api/pendientes-imagen/:token', async (req, res) => {
  try {
    let payload;
    try {
      payload = jwt.verify(req.params.token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).end();
    }
    if (payload?.propósito !== 'imagen_pendiente') return res.status(401).end();

    const pid = payload.pendienteId;

    // Si se pidió miniatura y sí existe, se sirve esa (mucho más
    // ligera); si no hay miniatura (fotos viejas antes de este
    // cambio) cae de vuelta a la imagen completa. Solo se pide a la
    // base lo que hace falta: antes SIEMPRE se leía la foto completa
    // (~700 KB) aunque solo se sirviera la miniatura.
    if (payload.tipo === 'mini') {
      let thumb = CACHE_MINIATURAS.get(pid);
      if (thumb === undefined) {
        const [t] = await sqlFotos`SELECT imagen_thumb FROM oficios_pendientes_ia WHERE id = ${pid}`;
        if (!t) return res.status(404).end();
        thumb = t.imagen_thumb;
        if (thumb) guardarEnCacheLimitada(CACHE_MINIATURAS, 200, pid, thumb);
      }
      if (thumb) {
        res.set('Content-Type', 'image/jpeg');
        res.set('Cache-Control', 'private, max-age=1800');
        return res.send(thumb);
      }
    }

    if (payload.hoja === 2) {
      const clave2 = `${pid}:2`;
      let foto2 = CACHE_FOTOS.get(clave2);
      if (!foto2) {
        const [r2] = await sqlFotos`SELECT imagen2, imagen2_mime FROM oficios_pendientes_ia WHERE id = ${pid}`;
        if (!r2?.imagen2) return res.status(404).end();
        foto2 = { imagen: r2.imagen2, imagen_mime: r2.imagen2_mime || 'image/jpeg' };
        guardarEnCacheLimitada(CACHE_FOTOS, CACHE_FOTOS_MAX, clave2, foto2);
      }
      res.set('Content-Type', foto2.imagen_mime);
      res.set('Cache-Control', 'private, max-age=1800');
      return res.send(foto2.imagen);
    }

    let foto = CACHE_FOTOS.get(pid);
    if (!foto) {
      const [row] = await sqlFotos`SELECT imagen, imagen_mime FROM oficios_pendientes_ia WHERE id = ${pid}`;
      if (!row) return res.status(404).end();
      foto = { imagen: row.imagen, imagen_mime: row.imagen_mime };
      guardarEnCacheLimitada(CACHE_FOTOS, CACHE_FOTOS_MAX, pid, foto);
    }
    res.set('Content-Type', foto.imagen_mime);
    res.set('Cache-Control', 'private, max-age=1800');
    res.send(foto.imagen);
  } catch (err) {
    manejarError(res, err, 'No se pudo obtener la imagen.');
  }
});

/* ══ POST /api/oficios/pendientes/:id/reintentar — reprocesar con IA sin
   volver a tomar la foto (usa la imagen ya guardada). Para cuando Gemini
   falló por una caída pasajera. ══ */
app.post('/api/oficios/pendientes/:id/reintentar', verifyToken, onlyCoordOrAdmin, async (req, res) => {
  try {
    await ESQUEMA_FOTOS_LISTO;
    const [row] = await sqlFotos`SELECT imagen, imagen_mime, imagen2, imagen2_mime, tipo FROM oficios_pendientes_ia WHERE id = ${req.params.id}`;
    if (!row) return res.status(404).json({ mensaje: 'No encontrado.' });

    await sqlFotos`UPDATE oficios_pendientes_ia SET estado = 'procesando', error_mensaje = NULL WHERE id = ${req.params.id}`;

    const extras = row.imagen2 ? [{ base64: row.imagen2.toString('base64'), mimeType: row.imagen2_mime || 'image/jpeg' }] : [];
    encolarRegistroPendienteIA(req.params.id, row.imagen.toString('base64'), row.imagen_mime, row.tipo || 'oficio', extras);

    res.json({ ok: true, estado: 'procesando' });
  } catch (err) {
    manejarError(res, err, 'No se pudo reintentar el procesamiento.');
  }
});

/* ══ DELETE /api/oficios/pendientes/:id — descartar uno de la lista.
   Se llama tanto si la persona lo descarta a mano como, automáticamente,
   justo después de usarlo para guardar un registro (ver captura-auto.js). ══ */
app.delete('/api/oficios/pendientes/:id', verifyToken, onlyCoordOrAdmin, async (req, res) => {
  try {
    const rows = await sqlFotos`DELETE FROM oficios_pendientes_ia WHERE id = ${req.params.id} RETURNING id`;
    if (!rows[0]) return res.status(404).json({ mensaje: 'No encontrado.' });
    CACHE_MINIATURAS.delete(rows[0].id);
    CACHE_FOTOS.delete(rows[0].id);
    CACHE_FOTOS.delete(`${rows[0].id}:2`);
    res.json({ ok: true });
  } catch (err) {
    manejarError(res, err, 'No se pudo eliminar el registro pendiente.');
  }
});

/* ══ GET /api/oficios/:id ══ */
app.get('/api/oficios/:id', verifyToken, async (req, res) => {
  try {
    const [row] = await sql`SELECT * FROM oficios WHERE id = ${req.params.id}`;
    if (!row) return res.status(404).json({ mensaje: 'No encontrado.' });

    if (!puedeVerOficio(req.user, row))
      return res.status(403).json({ mensaje: 'Sin acceso.' });

    res.json(sanitizarOficio(row));
  } catch (err) {
    manejarError(res, err, 'No se pudo obtener el registro.');
  }
});

/* ══ POST /api/oficios — Exclusivo de Coordinación Administrativa (o el
   admin legado) ══ */

app.post('/api/oficios', verifyToken, onlyCoordOrAdmin, upload.fields([
  { name: 'doc1', maxCount: 1 },
  { name: 'doc2', maxCount: 1 },
  { name: 'doc3', maxCount: 1 }
]), async (req, res) => {
  try {
    const {
      f_sello, f_oficio, dias_entrega, numero, n_referencia,
      remitente, dependencia, instruccion, f_registro,
      folio_despacho, hora_recibido, descripcion, turnado_a, tiene_cd, numero_cd
    } = req.body;
    const traeCd = tiene_cd === 'si' || tiene_cd === '1' || tiene_cd === 'true';

    if (!f_oficio || !remitente?.trim())
      return res.status(400).json({ mensaje: 'F. Oficio y Remitente son obligatorios.' });

    const areaOrigen = req.user.area || 'Coordinación Administrativa';
    const n_control   = await siguienteNControl(areaOrigen);

    const estatusInicial = turnado_a ? 'turnado' : 'por_turnar';

    const files = req.files || {};
    // El registro se guarda YA, con un marcador 'pendiente' en cada documento
    // recibido; los archivos se suben a Drive después, en segundo plano.
    const marca = marcaPendiente();
    const hayDoc1 = !!files.doc1?.[0];
    const hayDoc2 = !!files.doc2?.[0];
    const hayDoc3 = !!files.doc3?.[0];
    // "doc3" (documento de Turno) solo llega desde Registro Automático: la
    // propia foto del oficio, ya procesada a aspecto de escaneo en el
    // navegador (ver captura-auto.js). Si el navegador aún no termina de
    // generarlo al guardar, avisa con doc3_pendiente=1 y lo manda después
    // (POST /api/oficios/:id/doc3-diferido); el marcador ya lo deja visible.
    const doc3EnCamino = !hayDoc3 && req.body.doc3_pendiente === '1';
    const ruta_doc1 = hayDoc1 ? marca : null;
    const ruta_doc2 = hayDoc2 ? marca : null;
    const ruta_doc3 = (hayDoc3 || doc3EnCamino) ? marca : null;

    const turnadoPor      = turnado_a ? req.user.username : null;
    const doc3SubidoPor   = ruta_doc3 ? req.user.username : null;

    const [nuevo] = await sql`
      INSERT INTO oficios (
        n_control, f_sello, f_oficio, dias_entrega, numero,
        n_referencia, remitente, dependencia, instruccion, f_registro,
        folio_despacho, turnado_a, turnado_por, hora_recibido, estatus, descripcion,
        ruta_doc1, ruta_doc2, ruta_doc3, doc3_subido_por, area_origen, tiene_cd, numero_cd
      ) VALUES (
        ${n_control},
        ${f_sello        || null},
        ${f_oficio},
        ${Number(dias_entrega) || 0},
        ${truncar(numero, 60)         || null},
        ${truncar(n_referencia, 80)   || null},
        ${truncar(remitente.trim(), 300)},
        ${truncar(dependencia, 120)   || null},
        ${instruccion    || null},
        ${f_registro     || new Date().toISOString().split('T')[0]},
        ${truncar(folio_despacho, 40) || null},
        ${truncar(turnado_a, 120)     || null},
        ${turnadoPor},
        ${hora_recibido  || null},
        ${estatusInicial},
        ${descripcion    || null},
        ${ruta_doc1},
        ${ruta_doc2},
        ${ruta_doc3},
        ${doc3SubidoPor},
        ${areaOrigen},
        ${traeCd},
        ${traeCd ? (truncar(String(numero_cd || '').trim(), 60) || null) : null}
      )
      RETURNING *`;

    console.log(`✅  Oficio creado por ${areaOrigen}: N. Control ${n_control} → ${estatusInicial}${turnado_a ? ' → ' + turnado_a : ''}`);

    // Si el registro salió de una foto de «Fotos por procesar», esa foto ya se usó: sale de la lista
    // aquí mismo (antes dependía solo de que la pantalla lo pidiera después de guardar).
    const idFoto = Number(req.body.pendiente_ia_id);
    if (Number.isInteger(idFoto) && idFoto > 0) {
      try {
        await sqlFotos`DELETE FROM oficios_pendientes_ia WHERE id = ${idFoto}`;
        CACHE_MINIATURAS.delete(idFoto);
        CACHE_FOTOS.delete(idFoto);
        CACHE_FOTOS.delete(`${idFoto}:2`);
      } catch (err) { console.error('No se pudo quitar la foto usada', idFoto, err.message); }
    }
    res.status(201).json(sanitizarOficio(nuevo));

    // Ya se respondió: ahora se suben los documentos a Drive en segundo plano.
    const carpeta = areaDeOficio(nuevo);
    if (hayDoc1) encolarSubidaDoc({ id: nuevo.id, slot: 'doc1', file: files.doc1[0], marca, carpeta });
    if (hayDoc2) encolarSubidaDoc({ id: nuevo.id, slot: 'doc2', file: files.doc2[0], marca, carpeta });
    if (hayDoc3) encolarSubidaDoc({ id: nuevo.id, slot: 'doc3', file: files.doc3[0], marca, carpeta });
  } catch (err) {
    manejarError(res, err, 'Error al guardar.');
  }
});

/* ══ POST /api/oficios/:id/doc3-diferido ══
   Segunda parte del Registro Automático cuando el escaneo (doc3) aún se
   estaba generando en el navegador al guardar: el registro ya existe con
   ruta_doc3 = 'pendiente:...' y aquí llega el archivo (o, si el navegador no
   pudo generarlo, la petición sin archivo, que quita el marcador). ══ */
app.post('/api/oficios/:id/doc3-diferido', verifyToken, onlyCoordOrAdmin,
  upload.fields([{ name: 'doc3', maxCount: 1 }]),
  async (req, res) => {
  try {
    const [o] = await sql`SELECT id, ruta_doc3, turnado_a, area_origen FROM oficios WHERE id = ${req.params.id}`;
    if (!o) return res.status(404).json({ mensaje: 'Oficio no encontrado.' });
    if (!RE_PENDIENTE.test(o.ruta_doc3 || '')) {
      return res.status(409).json({ mensaje: 'Este oficio ya no espera ese documento.' });
    }
    const file = req.files?.doc3?.[0];
    if (!file) {
      await sql`UPDATE oficios SET ruta_doc3 = NULL, doc3_subido_por = NULL WHERE id = ${o.id} AND ruta_doc3 = ${o.ruta_doc3}`;
      return res.json({ ok: true, sin_documento: true });
    }
    encolarSubidaDoc({ id: o.id, slot: 'doc3', file, marca: o.ruta_doc3, carpeta: areaDeOficio(o) });
    res.status(202).json({ ok: true });
  } catch (err) {
    manejarError(res, err, 'No se pudo adjuntar el documento.');
  }
});

/* ══ PUT /api/oficios/:id/numero-cd ══
   Guarda o corrige el No. de CD (opcional) de un oficio que trae CD. Solo C.A. / admin. */
app.put('/api/oficios/:id/numero-cd', verifyToken, onlyCoordOrAdmin, async (req, res) => {
  try {
    const [o] = await sql`SELECT id, tiene_cd FROM oficios WHERE id = ${Number(req.params.id)}`;
    if (!o) return res.status(404).json({ mensaje: 'Oficio no encontrado.' });
    if (!o.tiene_cd) return res.status(409).json({ mensaje: 'Este oficio no está marcado con CD.' });
    const numero = truncar(String(req.body?.numero_cd || '').trim(), 60) || null;
    await sql`UPDATE oficios SET numero_cd = ${numero} WHERE id = ${o.id}`;
    res.json({ ok: true, numero_cd: numero });
  } catch (err) {
    manejarError(res, err, 'No se pudo guardar el No. de CD.');
  }
});

/* ══ POST /api/oficios/:id/cd ══
   Sube (o reemplaza) la información del CD de un oficio marcado con
   tiene_cd = true desde Registro Automático. Igual que el botón "Turnar
   a Área", vive en el historial y lo usa Coordinación/admin. Sube de
   forma síncrona (no hay cola de fondo para este slot, como con doc3/doc4
   al atender) porque es un solo archivo a demanda, no parte del alta
   masiva de Registro Automático. */
app.post('/api/oficios/:id/cd', verifyToken, onlyCoordOrAdmin,
  upload.single('cd'),
  async (req, res) => {
  try {
    const [o] = await sql`SELECT * FROM oficios WHERE id = ${req.params.id}`;
    if (!o) return res.status(404).json({ mensaje: 'Oficio no encontrado.' });
    if (!o.tiene_cd) return res.status(409).json({ mensaje: 'Este oficio no está marcado con CD.' });
    if (!req.file) return res.status(400).json({ mensaje: 'No se recibió ningún archivo.' });

    const ruta_cd = await subirArchivoADrive(req.file, areaDeOficio(o));
    await sql`UPDATE oficios SET ruta_cd = ${ruta_cd}, cd_subido_por = ${req.user.username} WHERE id = ${o.id}`;
    GENERACION_OFICIOS++;
    CACHE_OFICIOS.clear();
    console.log(`📀  CD del oficio ${o.id} subido por ${req.user.username}.`);
    res.json({ ok: true });
  } catch (err) {
    manejarError(res, err, 'No se pudo subir el CD.');
  }
});

/* ══ PUT /api/oficios/:id ══ */
app.put('/api/oficios/:id', verifyToken, upload.fields([
  { name: 'doc1', maxCount: 1 },
  { name: 'doc2', maxCount: 1 },
  { name: 'doc3', maxCount: 1 },
  { name: 'doc4', maxCount: 1 },
  { name: 'docs_extra', maxCount: 10 }
]), async (req, res) => {
  try {
    const [oficio] = await sql`SELECT * FROM oficios WHERE id = ${req.params.id}`;
    if (!oficio) return res.status(404).json({ mensaje: 'No encontrado.' });

    const { rol, area, id } = req.user;
    const files = req.files || {};

    const esSubTurnadoReceptor =
      rol === 'area' &&
      oficio.turnado_a === area &&
      req.body.usuario_asignado_id !== undefined &&
      req.body.estatus === undefined &&
      req.body.turnado_a === undefined;

    const esOrigen = !esSubTurnadoReceptor &&
      (rol === 'admin' || (rol === 'area' && oficio.area_origen === area));

    if (esOrigen) {
      const {
        estatus, turnado_a, instruccion, descripcion,
        obs_area, obs_admin, nota_rechazo,
        f_sello, f_oficio, dias_entrega, numero, n_referencia,
        remitente, dependencia, f_registro, folio_despacho, hora_recibido,
        tiene_cd, numero_cd
      } = req.body;
      const cdDefinido = typeof tiene_cd === 'boolean';
      const cdValor = cdDefinido && tiene_cd;
      const cdNumero = cdValor ? (truncar(String(numero_cd || '').trim(), 60) || null) : null;

      const estatusValidos = ['por_turnar', 'turnado', 'sub_turnado', 'atendido', 'rechazado', 'completado'];
      const nuevoEstatus = estatus && estatusValidos.includes(estatus) ? estatus : null;

      const ruta_doc1 = files.doc1?.[0] ? await subirArchivoADrive(files.doc1[0], areaDeOficio(oficio, req.user.area)) : null;
      const ruta_doc2 = files.doc2?.[0] ? await subirArchivoADrive(files.doc2[0], areaDeOficio(oficio, req.user.area)) : null;
      // Documentos de respuesta: cuando quien atiende es admin o del área que
      // registró el oficio (p. ej. Coordinación se lo turna a sí misma), la
      // petición entra por esta rama. Antes aquí solo se guardaban doc1/doc2 y
      // el Turno, el Seguimiento y los archivos extra se descartaban en silencio
      // aunque el oficio sí quedaba "atendido".
      const ruta_doc3 = files.doc3?.[0] ? await subirArchivoADrive(files.doc3[0], areaDeOficio(oficio, req.user.area)) : null;
      const ruta_doc4 = files.doc4?.[0] ? await subirArchivoADrive(files.doc4[0], areaDeOficio(oficio, req.user.area)) : null;
      const docsExtra = await calcularDocsExtra(oficio, files, req.body, req.user.username);

      const limpiarAsignacion = nuevoEstatus === 'turnado' ? true : false;

      const turnadoPor = turnado_a ? req.user.username : null;

      const [updated] = await sql`
        UPDATE oficios SET
          estatus                 = COALESCE(${nuevoEstatus},   estatus),
          turnado_a               = COALESCE(${truncar(turnado_a, 120) ?? null}, turnado_a),
          turnado_por             = COALESCE(${turnadoPor}, turnado_por),
          instruccion             = COALESCE(${instruccion    ?? null}, instruccion),
          descripcion             = COALESCE(${descripcion    ?? null}, descripcion),
          obs_area                = COALESCE(${obs_area       ?? null}, obs_area),
          obs_admin               = COALESCE(${obs_admin      ?? null}, obs_admin),
          nota_rechazo            = COALESCE(${nota_rechazo   ?? null}, nota_rechazo),
          f_sello                 = COALESCE(${f_sello        ?? null}, f_sello),
          f_oficio                = COALESCE(${f_oficio       ?? null}, f_oficio),
          dias_entrega            = COALESCE(${dias_entrega !== undefined && dias_entrega !== null && dias_entrega !== '' ? Number(dias_entrega) : null}, dias_entrega),
          numero                  = COALESCE(${truncar(numero, 60)       ?? null}, numero),
          n_referencia            = COALESCE(${truncar(n_referencia, 80) ?? null}, n_referencia),
          remitente               = COALESCE(${truncar(remitente, 300)  ?? null}, remitente),
          dependencia             = COALESCE(${truncar(dependencia, 120) ?? null}, dependencia),
          f_registro              = COALESCE(${f_registro     ?? null}, f_registro),
          folio_despacho          = COALESCE(${truncar(folio_despacho, 40) ?? null}, folio_despacho),
          hora_recibido           = COALESCE(${hora_recibido  ?? null}, hora_recibido),
          tiene_cd                = CASE WHEN ${cdDefinido} THEN ${cdValor} ELSE tiene_cd END,
          numero_cd               = CASE WHEN ${cdDefinido} THEN ${cdNumero} ELSE numero_cd END,
          ruta_doc1               = COALESCE(${ruta_doc1}, ruta_doc1),
          ruta_doc2               = COALESCE(${ruta_doc2}, ruta_doc2),
          ruta_doc3               = COALESCE(${ruta_doc3}, ruta_doc3),
          ruta_doc4               = COALESCE(${ruta_doc4}, ruta_doc4),
          doc3_subido_por         = COALESCE(${ruta_doc3 ? req.user.username : null}, doc3_subido_por),
          doc4_subido_por         = COALESCE(${ruta_doc4 ? req.user.username : null}, doc4_subido_por),
          docs_extra              = COALESCE(${docsExtra}::jsonb, docs_extra),
          usuario_asignado_id     = CASE WHEN ${limpiarAsignacion} THEN NULL ELSE usuario_asignado_id END,
          usuario_asignado_nombre = CASE WHEN ${limpiarAsignacion} THEN NULL ELSE usuario_asignado_nombre END,
          instrucciones_turno     = CASE WHEN ${limpiarAsignacion} THEN NULL ELSE instrucciones_turno END,
          updated_at              = NOW()
        WHERE id = ${req.params.id}
        RETURNING *`;
      return res.json(sanitizarOficio(updated));

    } else if (rol === 'area' && oficio.turnado_a === area) {
      const { usuario_asignado_id, estatus: estatusBody, obs_area, instrucciones_turno } = req.body;

      /* Caso 1: el oficio está asignado a este encargado (se lo autoasignó,
         o se lo asignó otro encargado de su área) y ahora lo marca como
         atendido (con sus observaciones y docs). */
      if (estatusBody === 'atendido') {
        if (oficio.usuario_asignado_id !== id)
          return res.status(403).json({ mensaje: 'Solo puedes marcar como atendido un oficio que tengas asignado.' });

        if (!tieneDoc(oficio.ruta_doc3) && !files.doc3?.[0])
          return res.status(400).json({ mensaje: 'Falta el documento de Turno.' });

        const ruta_doc3 = files.doc3?.[0] ? await subirArchivoADrive(files.doc3[0], areaDeOficio(oficio, req.user.area)) : null;
        const ruta_doc4 = files.doc4?.[0] ? await subirArchivoADrive(files.doc4[0], areaDeOficio(oficio, req.user.area)) : null;
        const docsExtra = await calcularDocsExtra(oficio, files, req.body, req.user.username);

        const [updated] = await sql`
          UPDATE oficios SET
            obs_area        = COALESCE(${obs_area ?? null}, obs_area),
            estatus         = 'atendido',
            docs_extra      = COALESCE(${docsExtra}::jsonb, docs_extra),
            ruta_doc3       = COALESCE(${ruta_doc3}, ruta_doc3),
            ruta_doc4       = COALESCE(${ruta_doc4}, ruta_doc4),
            doc3_subido_por = COALESCE(${ruta_doc3 ? req.user.username : null}, doc3_subido_por),
            doc4_subido_por = COALESCE(${ruta_doc4 ? req.user.username : null}, doc4_subido_por),
            updated_at      = NOW()
          WHERE id = ${req.params.id}
          RETURNING *`;
        return res.json(sanitizarOficio(updated));
      }

      /* Caso 2: sub-turnar el oficio a alguien de su área —un usuario
         operativo (rol 'usuario_area') u otro encargado de turnar
         (rol 'area')—, o turnárselo a sí mismo (usuario_asignado_id ===
         su propio id), con una instrucción opcional para quien lo atienda
         y, opcionalmente, el documento de Turno (doc3) ya digitalizado:
         si el encargado lo adjunta aquí, se registra que él mismo lo
         subió (doc3_subido_por), y quien reciba el sub-turnado ya no
         tiene que volver a subirlo, solo visualizarlo; si no lo adjunta,
         queda pendiente de que lo suba quien atienda. */
      if (!usuario_asignado_id)
        return res.status(400).json({ mensaje: 'Debes seleccionar un usuario.' });

      let usuarioObj = null;
      if (Number(usuario_asignado_id) === id) {
        usuarioObj = { id, username: req.user.username };
      } else {
        [usuarioObj] = await sql`
          SELECT id, username FROM usuarios
          WHERE id = ${usuario_asignado_id}
            AND area = ${area}
            AND rol IN ('area', 'usuario_area')
            AND activo = TRUE`;
      }

      if (!usuarioObj)
        return res.status(400).json({ mensaje: 'El usuario no pertenece a esta área o no puede recibir oficios.' });

      const ruta_doc3 = files.doc3?.[0] ? await subirArchivoADrive(files.doc3[0], areaDeOficio(oficio, req.user.area)) : null;

      const [updated] = await sql`
        UPDATE oficios SET
          estatus                 = 'sub_turnado',
          usuario_asignado_id     = ${usuarioObj.id},
          usuario_asignado_nombre = ${usuarioObj.username},
          instrucciones_turno     = ${instrucciones_turno !== undefined ? (instrucciones_turno || null) : oficio.instrucciones_turno},
          ruta_doc3                = COALESCE(${ruta_doc3}, ruta_doc3),
          doc3_subido_por          = COALESCE(${ruta_doc3 ? req.user.username : null}, doc3_subido_por),
          updated_at              = NOW()
        WHERE id = ${req.params.id}
        RETURNING *`;
      return res.json(sanitizarOficio(updated));

    } else if (rol === 'usuario_area') {
      if (oficio.usuario_asignado_id !== id)
        return res.status(403).json({ mensaje: 'Sin acceso.' });

      const { obs_area, estatus: estatusBody } = req.body;
      const nuevoEstatus = estatusBody === 'atendido' ? 'atendido' : null;

      if (nuevoEstatus === 'atendido' && !tieneDoc(oficio.ruta_doc3) && !files.doc3?.[0])
        return res.status(400).json({ mensaje: 'Falta el documento de Turno.' });

      const ruta_doc3 = files.doc3?.[0] ? await subirArchivoADrive(files.doc3[0], areaDeOficio(oficio, req.user.area)) : null;
      const ruta_doc4 = files.doc4?.[0] ? await subirArchivoADrive(files.doc4[0], areaDeOficio(oficio, req.user.area)) : null;
      const docsExtra = await calcularDocsExtra(oficio, files, req.body, req.user.username);

      const [updated] = await sql`
        UPDATE oficios SET
          obs_area        = COALESCE(${obs_area    ?? null}, obs_area),
          estatus         = COALESCE(${nuevoEstatus}, estatus),
          docs_extra      = COALESCE(${docsExtra}::jsonb, docs_extra),
          ruta_doc3       = COALESCE(${ruta_doc3},   ruta_doc3),
          ruta_doc4       = COALESCE(${ruta_doc4},   ruta_doc4),
          doc3_subido_por = COALESCE(${ruta_doc3 ? req.user.username : null}, doc3_subido_por),
          doc4_subido_por = COALESCE(${ruta_doc4 ? req.user.username : null}, doc4_subido_por),
          updated_at      = NOW()
        WHERE id = ${req.params.id}
        RETURNING *`;
      return res.json(sanitizarOficio(updated));

    } else {
      return res.status(403).json({ mensaje: 'Sin acceso a este registro.' });
    }

  } catch (err) {
    manejarError(res, err, 'No se pudo actualizar el registro.');
  }
});

/* ══ DELETE /api/oficios/:id ══ */
app.delete('/api/oficios/:id', verifyToken, async (req, res) => {
  try {
    const [row] = await sql`SELECT area_origen FROM oficios WHERE id = ${req.params.id}`;
    if (!row) return res.status(404).json({ mensaje: 'No encontrado.' });

    const { rol, area } = req.user;
    const puedeBorrar = rol === 'admin' || (rol === 'area' && row.area_origen === area);
    if (!puedeBorrar) return res.status(403).json({ mensaje: 'Sin acceso.' });

    await sql`DELETE FROM oficios WHERE id = ${req.params.id}`;
    console.log(`🗑️   Oficio ${req.params.id} eliminado`);
    res.json({ mensaje: 'Eliminado correctamente.' });
  } catch (err) {
    manejarError(res, err, 'No se pudo eliminar el registro.');
  }
});

/* ══════════════════════════════════════════════════════════════
   NO. DE OFICIO / MINUTARIO
   Folio consecutivo de oficios EMITIDOS por la Secretaría —
   independiente del historial de correspondencia RECIBIDA (tabla
   "oficios" de arriba). Minutario reutiliza exactamente los mismos
   registros: solo agrega Fecha de Sello / Fecha de Firma / Nota,
   capturables ahí después de creado el No. de Oficio.

   Exclusivo de Coordinación Administrativa (o el admin legado), igual
   que Nuevo Registro e Historial — ver onlyGestionCompleta arriba.

   Reglas del consecutivo:
     • "Automático" siempre toma el siguiente valor de no_oficio_seq,
       que NUNCA retrocede, ni siquiera si se elimina el último
       registro creado — así un número liberado no se vuelve a
       repartir por accidente.
     • Al eliminar un registro, su número pasa a "no_oficio_liberados"
       (los "Oficios libres") junto con la fecha en que quedó libre
       (liberado_en), y deja de existir en la tabla principal.
     • "Oficio Libre del Día" reserva el siguiente consecutivo y lo
       manda directo al pool de liberados, fechado hoy, sin crear
       ningún registro en no_oficio — para cuando un número se
       inutiliza y hay que dejarlo disponible de inmediato.
     • "Asignar Anteriores" toma un número de ese pool a propósito y
       lo saca de ahí al usarlo.
   ══════════════════════════════════════════════════════════════ */

async function siguienteNoOficioAutomatico() {
  const [{ siguiente }] = await sql`SELECT nextval('no_oficio_seq') AS siguiente`;
  return String(siguiente).padStart(4, '0');
}

/* ══ GET /api/no-oficio — lista completa (usada tanto por la vista
   "No. de Oficio" como por "Minutario") ══
   Orden: por el valor NUMÉRICO de no_oficio, de mayor a menor — no un
   ORDER BY no_oficio alfabético directo, porque eso compara los
   números como texto y ordena mal en cuanto varía la cantidad de
   dígitos o hay un sufijo (p. ej. "0003-1"). Se extrae solo la parte
   numérica inicial (regexp_replace corta desde el primer carácter que
   no es dígito) y se compara como entero; "id DESC" solo se usa como
   criterio de empate para casos idénticos (p. ej. reasignaciones). */
/* ══ Registros (No. de Oficio / Circular / Tarjeta Informativa) por partes ══
   Lo usan esas tres páginas y el Minutario. Busca en todos los campos que
   se ven en la tabla (número, fecha, destinatario, asunto, área, solicitante,
   hora, sellos y nota) y filtra por rango de la fecha del registro. Devuelve
   también `totalGeneral` (todos los registros, sin filtro) para el contador. */
async function registrosPorPartes(tabla, query, areaPatron = null) {
  const { limite, desde, patron } = leerPaginado(query);
  const fDesde = /^\d{4}-\d{2}-\d{2}$/.test(query.f_desde || '') ? query.f_desde : null;
  const fHasta = /^\d{4}-\d{2}-\d{2}$/.test(query.f_hasta || '') ? query.f_hasta : null;
  // Una consulta explícita por tabla (el nombre de tabla no puede ir como parámetro)
  const CONSULTAS = {
    no_oficio: () => Promise.all([
      sql`
        SELECT *, COUNT(*) OVER() AS total_filtrado FROM no_oficio
        WHERE (${fDesde}::date IS NULL OR fecha >= ${fDesde}::date)
          AND (${fHasta}::date IS NULL OR fecha <= ${fHasta}::date)
          AND (${patron}::text IS NULL OR
               no_oficio ILIKE ${patron} OR to_char(fecha, 'DD/MM/YYYY') ILIKE ${patron} OR
               a_quien_se_dirige ILIKE ${patron} OR asunto ILIKE ${patron} OR
               area_solicitante ILIKE ${patron} OR solicitante ILIKE ${patron} OR
               to_char(hora, 'HH24:MI') ILIKE ${patron} OR nota ILIKE ${patron} OR folio ILIKE ${patron} OR
               to_char(fecha_sello, 'DD/MM/YYYY') ILIKE ${patron} OR to_char(fecha_firma, 'DD/MM/YYYY') ILIKE ${patron}) AND (${areaPatron}::text IS NULL OR translate(lower(coalesce(area_solicitante, '')), 'áéíóúüñ', 'aeiouun') ~ ${areaPatron})
        ORDER BY CAST(NULLIF(regexp_replace(no_oficio, '[^0-9].*$', ''), '') AS INTEGER) DESC, id DESC
        LIMIT ${limite} OFFSET ${desde}`,
      sql`SELECT COUNT(*)::int AS n FROM no_oficio WHERE ${areaPatron}::text IS NULL OR translate(lower(coalesce(area_solicitante, '')), 'áéíóúüñ', 'aeiouun') ~ ${areaPatron}`,
    ]),
    circular: () => Promise.all([
      sql`
        SELECT *, COUNT(*) OVER() AS total_filtrado FROM circular
        WHERE (${fDesde}::date IS NULL OR fecha >= ${fDesde}::date)
          AND (${fHasta}::date IS NULL OR fecha <= ${fHasta}::date)
          AND (${patron}::text IS NULL OR
               no_circular ILIKE ${patron} OR to_char(fecha, 'DD/MM/YYYY') ILIKE ${patron} OR
               a_quien_se_dirige ILIKE ${patron} OR asunto ILIKE ${patron} OR
               area_solicitante ILIKE ${patron} OR solicitante ILIKE ${patron} OR
               to_char(hora, 'HH24:MI') ILIKE ${patron} OR nota ILIKE ${patron} OR folio ILIKE ${patron} OR
               to_char(fecha_sello, 'DD/MM/YYYY') ILIKE ${patron} OR to_char(fecha_firma, 'DD/MM/YYYY') ILIKE ${patron}) AND (${areaPatron}::text IS NULL OR translate(lower(coalesce(area_solicitante, '')), 'áéíóúüñ', 'aeiouun') ~ ${areaPatron})
        ORDER BY CAST(NULLIF(regexp_replace(no_circular, '[^0-9].*$', ''), '') AS INTEGER) DESC, id DESC
        LIMIT ${limite} OFFSET ${desde}`,
      sql`SELECT COUNT(*)::int AS n FROM circular WHERE ${areaPatron}::text IS NULL OR translate(lower(coalesce(area_solicitante, '')), 'áéíóúüñ', 'aeiouun') ~ ${areaPatron}`,
    ]),
    tarjeta_informativa: () => Promise.all([
      sql`
        SELECT *, COUNT(*) OVER() AS total_filtrado FROM tarjeta_informativa
        WHERE (${fDesde}::date IS NULL OR fecha >= ${fDesde}::date)
          AND (${fHasta}::date IS NULL OR fecha <= ${fHasta}::date)
          AND (${patron}::text IS NULL OR
               no_tarjeta ILIKE ${patron} OR to_char(fecha, 'DD/MM/YYYY') ILIKE ${patron} OR
               a_quien_se_dirige ILIKE ${patron} OR asunto ILIKE ${patron} OR
               area_solicitante ILIKE ${patron} OR solicitante ILIKE ${patron} OR
               to_char(hora, 'HH24:MI') ILIKE ${patron} OR nota ILIKE ${patron} OR folio ILIKE ${patron} OR
               to_char(fecha_sello, 'DD/MM/YYYY') ILIKE ${patron} OR to_char(fecha_firma, 'DD/MM/YYYY') ILIKE ${patron}) AND (${areaPatron}::text IS NULL OR translate(lower(coalesce(area_solicitante, '')), 'áéíóúüñ', 'aeiouun') ~ ${areaPatron})
        ORDER BY CAST(NULLIF(regexp_replace(no_tarjeta, '[^0-9].*$', ''), '') AS INTEGER) DESC, id DESC
        LIMIT ${limite} OFFSET ${desde}`,
      sql`SELECT COUNT(*)::int AS n FROM tarjeta_informativa WHERE ${areaPatron}::text IS NULL OR translate(lower(coalesce(area_solicitante, '')), 'áéíóúüñ', 'aeiouun') ~ ${areaPatron}`,
    ]),
  };
  const [filas, [{ n }]] = await CONSULTAS[tabla]();
  return respuestaPaginada(filas, desde, { totalGeneral: n });
}

app.get('/api/no-oficio', verifyToken, gestionOMinutarioArea, async (req, res) => {
  try {
    // Las áreas siempre reciben solo sus registros (y por partes)
    if (req.query.limite || req.areaPatron) return res.json(await registrosPorPartes('no_oficio', { limite: 15, ...req.query }, req.areaPatron));
    const rows = await sql`
      SELECT * FROM no_oficio
      ORDER BY CAST(NULLIF(regexp_replace(no_oficio, '[^0-9].*$', ''), '') AS INTEGER) DESC, id DESC`;
    res.json(rows);
  } catch (err) {
    manejarError(res, err, 'No se pudieron obtener los registros.');
  }
});

/* ══ GET /api/no-oficio/liberados — pool de números liberados, para el
   selector de "Asignar Anteriores" y el panel "Oficios Libres" (que
   muestra junto a cada número la fecha en que quedó disponible) ══ */
app.get('/api/no-oficio/liberados', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM no_oficio_liberados ORDER BY no_oficio ASC`;
    res.json(rows);
  } catch (err) {
    manejarError(res, err, 'No se pudo obtener el listado de oficios libres.');
  }
});

/* ══ POST /api/no-oficio ══
   Body: { modo: 'automatico' | 'anterior', no_oficio (solo si modo es
   'anterior'), fecha, a_quien_se_dirige, asunto, area_solicitante,
   solicitante, hora }. */
app.post('/api/no-oficio', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const {
      modo, no_oficio: numeroElegido,
      fecha, a_quien_se_dirige, asunto, area_solicitante, solicitante, hora
    } = req.body;

    if (!fecha || !a_quien_se_dirige?.trim())
      return res.status(400).json({ mensaje: 'Fecha y A quién se dirige son obligatorios.' });

    let numero;
    if (modo === 'anterior') {
      if (!numeroElegido)
        return res.status(400).json({ mensaje: 'Selecciona un número de la lista de Oficios Libres.' });

      const [libre] = await sql`SELECT no_oficio FROM no_oficio_liberados WHERE no_oficio = ${numeroElegido}`;
      if (!libre)
        return res.status(400).json({ mensaje: 'Ese número ya no está disponible. Actualiza la lista de Oficios Libres.' });

      await sql`DELETE FROM no_oficio_liberados WHERE no_oficio = ${numeroElegido}`;
      numero = numeroElegido;
    } else {
      numero = await siguienteNoOficioAutomatico();
    }

    const [nuevo] = await sql`
      INSERT INTO no_oficio (
        no_oficio, fecha, a_quien_se_dirige, asunto,
        area_solicitante, solicitante, hora, creado_por
      ) VALUES (
        ${numero},
        ${fecha},
        ${a_quien_se_dirige.trim()},
        ${asunto            || null},
        ${area_solicitante  || null},
        ${solicitante       || null},
        ${hora              || null},
        ${req.user.username}
      )
      RETURNING *`;

    console.log(`✅  No. de Oficio creado por ${req.user.username}: ${numero} (${modo === 'anterior' ? 'reasignado' : 'automático'})`);
    res.status(201).json(nuevo);
  } catch (err) {
    // Carrera improbable: dos capturas simultáneas eligiendo el mismo
    // número liberado. La restricción UNIQUE de no_oficio lo evita a
    // nivel de base de datos; aquí solo se traduce a un mensaje claro.
    if (err.code === '23505') {
      return res.status(409).json({ mensaje: 'Ese número acaba de ser tomado por otra captura. Intenta de nuevo.' });
    }
    manejarError(res, err, 'Error al guardar el No. de Oficio.');
  }
});

/* ══ POST /api/no-oficio/libre-del-dia ══
   Reserva el siguiente número consecutivo automático (mismo contador
   que "Automático" en el modal de captura, no_oficio_seq) y lo deja
   directamente en el pool de "Oficios Libres" con la fecha de hoy,
   SIN crear ningún registro en no_oficio. Pensado para cuando un
   número se inutiliza (p. ej. un oficio impreso y desechado) y hay
   que dejarlo disponible de inmediato para reasignarse después, sin
   perder ni repetir el consecutivo. ══ */
app.post('/api/no-oficio/libre-del-dia', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const numero = await siguienteNoOficioAutomatico();

    const [liberado] = await sql`
      INSERT INTO no_oficio_liberados (no_oficio, liberado_por, liberado_en)
      VALUES (${numero}, ${req.user.username}, NOW())
      ON CONFLICT (no_oficio) DO NOTHING
      RETURNING *`;

    console.log(`🆓  No. de Oficio ${numero} reservado como "Libre del Día" por ${req.user.username}`);
    res.status(201).json(liberado || { no_oficio: numero, liberado_por: req.user.username });
  } catch (err) {
    manejarError(res, err, 'No se pudo reservar el número como libre del día.');
  }
});

/* ══ PUT /api/no-oficio/:id ══
   Edición de cualquier campo, incluidos Fecha de Sello / Fecha de
   Firma / Nota (los únicos que edita la vista Minutario). Solo se
   actualizan los campos presentes en el body. */
app.put('/api/no-oficio/:id', verifyToken, gestionOMinutarioArea, async (req, res) => {
  try {
    const [existente] = await sql`SELECT * FROM no_oficio WHERE id = ${req.params.id}`;
    if (!existente) return res.status(404).json({ mensaje: 'No encontrado.' });
    if (!validarSelloDeArea(req, res, existente)) return;

    const {
      fecha, a_quien_se_dirige, asunto, area_solicitante,
      solicitante, hora, fecha_sello, fecha_firma, nota, folio
    } = req.body;

    const [actualizado] = await sql`
      UPDATE no_oficio SET
        fecha             = COALESCE(${fecha             ?? null}, fecha),
        a_quien_se_dirige = COALESCE(${a_quien_se_dirige  ?? null}, a_quien_se_dirige),
        asunto            = ${asunto            !== undefined ? (asunto            || null) : existente.asunto},
        area_solicitante  = ${area_solicitante  !== undefined ? (area_solicitante  || null) : existente.area_solicitante},
        solicitante       = ${solicitante       !== undefined ? (solicitante       || null) : existente.solicitante},
        hora              = ${hora              !== undefined ? (hora              || null) : existente.hora},
        fecha_sello       = ${fecha_sello       !== undefined ? (fecha_sello       || null) : (existente.fecha_sello ?? null)},
        fecha_firma       = ${fecha_firma       !== undefined ? (fecha_firma       || null) : (existente.fecha_firma ?? null)},
        nota              = ${nota              !== undefined ? (nota              || null) : (existente.nota ?? null)},
        folio             = ${folio             !== undefined ? (String(folio || '').trim().slice(0, 400) || null) : (existente.folio ?? null)},
        updated_at        = NOW()
      WHERE id = ${req.params.id}
      RETURNING *`;

    res.json(actualizado);
  } catch (err) {
    manejarError(res, err, 'No se pudo actualizar el registro.');
  }
});

/* ══ DELETE /api/no-oficio/:id ══
   Elimina el registro y libera su número: NO se reasigna en automático
   después (no_oficio_seq nunca retrocede), solo queda disponible para
   "Asignar Anteriores". Se registra también la fecha/hora en que
   quedó libre (liberado_en), para mostrarla junto al número en el
   panel de "Oficios Libres" (p. ej. "236-08/12/25"). */
app.delete('/api/no-oficio/:id', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const [row] = await sql`SELECT no_oficio FROM no_oficio WHERE id = ${req.params.id}`;
    if (!row) return res.status(404).json({ mensaje: 'No encontrado.' });

    await sql`DELETE FROM no_oficio WHERE id = ${req.params.id}`;
    await sql`
      INSERT INTO no_oficio_liberados (no_oficio, liberado_por, liberado_en)
      VALUES (${row.no_oficio}, ${req.user.username}, NOW())
      ON CONFLICT (no_oficio) DO NOTHING`;

    console.log(`🗑️   No. de Oficio ${row.no_oficio} eliminado por ${req.user.username} — número liberado`);
    res.json({ mensaje: `Eliminado. El número ${row.no_oficio} quedó libre para reutilizarse.` });
  } catch (err) {
    manejarError(res, err, 'No se pudo eliminar el registro.');
  }
});

/* ══════════════════════════════════════════════════════════════
   NO. CIRCULAR
   Exactamente la misma mecánica que NO. DE OFICIO de arriba —
   consecutivo propio (circular_seq) que nunca retrocede, pool de
   liberados (circular_liberados), "Circular Libre del Día" — pero
   con su propia tabla y numeración, totalmente independiente. El
   Minutario muestra estos registros en su propia pestaña.
   ══════════════════════════════════════════════════════════════ */

async function siguienteCircularAutomatico() {
  const [{ siguiente }] = await sql`SELECT nextval('circular_seq') AS siguiente`;
  return String(siguiente).padStart(4, '0');
}

app.get('/api/circular', verifyToken, gestionOMinutarioArea, async (req, res) => {
  try {
    // Las áreas siempre reciben solo sus registros (y por partes)
    if (req.query.limite || req.areaPatron) return res.json(await registrosPorPartes('circular', { limite: 15, ...req.query }, req.areaPatron));
    const rows = await sql`
      SELECT * FROM circular
      ORDER BY CAST(NULLIF(regexp_replace(no_circular, '[^0-9].*$', ''), '') AS INTEGER) DESC, id DESC`;
    res.json(rows);
  } catch (err) {
    manejarError(res, err, 'No se pudieron obtener los registros.');
  }
});

app.get('/api/circular/liberados', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM circular_liberados ORDER BY no_circular ASC`;
    res.json(rows);
  } catch (err) {
    manejarError(res, err, 'No se pudo obtener el listado de circulares libres.');
  }
});

app.post('/api/circular', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const {
      modo, no_circular: numeroElegido,
      fecha, a_quien_se_dirige, asunto, area_solicitante, solicitante, hora
    } = req.body;

    if (!fecha || !a_quien_se_dirige?.trim())
      return res.status(400).json({ mensaje: 'Fecha y A quién se dirige son obligatorios.' });

    let numero;
    if (modo === 'anterior') {
      if (!numeroElegido)
        return res.status(400).json({ mensaje: 'Selecciona un número de la lista de Circulares Libres.' });

      const [libre] = await sql`SELECT no_circular FROM circular_liberados WHERE no_circular = ${numeroElegido}`;
      if (!libre)
        return res.status(400).json({ mensaje: 'Ese número ya no está disponible. Actualiza la lista de Circulares Libres.' });

      await sql`DELETE FROM circular_liberados WHERE no_circular = ${numeroElegido}`;
      numero = numeroElegido;
    } else {
      numero = await siguienteCircularAutomatico();
    }

    const [nuevo] = await sql`
      INSERT INTO circular (
        no_circular, fecha, a_quien_se_dirige, asunto,
        area_solicitante, solicitante, hora, creado_por
      ) VALUES (
        ${numero},
        ${fecha},
        ${a_quien_se_dirige.trim()},
        ${asunto            || null},
        ${area_solicitante  || null},
        ${solicitante       || null},
        ${hora              || null},
        ${req.user.username}
      )
      RETURNING *`;

    console.log(`✅  No. Circular creado por ${req.user.username}: ${numero} (${modo === 'anterior' ? 'reasignado' : 'automático'})`);
    res.status(201).json(nuevo);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ mensaje: 'Ese número acaba de ser tomado por otra captura. Intenta de nuevo.' });
    }
    manejarError(res, err, 'Error al guardar el No. Circular.');
  }
});

app.post('/api/circular/libre-del-dia', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const numero = await siguienteCircularAutomatico();

    const [liberado] = await sql`
      INSERT INTO circular_liberados (no_circular, liberado_por, liberado_en)
      VALUES (${numero}, ${req.user.username}, NOW())
      ON CONFLICT (no_circular) DO NOTHING
      RETURNING *`;

    console.log(`🆓  No. Circular ${numero} reservado como "Libre del Día" por ${req.user.username}`);
    res.status(201).json(liberado || { no_circular: numero, liberado_por: req.user.username });
  } catch (err) {
    manejarError(res, err, 'No se pudo reservar el número como libre del día.');
  }
});

app.put('/api/circular/:id', verifyToken, gestionOMinutarioArea, async (req, res) => {
  try {
    const [existente] = await sql`SELECT * FROM circular WHERE id = ${req.params.id}`;
    if (!existente) return res.status(404).json({ mensaje: 'No encontrado.' });
    if (!validarSelloDeArea(req, res, existente)) return;

    const {
      fecha, a_quien_se_dirige, asunto, area_solicitante,
      solicitante, hora, fecha_sello, fecha_firma, nota, folio
    } = req.body;

    const [actualizado] = await sql`
      UPDATE circular SET
        fecha             = COALESCE(${fecha             ?? null}, fecha),
        a_quien_se_dirige = COALESCE(${a_quien_se_dirige  ?? null}, a_quien_se_dirige),
        asunto            = ${asunto            !== undefined ? (asunto            || null) : existente.asunto},
        area_solicitante  = ${area_solicitante  !== undefined ? (area_solicitante  || null) : existente.area_solicitante},
        solicitante       = ${solicitante       !== undefined ? (solicitante       || null) : existente.solicitante},
        hora              = ${hora              !== undefined ? (hora              || null) : existente.hora},
        fecha_sello       = ${fecha_sello       !== undefined ? (fecha_sello       || null) : (existente.fecha_sello ?? null)},
        fecha_firma       = ${fecha_firma       !== undefined ? (fecha_firma       || null) : (existente.fecha_firma ?? null)},
        nota              = ${nota              !== undefined ? (nota              || null) : (existente.nota ?? null)},
        folio             = ${folio             !== undefined ? (String(folio || '').trim().slice(0, 400) || null) : (existente.folio ?? null)},
        updated_at        = NOW()
      WHERE id = ${req.params.id}
      RETURNING *`;

    res.json(actualizado);
  } catch (err) {
    manejarError(res, err, 'No se pudo actualizar el registro.');
  }
});

app.delete('/api/circular/:id', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const [row] = await sql`SELECT no_circular FROM circular WHERE id = ${req.params.id}`;
    if (!row) return res.status(404).json({ mensaje: 'No encontrado.' });

    await sql`DELETE FROM circular WHERE id = ${req.params.id}`;
    await sql`
      INSERT INTO circular_liberados (no_circular, liberado_por, liberado_en)
      VALUES (${row.no_circular}, ${req.user.username}, NOW())
      ON CONFLICT (no_circular) DO NOTHING`;

    console.log(`🗑️   No. Circular ${row.no_circular} eliminado por ${req.user.username} — número liberado`);
    res.json({ mensaje: `Eliminado. El número ${row.no_circular} quedó libre para reutilizarse.` });
  } catch (err) {
    manejarError(res, err, 'No se pudo eliminar el registro.');
  }
});

/* ══════════════════════════════════════════════════════════════
   NO. TARJETA INFORMATIVA
   Misma mecánica que NO. DE OFICIO / NO. CIRCULAR, con su propia
   tabla, secuencia (tarjeta_informativa_seq) y pool de liberados
   (tarjeta_informativa_liberados), totalmente independiente.
   ══════════════════════════════════════════════════════════════ */

async function siguienteTarjetaAutomatico() {
  const [{ siguiente }] = await sql`SELECT nextval('tarjeta_informativa_seq') AS siguiente`;
  return String(siguiente).padStart(4, '0');
}

/* Número que sigue en la secuencia, SIN gastarlo (solo lectura). */
async function verSiguienteTarjeta() {
  const [r] = await sql`SELECT last_value, is_called FROM tarjeta_informativa_seq`;
  const n = Number(r.last_value) + (r.is_called ? 1 : 0);
  return String(n).padStart(4, '0');
}

/* ══ Tarjeta Informativa automática al apartar una sala ══
   Siempre va dirigida a la Administración del Edificio, la solicita CA
   (Elizabeth) y el asunto lo redacta la IA en pocas palabras con la
   cantidad de personas y el área que lo pide. Si la IA no responde, se
   usa una frase fija con la sala y las personas. */
const TARJETA_SALA = {
  a_quien_se_dirige: 'Arq. Analy Meneses Meneses,Encargada de la Administración del Edificio “Casa del Pueblo para el Bienestar y Desarrollo Rural”',
  area_solicitante: 'CA',
  solicitante: 'Elizabeth',
};

async function redactarAsuntoTarjetaSala({ sala, personas, descripcion, noOficio }) {
  const respaldo = `Solicitud de ${sala} para ${personas} personas`;
  if (!process.env.GEMINI_API_KEY) return respaldo;
  const prompt =
    'Redacta el ASUNTO de una tarjeta informativa para apartar una sala. Máximo 12 palabras, en español, sin punto final ni comillas.\n' +
    'Formato obligatorio: "Solicitud de <sala> para <N> personas de <área>". SIEMPRE incluye el área que lo solicita: dedúcela de las siglas ' +
    'del número de oficio (DG = Dirección General, FA = Fomento Artesanal, SSDSyH = Subsecretaría de Desarrollo Social y Humano, ' +
    'DGIPD = Dirección General de Inclusión para las Personas con Discapacidad, DGAM = Dirección General de Atención al Migrante) ' +
    'o de la descripción (quiénes participan). Usa el nombre corto del área. Solo si no hay ninguna pista, omítela.\n' +
    `Sala: ${sala}\nPersonas: ${personas}\nNo. de oficio: ${noOficio || 'sin oficio'}\nDescripción del evento: ${descripcion}\n` +
    'Responde solo con el asunto.';
  // Dos intentos (el modelo a veces tarda o responde sin el área); si
  // ninguno sirve, queda la frase fija.
  for (let intento = 1; intento <= 2; intento++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent?key=${process.env.GEMINI_API_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 120 } }),
          signal: controller.signal,
        });
      const data = await resp.json();
      const texto = data?.candidates?.[0]?.content?.parts?.map(x => x.text || '').join('').trim()
        .replace(/^["'“”]+|["'“”.]+$/g, '').split('\n')[0];
      if (texto && texto.length <= 160) return texto;
    } catch (err) {
      console.warn(`⚠️  Intento ${intento}/2 al redactar el asunto de la Tarjeta Informativa:`, err.message);
    } finally {
      clearTimeout(timeout);
    }
  }
  return respaldo;
}

app.get('/api/tarjeta-informativa', verifyToken, gestionOMinutarioArea, async (req, res) => {
  try {
    // Las áreas siempre reciben solo sus registros (y por partes)
    if (req.query.limite || req.areaPatron) return res.json(await registrosPorPartes('tarjeta_informativa', { limite: 15, ...req.query }, req.areaPatron));
    const rows = await sql`
      SELECT * FROM tarjeta_informativa
      ORDER BY CAST(NULLIF(regexp_replace(no_tarjeta, '[^0-9].*$', ''), '') AS INTEGER) DESC, id DESC`;
    res.json(rows);
  } catch (err) {
    manejarError(res, err, 'No se pudieron obtener los registros.');
  }
});

app.get('/api/tarjeta-informativa/liberados', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM tarjeta_informativa_liberados ORDER BY no_tarjeta ASC`;
    res.json(rows);
  } catch (err) {
    manejarError(res, err, 'No se pudo obtener el listado de tarjetas libres.');
  }
});

app.post('/api/tarjeta-informativa', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const {
      modo, no_tarjeta: numeroElegido,
      fecha, a_quien_se_dirige, asunto, area_solicitante, solicitante, hora
    } = req.body;

    if (!fecha || !a_quien_se_dirige?.trim())
      return res.status(400).json({ mensaje: 'Fecha y A quién se dirige son obligatorios.' });

    let numero;
    if (modo === 'anterior') {
      if (!numeroElegido)
        return res.status(400).json({ mensaje: 'Selecciona un número de la lista de Tarjetas Libres.' });

      const [libre] = await sql`SELECT no_tarjeta FROM tarjeta_informativa_liberados WHERE no_tarjeta = ${numeroElegido}`;
      if (!libre)
        return res.status(400).json({ mensaje: 'Ese número ya no está disponible. Actualiza la lista de Tarjetas Libres.' });

      await sql`DELETE FROM tarjeta_informativa_liberados WHERE no_tarjeta = ${numeroElegido}`;
      numero = numeroElegido;
    } else {
      numero = await siguienteTarjetaAutomatico();
    }

    const [nuevo] = await sql`
      INSERT INTO tarjeta_informativa (
        no_tarjeta, fecha, a_quien_se_dirige, asunto,
        area_solicitante, solicitante, hora, creado_por
      ) VALUES (
        ${numero},
        ${fecha},
        ${a_quien_se_dirige.trim()},
        ${asunto            || null},
        ${area_solicitante  || null},
        ${solicitante       || null},
        ${hora              || null},
        ${req.user.username}
      )
      RETURNING *`;

    console.log(`✅  No. Tarjeta Informativa creado por ${req.user.username}: ${numero} (${modo === 'anterior' ? 'reasignado' : 'automático'})`);
    res.status(201).json(nuevo);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ mensaje: 'Ese número acaba de ser tomado por otra captura. Intenta de nuevo.' });
    }
    manejarError(res, err, 'Error al guardar la No. Tarjeta Informativa.');
  }
});

app.post('/api/tarjeta-informativa/libre-del-dia', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const numero = await siguienteTarjetaAutomatico();

    const [liberado] = await sql`
      INSERT INTO tarjeta_informativa_liberados (no_tarjeta, liberado_por, liberado_en)
      VALUES (${numero}, ${req.user.username}, NOW())
      ON CONFLICT (no_tarjeta) DO NOTHING
      RETURNING *`;

    console.log(`🆓  No. Tarjeta Informativa ${numero} reservado como "Libre del Día" por ${req.user.username}`);
    res.status(201).json(liberado || { no_tarjeta: numero, liberado_por: req.user.username });
  } catch (err) {
    manejarError(res, err, 'No se pudo reservar el número como libre del día.');
  }
});

app.put('/api/tarjeta-informativa/:id', verifyToken, gestionOMinutarioArea, async (req, res) => {
  try {
    const [existente] = await sql`SELECT * FROM tarjeta_informativa WHERE id = ${req.params.id}`;
    if (!existente) return res.status(404).json({ mensaje: 'No encontrado.' });
    if (!validarSelloDeArea(req, res, existente)) return;

    const {
      fecha, a_quien_se_dirige, asunto, area_solicitante,
      solicitante, hora, fecha_sello, fecha_firma, nota, folio
    } = req.body;

    const [actualizado] = await sql`
      UPDATE tarjeta_informativa SET
        fecha             = COALESCE(${fecha             ?? null}, fecha),
        a_quien_se_dirige = COALESCE(${a_quien_se_dirige  ?? null}, a_quien_se_dirige),
        asunto            = ${asunto            !== undefined ? (asunto            || null) : existente.asunto},
        area_solicitante  = ${area_solicitante  !== undefined ? (area_solicitante  || null) : existente.area_solicitante},
        solicitante       = ${solicitante       !== undefined ? (solicitante       || null) : existente.solicitante},
        hora              = ${hora              !== undefined ? (hora              || null) : existente.hora},
        fecha_sello       = ${fecha_sello       !== undefined ? (fecha_sello       || null) : (existente.fecha_sello ?? null)},
        fecha_firma       = ${fecha_firma       !== undefined ? (fecha_firma       || null) : (existente.fecha_firma ?? null)},
        nota              = ${nota              !== undefined ? (nota              || null) : (existente.nota ?? null)},
        folio             = ${folio             !== undefined ? (String(folio || '').trim().slice(0, 400) || null) : (existente.folio ?? null)},
        updated_at        = NOW()
      WHERE id = ${req.params.id}
      RETURNING *`;

    res.json(actualizado);
  } catch (err) {
    manejarError(res, err, 'No se pudo actualizar el registro.');
  }
});

app.delete('/api/tarjeta-informativa/:id', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const [row] = await sql`SELECT no_tarjeta FROM tarjeta_informativa WHERE id = ${req.params.id}`;
    if (!row) return res.status(404).json({ mensaje: 'No encontrado.' });

    await sql`DELETE FROM tarjeta_informativa WHERE id = ${req.params.id}`;
    await sql`
      INSERT INTO tarjeta_informativa_liberados (no_tarjeta, liberado_por, liberado_en)
      VALUES (${row.no_tarjeta}, ${req.user.username}, NOW())
      ON CONFLICT (no_tarjeta) DO NOTHING`;

    console.log(`🗑️   No. Tarjeta Informativa ${row.no_tarjeta} eliminado por ${req.user.username} — número liberado`);
    res.json({ mensaje: `Eliminado. El número ${row.no_tarjeta} quedó libre para reutilizarse.` });
  } catch (err) {
    manejarError(res, err, 'No se pudo eliminar el registro.');
  }
});

/* ══ POST /api/oficios/generar-pdf ══ */
app.post('/api/oficios/generar-pdf', verifyToken, async (req, res) => {
  try {
    const { ids } = req.body;

    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 4)
      return res.status(400).json({ mensaje: 'Debes seleccionar entre 1 y 4 registros.' });

    if (!process.env.APPS_SCRIPT_URL)
      return res.status(500).json({ mensaje: 'APPS_SCRIPT_URL no está configurada en el servidor.' });

    const oficios = [];
    for (const id of ids) {
      const [row] = await sql`SELECT * FROM oficios WHERE id = ${id}`;
      if (!row) return res.status(404).json({ mensaje: `Oficio con id ${id} no encontrado.` });
      oficios.push(row);
    }

    // Turno generado: deja sugeridas área e instrucción (según el historial) a los
    // oficios por turnar, para que la ventana de Turnar ya salga llena. No se toca
    // turnado_a para que el área no vea el oficio antes de turnarlo.
    // Casi siempre ya vienen calculadas en segundo plano (precalcularSugerencias):
    // solo se calculan aquí las que falten, con 15 s como máximo; si la lectura
    // completa del documento no alcanza, el PDF sale con la sugerencia rápida
    // (solo historial) y la completa se guarda al terminar, para Turnar.
    await Promise.all(oficios.map(async (o) => {
      if (o.estatus !== 'por_turnar' || o.turnado_a || o.area_sugerida) return;
      const completa = sugerirYGuardar(o);
      const tope = new Promise(r => setTimeout(() => r(null), 15000));
      let sug = await Promise.race([completa, tope]);
      if (!sug) {
        try { sug = (await sugerirTurnoDeTexto(o)).sugerencia; } catch { sug = null; }
      }
      if (sug?.area) { o.area_sugerida = sug.area; o.instruccion_sugerida = sug.instruccion || ''; }
    }));

    const registros = oficios.map(o => ({
      fecha:      formatearFechaMX(o.f_oficio),
      referencia: o.numero || '',
      remitente:  o.remitente || '',
      asunto:     o.descripcion || '',
      control:    o.n_control || '',
      area:       o.turnado_a || o.area_sugerida || '',
      instruccion: o.instruccion || o.instruccion_sugerida || '',
    }));

    const data = await llamarAppsScript({ registros });

    const [guardado] = await sql`
      INSERT INTO pdfs_generados (oficio_ids, folios, url, file_id, generado_por, area)
      VALUES (${ids}, ${data.folios}, ${data.url}, ${data.fileId || null}, ${req.user.username}, ${req.user.area || null})
      RETURNING *`;


    console.log(`📄  PDF generado por ${req.user.username} (${req.user.area || 'sin área'}) — N. Control: ${data.folios.join(', ')}`);
    res.json(guardado);

  } catch (err) {
    manejarError(res, err, 'Error al generar el PDF.');
  }
});

/* ══ DELETE /api/pdfs-generados/:id ══ */
app.delete('/api/pdfs-generados/:id', verifyToken, async (req, res) => {
  try {
    const [row] = await sql`SELECT * FROM pdfs_generados WHERE id = ${req.params.id}`;
    if (!row) return res.status(404).json({ mensaje: 'No encontrado.' });

    const { rol, area } = req.user;
    const puedeBorrar = rol === 'admin' || (row.area != null && row.area === area);
    if (!puedeBorrar) return res.status(403).json({ mensaje: 'Sin acceso.' });

    if (row.file_id && process.env.APPS_SCRIPT_URL) {
      try {
        const resp = await fetch(process.env.APPS_SCRIPT_URL, {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body:    JSON.stringify({ action: 'eliminar', fileId: row.file_id }),
          redirect: 'follow',
        });
        const data = await resp.json();
        if (!data.ok) console.warn('⚠️  No se pudo borrar el archivo en Drive:', data.error);
      } catch (driveErr) {
        console.warn('⚠️  Error al intentar borrar el archivo en Drive:', driveErr.message);
      }
    }

    await sql`DELETE FROM pdfs_generados WHERE id = ${req.params.id}`;
    console.log(`🗑️   PDF generado (id ${req.params.id}) eliminado del historial.`);
    res.json({ mensaje: 'Eliminado correctamente.' });
  } catch (err) {
    manejarError(res, err, 'No se pudo eliminar el PDF.');
  }
});

/* ══ GET /api/pdfs-generados/:id/token ══
   Para verlos en el visor de la página (js/visor-documento.js): mismo patrón
   que /doc-token/:slot — un enlace de un solo propósito, válido 3 minutos,
   que se canjea en /api/pdfs-generados-archivo/:token. ══ */
app.get('/api/pdfs-generados/:id/token', verifyToken, async (req, res) => {
  try {
    const [row] = await sql`SELECT id, area FROM pdfs_generados WHERE id = ${req.params.id}`;
    if (!row) return res.status(404).json({ mensaje: 'No encontrado.' });
    const { rol, area } = req.user;
    if (rol !== 'admin' && row.area !== area) return res.status(403).json({ mensaje: 'Sin acceso.' });
    const token = jwt.sign({ propósito: 'pdf_generado', pdfId: row.id }, process.env.JWT_SECRET, { expiresIn: '3m' });
    res.json({ url: `/api/pdfs-generados-archivo/${token}` });
  } catch (err) {
    manejarError(res, err, 'No se pudo generar el enlace del PDF.');
  }
});

/* ══ GET /api/pdfs-generados-archivo/:token ══
   Entrega el PDF desde Drive (el servidor lo pide; el archivo es privado),
   igual que /api/docs/:token. Si Drive no responde, redirige al enlace. ══ */
app.get('/api/pdfs-generados-archivo/:token', async (req, res) => {
  try {
    let payload;
    try { payload = jwt.verify(req.params.token, process.env.JWT_SECRET); }
    catch { return res.status(401).send('Enlace inválido o expirado.'); }
    if (payload?.propósito !== 'pdf_generado') return res.status(401).send('Enlace inválido.');

    const [row] = await sql`SELECT * FROM pdfs_generados WHERE id = ${payload.pdfId}`;
    if (!row) return res.status(404).send('No encontrado.');
    const fileId = row.file_id || idArchivoDrive(row.url || '');
    if (fileId && await enviarDesdeDrive(res, fileId)) return;
    if (fileId) {
      try {
        const doc = await llamarAppsScript({ action: 'obtenerDocumento', fileId }, { intentos: 2, timeoutMs: 45000 });
        const nombre = String(doc.nombre || 'listado.pdf').replace(/["\r\n]/g, '');
        res.set('Content-Type', doc.mimeType || 'application/pdf');
        res.set('Content-Disposition', `inline; filename="${nombre.replace(/[^\x20-\x7E]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(nombre)}`);
        res.set('Cache-Control', 'private, no-store');
        return res.send(Buffer.from(doc.contenidoBase64, 'base64'));
      } catch (errDrive) {
        console.warn(`⚠️  No se pudo entregar el PDF generado desde Drive (${errDrive.message}); se redirige al enlace.`);
      }
    }
    if (row.url) return res.redirect(302, row.url);
    res.status(404).send('PDF no disponible.');
  } catch (err) {
    manejarError(res, err, 'No se pudo abrir el PDF.');
  }
});

/* ══ GET /api/pdfs-generados ══ */
app.get('/api/pdfs-generados', verifyToken, async (req, res) => {
  try {
    const { rol, area } = req.user;
    const rows = rol === 'admin'
      ? await sql`SELECT * FROM pdfs_generados ORDER BY created_at DESC LIMIT 50`
      : await sql`SELECT * FROM pdfs_generados WHERE area = ${area} ORDER BY created_at DESC LIMIT 50`;
    res.json(rows);
  } catch (err) {
    manejarError(res, err, 'No se pudo obtener el historial de PDFs.');
  }
});

function formatearFechaMX(fecha) {
  if (!fecha) return '';
  const d = fecha instanceof Date ? fecha : new Date(fecha);
  if (isNaN(d.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}

/* ══════════════════════════════════════════════════════
   MÓDULO: SALAS (dentro de Coordinación)
   Catálogo de salas + apartados por fecha y rango de hora
   (hora_inicio/hora_fin). Igual que No. de Oficio / Circular /
   Tarjeta Informativa, exclusivo de Coordinación Administrativa
   (onlyGestionCompleta). La restricción EXCLUDE USING gist en la
   BD es lo que impide traslapes reales entre rangos — aquí solo
   se traduce el error 23P01 a un mensaje claro para el usuario.
   ══════════════════════════════════════════════════════ */

/* ══ GET /api/salas — catálogo de salas ══ */
app.get('/api/salas', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM salas ORDER BY nombre ASC`;
    res.json(rows);
  } catch (err) {
    manejarError(res, err, 'No se pudieron obtener las salas.');
  }
});

/* ══ POST /api/salas — registrar sala nueva. Body: { nombre } ══ */
app.post('/api/salas', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const nombre = req.body?.nombre?.trim();
    if (!nombre) return res.status(400).json({ mensaje: 'El nombre de la sala es obligatorio.' });

    const [nueva] = await sql`
      INSERT INTO salas (nombre) VALUES (${nombre}) RETURNING *`;

    res.status(201).json(nueva);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ mensaje: 'Ya existe una sala con ese nombre.' });
    }
    manejarError(res, err, 'Error al registrar la sala.');
  }
});

/* ══ DELETE /api/salas/:id — eliminar una sala del catálogo.
   Antes de borrar, cualquier apartado vigente de esa sala se registra
   en salas_historial (motivo "sala_eliminada") para que no desaparezca
   sin dejar rastro. Después, ON DELETE CASCADE en salas_apartados
   limpia esos apartados junto con la sala. */
app.delete('/api/salas/:id', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const [sala] = await sql`SELECT * FROM salas WHERE id = ${req.params.id}`;
    if (!sala) return res.status(404).json({ mensaje: 'Sala no encontrada.' });

    const apartados = await sql`SELECT * FROM salas_apartados WHERE sala_id = ${sala.id}`;
    for (const ap of apartados) {
      await sql`
        INSERT INTO salas_historial (sala_id, sala_nombre, fecha, hora_inicio, hora_fin, personas, descripcion, no_oficio, creado_por, motivo_eliminacion, eliminado_por)
        VALUES (${ap.sala_id}, ${sala.nombre}, ${ap.fecha}, ${ap.hora_inicio}, ${ap.hora_fin}, ${ap.personas}, ${ap.descripcion}, ${ap.no_oficio}, ${ap.creado_por}, 'sala_eliminada', ${req.user.username})`;
    }

    await sql`DELETE FROM salas WHERE id = ${sala.id}`;
    res.json({ ok: true });
  } catch (err) {
    manejarError(res, err, 'Error al eliminar la sala.');
  }
});

/* ══ GET /api/salas/proximo-folio-nota — sugerencia del número de
   tarjeta (Nota) para el próximo apartado, MÁS la lista de folios ya
   usados (para que el frontend avise si se repite uno, sin bloquear
   nada — los duplicados están permitidos a propósito).
   Sugerencia = el folio numérico más alto que exista (en apartados
   vigentes o en el historial) + 1. Es solo eso, un cálculo de lectura:
   no reserva nada ni toca ninguna secuencia, así que se puede pedir
   tantas veces como se quiera sin gastar folios. Si la persona edita
   el número antes de apartar la sala, ese valor manual es el que se
   usa (ver POST /api/salas/apartados) y la SIGUIENTE sugerencia sale
   de ahí en adelante (max+1), tal como se pidió. ══ */
app.get('/api/salas/proximo-folio-nota', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    // Salas usa el consecutivo de No. Tarjeta Informativa (al apartar se
    // crea ese registro con el mismo número).
    const siguiente = await verSiguienteTarjeta();
    const usados = await sql`
      SELECT no_tarjeta AS folio_nota FROM tarjeta_informativa
      UNION
      SELECT folio_nota FROM salas_apartados WHERE folio_nota IS NOT NULL
      UNION
      SELECT folio_nota FROM salas_historial WHERE folio_nota IS NOT NULL`;
    res.json({ siguiente, usados: usados.map(r => r.folio_nota) });
  } catch (err) {
    manejarError(res, err, 'No se pudo calcular el siguiente número de Tarjeta Informativa.');
  }
});

/* ══ GET /api/salas/apartados — trae todos los apartados vigentes
   (de todas las salas), ordenados del más próximo al más lejano,
   para el tendedero de tarjetas. ══ */
app.get('/api/salas/apartados', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const rows = await sql`
      SELECT sa.*, s.nombre AS sala_nombre
      FROM salas_apartados sa
      JOIN salas s ON s.id = sa.sala_id
      ORDER BY sa.fecha ASC, sa.hora_inicio ASC`;

    res.json(rows);
  } catch (err) {
    manejarError(res, err, 'No se pudieron obtener los apartados.');
  }
});

/* ══ POST /api/salas/apartados — apartar una sala.
   Body: { sala_id, fecha, hora_inicio, hora_fin, personas, descripcion,
           no_oficio, prestamo }
   Se espera a que el PDF de la Nota esté listo (Gemini + Apps Script,
   con sus reintentos — puede tardar del orden de 10-20s) ANTES de
   responder: el registro no se da por creado hasta que folio y PDF
   están completos, para que en pantalla nunca aparezca un apartado "a
   medias". El frontend cubre esta espera con la ventana "Apartando
   sala…". Si Drive/Apps Script falla incluso tras los reintentos, el
   apartado se guarda igual — solo queda sin nota_pdf_url. ══ */
app.post('/api/salas/apartados', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const { sala_id, fecha, fechas: fechasBody, hora_inicio, hora_fin, personas, descripcion, no_oficio, prestamo } = req.body || {};
    // Un apartado puede abarcar VARIOS días a la misma hora (`fechas`);
    // con `fecha` sola funciona exactamente como siempre.
    const fechas = normalizarFechasApartado(fechasBody, fecha);
    if (fechas === null) return res.status(400).json({ mensaje: 'Alguna de las fechas no es válida.' });
    if (!sala_id || !fechas.length || !hora_inicio || !hora_fin) {
      return res.status(400).json({ mensaje: 'Sala, fecha, hora de inicio y hora de fin son obligatorios.' });
    }
    if (fechas.length > MAX_DIAS_APARTADO) {
      return res.status(400).json({ mensaje: `Un apartado puede abarcar máximo ${MAX_DIAS_APARTADO} días.` });
    }
    if (hora_fin <= hora_inicio) {
      return res.status(400).json({ mensaje: 'La hora de fin debe ser posterior a la hora de inicio.' });
    }
    const numPersonas = parseInt(personas, 10);
    if (!Number.isInteger(numPersonas) || numPersonas < 1) {
      return res.status(400).json({ mensaje: 'Indica cuántas personas ocuparán la sala (mínimo 1).' });
    }
    const desc = descripcion?.trim();
    if (!desc) {
      return res.status(400).json({ mensaje: 'La descripción del evento es obligatoria.' });
    }
    const oficio = no_oficio?.trim() || null;
    const solicitudPrestamo = prestamo?.trim() || null;

    const [sala] = await sql`SELECT nombre FROM salas WHERE id = ${sala_id}`;
    if (!sala) return res.status(409).json({ mensaje: 'Esa sala ya no existe — actualiza la página y vuelve a intentar.' });

    // Con varios días se revisan los choques ANTES de gastar un folio y
    // generar el PDF, y se dice exactamente qué días están ocupados.
    // (La exclusión de la BD sigue siendo la garantía final ante carreras.)
    const ocupados = await sql`
      SELECT DISTINCT fecha FROM salas_apartados
      WHERE sala_id = ${sala_id} AND fecha = ANY(${fechas}::date[])
        AND hora_inicio < ${hora_fin}::time AND hora_fin > ${hora_inicio}::time
      ORDER BY fecha`;
    if (ocupados.length) {
      const dias = ocupados.map(o => {
        const [a, m, d] = o.fecha.toISOString().slice(0, 10).split('-');
        return `${d}/${m}/${a}`;
      }).join(', ');
      return res.status(409).json({ mensaje: `Esa sala ya está ocupada en ese horario el ${dias}. Elige otro rango o quita ese día.` });
    }

    // El número de la tarjeta (folio de la Nota) se puede editar en el
    // formulario antes de apartar — si viene, se usa TAL CUAL (se
    // permiten duplicados a propósito, el frontend solo avisa). Si no
    // viene (o llega vacío), se cae al automático de siempre.
    // El número es el consecutivo de No. Tarjeta Informativa. Si la persona
    // dejó el sugerido (o nada), se toma de la secuencia; si escribió otro
    // a mano, se respeta tal cual (y se crea su registro si aún no existe).
    const folioManual = normalizarFolioNota(req.body.folio_nota);
    const usaConsecutivo = !folioManual || folioManual === await verSiguienteTarjeta();
    const folioNota = usaConsecutivo ? await siguienteTarjetaAutomatico() : folioManual;
    const [{ url: notaPdfUrl, motivo: notaMotivo }, asuntoTarjeta] = await Promise.all([
      generarNotaSalaPDF({
        notj: folioNota, sala: sala.nombre, np: numPersonas,
        horaInicio: hora_inicio, horaFin: hora_fin, fecha: fechas, descripcion: desc, prestamo: solicitudPrestamo,
      }),
      redactarAsuntoTarjetaSala({ sala: sala.nombre, personas: numPersonas, descripcion: desc, noOficio: oficio }),
    ]);

    // Una fila por día (así los choques, el vencimiento y el historial
    // siguen funcionando por día), TODAS en una sola transacción: o se
    // aparta cada día o ninguno. Comparten folio, PDF y creado_en (NOW()
    // es el mismo dentro de la transacción) — el frontend las junta en
    // una sola tarjeta con esos datos.
    let resultados;
    try {
      resultados = await sql.transaction(fechas.map(f => sql`
        INSERT INTO salas_apartados
          (sala_id, fecha, hora_inicio, hora_fin, personas, descripcion, no_oficio, prestamo, folio_nota, nota_pdf_url, creado_por)
        VALUES
          (${sala_id}, ${f}, ${hora_inicio}, ${hora_fin}, ${numPersonas}, ${desc}, ${oficio}, ${solicitudPrestamo}, ${folioNota}, ${notaPdfUrl}, ${req.user.username})
        RETURNING id`));
    } catch (errApartado) {
      // No se apartó: el número tomado de la secuencia queda libre para reasignarse.
      if (usaConsecutivo) {
        await sql`INSERT INTO tarjeta_informativa_liberados (no_tarjeta, liberado_por, liberado_en)
                  VALUES (${folioNota}, ${req.user.username}, NOW()) ON CONFLICT (no_tarjeta) DO NOTHING`.catch(() => {});
      }
      throw errApartado;
    }
    const ids = resultados.map(r => r[0].id);

    // Registro en No. Tarjeta Informativa (fecha y hora de México en que se genera).
    let tarjetaError = null;
    try {
      const ahora = new Date();
      const fechaMx = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ahora);
      const horaMx = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Mexico_City', hour: '2-digit', minute: '2-digit', hour12: false }).format(ahora);
      const [yaExiste] = await sql`SELECT id FROM tarjeta_informativa WHERE no_tarjeta = ${folioNota}`;
      if (!yaExiste) {
        await sql`DELETE FROM tarjeta_informativa_liberados WHERE no_tarjeta = ${folioNota}`;
        await sql`
          INSERT INTO tarjeta_informativa (no_tarjeta, fecha, a_quien_se_dirige, asunto, area_solicitante, solicitante, hora, creado_por)
          VALUES (${folioNota}, ${fechaMx}, ${TARJETA_SALA.a_quien_se_dirige}, ${asuntoTarjeta},
                  ${TARJETA_SALA.area_solicitante}, ${TARJETA_SALA.solicitante}, ${horaMx}, ${req.user.username})`;
        console.log(`✅  Tarjeta Informativa ${folioNota} creada automáticamente al apartar ${sala.nombre}`);
      }
    } catch (errTarjeta) {
      tarjetaError = 'La sala se apartó, pero no se pudo crear el registro en No. Tarjeta Informativa.';
      console.error('⚠️  Tarjeta Informativa automática:', errTarjeta);
    }

    const filas = await sql`
      SELECT sa.*, s.nombre AS sala_nombre
      FROM salas_apartados sa JOIN salas s ON s.id = sa.sala_id
      WHERE sa.id = ANY(${ids})
      ORDER BY sa.fecha ASC`;

    res.status(201).json({ ...filas[0], apartados: filas, fechas, nota_error: notaPdfUrl ? null : notaMotivo, tarjeta_error: tarjetaError });
  } catch (err) {
    if (err.code === '23503') {
      return res.status(409).json({ mensaje: 'Esa sala ya no existe — actualiza la página y vuelve a intentar.' });
    }
    if (err.code === '23P01') {
      return res.status(409).json({ mensaje: 'Esa sala ya está ocupada en ese horario. Elige otro rango.' });
    }
    manejarError(res, err, 'Error al apartar la sala.');
  }
});

/* ══ PUT /api/salas/apartados/:id — editar un apartado existente.
   Mismas validaciones y mismo manejo de traslapes que al crear uno
   nuevo; la exclusión por rango en la BD también aplica en la edición
   (compara contra las demás filas, no contra sí misma). ══ */
app.put('/api/salas/apartados/:id', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const { sala_id, fecha, hora_inicio, hora_fin, personas, descripcion, no_oficio, prestamo, ids } = req.body || {};
    // Tarjeta de varios días: `ids` trae todas sus filas; los datos comunes
    // (sala, horario, personas, descripción…) se aplican a todas y cada día
    // conserva su propia fecha.
    const idsGrupo = Array.isArray(ids) ? [...new Set(ids.map(Number).filter(Number.isInteger))] : [];
    const esGrupo = idsGrupo.length > 1;
    if (!sala_id || (!esGrupo && !fecha) || !hora_inicio || !hora_fin) {
      return res.status(400).json({ mensaje: 'Sala, fecha, hora de inicio y hora de fin son obligatorios.' });
    }
    if (hora_fin <= hora_inicio) {
      return res.status(400).json({ mensaje: 'La hora de fin debe ser posterior a la hora de inicio.' });
    }
    const numPersonas = parseInt(personas, 10);
    if (!Number.isInteger(numPersonas) || numPersonas < 1) {
      return res.status(400).json({ mensaje: 'Indica cuántas personas ocuparán la sala (mínimo 1).' });
    }
    const desc = descripcion?.trim();
    if (!desc) {
      return res.status(400).json({ mensaje: 'La descripción del evento es obligatoria.' });
    }
    const oficio = no_oficio?.trim() || null;
    const solicitudPrestamo = prestamo?.trim() || null;

    if (esGrupo) {
      if (idsGrupo.length > MAX_DIAS_APARTADO) return res.status(400).json({ mensaje: 'Demasiados días en un solo apartado.' });
      const actualizados = await sql`
        UPDATE salas_apartados
        SET sala_id = ${sala_id}, hora_inicio = ${hora_inicio}, hora_fin = ${hora_fin},
            personas = ${numPersonas}, descripcion = ${desc}, no_oficio = ${oficio}, prestamo = ${solicitudPrestamo}
        WHERE id = ANY(${idsGrupo})
        RETURNING id`;
      if (!actualizados.length) return res.status(404).json({ mensaje: 'Apartado no encontrado.' });
      const filas = await sql`
        SELECT sa.*, s.nombre AS sala_nombre
        FROM salas_apartados sa JOIN salas s ON s.id = sa.sala_id
        WHERE sa.id = ANY(${idsGrupo}) ORDER BY sa.fecha ASC`;
      return res.json({ ...filas[0], apartados: filas });
    }

    // No se regenera el PDF de la Nota al editar (folio_nota/nota_pdf_url
    // quedan igual) — evitaría gastar un folio nuevo cada vez que se
    // corrige un dato. Si hace falta regenerarla, se hace aparte.
    const rows = await sql`
      UPDATE salas_apartados
      SET sala_id = ${sala_id}, fecha = ${fecha}, hora_inicio = ${hora_inicio}, hora_fin = ${hora_fin},
          personas = ${numPersonas}, descripcion = ${desc}, no_oficio = ${oficio}, prestamo = ${solicitudPrestamo}
      WHERE id = ${req.params.id}
      RETURNING id`;
    if (!rows[0]) return res.status(404).json({ mensaje: 'Apartado no encontrado.' });

    const [conNombre] = await sql`
      SELECT sa.*, s.nombre AS sala_nombre
      FROM salas_apartados sa JOIN salas s ON s.id = sa.sala_id
      WHERE sa.id = ${req.params.id}`;

    res.json(conNombre);
  } catch (err) {
    if (err.code === '23503') {
      return res.status(409).json({ mensaje: 'Esa sala ya no existe — actualiza la página y vuelve a intentar.' });
    }
    if (err.code === '23P01') {
      return res.status(409).json({ mensaje: 'Esa sala ya está ocupada en ese horario. Elige otro rango.' });
    }
    manejarError(res, err, 'Error al guardar los cambios del apartado.');
  }
});

/* ══ DELETE /api/salas/apartados/:id — quitar una tarjeta.
   Antes de borrar, registra el apartado en salas_historial. El motivo
   ("vencido" o "cancelado") se calcula en el servidor comparando la
   hora de FIN del apartado (el evento no se considera terminado hasta
   entonces) contra el momento real de borrado, para no depender de lo
   que diga el cliente. ══ */
app.delete('/api/salas/apartados/:id', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const [apartado] = await sql`
      SELECT sa.*, s.nombre AS sala_nombre
      FROM salas_apartados sa JOIN salas s ON s.id = sa.sala_id
      WHERE sa.id = ${req.params.id}`;
    if (!apartado) return res.status(404).json({ mensaje: 'Apartado no encontrado.' });

    const finApartado = new Date(`${apartado.fecha.toISOString().slice(0, 10)}T${apartado.hora_fin}`);
    const motivoEliminacion = finApartado < new Date() ? 'vencido' : 'cancelado';

    await sql`
      INSERT INTO salas_historial (sala_id, sala_nombre, fecha, hora_inicio, hora_fin, personas, descripcion, no_oficio, prestamo, folio_nota, nota_pdf_url, creado_por, motivo_eliminacion, eliminado_por)
      VALUES (${apartado.sala_id}, ${apartado.sala_nombre}, ${apartado.fecha}, ${apartado.hora_inicio}, ${apartado.hora_fin}, ${apartado.personas}, ${apartado.descripcion}, ${apartado.no_oficio}, ${apartado.prestamo}, ${apartado.folio_nota}, ${apartado.nota_pdf_url}, ${apartado.creado_por}, ${motivoEliminacion}, ${req.user.username})`;

    await sql`DELETE FROM salas_apartados WHERE id = ${req.params.id}`;
    res.json({ ok: true, motivo_eliminacion: motivoEliminacion });
  } catch (err) {
    manejarError(res, err, 'Error al cancelar el apartado.');
  }
});

/* ══ POST /api/salas/apartados/regenerar-nota — vuelve a generar el PDF de la
   Nota de una tarjeta que quedó sin él (Drive falló al apartarla). Usa el
   MISMO folio (no gasta uno nuevo) y deja el PDF en todos los días de la
   tarjeta. Body: { ids: [..] }. ══ */
app.post('/api/salas/apartados/regenerar-nota', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(Number).filter(Number.isInteger))] : [];
    if (!ids.length || ids.length > MAX_DIAS_APARTADO) return res.status(400).json({ mensaje: 'Indica qué apartado regenerar.' });

    const filas = await sql`
      SELECT sa.*, s.nombre AS sala_nombre
      FROM salas_apartados sa JOIN salas s ON s.id = sa.sala_id
      WHERE sa.id = ANY(${ids}) ORDER BY sa.fecha ASC`;
    if (!filas.length) return res.status(404).json({ mensaje: 'Apartado no encontrado.' });
    const a = filas[0];
    if (!a.folio_nota) return res.status(409).json({ mensaje: 'Este apartado no tiene número de Nota.' });

    const { url, motivo } = await generarNotaSalaPDF({
      notj: a.folio_nota, sala: a.sala_nombre, np: a.personas,
      horaInicio: a.hora_inicio, horaFin: a.hora_fin,
      fecha: filas.map(f => f.fecha), descripcion: a.descripcion || '', prestamo: a.prestamo,
      fechaRegistro: a.creado_en,
    });
    if (!url) return res.status(502).json({ mensaje: motivo || 'No se pudo generar el PDF.' });

    await sql`UPDATE salas_apartados SET nota_pdf_url = ${url} WHERE id = ANY(${filas.map(f => f.id)})`;
    res.json({ ok: true, nota_pdf_url: url });
  } catch (err) {
    manejarError(res, err, 'No se pudo regenerar la Nota.');
  }
});

/* ══ POST /api/salas/apartados/eliminar — quitar una tarjeta de VARIOS
   días de una sola vez. Body: { ids: [..] }. Igual que el DELETE de un
   solo día: cada día queda en salas_historial (con "vencido" o
   "cancelado" según ya haya pasado su hora de fin) y todo ocurre en una
   sola transacción. ══ */
app.post('/api/salas/apartados/eliminar', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(Number).filter(Number.isInteger))] : [];
    if (!ids.length || ids.length > MAX_DIAS_APARTADO) {
      return res.status(400).json({ mensaje: 'Indica qué días quitar.' });
    }
    const apartados = await sql`
      SELECT sa.*, s.nombre AS sala_nombre
      FROM salas_apartados sa JOIN salas s ON s.id = sa.sala_id
      WHERE sa.id = ANY(${ids})`;
    if (!apartados.length) return res.status(404).json({ mensaje: 'Apartado no encontrado.' });

    const ahora = new Date();
    const consultas = apartados.map(a => {
      const fin = new Date(`${a.fecha.toISOString().slice(0, 10)}T${a.hora_fin}`);
      const motivo = fin < ahora ? 'vencido' : 'cancelado';
      return sql`
        INSERT INTO salas_historial (sala_id, sala_nombre, fecha, hora_inicio, hora_fin, personas, descripcion, no_oficio, prestamo, folio_nota, nota_pdf_url, creado_por, motivo_eliminacion, eliminado_por)
        VALUES (${a.sala_id}, ${a.sala_nombre}, ${a.fecha}, ${a.hora_inicio}, ${a.hora_fin}, ${a.personas}, ${a.descripcion}, ${a.no_oficio}, ${a.prestamo}, ${a.folio_nota}, ${a.nota_pdf_url}, ${a.creado_por}, ${motivo}, ${req.user.username})`;
    });
    consultas.push(sql`DELETE FROM salas_apartados WHERE id = ANY(${apartados.map(a => a.id)})`);
    await sql.transaction(consultas);

    res.json({ ok: true, eliminados: apartados.length });
  } catch (err) {
    manejarError(res, err, 'Error al cancelar el apartado.');
  }
});

/* ══ GET /api/salas/historial — bitácora de tarjetas eliminadas ══ */
app.get('/api/salas/historial', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const rows = await sql`SELECT * FROM salas_historial ORDER BY eliminado_en DESC LIMIT 200`;
    res.json(rows);
  } catch (err) {
    manejarError(res, err, 'No se pudo obtener el historial de salas.');
  }
});

/* ══ DELETE /api/salas/historial/:id — borrar un registro del historial ══ */
/* Al eliminar PERMANENTEMENTE un registro del historial (el que ya trae
   fecha/motivo/quién lo quitó), si tenía folio de Nota se libera: queda
   disponible para que siguienteNotaAutomatica() lo reasigne en la
   siguiente sala apartada, en vez de perderse para siempre. */
app.delete('/api/salas/historial/:id', verifyToken, onlyGestionCompleta, async (req, res) => {
  try {
    const rows = await sql`DELETE FROM salas_historial WHERE id = ${req.params.id} RETURNING folio_nota`;
    if (!rows[0]) return res.status(404).json({ mensaje: 'Registro de historial no encontrado.' });

    if (rows[0].folio_nota) {
      await sql`
        INSERT INTO nota_liberados (folio_nota, liberado_por)
        VALUES (${rows[0].folio_nota}, ${req.user.username})
        ON CONFLICT (folio_nota) DO NOTHING`;
    }

    res.json({ ok: true });
  } catch (err) {
    manejarError(res, err, 'Error al eliminar el registro del historial.');
  }
});

/* ══ Cualquier ruta /api no reconocida responde en JSON ══
   Sin esto, una URL de API mal escrita o un endpoint que ya no existe
   caía en el 404 HTML por defecto de Express, y el frontend (que
   siempre espera JSON de /api/*) truena al intentar leerlo. */
/* ══ CONTROL DE ASISTENCIA (RH) — ver asistencia.js ══ */
registrarAsistencia(app, { sql, verifyToken, manejarError });

/* ══ AGENDA (Coordinación) — ver agenda.js ══ */
registrarAgenda(app, { sql, verifyToken, onlyGestionCompleta, manejarError });
registrarAgendaPersonal(app, { sql, verifyToken, manejarError });

app.use('/api', (req, res) => res.status(404).json({ mensaje: 'Ruta no encontrada.' }));

/* ══ Manejador de errores global ══
   Sin este manejador, un error ocurrido en un middleware ANTES de
   llegar a la ruta —el caso más común es multer, al procesar un
   archivo adjunto que excede el tamaño máximo (50 MB) o que no pasa
   el fileFilter— terminaba respondido con la página de error HTML por
   defecto de Express, y el frontend truena al intentar interpretarla
   como JSON ("Unexpected token '<', "<!DOCTYPE "... is not valid
   JSON"). Ahora cualquier error, multer incluido, siempre se responde
   en JSON con un mensaje claro para el usuario. Debe ir al final,
   después de todas las rutas. */
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const mensaje = err.code === 'LIMIT_FILE_SIZE'
      ? `El archivo supera el tamaño máximo permitido (${TAMANO_MAXIMO_MB} MB).`
      : 'No se pudo procesar el archivo adjunto. Verifica que sea un PDF, Word o imagen válido.';
    return res.status(400).json({ mensaje });
  }
  if (err.message === 'Origen no permitido por CORS.') {
    return res.status(403).json({ mensaje: err.message });
  }
  console.error(err);
  res.status(500).json({ mensaje: PROD ? 'Error inesperado en el servidor.' : err.message });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  setTimeout(() => historialTurnos().catch(e => console.warn('⚠️  Precargar historial de turnos:', e.message)), 5000);
  console.log('');
  console.log('╔══════════════════════════════════════════╗');
  console.log(`║  ✅  Servidor SBIS activo                ║`);
  console.log(`║  🌐  http://localhost:${PORT}              ║`);
  console.log(`║  🗄️   NeonDB conectado                   ║`);
  console.log(`║  🔐  JWT Auth + rate-limit + CORS restringido ║`);
  console.log('╚══════════════════════════════════════════╝');
  console.log('');
});

/* ═══════════════════════════════════════════════════
   CONTROL DE ASISTENCIA (Recursos Humanos)
   Reemplaza el libro «Incidencias_2026» de Google Sheets y el armado
   a mano del «RI REGISTRO DE INCIDENCIAS … DE LA SEBISO»:

   · asis_personal     catálogo del personal (núm., RFC, nombre, clasificación…)
   · asis_incidencias  cada incidencia capturada (tipo, fechas, quincena a aplicar)
   · asis_ri_generados quincenas cuyo RI ya se generó (para que lo capturado
                       tarde caiga solo en la quincena que sigue abierta)

   El RI sale directo en PDF con el formato que se entrega a la Dirección
   General de Recursos Humanos de la Oficialía Mayor: logos, encabezado,
   páginas de 20 renglones, tipos con su nombre oficial («COMISIÓN»,
   «ASISTENCIA MÉDICA») y fechas en texto («17, 18 Y 19 DE NOVIEMBRE»).

   Solo lo ven los usuarios de USUARIOS_ASISTENCIA.
   ═══════════════════════════════════════════════════ */
import PDFDocument from 'pdfkit';
import JSZip from 'jszip';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const DIR_ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets', 'asistencia');

/* 16 = Francisco (R. Humanos). */
export const USUARIOS_ASISTENCIA = [16];

/* Catálogo de incidencias (el mismo del libro de Google Sheets).
   seccion: 'ri' va en el Registro de Incidencias; 'lic' en el reporte de Licencias.
   impreso: cómo aparece en el documento entregado. */
export const TIPOS = [
  { tipo: 'ASISTENCIA INTERMEDIA',                     seccion: 'ri',  impreso: 'ASISTENCIA MÉDICA',  orden: 1 },
  { tipo: 'ASISTENCIA MÉDICA COMPLETA',                seccion: 'ri',  impreso: 'ASISTENCIA MÉDICA',  orden: 1 },
  { tipo: 'ASISTENCIA MÉDICA SALIDA',                  seccion: 'ri',  impreso: 'ASISTENCIA MÉDICA',  orden: 1 },
  { tipo: 'JUSTIFICACIÓN',                             seccion: 'ri',  impreso: 'JUSTIFICACIÓN',      orden: 2 },
  { tipo: 'PERMISO JUSTIFICADO',                       seccion: 'ri',  impreso: 'PERMISO JUSTIFICADO', orden: 3 },
  { tipo: 'DÍAS ECONÓMICOS',                           seccion: 'ri',  impreso: 'DÍAS ECONÓMICOS',    orden: 4 },
  { tipo: 'FALTAS',                                    seccion: 'ri',  impreso: 'FALTA',              orden: 5 },
  { tipo: 'VACACIONES PRIMER PERIODO ENERO-JUNIO',     seccion: 'ri',  impreso: 'VACACIONES',         orden: 6 },
  { tipo: 'VACACIONES SEGUNDO PERIODO (JULIO-OCTUBRE)',seccion: 'ri',  impreso: 'VACACIONES',         orden: 6 },
  { tipo: 'OFICIOS DE COMISIÓN',                       seccion: 'ri',  impreso: 'COMISIÓN',           orden: 9 },
  { tipo: 'LICENCIAS MEDICAS',                         seccion: 'lic', impreso: 'LICENCIA MÉDICA',    orden: 1 },
  { tipo: 'CUIDADOS MATERNOS',                         seccion: 'lic', impreso: 'CUIDADOS MATERNOS',  orden: 2 },
  { tipo: 'CUIDADOS HOSPITALARIOS',                    seccion: 'lic', impreso: 'CUIDADOS HOSPITALARIOS', orden: 3 },
  { tipo: 'LICENCIA CUIDADOS PATERNOS',                seccion: 'lic', impreso: 'LICENCIA CUIDADOS PATERNOS', orden: 4 },
  { tipo: 'LICENCIA POR LACTANCIA',                    seccion: 'lic', impreso: 'LICENCIA POR LACTANCIA', orden: 5 },
  { tipo: 'LICENCIA POR FALLECIMIENTO',                seccion: 'lic', impreso: 'LICENCIA POR FALLECIMIENTO', orden: 6 },
  { tipo: 'LICENCIA POR MATRIMONIO',                   seccion: 'lic', impreso: 'LICENCIA POR MATRIMONIO', orden: 7 },
  { tipo: 'LICENCIA POR ADOPCIÓN',                     seccion: 'lic', impreso: 'LICENCIA POR ADOPCIÓN', orden: 8 },
  { tipo: 'LICENCIA CON GOCE DE SUELDO',               seccion: 'lic', impreso: 'LICENCIA CON GOCE DE SUELDO', orden: 9 },
  { tipo: 'LICENCIA SIN GOCE DE SUELDO',               seccion: 'lic', impreso: 'LICENCIA SIN GOCE DE SUELDO', orden: 10 },
];
const TIPO = Object.fromEntries(TIPOS.map(t => [t.tipo, t]));

const MESES = ['ENERO', 'FEBRERO', 'MARZO', 'ABRIL', 'MAYO', 'JUNIO', 'JULIO', 'AGOSTO', 'SEPTIEMBRE', 'OCTUBRE', 'NOVIEMBRE', 'DICIEMBRE'];

/* ── Quincenas: clave «2026-11-2» = 2da quincena de noviembre de 2026 ── */
export function quincenaDe(fechaISO) {
  const [a, m, d] = String(fechaISO).slice(0, 10).split('-').map(Number);
  return `${a}-${String(m).padStart(2, '0')}-${d < 16 ? 1 : 2}`;
}
function parseQuincena(q) {
  const m = /^(\d{4})-(\d{2})-([12])$/.exec(q || '');
  return m ? { anio: +m[1], mes: +m[2], mitad: +m[3] } : null;
}
export function etiquetaQuincena(q) {
  const p = parseQuincena(q);
  return p ? `${p.mitad === 1 ? '1RA' : '2DA'} QUINCENA DE ${MESES[p.mes - 1]} DE ${p.anio}` : q;
}
function nombreArchivo(q, seccion) {
  const p = parseQuincena(q);
  const quin = `${p.mitad === 1 ? '1RA' : '2DA'} QUINCENA DE ${MESES[p.mes - 1]} ${p.anio}`;
  return seccion === 'lic'
    ? `LICENCIAS DE LA ${quin} DE LA SEBISO.pdf`
    : `RI REGISTRO DE INCIDENCIAS DE LA ${quin} DE LA SEBISO.pdf`;
}
const aXlsx = archivo => archivo.replace(/\.pdf$/i, '.xlsx');

/* ── Fechas en texto, como se escriben en el RI ──
   1 día      → «20 DE NOVIEMBRE»
   2 a 5 días → «17, 18 Y 19 DE NOVIEMBRE» (cambio de mes: «30 DE NOVIEMBRE Y 01 DE DICIEMBRE»)
   más días   → «DEL 06 AL 17 DE JULIO» */
export function fechasTexto(iniISO, finISO) {
  const ini = new Date(String(iniISO).slice(0, 10) + 'T12:00:00Z');
  const fin = new Date(String(finISO || iniISO).slice(0, 10) + 'T12:00:00Z');
  const dd = d => String(d.getUTCDate()).padStart(2, '0');
  const mes = d => MESES[d.getUTCMonth()];
  const unirY = arr => arr.length === 1 ? arr[0] : arr.slice(0, -1).join(', ') + ' Y ' + arr[arr.length - 1];
  const dias = [];
  for (let d = new Date(ini); d <= fin && dias.length < 400; d.setUTCDate(d.getUTCDate() + 1)) dias.push(new Date(d));
  if (dias.length <= 1) return `${dd(ini)} DE ${mes(ini)}`;
  if (dias.length > 5) {
    return ini.getUTCMonth() === fin.getUTCMonth()
      ? `DEL ${dd(ini)} AL ${dd(fin)} DE ${mes(fin)}`
      : `DEL ${dd(ini)} DE ${mes(ini)} AL ${dd(fin)} DE ${mes(fin)}`;
  }
  const grupos = [];
  for (const d of dias) {
    const g = grupos[grupos.length - 1];
    if (g && g.mes === d.getUTCMonth()) g.dias.push(dd(d)); else grupos.push({ mes: d.getUTCMonth(), dias: [dd(d)] });
  }
  const partes = grupos.map(g => `${unirY(g.dias)} DE ${MESES[g.mes]}`);
  return partes.length === 1 ? partes[0] : partes.slice(0, -1).join(', ') + ' Y ' + partes[partes.length - 1];
}

const limpiar = (v, max) => (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim().slice(0, max);
const esFecha = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

/* ═══════════════════════════════════════════════════ */
export function registrarAsistencia(app, { sql, verifyToken, manejarError }) {
  const ESQUEMA = (async () => {
    await sql`CREATE TABLE IF NOT EXISTS asis_personal (
      id            SERIAL PRIMARY KEY,
      num_empleado  VARCHAR(20),
      rfc           VARCHAR(20),
      ap_paterno    VARCHAR(80)  NOT NULL DEFAULT '',
      ap_materno    VARCHAR(80)  NOT NULL DEFAULT '',
      nombre        VARCHAR(120) NOT NULL,
      clasificacion VARCHAR(40),
      nivel         VARCHAR(20),
      adscripcion   VARCHAR(200),
      cargo         VARCHAR(200),
      horario       VARCHAR(60),
      en_ri         BOOLEAN NOT NULL DEFAULT TRUE,
      activo        BOOLEAN NOT NULL DEFAULT TRUE,
      creado        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;
    await sql`CREATE TABLE IF NOT EXISTS asis_incidencias (
      id            SERIAL PRIMARY KEY,
      personal_id   INTEGER NOT NULL REFERENCES asis_personal(id) ON DELETE CASCADE,
      tipo          VARCHAR(80) NOT NULL,
      fecha_inicio  DATE NOT NULL,
      fecha_fin     DATE NOT NULL,
      quincena      VARCHAR(10) NOT NULL,
      observaciones VARCHAR(400),
      creado_por    INTEGER,
      creado        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;
    await sql`CREATE INDEX IF NOT EXISTS asis_incidencias_quincena ON asis_incidencias (quincena)`;
    await sql`CREATE INDEX IF NOT EXISTS asis_incidencias_personal ON asis_incidencias (personal_id)`;
    await sql`CREATE TABLE IF NOT EXISTS asis_ri_generados (
      quincena   VARCHAR(10) PRIMARY KEY,
      generado   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      registros  INTEGER NOT NULL DEFAULT 0,
      usuario_id INTEGER
    )`;
    /* Cada PDF generado se guarda para consultarlo, descargarlo o borrarlo después. */
    await sql`CREATE TABLE IF NOT EXISTS asis_pdfs (
      id         SERIAL PRIMARY KEY,
      quincena   VARCHAR(10) NOT NULL,
      seccion    VARCHAR(5)  NOT NULL,
      archivo    VARCHAR(200) NOT NULL,
      registros  INTEGER NOT NULL DEFAULT 0,
      tamano     INTEGER NOT NULL DEFAULT 0,
      pdf        BYTEA NOT NULL,
      usuario_id INTEGER,
      generado   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;
    /* El mismo RI en Excel (formato de la plantilla de la Oficialía Mayor). */
    await sql`ALTER TABLE asis_pdfs ADD COLUMN IF NOT EXISTS xlsx BYTEA`;
  })().catch(err => console.error('⚠️  No se pudo preparar Control de Asistencia:', err.message));

  function soloAsistencia(req, res, next) {
    if (!USUARIOS_ASISTENCIA.includes(req.user?.id)) return res.status(403).json({ mensaje: 'Sin acceso a Control de Asistencia.' });
    next();
  }
  const guard = [verifyToken, soloAsistencia, async (req, res, next) => { await ESQUEMA; next(); }];

  /* ── Acceso y catálogos ── */
  app.get('/api/asistencia/acceso', verifyToken, (req, res) => {
    res.json({ ok: USUARIOS_ASISTENCIA.includes(req.user?.id) });
  });

  app.get('/api/asistencia/catalogos', guard, async (req, res) => {
    try {
      const ads = await sql`SELECT DISTINCT adscripcion FROM asis_personal WHERE adscripcion <> '' ORDER BY 1`;
      const gen = await sql`SELECT quincena, generado, registros FROM asis_ri_generados ORDER BY quincena DESC`;
      const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' });
      res.json({
        tipos: TIPOS.map(t => ({ tipo: t.tipo, seccion: t.seccion })),
        adscripciones: ads.map(r => r.adscripcion),
        generados: gen,
        hoy,
        quincenaActual: quincenaDe(hoy),
      });
    } catch (err) { manejarError(res, err, 'No se pudieron leer los catálogos.'); }
  });

  /* ── Personal ── */
  app.get('/api/asistencia/personal', guard, async (req, res) => {
    try {
      const filas = await sql`
        SELECT id, num_empleado, rfc, ap_paterno, ap_materno, nombre, clasificacion, nivel,
               adscripcion, cargo, horario, en_ri, activo
        FROM asis_personal ORDER BY activo DESC, nombre, ap_paterno, ap_materno`;
      res.json({ items: filas });
    } catch (err) { manejarError(res, err, 'No se pudo leer el personal.'); }
  });

  function datosPersona(b) {
    const d = {
      num_empleado: limpiar(b.num_empleado, 20).replace(/\.0+$/, '').replace(/\D/g, ''),
      rfc: limpiar(b.rfc, 20).toUpperCase(),
      ap_paterno: limpiar(b.ap_paterno, 80).toUpperCase(),
      ap_materno: limpiar(b.ap_materno, 80).toUpperCase(),
      nombre: limpiar(b.nombre, 120).toUpperCase(),
      clasificacion: limpiar(b.clasificacion, 40).toUpperCase(),
      nivel: limpiar(b.nivel, 20).toUpperCase(),
      adscripcion: limpiar(b.adscripcion, 200).toUpperCase(),
      cargo: limpiar(b.cargo, 200).toUpperCase(),
      horario: limpiar(b.horario, 60),
      en_ri: b.en_ri === undefined ? !/HONORARIOS/.test(limpiar(b.clasificacion, 40).toUpperCase()) : !!b.en_ri,
      activo: b.activo === undefined ? true : !!b.activo,
    };
    if (!d.nombre || !d.ap_paterno) throw Object.assign(new Error('Nombre y apellido paterno son obligatorios.'), { status: 400 });
    return d;
  }

  app.post('/api/asistencia/personal', guard, async (req, res) => {
    try {
      const d = datosPersona(req.body || {});
      const [fila] = await sql`
        INSERT INTO asis_personal (num_empleado, rfc, ap_paterno, ap_materno, nombre, clasificacion, nivel, adscripcion, cargo, horario, en_ri, activo)
        VALUES (${d.num_empleado}, ${d.rfc}, ${d.ap_paterno}, ${d.ap_materno}, ${d.nombre}, ${d.clasificacion}, ${d.nivel}, ${d.adscripcion}, ${d.cargo}, ${d.horario}, ${d.en_ri}, ${d.activo})
        RETURNING *`;
      res.json({ ok: true, item: fila });
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ mensaje: err.message });
      manejarError(res, err, 'No se pudo guardar la persona.');
    }
  });

  app.put('/api/asistencia/personal/:id', guard, async (req, res) => {
    try {
      const d = datosPersona(req.body || {});
      const [fila] = await sql`
        UPDATE asis_personal SET num_empleado=${d.num_empleado}, rfc=${d.rfc}, ap_paterno=${d.ap_paterno}, ap_materno=${d.ap_materno},
          nombre=${d.nombre}, clasificacion=${d.clasificacion}, nivel=${d.nivel}, adscripcion=${d.adscripcion}, cargo=${d.cargo},
          horario=${d.horario}, en_ri=${d.en_ri}, activo=${d.activo}
        WHERE id = ${+req.params.id} RETURNING *`;
      if (!fila) return res.status(404).json({ mensaje: 'No existe esa persona.' });
      res.json({ ok: true, item: fila });
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ mensaje: err.message });
      manejarError(res, err, 'No se pudo actualizar la persona.');
    }
  });

  /* Historial de una persona en el año: totales de días por tipo + lista. */
  app.get('/api/asistencia/personal/:id/resumen', guard, async (req, res) => {
    try {
      const anio = +(req.query.anio || new Date().getFullYear());
      const filas = await sql`
        SELECT id, tipo, fecha_inicio::text AS fecha_inicio, fecha_fin::text AS fecha_fin, quincena,
               (fecha_fin - fecha_inicio + 1) AS dias
        FROM asis_incidencias
        WHERE personal_id = ${+req.params.id} AND quincena LIKE ${anio + '-%'}
        ORDER BY fecha_inicio DESC`;
      const totales = {};
      filas.forEach(f => { totales[f.tipo] = (totales[f.tipo] || 0) + Number(f.dias); });
      res.json({ anio, totales, items: filas });
    } catch (err) { manejarError(res, err, 'No se pudo leer el historial.'); }
  });

  /* ── Incidencias ── */
  const SELECT_INC = (quincena) => sql`
    SELECT i.id, i.personal_id, i.tipo, i.fecha_inicio::text AS fecha_inicio, i.fecha_fin::text AS fecha_fin,
           i.quincena, i.observaciones, (i.fecha_fin - i.fecha_inicio + 1) AS dias,
           p.num_empleado, p.rfc, p.nombre, p.ap_paterno, p.ap_materno, p.clasificacion, p.adscripcion, p.en_ri
    FROM asis_incidencias i JOIN asis_personal p ON p.id = i.personal_id
    WHERE i.quincena = ${quincena}
    ORDER BY i.fecha_inicio, i.tipo, p.nombre`;

  app.get('/api/asistencia/incidencias', guard, async (req, res) => {
    try {
      const q = String(req.query.quincena || '');
      if (!parseQuincena(q)) return res.status(400).json({ mensaje: 'Quincena inválida.' });
      res.json({ items: await SELECT_INC(q) });
    } catch (err) { manejarError(res, err, 'No se pudieron leer las incidencias.'); }
  });

  function validarIncidencia(b) {
    const tipo = limpiar(b.tipo, 80);
    if (!TIPO[tipo]) throw Object.assign(new Error('Elige un tipo de incidencia válido.'), { status: 400 });
    if (!esFecha(b.fecha_inicio)) throw Object.assign(new Error('Falta la fecha de inicio.'), { status: 400 });
    const fin = esFecha(b.fecha_fin) ? b.fecha_fin : b.fecha_inicio;
    if (fin < b.fecha_inicio) throw Object.assign(new Error('La fecha de término es anterior a la de inicio.'), { status: 400 });
    const quincena = parseQuincena(b.quincena) ? b.quincena : quincenaDe(b.fecha_inicio);
    return { tipo, fecha_inicio: b.fecha_inicio, fecha_fin: fin, quincena, observaciones: limpiar(b.observaciones, 400) || null };
  }

  /* Varias personas a la vez (un oficio de comisión suele traer a varias).
     No duplica: si la persona ya tiene ese mismo tipo con esas fechas, se omite. */
  app.post('/api/asistencia/incidencias', guard, async (req, res) => {
    try {
      const d = validarIncidencia(req.body || {});
      const ids = [...new Set((req.body.personal_ids || []).map(Number).filter(Boolean))];
      if (!ids.length) return res.status(400).json({ mensaje: 'Elige al menos a una persona.' });
      if (ids.length > 200) return res.status(400).json({ mensaje: 'Máximo 200 personas por captura.' });
      const creados = await sql`
        INSERT INTO asis_incidencias (personal_id, tipo, fecha_inicio, fecha_fin, quincena, observaciones, creado_por)
        SELECT p.id, ${d.tipo}, ${d.fecha_inicio}::date, ${d.fecha_fin}::date, ${d.quincena}, ${d.observaciones}, ${req.user.id}
        FROM asis_personal p
        WHERE p.id = ANY(${ids}::int[])
          AND NOT EXISTS (SELECT 1 FROM asis_incidencias x
                          WHERE x.personal_id = p.id AND x.tipo = ${d.tipo}
                            AND x.fecha_inicio = ${d.fecha_inicio}::date AND x.fecha_fin = ${d.fecha_fin}::date)
        RETURNING id`;
      res.json({ ok: true, creados: creados.length, omitidos: ids.length - creados.length, quincena: d.quincena });
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ mensaje: err.message });
      manejarError(res, err, 'No se pudo guardar la incidencia.');
    }
  });

  app.put('/api/asistencia/incidencias/:id', guard, async (req, res) => {
    try {
      const d = validarIncidencia(req.body || {});
      const [fila] = await sql`
        UPDATE asis_incidencias SET tipo=${d.tipo}, fecha_inicio=${d.fecha_inicio}::date, fecha_fin=${d.fecha_fin}::date,
          quincena=${d.quincena}, observaciones=${d.observaciones}
        WHERE id = ${+req.params.id} RETURNING id`;
      if (!fila) return res.status(404).json({ mensaje: 'No existe esa incidencia.' });
      res.json({ ok: true });
    } catch (err) {
      if (err.status === 400) return res.status(400).json({ mensaje: err.message });
      manejarError(res, err, 'No se pudo actualizar la incidencia.');
    }
  });

  app.delete('/api/asistencia/incidencias/:id', guard, async (req, res) => {
    try {
      await sql`DELETE FROM asis_incidencias WHERE id = ${+req.params.id}`;
      res.json({ ok: true });
    } catch (err) { manejarError(res, err, 'No se pudo eliminar la incidencia.'); }
  });

  /* ── RI ── */
  async function renglonesRI(quincena, seccion) {
    const todas = await SELECT_INC(quincena);
    const filas = todas.filter(f => f.en_ri && TIPO[f.tipo]?.seccion === seccion);
    const renglones = filas.map(f => ({
      num: String(f.num_empleado || '').replace(/^0+(?=\d)/, ''),
      rfc: f.rfc || '',
      nombre: [f.nombre, f.ap_paterno, f.ap_materno].filter(Boolean).join(' '),
      tipo: TIPO[f.tipo].impreso,
      fecha: fechasTexto(f.fecha_inicio, f.fecha_fin),
      orden: TIPO[f.tipo].orden, ini: f.fecha_inicio, fin: f.fecha_fin,
    }));
    renglones.sort((a, b) => a.orden - b.orden || a.ini.localeCompare(b.ini) || a.fin.localeCompare(b.fin) || a.nombre.localeCompare(b.nombre, 'es'));
    return { renglones };
  }

  app.get('/api/asistencia/ri/:quincena/resumen', guard, async (req, res) => {
    try {
      const q = req.params.quincena;
      if (!parseQuincena(q)) return res.status(400).json({ mensaje: 'Quincena inválida.' });
      const todas = await SELECT_INC(q);
      const porTipo = {};
      todas.filter(f => f.en_ri).forEach(f => { const t = TIPO[f.tipo]?.impreso || f.tipo; porTipo[t] = (porTipo[t] || 0) + 1; });
      const ri = todas.filter(f => f.en_ri && TIPO[f.tipo]?.seccion === 'ri').length;
      const lic = todas.filter(f => f.en_ri && TIPO[f.tipo]?.seccion === 'lic').length;
      const sinRi = todas.filter(f => !f.en_ri).length;
      const [gen] = await sql`SELECT generado, registros FROM asis_ri_generados WHERE quincena = ${q}`;
      res.json({ quincena: q, etiqueta: etiquetaQuincena(q), ri, lic, sinRi, porTipo, generado: gen || null,
                 archivoRI: nombreArchivo(q, 'ri'), archivoLic: nombreArchivo(q, 'lic') });
    } catch (err) { manejarError(res, err, 'No se pudo preparar el resumen.'); }
  });

  app.get('/api/asistencia/ri/:quincena/pdf', guard, async (req, res) => {
    try {
      const q = req.params.quincena;
      const seccion = req.query.seccion === 'lic' ? 'lic' : 'ri';
      if (!parseQuincena(q)) return res.status(400).json({ mensaje: 'Quincena inválida.' });
      const { renglones } = await renglonesRI(q, seccion);
      if (!renglones.length) return res.status(404).json({ mensaje: 'No hay incidencias para reportar en esa quincena.' });
      const [pdf, xlsx] = await Promise.all([generarPDF(q, seccion, renglones), generarXLSX(q, seccion, renglones)]);
      if (seccion === 'ri') {
        await sql`INSERT INTO asis_ri_generados (quincena, registros, usuario_id) VALUES (${q}, ${renglones.length}, ${req.user.id})
                  ON CONFLICT (quincena) DO UPDATE SET generado = NOW(), registros = EXCLUDED.registros, usuario_id = EXCLUDED.usuario_id`;
      }
      const archivo = nombreArchivo(q, seccion);
      const [guardado] = await sql`
        INSERT INTO asis_pdfs (quincena, seccion, archivo, registros, tamano, pdf, xlsx, usuario_id)
        VALUES (${q}, ${seccion}, ${archivo}, ${renglones.length}, ${pdf.length}, ${pdf}, ${xlsx}, ${req.user.id})
        RETURNING id`;
      res.set('X-Pdf-Id', String(guardado.id));
      res.set('Content-Type', 'application/pdf');
      res.set('Content-Disposition', `attachment; filename="${archivo.normalize('NFD').replace(/[̀-ͯ]/g, '')}"; filename*=UTF-8''${encodeURIComponent(archivo)}`);
      res.set('Cache-Control', 'no-store');
      res.send(pdf);
    } catch (err) { manejarError(res, err, 'No se pudo generar el PDF.'); }
  });

  /* ── PDFs generados (archivo) ── */
  app.get('/api/asistencia/pdfs', guard, async (req, res) => {
    try {
      const filas = await sql`
        SELECT id, quincena, seccion, archivo, registros, tamano, generado
        FROM asis_pdfs ORDER BY generado DESC`;
      res.json({ items: filas });
    } catch (err) { manejarError(res, err, 'No se pudieron leer los PDF.'); }
  });

  app.get('/api/asistencia/pdfs/:id', guard, async (req, res) => {
    try {
      const [f] = await sql`SELECT archivo, pdf FROM asis_pdfs WHERE id = ${+req.params.id}`;
      if (!f) return res.status(404).json({ mensaje: 'Ese PDF ya no existe.' });
      const modo = req.query.descargar ? 'attachment' : 'inline';
      res.set('Content-Type', 'application/pdf');
      res.set('Content-Disposition', `${modo}; filename="${f.archivo.normalize('NFD').replace(/[̀-ͯ]/g, '')}"; filename*=UTF-8''${encodeURIComponent(f.archivo)}`);
      res.set('Cache-Control', 'no-store');
      res.send(Buffer.from(f.pdf));
    } catch (err) { manejarError(res, err, 'No se pudo abrir el PDF.'); }
  });

  /* El Excel del mismo RI. Los PDF guardados antes de existir el Excel lo
     arman en ese momento con los datos de su quincena y lo dejan guardado. */
  app.get('/api/asistencia/pdfs/:id/xlsx', guard, async (req, res) => {
    try {
      const [f] = await sql`SELECT id, quincena, seccion, archivo, xlsx FROM asis_pdfs WHERE id = ${+req.params.id}`;
      if (!f) return res.status(404).json({ mensaje: 'Ese registro ya no existe.' });
      let xlsx = f.xlsx ? Buffer.from(f.xlsx) : null;
      if (!xlsx) {
        const { renglones } = await renglonesRI(f.quincena, f.seccion);
        if (!renglones.length) return res.status(404).json({ mensaje: 'Esa quincena ya no tiene incidencias para el Excel.' });
        xlsx = await generarXLSX(f.quincena, f.seccion, renglones);
        await sql`UPDATE asis_pdfs SET xlsx = ${xlsx} WHERE id = ${f.id}`;
      }
      const archivo = aXlsx(f.archivo);
      res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Disposition', `attachment; filename="${archivo.normalize('NFD').replace(/[̀-ͯ]/g, '')}"; filename*=UTF-8''${encodeURIComponent(archivo)}`);
      res.set('Cache-Control', 'no-store');
      res.send(xlsx);
    } catch (err) { manejarError(res, err, 'No se pudo generar el Excel.'); }
  });

  /* Borrar un PDF. Si era el último RI de esa quincena, la quincena deja de
     contar como «generada» (lo capturado tarde vuelve a ir en ella). */
  app.delete('/api/asistencia/pdfs/:id', guard, async (req, res) => {
    try {
      const [f] = await sql`DELETE FROM asis_pdfs WHERE id = ${+req.params.id} RETURNING quincena, seccion`;
      if (!f) return res.status(404).json({ mensaje: 'Ese PDF ya no existe.' });
      if (f.seccion === 'ri') {
        const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM asis_pdfs WHERE quincena = ${f.quincena} AND seccion = 'ri'`;
        if (!n) await sql`DELETE FROM asis_ri_generados WHERE quincena = ${f.quincena}`;
      }
      res.json({ ok: true });
    } catch (err) { manejarError(res, err, 'No se pudo borrar el PDF.'); }
  });
}

/* ═══════════════════════════════════════════════════
   PDF — mismo formato que el RI de Excel (A4 horizontal)
   ═══════════════════════════════════════════════════ */
const POR_PAGINA = 20;
const GUINDA_TXT = '#9C223C';

function generarPDF(quincena, seccion, renglones) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margins: { top: 24, bottom: 20, left: 40, right: 40 },
      info: { Title: nombreArchivo(quincena, seccion).replace(/\.pdf$/, ''), Author: 'SEBISO — Recursos Humanos' } });
    const partes = [];
    doc.on('data', c => partes.push(c));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);

    doc.registerFont('R', path.join(DIR_ASSETS, 'Montserrat-Regular.ttf'));
    doc.registerFont('S', path.join(DIR_ASSETS, 'Montserrat-SemiBold.ttf'));
    doc.registerFont('B', path.join(DIR_ASSETS, 'Montserrat-Bold.ttf'));

    const W = doc.page.width;
    // Anchos proporcionales a las columnas del Excel (A–E)
    const prop = [12.3, 18.9, 42.1, 27.4, 31.4];
    const anchoTabla = W - 80;
    const suma = prop.reduce((a, b) => a + b, 0);
    const cols = prop.map(p => p * anchoTabla / suma);
    const x0 = (W - anchoTabla) / 2;
    const ALTO_ENC = 24, ALTO_FILA = 20;
    const titulos = ['NUM. EMP.', 'R.F.C.', 'NOMBRE COMPLETO', seccion === 'lic' ? 'TIPO DE LICENCIA' : 'TIPO DE INCIDENCIAS', 'FECHA DE INCIDENCIA'];
    const paginas = Math.max(1, Math.ceil(renglones.length / POR_PAGINA));

    const celda = (texto, x, y, w, h, { fuente = 'R', tam = 9, fondo = null } = {}) => {
      if (fondo) doc.rect(x, y, w, h).fill(fondo);
      doc.lineWidth(0.6).strokeColor('#000').rect(x, y, w, h).stroke();
      doc.font(fuente).fontSize(tam).fillColor('#000');
      let t = String(texto ?? '');
      while (t.length > 3 && doc.widthOfString(t) > w - 8) t = t.slice(0, -2);
      const th = doc.heightOfString(t, { width: w - 8 });
      doc.text(t, x + 4, y + (h - th) / 2 + 0.5, { width: w - 8, align: 'center', lineBreak: false });
    };

    for (let p = 0; p < paginas; p++) {
      if (p > 0) doc.addPage();
      // Logos (arriba a la derecha, como en el Excel)
      const altoLogo = 46;
      const anchoBanner = altoLogo * 768 / 114 * 0.78;
      const anchoEscudo = altoLogo * 97 / 122;
      const xEscudo = W - 40 - anchoBanner - 10 - anchoEscudo;
      doc.image(path.join(DIR_ASSETS, 'escudo-hidalgo.png'), xEscudo, 22, { height: altoLogo });
      doc.image(path.join(DIR_ASSETS, 'logo-oficialia.png'), W - 40 - anchoBanner, 22 + (altoLogo - anchoBanner * 114 / 768) / 2, { width: anchoBanner });

      let y = 74;
      doc.font('B').fontSize(10.5).fillColor(GUINDA_TXT)
        .text('Dirección General de Recursos Humanos de la Oficialía Mayor del Poder Ejecutivo del Estado de Hidalgo', x0, y, { width: anchoTabla, align: 'center' });
      y += 18;
      doc.font('B').fontSize(12).fillColor('#000')
        .text(seccion === 'lic' ? 'REGISTRO DE LICENCIAS' : 'REGISTRO DE INCIDENCIAS', x0, y, { width: anchoTabla, align: 'center' });
      y += 16;
      doc.font('R').fontSize(7.5).fillColor('#000')
        .text(etiquetaQuincena(quincena), x0, y, { width: anchoTabla, align: 'right' });
      y += 11;

      let x = x0;
      titulos.forEach((t, i) => { celda(t, x, y, cols[i], ALTO_ENC, { fuente: 'B', tam: 9, fondo: '#D0CECE' }); x += cols[i]; });
      y += ALTO_ENC;
      renglones.slice(p * POR_PAGINA, (p + 1) * POR_PAGINA).forEach(r => {
        let xx = x0;
        [r.num, r.rfc, r.nombre, r.tipo, r.fecha].forEach((v, i) => { celda(v, xx, y, cols[i], ALTO_FILA, { tam: 8.6 }); xx += cols[i]; });
        y += ALTO_FILA;
      });

      doc.page.margins.bottom = 0; // el pie va fuera del margen: sin esto pdfkit abre una hoja en blanco
      doc.font('R').fontSize(7).fillColor('#666')
        .text(`Página ${p + 1} de ${paginas}`, x0, doc.page.height - 24, { width: anchoTabla, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}

/* ═══════════════════════════════════════════════════
   EXCEL — se llena la plantilla original de la Oficialía Mayor
   (assets/asistencia/plantilla-ri.xlsx: logos, encabezado, firmas).
   Plantilla: encabezados en la fila 8, datos 9–12, firmas en 14–15.
   Los renglones van desde la fila 9 y las firmas (texto + líneas) se
   recorren hacia abajo según cuántos haya.
   ═══════════════════════════════════════════════════ */
const xmlEsc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export async function generarXLSX(quincena, seccion, renglones) {
  const zip = await JSZip.loadAsync(await fs.readFile(path.join(DIR_ASSETS, 'plantilla-ri.xlsx')));
  const leer = f => zip.file(f).async('string');
  const n = renglones.length;
  const delta = n - 4;                 // la plantilla trae 4 filas de datos (9–12)
  const filaFirma = 14 + delta;        // «COORDINADORA ADMINISTRATIVA … DIRECTORA …»
  const ultima = filaFirma + 1;
  const p = parseQuincena(quincena);
  const hoja = `REP ${seccion === 'lic' ? 'LIC' : 'INC'} ${p.mitad === 1 ? '1RA' : '2DA'} QUIN ${MESES[p.mes - 1]} ${p.anio}`.slice(0, 31);

  /* Estilo de datos: el de la plantilla (Montserrat 10, centrado) + bordes */
  let estilos = await leer('xl/styles.xml');
  const nXf = +/<cellXfs count="(\d+)"/.exec(estilos)[1];
  estilos = estilos
    .replace(/<cellXfs count="\d+">/, `<cellXfs count="${nXf + 1}">`)
    .replace('</cellXfs>', '<xf numFmtId="0" fontId="4" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf></cellXfs>');
  zip.file('xl/styles.xml', estilos);
  const S_DATO = nXf, S_ETIQ = 7, S_FIRMA = 10;

  /* Textos fijos: en Licencias cambian título y columna */
  if (seccion === 'lic') {
    const ss = (await leer('xl/sharedStrings.xml'))
      .replace('REGISTRO DE INCIDENCIAS </t>', 'REGISTRO DE LICENCIAS</t>')
      .replace('TIPO DE INCIDENCIAS </t>', 'TIPO DE LICENCIA</t>');
    zip.file('xl/sharedStrings.xml', ss);
  }

  const txt = (ref, v, s) => `<c r="${ref}" s="${s}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
  const num = (ref, v, s) => /^\d{1,15}$/.test(v) ? `<c r="${ref}" s="${s}"><v>${v}</v></c>` : txt(ref, v, s);

  let ws = await leer('xl/worksheets/sheet1.xml');
  const m = /<sheetData>([\s\S]*)<\/sheetData>/.exec(ws);
  const filasPlantilla = {};
  for (const r of m[1].matchAll(/<row r="(\d+)"[^>]*?(?:\/>|[^/]>[\s\S]*?<\/row>)/g)) filasPlantilla[+r[1]] = r[0];

  const filas = [];
  for (let r = 1; r <= 8; r++) {
    let f = filasPlantilla[r];
    if (r === 7) f = `<row r="7" spans="1:5" ht="16.5" customHeight="1">${txt('E7', etiquetaQuincena(quincena), S_ETIQ)}</row>`;
    filas.push(f);
  }
  renglones.forEach((d, i) => {
    const r = 9 + i;
    const alto = Math.max(d.nombre.length / 40, d.fecha.length / 30, 1) > 1 ? ' ht="30" customHeight="1"' : '';
    filas.push(`<row r="${r}" spans="1:5"${alto}>` +
      num(`A${r}`, d.num, S_DATO) + txt(`B${r}`, d.rfc, S_DATO) + txt(`C${r}`, d.nombre, S_DATO) +
      txt(`D${r}`, d.tipo, S_DATO) + txt(`E${r}`, d.fecha, S_DATO) + '</row>');
  });
  filas.push(`<row r="${filaFirma - 1}" spans="1:5" ht="24" customHeight="1"/>`);
  // Firmas: mismos textos compartidos (8 = espacio, 9 = cargos) en su nueva fila
  [[filaFirma, 8], [ultima, 9]].forEach(([r, si]) => filas.push(
    `<row r="${r}" spans="1:5"><c r="A${r}" s="${S_FIRMA}" t="s"><v>${si}</v></c>` +
    ['B', 'C', 'D', 'E'].map(c => `<c r="${c}${r}" s="${S_FIRMA}"/>`).join('') + '</row>'));
  const xmlFilas = filas.join('');

  ws = ws
    .replace(m[0], `<sheetData>${xmlFilas}</sheetData>`)
    .replace(/<dimension ref="[^"]*"\/>/, `<dimension ref="A1:E${ultima}"/>`)
    .replace('<mergeCell ref="A14:E14"/>', `<mergeCell ref="A${filaFirma}:E${filaFirma}"/>`)
    .replace('<mergeCell ref="A15:E15"/>', `<mergeCell ref="A${ultima}:E${ultima}"/>`)
    .replace(/<selection [^>]*\/>/, '<selection activeCell="A9" sqref="A9"/>');
  zip.file('xl/worksheets/sheet1.xml', ws);

  /* Líneas de firma (ancladas en la fila 14 de la plantilla) */
  const dib = (await leer('xl/drawings/drawing1.xml'))
    .replace(/<xdr:row>13<\/xdr:row>/g, `<xdr:row>${13 + delta}</xdr:row>`);
  zip.file('xl/drawings/drawing1.xml', dib);

  /* Nombre de la hoja y encabezados repetidos al imprimir (filas 1–8) */
  const viejo = 'REP INC 2DA QUIN OCTUBRE 2026';
  zip.file('xl/workbook.xml', (await leer('xl/workbook.xml'))
    .replace(`name="${viejo}"`, `name="${xmlEsc(hoja)}"`)
    .replace('</sheets>', `</sheets><definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">'${xmlEsc(hoja)}'!$1:$8</definedName></definedNames>`));
  zip.file('docProps/app.xml', (await leer('docProps/app.xml')).split(viejo).join(xmlEsc(hoja)));

  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

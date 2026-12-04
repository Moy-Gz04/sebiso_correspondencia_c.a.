/* Migración única: personal + registros de «Incidencias_2026.xlsx» → Neon.
   Uso: node _migrar-asistencia.mjs <data.json>   (data.json lo genera el extractor de Python)
   Se niega a correr si asis_personal ya tiene datos. */
import fs from 'fs';
import { neon } from '@neondatabase/serverless';
import dotenv from 'dotenv';
import { TIPOS, quincenaDe } from './asistencia.js';
dotenv.config();
const sql = neon(process.env.DATABASE_URL);
const d = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));

const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM asis_personal`;
if (n > 0) { console.log('asis_personal ya tiene', n, 'filas; no se migra.'); process.exit(0); }

const MESES = { ENERO: 1, FEBRERO: 2, MARZO: 3, ABRIL: 4, MAYO: 5, JUNIO: 6, JULIO: 7, AGOSTO: 8, SEPTIEMBRE: 9, OCTUBRE: 10, NOVIEMBRE: 11, DICIEMBRE: 12 };
const claveQuin = (txt, ini) => {
  const m = /^(1er|2da) Quincena (\w+)/i.exec(txt || '');
  if (!m || !MESES[m[2].toUpperCase()]) return quincenaDe(ini);
  return `2026-${String(MESES[m[2].toUpperCase()]).padStart(2, '0')}-${m[1].toLowerCase() === '1er' ? 1 : 2}`;
};
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
const tiposValidos = new Set(TIPOS.map(t => t.tipo));

// 1) Personal
const porNombre = new Map(), porNum = new Map();
for (const p of d.personal) {
  if (!p.nom && !p.ap) continue;
  const clas = String(p.clas || '').toUpperCase().trim();
  const [f] = await sql`
    INSERT INTO asis_personal (num_empleado, rfc, ap_paterno, ap_materno, nombre, clasificacion, nivel, adscripcion, cargo, horario, en_ri)
    VALUES (${p.num || ''}, ${(p.rfc || '').toUpperCase()}, ${p.ap || ''}, ${p.am || ''}, ${p.nom || ''}, ${clas}, ${p.nivel || ''},
            ${String(p.ads || '').replace(/_/g, ' ')}, ${p.cargo || ''}, ${p.horario || ''}, ${!/HONORARIOS/.test(clas)})
    RETURNING id`;
  porNombre.set(norm(`${p.nom} ${p.ap} ${p.am}`), f.id);
  if (p.num) porNum.set(String(p.num).replace(/^0+/, ''), f.id);
}
console.log('Personal:', porNombre.size);

// 2) Registros
let ok = 0; const sinPersona = [], sinFecha = [], tipoRaro = new Set();
const filas = [];
for (const r of d.registros) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.ini)) { sinFecha.push(r.nombre); continue; }
  if (!tiposValidos.has(r.tipo)) { tipoRaro.add(r.tipo); continue; }
  let pid = porNombre.get(norm(r.nombre)) || porNum.get(String(r.num || '').replace(/^0+/, ''));
  if (!pid) {
    // Persona que no está en el catálogo: se da de alta (inactiva) con lo que trae el registro
    const partes = norm(r.nombre).split(' ');
    const [f] = await sql`
      INSERT INTO asis_personal (num_empleado, rfc, ap_paterno, ap_materno, nombre, adscripcion, activo)
      VALUES (${r.num || ''}, ${r.rfc || ''}, ${partes.slice(-2, -1)[0] || ''}, ${partes.slice(-1)[0] || ''}, ${partes.slice(0, -2).join(' ') || partes[0]},
              ${String(r.ads || '').replace(/_/g, ' ')}, FALSE)
      RETURNING id`;
    pid = f.id; porNombre.set(norm(r.nombre), pid); sinPersona.push(r.nombre);
  }
  const fin = /^\d{4}-\d{2}-\d{2}$/.test(r.fin) && r.fin >= r.ini ? r.fin : r.ini;
  filas.push([pid, r.tipo, r.ini, fin, claveQuin(r.quin, r.ini)]);
}
for (let i = 0; i < filas.length; i += 500) {
  const lote = filas.slice(i, i + 500);
  await sql`
    INSERT INTO asis_incidencias (personal_id, tipo, fecha_inicio, fecha_fin, quincena)
    SELECT * FROM UNNEST(${lote.map(f => f[0])}::int[], ${lote.map(f => f[1])}::text[], ${lote.map(f => f[2])}::date[], ${lote.map(f => f[3])}::date[], ${lote.map(f => f[4])}::text[])`;
  ok += lote.length;
}
console.log('Incidencias:', ok, '| sin fecha (omitidas):', sinFecha.length, '| personas dadas de alta inactivas:', new Set(sinPersona).size, '| tipos no reconocidos:', [...tipoRaro]);

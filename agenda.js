/* ═══════════════════════════════════════════════════
   AGENDA (Coordinación Administrativa)
   Agenda compartida del área: reuniones, eventos, audiencias, entregas y
   recordatorios que captura el personal de Coordinación (no se llena sola).

   · agenda_eventos  un renglón por evento (un solo día, con o sin hora)

   Exclusivo de Coordinación Administrativa y admin (onlyGestionCompleta).
   ═══════════════════════════════════════════════════ */

export const CATEGORIAS_AGENDA = ['reunion', 'evento', 'audiencia', 'entrega', 'recordatorio'];

const recortar = (t, n) => (t == null ? null : String(t).trim().slice(0, n) || null);
const esFecha = (f) => /^\d{4}-\d{2}-\d{2}$/.test(String(f || ''));
const esHora = (h) => /^\d{2}:\d{2}$/.test(String(h || ''));

export function registrarAgenda(app, { sql, verifyToken, onlyGestionCompleta, manejarError }) {
  const LISTA = sql`
    CREATE TABLE IF NOT EXISTS agenda_eventos (
      id           SERIAL PRIMARY KEY,
      titulo       VARCHAR(200) NOT NULL,
      fecha        DATE NOT NULL,
      hora_inicio  TIME,
      hora_fin     TIME,
      lugar        VARCHAR(200),
      categoria    VARCHAR(20) NOT NULL DEFAULT 'reunion',
      descripcion  TEXT,
      creado_por   VARCHAR(80),
      creado_en    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (hora_fin IS NULL OR hora_inicio IS NULL OR hora_fin > hora_inicio)
    )`
    .then(() => sql`CREATE INDEX IF NOT EXISTS idx_agenda_eventos_fecha ON agenda_eventos (fecha)`)
    .catch(err => console.error('⚠️  No se pudo asegurar la tabla agenda_eventos:', err.message));

  /* Valida y normaliza el cuerpo de un evento; devuelve { error } o { datos } */
  function leerEvento(b = {}) {
    const titulo = recortar(b.titulo, 200);
    if (!titulo) return { error: 'El título del evento es obligatorio.' };
    if (!esFecha(b.fecha)) return { error: 'La fecha del evento no es válida.' };
    const todoElDia = b.todo_el_dia === true || b.todo_el_dia === 'true';
    const hi = todoElDia ? null : (esHora(b.hora_inicio) ? b.hora_inicio : null);
    const hf = todoElDia || !hi ? null : (esHora(b.hora_fin) ? b.hora_fin : null);
    if (!todoElDia && !hi) return { error: 'Indica la hora de inicio o marca «Todo el día».' };
    if (hi && hf && hf <= hi) return { error: 'La hora de término debe ser posterior a la de inicio.' };
    const categoria = CATEGORIAS_AGENDA.includes(b.categoria) ? b.categoria : 'reunion';
    return { datos: { titulo, fecha: b.fecha, hi, hf, lugar: recortar(b.lugar, 200), categoria, descripcion: recortar(b.descripcion, 4000) } };
  }

  const COLUMNAS = (e) => ({
    id: e.id, origen: 'agenda', titulo: e.titulo, fecha: e.fecha, hora_inicio: e.hora_inicio, hora_fin: e.hora_fin,
    lugar: e.lugar, categoria: e.categoria, descripcion: e.descripcion, creado_por: e.creado_por,
  });

  /* ══ GET /api/agenda?desde=YYYY-MM-DD&hasta=YYYY-MM-DD
     Solo los eventos capturados en la agenda, en el rango (por omisión: de hoy a 90 días). ══ */
  app.get('/api/agenda', verifyToken, onlyGestionCompleta, async (req, res) => {
    try {
      await LISTA;
      const desde = esFecha(req.query.desde) ? req.query.desde : null;
      const hasta = esFecha(req.query.hasta) ? req.query.hasta : null;
      const propios = await sql`
          SELECT id, titulo, to_char(fecha, 'YYYY-MM-DD') AS fecha,
                 to_char(hora_inicio, 'HH24:MI') AS hora_inicio, to_char(hora_fin, 'HH24:MI') AS hora_fin,
                 lugar, categoria, descripcion, creado_por
          FROM agenda_eventos
          WHERE fecha >= COALESCE(${desde}::date, CURRENT_DATE)
            AND fecha <= COALESCE(${hasta}::date, CURRENT_DATE + 90)
          ORDER BY fecha, hora_inicio NULLS FIRST, id`;
      res.json({ eventos: propios.map(COLUMNAS) });
    } catch (err) {
      manejarError(res, err, 'No se pudo cargar la agenda.');
    }
  });

  /* ══ POST /api/agenda — nuevo evento ══ */
  app.post('/api/agenda', verifyToken, onlyGestionCompleta, async (req, res) => {
    try {
      await LISTA;
      const { error, datos: d } = leerEvento(req.body);
      if (error) return res.status(400).json({ mensaje: error });
      const [nuevo] = await sql`
        INSERT INTO agenda_eventos (titulo, fecha, hora_inicio, hora_fin, lugar, categoria, descripcion, creado_por)
        VALUES (${d.titulo}, ${d.fecha}, ${d.hi}, ${d.hf}, ${d.lugar}, ${d.categoria}, ${d.descripcion}, ${req.user.username})
        RETURNING id`;
      res.status(201).json({ id: nuevo.id });
    } catch (err) {
      manejarError(res, err, 'No se pudo guardar el evento.');
    }
  });

  /* ══ PUT /api/agenda/:id — editar evento ══ */
  app.put('/api/agenda/:id', verifyToken, onlyGestionCompleta, async (req, res) => {
    try {
      await LISTA;
      const id = parseInt(req.params.id, 10);
      const { error, datos: d } = leerEvento(req.body);
      if (error) return res.status(400).json({ mensaje: error });
      const filas = await sql`
        UPDATE agenda_eventos SET titulo = ${d.titulo}, fecha = ${d.fecha}, hora_inicio = ${d.hi}, hora_fin = ${d.hf},
               lugar = ${d.lugar}, categoria = ${d.categoria}, descripcion = ${d.descripcion}
        WHERE id = ${id} RETURNING id`;
      if (!filas.length) return res.status(404).json({ mensaje: 'El evento ya no existe.' });
      res.json({ ok: true });
    } catch (err) {
      manejarError(res, err, 'No se pudo actualizar el evento.');
    }
  });

  /* ══ DELETE /api/agenda/:id ══ */
  app.delete('/api/agenda/:id', verifyToken, onlyGestionCompleta, async (req, res) => {
    try {
      await LISTA;
      await sql`DELETE FROM agenda_eventos WHERE id = ${parseInt(req.params.id, 10)}`;
      res.json({ ok: true });
    } catch (err) {
      manejarError(res, err, 'No se pudo eliminar el evento.');
    }
  });
}

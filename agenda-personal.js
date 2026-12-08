// Agenda privada por cuenta. Las bajas se conservan para impedir que una
// importación repetida desde otro navegador resucite un pendiente eliminado.
export function registrarAgendaPersonal(app, { sql, verifyToken, manejarError }) {
  let lista;
  const preparar = () => lista ||= sql`CREATE TABLE IF NOT EXISTS miapp_agenda_personal (
    usuario_id INTEGER NOT NULL,
    id UUID NOT NULL,
    fecha VARCHAR(10) NOT NULL,
    hora VARCHAR(5) NOT NULL,
    descripcion TEXT NOT NULL,
    completado BOOLEAN NOT NULL DEFAULT FALSE,
    version INTEGER NOT NULL DEFAULT 1,
    eliminado BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (usuario_id, id)
  )`.catch(e => { lista = null; throw e; });
  const ruta = '/api/mi-app/agenda-personal';
  const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  function valido(p) {
    if (!p || !uuid(p.id) || typeof p.descripcion !== 'string' || !p.descripcion.trim() || p.descripcion.length > 2000 || typeof p.completado !== 'boolean') return false;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(p.fecha) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(p.hora)) return false;
    const d = new Date(p.fecha + 'T12:00:00Z');
    return p.fecha >= '0001-01-01' && Number.isFinite(+d) && d.toISOString().slice(0,10) === p.fecha;
  }
  function cuenta(req, res, next) {
    // Los tokens de enlaces a PDF también están firmados: no son sesiones.
    if (!Number.isInteger(req.user?.id) || !req.user.username || !req.user.rol || req.user.propósito) return res.status(401).json({ mensaje: 'Inicia sesión para abrir tu agenda personal.' });
    res.set('Cache-Control', 'no-store'); next();
  }
  const ejecutar = fn => async (req, res) => {
    try { await preparar(); await fn(req, res); }
    catch (e) { manejarError(res, e, 'No se pudo sincronizar la agenda personal.'); }
  };
  app.get(ruta, verifyToken, cuenta, ejecutar(async (req,res) => {
    const pendientes = await sql`SELECT id, fecha, hora, descripcion, completado, version
      FROM miapp_agenda_personal WHERE usuario_id = ${req.user.id} AND eliminado = FALSE ORDER BY fecha, hora, id`;
    res.json({ usuarioId: req.user.id, pendientes });
  }));
  app.post(ruta, verifyToken, cuenta, ejecutar(async (req,res) => {
    const p = req.body;
    if (!valido(p)) return res.status(400).json({ mensaje: 'Revisa la fecha, hora y descripción del pendiente.' });
    await sql`INSERT INTO miapp_agenda_personal (usuario_id,id,fecha,hora,descripcion,completado)
      VALUES (${req.user.id},${p.id},${p.fecha},${p.hora},${p.descripcion.trim()},${p.completado})
      ON CONFLICT (usuario_id,id) DO NOTHING`;
    res.json({ ok:true });
  }));
  app.put(ruta + '/:id', verifyToken, cuenta, ejecutar(async (req,res) => {
    const p = req.body;
    if (!valido(p) || p.id !== req.params.id || !Number.isInteger(p.version) || p.version < 1) return res.status(400).json({ mensaje: 'El pendiente no es válido.' });
    const filas = await sql`UPDATE miapp_agenda_personal SET fecha=${p.fecha}, hora=${p.hora},
      descripcion=${p.descripcion.trim()}, completado=${p.completado}, version=version+1
      WHERE usuario_id=${req.user.id} AND id=${p.id} AND version=${p.version} AND eliminado=FALSE RETURNING id`;
    if (!filas.length) return res.status(409).json({ mensaje: 'Este pendiente cambió en otro dispositivo. Actualiza la agenda y vuelve a intentarlo.' });
    res.json({ok:true});
  }));
  app.delete(ruta + '/:id', verifyToken, cuenta, ejecutar(async (req,res) => {
    const version = req.body?.version;
    if (!uuid(req.params.id) || !Number.isInteger(version) || version < 1) return res.status(400).json({ mensaje: 'El pendiente no es válido.' });
    const filas = await sql`UPDATE miapp_agenda_personal SET eliminado=TRUE, version=version+1
      WHERE usuario_id=${req.user.id} AND id=${req.params.id} AND version=${version} AND eliminado=FALSE RETURNING id`;
    if (!filas.length) return res.status(409).json({ mensaje: 'Este pendiente cambió en otro dispositivo. Actualiza la agenda y vuelve a intentarlo.' });
    res.json({ok:true});
  }));
}

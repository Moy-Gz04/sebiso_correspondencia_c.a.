/* Identificar Área e Instrucción (Historial): lee la foto de un oficio y,
   con la experiencia del historial, sugiere área e instrucción. */
(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function vista(cual) {
    $('st-inicio').hidden = cual !== 'inicio';
    $('st-cargando').hidden = cual !== 'cargando';
    $('st-resultado').hidden = cual !== 'resultado';
  }

  window.abrirSugerirTurno = function () {
    vista('inicio');
    $('modal-sugerir').style.display = 'flex';
  };
  window.cerrarSugerirTurno = function () { $('modal-sugerir').style.display = 'none'; };

  window.stElegir = function (camara) {
    const inp = $('st-foto');
    if (camara) inp.setAttribute('capture', 'environment'); else inp.removeAttribute('capture');
    inp.value = '';
    inp.click();
  };

  /* Las fotos del celular pesan 3-5 MB: se reducen a 2000 px (el texto sigue
     nítido para la IA) antes de subirlas. Es lo que más tiempo ahorraba:
     subida por datos móviles + lectura de la IA sobre una imagen enorme. */
  const LADO_MAX = 2000;
  async function reducir(f) {
    if (!/^image\/(jpeg|png|webp|heic|heif)/i.test(f.type) || f.size < 450 * 1024) return f;
    try {
      const bmp = await createImageBitmap(f, { imageOrientation: 'from-image' });
      const k = Math.min(1, LADO_MAX / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close?.();
      const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
      return blob && blob.size < f.size ? new File([blob], f.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }) : f;
    } catch { return f; }
  }

  async function analizar(files) {
    if (!files.length) return;
    vista('cargando');
    const fd = new FormData();
    const listas = await Promise.all([...files].slice(0, 10).map(reducir));
    listas.forEach(f => fd.append('imagen', f));
    try {
      const token = localStorage.getItem('sbis_token');
      const r = await fetch(window.location.origin + '/api/oficios/sugerir-turno', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: fd,
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.mensaje || 'No se pudo analizar el oficio.');
      pintar(j);
    } catch (e) {
      $('st-resultado').innerHTML = `<p class="st-error"><i class="ti ti-alert-triangle"></i> ${esc(e.message)}</p>
        <div class="st-botones"><button type="button" class="st-btn st-btn-prim" onclick="abrirSugerirTurno()"><i class="ti ti-refresh"></i> Intentar de nuevo</button></div>`;
      vista('resultado');
    }
  }

  function pintar({ datos = {}, sugerencia = {}, parecidos = [] }) {
    const conf = { alta: 'Confianza alta', media: 'Confianza media', baja: 'Confianza baja' }[sugerencia.confianza] || '';
    $('st-resultado').innerHTML = `
      <div class="st-sug">
        <div class="st-tarjeta"><span>Área</span><strong>${esc(sugerencia.area || '—')}</strong></div>
        <div class="st-tarjeta"><span>Instrucción</span><strong>${esc(sugerencia.instruccion || '—')}</strong></div>
      </div>
      ${conf ? `<p class="st-conf st-conf-${esc(sugerencia.confianza)}">${conf}${sugerencia.alternativa ? ` · Otra opción: ${esc(sugerencia.alternativa)}` : ''}</p>` : ''}
      ${sugerencia.razon ? `<p class="st-razon">${esc(sugerencia.razon)}</p>` : ''}
      <div class="st-leido">
        <h3>Lo que leí del oficio</h3>
        <p><b>De:</b> ${esc(datos.dependencia || datos.remitente || '—')}</p>
        <p><b>Asunto:</b> ${esc(datos.descripcion || '—')}</p>
      </div>
      ${parecidos.length ? `<details class="st-parecidos"><summary>Oficios parecidos del historial (${parecidos.length})</summary>
        ${parecidos.map(p => `<p>${esc(p.descripcion)} <em>→ ${esc(p.area)} · ${esc(p.instruccion || '—')}</em></p>`).join('')}</details>` : ''}
      <div class="st-botones"><button type="button" class="st-btn st-btn-prim" onclick="abrirSugerirTurno()"><i class="ti ti-camera"></i> Analizar otro oficio</button></div>`;
    vista('resultado');
  }

  document.addEventListener('DOMContentLoaded', () => {
    $('st-foto')?.addEventListener('change', (e) => analizar(e.target.files));
  });
})();

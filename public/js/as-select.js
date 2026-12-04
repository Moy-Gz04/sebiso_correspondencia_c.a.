/* ═══════════════════════════════════════════════════
   Desplegables con diseño (Control de Asistencia)
   Reemplaza visualmente cada <select> de la página: el <select> real se
   queda oculto y sigue siendo la fuente del valor (el resto del código
   lo usa igual: .value, onchange, innerHTML…).

   · Listas normales: panel con las opciones; si son muchas, en columnas;
     los <optgroup> salen como títulos de columna. Nunca barra deslizante.
   · data-as="quincena": selector de calendario (año ‹ › y 12 meses con
     sus botones 1ra / 2da) en vez de una lista de 70 renglones.
   ═══════════════════════════════════════════════════ */
(function () {
  const MESES_C = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const descValor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  let abierto = null; // { sel, panel, btn }

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function mejorar(sel) {
    if (sel.dataset.asListo) return;
    sel.dataset.asListo = '1';
    const esQuin = sel.dataset.as === 'quincena';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'as-dd-btn' + (sel.classList.contains('as-select') ? ' as-dd-compacto' : '');
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = `${esQuin ? '<i class="ti ti-calendar-event as-dd-ico"></i>' : ''}<span class="as-dd-txt"></span><i class="ti ti-chevron-down as-dd-flecha"></i>`;
    sel.classList.add('as-dd-nativo');
    sel.tabIndex = -1;
    sel.setAttribute('aria-hidden', 'true');
    sel.after(btn);
    sel._asBtn = btn;

    const pintarBoton = () => {
      const op = sel.options[sel.selectedIndex];
      btn.querySelector('.as-dd-txt').textContent = op ? op.textContent : '—';
      btn.disabled = sel.disabled;
    };
    sel._asPintar = pintarBoton;
    pintarBoton();

    // .value = x desde el código → actualizar el botón
    Object.defineProperty(sel, 'value', {
      configurable: true,
      get() { return descValor.get.call(this); },
      set(v) { descValor.set.call(this, v); pintarBoton(); },
    });
    new MutationObserver(pintarBoton).observe(sel, { childList: true, subtree: true });
    sel.addEventListener('change', pintarBoton);

    btn.addEventListener('click', () => (abierto?.sel === sel ? cerrar() : abrir(sel)));
    btn.addEventListener('keydown', e => {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key) && abierto?.sel !== sel) { e.preventDefault(); abrir(sel); }
    });
    if (sel.id) document.querySelectorAll(`label[for="${sel.id}"]`).forEach(l => l.addEventListener('click', e => { e.preventDefault(); btn.focus(); abrir(sel); }));
  }

  function elegir(sel, valor) {
    if (sel.value !== valor) {
      sel.value = valor;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    cerrar();
    sel._asBtn.focus();
  }

  /* ── Lista normal ── */
  function panelLista(sel) {
    const grupos = [];
    [...sel.children].forEach(n => {
      if (n.tagName === 'OPTGROUP') grupos.push({ titulo: n.label, ops: [...n.children] });
      else { const g = grupos[grupos.length - 1]; if (g && !g.titulo) g.ops.push(n); else grupos.push({ titulo: '', ops: [n] }); }
    });
    const total = sel.options.length;
    const conTitulos = grupos.some(g => g.titulo);
    const html = grupos.map(g => {
      const cols = !conTitulos && total > 9 ? Math.min(3, Math.ceil(total / 9)) : 1;
      return `<div class="as-dd-grupo">
        ${g.titulo ? `<div class="as-dd-titulo">${esc(g.titulo)}</div>` : ''}
        <div class="as-dd-ops" style="--cols:${cols}">
          ${g.ops.map(o => `<button type="button" role="option" class="as-dd-op${o.selected ? ' on' : ''}" data-v="${esc(o.value)}" ${o.disabled ? 'disabled' : ''} aria-selected="${o.selected}">
            <span>${esc(o.textContent)}</span>${o.selected ? '<i class="ti ti-check"></i>' : ''}</button>`).join('')}
        </div></div>`;
    }).join('');
    const p = document.createElement('div');
    p.className = 'as-dd-panel' + (conTitulos && grupos.length > 1 ? ' as-dd-columnas' : '');
    p.setAttribute('role', 'listbox');
    p.innerHTML = html;
    p.addEventListener('click', e => { const b = e.target.closest('.as-dd-op'); if (b && !b.disabled) elegir(sel, b.dataset.v); });
    return p;
  }

  /* ── Selector de quincena ── */
  function panelQuincena(sel) {
    const valores = new Set([...sel.options].map(o => o.value));
    const anios = [...new Set([...valores].map(v => +v.slice(0, 4)))].sort();
    const actualOp = [...sel.options].find(o => /\(actual\)/.test(o.textContent));
    const actual = actualOp?.value;
    let anio = +(sel.value || actual || anios[anios.length - 1]).slice(0, 4);

    const p = document.createElement('div');
    p.className = 'as-dd-panel as-dd-quin';
    const pintar = () => {
      p.innerHTML = `
        <div class="as-dq-head">
          <button type="button" class="as-dq-nav" data-nav="-1" ${anio <= anios[0] ? 'disabled' : ''} title="Año anterior"><i class="ti ti-chevron-left"></i></button>
          <span class="as-dq-anio">${anio}</span>
          <button type="button" class="as-dq-nav" data-nav="1" ${anio >= anios[anios.length - 1] ? 'disabled' : ''} title="Año siguiente"><i class="ti ti-chevron-right"></i></button>
        </div>
        <div class="as-dq-meses">
          ${MESES_C.map((m, i) => {
            const mm = String(i + 1).padStart(2, '0');
            const q = h => `${anio}-${mm}-${h}`;
            const b = h => `<button type="button" class="as-dq-q${sel.value === q(h) ? ' on' : ''}${actual === q(h) ? ' hoy' : ''}" data-v="${q(h)}" ${valores.has(q(h)) ? '' : 'disabled'}
                 title="${h === 1 ? '1ra' : '2da'} quincena de ${m.toLowerCase()} ${anio}${actual === q(h) ? ' (actual)' : ''}">${h === 1 ? '1ra' : '2da'}</button>`;
            const activo = sel.value?.startsWith(`${anio}-${mm}`);
            return `<div class="as-dq-mes${activo ? ' activo' : ''}"><span>${m}</span><div>${b(1)}${b(2)}</div></div>`;
          }).join('')}
        </div>
        ${actual ? `<button type="button" class="as-dq-hoy" data-v="${actual}"><i class="ti ti-calendar-due"></i> Ir a la quincena actual</button>` : ''}`;
    };
    pintar();
    p.addEventListener('click', e => {
      const nav = e.target.closest('[data-nav]');
      if (nav) { anio += +nav.dataset.nav; pintar(); posicionar(); return; }
      const b = e.target.closest('[data-v]');
      if (b && !b.disabled) elegir(sel, b.dataset.v);
    });
    return p;
  }

  function abrir(sel) {
    cerrar();
    const panel = sel.dataset.as === 'quincena' ? panelQuincena(sel) : panelLista(sel);
    document.body.appendChild(panel);
    abierto = { sel, panel, btn: sel._asBtn };
    sel._asBtn.classList.add('abierto');
    sel._asBtn.setAttribute('aria-expanded', 'true');
    posicionar();
    requestAnimationFrame(() => panel.classList.add('visible'));
    (panel.querySelector('.as-dd-op.on, .as-dq-q.on') || panel.querySelector('button:not([disabled])'))?.focus({ preventScroll: true });
  }

  function posicionar() {
    if (!abierto) return;
    const { panel, btn } = abierto;
    const r = btn.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight, m = 8;
    panel.style.minWidth = Math.min(r.width, vw - 2 * m) + 'px';
    panel.style.maxWidth = (vw - 2 * m) + 'px';
    const pw = panel.offsetWidth, ph = panel.offsetHeight;
    let left = Math.min(Math.max(m, r.left), vw - pw - m);
    let top = r.bottom + 6;
    let arriba = false;
    if (top + ph > vh - m) {
      if (r.top - 6 - ph >= m) { top = r.top - 6 - ph; arriba = true; }
      else top = Math.max(m, vh - ph - m);
    }
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
    panel.classList.toggle('arriba', arriba);
  }

  function cerrar() {
    if (!abierto) return;
    abierto.panel.remove();
    abierto.btn.classList.remove('abierto');
    abierto.btn.setAttribute('aria-expanded', 'false');
    abierto = null;
  }

  document.addEventListener('mousedown', e => {
    if (abierto && !abierto.panel.contains(e.target) && !abierto.btn.contains(e.target)) cerrar();
  });
  window.addEventListener('resize', cerrar);
  document.addEventListener('scroll', e => { if (abierto && !abierto.panel.contains(e.target)) posicionar(); }, true);
  document.addEventListener('keydown', e => {
    if (!abierto) return;
    if (e.key === 'Escape') { e.stopPropagation(); const b = abierto.btn; cerrar(); b.focus(); return; }
    if (e.key === 'Tab') { cerrar(); return; }
    const botones = [...abierto.panel.querySelectorAll('button:not([disabled])')];
    const i = botones.indexOf(document.activeElement);
    if (['ArrowDown', 'ArrowRight'].includes(e.key)) { e.preventDefault(); botones[(i + 1) % botones.length]?.focus(); }
    if (['ArrowUp', 'ArrowLeft'].includes(e.key)) { e.preventDefault(); botones[(i - 1 + botones.length) % botones.length]?.focus(); }
  }, true);

  window.asMejorarSelects = (raiz = document) => raiz.querySelectorAll('select').forEach(mejorar);
})();

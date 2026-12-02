/* Sistema caído (temporal): si el usuario en sesión está bloqueado,
   se le manda a la pantalla de "Sistema caído". La lista la pone el
   servidor en window.SBIS_CAIDOS. */
(function () {
  function revisar() {
    try {
      const u = JSON.parse(localStorage.getItem('sbis_usuario') || 'null');
      if (u && (window.SBIS_CAIDOS || []).includes(u.id)) {
        location.replace('/sistema-caido');
        return true;
      }
    } catch (e) { /* sin sesión */ }
    return false;
  }
  if (!revisar()) {
    // Por si inicia sesión en esta misma página (login guarda sbis_usuario y redirige).
    const setItem = localStorage.setItem.bind(localStorage);
    localStorage.setItem = function (k, v) { setItem(k, v); if (k === 'sbis_usuario') revisar(); };
  }
})();

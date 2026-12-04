/* Agrega «Control de Asistencia» al menú solo si el servidor dice que
   este usuario tiene acceso (hoy: Francisco, R. Humanos). */
(function () {
  const token = localStorage.getItem('sbis_token');
  if (!token) return;
  fetch(location.origin + '/api/asistencia/acceso', { headers: { Authorization: 'Bearer ' + token } })
    .then(r => r.ok ? r.json() : { ok: false })
    .then(d => {
      if (!d.ok) return;
      const ul = document.querySelector('.barra-menu .menu-lista');
      if (!ul || ul.querySelector('[data-menu-asistencia]')) return;
      const li = document.createElement('li');
      li.innerHTML = '<a style="cursor:pointer" class="menu-item" data-menu-asistencia onclick="location.href=\'/asistencia\'">Control de Asistencia</a>';
      ul.appendChild(li);
    })
    .catch(() => {});
})();

// Enlace "Administración" en la barra de apps, visible solo con una sesión de administrador.
// Es solo navegación: la página de administración vuelve a pedir el PIN del admin.
(() => {
  'use strict';
  const CLOUD_SESSION_KEY = 'matchEquipos.cloudOperatorSession.v1';
  const ADMIN_URL = 'https://josantoboy-debug.github.io/match-equipos/admin-reset-pin.html';
  const LINK_ID = 'appSuiteAdminLink';

  function isAdminSession() {
    let session = null;
    try { session = JSON.parse(sessionStorage.getItem(CLOUD_SESSION_KEY) || 'null'); } catch { session = null; }
    if (!session || session.operator?.role !== 'admin' || session.operator?.active === false) return false;
    if (session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) return false;
    return true;
  }

  function buildLink() {
    const link = document.createElement('a');
    link.id = LINK_ID;
    link.className = 'app-suite-link app-suite-admin-link';
    link.href = ADMIN_URL;
    link.title = 'Administración de usuarios y PIN';
    const mark = document.createElement('span');
    mark.className = 'app-suite-link-mark';
    mark.setAttribute('aria-hidden', 'true');
    mark.textContent = 'A';
    const label = document.createElement('span');
    label.textContent = 'Administración';
    link.append(mark, label);
    return link;
  }

  function sync() {
    const nav = document.querySelector('.app-suite-nav');
    if (!nav) return;
    const existing = document.getElementById(LINK_ID);
    const show = isAdminSession();
    if (show && !existing) nav.append(buildLink());
    if (!show && existing) existing.remove();
    nav.classList.toggle('con-admin', show);
  }

  function start() {
    sync();
    document.addEventListener('match:cloud-auth-ready', sync);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); });
    window.addEventListener('focus', sync);
    setInterval(sync, 5000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once: true});
  else start();
})();

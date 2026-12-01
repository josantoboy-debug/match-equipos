// Configuración pública del portapapeles personal. No contiene secretos.
// API_URL: URL /exec de la implementación "Aplicación web" del proyecto Apps Script "Portapapeles".
// SUPABASE_*: el mismo proyecto y la misma clave pública (sb_publishable_) que usan
//             Match Equipos y Generador PDT; SUPABASE_APP es la app registrada para el login.
// Ningún PIN ni token se escribe aquí: el operador entra con su PIN de Match Equipos.
window.PORTAPAPELES_CONFIG = Object.freeze({
  API_URL: 'https://script.google.com/macros/s/AKfycbzJbiI9kLWQNBSXQddD7OAQgoqAuGzgQz6-X85Hjhcv4cS1mdcHBCUY2_kSCThDbTuZ/exec',
  SUPABASE_URL: 'https://yvlayxmhcngdqribcmkh.supabase.co',
  SUPABASE_KEY: 'sb_publishable_9XPD5yoq2N1CQCnYt3D7Fg_IGQrZbJN',
  SUPABASE_APP: 'match-equipos',
  POLL_MS: 10000
});

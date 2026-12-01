// Configuración pública del portapapeles personal. No contiene secretos.
// API_URL: URL /exec de la implementación "Aplicación web" del proyecto Apps Script
//          "Portapapeles" (formato https://script.google.com/macros/s/<ID>/exec).
// El PIN NUNCA se escribe aquí: lo pide la app y lo valida el servidor en cada llamada.
window.PORTAPAPELES_CONFIG = Object.freeze({
  API_URL: 'https://script.google.com/macros/s/AKfycbzJbiI9kLWQNBSXQddD7OAQgoqAuGzgQz6-X85Hjhcv4cS1mdcHBCUY2_kSCThDbTuZ/exec',
  POLL_MS: 10000
});

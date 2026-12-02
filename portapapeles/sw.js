/* Portapapeles personal · service worker · version 20261202-clip10
 * Solo guarda el "cascarón" de esta carpeta (HTML, CSS, JS, íconos) para poder abrir la PWA
 * sin red. Red primero: con conexión siempre se sirve la versión publicada más reciente.
 * Nunca intercepta la API (POST a script.google.com) ni guarda datos del usuario.
 */
'use strict';

var VERSION = '20261202-clip10';
var PREFIJO = 'portapapeles-shell-';
var CACHE = PREFIJO + VERSION;
var SHELL = [
  './',
  'index.html',
  'portapapeles.css?v=' + VERSION,
  'portapapeles-config.js?v=' + VERSION,
  'portapapeles.js?v=' + VERSION,
  'escaner.js?v=' + VERSION,
  'manifest.json?v=' + VERSION,
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE)
      .then(function (cache) { return cache.addAll(SHELL); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (claves) {
      return Promise.all(claves.filter(function (k) {
        return k.indexOf(PREFIJO) === 0 && k !== CACHE;
      }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.indexOf(new URL(self.registration.scope).pathname) !== 0) return;
  // Librerías del escáner (~11 MB): las gestiona la caché HTTP del navegador, no el cascarón
  if (url.pathname.indexOf('/vendor/') >= 0) return;
  event.respondWith(
    fetch(req.url, { cache: 'no-store', credentials: 'same-origin' }).then(function (res) {
      if (res.ok) {
        var copia = res.clone();
        caches.open(CACHE).then(function (cache) { return cache.put(req.url, copia); });
      }
      return res;
    }).catch(function () {
      return caches.match(req.url).then(function (hit) {
        if (hit) return hit;
        if (req.mode === 'navigate') return caches.match('index.html');
        return Response.error();
      });
    })
  );
});

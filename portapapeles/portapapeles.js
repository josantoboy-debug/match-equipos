/* Portapapeles personal · frontend estático (GitHub Pages) · version 20261201-clip1
 * Habla con la API doPost de Apps Script mediante POST text/plain (sin preflight CORS).
 * Regla: los datos del usuario nunca se insertan como HTML; todo el DOM se construye
 * con createElement/textContent.
 */
(function () {
  'use strict';

  var VERSION = '20261201-clip1';
  var CFG = window.PORTAPAPELES_CONFIG || {};
  var API_URL = String(CFG.API_URL || '').trim();
  var POLL_MS = Math.max(1000, Number(CFG.POLL_MS) || 10000);
  var TIMEOUT_MS = 30000;
  var MAX_CHARS = 50000;
  var CLAVE_PIN = 'portapapeles_pin_v1';
  var API_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;
  var URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;

  var pin = '';
  var firma = null;            // JSON de la última lista pintada
  var nodos = new Map();       // id -> <article>
  var firmas = new WeakMap();  // <article> -> fecha + texto
  var ocupado = false;         // hay un "listar" en curso
  var generacion = 0;          // invalida respuestas viejas tras guardar/borrar/salir
  var timer = null;
  var toastTimer = null;

  var fmtHora = new Intl.DateTimeFormat('es', { hour: '2-digit', minute: '2-digit' });
  var fmtHoraSeg = new Intl.DateTimeFormat('es', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  var fmtDia = new Intl.DateTimeFormat('es', { day: 'numeric', month: 'short' });
  var fmtDiaAnio = new Intl.DateTimeFormat('es', { day: 'numeric', month: 'short', year: 'numeric' });
  var fmtCompleta = new Intl.DateTimeFormat('es', { dateStyle: 'full', timeStyle: 'medium' });
  var fmtNum = new Intl.NumberFormat('es', { useGrouping: true });

  function $(id) { return document.getElementById(id); }

  // ---------- Almacenamiento local (solo el PIN de este dispositivo) ----------
  function leerPin() {
    try { return localStorage.getItem(CLAVE_PIN) || ''; } catch (e) { return ''; }
  }
  function recordarPin(valor) {
    try {
      if (valor) localStorage.setItem(CLAVE_PIN, valor);
      else localStorage.removeItem(CLAVE_PIN);
    } catch (e) { /* almacenamiento no disponible: el PIN queda solo en memoria */ }
  }

  // ---------- API ----------
  function fallo(tipo, mensaje) {
    var e = new Error(mensaje);
    e.tipo = tipo;
    return e;
  }

  function api(accion, datos, pinUsar) {
    var cuerpo = { accion: accion, pin: pinUsar == null ? pin : pinUsar };
    if (datos) Object.keys(datos).forEach(function (k) { cuerpo[k] = datos[k]; });
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var t = ctrl ? setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS) : null;
    // Content-Type text/plain = petición "simple": el navegador no envía preflight OPTIONS.
    // fetch sigue solo la redirección 302 de script.google.com a script.googleusercontent.com.
    return fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(cuerpo),
      redirect: 'follow',
      cache: 'no-store',
      credentials: 'omit',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      if (!res.ok) throw fallo('http', 'El servidor respondió ' + res.status);
      return res.json().catch(function () { throw fallo('formato', 'Respuesta no válida del servidor'); });
    }, function (e) {
      if (e && e.name === 'AbortError') throw fallo('timeout', 'El servidor tardó demasiado');
      throw fallo('red', navigator.onLine === false ? 'Sin conexión' : 'No se pudo contactar al servidor');
    }).then(function (r) {
      if (!r || typeof r !== 'object') throw fallo('formato', 'Respuesta no válida del servidor');
      return r;
    }).finally(function () {
      if (t) clearTimeout(t);
    });
  }

  // guardar y borrar invalidan cualquier "listar" que esté en vuelo antes o durante la escritura
  function mutar(accion, datos) {
    generacion++;
    return api(accion, datos).then(function (r) { generacion++; return r; },
      function (e) { generacion++; throw e; });
  }

  // ---------- Vistas, avisos y estado ----------
  function vista(nombre) {
    $('vistaConfig').hidden = nombre !== 'config';
    $('vistaLogin').hidden = nombre !== 'login';
    $('vistaApp').hidden = nombre !== 'app';
    $('bSalir').hidden = nombre !== 'app';
  }

  function banner(tipo, texto, reintentar) {
    var b = $('banner');
    if (!tipo) {
      b.hidden = true;
      b.removeAttribute('data-tipo');
      $('bannerTexto').textContent = '';
      return;
    }
    b.dataset.tipo = tipo;
    $('bannerTexto').textContent = texto;
    $('bReintentar').hidden = !reintentar;
    b.hidden = false;
  }

  function actualizarRed() {
    if (navigator.onLine === false) banner('offline', 'Sin conexión. Se reintentará al volver la red.', false);
    else if ($('banner').dataset.tipo === 'offline') banner(null);
  }

  function limpiarError() {
    if ($('banner').dataset.tipo === 'error') banner(null);
    actualizarRed();
  }

  function estado(texto) { $('estado').textContent = texto || ''; }
  function marcarActualizado() { estado('Actualizado ' + fmtHoraSeg.format(new Date())); }

  function toast(mensaje) {
    var t = $('toast');
    t.textContent = mensaje;
    t.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('visible'); }, 2200);
  }

  function contar() {
    $('contador').textContent = fmtNum.format($('txt').value.length) + ' / ' + fmtNum.format(MAX_CHARS);
  }

  function mensajeLista(texto, clase) {
    var lista = $('lista');
    nodos.clear();
    firma = null;
    lista.textContent = '';
    var p = document.createElement('p');
    p.className = clase || 'vacio';
    p.textContent = texto;
    lista.appendChild(p);
    lista.setAttribute('aria-busy', clase === 'cargando' ? 'true' : 'false');
  }

  // ---------- Sesión ----------
  function mostrarLogin(mensaje) {
    detener();
    generacion++;
    pin = '';
    nodos.clear();
    firma = null;
    $('lista').textContent = '';
    estado('');
    vista('login');
    banner(null);
    actualizarRed();
    $('errLogin').textContent = mensaje || '';
    $('pin').value = '';
    $('bEntrar').disabled = false;
    $('bEntrar').textContent = 'Entrar';
    setTimeout(function () { try { $('pin').focus(); } catch (e) { /* sin foco */ } }, 0);
  }

  function cerrarPorPin(r) {
    recordarPin('');
    mostrarLogin((r && r.error) || 'PIN incorrecto');
  }

  function mostrarFalloRed(e) {
    if (navigator.onLine === false) actualizarRed();
    else banner('error', e.message, true);
    if (firma === null) mensajeLista('No se pudo cargar la lista.', 'vacio');
  }

  function entrar(p, auto) {
    if (!p) return Promise.resolve();
    var gen = ++generacion;
    $('bEntrar').disabled = true;
    if (!auto) $('errLogin').textContent = '';
    return api('listar', null, p).then(function (r) {
      if (gen !== generacion) return;
      if (r.ok) {
        pin = p;
        recordarPin(p);
        vista('app');
        limpiarError();
        pintar(r.items);
        marcarActualizado();
        programar();
        return;
      }
      if (r.code === 'PIN') { cerrarPorPin(r); return; }
      if (auto) {
        // BLOQ, CONF u otro error: se conserva el PIN guardado y se reintenta en el siguiente ciclo
        pin = p;
        vista('app');
        banner('error', r.error || 'Error del servidor', true);
        if (firma === null) mensajeLista('No se pudo cargar la lista.', 'vacio');
        programar();
        return;
      }
      $('errLogin').textContent = r.error || 'No se pudo entrar';
    }, function (e) {
      if (gen !== generacion) return;
      if (auto) {
        pin = p;
        vista('app');
        mostrarFalloRed(e);
        programar();
        return;
      }
      $('errLogin').textContent = e.message + '. Reintenta.';
    }).then(function () {
      $('bEntrar').disabled = false;
      $('bEntrar').textContent = 'Entrar';
    });
  }

  // ---------- Autoactualización: cada POLL_MS, solo con la pestaña visible, sin solapes ----------
  function refrescar(manual) {
    if (!pin || ocupado) return Promise.resolve();
    if (navigator.onLine === false) { actualizarRed(); return Promise.resolve(); }
    ocupado = true;
    var gen = generacion;
    if (manual) $('bActualizar').disabled = true;
    return api('listar').then(function (r) {
      if (gen !== generacion) return;
      if (r.ok) {
        pintar(r.items);
        marcarActualizado();
        limpiarError();
        return;
      }
      if (r.code === 'PIN') { cerrarPorPin(r); return; }
      banner('error', r.error || 'Error del servidor', true);
      if (firma === null) mensajeLista('No se pudo cargar la lista.', 'vacio');
    }, function (e) {
      if (gen !== generacion) return;
      mostrarFalloRed(e);
    }).then(function () {
      ocupado = false;
      $('bActualizar').disabled = false;
    });
  }

  function detener() {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  function programar() {
    detener();
    if (!pin || document.visibilityState !== 'visible') return;
    timer = setTimeout(function () {
      timer = null;
      refrescar(false).then(programar);
    }, POLL_MS);
  }

  // ---------- Lista ----------
  function fechaLegible(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso || '');
    var hoy = new Date();
    var ayer = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate() - 1);
    function mismoDia(a, b) {
      return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    }
    if (mismoDia(d, hoy)) return 'Hoy, ' + fmtHora.format(d);
    if (mismoDia(d, ayer)) return 'Ayer, ' + fmtHora.format(d);
    return (d.getFullYear() === hoy.getFullYear() ? fmtDia : fmtDiaAnio).format(d) + ', ' + fmtHora.format(d);
  }

  function cuenta(texto, c) { return texto.split(c).length - 1; }

  function recortarUrl(u) {
    var pares = { ')': '(', ']': '[', '}': '{' };
    for (;;) {
      var c = u.charAt(u.length - 1);
      if ('.,;:!?»”’'.indexOf(c) >= 0) { u = u.slice(0, -1); continue; }
      if (pares[c] && cuenta(u, pares[c]) < cuenta(u, c)) { u = u.slice(0, -1); continue; }
      return u;
    }
  }

  function esHttp(u) {
    try {
      var p = new URL(u);
      return (p.protocol === 'http:' || p.protocol === 'https:') && !!p.hostname;
    } catch (e) { return false; }
  }

  // Texto plano con URLs http/https clicables, sin insertar HTML
  function enlazar(el, texto) {
    var i = 0, m;
    URL_RE.lastIndex = 0;
    while ((m = URL_RE.exec(texto))) {
      var url = recortarUrl(m[0]);
      if (esHttp(url)) {
        if (m.index > i) el.appendChild(document.createTextNode(texto.slice(i, m.index)));
        var a = document.createElement('a');
        a.href = url;
        a.textContent = url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        el.appendChild(a);
        i = m.index + url.length;
      }
      URL_RE.lastIndex = m.index + Math.max(url.length, 1);
    }
    if (i < texto.length) el.appendChild(document.createTextNode(texto.slice(i)));
  }

  function boton(texto, clase, accion, etiqueta) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = clase;
    b.textContent = texto;
    b.dataset.accion = accion;
    b.setAttribute('aria-label', etiqueta);
    return b;
  }

  function tarjeta(it) {
    var art = document.createElement('article');
    art.className = 'item';
    art.dataset.id = String(it.id);
    var meta = document.createElement('div');
    meta.className = 'meta';
    var tiempo = document.createElement('time');
    var fecha = fechaLegible(it.fecha);
    var d = new Date(it.fecha);
    if (!isNaN(d.getTime())) {
      tiempo.dateTime = d.toISOString();
      tiempo.title = fmtCompleta.format(d);
    }
    tiempo.textContent = fecha;
    var acc = document.createElement('div');
    acc.className = 'acc';
    var bc = boton('Copiar', 'btn sec', 'copiar', 'Copiar entrada de ' + fecha);
    bc.addEventListener('click', function () { copiar(String(it.texto), bc); });
    var bb = boton('Borrar', 'btn peligro', 'borrar', 'Borrar entrada de ' + fecha);
    bb.addEventListener('click', function () { pedirBorrar(String(it.id), bb, fecha); });
    acc.append(bc, bb);
    meta.append(tiempo, acc);
    var pre = document.createElement('pre');
    pre.className = 'txt';
    enlazar(pre, String(it.texto));
    art.append(meta, pre);
    return art;
  }

  // Devuelve false (y no toca el DOM) si los datos no cambiaron
  function pintar(items) {
    if (!Array.isArray(items)) items = [];
    var nueva = JSON.stringify(items);
    if (nueva === firma) return false;
    var lista = $('lista');
    if (!items.length) {
      mensajeLista('Aún no hay entradas. Lo que guardes aparecerá aquí y en tus otros dispositivos.', 'vacio');
      firma = nueva;
      return true;
    }
    firma = nueva;
    Array.prototype.slice.call(lista.querySelectorAll('.vacio, .cargando')).forEach(function (n) { n.remove(); });
    var vivos = new Set();
    var ref = lista.firstChild;
    items.forEach(function (it) {
      var id = String(it.id);
      var huella = String(it.fecha) + '\u0000' + String(it.texto);
      var el = nodos.get(id);
      if (el && firmas.get(el) !== huella) {
        if (el === ref) ref = ref.nextSibling;
        el.remove();
        el = null;
      }
      if (!el) {
        el = tarjeta(it);
        firmas.set(el, huella);
        nodos.set(id, el);
      }
      vivos.add(id);
      if (el === ref) ref = ref.nextSibling;
      else lista.insertBefore(el, ref);
    });
    nodos.forEach(function (el, id) {
      if (!vivos.has(id)) { el.remove(); nodos.delete(id); }
    });
    lista.setAttribute('aria-busy', 'false');
    return true;
  }

  // ---------- Acciones ----------
  function copiar(texto, btn) {
    function listo(ok) {
      clearTimeout(btn._t);
      btn.textContent = ok ? 'Copiado ✓' : 'No se pudo';
      btn.classList.toggle('ok-flash', ok);
      btn._t = setTimeout(function () {
        btn.textContent = 'Copiar';
        btn.classList.remove('ok-flash');
      }, 1500);
      if (!ok) toast('No se pudo copiar: selecciona el texto y cópialo a mano');
    }
    function respaldo() {
      var ta = document.createElement('textarea');
      ta.value = texto;
      ta.setAttribute('readonly', '');
      ta.className = 'copia-oculta';
      document.body.appendChild(ta);
      var sel = document.getSelection();
      var rango = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
      ta.focus();
      ta.select();
      try { ta.setSelectionRange(0, ta.value.length); } catch (e) { /* iOS antiguo */ }
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      ta.remove();
      if (rango && sel) { sel.removeAllRanges(); sel.addRange(rango); }
      btn.focus();
      listo(ok);
    }
    if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
      navigator.clipboard.writeText(texto).then(function () { listo(true); }, respaldo);
    } else {
      respaldo();
    }
  }

  function restaurarBorrar(btn, fecha) {
    clearTimeout(btn._t);
    delete btn.dataset.confirmar;
    btn.classList.remove('confirmar');
    btn.disabled = false;
    btn.textContent = 'Borrar';
    btn.setAttribute('aria-label', 'Borrar entrada de ' + fecha);
  }

  // Primer toque: pide confirmación durante 3 s. Segundo toque: borra.
  function pedirBorrar(id, btn, fecha) {
    if (btn.dataset.confirmar !== '1') {
      btn.dataset.confirmar = '1';
      btn.classList.add('confirmar');
      btn.textContent = '¿Borrar?';
      btn.setAttribute('aria-label', 'Toca otra vez para confirmar el borrado');
      clearTimeout(btn._t);
      btn._t = setTimeout(function () { restaurarBorrar(btn, fecha); }, 3000);
      return;
    }
    clearTimeout(btn._t);
    btn.disabled = true;
    btn.textContent = 'Borrando…';
    mutar('borrar', { id: id }).then(function (r) {
      if (!pin) return;
      if (r.ok) {
        pintar(r.items);
        marcarActualizado();
        limpiarError();
        toast('Borrado');
        return;
      }
      if (r.code === 'PIN') { cerrarPorPin(r); return; }
      toast(r.error || 'No se borró');
      restaurarBorrar(btn, fecha);
    }, function (e) {
      mostrarFalloRed(e);
      toast(e.tipo === 'timeout' ? 'El servidor tardó demasiado; revisa la lista' : 'Sin conexión: no se borró');
      restaurarBorrar(btn, fecha);
    });
  }

  function guardar() {
    var area = $('txt');
    var b = $('bGuardar');
    var texto = area.value;
    if (b.disabled || !pin) return;
    if (!texto.trim()) { toast('Escribe algo primero'); area.focus(); return; }
    if (texto.length > MAX_CHARS) { toast('Máximo ' + fmtNum.format(MAX_CHARS) + ' caracteres'); return; }
    if (navigator.onLine === false) { actualizarRed(); toast('Sin conexión: no se guardó'); return; }
    b.disabled = true;
    b.textContent = 'Guardando…';
    mutar('guardar', { texto: texto }).then(function (r) {
      if (!pin) return;
      if (r.ok) {
        if (area.value === texto) { area.value = ''; contar(); }
        pintar(r.items);
        marcarActualizado();
        limpiarError();
        toast('Guardado');
        return;
      }
      if (r.code === 'PIN') { cerrarPorPin(r); return; }
      toast(r.error || 'No se guardó');
    }, function (e) {
      mostrarFalloRed(e);
      toast(e.tipo === 'timeout' ? 'El servidor tardó demasiado; revisa si se guardó' : 'Sin conexión: no se guardó');
    }).then(function () {
      b.disabled = false;
      b.textContent = 'Guardar';
    });
  }

  // ---------- Eventos ----------
  $('fLogin').addEventListener('submit', function (e) {
    e.preventDefault();
    var p = $('pin').value.trim();
    if (!p) { $('errLogin').textContent = 'Escribe el PIN'; return; }
    $('bEntrar').textContent = 'Entrando…';
    entrar(p, false);
  });
  $('bGuardar').addEventListener('click', guardar);
  $('txt').addEventListener('input', contar);
  $('txt').addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); guardar(); }
  });
  $('bActualizar').addEventListener('click', function () { refrescar(true).then(programar); });
  $('bReintentar').addEventListener('click', function () { if (pin) refrescar(true).then(programar); });
  $('bSalir').addEventListener('click', function () {
    recordarPin('');
    mostrarLogin('');
    toast('Sesión cerrada en este dispositivo');
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') { detener(); return; }
    if (pin) refrescar(false).then(programar);
  });
  window.addEventListener('offline', actualizarRed);
  window.addEventListener('online', function () {
    actualizarRed();
    if (pin) refrescar(false).then(programar);
  });

  // ---------- Arranque ----------
  function iniciar() {
    contar();
    if (!API_RE.test(API_URL)) {
      vista('config');
      if (API_URL) {
        $('configDetalle').textContent = 'API_URL no parece una URL /exec de Apps Script ' +
          '(https://script.google.com/macros/s/…/exec). Revisa portapapeles/portapapeles-config.js.';
      }
      return;
    }
    var guardado = leerPin();
    if (guardado) {
      pin = guardado;
      vista('app');
      actualizarRed();
      mensajeLista('Cargando…', 'cargando');
      estado('Conectando…');
      entrar(guardado, true);
    } else {
      mostrarLogin('');
    }
  }

  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js?v=' + VERSION, { scope: './' }).catch(function () {
        /* sin service worker la app funciona igual, solo sin pantalla offline */
      });
    });
  }

  document.documentElement.dataset.portapapelesListo = VERSION;
  iniciar();
})();

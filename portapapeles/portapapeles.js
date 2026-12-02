/* Portapapeles personal · frontend estático (GitHub Pages) · version 20261202-clip10
 * Acceso: operador + PIN de Match Equipos (Supabase). Al Apps Script solo viaja el token de sesión,
 * por POST text/plain (sin preflight CORS). Cada operador ve únicamente sus entradas.
 * Regla: los datos del usuario nunca se insertan como HTML; todo el DOM se construye
 * con createElement/textContent.
 */
(function () {
  'use strict';

  var VERSION = '20261202-clip10';
  var CFG = window.PORTAPAPELES_CONFIG || {};
  var API_URL = String(CFG.API_URL || '').trim();
  var SUPABASE_URL = String(CFG.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  var SUPABASE_KEY = String(CFG.SUPABASE_KEY || '').trim();
  var APP = String(CFG.SUPABASE_APP || 'match-equipos');
  var POLL_MS = Math.max(1000, Number(CFG.POLL_MS) || 10000);
  var TIMEOUT_MS = 30000;
  var MAX_CHARS = 50000;
  var CLAVE_SESION = 'portapapeles_sesion_v1';
  var CLAVE_OPERADOR = 'portapapeles_operador_v1';
  var CLAVE_SIN_SSO = 'portapapeles_sin_sso_v1';
  var CLAVE_ANTIGUA = 'portapapeles_pin_v1';
  var CLAVE_COPIADA = 'portapapeles_copiada_v1'; // {operadorId: idEntrada} · última entrada copiada en este dispositivo
  var SESIONES_SUITE = ['matchEquipos.cloudOperatorSession.v1', 'generadorPDT.cloudOperatorSession.v1'];
  var API_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;
  var SUPABASE_RE = /^https:\/\/[a-z0-9]+\.supabase\.co$/;
  var URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;

  var sesion = null;           // {token, expiresAt, operator, origen: 'propia'|'suite'}
  var firma = null;            // JSON de la última lista pintada
  var items = [];              // última lista recibida
  var nodos = new Map();       // id -> <article>
  var huellas = new WeakMap(); // <article> -> fecha + fijado + texto
  var seleccion = new Set();   // ids seleccionados
  var modoSeleccion = false;
  var operadoresListos = false;
  var ocupado = false;         // hay un "listar" en curso
  var generacion = 0;          // invalida respuestas viejas tras escribir, entrar o salir
  var timer = null;
  var toastTimer = null;
  var copiada = null;          // id de la última entrada copiada (marca "por aquí voy")
  var VER_SECRETO_MS = 15000;  // tiempo que una entrada secreta queda visible tras "Ver"

  var fmtHora = new Intl.DateTimeFormat('es', { hour: '2-digit', minute: '2-digit' });
  var fmtHoraSeg = new Intl.DateTimeFormat('es', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  var fmtDia = new Intl.DateTimeFormat('es', { day: 'numeric', month: 'short' });
  var fmtDiaAnio = new Intl.DateTimeFormat('es', { day: 'numeric', month: 'short', year: 'numeric' });
  var fmtCompleta = new Intl.DateTimeFormat('es', { dateStyle: 'full', timeStyle: 'medium' });
  var fmtNum = new Intl.NumberFormat('es', { useGrouping: true });

  function $(id) { return document.getElementById(id); }

  // ---------- Almacenamiento ----------
  function almacen(tipo, clave, valor) {
    try {
      var s = window[tipo];
      if (valor === undefined) return s.getItem(clave);
      if (valor === null) s.removeItem(clave);
      else s.setItem(clave, valor);
    } catch (e) { /* almacenamiento no disponible */ }
    return null;
  }
  function local(clave, valor) { return almacen('localStorage', clave, valor); }
  function pestana(clave, valor) { return almacen('sessionStorage', clave, valor); }
  function json(texto) { try { return JSON.parse(texto); } catch (e) { return null; } }

  function vigente(s) {
    return !!(s && typeof s.token === 'string' && s.token && !s.offline && s.operator && s.operator.id &&
      !(s.expiresAt && Date.parse(s.expiresAt) <= Date.now()));
  }

  // Sesión propia del portapapeles (este dispositivo) o, si no hay, la de Match Equipos /
  // Generador PDT abierta en esta misma pestaña.
  function sesionGuardada() {
    var propia = json(local(CLAVE_SESION));
    if (vigente(propia)) return { token: propia.token, expiresAt: propia.expiresAt, operator: propia.operator, origen: 'propia' };
    if (propia) local(CLAVE_SESION, null);
    if (pestana(CLAVE_SIN_SSO) === '1') return null;
    for (var i = 0; i < SESIONES_SUITE.length; i++) {
      var s = json(pestana(SESIONES_SUITE[i]));
      if (vigente(s)) return { token: s.token, expiresAt: s.expiresAt, operator: s.operator, origen: 'suite' };
    }
    return null;
  }

  function guardarSesion(s) {
    if (s.origen === 'propia') {
      local(CLAVE_SESION, JSON.stringify({ token: s.token, expiresAt: s.expiresAt, operator: s.operator }));
    }
  }

  function olvidarSesion() {
    if (!sesion) return;
    if (sesion.origen === 'propia') local(CLAVE_SESION, null);
    else pestana(CLAVE_SIN_SSO, '1'); // no cierra la sesión de Match Equipos; solo deja de usarla aquí
  }

  // ---------- Red ----------
  function fallo(tipo, mensaje) {
    var e = new Error(mensaje);
    e.tipo = tipo;
    return e;
  }

  function pedir(url, opciones, servicio) {
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var t = ctrl ? setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS) : null;
    if (ctrl) opciones.signal = ctrl.signal;
    opciones.cache = 'no-store';
    opciones.credentials = 'omit';
    return fetch(url, opciones).then(function (res) {
      if (!res.ok) throw fallo('http', servicio + ' respondió ' + res.status);
      return res.json().catch(function () { throw fallo('formato', 'Respuesta no válida de ' + servicio); });
    }, function (e) {
      if (e && e.name === 'AbortError') throw fallo('timeout', servicio + ' tardó demasiado');
      throw fallo('red', navigator.onLine === false ? 'Sin conexión' : 'No se pudo contactar con ' + servicio);
    }).then(function (r) {
      if (!r || typeof r !== 'object') throw fallo('formato', 'Respuesta no válida de ' + servicio);
      return r;
    }).finally(function () {
      if (t) clearTimeout(t);
    });
  }

  // Apps Script: text/plain = petición "simple", sin preflight; fetch sigue el 302 a googleusercontent.
  function api(accion, datos) {
    var cuerpo = { accion: accion, token: sesion ? sesion.token : '' };
    if (datos) Object.keys(datos).forEach(function (k) { cuerpo[k] = datos[k]; });
    return pedir(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(cuerpo),
      redirect: 'follow'
    }, 'el servidor');
  }

  function supabase(funcion, cuerpo) {
    return pedir(SUPABASE_URL + '/rest/v1/rpc/' + funcion, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(cuerpo)
    }, 'Supabase');
  }

  // guardar, borrar y fijar invalidan cualquier "listar" que esté en vuelo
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
    items = [];
    lista.textContent = '';
    var p = document.createElement('p');
    p.className = clase || 'vacio';
    p.textContent = texto;
    lista.appendChild(p);
    lista.setAttribute('aria-busy', clase === 'cargando' ? 'true' : 'false');
    podarSeleccion();
  }

  // ---------- Login con el operador de Match Equipos ----------
  var MENSAJES_LOGIN = {
    INVALID_PIN: 'PIN incorrecto.',
    INVALID_PIN_FORMAT: 'El PIN debe tener entre 4 y 8 dígitos.',
    OPERATOR_UNAVAILABLE: 'El operador no está disponible.',
    CREDENTIALS_MISSING: 'El operador no tiene credenciales configuradas.',
    LOCKED: 'Acceso bloqueado temporalmente por intentos fallidos.',
    INVALID_APP: 'La app no está registrada en Supabase.'
  };

  function opcionUnica(select, texto) {
    select.textContent = '';
    var o = document.createElement('option');
    o.value = '';
    o.textContent = texto;
    select.appendChild(o);
  }

  function cargarOperadores() {
    var sel = $('operador');
    if (operadoresListos) return;
    sel.disabled = true;
    $('bEntrar').disabled = true;
    $('bOperadores').hidden = true;
    opcionUnica(sel, 'Cargando operadores…');
    supabase('core_list_operators_service', { p_app_name: APP }).then(function (r) {
      if (!r.ok || !Array.isArray(r.operators)) throw fallo('formato', MENSAJES_LOGIN[r.code] || 'No se pudo cargar la lista de operadores');
      var activos = r.operators.filter(function (o) { return o && o.id && o.active !== false; });
      if (!activos.length) { opcionUnica(sel, 'No hay operadores activos'); return; }
      sel.textContent = '';
      activos.forEach(function (o) {
        var op = document.createElement('option');
        op.value = String(o.id);
        op.textContent = String(o.name || 'Operador') + (o.role === 'admin' ? ' · Admin' : '');
        sel.appendChild(op);
      });
      var ultimo = local(CLAVE_OPERADOR);
      if (ultimo && activos.some(function (o) { return String(o.id) === ultimo; })) sel.value = ultimo;
      sel.disabled = false;
      $('bEntrar').disabled = false;
      operadoresListos = true;
      if (!$('vistaLogin').hidden) $('pin').focus();
    }).catch(function (e) {
      opcionUnica(sel, 'Sin lista de operadores');
      $('errLogin').textContent = e.message + '.';
      $('bOperadores').hidden = false;
    });
  }

  function mostrarLogin(mensaje) {
    detener();
    generacion++;
    sesion = null;
    nodos.clear();
    firma = null;
    items = [];
    $('lista').textContent = '';
    salirSeleccion();
    estado('');
    vista('login');
    banner(null);
    actualizarRed();
    $('errLogin').textContent = mensaje || '';
    $('pin').value = '';
    $('bEntrar').textContent = 'Entrar';
    $('bEntrar').disabled = !operadoresListos;
    if (operadoresListos) setTimeout(function () { try { $('pin').focus(); } catch (e) { /* sin foco */ } }, 0);
    else cargarOperadores();
  }

  function sesionVencida(r) {
    olvidarSesion();
    mostrarLogin((r && r.error) || 'Tu sesión venció. Entra de nuevo.');
  }

  function entrar() {
    var id = $('operador').value;
    var p = $('pin').value.trim();
    if (!operadoresListos || !id) { $('errLogin').textContent = 'Elige tu operador.'; return; }
    if (!/^\d{4,8}$/.test(p)) { $('errLogin').textContent = 'El PIN debe tener entre 4 y 8 dígitos.'; return; }
    var gen = ++generacion;
    $('bEntrar').disabled = true;
    $('bEntrar').textContent = 'Entrando…';
    $('errLogin').textContent = '';
    supabase('core_operator_login_service', {
      p_operator_id: id,
      p_pin: p,
      p_app_name: APP,
      p_device_info: {
        userAgent: navigator.userAgent.slice(0, 280),
        platform: navigator.platform || '',
        language: navigator.language || '',
        app: 'portapapeles'
      }
    }).then(function (r) {
      if (gen !== generacion) return;
      $('pin').value = '';
      if (!r.ok || !r.token || !r.operator) {
        $('errLogin').textContent = MENSAJES_LOGIN[r.code] || 'No se pudo entrar.';
        return;
      }
      local(CLAVE_OPERADOR, String(r.operator.id));
      pestana(CLAVE_SIN_SSO, null);
      sesion = { token: r.token, expiresAt: r.expires_at || null, operator: r.operator, origen: 'propia' };
      guardarSesion(sesion);
      abrirApp();
    }, function (e) {
      if (gen !== generacion) return;
      $('errLogin').textContent = e.message + '. Reintenta.';
    }).then(function () {
      $('bEntrar').disabled = false;
      $('bEntrar').textContent = 'Entrar';
    });
  }

  // ---------- Marca de la última entrada copiada ----------
  function cargarCopiada() {
    var mapa = json(local(CLAVE_COPIADA)) || {};
    var v = sesion && sesion.operator ? mapa[String(sesion.operator.id)] : null;
    copiada = typeof v === 'string' ? v : null;
  }

  function marcarCopiada(id) {
    copiada = id;
    if (sesion && sesion.operator) {
      var mapa = json(local(CLAVE_COPIADA)) || {};
      if (typeof mapa !== 'object' || Array.isArray(mapa)) mapa = {};
      mapa[String(sesion.operator.id)] = id;
      local(CLAVE_COPIADA, JSON.stringify(mapa));
    }
    nodos.forEach(function (el, k) { el.classList.toggle('copiada', k === id); });
  }

  function abrirApp() {
    cargarCopiada();
    vista('app');
    $('operadorNombre').textContent = String(sesion.operator.name || 'Operador');
    actualizarRed();
    mensajeLista('Cargando…', 'cargando');
    estado('Conectando…');
    refrescar(false).then(programar);
  }

  // ---------- Autoactualización: cada POLL_MS, solo con la pestaña visible, sin solapes ----------
  function manejarFalloServidor(r) {
    if (r.code === 'SESION') { sesionVencida(r); return; }
    banner('error', r.error || 'Error del servidor', true);
    if (firma === null) mensajeLista('No se pudo cargar la lista.', 'vacio');
  }

  function mostrarFalloRed(e) {
    if (navigator.onLine === false) actualizarRed();
    else banner('error', e.message, true);
    if (firma === null) mensajeLista('No se pudo cargar la lista.', 'vacio');
  }

  function refrescar(manual) {
    if (!sesion || ocupado) return Promise.resolve();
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
      manejarFalloServidor(r);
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
    if (!sesion || document.visibilityState !== 'visible') return;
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
    var id = String(it.id);
    var art = document.createElement('article');
    var secreto = it.secreto === true;
    art.className = 'item' + (it.fijado ? ' fijada' : '') + (id === copiada ? ' copiada' : '') + (secreto ? ' secreta' : '');
    if (secreto) art.dataset.caduca = String(it.caduca || '');
    art.dataset.id = id;
    var fecha = fechaLegible(it.fecha);

    var meta = document.createElement('div');
    meta.className = 'meta';
    var marca = document.createElement('label');
    marca.className = 'sel';
    var casilla = document.createElement('input');
    casilla.type = 'checkbox';
    casilla.checked = seleccion.has(id);
    casilla.setAttribute('aria-label', 'Seleccionar entrada de ' + fecha);
    casilla.addEventListener('change', function () {
      if (casilla.checked) seleccion.add(id); else seleccion.delete(id);
      art.classList.toggle('marcada', casilla.checked);
      actualizarBarra();
    });
    marca.appendChild(casilla);
    if (casilla.checked) art.classList.add('marcada');
    // En modo selección toda la tarjeta alterna la casilla (objetivo grande en el móvil)
    art.addEventListener('click', function (e) {
      if (!modoSeleccion || e.target.closest('button, a, input, label')) return;
      casilla.checked = !casilla.checked;
      casilla.dispatchEvent(new Event('change'));
    });

    var info = document.createElement('div');
    info.className = 'info';
    var tiempo = document.createElement('time');
    var d = new Date(it.fecha);
    if (!isNaN(d.getTime())) {
      tiempo.dateTime = d.toISOString();
      tiempo.title = fmtCompleta.format(d);
    }
    tiempo.textContent = fecha;
    info.appendChild(tiempo);
    var chipCopiada = document.createElement('span');
    chipCopiada.className = 'chip-copiada';
    chipCopiada.textContent = '✓ Copiada';
    info.appendChild(chipCopiada);
    if (it.fijado) {
      var chip = document.createElement('span');
      chip.className = 'chip-fijada';
      chip.textContent = '📌 Fijada';
      info.appendChild(chip);
    }
    if (secreto) {
      var chipS = document.createElement('span');
      chipS.className = 'chip-secreto';
      chipS.textContent = textoCaduca(it.caduca);
      info.appendChild(chipS);
    }

    var acc = document.createElement('div');
    acc.className = 'acc';
    var pre = document.createElement('pre');
    pre.className = 'txt';
    if (secreto) {
      var texto = String(it.texto);
      var oculto = function () { pre.classList.add('oculto'); pre.textContent = '●'.repeat(Math.min(texto.length, 40)) + '  (' + texto.length + ')'; bv.textContent = 'Ver'; bv.setAttribute('aria-pressed', 'false'); };
      var bv = boton('Ver', 'btn sec', 'ver', 'Ver entrada secreta de ' + fecha);
      bv.addEventListener('click', function () {
        clearTimeout(bv._t);
        if (bv.getAttribute('aria-pressed') === 'true') { oculto(); return; }
        pre.classList.remove('oculto');
        pre.textContent = texto;
        bv.textContent = 'Ocultar';
        bv.setAttribute('aria-pressed', 'true');
        bv._t = setTimeout(oculto, VER_SECRETO_MS);
      });
      var bcs = boton('Copiar', 'btn sec', 'copiar', 'Copiar y borrar entrada secreta de ' + fecha);
      bcs.addEventListener('click', function () {
        copiar(texto, bcs, null, function () { borrarIds([id], 'Copiada y borrada del servidor'); });
      });
      var bbs = boton('Borrar', 'btn peligro', 'borrar', 'Borrar entrada secreta de ' + fecha);
      bbs.addEventListener('click', function () { pedirBorrar(id, bbs, fecha); });
      acc.append(bv, bcs, bbs);
      meta.append(marca, info, acc);
      oculto();
      art.append(meta, pre);
      return art;
    }
    var bf = boton(it.fijado ? 'Desfijar' : 'Fijar', 'btn sec', 'fijar', (it.fijado ? 'Desfijar' : 'Fijar') + ' entrada de ' + fecha);
    bf.setAttribute('aria-pressed', it.fijado ? 'true' : 'false');
    bf.addEventListener('click', function () { fijar(id, !it.fijado, bf); });
    var bc = boton('Copiar', 'btn sec', 'copiar', 'Copiar entrada de ' + fecha);
    bc.addEventListener('click', function () { copiar(String(it.texto), bc, id); });
    var bb = boton('Borrar', 'btn peligro', 'borrar', 'Borrar entrada de ' + fecha);
    bb.addEventListener('click', function () { pedirBorrar(id, bb, fecha); });
    acc.append(bf, bc, bb);
    meta.append(marca, info, acc);

    var pre = document.createElement('pre');
    pre.className = 'txt';
    enlazar(pre, String(it.texto));
    art.append(meta, pre);
    return art;
  }

  // Devuelve false (y no toca el DOM) si los datos no cambiaron
  function pintar(lista) {
    if (!Array.isArray(lista)) lista = [];
    var nueva = JSON.stringify(lista);
    if (nueva === firma) return false;
    var cont = $('lista');
    if (!lista.length) {
      mensajeLista('Aún no hay entradas. Lo que guardes aparecerá aquí y en tus otros dispositivos.', 'vacio');
      firma = nueva;
      return true;
    }
    firma = nueva;
    items = lista;
    Array.prototype.slice.call(cont.querySelectorAll('.vacio, .cargando')).forEach(function (n) { n.remove(); });
    var vivos = new Set();
    var ref = cont.firstChild;
    lista.forEach(function (it) {
      var id = String(it.id);
      var huella = String(it.fecha) + '\u0000' + (it.fijado ? '1' : '0') + '\u0000' + (it.secreto ? String(it.caduca) : '') + '\u0000' + String(it.texto);
      var el = nodos.get(id);
      if (el && huellas.get(el) !== huella) {
        if (el === ref) ref = ref.nextSibling;
        el.remove();
        el = null;
      }
      if (!el) {
        el = tarjeta(it);
        huellas.set(el, huella);
        nodos.set(id, el);
      }
      vivos.add(id);
      if (el === ref) ref = ref.nextSibling;
      else cont.insertBefore(el, ref);
    });
    nodos.forEach(function (el, id) {
      if (!vivos.has(id)) { el.remove(); nodos.delete(id); }
    });
    cont.setAttribute('aria-busy', 'false');
    podarSeleccion();
    return true;
  }

  // ---------- Selección múltiple ----------
  function podarSeleccion() {
    var ids = new Set(items.map(function (it) { return String(it.id); }));
    seleccion.forEach(function (id) { if (!ids.has(id)) seleccion.delete(id); });
    actualizarBarra();
  }

  function actualizarBarra() {
    var n = seleccion.size;
    $('nSel').textContent = n === 1 ? '1 seleccionada' : fmtNum.format(n) + ' seleccionadas';
    $('bSelCopiar').disabled = n === 0;
    $('bSelBorrar').disabled = n === 0;
    if (n === 0) restaurarBorrarLote();
    var todas = items.length > 0 && n === items.length;
    $('bSelTodas').textContent = todas ? 'Ninguna' : 'Todas';
  }

  function marcarCasillas() {
    nodos.forEach(function (el, id) {
      var c = el.querySelector('.sel input');
      if (c) c.checked = seleccion.has(id);
      el.classList.toggle('marcada', seleccion.has(id));
    });
    actualizarBarra();
  }

  function entrarSeleccion() {
    modoSeleccion = true;
    $('lista').classList.add('seleccionando');
    $('barraSel').hidden = false;
    document.body.classList.add('con-barra');
    $('bSeleccionar').textContent = 'Listo';
    $('bSeleccionar').setAttribute('aria-pressed', 'true');
    actualizarBarra();
  }

  function salirSeleccion() {
    modoSeleccion = false;
    seleccion.clear();
    $('lista').classList.remove('seleccionando');
    $('barraSel').hidden = true;
    document.body.classList.remove('con-barra');
    $('bSeleccionar').textContent = 'Seleccionar';
    $('bSeleccionar').setAttribute('aria-pressed', 'false');
    marcarCasillas();
  }

  function textoSeleccionado() {
    return items.filter(function (it) { return seleccion.has(String(it.id)); })
      .map(function (it) { return String(it.texto); }).join('\n\n');
  }

  function restaurarBorrarLote() {
    var b = $('bSelBorrar');
    clearTimeout(b._t);
    delete b.dataset.confirmar;
    b.classList.remove('confirmar');
    b.textContent = 'Borrar';
  }

  function borrarSeleccion() {
    var b = $('bSelBorrar');
    var ids = Array.from(seleccion);
    if (!ids.length) return;
    if (b.dataset.confirmar !== '1') {
      b.dataset.confirmar = '1';
      b.classList.add('confirmar');
      b.textContent = '¿Borrar ' + ids.length + '?';
      clearTimeout(b._t);
      b._t = setTimeout(restaurarBorrarLote, 3000);
      return;
    }
    clearTimeout(b._t);
    b.disabled = true;
    b.textContent = 'Borrando…';
    mutar('borrar', { ids: ids }).then(function (r) {
      if (!sesion) return;
      if (r.ok) {
        salirSeleccion();
        pintar(r.items);
        marcarActualizado();
        limpiarError();
        toast(ids.length === 1 ? 'Borrada 1 entrada' : 'Borradas ' + ids.length + ' entradas');
        return;
      }
      if (r.code === 'SESION') { sesionVencida(r); return; }
      toast(r.error || 'No se borró');
    }, function (e) {
      mostrarFalloRed(e);
      toast('Sin conexión: no se borró');
    }).then(function () {
      restaurarBorrarLote();
      actualizarBarra();
    });
  }

  // ---------- Acciones por entrada ----------
  function copiar(texto, btn, id, alCopiar) {
    var original = btn.textContent;
    function listo(ok) {
      clearTimeout(btn._t);
      if (ok && id) marcarCopiada(id);
      if (ok && alCopiar) alCopiar();
      btn.textContent = ok ? 'Copiado ✓' : 'No se pudo';
      btn.classList.toggle('ok-flash', ok);
      btn._t = setTimeout(function () {
        btn.textContent = original;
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
      if (!sesion) return;
      if (r.ok) {
        pintar(r.items);
        marcarActualizado();
        limpiarError();
        toast('Borrado');
        return;
      }
      if (r.code === 'SESION') { sesionVencida(r); return; }
      toast(r.error || 'No se borró');
      restaurarBorrar(btn, fecha);
    }, function (e) {
      mostrarFalloRed(e);
      toast(e.tipo === 'timeout' ? 'El servidor tardó demasiado; revisa la lista' : 'Sin conexión: no se borró');
      restaurarBorrar(btn, fecha);
    });
  }

  // Borrado directo (sin doble toque): lo usa "copiar" en las entradas secretas
  function borrarIds(ids, mensaje) {
    return mutar('borrar', { ids: ids }).then(function (r) {
      if (!sesion) return;
      if (r.ok) { pintar(r.items); marcarActualizado(); limpiarError(); toast(mensaje); return; }
      if (r.code === 'SESION') { sesionVencida(r); return; }
      toast('Copiada, pero no se pudo borrar: bórrala a mano');
    }, function (e) {
      mostrarFalloRed(e);
      toast('Copiada, pero sin conexión no se borró: bórrala a mano');
    });
  }

  function textoCaduca(iso) {
    var ms = Date.parse(iso) - Date.now();
    if (!(ms > 0)) return '🔒 Secreto · caducada';
    var min = Math.ceil(ms / 60000);
    return '🔒 Secreto · se borra en ' + min + ' min';
  }

  // Cada 15 s: actualiza el contador y retira de la vista las secretas caducadas (el servidor ya las purga)
  function vigilarSecretos() {
    var quitadas = false;
    nodos.forEach(function (el, k) {
      if (!el.dataset.caduca) return;
      if (!(Date.parse(el.dataset.caduca) > Date.now())) {
        el.remove(); nodos.delete(k); quitadas = true;
        items = items.filter(function (it) { return String(it.id) !== k; });
        seleccion.delete(k);
        return;
      }
      var chip = el.querySelector('.chip-secreto');
      if (chip) chip.textContent = textoCaduca(el.dataset.caduca);
    });
    if (quitadas) { firma = null; actualizarBarra(); if (!items.length) mensajeLista('Aún no hay entradas. Lo que guardes aparecerá aquí y en tus otros dispositivos.', 'vacio'); }
  }

  function fijar(id, fijo, btn) {
    btn.disabled = true;
    mutar('fijar', { id: id, fijo: fijo }).then(function (r) {
      if (!sesion) return;
      if (r.ok) {
        pintar(r.items);
        marcarActualizado();
        limpiarError();
        toast(fijo ? 'Fijada arriba' : 'Ya no está fijada');
        return;
      }
      if (r.code === 'SESION') { sesionVencida(r); return; }
      toast(r.error || 'No se pudo fijar');
      btn.disabled = false;
    }, function (e) {
      mostrarFalloRed(e);
      toast('Sin conexión: no se pudo fijar');
      btn.disabled = false;
    });
  }

  function guardar() {
    var area = $('txt');
    var b = $('bGuardar');
    var texto = area.value;
    if (b.disabled || !sesion) return;
    if (!texto.trim()) { toast('Escribe algo primero'); area.focus(); return; }
    if (texto.length > MAX_CHARS) { toast('Máximo ' + fmtNum.format(MAX_CHARS) + ' caracteres'); return; }
    if (navigator.onLine === false) { actualizarRed(); toast('Sin conexión: no se guardó'); return; }
    var bs = $('bSecreto');
    var secreto = !!bs && bs.getAttribute('aria-pressed') === 'true';
    b.disabled = true;
    b.textContent = 'Guardando…';
    mutar('guardar', { texto: texto, secreto: secreto }).then(function (r) {
      if (!sesion) return;
      if (r.ok) {
        if (area.value === texto) { area.value = ''; contar(); }
        if (secreto) ponerSecreto(false);
        pintar(r.items);
        marcarActualizado();
        limpiarError();
        toast(secreto ? 'Guardado como secreto: se borra al copiarlo o en 10 min' : 'Guardado');
        return;
      }
      if (r.code === 'SESION') { sesionVencida(r); return; }
      toast(r.error || 'No se guardó');
    }, function (e) {
      mostrarFalloRed(e);
      toast(e.tipo === 'timeout' ? 'El servidor tardó demasiado; revisa si se guardó' : 'Sin conexión: no se guardó');
    }).then(function () {
      b.disabled = false;
      b.textContent = $('bSecreto').getAttribute('aria-pressed') === 'true' ? 'Guardar secreto' : 'Guardar';
    });
  }

  // ---------- Eventos ----------
  $('fLogin').addEventListener('submit', function (e) { e.preventDefault(); entrar(); });
  $('bOperadores').addEventListener('click', function () { $('errLogin').textContent = ''; cargarOperadores(); });
  $('bGuardar').addEventListener('click', guardar);
  function ponerSecreto(si) {
    var bs = $('bSecreto');
    bs.setAttribute('aria-pressed', si ? 'true' : 'false');
    bs.classList.toggle('activo', si);
    $('bGuardar').textContent = si ? 'Guardar secreto' : 'Guardar';
  }
  $('bSecreto').addEventListener('click', function () { ponerSecreto($('bSecreto').getAttribute('aria-pressed') !== 'true'); });
  setInterval(vigilarSecretos, 15000);
  $('txt').addEventListener('input', contar);
  $('txt').addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); guardar(); }
  });
  $('bActualizar').addEventListener('click', function () { refrescar(true).then(programar); });
  $('bReintentar').addEventListener('click', function () { if (sesion) refrescar(true).then(programar); });
  $('bSeleccionar').addEventListener('click', function () { if (modoSeleccion) salirSeleccion(); else entrarSeleccion(); });
  $('bSelCancelar').addEventListener('click', salirSeleccion);
  $('bSelTodas').addEventListener('click', function () {
    var todas = items.length > 0 && seleccion.size === items.length;
    seleccion.clear();
    if (!todas) items.forEach(function (it) { seleccion.add(String(it.id)); });
    marcarCasillas();
  });
  $('bSelCopiar').addEventListener('click', function () {
    if (!seleccion.size) return;
    var secretas = items.filter(function (it) { return it.secreto && seleccion.has(String(it.id)); }).map(function (it) { return String(it.id); });
    copiar(textoSeleccionado(), $('bSelCopiar'), null, secretas.length ? function () { borrarIds(secretas, 'Copiadas; las secretas se borraron'); } : null);
  });
  $('bSelBorrar').addEventListener('click', borrarSeleccion);
  $('bSalir').addEventListener('click', function () {
    var s = sesion;
    olvidarSesion();
    if (s && s.origen === 'propia') supabase('core_logout_service', { p_token: s.token }).catch(function () { /* el token caduca solo */ });
    mostrarLogin('');
    toast(s && s.origen === 'suite' ? 'Saliste del portapapeles en esta pestaña' : 'Sesión cerrada en este dispositivo');
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') { detener(); return; }
    if (sesion) refrescar(false).then(programar);
  });
  window.addEventListener('offline', actualizarRed);
  window.addEventListener('online', function () {
    actualizarRed();
    if (sesion) refrescar(false).then(programar);
    else if (!operadoresListos && !$('vistaLogin').hidden) cargarOperadores();
  });

  // ---------- Arranque ----------
  function iniciar() {
    local(CLAVE_ANTIGUA, null); // la versión anterior guardaba un PIN propio: se elimina
    contar();
    if (!API_RE.test(API_URL) || !SUPABASE_RE.test(SUPABASE_URL) || SUPABASE_KEY.indexOf('sb_publishable_') !== 0) {
      vista('config');
      $('configDetalle').textContent = 'La configuración no es válida: revisa API_URL (…/exec), SUPABASE_URL y ' +
        'SUPABASE_KEY (sb_publishable_…) en portapapeles/portapapeles-config.js.';
      return;
    }
    var s = sesionGuardada();
    if (s) {
      sesion = s;
      abrirApp();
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

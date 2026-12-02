/* Portapapeles personal · escáner de etiquetas · version 20261202-clip10
 * Foto de la etiqueta del módem → solo la CLAVE DE ADMINISTRACIÓN (la "Password" que va tras "Username").
 * El QR (zxing-cpp) solo sirve para ubicar y enderezar el texto; la clave WiFi se ignora.
 * Todo se procesa en este dispositivo: la foto nunca sale del navegador.
 * Las librerías (zxing-wasm, Tesseract) se cargan solo al usar el escáner, desde /portapapeles/vendor/.
 * El DOM se construye con createElement/textContent; nada de HTML con datos de la foto.
 */
(function () {
  'use strict';

  var VERSION = '20261202-clip10';
  var VENDOR = 'vendor/';
  var MAX_LADO = 2000;      // px del lado mayor al procesar la foto
  var QR_SALIDA = 775;      // ancho del QR en el recorte para el OCR (letra ~ 30-40 px)
  var CONF_MIN = 100;       // % de lecturas que deben coincidir en un carácter; si no, se marca en ámbar
  var LARGO_HABITUAL = 12;  // claves de las etiquetas Sagemcom vistas: 26/26 de 12 caracteres (solo desempata)
  var MISMA_FORMA = 'cosvwxzkpuCOSVWXZKPU'; // mayúscula y minúscula casi iguales
  var PARECIDOS = '0O1lI|5S2Z8B-_.7/qQ9g6b'; // q/Q y 6/b/9/g: confusiones vistas en etiquetas reales
  // Zona de texto respecto al QR (unidades = lado del QR): a su derecha y un poco por encima
  var ZONA_DER = { x0: 1.05, x1: 5.3, y0: -0.45, y1: 1.25 };
  var ZONA_IZQ = { x0: -4.3, x1: -0.05, y0: -0.45, y1: 1.25 };

  var worker = null;
  var trabajando = false;
  var ultimo = null; // último resultado interpretado (diagnóstico local)
  // Si la descarga del lector se cuelga (red móvil inestable), no esperar para siempre: plazo + 1 reintento
  var PLAZO_LECTOR = (window.PORTAPAPELES_CONFIG && window.PORTAPAPELES_CONFIG.ESCANER_PLAZO_MS) || 60000;

  function $(id) { return document.getElementById(id); }

  function aviso(texto) {
    var t = $('toast');
    if (!t) return;
    t.textContent = texto;
    t.classList.add('visible');
    clearTimeout(aviso._t);
    aviso._t = setTimeout(function () { t.classList.remove('visible'); }, 2400);
  }

  function estado(texto, tipo) {
    var e = $('escEstado');
    e.textContent = texto || '';
    e.dataset.tipo = tipo || '';
  }

  // ---------- Carga diferida de librerías ----------
  function cargarScript(src) {
    return new Promise(function (ok, mal) {
      if (document.querySelector('script[data-escaner="' + src + '"]')) return ok();
      var s = document.createElement('script');
      s.src = src;
      s.dataset.escaner = src;
      s.onload = function () { ok(); };
      s.onerror = function () { s.remove(); mal(new Error('No se pudo descargar el lector. Revisa la conexión.')); };
      document.head.appendChild(s);
    });
  }

  var qrListo = null;
  function cargarQR() {
    if (qrListo) return qrListo;
    var wasm = new URL(VENDOR + 'zxing_reader.wasm?v=' + VERSION, location.href).href;
    qrListo = cargarScript(VENDOR + 'zxing-reader.js?v=' + VERSION).then(function () {
      // El .wasm se sirve desde esta app (nunca desde un CDN)
      return window.ZXingWASM.prepareZXingModule({
        overrides: { locateFile: function (ruta, prefijo) { return /\.wasm$/.test(ruta) ? wasm : prefijo + ruta; } },
        fireImmediately: true
      });
    }).catch(function (e) { qrListo = null; throw e; });
    return qrListo;
  }

  function conPlazo(promesa, ms) {
    return new Promise(function (ok, mal) {
      var t = setTimeout(function () { var e = new Error('El lector tardó demasiado en prepararse.'); e.plazo = true; mal(e); }, ms);
      promesa.then(function (v) { clearTimeout(t); ok(v); }, function (e) { clearTimeout(t); mal(e); });
    });
  }

  // El modelo (~3 MB) se descarga aquí y no dentro de Tesseract: así se puede CANCELAR si se atasca
  // (una descarga colgada dentro del worker no se puede abortar y bloquea las siguientes a la misma
  // URL). Al reintentar se usa además otra URL (?r=…) y cache: 'no-store' como segunda barrera.
  function descargarModelo(intento) {
    var url = VENDOR + 'ocr/eng.traineddata.gz?v=' + VERSION + (intento ? '&r=' + intento + '-' + Date.now() : '');
    var ctrl = new AbortController();
    var vigia = null;
    var rearmar = function () { clearTimeout(vigia); vigia = setTimeout(function () { ctrl.abort(); }, PLAZO_LECTOR); };
    rearmar();
    return fetch(url, { signal: ctrl.signal, cache: intento ? 'no-store' : 'default' }).then(function (res) {
      if (!res.ok) throw new Error('No se pudo descargar el lector (HTTP ' + res.status + ').');
      var total = Number(res.headers.get('content-length')) || 0;
      if (!res.body || !res.body.getReader) return res.arrayBuffer().then(function (b) { return new Uint8Array(b); });
      var lector = res.body.getReader(), partes = [], recibido = 0;
      var leer = function () {
        return lector.read().then(function (r) {
          if (r.done) return;
          rearmar(); // el plazo cuenta desde el último dato recibido: una red lenta no es un atasco
          partes.push(r.value); recibido += r.value.length;
          if (total) estado('Descargando el lector (solo la primera vez)… ' + Math.round(recibido * 100 / total) + '%');
          return leer();
        });
      };
      return leer().then(function () {
        var out = new Uint8Array(recibido), pos = 0;
        partes.forEach(function (p) { out.set(p, pos); pos += p.length; });
        return out;
      });
    }).then(function (datos) { clearTimeout(vigia); return datos; }, function (e) {
      clearTimeout(vigia);
      if (e && e.name === 'AbortError') { var x = new Error('La descarga del lector se atascó.'); x.plazo = true; throw x; }
      throw e;
    });
  }

  // Caché de modelos de Tesseract 5.1.1 (idb-keyval): base "keyval-store", almacén "keyval",
  // clave "<cachePath>/eng.traineddata". Se escribe aquí para que el lector no descargue nada.
  var CACHE_MODELO = 'portapapeles-ocr-eng-4.0.0_best_int';
  function idb(modo, valor) {
    return new Promise(function (ok, mal) {
      if (!window.indexedDB) return mal(new Error('sin IndexedDB'));
      var rq = indexedDB.open('keyval-store');
      rq.onupgradeneeded = function () { rq.result.createObjectStore('keyval'); };
      rq.onerror = function () { mal(rq.error); };
      rq.onsuccess = function () {
        var db = rq.result, tx, r;
        try { tx = db.transaction('keyval', modo === 'leer' ? 'readonly' : 'readwrite'); } catch (e) { db.close(); return mal(e); }
        var st = tx.objectStore('keyval');
        r = modo === 'leer' ? st.get(CACHE_MODELO + '/eng.traineddata') : st.put(valor, CACHE_MODELO + '/eng.traineddata');
        tx.oncomplete = function () { db.close(); ok(r.result); };
        tx.onerror = tx.onabort = function () { db.close(); mal(tx.error); };
      };
    });
  }

  function modeloEnCache() {
    return idb('leer').then(function (v) { return !!(v && v.length > 1000000); }, function () { return false; });
  }

  function obtenerWorker() {
    if (worker) return worker;
    worker = modeloEnCache().then(function (hay) {
      if (hay) return true;
      estado('Descargando el lector (solo la primera vez)…');
      return descargarModelo(0).catch(function (e) {
        if (!e || !e.plazo) throw e;
        estado('La descarga del lector se atascó; reintentando…');
        return descargarModelo(1);
      }).then(function (datos) {
        return idb('escribir', datos).then(function () { return true; }, function () { return false; }); // sin IndexedDB: Tesseract lo descarga
      });
    }).then(function (enCache) {
      return conPlazo(crearWorker(enCache), PLAZO_LECTOR).catch(function (e) {
        if (!e || !e.plazo) throw e;
        estado('El lector tardó en arrancar; reintentando…');
        return conPlazo(crearWorker(enCache), PLAZO_LECTOR);
      });
    }).catch(function (e) {
      worker = null;
      if (e && e.plazo) throw new Error('No se pudo preparar el lector (conexión lenta o inestable). Toca «Otra foto» para reintentar.');
      throw e;
    });
    return worker;
  }

  function crearWorker(enCache) {
    var base = new URL(VENDOR + 'ocr', location.href).href; // sin barra final: la librería añade "/archivo"
    return cargarScript(VENDOR + 'ocr/tesseract.min.js?v=' + VERSION).then(function () {
      return window.Tesseract.createWorker('eng', 1, {
        workerPath: base + '/worker.min.js?v=' + VERSION,
        corePath: base,
        langPath: base,      // solo si no hay IndexedDB (modo privado estricto)
        gzip: true,
        cachePath: CACHE_MODELO,
        cacheMethod: enCache ? 'readOnly' : 'write',
        workerBlobURL: false,
        logger: function (m) {
          if (!m || typeof m.progress !== 'number') return;
          var pct = Math.round(m.progress * 100);
          if (/core|language|traineddata/i.test(m.status || '')) estado('Preparando el lector… ' + pct + '%');
          else if (/recogniz/i.test(m.status || '')) estado('Leyendo el texto… ' + pct + '%');
        }
      });
    });
  }

  // ---------- Imagen ----------
  function leerImagen(archivo) {
    var abrir = window.createImageBitmap
      ? createImageBitmap(archivo, { imageOrientation: 'from-image' }).catch(function () { return createImageBitmap(archivo); })
      : Promise.reject(new Error('Este navegador no puede leer imágenes.'));
    return abrir.then(function (bmp) {
      var esc = Math.min(1, MAX_LADO / Math.max(bmp.width, bmp.height));
      var c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * esc));
      c.height = Math.max(1, Math.round(bmp.height * esc));
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      if (bmp.close) bmp.close();
      return c;
    });
  }

  // zxing-cpp: robusto con fotos inclinadas y reflejos; devuelve las 4 esquinas del QR
  function buscarQR(c) {
    var x = c.getContext('2d', { willReadFrequently: true });
    var datos = x.getImageData(0, 0, c.width, c.height);
    return window.ZXingWASM.readBarcodes(datos, { formats: ['QRCode'], tryHarder: true, tryRotate: true, tryInvert: true, maxNumberOfSymbols: 1 })
      .then(function (r) {
        var q = (r || []).filter(function (b) { return b.isValid !== false && b.text; })[0];
        if (!q) return null;
        var p = q.position;
        return { texto: q.text, loc: { topLeftCorner: p.topLeft, topRightCorner: p.topRight, bottomLeftCorner: p.bottomLeft, bottomRightCorner: p.bottomRight } };
      });
  }

  // WIFI:S:<ssid>;T:<WPA|WEP|nopass>;P:<clave>;H:<oculta>;;  (\ escapa ; , : \)
  function leerWifi(texto) {
    if (!/^WIFI:/i.test(texto || '')) return null;
    var campos = {};
    var re = /([A-Za-z]+):((?:\\.|[^;\\])*);/g;
    var m;
    var cuerpo = texto.slice(5);
    while ((m = re.exec(cuerpo))) campos[m[1].toUpperCase()] = m[2].replace(/\\(.)/g, '$1');
    return { ssid: campos.S || '', clave: campos.P || '', tipo: campos.T || '' };
  }

  // Recorte enderezado de la zona de texto junto al QR
  function recorte(c, loc, zona) {
    var tl = loc.topLeftCorner, tr = loc.topRightCorner, bl = loc.bottomLeftCorner;
    var qw = Math.hypot(tr.x - tl.x, tr.y - tl.y);
    var qh = Math.hypot(bl.x - tl.x, bl.y - tl.y);
    var ang = Math.atan2(tr.y - tl.y, tr.x - tl.x);
    var esc = QR_SALIDA / qw;
    var W = Math.round((zona.x1 - zona.x0) * qw * esc);
    var H = Math.round((zona.y1 - zona.y0) * qh * esc);
    var o = document.createElement('canvas');
    o.width = W; o.height = H;
    var x = o.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#ffffff';
    x.fillRect(0, 0, W, H);
    x.imageSmoothingEnabled = true;
    x.imageSmoothingQuality = 'high';
    x.translate(-zona.x0 * qw * esc, -zona.y0 * qh * esc);
    x.scale(esc, esc);
    x.rotate(-ang);
    x.translate(-tl.x, -tl.y);
    x.drawImage(c, 0, 0);
    return realzar(o);
  }

  // Sin QR: candidatas a etiqueta = zonas claras conectadas grandes. Su eje principal (momentos de
  // 2.º orden) da el ángulo; su extensión, el recorte. Se ordenan por densidad de bordes claro/oscuro
  // en su interior (el texto impreso da muchos): un fondo liso o una sombra casi no los tiene.
  // Medido en una foto real: etiqueta 0,099; papel con sombra 0,002.
  var BORDES_MIN = 0.01;
  function buscarEtiquetas(c) {
    var f = Math.min(1, 480 / Math.max(c.width, c.height));
    var w = Math.max(1, Math.round(c.width * f)), h = Math.max(1, Math.round(c.height * f));
    var t = document.createElement('canvas'); t.width = w; t.height = h;
    var x = t.getContext('2d', { willReadFrequently: true });
    x.drawImage(c, 0, 0, w, h);
    var p = x.getImageData(0, 0, w, h).data, n = w * h, g = new Uint8Array(n), hist = new Array(256).fill(0), i;
    for (i = 0; i < n; i++) { g[i] = (p[i * 4] * 299 + p[i * 4 + 1] * 587 + p[i * 4 + 2] * 114) / 1000 | 0; hist[g[i]]++; }
    var suma = 0, sB = 0, wB = 0, mejor = 0, um = 128, tt;
    for (tt = 0; tt < 256; tt++) suma += tt * hist[tt];
    for (tt = 0; tt < 256; tt++) {
      wB += hist[tt]; if (!wB) continue; var wF = n - wB; if (!wF) break;
      sB += tt * hist[tt]; var d = sB / wB - (suma - sB) / wF, v = wB * wF * d * d;
      if (v > mejor) { mejor = v; um = tt; }
    }
    um = Math.max(um, 120);
    var etq = new Int32Array(n), pila = new Int32Array(n), id = 0, areas = [0];
    for (i = 0; i < n; i++) {
      if (etq[i] || g[i] <= um) continue;
      id++; var area = 0, sp = 0; pila[sp++] = i; etq[i] = id;
      while (sp) {
        var k = pila[--sp], kx = k % w; area++;
        if (kx > 0 && !etq[k - 1] && g[k - 1] > um) { etq[k - 1] = id; pila[sp++] = k - 1; }
        if (kx < w - 1 && !etq[k + 1] && g[k + 1] > um) { etq[k + 1] = id; pila[sp++] = k + 1; }
        if (k >= w && !etq[k - w] && g[k - w] > um) { etq[k - w] = id; pila[sp++] = k - w; }
        if (k < n - w && !etq[k + w] && g[k + w] > um) { etq[k + w] = id; pila[sp++] = k + w; }
      }
      areas.push(area);
    }
    var ids = [];
    for (i = 1; i <= id; i++) if (areas[i] >= n * 0.02 && areas[i] <= n * 0.85) ids.push(i);
    ids.sort(function (a, b2) { return areas[b2] - areas[a]; });
    var q = function (a, r) { return a[Math.min(a.length - 1, Math.max(0, Math.round(r * (a.length - 1))))]; };
    var lista = [];
    ids.slice(0, 5).forEach(function (cid) {
      var A = areas[cid], sx = 0, sy = 0, xx = 0, yy = 0, xy = 0, xv, yv, j;
      for (j = 0; j < n; j++) if (etq[j] === cid) { sx += j % w; sy += (j / w) | 0; }
      var mx = sx / A, my = sy / A;
      for (j = 0; j < n; j++) if (etq[j] === cid) { xv = j % w - mx; yv = ((j / w) | 0) - my; xx += xv * xv; yy += yv * yv; xy += xv * yv; }
      var ang = 0.5 * Math.atan2(2 * xy, xx - yy);
      if (Math.abs(ang) > Math.PI / 4) return;
      var co = Math.cos(ang), se = Math.sin(ang), us = [], vs = [];
      for (j = 0; j < n; j++) if (etq[j] === cid) { xv = j % w - mx; yv = ((j / w) | 0) - my; us.push(xv * co + yv * se); vs.push(-xv * se + yv * co); }
      us.sort(function (a, b2) { return a - b2; }); vs.sort(function (a, b2) { return a - b2; });
      var u0 = q(us, 0.01), u1 = q(us, 0.99), v0 = q(vs, 0.01), v1 = q(vs, 0.99);
      if (u1 - u0 < (v1 - v0) * 1.3) return;
      // bordes horizontales claro↔oscuro dentro del rectángulo interior (10 % de margen)
      var iu0 = u0 + (u1 - u0) * 0.1, iu1 = u1 - (u1 - u0) * 0.1, iv0 = v0 + (v1 - v0) * 0.1, iv1 = v1 - (v1 - v0) * 0.1;
      var dentro = 0, bordes = 0, uu, vv;
      for (j = 0; j < n; j++) {
        xv = j % w - mx; yv = ((j / w) | 0) - my; uu = xv * co + yv * se; vv = -xv * se + yv * co;
        if (uu < iu0 || uu > iu1 || vv < iv0 || vv > iv1) continue;
        dentro++;
        if (j % w < w - 1 && (g[j] > um) !== (g[j + 1] > um)) bordes++;
      }
      var dens = dentro ? bordes / dentro : 0;
      if (dens < BORDES_MIN) return;
      lista.push({ cx: mx / f, cy: my / f, ang: ang, u0: u0 / f, u1: u1 / f, v0: v0 / f, v1: v1 / f, bordes: dens });
    });
    lista.sort(function (a, b2) { return b2.bordes - a.bordes; });
    return lista.slice(0, 3);
  }

  function recorteEtiqueta(c, e) {
    var mu = (e.u1 - e.u0) * 0.04, mv = (e.v1 - e.v0) * 0.06;
    var u0 = e.u0 - mu, u1 = e.u1 + mu, v0 = e.v0 - mv, v1 = e.v1 + mv;
    var esc = Math.min(4, Math.max(1, 560 / (v1 - v0))); // ~5 renglones → letra de ~40 px
    var W = Math.round((u1 - u0) * esc), H = Math.round((v1 - v0) * esc);
    if (W * H > 16e6) { var r = Math.sqrt(16e6 / (W * H)); esc *= r; W = Math.round(W * r); H = Math.round(H * r); }
    var o = document.createElement('canvas'); o.width = W; o.height = H;
    var x = o.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#ffffff'; x.fillRect(0, 0, W, H);
    x.imageSmoothingQuality = 'high';
    x.translate(-u0 * esc, -v0 * esc); x.scale(esc, esc); x.rotate(-e.ang); x.translate(-e.cx, -e.cy);
    x.drawImage(c, 0, 0);
    return realzar(o);
  }

  function escalar(c, ancho) {
    var f = ancho / c.width;
    if (f <= 1.05) return realzar(copiar(c));
    var o = document.createElement('canvas');
    o.width = Math.round(c.width * f); o.height = Math.round(c.height * f);
    var x = o.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingQuality = 'high';
    x.drawImage(c, 0, 0, o.width, o.height);
    return realzar(o);
  }

  function copiar(c) {
    var o = document.createElement('canvas');
    o.width = c.width; o.height = c.height;
    o.getContext('2d', { willReadFrequently: true }).drawImage(c, 0, 0);
    return o;
  }

  // Escala de grises + estiramiento de contraste (percentiles 2 % y 98 %)
  function realzar(o) {
    var x = o.getContext('2d', { willReadFrequently: true });
    var img = x.getImageData(0, 0, o.width, o.height);
    var p = img.data, n = p.length / 4, hist = new Uint32Array(256), i;
    for (i = 0; i < p.length; i += 4) {
      var g = (p[i] * 299 + p[i + 1] * 587 + p[i + 2] * 114) / 1000 | 0;
      p[i] = g; hist[g]++;
    }
    var acc = 0, lo = 0, hi = 255;
    for (i = 0; i < 256; i++) { acc += hist[i]; if (acc >= n * 0.02) { lo = i; break; } }
    acc = 0;
    for (i = 255; i >= 0; i--) { acc += hist[i]; if (acc >= n * 0.02) { hi = i; break; } }
    var rango = Math.max(1, hi - lo);
    for (i = 0; i < p.length; i += 4) {
      var v = Math.max(0, Math.min(255, Math.round((p[i] - lo) * 255 / rango)));
      p[i] = p[i + 1] = p[i + 2] = v;
    }
    x.putImageData(img, 0, 0);
    return o;
  }

  // ---------- OCR ----------
  var ETIQUETAS = {
    ssid: 'ssid', network: 'ssid', red: 'ssid',
    password: 'clave', passwd: 'clave', pass: 'clave', key: 'clave', clave: 'clave', contrasena: 'clave', wpakey: 'clave',
    username: 'usuario', user: 'usuario', usuario: 'usuario',
    login: 'login', url: 'login'
  };

  // Tolerante a errores del OCR en la propia etiqueta ("Passwordg", "Passward", "Usemame"): hasta 2 cambios
  function distancia(a, b) {
    var d = [], i, j;
    for (i = 0; i <= a.length; i++) d[i] = [i];
    for (j = 0; j <= b.length; j++) d[0][j] = j;
    for (i = 1; i <= a.length; i++) for (j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    return d[a.length][b.length];
  }
  function etiqueta(t) {
    if (!t) return null;
    if (ETIQUETAS[t]) return ETIQUETAS[t];
    if (t.length < 4) return null;
    var mejor = null, dm = 3;
    Object.keys(ETIQUETAS).forEach(function (k) {
      if (k.length < 5) return; // las cortas (user, pass, red…) solo exactas
      var dd = distancia(t, k);
      if (dd < dm && dd <= Math.floor(k.length / 4)) { dm = dd; mejor = ETIQUETAS[k]; }
    });
    return mejor;
  }

  function simbolosDe(palabras) {
    var out = [];
    palabras.forEach(function (w) {
      var s = w.symbols && w.symbols.length ? w.symbols : String(w.text || '').split('').map(function (ch) { return { text: ch, confidence: w.confidence }; });
      s.forEach(function (sym) { out.push({ c: String(sym.text || ''), conf: Math.round(sym.confidence || 0) }); });
      out.push(null); // separador de palabra
    });
    return out;
  }

  function campos(data) {
    var res = [];
    (data.lines || []).forEach(function (l) {
      var palabras = (l.words || []).filter(function (w) { return String(w.text || '').trim(); });
      // La etiqueta ("Password:") puede venir tras ruido del borde (agujeros, sombras): se busca en las 3 primeras palabras
      var k, tipo = null;
      for (k = 0; k < Math.min(3, palabras.length); k++) {
        var etiquetaTxt = String(palabras[k].text).split(/[:;]/)[0].toLowerCase().normalize('NFD').replace(/[^a-z]/g, '');
        tipo = etiqueta(etiquetaTxt);
        if (tipo) break;
      }
      if (!tipo) return;
      palabras = palabras.slice(k);
      var sims = simbolosDe(palabras);
      // valor = símbolos tras el primer ":" o ";", o tras la primera palabra si no hay
      var corte = -1, i;
      for (i = 0; i < sims.length; i++) if (sims[i] && (sims[i].c === ':' || sims[i].c === ';')) { corte = i; break; }
      if (corte < 0) corte = sims.indexOf(null);
      // El valor es TODO el resto de la línea: el OCR a veces parte una clave en dos "palabras"
      var valor = [];
      for (i = corte + 1; i < sims.length; i++) if (sims[i]) valor.push(sims[i]);
      if (!valor.length) return;
      var confs = palabras.slice(1).map(function (w) { return w.confidence; }).filter(function (c) { return typeof c === 'number'; });
      var confPalabra = confs.length ? Math.round(Math.min.apply(null, confs)) : 0;
      // Geometría para la 2.ª pasada: desde el final de la etiqueta hasta el final de la línea
      var lb = l.bbox || {}, eb = (palabras[0] && palabras[0].bbox) || lb, bl = l.baseline || {};
      var geo = (lb.x1 > lb.x0 && lb.y1 > lb.y0) ? {
        x0: lb.x0, xv: eb.x1, x1: lb.x1, y0: lb.y0, y1: lb.y1,
        ang: (bl.x1 > bl.x0) ? Math.atan2(bl.y1 - bl.y0, bl.x1 - bl.x0) : 0
      } : null;
      var nPal = 0;
      for (i = corte + 1; i < sims.length; i++) if (sims[i] && (i === corte + 1 || !sims[i - 1])) nPal++;
      res.push({ tipo: tipo, chars: valor, conf: confPalabra, geo: geo, palabras: nPal, texto: valor.map(function (s) { return s.c; }).join('') });
    });
    return res;
  }

  var PSM_AUTO = '3', PSM_BLOQUE = '6', PSM_LINEA = '7';
  // Caracteres posibles en una clave de etiqueta: sin espacios ni signos que el OCR confunde con manchas (. , ; : ' " ` | ? /)
  var PERMITIDOS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-%&$#@!*+=_';
  var PERMITIDOS_LINEA = PERMITIDOS + ':'; // ":" solo para separar la etiqueta del valor

  // bloque: en un recorte de etiqueta, si el análisis de página (PSM 3) no ve texto —lo toma todo como
  // imagen por las zonas negras del equipo—, se repite como bloque uniforme (PSM 6).
  // ---------- Elegir la clave de administración ----------
  // Una clave de etiqueta tiene 6–20 caracteres y como mucho 3 trozos (el OCR a veces la parte). Así se
  // descartan frases que contienen "contraseña" (p. ej. una captura de pantalla con el texto de la app).
  function plausible(f) { return f.tipo === 'clave' && f.texto.length >= 6 && f.texto.length <= 20 && (f.palabras || 1) <= 3; }
  function parecida(a, b) { return !!a && !!b && distancia(a, b) <= 2; }
  // Orden en la etiqueta: SSID, Password (WiFi), Login, Username, Password (admin).
  // 1) la clave tras "Username"; 2) con dos o más claves, la última; 3) con una sola: es la admin salvo
  // que coincida con la WiFi del QR.
  function elegirAdmin(lista, qr) {
    var vioUsuario = false, trasUsuario = null, claves = [];
    lista.forEach(function (f) {
      if (f.tipo === 'usuario') vioUsuario = true;
      else if (plausible(f)) { claves.push(f); if (vioUsuario && !trasUsuario) trasUsuario = f; }
    });
    if (trasUsuario) return trasUsuario;
    if (claves.length >= 2) return claves[claves.length - 1];
    if (claves.length === 1 && !(qr && parecida(claves[0].texto, qr.clave))) { claves[0].sinUsuario = true; return claves[0]; }
    return null;
  }

  function reconocer(lienzo, qr, bloque) {
    var w;
    var leer = function (psm) {
      return w.setParameters({ tessedit_pageseg_mode: psm, tessedit_char_whitelist: '' })
        .then(function () { return w.recognize(lienzo); })
        .then(function (r) { return campos(r.data); });
    };
    return obtenerWorker().then(function (x) { w = x; return leer(PSM_AUTO); })
      .then(function (lista) {
        if (!bloque || elegirAdmin(lista, qr)) return lista;
        return leer(PSM_BLOQUE).then(function (l6) { return w.setParameters({ tessedit_pageseg_mode: PSM_AUTO }).then(function () { return l6; }); });
      })
      .then(function (lista) {
        // 2.ª pasada (5 variantes + voto) SOLO sobre la línea de la clave de administración
        var admin = elegirAdmin(lista, qr);
        lista.admin = admin;
        if (!admin || !admin.geo) return lista;
        return refinar(w, lienzo, admin, LARGO_HABITUAL).then(function () {
          if (!plausible(admin)) lista.admin = null; // la lectura fina no parece una clave
          return lista;
        });
      });
  }

  // Recorte enderezado de una línea, con margen, escalado para letra de ~alto px y en grises realzados
  function recorteLinea(lienzo, g, alto, binario) {
    var h = g.y1 - g.y0, pad = h * 0.22; // etiquetas con renglones muy juntos: no meter trozos de la línea vecina
    // Línea completa ("Password: valor"): la etiqueta da al OCR la referencia de tamaño de minúsculas/mayúsculas
    var x0 = Math.max(0, g.x0 - h * 0.3), x1 = Math.min(lienzo.width, g.x1 + h * 0.6);
    var y0 = g.y0 - pad, y1 = g.y1 + pad;
    var esc = alto / h;
    var W = Math.max(1, Math.round((x1 - x0) * esc)), H = Math.max(1, Math.round((y1 - y0) * esc));
    var o = document.createElement('canvas');
    o.width = W + 40; o.height = H;
    var x = o.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#ffffff'; x.fillRect(0, 0, o.width, o.height);
    x.imageSmoothingQuality = 'high';
    var cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    x.translate(o.width / 2, H / 2); x.scale(esc, esc); x.rotate(-g.ang); x.translate(-cx, -cy);
    x.drawImage(lienzo, 0, 0);
    realzar(o);
    if (binario) umbral(o);
    return o;
  }

  // Binarización de Otsu (para variar la entrada del OCR en la votación)
  function umbral(o) {
    var x = o.getContext('2d', { willReadFrequently: true }), img = x.getImageData(0, 0, o.width, o.height), p = img.data;
    var hist = new Array(256).fill(0), n = p.length / 4, i, t, suma = 0, sB = 0, wB = 0, mejor = 0, umbr = 128;
    for (i = 0; i < p.length; i += 4) hist[p[i]]++;
    for (t = 0; t < 256; t++) suma += t * hist[t];
    for (t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      var wF = n - wB; if (!wF) break;
      sB += t * hist[t];
      var mB = sB / wB, mF = (suma - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF);
      if (v > mejor) { mejor = v; umbr = t; }
    }
    for (i = 0; i < p.length; i += 4) p[i] = p[i + 1] = p[i + 2] = p[i] > umbr ? 255 : 0;
    x.putImageData(img, 0, 0);
  }

  var VARIANTES = [{ alto: 56, bin: false }, { alto: 72, bin: false }, { alto: 44, bin: false }, { alto: 56, bin: true }, { alto: 72, bin: true }];

  // Votación por posición entre varias lecturas de la misma línea: la longitud más repetida gana
  // y cada carácter lleva el % de lecturas que coinciden (la confianza honesta).
  function votar(lecturas, preferido) {
    var porLargo = {};
    lecturas.forEach(function (t) { if (t) (porLargo[t.length] = porLargo[t.length] || []).push(t); });
    var largos = Object.keys(porLargo).sort(function (a, b) {
      return porLargo[b].length - porLargo[a].length || (+b === preferido) - (+a === preferido) || b - a;
    });
    if (!largos.length) return null;
    var grupo = porLargo[largos[0]], L = +largos[0], chars = [];
    for (var i = 0; i < L; i++) {
      var cuenta = {};
      grupo.forEach(function (t) { cuenta[t[i]] = (cuenta[t[i]] || 0) + 1; });
      var c = Object.keys(cuenta).sort(function (a, b) { return cuenta[b] - cuenta[a]; })[0];
      chars.push({ c: c, conf: Math.round(cuenta[c] * 100 / lecturas.length) });
    }
    return { texto: chars.map(function (x) { return x.c; }).join(''), chars: chars, votos: grupo.length, total: lecturas.length };
  }

  function refinar(w, lienzo, f, preferido) {
    var lecturas = [];
    return w.setParameters({ tessedit_pageseg_mode: PSM_LINEA, tessedit_char_whitelist: PERMITIDOS_LINEA }).then(function () {
      return VARIANTES.reduce(function (cadena, v) {
        return cadena.then(function () {
          return w.recognize(recorteLinea(lienzo, f.geo, v.alto, v.bin)).then(function (r) {
            var t = String(r.data.text || '').replace(/\s+/g, '');
            var dos = t.indexOf(':');
            t = dos >= 0 ? t.slice(dos + 1) : t.replace(/^p[a-z]{0,3}s{1,2}w?[a-z]{0,4}/i, ''); // sin ":" leído, quitar "Password"
            lecturas.push(t.replace(/:/g, ''));
          });
        });
      }, Promise.resolve());
    }).then(function () {
      var v = votar(lecturas, preferido || LARGO_HABITUAL);
      if (!v) return;
      f.texto = v.texto; f.chars = v.chars; f.votos = v.votos; f.total = v.total; f.lecturas = lecturas;
      f.conf = Math.round(v.chars.reduce(function (a, x) { return a + x.conf; }, 0) / Math.max(1, v.chars.length));
    }).then(function () { return w.setParameters({ tessedit_pageseg_mode: PSM_AUTO, tessedit_char_whitelist: '' }); });
  }

  // ---------- Resultado ----------
  function interpretar(lista, qr) {
    var out = { admin: lista.admin || null, usuario: '', qr: qr || null };
    lista.forEach(function (f) { if (f.tipo === 'usuario' && !out.usuario) out.usuario = f.texto; });
    return out;
  }

  // ---------- Interfaz ----------
  function boton(texto, clase, fn) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn ' + clase;
    b.textContent = texto;
    b.addEventListener('click', fn);
    return b;
  }

  function copiarTexto(texto, btn) {
    var hecho = function (ok) {
      var orig = btn.textContent;
      btn.textContent = ok ? 'Copiado ✓' : 'No se pudo';
      setTimeout(function () { btn.textContent = orig; }, 1500);
    };
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(texto).then(function () { hecho(true); }, function () { hecho(false); });
    else hecho(false);
  }

  function marcarSecreto() {
    var s = $('bSecreto');
    if (s && s.getAttribute('aria-pressed') !== 'true') s.click();
  }

  function alEditor(texto) {
    marcarSecreto(); // lo que sale del escáner son contraseñas
    var ta = $('txt');
    ta.value = texto;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
  }

  function guardarDirecto(texto, btn) {
    var ta = $('txt');
    if (ta.value.trim() && ta.value !== texto) {
      aviso('El editor tiene texto: guárdalo o bórralo primero');
      return;
    }
    alEditor(texto);
    btn.disabled = true;
    $('bGuardar').click();
    setTimeout(function () { btn.disabled = false; }, 1500);
  }

  function caracteres(chars, exacto) {
    var cont = document.createElement('code');
    cont.className = 'esc-valor';
    chars.forEach(function (s) {
      var span = document.createElement('span');
      span.textContent = s.c;
      if (!exacto) {
        if (s.conf < CONF_MIN) { span.className = 'esc-duda'; span.title = 'Confianza ' + s.conf + ' %'; }
        else if (MISMA_FORMA.indexOf(s.c) >= 0 || PARECIDOS.indexOf(s.c) >= 0) { span.className = 'esc-forma'; span.title = 'Compara con la foto: se confunde con otro carácter'; }
      }
      cont.appendChild(span);
    });
    return cont;
  }

  function filaResultado(titulo, insignia, valor, chars, exacto, detalle) {
    var fila = document.createElement('div');
    fila.className = 'esc-fila';
    var cab = document.createElement('div');
    cab.className = 'esc-cab';
    var h = document.createElement('strong');
    h.textContent = titulo;
    var chip = document.createElement('span');
    chip.className = 'esc-chip ' + (exacto ? 'exacto' : 'ocr');
    chip.textContent = insignia;
    var largo = document.createElement('span');
    largo.className = 'mut esc-largo';
    largo.textContent = valor.length + ' caracteres';
    cab.append(h, chip, largo);
    fila.appendChild(cab);
    fila.appendChild(caracteres(chars || valor.split('').map(function (c) { return { c: c, conf: 100 }; }), exacto));
    if (detalle) {
      var d = document.createElement('p');
      d.className = 'esc-detalle';
      d.textContent = detalle;
      fila.appendChild(d);
    }
    var acc = document.createElement('div');
    acc.className = 'acc';
    var bg = boton('Guardar', 'pri', function () { guardarDirecto(valor, bg); });
    var be = boton('Editar', 'sec', function () { alEditor(valor); });
    var bc = boton('Copiar', 'sec', function () { copiarTexto(valor, bc); });
    acc.append(bg, be, bc);
    fila.appendChild(acc);
    return fila;
  }

  // Explicación honesta de la lectura: cuántas de las lecturas coinciden y qué revisar
  function detalle(f, r) {
    var dudosos = f.chars.filter(function (s) { return s.conf < CONF_MIN; }).length;
    var d = f.total ? (f.votos === f.total ? 'Las ' + f.total + ' lecturas coinciden. ' : f.votos + ' de ' + f.total + ' lecturas coinciden. ') : '';
    d += dudosos ? dudosos + ' carácter(es) en ámbar: las lecturas no coinciden ahí, compáralos con la foto.' : 'Revisa los subrayados contra la foto (x/X, q/Q, 0/O, 6/b, -).';
    var esperado = LARGO_HABITUAL;
    if (f.texto.length !== esperado) d += ' Ojo: estas etiquetas suelen traer claves de ' + esperado + ' caracteres y aquí hay ' + f.texto.length + '.';
    if (f.sinUsuario) d += ' No vi la línea "Username": comprueba en la foto que sea la clave de administración.';
    return d;
  }

  function mostrar(r, lienzo) {
    var vista = $('escVista');
    var cx = vista.getContext('2d');
    vista.width = lienzo.width; vista.height = lienzo.height;
    cx.drawImage(lienzo, 0, 0);
    vista.hidden = false;

    var cont = $('escResultados');
    cont.replaceChildren();
    var hay = false;

    if (r.admin) {
      hay = true;
      cont.appendChild(filaResultado('Clave de administración' + (r.usuario ? ' (usuario ' + r.usuario + ')' : ''), 'Leída del texto', r.admin.texto, r.admin.chars, false, detalle(r.admin, r)));
    }
    if (!hay) {
      estado('No encontré la clave de administración. Toma la foto de la etiqueta más cerca, de frente y sin reflejos.', 'error');
    } else {
      estado(r.qr ? 'Listo. QR encontrado (solo para ubicar el texto): clave de administración leída, revísala con la foto.' : 'Listo. No encontré QR: clave de administración leída del texto, revísala con la foto.', 'ok');
    }
    $('escLeyenda').hidden = !hay;
  }

  function procesar(archivo) {
    if (trabajando || !archivo) return;
    if (!/^image\//.test(archivo.type || '')) { aviso('Eso no es una imagen'); return; }
    trabajando = true;
    abrirPanel();
    $('escResultados').replaceChildren();
    $('escVista').hidden = true;
    $('escLeyenda').hidden = true;
    estado('Buscando el QR…');
    var lienzo, qr = null;
    leerImagen(archivo).then(function (c) {
      lienzo = c;
      return cargarQR();
    }).then(function () {
      return buscarQR(lienzo);
    }).then(function (q) {
      var wifi = q ? leerWifi(q.texto) : null;
      if (q) qr = wifi || { ssid: '', clave: '', tipo: '' };
      estado('Leyendo el texto…');
      if (q) {
        var der = recorte(lienzo, q.loc, ZONA_DER);
        return reconocer(der, qr).then(function (lista) {
          if (lista.admin) return { lista: lista, img: der };
          var izq = recorte(lienzo, q.loc, ZONA_IZQ);
          return reconocer(izq, qr).then(function (l2) { return { lista: l2, img: izq }; });
        });
      }
      // Sin QR: 1.º la foto completa (medido: mejor cuando el OCR encuentra los renglones);
      // si no encuentra ninguna clave, se localiza la etiqueta (zona blanca) y se lee enderezada.
      var hayClave = function (l) { return !!l.admin; };
      var todo = escalar(lienzo, 2400);
      return reconocer(todo, qr).then(function (lista) {
        if (hayClave(lista)) return { lista: lista, img: todo };
        var candidatas = buscarEtiquetas(lienzo);
        if (candidatas.length) estado('Buscando la etiqueta en la foto…');
        var probar = function (k) {
          if (k >= candidatas.length) return { lista: lista, img: todo };
          var etiquetaImg = recorteEtiqueta(lienzo, candidatas[k]);
          return reconocer(etiquetaImg, qr, true).then(function (l2) {
            if (!hayClave(l2)) return probar(k + 1);
            // El eje de la zona blanca es aproximado (la etiqueta se ve en perspectiva): se corrige con
            // la inclinación real de los renglones leídos y se lee de nuevo el recorte ya derecho.
            var angs = l2.filter(function (f) { return f.geo; }).map(function (f) { return f.geo.ang; }).sort(function (a, b) { return a - b; });
            var resto = angs.length ? angs[angs.length >> 1] : 0;
            if (Math.abs(resto) < 0.035) return { lista: l2, img: etiquetaImg };
            var e2 = Object.assign({}, candidatas[k], { ang: candidatas[k].ang + resto });
            var derecha = recorteEtiqueta(lienzo, e2);
            return reconocer(derecha, qr, true).then(function (l3) { return hayClave(l3) ? { lista: l3, img: derecha } : { lista: l2, img: etiquetaImg }; });
          });
        };
        return probar(0);
      });
    }).then(function (x) {
      ultimo = interpretar(x.lista, qr);
      mostrar(ultimo, x.img);
    }).catch(function (e) {
      estado(e && e.message ? e.message : 'No se pudo procesar la foto.', 'error');
    }).then(function () {
      trabajando = false;
      $('fotoEscaner').value = '';
      $('fotoGaleria').value = '';
    });
  }

  function abrirPanel() {
    $('panelEscaner').hidden = false;
    $('bEscanear').setAttribute('aria-expanded', 'true');
  }

  function cerrarPanel() {
    $('panelEscaner').hidden = true;
    $('bEscanear').setAttribute('aria-expanded', 'false');
    $('escResultados').replaceChildren();
    var v = $('escVista');
    v.width = v.height = 0;
    v.hidden = true;
    estado('');
    if (worker && !trabajando) {
      worker.then(function (w) { return w.terminate(); }).catch(function () {});
      worker = null;
    }
  }

  function iniciar() {
    var b = $('bEscanear'), f = $('fotoEscaner'), g = $('fotoGaleria');
    if (!b || !f) return;
    // En el celular "capture" abre directo la cámara trasera; la galería va aparte
    b.addEventListener('click', function () { f.click(); });
    f.addEventListener('change', function () { if (f.files && f.files[0]) procesar(f.files[0]); });
    g.addEventListener('change', function () { if (g.files && g.files[0]) procesar(g.files[0]); });
    $('escGaleria').addEventListener('click', function () { g.click(); });
    $('bGaleria').addEventListener('click', function () { g.click(); });
    $('escCerrar').addEventListener('click', cerrarPanel);
    $('escOtra').addEventListener('click', function () { f.click(); });
    // En el PC: pegar una captura o foto con Ctrl+V la escanea
    document.addEventListener('paste', function (e) {
      if ($('vistaApp').hidden) return;
      var items = e.clipboardData && e.clipboardData.items ? Array.prototype.slice.call(e.clipboardData.items) : [];
      var img = items.filter(function (it) { return it.kind === 'file' && /^image\//.test(it.type); })[0];
      if (!img) return;
      e.preventDefault();
      procesar(img.getAsFile());
    });
  }

  window.PortapapelesEscaner = { get _ultimo() { return ultimo; }, procesar: procesar, _leerWifi: leerWifi, _campos: campos, _interpretar: interpretar, _elegirAdmin: elegirAdmin };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar, { once: true });
  else iniciar();
})();

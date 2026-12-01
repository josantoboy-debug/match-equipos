/* Portapapeles personal · escáner de etiquetas · version 20261201-clip7
 * Foto de la etiqueta del módem → QR (datos WiFi exactos, zxing-cpp) + OCR del texto ("Password: …", Tesseract).
 * Todo se procesa en este dispositivo: la foto nunca sale del navegador.
 * Las librerías (zxing-wasm, Tesseract) se cargan solo al usar el escáner, desde /portapapeles/vendor/.
 * El DOM se construye con createElement/textContent; nada de HTML con datos de la foto.
 */
(function () {
  'use strict';

  var VERSION = '20261201-clip7';
  var VENDOR = 'vendor/';
  var MAX_LADO = 2000;      // px del lado mayor al procesar la foto
  var QR_SALIDA = 775;      // ancho del QR en el recorte para el OCR (letra ~ 30-40 px)
  var CONF_MIN = 70;        // confianza (%) por debajo de la cual un carácter se marca en ámbar
  var MISMA_FORMA = 'cosvwxzkpuCOSVWXZKPU'; // mayúscula y minúscula casi iguales
  var PARECIDOS = '0O1lI|5S2Z8B-_.7/';
  // Zona de texto respecto al QR (unidades = lado del QR): a su derecha y un poco por encima
  var ZONA_DER = { x0: 1.05, x1: 5.3, y0: -0.45, y1: 1.25 };
  var ZONA_IZQ = { x0: -4.3, x1: -0.05, y0: -0.45, y1: 1.25 };

  var worker = null;
  var trabajando = false;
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
        if (ETIQUETAS[etiquetaTxt]) { tipo = ETIQUETAS[etiquetaTxt]; break; }
      }
      if (!tipo) return;
      palabras = palabras.slice(k);
      var sims = simbolosDe(palabras);
      // valor = símbolos tras el primer ":" o ";", o tras la primera palabra si no hay
      var corte = -1, i;
      for (i = 0; i < sims.length; i++) if (sims[i] && (sims[i].c === ':' || sims[i].c === ';')) { corte = i; break; }
      if (corte < 0) corte = sims.indexOf(null);
      var valor = [], palabra = 0, confPalabra = 100;
      for (i = corte + 1; i < sims.length; i++) {
        if (sims[i] === null) { palabra++; if (valor.length) break; continue; } // un valor = una "palabra" (las claves no llevan espacios)
        valor.push(sims[i]);
      }
      if (!valor.length) return;
      var pv = palabras[Math.min(palabras.length - 1, Math.max(0, palabra))];
      if (pv && typeof pv.confidence === 'number') confPalabra = Math.round(pv.confidence);
      res.push({ tipo: tipo, chars: valor, conf: confPalabra, texto: valor.map(function (s) { return s.c; }).join('') });
    });
    return res;
  }

  function reconocer(lienzo) {
    return obtenerWorker().then(function (w) { return w.recognize(lienzo); }).then(function (r) { return campos(r.data); });
  }

  // ---------- Resultado ----------
  function interpretar(lista, qr) {
    var out = { wifi: null, admin: null, usuario: '', login: '', ssid: '' };
    var vioUsuario = false;
    lista.forEach(function (f) {
      if (f.tipo === 'ssid' && !out.ssid) out.ssid = f.texto;
      else if (f.tipo === 'usuario') { out.usuario = f.texto; vioUsuario = true; }
      else if (f.tipo === 'login') out.login = f.texto;
      else if (f.tipo === 'clave') {
        if (vioUsuario && !out.admin) out.admin = f;
        else if (!out.wifi) out.wifi = f;
        else if (!out.admin) out.admin = f;
      }
    });
    if (qr) {
      out.qr = qr;
      // la clave WiFi del QR es exacta; el OCR de esa misma línea sirve para medir la lectura
      out.ocrWifiCoincide = out.wifi ? out.wifi.texto === qr.clave : null;
      if (out.wifi && !out.admin && out.wifi.texto !== qr.clave && !vioUsuario) {
        // si solo hay una clave impresa y no es la WiFi, es la de administración
        out.admin = out.wifi; out.wifi = null; out.ocrWifiCoincide = null;
      }
    }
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
      var dudosos = r.admin.chars.filter(function (s) { return s.conf < CONF_MIN; }).length;
      var det = 'Confianza de la lectura: ' + r.admin.conf + ' %. ';
      det += dudosos ? dudosos + ' carácter(es) dudoso(s) en ámbar: compáralos con la foto.' : 'Revisa los subrayados contra la foto (mayúsculas, 0/O, 7/, guiones).';
      if (r.ocrWifiCoincide === false) det += ' Ojo: la lectura de la clave WiFi no coincidió con el QR; revisa esta con más cuidado.';
      if (r.ocrWifiCoincide === true) det += ' La lectura de la clave WiFi coincidió con el QR ✓.';
      cont.appendChild(filaResultado('Clave de administración' + (r.usuario ? ' (usuario ' + r.usuario + ')' : ''), 'Leída del texto', r.admin.texto, r.admin.chars, false, det));
    }
    if (r.qr && r.qr.clave) {
      hay = true;
      cont.appendChild(filaResultado('Clave WiFi' + (r.qr.ssid ? ' · ' + r.qr.ssid : ''), 'Exacta (QR)', r.qr.clave, null, true, ''));
    } else if (r.wifi) {
      hay = true;
      cont.appendChild(filaResultado('Clave WiFi' + (r.ssid ? ' · ' + r.ssid : ''), 'Leída del texto', r.wifi.texto, r.wifi.chars, false, ''));
    }
    if (!hay) {
      estado('No encontré contraseñas. Toma la foto más cerca, de frente y sin reflejos.', 'error');
    } else {
      estado(r.qr ? 'Listo. QR encontrado: la clave WiFi es exacta.' : 'Listo. No encontré QR: todo es lectura de texto, revísalo con la foto.', 'ok');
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
        return reconocer(der).then(function (lista) {
          if (lista.some(function (f) { return f.tipo === 'clave'; })) return { lista: lista, img: der };
          var izq = recorte(lienzo, q.loc, ZONA_IZQ);
          return reconocer(izq).then(function (l2) { return { lista: l2, img: izq }; });
        });
      }
      var todo = escalar(lienzo, 2400);
      return reconocer(todo).then(function (lista) { return { lista: lista, img: todo }; });
    }).then(function (x) {
      mostrar(interpretar(x.lista, qr), x.img);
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

  window.PortapapelesEscaner = { procesar: procesar, _leerWifi: leerWifi, _campos: campos, _interpretar: interpretar };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar, { once: true });
  else iniciar();
})();

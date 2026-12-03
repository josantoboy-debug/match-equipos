// Portapapeles personal — backend Google Apps Script (v5)
// Copia de referencia del archivo "Código" del proyecto Apps Script "Portapapeles".
// Frontend: /match-equipos/portapapeles/ en GitHub Pages (llama a doPost).
// Acceso: la misma sesión de operador de Match Equipos / Generador PDT (Supabase).
//   El navegador inicia sesión en Supabase con operador + PIN y envía aquí solo el token;
//   este script valida el token en cada llamada y nunca recibe el PIN.
// Cada operador tiene su propio portapapeles (columna "operador").
// v4: entradas secretas (columna "caduca"): no se fijan, se borran al copiarlas (lo pide el cliente)
//     y el servidor las elimina al caducar en cualquier llamada.
// v5: 'listar' ya no toma el candado ni purga (solo lee y oculta lo caducado). Antes cada lectura
//     del celular y del agente de firmware bloqueaba los guardados ("Servidor ocupado").

const HOJA = 'Portapapeles';
const MAX_CHARS = 50000;     // límite de una celda de Sheets
const MAX_ENTRADAS = 100;    // entradas no fijadas más recientes que se devuelven
const MAX_LOTE = 100;        // máximo de ids por borrado múltiple
const ENCABEZADO = ['id', 'fecha', 'texto', 'operador', 'fijado', 'caduca'];
const MIN_SECRETO = 10;      // minutos de vida de una entrada secreta
const COLUMNAS = ENCABEZADO.length;
const SUPABASE_URL = 'https://yvlayxmhcngdqribcmkh.supabase.co';
const SUPABASE_KEY = 'sb_publishable_9XPD5yoq2N1CQCnYt3D7Fg_IGQrZbJN'; // clave pública, la misma del navegador
const CACHE_SESION_S = 60;   // segundos que se recuerda un token ya validado
const APP_URL = 'https://josantoboy-debug.github.io/match-equipos/portapapeles/';

// La página antigua con PIN propio quedó retirada: el acceso es con el login de Match Equipos.
function doGet() {
  const html = '<!doctype html><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<p style="font:16px system-ui,sans-serif;padding:24px">El portapapeles ahora usa el login de Match Equipos: ' +
    '<a href="' + APP_URL + '" target="_top">abrir Portapapeles</a></p>';
  return HtmlService.createHtmlOutput(html).setTitle('Portapapeles');
}

// ---------- API HTTP ----------
// POST con cuerpo JSON: { accion, token, texto?, secreto?, id?, ids?, fijo? }
//   accion: 'listar' | 'guardar' | 'borrar' | 'fijar'
// El cliente envía Content-Type text/plain para evitar el preflight CORS.
function doPost(e) {
  let r;
  try {
    const raw = e && e.postData ? e.postData.contents : '';
    let req = null;
    try { req = JSON.parse(raw); } catch (err) { req = null; }
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      r = { ok: false, error: 'Solicitud no válida: se esperaba JSON' };
    } else if (['listar', 'guardar', 'borrar', 'fijar'].indexOf(req.accion) < 0) {
      r = { ok: false, error: 'Acción desconocida' };
    } else {
      const s = sesion_(req.token);
      if (!s.ok) r = s;
      else if (req.accion === 'listar') r = listar_(s.operador);
      else if (req.accion === 'guardar') r = guardar_(s.operador, req.texto, req.secreto === true);
      else if (req.accion === 'borrar') r = borrar_(s.operador, req.ids !== undefined ? req.ids : [req.id]);
      else r = fijar_(s.operador, req.id, req.fijo);
    }
  } catch (err) {
    r = { ok: false, error: 'Error interno del servidor' };
  }
  return ContentService.createTextOutput(JSON.stringify(r))
    .setMimeType(ContentService.MimeType.JSON);
}

// Ejecútala una vez desde el editor: autoriza Sheets y las peticiones a Supabase.
function autorizar() {
  hoja_();
  sesion_('verificacion-de-permisos');
}

// ---------- Sesión (Supabase) ----------
function sesion_(token) {
  token = typeof token === 'string' ? token.trim() : '';
  if (!token || token.length > 4096) {
    return { ok: false, code: 'SESION', error: 'Inicia sesión con tu operador de Match Equipos.' };
  }
  const cache = CacheService.getScriptCache();
  const clave = 'ses:' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token, Utilities.Charset.UTF_8));
  const guardada = cache.get(clave);
  if (guardada) {
    try { return { ok: true, operador: JSON.parse(guardada) }; } catch (err) { /* se revalida */ }
  }
  let res;
  try {
    res = UrlFetchApp.fetch(SUPABASE_URL + '/rest/v1/rpc/core_validate_session_service', {
      method: 'post',
      contentType: 'application/json',
      headers: { apikey: SUPABASE_KEY },
      payload: JSON.stringify({ p_token: token }),
      muteHttpExceptions: true
    });
  } catch (err) {
    return { ok: false, code: 'RED', error: 'No se pudo validar la sesión. Reintenta.' };
  }
  if (res.getResponseCode() !== 200) {
    return { ok: false, code: 'RED', error: 'Supabase respondió ' + res.getResponseCode() + '. Reintenta.' };
  }
  let data = null;
  try { data = JSON.parse(res.getContentText()); } catch (err) { data = null; }
  const op = data && data.ok ? data.operator : null;
  if (!op || !op.id || op.active === false) {
    return { ok: false, code: 'SESION', error: 'Tu sesión venció. Entra de nuevo.' };
  }
  const operador = { id: String(op.id), name: String(op.name || ''), role: String(op.role || 'operator') };
  cache.put(clave, JSON.stringify(operador), CACHE_SESION_S);
  return { ok: true, operador: operador };
}

// ---------- Acciones (siempre limitadas al operador de la sesión) ----------
function listar_(op) {
  // Solo lectura: sin candado, así nunca hace esperar a un guardado
  try {
    return { ok: true, items: leer_(hoja_(), op.id) };
  } catch (e) {
    return { ok: false, error: 'Error: ' + e.message };
  }
}

function ahora_() { return new Date(); }

function guardar_(op, texto, secreto) {
  texto = String(texto == null ? '' : texto);
  if (!texto.trim()) return { ok: false, error: 'El texto está vacío' };
  if (texto.length > MAX_CHARS) return { ok: false, error: 'Máximo ' + MAX_CHARS + ' caracteres' };
  return conLock_(function () {
    const sh = hoja_();
    purgar_(sh);
    const t = ahora_();
    const caduca = secreto ? new Date(t.getTime() + MIN_SECRETO * 60000).toISOString() : '';
    const fila = [Utilities.getUuid(), t.toISOString(), texto, op.id, '', caduca];
    sh.getRange(sh.getLastRow() + 1, 1, 1, COLUMNAS).setValues([fila]);
    return { ok: true, items: leer_(sh, op.id) };
  });
}

function borrar_(op, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_LOTE) {
    return { ok: false, error: 'Indica entre 1 y ' + MAX_LOTE + ' entradas para borrar' };
  }
  const buscar = {};
  ids.forEach(function (id) { buscar[String(id)] = true; });
  return conLock_(function () {
    const sh = hoja_();
    purgar_(sh);
    const n = sh.getLastRow() - 1;
    if (n >= 1) {
      const filas = sh.getRange(2, 1, n, COLUMNAS).getValues();
      for (let i = filas.length - 1; i >= 0; i--) {
        if (buscar[String(filas[i][0])] && String(filas[i][3]) === op.id) sh.deleteRow(i + 2);
      }
    }
    return { ok: true, items: leer_(sh, op.id) };
  });
}

function fijar_(op, id, fijo) {
  return conLock_(function () {
    const sh = hoja_();
    const n = sh.getLastRow() - 1;
    if (n >= 1) {
      const filas = sh.getRange(2, 1, n, COLUMNAS).getValues();
      for (let i = 0; i < filas.length; i++) {
        if (String(filas[i][0]) === String(id) && String(filas[i][3]) === op.id) {
          if (String(filas[i][5])) return { ok: false, error: 'Las entradas secretas no se pueden fijar' };
          sh.getRange(i + 2, 5).setValue(fijo ? '1' : '');
          break;
        }
      }
    }
    return { ok: true, items: leer_(sh, op.id) };
  });
}

// ---------- Internas ----------
function conLock_(fn) {
  const lock = LockService.getScriptLock();
  try { lock.waitLock(15000); }
  catch (e) { return { ok: false, error: 'Servidor ocupado, reintenta.' }; }
  try { return fn(); }
  catch (e) { return { ok: false, error: 'Error: ' + e.message }; }
  finally { lock.releaseLock(); }
}

function hoja_() {
  const props = PropertiesService.getScriptProperties();
  let ss = null;
  const id = props.getProperty('SHEET_ID');
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) {
    ss = SpreadsheetApp.create('Portapapeles personal');
    props.setProperty('SHEET_ID', ss.getId());
  }
  let sh = ss.getSheetByName(HOJA);
  if (!sh) { sh = ss.getSheets()[0]; sh.setName(HOJA); }
  if (sh.getLastRow() === 0 || String(sh.getRange(1, COLUMNAS).getValue()) !== ENCABEZADO[COLUMNAS - 1]) {
    sh.getRange('A:F').setNumberFormat('@'); // todo como texto plano
    sh.getRange(1, 1, 1, COLUMNAS).setValues([ENCABEZADO]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

// Elimina las entradas secretas caducadas (de cualquier operador). Se llama dentro del lock.
function purgar_(sh) {
  const n = sh.getLastRow() - 1;
  if (n < 1) return;
  const ahora = ahora_().getTime();
  const filas = sh.getRange(2, 1, n, COLUMNAS).getValues();
  for (let i = filas.length - 1; i >= 0; i--) {
    const c = String(filas[i][5] || '');
    if (c && !(Date.parse(c) > ahora)) sh.deleteRow(i + 2);
  }
}

// Devuelve solo las entradas del operador: primero las fijadas, luego las más recientes.
function leer_(sh, operadorId) {
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  const datos = sh.getRange(2, 1, n, COLUMNAS).getValues();
  const ahora = ahora_().getTime();
  const fijadas = [];
  const resto = [];
  datos.forEach(function (r) {
    if (String(r[3]) !== operadorId) return;
    const caduca = String(r[5] || '');
    if (caduca && !(Date.parse(caduca) > ahora)) return;   // caducada: la borra el próximo guardado
    const item = { id: String(r[0]), fecha: String(r[1]), texto: String(r[2]), fijado: !caduca && String(r[4]) === '1' };
    if (caduca) { item.secreto = true; item.caduca = caduca; }
    (item.fijado ? fijadas : resto).push(item);
  });
  return fijadas.reverse().concat(resto.slice(-MAX_ENTRADAS).reverse());
}

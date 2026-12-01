// Portapapeles personal — backend Google Apps Script
// Copia de referencia del archivo "Código" del proyecto Apps Script "Portapapeles".
// Frontend: /portapapeles/ en GitHub Pages (llama a doPost).
// Respaldo: doGet sirve la página Index original dentro de Apps Script.
// El PIN vive solo en Propiedades del script (clave PIN); nunca en este archivo.

const HOJA = 'Portapapeles';
const MAX_CHARS = 50000;     // límite de una celda de Sheets
const MAX_ENTRADAS = 100;    // las más recientes que se devuelven

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Portapapeles')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
}

// ---------- API HTTP ----------
// POST con cuerpo JSON: { accion: 'listar'|'guardar'|'borrar', pin, texto?, id? }
// El cliente envía Content-Type text/plain para evitar el preflight CORS.
// El PIN solo viaja en el cuerpo del POST y se valida en cada llamada.
function doPost(e) {
  let r;
  try {
    const raw = e && e.postData ? e.postData.contents : '';
    let req = null;
    try { req = JSON.parse(raw); } catch (err) { req = null; }
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      r = { ok: false, error: 'Solicitud no válida: se esperaba JSON' };
    } else if (req.accion === 'listar') {
      r = listar(req.pin);
    } else if (req.accion === 'guardar') {
      r = guardar(req.pin, req.texto);
    } else if (req.accion === 'borrar') {
      r = borrar(req.pin, req.id);
    } else {
      r = { ok: false, error: 'Acción desconocida' };
    }
  } catch (err) {
    r = { ok: false, error: 'Error interno del servidor' };
  }
  return ContentService.createTextOutput(JSON.stringify(r))
    .setMimeType(ContentService.MimeType.JSON);
}

// Ejecútala una vez desde el editor para autorizar permisos y crear la hoja
function autorizar() { hoja_(); }

// ---------- API (cada una valida el PIN en el servidor) ----------
function listar(pin) {
  const v = validarPin_(pin); if (!v.ok) return v;
  return conLock_(function () {
    return { ok: true, items: leer_(hoja_()) };
  });
}

function guardar(pin, texto) {
  const v = validarPin_(pin); if (!v.ok) return v;
  texto = String(texto == null ? '' : texto);
  if (!texto.trim()) return { ok: false, error: 'El texto está vacío' };
  if (texto.length > MAX_CHARS) return { ok: false, error: 'Máximo ' + MAX_CHARS + ' caracteres' };
  return conLock_(function () {
    const sh = hoja_();
    const fila = [Utilities.getUuid(), new Date().toISOString(), texto];
    sh.getRange(sh.getLastRow() + 1, 1, 1, 3).setValues([fila]);
    return { ok: true, items: leer_(sh) };
  });
}

function borrar(pin, id) {
  const v = validarPin_(pin); if (!v.ok) return v;
  return conLock_(function () {
    const sh = hoja_();
    const n = sh.getLastRow() - 1;
    if (n >= 1) {
      const ids = sh.getRange(2, 1, n, 1).getValues();
      for (let i = ids.length - 1; i >= 0; i--) {
        if (String(ids[i][0]) === String(id)) { sh.deleteRow(i + 2); break; }
      }
    }
    return { ok: true, items: leer_(sh) };
  });
}

// ---------- Internas ----------
function validarPin_(pin) {
  const cache = CacheService.getScriptCache();
  const fallos = Number(cache.get('fallos') || 0);
  if (fallos >= 10) return { ok: false, code: 'BLOQ', error: 'Demasiados intentos. Espera 10 minutos.' };
  const real = String(PropertiesService.getScriptProperties().getProperty('PIN') || '').trim();
  if (!real) return { ok: false, code: 'CONF', error: 'Falta definir la propiedad PIN en el script.' };
  if (igual_(String(pin == null ? '' : pin).trim(), real)) {
    cache.remove('fallos');
    return { ok: true };
  }
  cache.put('fallos', String(fallos + 1), 600);
  Utilities.sleep(1500);
  return { ok: false, code: 'PIN', error: 'PIN incorrecto' };
}

function igual_(a, b) {
  let d = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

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
  if (sh.getLastRow() === 0) {
    sh.getRange('A:C').setNumberFormat('@'); // todo como texto plano
    sh.getRange(1, 1, 1, 3).setValues([['id', 'fecha', 'texto']]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function leer_(sh) {
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  const desde = Math.max(1, n - MAX_ENTRADAS + 1);
  const datos = sh.getRange(desde + 1, 1, n - desde + 1, 3).getValues();
  return datos.map(function (r) {
    return { id: String(r[0]), fecha: String(r[1]), texto: String(r[2]) };
  }).reverse(); // más reciente primero
}

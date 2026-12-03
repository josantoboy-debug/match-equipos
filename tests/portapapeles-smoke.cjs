'use strict';
/* Gate del portapapeles personal (/portapapeles/ + apps-script/portapapeles/Code.gs).
 * 1) Contrato estático: referencias, versiones, barra de apps, manifest, reglas de seguridad.
 * 2) Servidor: ejecuta el Code.gs real en un sandbox de Node con Sheets/Cache/Lock y un
 *    Supabase simulado (validación de sesión de operadores).
 * 3) Navegador: Chrome headless contra ese mismo Code.gs y el Supabase simulado en
 *    escritorio, tableta y móvil; sesión compartida con Match Equipos; service worker y PWA.
 * Nunca usa un PIN ni un token reales: todos son ficticios.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'portapapeles');
const CODE_GS = path.join(ROOT, 'apps-script', 'portapapeles', 'Code.gs');
const VERSION = '20261202-clip11';
const NAV_VERSION = '20261201-appnav2';
const TEST_API = 'https://script.google.com/macros/s/TEST_DEPLOYMENT_NOT_REAL/exec';
const ECHO = 'https://script.googleusercontent.com/macros/echo';
const SUPABASE = 'https://yvlayxmhcngdqribcmkh.supabase.co';
const SUPABASE_KEY = 'sb_publishable_9XPD5yoq2N1CQCnYt3D7Fg_IGQrZbJN';
const API_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;
const CLAVE_SESION = 'portapapeles_sesion_v1';
const OP_A = '00000000-0000-4000-8000-00000000000a';
const OP_B = '00000000-0000-4000-8000-00000000000b';
const OP_C = '00000000-0000-4000-8000-00000000000c';
const PIN_A = '2468'; // ficticio
const PIN_B = '1357'; // ficticio
const SUITE = [
  'https://josantoboy-debug.github.io/generador-pdt/',
  'https://josantoboy-debug.github.io/match-equipos/',
  'https://josantoboy-debug.github.io/match-equipos/portapapeles/'
];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const leer = f => fs.readFileSync(f, 'utf8');

// ---------------------------------------------------------------- 1. Estático
function pngTam(f) {
  const b = fs.readFileSync(f);
  assert.strictEqual(b.toString('latin1', 1, 4), 'PNG', `${f} no es PNG`);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

function contratoEstatico() {
  const html = leer(path.join(DIR, 'index.html'));
  const js = leer(path.join(DIR, 'portapapeles.js'));
  const sw = leer(path.join(DIR, 'sw.js'));
  const css = leer(path.join(DIR, 'portapapeles.css'));
  const cfg = leer(path.join(DIR, 'portapapeles-config.js'));
  const gs = leer(CODE_GS);
  const manifest = JSON.parse(leer(path.join(DIR, 'manifest.json')));
  JSON.parse(leer(path.join(ROOT, 'apps-script', 'portapapeles', 'appsscript.json')));

  const refs = [...html.matchAll(/\s(?:src|href)="([^"]+)"/g)].map(m => m[1]);
  assert.ok(refs.length >= 6, 'referencias insuficientes en index.html');
  for (const ref of refs) {
    if (/^(https?:|data:|#)/.test(ref)) continue;
    const [ruta, query] = ref.split('?');
    assert.ok(fs.existsSync(path.join(DIR, ruta)), `referencia rota: ${ref}`);
    if (query) assert.strictEqual(query, `v=${VERSION}`, `versión de caché inconsistente: ${ref}`);
  }
  assert.ok(html.includes(`data-portapapeles-version="${VERSION}"`));
  assert.ok(html.includes(`<meta name="portapapeles-version" content="${VERSION}">`));
  assert.ok(html.includes(`data-nav-version="${NAV_VERSION}"`));
  assert.ok(js.includes(`var VERSION = '${VERSION}';`));
  assert.ok(sw.includes(`var VERSION = '${VERSION}';`));
  assert.ok(css.includes(`version ${VERSION}`));
  const shell = [...sw.matchAll(/^\s+'([^']+)'(?: \+ VERSION)?,?$/gm)].map(m => m[1].split('?')[0]);
  assert.ok(shell.length >= 8, 'SHELL del service worker incompleto');
  for (const s of shell) if (s !== './') assert.ok(fs.existsSync(path.join(DIR, s)), `SHELL apunta a un archivo inexistente: ${s}`);

  // Barra de aplicaciones: 3 enlaces, Portapapeles activo
  const enlaces = [...html.matchAll(/<a class="app-suite-link( active)?"(?: aria-current="page")? href="([^"]+)"/g)].map(m => [m[2], !!m[1]]);
  assert.deepStrictEqual(enlaces, [[SUITE[0], false], [SUITE[1], false], [SUITE[2], true]]);
  assert.ok(html.includes('aria-label="Cambiar de aplicación"'));

  assert.strictEqual(manifest.display, 'standalone');
  assert.ok(manifest.name && manifest.short_name && manifest.start_url && manifest.scope);
  const tamaños = new Set();
  for (const icon of manifest.icons) {
    const [w, h] = pngTam(path.join(DIR, icon.src));
    assert.strictEqual(`${w}x${h}`, icon.sizes, `tamaño real de ${icon.src}`);
    tamaños.add(icon.sizes + ':' + icon.purpose);
  }
  assert.ok(tamaños.has('192x192:any') && tamaños.has('512x512:any') && tamaños.has('512x512:maskable'));
  assert.deepStrictEqual(pngTam(path.join(DIR, 'icons', 'apple-touch-icon.png')), [180, 180]);

  for (const f of fs.readdirSync(DIR).filter(n => /\.(js|html|css|json)$/.test(n))) {
    const t = leer(path.join(DIR, f));
    assert.ok(!t.includes('google.script.run'), `${f}: google.script.run solo funciona dentro de Apps Script`);
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(t), `${f}: API de HTML crudo prohibida`);
    assert.ok(!/no-cors/.test(t), `${f}: mode no-cors prohibido`);
    assert.ok(!/[?&](pin|token)=/i.test(t), `${f}: el PIN y el token nunca van en la URL`);
    assert.ok(!/sb_secret_|service_role/.test(t), `${f}: credencial privada de Supabase`);
  }
  assert.ok(js.includes("'Content-Type': 'text/plain;charset=utf-8'"), 'el POST al Apps Script debe ser text/plain');
  assert.ok(/connect-src 'self' https:\/\/script\.google\.com https:\/\/script\.googleusercontent\.com https:\/\/yvlayxmhcngdqribcmkh\.supabase\.co;/.test(html), 'CSP connect-src');
  assert.ok(/script-src 'self' 'wasm-unsafe-eval';/.test(html) && /form-action 'none'/.test(html), 'CSP script-src/form-action');
  // Escáner: librerías locales (sin CDN), versión fijada y carga diferida
  const esc = leer(path.join(DIR, 'escaner.js'));
  for (const f of ['vendor/zxing-reader.js', 'vendor/zxing_reader.wasm', 'vendor/ocr/tesseract.min.js', 'vendor/ocr/worker.min.js', 'vendor/ocr/tesseract-core-simd-lstm.wasm.js', 'vendor/ocr/tesseract-core-lstm.wasm.js', 'vendor/ocr/eng.traineddata.gz']) {
    assert.ok(fs.existsSync(path.join(DIR, f)), `falta ${f}`);
  }
  assert.ok(!/https?:\/\//.test(esc.replace(/^\s*(\/\/|\*).*$/gm, '')), 'el escáner no debe cargar nada de otro origen');
  assert.ok(esc.includes('workerBlobURL: false') && esc.includes('locateFile'), 'worker y .wasm desde esta app');
  assert.ok(!/vendor\//.test(html), 'las librerías del escáner no se cargan al abrir la página');
  assert.ok(sw.includes("indexOf('/vendor/')"), 'el service worker no guarda las librerías del escáner');

  const sandbox = { window: {} };
  vm.runInNewContext(cfg, sandbox);
  const conf = sandbox.window.PORTAPAPELES_CONFIG;
  assert.ok(conf && Object.isFrozen(conf), 'PORTAPAPELES_CONFIG debe existir y estar congelado');
  assert.ok(conf.API_URL === '' || API_RE.test(conf.API_URL), `API_URL con formato inválido: ${conf.API_URL}`);
  assert.strictEqual(conf.SUPABASE_URL, SUPABASE);
  assert.ok(conf.SUPABASE_KEY.startsWith('sb_publishable_'), 'solo la clave pública de Supabase');
  assert.strictEqual(conf.SUPABASE_APP, 'match-equipos', 'Supabase solo acepta apps registradas');
  assert.ok(!Object.keys(conf).some(k => /pin|secret|token|clave/i.test(k)), 'la configuración no puede contener secretos');

  assert.ok(gs.includes('function doPost(e)'));
  assert.ok(gs.includes("'/rest/v1/rpc/core_validate_session_service'"));
  assert.ok(gs.includes('UrlFetchApp.fetch(') && gs.includes('muteHttpExceptions: true'));
  assert.ok(gs.includes('.setMimeType(ContentService.MimeType.JSON)'));
  assert.ok(!/getProperty\('PIN'\)|validarPin_|createHtmlOutputFromFile/.test(gs), 'el PIN propio del portapapeles debe estar retirado');
  assert.ok(gs.includes("SUPABASE_KEY = 'sb_publishable_"), 'el Apps Script usa solo la clave pública');
  console.log('PORTAPAPELES_STATIC_OK');
}

// ---------------------------------------------------------------- 2. Supabase simulado + Code.gs real
function crearSupabase() {
  const ops = [
    { id: OP_A, name: 'Operador A', role: 'admin', active: true, version: 1 },
    { id: OP_B, name: 'Operador B', role: 'operator', active: true, version: 1 },
    { id: OP_C, name: 'Operador Inactivo', role: 'operator', active: false, version: 1 }
  ];
  const pins = { [OP_A]: PIN_A, [OP_B]: PIN_B };
  const tokens = new Map();
  const supa = {
    ops, tokens, validaciones: 0, http500: false, caido: false, llamadas: [],
    emitir(opId) { const t = 'TEST-TOKEN-' + crypto.randomUUID(); tokens.set(t, opId); return t; },
    rpc(nombre, b) {
      supa.llamadas.push({ nombre, b });
      const pub = o => ({ id: o.id, name: o.name, role: o.role, active: o.active });
      if (nombre === 'core_list_operators_service') {
        return b.p_app_name === 'match-equipos' ? { ok: true, bootstrapped: true, operators: ops } : { ok: false, code: 'INVALID_APP' };
      }
      if (nombre === 'core_operator_login_service') {
        if (b.p_app_name !== 'match-equipos') return { ok: false, code: 'INVALID_APP' };
        const op = ops.find(o => o.id === b.p_operator_id);
        if (!op || !op.active) return { ok: false, code: 'OPERATOR_UNAVAILABLE' };
        if (pins[op.id] !== b.p_pin) return { ok: false, code: 'INVALID_PIN', remaining_attempts: 4 };
        return { ok: true, token: supa.emitir(op.id), expires_at: new Date(Date.now() + 8 * 3600e3).toISOString(), operator: pub(op) };
      }
      if (nombre === 'core_validate_session_service') {
        supa.validaciones++;
        const op = ops.find(o => o.id === tokens.get(b.p_token));
        return op ? { ok: true, operator: pub(op) } : { ok: false, code: 'INVALID_SESSION' };
      }
      if (nombre === 'core_logout_service') { tokens.delete(b.p_token); return { ok: true }; }
      return { ok: false, code: 'UNKNOWN' };
    }
  };
  return supa;
}

function crearServidor(supa, filasIniciales) {
  const props = new Map([['SHEET_ID', 'TEST_SHEET_ID']]);
  const cache = new Map();
  const filas = filasIniciales || [];
  let nombre = 'Portapapeles';
  const rango = (fila0, col0, nf, nc) => ({
    setValues(vals) {
      for (let i = 0; i < nf; i++) {
        while (filas.length <= fila0 + i) filas.push([]);
        for (let j = 0; j < nc; j++) filas[fila0 + i][col0 + j] = vals[i][j];
      }
      return this;
    },
    getValues() {
      const out = [];
      for (let i = 0; i < nf; i++) {
        const f = filas[fila0 + i] || [];
        out.push(Array.from({ length: nc }, (_, j) => (f[col0 + j] === undefined ? '' : f[col0 + j])));
      }
      return out;
    },
    setValue(v) { return this.setValues([[v]]); },
    getValue() { return this.getValues()[0][0]; },
    setFontWeight() { return this; },
    setNumberFormat() { return this; }
  });
  const sheet = {
    getLastRow: () => filas.length,
    getRange(a, b, c, d) { return typeof a === 'string' ? rango(0, 0, 0, 0) : rango(a - 1, b - 1, c || 1, d || 1); },
    deleteRow(n) { filas.splice(n - 1, 1); },
    setFrozenRows() {},
    setName(n) { nombre = n; }
  };
  const ss = { getId: () => 'TEST_SHEET_ID', getSheetByName: n => (n === nombre ? sheet : null), getSheets: () => [sheet] };
  const ctx = vm.createContext({
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (props.has(k) ? props.get(k) : null), setProperty: (k, v) => { props.set(k, String(v)); } }) },
    CacheService: { getScriptCache: () => ({ get: k => (cache.has(k) ? cache.get(k) : null), put: (k, v) => { cache.set(k, String(v)); }, remove: k => { cache.delete(k); } }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Utilities: {
      getUuid: () => crypto.randomUUID(),
      sleep() {},
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'UTF_8' },
      computeDigest: (alg, valor) => Array.from(crypto.createHash('sha256').update(valor, 'utf8').digest()),
      base64EncodeWebSafe: bytes => Buffer.from(bytes.map(x => x & 255)).toString('base64url')
    },
    UrlFetchApp: {
      fetch(url, op) {
        if (supa.caido) throw new Error('DNS error');
        assert.strictEqual(url, SUPABASE + '/rest/v1/rpc/core_validate_session_service');
        assert.strictEqual(op.headers.apikey, SUPABASE_KEY);
        if (supa.http500) return { getResponseCode: () => 500, getContentText: () => 'error' };
        const r = supa.rpc('core_validate_session_service', JSON.parse(op.payload));
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify(r) };
      }
    },
    SpreadsheetApp: { openById: id => { if (id !== 'TEST_SHEET_ID') throw new Error('sin hoja'); return ss; }, create: () => ss },
    ContentService: { MimeType: { JSON: 'MIME_JSON' }, createTextOutput: s => ({ contenido: s, mime: null, setMimeType(m) { this.mime = m; return this; } }) },
    HtmlService: { createHtmlOutput: h => ({ html: h, setTitle() { return this; } }) }
  });
  vm.runInContext(leer(CODE_GS), ctx, { filename: 'Code.gs' });
  return {
    props, cache, filas, ctx,
    post(contenido) {
      const e = contenido === undefined ? {} : { postData: { contents: contenido, type: 'text/plain', length: contenido.length } };
      const out = ctx.doPost(e);
      return { json: JSON.parse(out.contenido), mime: out.mime, texto: out.contenido };
    },
    insertar(opId, texto) { filas.push([crypto.randomUUID(), new Date().toISOString(), texto, opId, '']); }
  };
}

function pruebasServidor() {
  const supa = crearSupabase();
  const S = crearServidor(supa, [['id', 'fecha', 'texto']]); // hoja con el encabezado antiguo de 3 columnas
  const p = o => S.post(JSON.stringify(o));
  const textos = r => r.json.items.map(i => i.texto);

  let r = p({ accion: 'listar' });
  assert.strictEqual(r.json.code, 'SESION', 'sin token se rechaza');
  assert.strictEqual(r.mime, 'MIME_JSON');
  assert.strictEqual(supa.validaciones, 0, 'sin token no se consulta Supabase');
  assert.strictEqual(p({ accion: 'listar', token: 'TOKEN-FALSO' }).json.code, 'SESION');
  assert.strictEqual(p({ accion: 'listar', pin: PIN_A }).json.code, 'SESION', 'un PIN ya no abre el portapapeles');
  assert.strictEqual(S.filas.length, 1, 'un rechazo no toca la hoja');

  const tA = supa.emitir(OP_A);
  const tB = supa.emitir(OP_B);
  r = p({ accion: 'listar', token: tA });
  assert.deepStrictEqual(r.json, { ok: true, items: [] });
  assert.deepStrictEqual(S.filas[0], ['id', 'fecha', 'texto', 'operador', 'fijado', 'caduca'], 'encabezado migrado a 6 columnas');
  const v = supa.validaciones;
  p({ accion: 'listar', token: tA });
  assert.strictEqual(supa.validaciones, v, 'el token validado se recuerda 60 s');

  for (const malo of ['{no es json', '', 'null', '[1,2]', '"texto"', '42']) {
    r = S.post(malo);
    assert.strictEqual(r.json.ok, false, `JSON inválido aceptado: ${malo}`);
    assert.strictEqual(typeof r.json.error, 'string');
  }
  assert.strictEqual(S.post(undefined).json.ok, false, 'petición sin cuerpo');
  assert.deepStrictEqual(p({ accion: 'hackear', token: tA }).json, { ok: false, error: 'Acción desconocida' });

  assert.strictEqual(p({ accion: 'guardar', token: tA, texto: '   \n ' }).json.ok, false);
  assert.strictEqual(p({ accion: 'guardar', token: tA, texto: 'x'.repeat(50001) }).json.ok, false);
  p({ accion: 'guardar', token: tA, texto: 'a1' });
  r = p({ accion: 'guardar', token: tA, texto: '  a2\n\tcon tab  ' });
  assert.deepStrictEqual(textos(r), ['  a2\n\tcon tab  ', 'a1'], 'más reciente primero y texto intacto');
  const [idA2, idA1] = r.json.items.map(i => i.id);

  // Aislamiento por operador
  assert.deepStrictEqual(p({ accion: 'listar', token: tB }).json.items, [], 'B no ve las entradas de A');
  p({ accion: 'guardar', token: tB, texto: 'b1' });
  p({ accion: 'borrar', token: tB, id: idA1 });
  p({ accion: 'borrar', token: tB, ids: [idA1, idA2] });
  p({ accion: 'fijar', token: tB, id: idA1, fijo: true });
  r = p({ accion: 'listar', token: tA });
  assert.deepStrictEqual(textos(r), ['  a2\n\tcon tab  ', 'a1'], 'B no puede borrar ni fijar entradas de A');
  assert.ok(r.json.items.every(i => i.fijado === false));
  assert.deepStrictEqual(textos(p({ accion: 'listar', token: tB })), ['b1']);

  // Fijar
  r = p({ accion: 'fijar', token: tA, id: idA1, fijo: true });
  assert.deepStrictEqual(r.json.items.map(i => [i.texto, i.fijado]), [['a1', true], ['  a2\n\tcon tab  ', false]], 'la fijada va primero');
  for (let i = 0; i < 105; i++) S.insertar(OP_A, 'relleno ' + i);
  r = p({ accion: 'listar', token: tA });
  assert.strictEqual(r.json.items.length, 101, '100 recientes + las fijadas');
  assert.strictEqual(r.json.items[0].texto, 'a1', 'la fijada no se pierde por el límite de 100');
  r = p({ accion: 'fijar', token: tA, id: idA1, fijo: false });
  assert.strictEqual(r.json.items.find(i => i.id === idA1), undefined, 'desfijada vuelve a contar para el límite');

  // Borrado múltiple
  const relleno = p({ accion: 'listar', token: tA }).json.items.slice(0, 3).map(i => i.id);
  r = p({ accion: 'borrar', token: tA, ids: relleno });
  assert.ok(!r.json.items.some(i => relleno.includes(i.id)), 'borra varias a la vez');
  assert.strictEqual(p({ accion: 'borrar', token: tA, ids: [] }).json.ok, false);
  assert.strictEqual(p({ accion: 'borrar', token: tA, ids: Array.from({ length: 101 }, (_, i) => 'x' + i) }).json.ok, false);

  // Sesiones vencidas, operadores inactivos y Supabase caído
  supa.tokens.delete(tB);
  S.cache.clear();
  assert.strictEqual(p({ accion: 'listar', token: tB }).json.code, 'SESION', 'token cerrado en Supabase');
  const tC = supa.emitir(OP_C);
  assert.strictEqual(p({ accion: 'listar', token: tC }).json.code, 'SESION', 'operador inactivo');
  supa.http500 = true;
  assert.strictEqual(p({ accion: 'listar', token: supa.emitir(OP_A) }).json.code, 'RED', 'error de Supabase no cierra la sesión');
  supa.http500 = false;
  supa.caido = true;
  assert.strictEqual(p({ accion: 'listar', token: supa.emitir(OP_A) }).json.code, 'RED');
  supa.caido = false;

  // Entradas secretas: caducan a los 10 min, no se fijan, el servidor las purga solo
  const tS = supa.emitir(OP_A);
  const antes = S.filas.length;
  r = p({ accion: 'guardar', token: tS, texto: 'clave-secreta-ficticia', secreto: true });
  const sec = r.json.items.find(i => i.texto === 'clave-secreta-ficticia');
  assert.ok(sec && sec.secreto === true && !sec.fijado, 'la entrada secreta se marca');
  const vida = Date.parse(sec.caduca) - Date.parse(sec.fecha);
  assert.ok(Math.abs(vida - 10 * 60000) < 2000, `caduca a los 10 min (${vida} ms)`);
  r = p({ accion: 'guardar', token: tS, texto: 'normal', secreto: 'si' });
  assert.ok(!r.json.items.find(i => i.texto === 'normal').secreto, 'solo secreto === true crea una secreta');
  assert.deepStrictEqual(p({ accion: 'fijar', token: tS, id: sec.id, fijo: true }).json, { ok: false, error: 'Las entradas secretas no se pueden fijar' });
  const real = S.ctx.ahora_;
  S.ctx.ahora_ = () => new Date(Date.now() + 9 * 60000);
  assert.ok(textos(p({ accion: 'listar', token: tS })).includes('clave-secreta-ficticia'), 'sigue viva a los 9 min');
  S.ctx.ahora_ = () => new Date(Date.now() + 11 * 60000);
  assert.ok(!textos(p({ accion: 'listar', token: tS })).includes('clave-secreta-ficticia'), 'a los 11 min ya no se lista');
  // v5: listar solo lee (sin candado); la purga la hace el siguiente guardado
  p({ accion: 'guardar', token: tS, texto: 'dispara-purga' });
  assert.ok(!S.filas.some(f => f[2] === 'clave-secreta-ficticia'), 'y se borró de la hoja');
  assert.strictEqual(S.filas.length, antes + 2, 'la normal sigue en la hoja');
  S.ctx.ahora_ = real;

  const g = S.ctx.doGet();
  assert.ok(g.html.includes(SUITE[2]) && !/Index/.test(g.html), 'doGet redirige a la app de GitHub Pages');
  console.log('PORTAPAPELES_SERVER_OK');
}

// ---------------------------------------------------------------- 3. Navegador
function servidorEstatico() {
  const tipos = { '.wasm': 'application/wasm', '.gz': 'application/gzip', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.ico': 'image/x-icon' };
  const estado = { caido: false, config: null };
  const srv = http.createServer((req, res) => {
    if (estado.caido) { req.socket.destroy(); return; }
    let ruta = decodeURIComponent(new URL(req.url, 'http://local').pathname);
    if (ruta.endsWith('/')) ruta += 'index.html';
    if (estado.config && ruta === '/portapapeles/portapapeles-config.js') {
      res.writeHead(200, { 'content-type': tipos['.js'] });
      res.end(estado.config);
      return;
    }
    if (estado.colgarModelo > 0 && ruta.endsWith('/eng.traineddata.gz')) { estado.colgarModelo--; estado.colgadas = (estado.colgadas || 0) + 1; return; } // descarga atascada
    const archivo = path.join(ROOT, path.normalize(ruta));
    if (!archivo.startsWith(ROOT + path.sep)) { res.writeHead(403); res.end(); return; }
    fs.readFile(archivo, (err, buf) => {
      if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('404'); return; }
      res.writeHead(200, { 'content-type': tipos[path.extname(archivo)] || 'application/octet-stream', 'cache-control': 'max-age=600' });
      res.end(buf);
    });
  });
  return new Promise(ok => srv.listen(0, '127.0.0.1', () => ok({ srv, estado, base: `http://127.0.0.1:${srv.address().port}` })));
}

const configJs = (apiUrl, extra = {}) => `window.PORTAPAPELES_CONFIG=Object.freeze(${JSON.stringify(Object.assign({
  API_URL: apiUrl, SUPABASE_URL: SUPABASE, SUPABASE_KEY, SUPABASE_APP: 'match-equipos', POLL_MS: 1000
}, extra))});`;

async function abrir(browser, base, mundo, opciones) {
  const { viewport, apiUrl = TEST_API, extra = {}, alIniciar } = opciones;
  const ctx = await browser.createBrowserContext();
  await ctx.overridePermissions(base, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
  const page = await ctx.newPage();
  await page.setBypassServiceWorker(true);
  await page.setViewport({ width: viewport.width, height: viewport.height, deviceScaleFactor: 1, isMobile: viewport.width < 600, hasTouch: viewport.width < 900 });
  if (alIniciar) await page.evaluateOnNewDocument(alIniciar.fn, ...alIniciar.args);
  const reg = { errores: [], consola: [], posts: [], supa: [], opciones: 0, listar: 0, vivos: new Set(), maxEnVuelo: 0, retrasoListar: 0, pendientes: new Map() };
  // "listar" en vuelo = petición POST aún sin respuesta final. Si el navegador la cancela (p. ej. al recargar), deja de contar.
  page.on('requestfailed', r => { reg.vivos.delete(r); const c = r.redirectChain(); if (c.length) reg.vivos.delete(c[0]); });
  // Al recargar, las peticiones del documento anterior mueren sin evento: no cuentan como solape
  page.on('framenavigated', f => { if (f === page.mainFrame()) reg.vivos.clear(); });
  page.on('pageerror', e => reg.errores.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') reg.consola.push(m.text()); });
  page.on('dialog', d => { reg.errores.push('dialog: ' + d.message()); d.dismiss(); });
  await page.setRequestInterception(true);
  let n = 0;
  page.on('request', async req => {
    const url = req.url();
    if (url.startsWith(base + '/portapapeles/portapapeles-config.js')) {
      return req.respond({ status: 200, contentType: 'text/javascript', body: configJs(apiUrl, extra) });
    }
    const cors = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
    if (url.startsWith(SUPABASE + '/rest/v1/rpc/')) {
      const h = { ...cors, 'access-control-allow-headers': 'apikey,content-type', 'access-control-allow-methods': 'POST,OPTIONS' };
      if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: h, body: '' });
      const nombre = url.slice((SUPABASE + '/rest/v1/rpc/').length);
      const b = JSON.parse(req.postData() || '{}');
      reg.supa.push({ nombre, b, apikey: req.headers().apikey });
      return req.respond({ status: 200, headers: h, contentType: 'application/json', body: JSON.stringify(mundo.supa.rpc(nombre, b)) });
    }
    if (url.startsWith('https://script.google.com/')) {
      if (req.method() === 'OPTIONS') { reg.opciones++; return req.respond({ status: 405, headers: cors, body: '' }); }
      const cuerpo = req.postData() || '';
      let datos = {};
      try { datos = JSON.parse(cuerpo); } catch (e) { /* lo valida Code.gs */ }
      reg.posts.push({ url, method: req.method(), tipo: req.headers()['content-type'], datos });
      const esListar = datos.accion === 'listar';
      if (esListar) { reg.listar++; reg.vivos.add(req); reg.maxEnVuelo = Math.max(reg.maxEnVuelo, reg.vivos.size); }
      const respuesta = mundo.S.post(cuerpo).texto;
      if (esListar && reg.retrasoListar) await sleep(reg.retrasoListar);
      const k = String(++n);
      reg.pendientes.set(k, { respuesta, esListar });
      if (!esListar || reg.vivos.has(req)) return req.respond({ status: 302, headers: { ...cors, location: `${ECHO}?user_content_key=TEST&k=${k}` }, body: '' }).catch(() => { reg.vivos.delete(req); });
      return; // cancelada por el navegador mientras el servidor "tardaba"
    }
    if (url.startsWith(ECHO)) {
      const k = new URL(url).searchParams.get('k');
      const p = reg.pendientes.get(k);
      reg.pendientes.delete(k);
      if (p && p.esListar) { const c = req.redirectChain(); reg.vivos.delete(c.length ? c[0] : req); }
      return req.respond({ status: 200, headers: cors, contentType: 'application/json; charset=utf-8', body: p ? p.respuesta : '{"ok":false,"error":"eco desconocido"}' });
    }
    if (/^(data|blob):/.test(url)) return req.continue(); // recursos en memoria (p. ej. el WebAssembly del lector), no son red
    if (!url.startsWith(base)) { reg.errores.push('petición externa inesperada: ' + url.slice(0, 160)); return req.abort(); }
    return req.continue();
  });
  return { ctx, page, reg };
}

const visible = (page, sel) => page.$eval(sel, el => !el.hidden && el.getClientRects().length > 0).catch(() => false);
const esperarVisible = (page, sel, timeout = 6000) => page.waitForFunction(s => { const el = document.querySelector(s); return el && !el.hidden && el.getClientRects().length > 0; }, { timeout }, sel);
const textos = page => page.$$eval('#lista article pre', els => els.map(e => e.textContent));
const sesionLocal = page => page.evaluate(k => localStorage.getItem(k), CLAVE_SESION);

// Como una persona: lleva el elemento al centro de la pantalla antes de tocarlo
async function tocar(page, sel) {
  await page.$eval(sel, el => el.scrollIntoView({ block: 'center' }));
  await page.click(sel);
}

async function login(page, opId, pin) {
  await page.waitForFunction(() => !document.querySelector('#operador').disabled, { timeout: 6000 });
  await page.select('#operador', opId);
  await page.$eval('#pin', el => { el.value = ''; });
  await page.type('#pin', pin);
  await page.click('#bEntrar');
}

// Etiqueta sintética (claves ficticias) girada como una foto real: QR WiFi + texto impreso
const ESC = { ssid: 'LAB-0042', wifi: 'Qw7Tz2pLm9Kx', admin: '&K4D%m%xPHT-' };
async function fotoEtiqueta(browser, rot, sinQR) {
  const QR = require(process.env.QRCODE_PATH || path.join(process.cwd(), 'node_modules', 'qrcode'));
  const qr = await QR.toDataURL(`WIFI:S:${ESC.ssid};T:WPA;P:${ESC.wifi};;`, { margin: 1, width: 240 });
  const p = await browser.newPage();
  await p.setViewport({ width: 1200, height: 700, deviceScaleFactor: 1 });
  await p.setContent(`<body style="margin:0;background:#222;display:grid;place-items:center;height:700px">
    <div style="transform:rotate(${rot}deg);background:#f4f4f4;border-radius:18px;padding:28px 40px;display:flex;gap:120px;align-items:center;font:30px/1.55 Arial,sans-serif;color:#111">
      ${sinQR ? '' : `<img src="${qr}" width="240" height="240" alt="">`}
      <div>SSID: ${ESC.ssid}<br>Password: ${ESC.wifi}<br>Login: http://192.168.0.1<br>Username: admin<br>Password: ${ESC.admin.replace(/&/g, '&amp;')}</div>
    </div></body>`, { waitUntil: 'load' });
  const buf = await p.screenshot({ type: 'jpeg', quality: 88 });
  await p.close();
  const f = path.join(require('os').tmpdir(), `etiqueta-prueba-${rot}${sinQR ? '-sinqr' : ''}.jpg`);
  fs.writeFileSync(f, buf);
  return f;
}

// Foto de escena completa (caso real del 2 dic): etiqueta pequeña, inclinada y en perspectiva, sobre el
// plástico negro del equipo y junto a un papel claro liso más grande. La 1.ª pasada (PSM 3) no ve texto
// y la zona clara más grande no es la etiqueta.
async function fotoEscena(browser, conAviso) {
  const p = await browser.newPage();
  await p.setViewport({ width: 900, height: 1200, deviceScaleFactor: 1 });
  await p.setContent(`<body style="margin:0;width:900px;height:1200px;overflow:hidden;position:relative;background:linear-gradient(160deg,#d6d6d6,#8f8f8f 70%,#c4c4c4)">
    <svg width="0" height="0"><filter id="t"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2"/><feColorMatrix values="0 0 0 0 0.25 0 0 0 0 0.25 0 0 0 0 0.25 0 0 0 0.9 0"/></filter></svg>
    <div style="position:absolute;left:-120px;top:-80px;width:900px;height:900px;background:#1b1b1b;transform:rotate(-8deg);border-radius:40px;box-shadow:0 0 40px #000;overflow:hidden"><svg width="900" height="900"><rect width="900" height="900" filter="url(#t)"/></svg></div>
    <div style="position:absolute;left:110px;top:540px;transform:perspective(700px) rotateY(20deg) rotate(10deg);background:linear-gradient(90deg,#d0d0d0,#fafafa 40%);border-radius:14px;padding:18px 34px;font:20px/1.45 Arial,sans-serif;color:#111">
      SSID: ${ESC.ssid}<br>Password: ${ESC.wifi}<br>Login: http://192.168.0.1<br>Username: admin<br>Password: ${ESC.admin.replace(/&/g, '&amp;')}</div>
    <div style="position:absolute;left:640px;top:260px;width:500px;height:1100px;background:radial-gradient(#e9e9e9,#d8d8d8);transform:rotate(12deg)"></div>
    ${conAviso ? `<div style="position:absolute;left:0;top:0;width:900px;padding:28px 36px;box-sizing:border-box;background:#0d1117;color:#e6a0a0;font:30px/1.45 Arial,sans-serif">No encontré contraseñas. Toma la foto más cerca, de frente y sin reflejos.</div>` : ''}
  </body>`, { waitUntil: 'load' });
  const buf = await p.screenshot({ type: 'jpeg', quality: 82 });
  await p.close();
  const f = path.join(require('os').tmpdir(), `etiqueta-prueba-escena${conAviso ? '-aviso' : ''}.jpg`);
  fs.writeFileSync(f, buf);
  return f;
}

// Sin interceptación de red: con ella, las peticiones del Web Worker del OCR se cuelgan de forma
// intermitente en Puppeteer (medido: 8/8 OK sin interceptar). Config inválida → la página no llama
// a ningún backend; el escáner es 100 % local. El servidor de prueba cuelga la 1.ª descarga del modelo.
async function pruebaEscaner(browser, base, viewport, estadoSrv) {
  estadoSrv.config = configJs('no-valida', { ESCANER_PLAZO_MS: 8000 });
  estadoSrv.colgarModelo = 1;
  estadoSrv.colgadas = 0;
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setBypassServiceWorker(true);
  await page.setViewport({ width: viewport.width, height: viewport.height, deviceScaleFactor: 1, isMobile: viewport.width < 600, hasTouch: viewport.width < 900 });
  const errores = [], consola = [], externos = [];
  page.on('pageerror', e => errores.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') consola.push(m.text()); });
  page.on('request', r => { const u = r.url(); if (!/^(data|blob):/.test(u) && !u.startsWith(base)) externos.push(u.slice(0, 120)); });
  await page.goto(base + '/portapapeles/', { waitUntil: 'domcontentloaded' });
  await esperarVisible(page, '#vistaConfig');
  await page.evaluate(() => { document.getElementById('vistaConfig').hidden = true; document.getElementById('vistaApp').hidden = false; });
  assert.strictEqual(await visible(page, '#panelEscaner'), false);
  assert.strictEqual(await page.$eval('#fotoEscaner', i => i.getAttribute('capture')), 'environment', 'Escanear abre directo la cámara trasera');
  assert.strictEqual(await page.$eval('#fotoGaleria', i => i.hasAttribute('capture')), false, 'Galería permite elegir una foto guardada');
  const esperarFin = () => page.waitForFunction(() => /^Listo/.test(document.querySelector('#escEstado').textContent) || document.querySelector('#escEstado').dataset.tipo === 'error', { timeout: 90000 });

  const foto = await fotoEtiqueta(browser, -4);
  await (await page.$('#fotoEscaner')).uploadFile(foto);
  await esperarFin();
  const r = await page.evaluate(() => ({
    estado: document.querySelector('#escEstado').textContent,
    filas: [...document.querySelectorAll('.esc-fila')].map(f => ({ chip: f.querySelector('.esc-chip').textContent, valor: f.querySelector('.esc-valor').textContent, largo: f.querySelector('.esc-largo').textContent })),
    vista: !document.querySelector('#escVista').hidden && document.querySelector('#escVista').width > 0
  }));
  assert.ok(/QR encontrado/.test(r.estado), `estado: ${r.estado}`);
  assert.strictEqual(estadoSrv.colgadas, 1, 'la descarga del modelo se atascó una vez');
  // Solo la clave de administración: la WiFi (QR o texto) no se muestra
  assert.strictEqual(r.filas.length, 1, `una sola fila (admin): ${JSON.stringify(r.filas)}`);
  assert.ok(!r.filas.some(f => f.valor === ESC.wifi), 'la clave WiFi no se muestra');
  const admin = r.filas.find(f => f.chip === 'Leída del texto');
  assert.ok(admin, 'debe leer la clave de administración del texto');
  assert.strictEqual(admin.valor, ESC.admin, 'OCR de la clave admin (tras reintentar la descarga)');
  assert.strictEqual(admin.largo, '12 caracteres');
  assert.ok(r.vista, 'muestra el recorte de la etiqueta para comparar');
  // Foto SIN QR (lo habitual: encuadre solo del texto) e inclinada al otro lado: las dos claves salen del texto
  await page.click('#escCerrar');
  await (await page.$('#fotoGaleria')).uploadFile(await fotoEtiqueta(browser, 3, true));
  await esperarFin();
  const sq = await page.evaluate(() => ({
    estado: document.querySelector('#escEstado').textContent,
    filas: [...document.querySelectorAll('.esc-fila')].map(f => ({ t: f.querySelector('strong').textContent, chip: f.querySelector('.esc-chip').textContent, valor: f.querySelector('.esc-valor').textContent, det: (f.querySelector('.esc-detalle') || {}).textContent || '' }))
  }));
  assert.ok(/No encontré QR/.test(sq.estado), `estado sin QR: ${sq.estado}`);
  const adminSQ = sq.filas.find(f => /administración/.test(f.t));
  assert.strictEqual(adminSQ && adminSQ.valor, ESC.admin, 'sin QR: clave admin por OCR de línea + votación');
  assert.strictEqual(sq.filas.length, 1, 'sin QR: solo la fila de administración');
  assert.ok(/lecturas coinciden/.test(adminSQ.det), `explica la votación: ${adminSQ.det}`);
  // Escena completa: hay que localizar la etiqueta (por bordes de texto), leerla como bloque y enderezarla
  await page.click('#escCerrar');
  await (await page.$('#fotoGaleria')).uploadFile(await fotoEscena(browser));
  await esperarFin();
  const esc = await page.evaluate(() => [...document.querySelectorAll('.esc-fila')].map(f => ({ t: f.querySelector('strong').textContent, valor: f.querySelector('.esc-valor').textContent })));
  const adminE = esc.find(f => /administración/.test(f.t));
  assert.strictEqual(adminE && adminE.valor, ESC.admin, `escena: clave admin (${JSON.stringify(esc)})`);
  assert.strictEqual(esc.length, 1, 'escena: solo la fila de administración');
  // Elección de la clave admin (reglas puras, sin OCR)
  const eleccion = await page.evaluate((E) => {
    const el = window.PortapapelesEscaner._elegirAdmin;
    const c = (texto, palabras) => ({ tipo: 'clave', texto, palabras: palabras || 1, chars: [] });
    const frase = c('NoencontrecontraseniasTomalafotomascercadefrenteysin', 10);
    return {
      soloFrase: el([frase], null),
      fraseYEtiqueta: (el([frase, c(E.wifi), { tipo: 'usuario', texto: 'admin' }, c(E.admin)], null) || {}).texto,
      dosSinUsuario: (el([c(E.wifi), c(E.admin)], null) || {}).texto,
      unaQueEsLaWifi: el([c(E.wifi)], { clave: E.wifi }),
      unaSinQR: (el([c(E.admin)], null) || {}).sinUsuario,
      partida: (el([{ tipo: 'usuario', texto: 'admin' }, c(E.admin, 2)], null) || {}).texto
    };
  }, ESC);
  assert.deepStrictEqual(eleccion, { soloFrase: null, fraseYEtiqueta: ESC.admin, dosSinUsuario: ESC.admin, unaQueEsLaWifi: null, unaSinQR: true, partida: ESC.admin }, `elegirAdmin: ${JSON.stringify(eleccion)}`);
  // Captura con el aviso de la propia app ("No encontré contraseñas…"): esa frase no es una clave
  await page.click('#escCerrar');
  await (await page.$('#fotoGaleria')).uploadFile(await fotoEscena(browser, true));
  await esperarFin();
  const av = await page.evaluate(() => [...document.querySelectorAll('.esc-fila')].map(f => ({ t: f.querySelector('strong').textContent, valor: f.querySelector('.esc-valor').textContent })));
  assert.deepStrictEqual(av.map(f => f.valor), [ESC.admin], `captura con aviso: solo la clave admin (${JSON.stringify(av)})`);
  await page.click('#escCerrar');
  await (await page.$('#fotoEscaner')).uploadFile(foto);
  await esperarFin();
  // "Editar" lleva la clave al editor SIN activar el modo secreto (pedido del usuario: a veces tarda más de 10 min)
  await tocar(page, '.esc-fila:first-of-type .btn.sec');
  assert.strictEqual(await page.$eval('#txt', t => t.value), ESC.admin);
  assert.strictEqual(await page.$eval('#bSecreto', b => b.getAttribute('aria-pressed')), 'false', 'lo escaneado no se marca como secreto');
  assert.strictEqual(await page.$eval('#bGuardar', b => b.textContent), 'Guardar');
  await page.$eval('#txt', t => { t.value = ''; t.dispatchEvent(new Event('input')); });
  // Pegar una imagen con Ctrl+V también la escanea
  await page.click('#escCerrar');
  assert.strictEqual(await visible(page, '#panelEscaner'), false);
  const b64 = fs.readFileSync(foto).toString('base64');
  await page.evaluate(b => {
    const bin = atob(b); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    const dt = new DataTransfer(); dt.items.add(new File([u], 'captura.jpg', { type: 'image/jpeg' }));
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, b64);
  await esperarFin();
  assert.ok(await page.$$eval('.esc-fila .esc-valor', v => v.some(x => x.textContent.length === 12)));
  // Imagen sin etiqueta (desde Galería): mensaje claro, sin romper nada
  await page.click('#escCerrar');
  const vacia = path.join(require('os').tmpdir(), 'vacia-prueba.png');
  const pv = await browser.newPage(); await pv.setViewport({ width: 400, height: 300 }); await pv.setContent('<body style="background:#777"></body>');
  fs.writeFileSync(vacia, await pv.screenshot({ type: 'png' })); await pv.close();
  assert.strictEqual(await visible(page, '#bGaleria'), true, 'Galería visible en el editor sin abrir el escáner');
  const [selector] = await Promise.all([page.waitForFileChooser({ timeout: 5000 }), page.click('#bGaleria')]);
  assert.strictEqual(selector.isMultiple(), false);
  await selector.accept([vacia]);
  await page.waitForFunction(() => document.querySelector('#escEstado').dataset.tipo === 'error', { timeout: 60000 });
  assert.deepStrictEqual(externos, [], 'el escáner no contacta otros orígenes');
  assert.deepStrictEqual(errores, []);
  assert.deepStrictEqual(consola, []);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `desborde con el escáner en ${viewport.name}`);
  await ctx.close();
  estadoSrv.config = null;
  estadoSrv.colgarModelo = 0;
}

async function flujoPrincipal(browser, base, viewport, extendido) {
  const supa = crearSupabase();
  const mundo = { supa, S: crearServidor(supa) };
  const { ctx, page, reg } = await abrir(browser, base, mundo, { viewport });
  await page.goto(`${base}/portapapeles/?vp=${viewport.name}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(v => document.documentElement.dataset.portapapelesListo === v, { timeout: 5000 }, VERSION);

  // a) Login de operador: solo operadores activos, sin llamadas al Apps Script
  await esperarVisible(page, '#vistaLogin');
  await page.waitForFunction(() => !document.querySelector('#operador').disabled, { timeout: 6000 });
  assert.deepStrictEqual(await page.$$eval('#operador option', os => os.map(o => [o.value, o.textContent])),
    [[OP_A, 'Operador A · Admin'], [OP_B, 'Operador B']]);
  assert.strictEqual(reg.posts.length, 0);
  assert.strictEqual(reg.supa[0].nombre, 'core_list_operators_service');
  assert.strictEqual(reg.supa[0].b.p_app_name, 'match-equipos');
  assert.strictEqual(reg.supa[0].apikey, SUPABASE_KEY);

  // b) PIN incorrecto (lo rechaza Supabase) y PIN con formato inválido (no sale del navegador)
  await login(page, OP_A, '0000');
  await page.waitForFunction(() => document.querySelector('#errLogin').textContent === 'PIN incorrecto.', { timeout: 6000 });
  assert.strictEqual(await sesionLocal(page), null);
  const antes = reg.supa.length;
  await login(page, OP_A, '12');
  assert.strictEqual(await page.$eval('#errLogin', e => e.textContent), 'El PIN debe tener entre 4 y 8 dígitos.');
  assert.strictEqual(reg.supa.length, antes, 'un PIN mal formado no se envía');

  // c) PIN correcto de Match Equipos
  await login(page, OP_A, PIN_A);
  await esperarVisible(page, '#vistaApp');
  assert.strictEqual(await page.$eval('#operadorNombre', e => e.textContent), 'Operador A');
  const sesion = JSON.parse(await sesionLocal(page));
  assert.ok(sesion.token.startsWith('TEST-TOKEN-') && sesion.operator.id === OP_A);
  assert.strictEqual(await page.$eval('#pin', e => e.value), '', 'el PIN no queda en el formulario');
  await page.waitForFunction(() => document.querySelector('#lista .vacio'), { timeout: 4000 });

  // d) Guardar: espacios, saltos, tabs, URL clicable, HTML que no se ejecuta
  const texto = '  línea con espacios  \n\tcon tab\n\nVer https://example.com/ruta?q=1&x=2).\njavascript:alert(1)\n<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>\nfin  ';
  await page.$eval('#txt', (el, v) => { el.value = v; el.dispatchEvent(new Event('input')); }, texto);
  await page.click('#bGuardar');
  await page.waitForFunction(() => document.querySelectorAll('#lista article').length === 1, { timeout: 6000 });
  assert.deepStrictEqual(await textos(page), [texto], 'el texto debe conservarse exacto');
  const dom = await page.evaluate(() => ({
    xss: window.__xss,
    img: document.querySelectorAll('#lista img, #lista script').length,
    enlaces: [...document.querySelectorAll('#lista a')].map(a => [a.getAttribute('href'), a.target, a.rel]),
    ws: getComputedStyle(document.querySelector('#lista pre')).whiteSpace
  }));
  assert.strictEqual(dom.xss, undefined);
  assert.strictEqual(dom.img, 0);
  assert.deepStrictEqual(dom.enlaces, [['https://example.com/ruta?q=1&x=2', '_blank', 'noopener noreferrer']]);
  assert.strictEqual(dom.ws, 'pre-wrap');

  // e) Ctrl+Enter
  await page.focus('#txt');
  await page.keyboard.type('segundo desde atajo');
  await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control');
  await page.waitForFunction(() => document.querySelectorAll('#lista article').length === 2, { timeout: 6000 });
  assert.deepStrictEqual(await textos(page), ['segundo desde atajo', texto]);

  // f) Fijar y desfijar
  await page.click('#lista article:nth-child(2) [data-accion="fijar"]');
  await page.waitForFunction(t => { const a = document.querySelector('#lista article'); return a && a.classList.contains('fijada') && a.querySelector('pre').textContent === t; }, { timeout: 6000 }, texto);
  assert.deepStrictEqual(await page.$eval('#lista article:first-child [data-accion="fijar"]', b => [b.textContent, b.getAttribute('aria-pressed')]), ['Desfijar', 'true']);
  assert.ok(await page.$eval('#lista article:first-child', a => a.textContent.includes('Fijada')));
  await page.click('#lista article:first-child [data-accion="fijar"]');
  await page.waitForFunction(() => !document.querySelector('#lista article.fijada') && document.querySelector('#lista article pre').textContent === 'segundo desde atajo', { timeout: 6000 });

  // g) Copiar una entrada
  await page.bringToFront();
  await page.click('#lista article:first-child [data-accion="copiar"]');
  await page.waitForFunction(() => document.querySelector('#lista article:first-child [data-accion="copiar"]').textContent === 'Copiado ✓', { timeout: 3000 });
  assert.strictEqual(await page.evaluate(() => navigator.clipboard.readText()), 'segundo desde atajo');
  // g2) La entrada copiada queda marcada ("por aquí voy") hasta copiar otra
  const marcadas = () => page.$$eval('#lista article.copiada', as => as.map(a => a.querySelector('pre').textContent));
  assert.deepStrictEqual(await marcadas(), ['segundo desde atajo']);
  assert.strictEqual(await visible(page, '#lista article.copiada .chip-copiada'), true, 'muestra la etiqueta Copiada');
  const fondo = await page.$eval('#lista article.copiada', a => getComputedStyle(a).backgroundImage);
  assert.ok(/gradient/.test(fondo), 'la tarjeta copiada cambia de color');
  await page.click('#lista article:nth-child(2) [data-accion="copiar"]');
  await page.waitForFunction(() => document.querySelector('#lista article:nth-child(2)').classList.contains('copiada'), { timeout: 3000 });
  assert.strictEqual((await marcadas()).length, 1, 'solo una entrada marcada a la vez');
  assert.strictEqual(await page.$eval('#lista article:first-child', a => a.classList.contains('copiada')), false, 'la anterior se desmarca');

  // h) Selección múltiple: copiar varias y borrar varias
  assert.strictEqual(await visible(page, '#lista .sel'), false, 'las casillas solo aparecen al seleccionar');
  await page.click('#bSeleccionar');
  await esperarVisible(page, '#barraSel');
  assert.strictEqual(await visible(page, '#lista .sel'), true);
  await page.click('#bSelTodas');
  assert.strictEqual(await page.$eval('#nSel', e => e.textContent), '2 seleccionadas');
  await page.click('#bSelCopiar');
  await page.waitForFunction(() => document.querySelector('#bSelCopiar').textContent === 'Copiado ✓', { timeout: 3000 });
  assert.strictEqual(await page.evaluate(() => navigator.clipboard.readText()), 'segundo desde atajo\n\n' + texto, 'copia las seleccionadas en orden');
  await page.click('#bSelTodas');
  assert.strictEqual(await page.$eval('#nSel', e => e.textContent), '0 seleccionadas');
  assert.strictEqual(await page.$eval('#bSelBorrar', b => b.disabled), true);
  assert.strictEqual(await visible(page, '#lista article [data-accion="borrar"]'), false, 'en modo selección se ocultan los botones de cada entrada');
  await tocar(page, '#lista article:nth-child(2) pre'); // tocar la tarjeta alterna la selección
  assert.deepStrictEqual(await page.$$eval('#lista article', as => as.map(a => a.classList.contains('marcada'))), [false, true]);
  await tocar(page, '#lista article:nth-child(2) pre');
  assert.strictEqual(await page.$eval('#nSel', e => e.textContent), '0 seleccionadas');
  await tocar(page, '#lista article:first-child .sel input');
  assert.strictEqual(await page.$eval('#nSel', e => e.textContent), '1 seleccionada');
  await page.click('#bSelBorrar');
  assert.strictEqual(await page.$eval('#bSelBorrar', b => b.textContent), '¿Borrar 1?');
  await sleep(200);
  assert.strictEqual((await textos(page)).length, 2, 'un solo toque no borra');
  await page.click('#bSelBorrar');
  await page.waitForFunction(() => document.querySelectorAll('#lista article').length === 1, { timeout: 6000 });
  assert.deepStrictEqual(await textos(page), [texto]);
  assert.strictEqual(await visible(page, '#barraSel'), false, 'tras borrar sale del modo selección');

  // i) Borrar una entrada con doble toque
  await page.$eval('#txt', el => { el.value = 'tercero'; el.dispatchEvent(new Event('input')); });
  await page.click('#bGuardar');
  await page.waitForFunction(() => document.querySelectorAll('#lista article').length === 2, { timeout: 6000 });
  const borrar = '#lista article:first-child [data-accion="borrar"]';
  await page.click(borrar);
  assert.strictEqual(await page.$eval(borrar, b => b.textContent), '¿Borrar?');
  await page.click(borrar);
  await page.waitForFunction(() => document.querySelectorAll('#lista article').length === 1, { timeout: 6000 });

  // i2) Entrada secreta: oculta, sin Fijar, "Ver" la muestra y "Copiar" la copia y la borra del servidor
  await page.click('#bSecreto');
  assert.strictEqual(await page.$eval('#bGuardar', b => b.textContent), 'Guardar secreto');
  await page.$eval('#txt', el => { el.value = 'S3cr3t-ficticio'; el.dispatchEvent(new Event('input')); });
  await page.click('#bGuardar');
  await page.waitForFunction(() => document.querySelector('#lista article.secreta'), { timeout: 6000 });
  const sec = await page.$eval('#lista article.secreta', a => ({
    texto: a.querySelector('pre').textContent, chip: a.querySelector('.chip-secreto').textContent,
    acciones: [...a.querySelectorAll('[data-accion]')].map(b => b.dataset.accion)
  }));
  assert.ok(!sec.texto.includes('S3cr3t') && sec.texto.includes('(15)'), `oculta con su longitud: ${sec.texto}`);
  assert.ok(/se borra en 10 min/.test(sec.chip), sec.chip);
  assert.deepStrictEqual(sec.acciones, ['ver', 'copiar', 'borrar'], 'una secreta no se fija');
  assert.strictEqual(await page.$eval('#bSecreto', b => b.getAttribute('aria-pressed')), 'false', 'el modo secreto se apaga tras guardar');
  await page.click('#lista article.secreta [data-accion="ver"]');
  assert.strictEqual(await page.$eval('#lista article.secreta pre', p => p.textContent), 'S3cr3t-ficticio');
  await page.click('#lista article.secreta [data-accion="ver"]');
  assert.ok(!(await page.$eval('#lista article.secreta pre', p => p.textContent)).includes('S3cr3t'), 'Ocultar la vuelve a tapar');
  await page.bringToFront();
  await page.click('#lista article.secreta [data-accion="copiar"]');
  await page.waitForFunction(() => !document.querySelector('#lista article.secreta'), { timeout: 6000 });
  assert.strictEqual(await page.evaluate(() => navigator.clipboard.readText()), 'S3cr3t-ficticio');
  assert.ok(!mundo.S.filas.some(f => f[2] === 'S3cr3t-ficticio'), 'copiar una secreta la borra del servidor');

  // j) Diseño: barra de apps, sin desbordes, controles de 44 px o más, inputs de 16 px
  const diseño = await page.evaluate(() => ({
    nav: [...document.querySelectorAll('.app-suite-link')].map(a => [a.href, a.classList.contains('active'), a.getAttribute('aria-current')]),
    navCabe: (() => { const r = document.querySelector('.app-suite-nav').getBoundingClientRect(); return r.left >= -1 && r.right <= innerWidth + 1; })(),
    overflow: document.documentElement.scrollWidth > innerWidth,
    controles: [...document.querySelectorAll('button, a.app-suite-link')].filter(b => b.getClientRects().length).map(b => [b.textContent.trim(), b.getBoundingClientRect().height, b.getBoundingClientRect().width]),
    fuenteTxt: parseFloat(getComputedStyle(document.querySelector('#txt')).fontSize),
    monoTxt: getComputedStyle(document.querySelector('#txt')).fontFamily
  }));
  assert.deepStrictEqual(diseño.nav, [[SUITE[0], false, null], [SUITE[1], false, null], [SUITE[2], true, 'page']]);
  assert.strictEqual(diseño.navCabe, true, `la barra no cabe en ${viewport.name}`);
  assert.strictEqual(diseño.overflow, false, `desborde horizontal en ${viewport.name}`);
  for (const [t, h, w] of diseño.controles) assert.ok(h >= 44 && w >= 44, `control "${t}" mide ${w}x${h}`);
  assert.ok(diseño.fuenteTxt >= 16 && /mono/i.test(diseño.monoTxt));
  const cols = await page.evaluate(() => {
    const r = s => document.querySelector(s).getBoundingClientRect();
    const h = r('.col-historial'), e = r('.col-editor'), l = r('#lista');
    return { hL: h.left, hR: h.right, eL: e.left, hT: h.top, eT: e.top, eB: e.bottom, listaDentro: l.left >= h.left - 1 && l.right <= h.right + 1 };
  });
  assert.ok(cols.listaDentro, 'la lista vive en la columna de historial');
  if (viewport.width >= 960) {
    assert.ok(cols.hR <= cols.eL, `historial a la izquierda del editor en ${viewport.name}`);
    assert.ok(Math.abs(cols.hT - cols.eT) < 40, `columnas alineadas arriba en ${viewport.name}`);
  } else {
    assert.ok(cols.eB <= cols.hT + 1, `editor arriba del historial en ${viewport.name}`);
  }

  // k) Recarga: entra solo con la sesión guardada en el dispositivo; la marca de copiada se conserva
  await page.click('#lista article:first-child [data-accion="copiar"]');
  await page.waitForFunction(() => document.querySelector('#lista article:first-child').classList.contains('copiada'), { timeout: 3000 });
  // Regresión: recargar con un "listar" en vuelo no debe contarse como solape después (fallo intermitente en CI)
  reg.retrasoListar = 1500; await page.evaluate(() => document.querySelector('#bActualizar').click()); await sleep(100); reg.retrasoListar = 0;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await esperarVisible(page, '#vistaApp');
  await page.waitForFunction(() => document.querySelectorAll('#lista article').length === 1, { timeout: 6000 });
  assert.strictEqual(await page.$eval('#lista article:first-child', a => a.classList.contains('copiada')), true, 'la marca sobrevive a la recarga');

  if (extendido) {
    // l) Autoactualización y aislamiento: llega lo del operador A, nunca lo del operador B
    mundo.S.insertar(OP_B, 'secreto de B');
    mundo.S.insertar(OP_A, 'desde el celular');
    await page.waitForFunction(() => document.querySelector('#lista article pre').textContent === 'desde el celular', { timeout: 5000 });
    assert.ok(!(await textos(page)).includes('secreto de B'), 'cada operador ve solo lo suyo');

    // m) Sin cambios no se vuelve a pintar
    await page.evaluate(() => { document.querySelector('#lista article').__marca = 1; });
    const antesListar = reg.listar;
    await sleep(2600);
    assert.ok(reg.listar - antesListar >= 2, 'debe seguir consultando cada POLL_MS');
    assert.strictEqual(await page.evaluate(() => document.querySelector('#lista article').__marca), 1, 'no debe re-renderizar si los datos no cambiaron');

    // n) Sin peticiones solapadas aunque el servidor tarde más que el intervalo
    reg.maxEnVuelo = reg.vivos.size;
    reg.retrasoListar = 2500;
    await sleep(6000);
    reg.retrasoListar = 0;
    assert.strictEqual(reg.maxEnVuelo, 1, 'listar no debe solaparse');
    await sleep(2600);

    // o) Pestaña oculta: no consulta; al volver, consulta enseguida
    await page.evaluate(() => {
      window.__vis = 'hidden';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(300);
    const oculto = reg.listar;
    await sleep(2500);
    assert.strictEqual(reg.listar, oculto, 'no debe consultar con la pestaña oculta');
    await page.evaluate(() => { window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange')); });
    await sleep(600);
    assert.ok(reg.listar > oculto, 'al volver a la pestaña debe consultar');

    // p) Sin conexión
    await page.setOfflineMode(true);
    await page.waitForFunction(() => { const b = document.querySelector('#banner'); return !b.hidden && b.dataset.tipo === 'offline'; }, { timeout: 3000 });
    await page.$eval('#txt', el => { el.value = 'no se puede guardar'; el.dispatchEvent(new Event('input')); });
    await page.click('#bGuardar');
    await page.waitForFunction(() => document.querySelector('#toast').textContent.startsWith('Sin conexión'), { timeout: 3000 });
    assert.strictEqual(await page.$eval('#txt', el => el.value), 'no se puede guardar', 'el texto no se pierde sin conexión');
    await page.setOfflineMode(false);
    await page.waitForFunction(() => document.querySelector('#banner').hidden, { timeout: 4000 });

    // q) La sesión se cierra en Supabase: vuelve a pedir operador y PIN
    supa.tokens.clear();
    mundo.S.cache.clear();
    await esperarVisible(page, '#vistaLogin', 5000);
    assert.strictEqual(await page.$eval('#errLogin', e => e.textContent), 'Tu sesión venció. Entra de nuevo.');
    assert.strictEqual(await sesionLocal(page), null);

    // r) Salir cierra la sesión propia en Supabase
    await login(page, OP_A, PIN_A);
    await esperarVisible(page, '#vistaApp');
    const token = JSON.parse(await sesionLocal(page)).token;
    await page.click('#bSalir');
    await esperarVisible(page, '#vistaLogin');
    await page.waitForFunction(() => true);
    await sleep(300);
    assert.ok(reg.supa.some(c => c.nombre === 'core_logout_service' && c.b.p_token === token), 'Salir llama a core_logout_service');
    assert.strictEqual(await sesionLocal(page), null);

    // s) Siempre oscuro (paleta UNITCHECK), aunque el sistema esté en modo claro
    const colores = {};
    for (const modo of ['dark', 'light']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: modo }]);
      colores[modo] = await page.evaluate(() => getComputedStyle(document.body).backgroundColor + '|' + getComputedStyle(document.body).color + '|' + getComputedStyle(document.querySelector('#txt')).backgroundColor);
    }
    assert.strictEqual(colores.light, colores.dark, 'el tema no debe cambiar con el modo del sistema');
    assert.strictEqual(colores.dark, 'rgb(9, 13, 20)|rgb(237, 243, 251)|rgb(11, 17, 27)', 'fondo, texto y campo oscuros de UNITCHECK');
  }

  // Contrato de red: al Apps Script solo va el token (nunca el PIN), por POST text/plain y sin preflight
  assert.strictEqual(reg.opciones, 0, 'no debe haber preflight OPTIONS hacia Apps Script');
  for (const p of reg.posts) {
    assert.strictEqual(p.url, TEST_API, 'la URL de la API no lleva query string');
    assert.strictEqual(p.method, 'POST');
    assert.strictEqual(p.tipo, 'text/plain;charset=utf-8');
    assert.ok(['listar', 'guardar', 'borrar', 'fijar'].includes(p.datos.accion));
    assert.ok(typeof p.datos.token === 'string' && p.datos.token.startsWith('TEST-TOKEN-'));
    assert.ok(!('pin' in p.datos), 'el PIN nunca viaja al Apps Script');
  }
  for (const c of reg.supa.filter(c => c.nombre === 'core_operator_login_service')) assert.strictEqual(c.b.p_app_name, 'match-equipos');
  const consola = reg.consola.filter(t => !(extendido && /ERR_INTERNET_DISCONNECTED/.test(t)));
  assert.deepStrictEqual(reg.errores, []);
  assert.deepStrictEqual(consola, []);
  await ctx.close();
  return reg.posts.length;
}

// Abierto desde Match Equipos en la misma pestaña: usa esa sesión y no pide PIN
async function sesionCompartida(browser, base) {
  const supa = crearSupabase();
  const mundo = { supa, S: crearServidor(supa, [['id', 'fecha', 'texto', 'operador', 'fijado']]) };
  const tB = supa.emitir(OP_B);
  mundo.S.insertar(OP_B, 'nota de B');
  mundo.S.insertar(OP_A, 'nota de A');
  const sesionMatch = JSON.stringify({ token: tB, expiresAt: new Date(Date.now() + 3600e3).toISOString(), operator: { id: OP_B, name: 'Operador B', role: 'operator' }, offline: false, savedAt: new Date().toISOString() });
  const { ctx, page, reg } = await abrir(browser, base, mundo, {
    viewport: { name: 'mobile', width: 390, height: 844 },
    alIniciar: {
      fn: (s, k) => {
        if (!sessionStorage.getItem('__sembrado')) { sessionStorage.setItem('matchEquipos.cloudOperatorSession.v1', s); sessionStorage.setItem('__sembrado', '1'); }
        if (!localStorage.getItem('__sembrado')) { localStorage.setItem(k, 'PIN-ANTIGUO-FICTICIO'); localStorage.setItem('__sembrado', '1'); }
      },
      args: [sesionMatch, 'portapapeles_pin_v1']
    }
  });
  await page.goto(`${base}/portapapeles/`, { waitUntil: 'domcontentloaded' });
  await esperarVisible(page, '#vistaApp');
  assert.strictEqual(await page.$eval('#operadorNombre', e => e.textContent), 'Operador B');
  await page.waitForFunction(() => document.querySelectorAll('#lista article').length === 1, { timeout: 6000 });
  assert.deepStrictEqual(await textos(page), ['nota de B']);
  assert.strictEqual(await page.evaluate(() => localStorage.getItem('portapapeles_pin_v1')), null, 'se borra el PIN de la versión anterior');
  assert.ok(!reg.supa.some(c => c.nombre === 'core_operator_login_service'), 'no pide PIN');
  await page.click('#bSalir');
  await esperarVisible(page, '#vistaLogin');
  await sleep(300);
  assert.ok(supa.tokens.has(tB), 'Salir no cierra la sesión de Match Equipos');
  assert.ok(!reg.supa.some(c => c.nombre === 'core_logout_service'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await esperarVisible(page, '#vistaLogin');
  assert.deepStrictEqual(reg.errores, []);
  assert.deepStrictEqual(reg.consola, []);
  await ctx.close();
}

async function sinConfiguracion(browser, base) {
  for (const [apiUrl, extra] of [['', {}], ['https://example.com/no-es-apps-script', {}], [TEST_API, { SUPABASE_KEY: 'sb_secret_no_debe_usarse' }]]) {
    const supa = crearSupabase();
    const { ctx, page, reg } = await abrir(browser, base, { supa, S: crearServidor(supa) }, { viewport: { name: 'mobile', width: 390, height: 844 }, apiUrl, extra });
    await page.goto(`${base}/portapapeles/`, { waitUntil: 'domcontentloaded' });
    await esperarVisible(page, '#vistaConfig');
    await sleep(300);
    assert.strictEqual(reg.posts.length + reg.supa.length, 0, 'sin configuración válida no se hacen peticiones');
    assert.strictEqual(await visible(page, '#vistaLogin'), false);
    assert.deepStrictEqual(reg.errores, []);
    assert.deepStrictEqual(reg.consola, []);
    await ctx.close();
  }
}

async function pruebaPwa(browser, base, estadoSrv) {
  estadoSrv.config = configJs(''); // sin API: la página no sale a la red
  const page = await browser.newPage(); // perfil normal: Chrome no instala PWA en incógnito
  const consola = [];
  page.on('console', m => { if (m.type() === 'error') consola.push(m.text()); });
  page.on('pageerror', e => consola.push(String(e)));
  await page.goto(`${base}/portapapeles/manifest.json`);
  await page.evaluate(() => caches.open('portapapeles-shell-20261201-clip7').then(c => c.put('index.html', new Response('VIEJO'))));
  await page.goto(`${base}/portapapeles/`, { waitUntil: 'load' });
  const sw = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    for (let i = 0; i < 50 && !navigator.serviceWorker.controller; i++) await new Promise(r => setTimeout(r, 100));
    let claves = [];
    for (let i = 0; i < 50; i++) {
      claves = await caches.keys();
      if (!claves.includes('portapapeles-shell-20261201-clip7')) break;
      await new Promise(r => setTimeout(r, 100));
    }
    return { scope: reg.scope, controlado: !!navigator.serviceWorker.controller, claves };
  });
  assert.ok(sw.scope.endsWith('/portapapeles/'), 'el service worker solo controla /portapapeles/');
  assert.ok(sw.controlado);
  assert.deepStrictEqual(sw.claves, [`portapapeles-shell-${VERSION}`], 'la caché de la versión anterior se elimina');
  await page.reload({ waitUntil: 'load' });
  assert.strictEqual(await page.evaluate(() => document.documentElement.dataset.portapapelesVersion), VERSION);

  const cdp = await page.createCDPSession();
  const man = await cdp.send('Page.getAppManifest');
  assert.ok(man.url.includes('/portapapeles/manifest.json'));
  assert.deepStrictEqual(man.errors, []);
  const datos = JSON.parse(man.data);
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  assert.deepStrictEqual(installabilityErrors, [], 'la PWA debe ser instalable');
  const iconos = await page.evaluate(async lista => Promise.all(lista.map(i => new Promise(ok => {
    const img = new Image();
    img.onload = () => ok(`${img.naturalWidth}x${img.naturalHeight}` === i.sizes);
    img.onerror = () => ok(false);
    img.src = i.src;
  }))), datos.icons);
  assert.ok(iconos.every(Boolean));
  await cdp.detach();

  estadoSrv.caido = true;
  await page.reload({ waitUntil: 'load' });
  assert.strictEqual(await page.evaluate(() => document.documentElement.dataset.portapapelesListo), VERSION, 'la PWA abre sin red');
  estadoSrv.caido = false;
  estadoSrv.config = null;
  assert.deepStrictEqual(consola.filter(t => !/Failed to load resource|ERR_/.test(t)), []);
  await page.close();
  console.log('PORTAPAPELES_PWA_OK');
}

(async () => {
  contratoEstatico();
  pruebasServidor();
  const puppeteer = require(process.env.PUPPETEER_CORE_PATH || path.join(process.cwd(), 'node_modules', 'puppeteer-core'));
  const { srv, estado, base } = await servidorEstatico();
  const browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  try {
    const viewports = [
      { name: 'desktop', width: 1366, height: 768 },
      { name: 'tablet', width: 768, height: 1024 },
      { name: 'mobile', width: 390, height: 844 }
    ];
    for (const vp of viewports) {
      const n = await flujoPrincipal(browser, base, vp, vp.name === 'desktop');
      console.log(`PORTAPAPELES_BROWSER_${vp.name.toUpperCase()}_OK peticiones=${n}`);
    }
    await sesionCompartida(browser, base);
    console.log('PORTAPAPELES_SHARED_SESSION_OK');
    await sinConfiguracion(browser, base);
    console.log('PORTAPAPELES_CONFIG_GUARD_OK');
    await pruebaPwa(browser, base, estado);
    for (const vp of [{ name: 'desktop', width: 1366, height: 768 }, { name: 'mobile', width: 390, height: 844 }]) {
      await pruebaEscaner(browser, base, vp, estado);
      console.log(`PORTAPAPELES_ESCANER_${vp.name.toUpperCase()}_OK`);
    }
  } finally {
    await browser.close();
    srv.close();
  }
  console.log('PORTAPAPELES_GATE_OK');
})().catch(e => { console.error(e); process.exit(1); });

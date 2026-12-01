'use strict';
/* Gate del portapapeles personal (/portapapeles/ + apps-script/portapapeles/Code.gs).
 * 1) Contrato estático: referencias, versiones, manifest, reglas de seguridad.
 * 2) Servidor: ejecuta el Code.gs real en un sandbox de Node con Sheets/Cache/Lock simulados.
 * 3) Navegador: Chrome headless contra ese mismo Code.gs (vía intercepción de red) en
 *    escritorio, tableta y móvil, más una prueba del service worker y la PWA.
 * Nunca usa un PIN real: todos los PIN de este archivo son ficticios.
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
const VERSION = '20261201-clip1';
const TEST_PIN = 'TEST-PIN-NO-REAL-2468';
const TEST_API = 'https://script.google.com/macros/s/TEST_DEPLOYMENT_NOT_REAL/exec';
const ECHO = 'https://script.googleusercontent.com/macros/echo';
const API_RE = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/;
const CLAVE_PIN = 'portapapeles_pin_v1';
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

  // Referencias locales existentes y versión única de caché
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
  assert.ok(js.includes(`var VERSION = '${VERSION}';`));
  assert.ok(sw.includes(`var VERSION = '${VERSION}';`));
  assert.ok(css.includes(`version ${VERSION}`));
  const shell = [...sw.matchAll(/^\s+'([^']+)'(?: \+ VERSION)?,?$/gm)].map(m => m[1].split('?')[0]);
  assert.ok(shell.length >= 8, 'SHELL del service worker incompleto');
  for (const s of shell) {
    if (s === './') continue;
    assert.ok(fs.existsSync(path.join(DIR, s)), `SHELL apunta a un archivo inexistente: ${s}`);
  }

  // Manifest PWA
  assert.strictEqual(manifest.display, 'standalone');
  assert.ok(manifest.name && manifest.short_name && manifest.start_url && manifest.scope);
  const tamaños = new Set();
  for (const icon of manifest.icons) {
    const [w, h] = pngTam(path.join(DIR, icon.src));
    assert.strictEqual(`${w}x${h}`, icon.sizes, `tamaño real de ${icon.src}`);
    assert.strictEqual(icon.type, 'image/png');
    tamaños.add(icon.sizes + ':' + icon.purpose);
  }
  assert.ok(tamaños.has('192x192:any') && tamaños.has('512x512:any') && tamaños.has('512x512:maskable'));
  assert.deepStrictEqual(pngTam(path.join(DIR, 'icons', 'apple-touch-icon.png')), [180, 180]);

  // Seguridad del frontend
  for (const f of fs.readdirSync(DIR).filter(n => /\.(js|html|css|json)$/.test(n))) {
    const t = leer(path.join(DIR, f));
    assert.ok(!t.includes('google.script.run'), `${f}: google.script.run solo funciona dentro de Apps Script`);
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(t), `${f}: API de HTML crudo prohibida`);
    assert.ok(!/no-cors/.test(t), `${f}: mode no-cors prohibido`);
    assert.ok(!/[?&]pin=/i.test(t), `${f}: el PIN nunca va en la URL`);
  }
  assert.ok(js.includes("'Content-Type': 'text/plain;charset=utf-8'"), 'el POST debe ser text/plain');
  assert.ok(js.includes("method: 'POST'"));
  assert.ok(/<meta http-equiv="Content-Security-Policy" content="[^"]*connect-src https:\/\/script\.google\.com https:\/\/script\.googleusercontent\.com;/.test(html), 'CSP connect-src');
  assert.ok(/script-src 'self';/.test(html) && /form-action 'none'/.test(html), 'CSP script-src/form-action');

  // Configuración: una sola constante pública, sin PIN
  const sandbox = { window: {} };
  vm.runInNewContext(cfg, sandbox);
  const conf = sandbox.window.PORTAPAPELES_CONFIG;
  assert.ok(conf && Object.isFrozen(conf), 'PORTAPAPELES_CONFIG debe existir y estar congelado');
  assert.ok(conf.API_URL === '' || API_RE.test(conf.API_URL), `API_URL con formato inválido: ${conf.API_URL}`);
  assert.ok(!Object.keys(conf).some(k => /pin|secret|token|clave/i.test(k)), 'la configuración no puede contener secretos');

  // Backend: API HTTP y PIN fuera del código
  assert.ok(gs.includes('function doPost(e)'));
  assert.ok(gs.includes('JSON.parse(raw)'));
  assert.ok(gs.includes('ContentService.createTextOutput(JSON.stringify(r))'));
  assert.ok(gs.includes('.setMimeType(ContentService.MimeType.JSON)'));
  assert.ok(gs.includes("HtmlService.createHtmlOutputFromFile('Index')"), 'doGet debe seguir sirviendo Index');
  assert.ok(gs.includes("getProperty('PIN')"));
  assert.ok(!/setProperty\(\s*'PIN'/.test(gs), 'Code.gs no debe fijar el PIN en código');
  console.log('PORTAPAPELES_STATIC_OK');
}

// ---------------------------------------------------------------- 2. Servidor (Code.gs real)
function crearServidor(pinInicial) {
  const props = new Map([['PIN', pinInicial]]);
  const cache = new Map();
  const sleeps = [];
  const filas = [];
  let nombre = 'Hoja 1';
  const sheet = {
    getLastRow: () => filas.length,
    getRange(a, b, c, d) {
      if (typeof a === 'string') return { setNumberFormat() { return this; } };
      const fila0 = a - 1, col0 = b - 1, nf = c || 1, nc = d || 1;
      return {
        setValues(vals) {
          for (let i = 0; i < nf; i++) {
            while (filas.length <= fila0 + i) filas.push(['', '', '']);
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
        setFontWeight() { return this; }
      };
    },
    deleteRow(n) { filas.splice(n - 1, 1); },
    setFrozenRows() {},
    setName(n) { nombre = n; }
  };
  const ss = { getId: () => 'TEST_SHEET_ID', getSheetByName: n => (n === nombre ? sheet : null), getSheets: () => [sheet] };
  const ctx = vm.createContext({
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (props.has(k) ? props.get(k) : null), setProperty: (k, v) => { props.set(k, String(v)); } }) },
    CacheService: { getScriptCache: () => ({ get: k => (cache.has(k) ? cache.get(k) : null), put: (k, v) => { cache.set(k, String(v)); }, remove: k => { cache.delete(k); } }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    Utilities: { getUuid: () => crypto.randomUUID(), sleep: ms => { sleeps.push(ms); } },
    SpreadsheetApp: { openById: id => { if (id !== 'TEST_SHEET_ID') throw new Error('sin hoja'); return ss; }, create: () => ss },
    ContentService: { MimeType: { JSON: 'MIME_JSON' }, createTextOutput: s => ({ contenido: s, mime: null, setMimeType(m) { this.mime = m; return this; } }) },
    HtmlService: { createHtmlOutputFromFile: n => ({ archivo: n, setTitle() { return this; }, addMetaTag() { return this; } }) }
  });
  vm.runInContext(leer(CODE_GS), ctx, { filename: 'Code.gs' });
  return {
    props, cache, sleeps, filas, ctx,
    post(contenido) {
      const e = contenido === undefined ? {} : { postData: { contents: contenido, type: 'text/plain', length: contenido.length } };
      const out = ctx.doPost(e);
      return { json: JSON.parse(out.contenido), mime: out.mime, texto: out.contenido };
    },
    insertar(texto) { filas.push([crypto.randomUUID(), new Date().toISOString(), texto]); }
  };
}

function pruebasServidor() {
  const S = crearServidor(TEST_PIN);
  const p = o => S.post(JSON.stringify(o));
  let r = p({ accion: 'listar', pin: 'PIN-INCORRECTO' });
  assert.deepStrictEqual(r.json, { ok: false, code: 'PIN', error: 'PIN incorrecto' });
  assert.strictEqual(r.mime, 'MIME_JSON');
  assert.deepStrictEqual(S.sleeps, [1500], 'cada fallo de PIN debe esperar 1,5 s');
  assert.strictEqual(S.filas.length, 0, 'un PIN incorrecto no debe tocar la hoja');
  assert.strictEqual(p({ accion: 'guardar', pin: 'PIN-INCORRECTO', texto: 'x' }).json.code, 'PIN');
  assert.strictEqual(p({ accion: 'borrar', pin: '', id: 'x' }).json.code, 'PIN');
  assert.strictEqual(p({ accion: 'listar' }).json.code, 'PIN', 'sin PIN también se rechaza');
  assert.strictEqual(S.filas.length, 0);

  r = p({ accion: 'listar', pin: TEST_PIN });
  assert.deepStrictEqual(r.json, { ok: true, items: [] });
  assert.ok(!S.cache.has('fallos'), 'un acierto reinicia el contador de fallos');

  for (const malo of ['{no es json', '', 'null', '[1,2]', '"texto"', '42']) {
    r = S.post(malo);
    assert.strictEqual(r.json.ok, false, `JSON inválido aceptado: ${malo}`);
    assert.strictEqual(typeof r.json.error, 'string');
  }
  r = S.post(undefined);
  assert.strictEqual(r.json.ok, false, 'petición sin cuerpo');
  r = p({ accion: 'hackear', pin: TEST_PIN });
  assert.deepStrictEqual(r.json, { ok: false, error: 'Acción desconocida' });

  assert.strictEqual(p({ accion: 'guardar', pin: TEST_PIN, texto: '   \n ' }).json.ok, false);
  assert.strictEqual(p({ accion: 'guardar', pin: TEST_PIN, texto: 'x'.repeat(50001) }).json.ok, false);
  r = p({ accion: 'guardar', pin: TEST_PIN, texto: 'primero' });
  assert.strictEqual(r.json.ok, true);
  r = p({ accion: 'guardar', pin: TEST_PIN, texto: '  segundo\n\tcon tab  ' });
  assert.deepStrictEqual(r.json.items.map(i => i.texto), ['  segundo\n\tcon tab  ', 'primero'], 'más reciente primero y texto intacto');
  assert.ok(!isNaN(Date.parse(r.json.items[0].fecha)));
  r = p({ accion: 'borrar', pin: TEST_PIN, id: r.json.items[1].id });
  assert.deepStrictEqual(r.json.items.map(i => i.texto), ['  segundo\n\tcon tab  ']);

  S.cache.clear();
  for (let i = 0; i < 10; i++) p({ accion: 'listar', pin: 'INTENTO-' + i });
  r = p({ accion: 'listar', pin: TEST_PIN });
  assert.strictEqual(r.json.code, 'BLOQ', 'tras 10 fallos se bloquea incluso con el PIN correcto');
  S.cache.clear();
  assert.strictEqual(p({ accion: 'listar', pin: TEST_PIN }).json.ok, true);

  S.props.delete('PIN');
  assert.strictEqual(p({ accion: 'listar', pin: TEST_PIN }).json.code, 'CONF');
  assert.strictEqual(S.ctx.doGet().archivo, 'Index');
  console.log('PORTAPAPELES_SERVER_OK');
}

// ---------------------------------------------------------------- 3. Navegador
function servidorEstatico() {
  const tipos = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.ico': 'image/x-icon' };
  const estado = { caido: false };
  const srv = http.createServer((req, res) => {
    if (estado.caido) { req.socket.destroy(); return; }
    let ruta = decodeURIComponent(new URL(req.url, 'http://local').pathname);
    if (ruta.endsWith('/')) ruta += 'index.html';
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

async function abrir(browser, base, S, opciones) {
  const { viewport, apiUrl = TEST_API, pollMs = 1000 } = opciones;
  const ctx = await browser.createBrowserContext();
  await ctx.overridePermissions(base, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
  const page = await ctx.newPage();
  await page.setBypassServiceWorker(true);
  await page.setViewport({ width: viewport.width, height: viewport.height, deviceScaleFactor: 1, isMobile: viewport.width < 600, hasTouch: viewport.width < 900 });
  const reg = { errores: [], consola: [], posts: [], opciones: 0, listar: 0, enVuelo: 0, maxEnVuelo: 0, retrasoListar: 0, pendientes: new Map() };
  page.on('pageerror', e => reg.errores.push(String(e)));
  page.on('console', m => { if (m.type() === 'error') reg.consola.push(m.text()); });
  page.on('dialog', d => { reg.errores.push('dialog: ' + d.message()); d.dismiss(); });
  await page.setRequestInterception(true);
  let n = 0;
  page.on('request', async req => {
    const url = req.url();
    if (url.startsWith(base + '/portapapeles/portapapeles-config.js')) {
      return req.respond({ status: 200, contentType: 'text/javascript', body: `window.PORTAPAPELES_CONFIG=Object.freeze({API_URL:${JSON.stringify(apiUrl)},POLL_MS:${pollMs}});` });
    }
    const cors = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
    if (url.startsWith('https://script.google.com/')) {
      if (req.method() === 'OPTIONS') { reg.opciones++; return req.respond({ status: 405, headers: cors, body: '' }); }
      const cuerpo = req.postData() || '';
      let datos = {};
      try { datos = JSON.parse(cuerpo); } catch (e) { /* lo valida Code.gs */ }
      reg.posts.push({ url, method: req.method(), tipo: req.headers()['content-type'], datos });
      const esListar = datos.accion === 'listar';
      if (esListar) { reg.listar++; reg.enVuelo++; reg.maxEnVuelo = Math.max(reg.maxEnVuelo, reg.enVuelo); }
      const respuesta = S.post(cuerpo).texto;
      if (esListar && reg.retrasoListar) await sleep(reg.retrasoListar);
      const k = String(++n);
      reg.pendientes.set(k, { respuesta, esListar });
      // Igual que Apps Script: 302 hacia script.googleusercontent.com con el JSON
      return req.respond({ status: 302, headers: { ...cors, location: `${ECHO}?user_content_key=TEST&k=${k}` }, body: '' });
    }
    if (url.startsWith(ECHO)) {
      const k = new URL(url).searchParams.get('k');
      const p = reg.pendientes.get(k);
      reg.pendientes.delete(k);
      if (p && p.esListar) reg.enVuelo--;
      return req.respond({ status: 200, headers: cors, contentType: 'application/json; charset=utf-8', body: p ? p.respuesta : '{"ok":false,"error":"eco desconocido"}' });
    }
    if (!url.startsWith(base)) { reg.errores.push('petición externa inesperada: ' + url); return req.abort(); }
    return req.continue();
  });
  return { ctx, page, reg };
}

const visible = (page, sel) => page.$eval(sel, el => !el.hidden && el.getClientRects().length > 0).catch(() => false);
const esperarVisible = (page, sel, timeout = 6000) => page.waitForFunction(s => { const el = document.querySelector(s); return el && !el.hidden && el.getClientRects().length > 0; }, { timeout }, sel);
const textos = page => page.$$eval('#lista article pre', els => els.map(e => e.textContent));

async function flujoPrincipal(browser, base, viewport, extendido) {
  const S = crearServidor(TEST_PIN);
  const { ctx, page, reg } = await abrir(browser, base, S, { viewport });
  await page.goto(`${base}/portapapeles/?vp=${viewport.name}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(v => document.documentElement.dataset.portapapelesListo === v, { timeout: 5000 }, VERSION);

  // a) Pantalla de PIN, sin peticiones ni datos guardados
  await esperarVisible(page, '#vistaLogin');
  assert.strictEqual(await visible(page, '#vistaApp'), false);
  assert.strictEqual(await page.evaluate(k => localStorage.getItem(k), CLAVE_PIN), null);
  assert.strictEqual(reg.posts.length, 0);

  // b) PIN incorrecto: lo rechaza el servidor y no se recuerda
  await page.type('#pin', 'PIN-QUE-NO-ES');
  await page.click('#bEntrar');
  await page.waitForFunction(() => document.querySelector('#errLogin').textContent === 'PIN incorrecto', { timeout: 6000 });
  assert.strictEqual(await page.evaluate(k => localStorage.getItem(k), CLAVE_PIN), null);
  assert.strictEqual(await visible(page, '#vistaApp'), false);
  assert.strictEqual(S.sleeps.length, 1, 'el rechazo ocurrió en Code.gs');

  // c) PIN correcto
  await page.type('#pin', TEST_PIN);
  await page.keyboard.press('Enter');
  await esperarVisible(page, '#vistaApp');
  assert.strictEqual(await page.evaluate(k => localStorage.getItem(k), CLAVE_PIN), TEST_PIN);
  await page.waitForFunction(() => document.querySelector('#lista .vacio'), { timeout: 4000 });

  // d) Guardar con botón: espacios, saltos, tabs, URL clicable, HTML que no se ejecuta
  const texto = '  línea con espacios  \n\tcon tab\n\nVer https://example.com/ruta?q=1&x=2).\njavascript:alert(1)\n<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>\nfin  ';
  await page.$eval('#txt', (el, v) => { el.value = v; el.dispatchEvent(new Event('input')); }, texto);
  await page.click('#bGuardar');
  await page.waitForFunction(() => document.querySelectorAll('#lista article').length === 1, { timeout: 6000 });
  assert.deepStrictEqual(await textos(page), [texto], 'el texto debe conservarse exacto');
  assert.strictEqual(await page.$eval('#txt', el => el.value), '');
  const dom = await page.evaluate(() => ({
    xss: window.__xss,
    img: document.querySelectorAll('#lista img, #lista script').length,
    enlaces: [...document.querySelectorAll('#lista a')].map(a => [a.getAttribute('href'), a.target, a.rel]),
    ws: getComputedStyle(document.querySelector('#lista pre')).whiteSpace,
    mono: getComputedStyle(document.querySelector('#lista pre')).fontFamily
  }));
  assert.strictEqual(dom.xss, undefined);
  assert.strictEqual(dom.img, 0);
  assert.deepStrictEqual(dom.enlaces, [['https://example.com/ruta?q=1&x=2', '_blank', 'noopener noreferrer']]);
  assert.strictEqual(dom.ws, 'pre-wrap');
  assert.ok(/mono/i.test(dom.mono));

  // e) Guardar con Ctrl+Enter: queda arriba
  await page.focus('#txt');
  await page.keyboard.type('segundo desde atajo');
  await page.keyboard.down('Control'); await page.keyboard.press('Enter'); await page.keyboard.up('Control');
  await page.waitForFunction(() => document.querySelectorAll('#lista article').length === 2, { timeout: 6000 });
  assert.deepStrictEqual(await textos(page), ['segundo desde atajo', texto]);

  // f) Copiar de un toque
  await page.bringToFront();
  await page.click('#lista article:first-child [data-accion="copiar"]');
  await page.waitForFunction(() => document.querySelector('#lista article:first-child [data-accion="copiar"]').textContent === 'Copiado ✓', { timeout: 3000 });
  assert.strictEqual(await page.evaluate(() => navigator.clipboard.readText()), 'segundo desde atajo');

  // g) Borrar pide un segundo toque
  const borrar = '#lista article:first-child [data-accion="borrar"]';
  await page.click(borrar);
  assert.strictEqual(await page.$eval(borrar, b => b.textContent), '¿Borrar?');
  await sleep(300);
  assert.strictEqual((await textos(page)).length, 2, 'un solo toque no borra');
  await page.click(borrar);
  await page.waitForFunction(() => document.querySelectorAll('#lista article').length === 1, { timeout: 6000 });
  assert.deepStrictEqual(await textos(page), [texto]);
  assert.strictEqual(S.filas.length, 2, 'cabecera + 1 entrada en la hoja');

  // h) Diseño: sin desbordes, botones de 44 px o más, inputs de 16 px
  const diseño = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > innerWidth,
    botones: [...document.querySelectorAll('button')].filter(b => b.getClientRects().length).map(b => [b.textContent, b.getBoundingClientRect().height, b.getBoundingClientRect().width]),
    fuenteTxt: parseFloat(getComputedStyle(document.querySelector('#txt')).fontSize),
    fuentePin: parseFloat(getComputedStyle(document.querySelector('#pin')).fontSize),
    monoTxt: getComputedStyle(document.querySelector('#txt')).fontFamily
  }));
  assert.strictEqual(diseño.overflow, false, `desborde horizontal en ${viewport.name}`);
  for (const [t, h, w] of diseño.botones) assert.ok(h >= 44 && w >= 44, `botón "${t}" mide ${w}x${h}`);
  assert.ok(diseño.fuenteTxt >= 16 && diseño.fuentePin >= 16, 'inputs de al menos 16 px');
  assert.ok(/mono/i.test(diseño.monoTxt));

  // i) Recarga: entra solo con el PIN recordado
  await page.reload({ waitUntil: 'domcontentloaded' });
  await esperarVisible(page, '#vistaApp');
  await page.waitForFunction(() => document.querySelectorAll('#lista article').length === 1, { timeout: 6000 });
  assert.strictEqual(await visible(page, '#vistaLogin'), false);

  if (extendido) {
    // j) Autoactualización: llega lo que se guardó en otro dispositivo
    S.insertar('desde el celular');
    await page.waitForFunction(() => document.querySelector('#lista article pre').textContent === 'desde el celular', { timeout: 5000 });

    // k) Sin cambios no se vuelve a pintar
    await page.evaluate(() => { document.querySelector('#lista article').__marca = 1; });
    const antes = reg.listar;
    await sleep(2600);
    assert.ok(reg.listar - antes >= 2, 'debe seguir consultando cada POLL_MS');
    assert.strictEqual(await page.evaluate(() => document.querySelector('#lista article').__marca), 1, 'no debe re-renderizar si los datos no cambiaron');

    // l) Sin peticiones solapadas aunque el servidor tarde más que el intervalo
    reg.maxEnVuelo = reg.enVuelo;
    reg.retrasoListar = 2500;
    await sleep(6000);
    reg.retrasoListar = 0;
    assert.strictEqual(reg.maxEnVuelo, 1, 'listar no debe solaparse');
    await sleep(2600);

    // m) Pestaña oculta: no consulta; al volver, consulta enseguida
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

    // n) Sin conexión
    await page.setOfflineMode(true);
    await page.waitForFunction(() => { const b = document.querySelector('#banner'); return !b.hidden && b.dataset.tipo === 'offline'; }, { timeout: 3000 });
    await page.$eval('#txt', el => { el.value = 'no se puede guardar'; el.dispatchEvent(new Event('input')); });
    await page.click('#bGuardar');
    await page.waitForFunction(() => document.querySelector('#toast').textContent.startsWith('Sin conexión'), { timeout: 3000 });
    assert.strictEqual(await page.$eval('#txt', el => el.value), 'no se puede guardar', 'el texto no se pierde sin conexión');
    await page.setOfflineMode(false);
    await page.waitForFunction(() => document.querySelector('#banner').hidden, { timeout: 4000 });

    // o) PIN recordado que deja de ser válido: se borra y se vuelve a pedir
    S.props.set('PIN', 'OTRO-PIN-NO-REAL');
    await esperarVisible(page, '#vistaLogin', 5000);
    assert.strictEqual(await page.$eval('#errLogin', e => e.textContent), 'PIN incorrecto');
    assert.strictEqual(await page.evaluate(k => localStorage.getItem(k), CLAVE_PIN), null);

    // p) Modo claro y oscuro
    const colores = {};
    for (const modo of ['dark', 'light']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: modo }]);
      colores[modo] = await page.evaluate(() => getComputedStyle(document.body).backgroundColor + '|' + getComputedStyle(document.body).color);
    }
    assert.notStrictEqual(colores.dark, colores.light, 'debe adaptarse al modo del sistema');
  }

  // Contrato de red: POST text/plain, URL limpia, PIN solo en el cuerpo, sin preflight
  assert.strictEqual(reg.opciones, 0, 'no debe haber preflight OPTIONS');
  for (const p of reg.posts) {
    assert.strictEqual(p.url, TEST_API, 'la URL de la API no lleva query string');
    assert.strictEqual(p.method, 'POST');
    assert.strictEqual(p.tipo, 'text/plain;charset=utf-8');
    assert.ok(['listar', 'guardar', 'borrar'].includes(p.datos.accion));
    assert.ok(typeof p.datos.pin === 'string' && p.datos.pin.length > 0);
  }
  const consola = reg.consola.filter(t => !(extendido && /ERR_INTERNET_DISCONNECTED/.test(t)));
  assert.deepStrictEqual(reg.errores, []);
  assert.deepStrictEqual(consola, []);
  await ctx.close();
  return reg.posts.length;
}

async function sinConfiguracion(browser, base) {
  for (const apiUrl of ['', 'https://example.com/no-es-apps-script']) {
    const S = crearServidor(TEST_PIN);
    const { ctx, page, reg } = await abrir(browser, base, S, { viewport: { name: 'mobile', width: 390, height: 844 }, apiUrl });
    await page.goto(`${base}/portapapeles/`, { waitUntil: 'domcontentloaded' });
    await esperarVisible(page, '#vistaConfig');
    await sleep(300);
    assert.strictEqual(reg.posts.length, 0, 'sin API_URL válida no se hacen peticiones');
    assert.strictEqual(await visible(page, '#vistaLogin'), false);
    if (apiUrl) assert.ok((await page.$eval('#configDetalle', e => e.textContent)).includes('no parece'));
    assert.deepStrictEqual(reg.errores, []);
    assert.deepStrictEqual(reg.consola, []);
    await ctx.close();
  }
}

async function pruebaPwa(browser, base, estadoSrv) {
  // Perfil normal (no incógnito): Chrome no permite instalar PWA en incógnito
  const page = await browser.newPage();
  const consola = [];
  page.on('console', m => { if (m.type() === 'error') consola.push(m.text()); });
  page.on('pageerror', e => consola.push(String(e)));
  // Navegador con una caché de una versión anterior
  await page.goto(`${base}/portapapeles/manifest.json`);
  await page.evaluate(() => caches.open('portapapeles-shell-20200101-viejo').then(c => c.put('index.html', new Response('VIEJO'))));
  await page.goto(`${base}/portapapeles/`, { waitUntil: 'load' });
  const sw = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    for (let i = 0; i < 50 && !navigator.serviceWorker.controller; i++) await new Promise(r => setTimeout(r, 100));
    let claves = [];
    for (let i = 0; i < 50; i++) {
      claves = await caches.keys();
      if (!claves.includes('portapapeles-shell-20200101-viejo')) break;
      await new Promise(r => setTimeout(r, 100));
    }
    return { scope: reg.scope, controlado: !!navigator.serviceWorker.controller, claves };
  });
  assert.ok(sw.scope.endsWith('/portapapeles/'), 'el service worker solo controla /portapapeles/');
  assert.ok(sw.controlado);
  assert.deepStrictEqual(sw.claves, [`portapapeles-shell-${VERSION}`], 'la caché antigua se elimina');
  await page.reload({ waitUntil: 'load' });
  assert.strictEqual(await page.evaluate(() => document.documentElement.dataset.portapapelesVersion), VERSION);

  // Manifest e íconos reales, leídos por Chrome (la CSP bloquea fetch al propio origen a propósito)
  const cdp = await page.createCDPSession();
  const man = await cdp.send('Page.getAppManifest');
  assert.ok(man.url.includes('/portapapeles/manifest.json'), 'Chrome debe encontrar el manifest');
  assert.deepStrictEqual(man.errors, [], 'manifest sin errores de parseo');
  const datos = JSON.parse(man.data);
  assert.strictEqual(datos.display, 'standalone');
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  assert.deepStrictEqual(installabilityErrors, [], 'la PWA debe ser instalable');
  const iconos = await page.evaluate(async lista => Promise.all(lista.map(i => new Promise(ok => {
    const img = new Image();
    img.onload = () => ok(`${img.naturalWidth}x${img.naturalHeight}` === i.sizes);
    img.onerror = () => ok(false);
    img.src = i.src;
  }))), datos.icons);
  assert.ok(iconos.every(Boolean), 'todos los íconos cargan con su tamaño declarado');
  await cdp.detach();

  // Sin red: la PWA abre desde la caché del service worker
  estadoSrv.caido = true;
  await page.reload({ waitUntil: 'load' });
  assert.strictEqual(await page.evaluate(() => document.documentElement.dataset.portapapelesListo), VERSION, 'la PWA abre sin red');
  estadoSrv.caido = false;
  const reales = consola.filter(t => !/Failed to load resource|ERR_/.test(t));
  assert.deepStrictEqual(reales, []);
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
    await sinConfiguracion(browser, base);
    console.log('PORTAPAPELES_CONFIG_GUARD_OK');
    await pruebaPwa(browser, base, estado);
  } finally {
    await browser.close();
    srv.close();
  }
  console.log('PORTAPAPELES_GATE_OK');
})().catch(e => { console.error(e); process.exit(1); });

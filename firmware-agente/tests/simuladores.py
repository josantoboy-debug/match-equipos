"""Simuladores para probar el agente sin hardware.

ModemsSimulados: UN servidor HTTPS que se comporta como varios Sagemcom 5670 a la vez.
Distingue cada "módem" por la IP de origen de la conexión (127.0.0.2, 127.0.0.3…), igual
que en la PC real cada adaptador llega a su propio módem. Si el proxy del agente no
atara bien la IP de origen, el módem equivocado recibiría el firmware y la prueba fallaría.

PortapapelesSimulado: Supabase (login de operador) + Apps Script (/exec con redirección 302).
"""
from __future__ import annotations

import asyncio
import json
import secrets
import ssl
import subprocess
import time
from dataclasses import dataclass, field
from pathlib import Path

from aiohttp import web

GUI = r"""<!doctype html><html><head><meta charset="utf-8"><title>My Sagemcom box</title></head>
<body><div id="app"></div>
<script>
const app = document.getElementById('app');
async function api(url, cuerpo) {
  const r = await fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(cuerpo || {})});
  return r.json();
}
async function pintar() {
  const ruta = location.hash || '#/login';
  const s = await (await fetch('/cgi/info')).json();
  if (!s.sesion || ruta.indexOf('login') >= 0) {
    if (s.sesion) { location.hash = '#/'; return; }
    app.innerHTML = '<div class="login"><h3>Sagemcom</h3><input id="u" placeholder="Usuario">' +
      '<input id="p" type="password" placeholder="Contraseña"><button id="b">LOGIN</button><p id="e"></p></div>';
    document.getElementById('b').onclick = async () => {
      const r = await api('/cgi/json-req', {u: document.getElementById('u').value, p: document.getElementById('p').value});
      if (r.ok) location.hash = '#/';
      else if (s.mensaje_error) document.getElementById('e').textContent = 'Contraseña incorrecta';
    };
    return;
  }
  if (ruta.indexOf('firmware-update') < 0) {
    app.innerHTML = '<h2>Welcome to Sagemcom</h2><a href="#/mybox/maintenance/firmware-update">Mantenimiento</a>';
    return;
  }
  app.innerHTML = '<h2>Actualización de software</h2>' +
    '<p>NOTA: El proceso de actualización tarda unos 2 minutos en completarse, y el portal de acceso se reiniciará.</p>' +
    '<p>Versión de firmware:</p><p>' + s.version + '</p>' +
    '<button id="elegir">Elija el archivo</button><input id="f" type="file" style="display:none"><span id="n"></span>' +
    '<br><button id="act">Actualización</button>';
  document.getElementById('elegir').onclick = () => document.getElementById('f').click();
  document.getElementById('f').onchange = (e) => document.getElementById('n').textContent = e.target.files[0].name;
  document.getElementById('act').onclick = () => {
    const f = document.getElementById('f').files[0];
    if (!f) return;
    // Como el 5670 real: primero pide confirmar; sin "Sí" no sube nada
    const c = document.createElement('div');
    c.innerHTML = '<h3>Update Software Firmware</h3><p>Su gateway se actualizará con firmware seleccionado.</p>' +
      '<button id="no">No</button><button id="si">Sí</button>';
    document.body.appendChild(c);
    document.getElementById('no').onclick = () => c.remove();
    document.getElementById('si').onclick = () => { c.remove(); subir(f); };
  };
  const subir = (f) => {
    const m = document.createElement('div');
    m.innerHTML = '<h3>Actualización de software</h3><p>Espere mientras se reinicia...</p>';
    document.body.appendChild(m);
    const fd = new FormData(); fd.append('archivo', f);
    fetch('/cgi/upload', {method: 'POST', body: fd});   // el modal aparece ANTES de terminar la subida
  };
}
window.addEventListener('hashchange', pintar);
pintar();
</script></body></html>"""


@dataclass
class Modem:
    ip_cliente: str
    clave: str
    version: str
    mensaje_error: bool = True
    no_reinicia: bool = False
    sesion: bool = False
    logins_fallidos: int = 0
    logins_ok: int = 0
    subidas: int = 0
    bytes_subidos: int = 0
    caido_hasta: float = 0.0
    desconectado: bool = False
    tareas: list = field(default_factory=list)


class ModemsSimulados:
    def __init__(self, carpeta: Path, version_nueva: str, tam_firmware: int,
                 retraso_caida: float = 2.0, duracion_reinicio: float = 5.0):
        self.carpeta = carpeta
        self.version_nueva = version_nueva
        self.tam_firmware = tam_firmware
        self.retraso_caida = retraso_caida
        self.duracion_reinicio = duracion_reinicio
        self.modems: dict[str, Modem] = {}
        self.runner: web.AppRunner | None = None
        self.puerto = 0

    def agregar(self, m: Modem) -> None:
        self.modems[m.ip_cliente] = m

    def _modem(self, request: web.Request) -> Modem | None:
        return self.modems.get(request.transport.get_extra_info("peername")[0])

    def _cert(self) -> ssl.SSLContext:
        crt, key = self.carpeta / "modem.crt", self.carpeta / "modem.key"
        if not crt.exists():
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
                            "-subj", "/CN=192.168.60.1", "-keyout", str(key), "-out", str(crt)],
                           check=True, capture_output=True)
        ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        ctx.load_cert_chain(crt, key)
        return ctx

    async def iniciar(self, puerto: int) -> None:
        @web.middleware
        async def caido(request, handler):
            m = self._modem(request)
            if m is None or m.desconectado or time.time() < m.caido_hasta:
                request.transport.abort()          # como un módem apagado: la conexión se corta
                return web.Response(status=503)
            return await handler(request)

        app = web.Application(middlewares=[caido], client_max_size=200 * 1024 * 1024)

        async def gui(_):
            return web.Response(text=GUI, content_type="text/html")

        async def info(request):
            m = self._modem(request)
            return web.json_response({"sesion": m.sesion, "version": m.version, "mensaje_error": m.mensaje_error})

        async def login(request):
            m = self._modem(request)
            d = await request.json()
            if d.get("u") == "admin" and d.get("p") == m.clave:
                m.sesion = True
                m.logins_ok += 1
                return web.json_response({"ok": True})
            m.logins_fallidos += 1
            return web.json_response({"ok": False})

        async def subir(request):
            m = self._modem(request)
            if not m.sesion:
                return web.json_response({"ok": False}, status=401)
            lector = await request.multipart()
            parte = await lector.next()
            total, cabecera = 0, b""
            while True:
                bloque = await parte.read_chunk(1 << 20)
                if not bloque:
                    break
                if not cabecera:
                    cabecera = bloque[:4]
                total += len(bloque)
            m.subidas += 1
            m.bytes_subidos = total
            if total == self.tam_firmware and cabecera == b"GSDF" and not m.no_reinicia:
                async def reiniciar():
                    await asyncio.sleep(self.retraso_caida)
                    m.sesion = False
                    m.version = self.version_nueva
                    m.caido_hasta = time.time() + self.duracion_reinicio
                m.tareas.append(asyncio.create_task(reiniciar()))
            return web.json_response({"ok": True})

        app.router.add_route("*", "/2.0/gui/", gui)
        app.router.add_get("/cgi/info", info)
        app.router.add_post("/cgi/json-req", login)
        app.router.add_post("/cgi/upload", subir)
        self.runner = web.AppRunner(app, access_log=None)
        await self.runner.setup()
        sitio = web.TCPSite(self.runner, "127.0.0.1", puerto, ssl_context=self._cert())
        await sitio.start()
        self.puerto = puerto

    async def detener(self) -> None:
        if self.runner:
            await self.runner.cleanup()


class PortapapelesSimulado:
    def __init__(self):
        self.items: list[dict] = []
        self.tokens: set[str] = set()
        self.pendientes: dict[str, dict] = {}
        self.runner: web.AppRunner | None = None
        self.puerto = 0

    def escanear(self, texto: str) -> None:
        self.items.insert(0, {"id": secrets.token_hex(6), "fecha": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()) ,
                              "texto": texto, "fijado": False, "_t": time.time()})

    async def iniciar(self, puerto: int) -> None:
        app = web.Application()

        async def operadores(_):
            return web.json_response({"ok": True, "operators": [{"id": 7, "name": "Tecnico", "active": True}]})

        async def login(request):
            d = await request.json()
            if request.headers.get("apikey") != "clave-publica":
                return web.json_response({"ok": False}, status=401)
            if str(d.get("p_operator_id")) == "7" and d.get("p_pin") == "1234":
                t = secrets.token_hex(8)
                self.tokens.add(t)
                return web.json_response({"ok": True, "token": t, "operator": {"id": 7, "name": "Tecnico"}})
            return web.json_response({"ok": False, "code": "PIN"})

        async def exec_(request):
            d = json.loads(await request.text())
            if d.get("token") not in self.tokens:
                r = {"ok": False, "code": "SESION", "error": "Sesión no válida"}
            else:
                # orden de Apps Script: más recientes primero (las fechas tienen resolución de 1 s)
                orden = sorted(self.items, key=lambda it: it["_t"], reverse=True)
                r = {"ok": True, "items": [{k: v for k, v in it.items() if k != "_t"} for it in orden]}
            k = secrets.token_hex(6)
            self.pendientes[k] = r
            raise web.HTTPFound(f"/res?k={k}")      # como Apps Script: 302 a googleusercontent

        async def res(request):
            return web.json_response(self.pendientes.pop(request.query["k"], {"ok": False}))

        app.router.add_post("/rest/v1/rpc/core_list_operators_service", operadores)
        app.router.add_post("/rest/v1/rpc/core_operator_login_service", login)
        app.router.add_post("/exec", exec_)
        app.router.add_get("/res", res)
        self.runner = web.AppRunner(app, access_log=None)
        await self.runner.setup()
        await web.TCPSite(self.runner, "127.0.0.1", puerto).start()
        self.puerto = puerto

    async def detener(self) -> None:
        if self.runner:
            await self.runner.cleanup()

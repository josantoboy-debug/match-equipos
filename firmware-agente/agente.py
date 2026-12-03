"""Agente de actualización de firmware (Sagemcom F@st 5670V2), varios puertos a la vez.

Uso:  python agente.py [--config config.json] [--visible] [--sin-abrir]
Abre el panel en http://127.0.0.1:8765
"""
from __future__ import annotations

import argparse
import asyncio
import logging
import sys
import webbrowser
from logging.handlers import RotatingFileHandler
from pathlib import Path

from aiohttp import web

from fw import config as configuracion
from fw.orquestador import Orquestador
from fw.portapapeles import ErrorPortapapeles

RAIZ = configuracion.RAIZ                                        # config.json y registros/
DATOS = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))   # web/ (dentro del .exe si está compilado)


def crear_app(orq: Orquestador) -> web.Application:
    @web.middleware
    async def solo_panel(request: web.Request, handler):
        # Las acciones exigen una cabecera propia: una web ajena no puede enviarla sin preflight,
        # y este servidor no responde preflights. Así nadie más puede mandar órdenes al agente.
        if request.method == "POST":
            origen = request.headers.get("Origin")
            if request.headers.get("X-Agente") != "1" or (origen and origen != f"http://{request.host}"):
                return web.json_response({"ok": False, "error": "Prohibido"}, status=403)
        return await handler(request)

    app = web.Application(middlewares=[solo_panel], client_max_size=64 * 1024)

    async def inicio(_):
        return web.FileResponse(DATOS / "web" / "index.html", headers={"Cache-Control": "no-store"})

    async def estado(_):
        return web.json_response(orq.estado(), headers={"Cache-Control": "no-store"})

    async def vista(request):
        p = orq.puertos.get(request.match_info["puerto"])
        if not p or not p.vista:
            return web.Response(status=404)
        # cada imagen tiene su propia URL (?t=…), así el navegador la puede guardar en caché
        return web.Response(body=p.vista, content_type="image/jpeg", headers={"Cache-Control": "max-age=300"})

    async def clave(request):
        datos = await request.json()
        try:
            texto = str(datos.get("clave", "")).strip()
            if not texto:
                raise ValueError("Escribe la clave")
            orq.clave_manual(str(datos.get("puerto")), texto, str(datos["id"]) if datos.get("id") else None)
        except (KeyError, ValueError) as e:
            return web.json_response({"ok": False, "error": str(e) or "Puerto desconocido"}, status=400)
        return web.json_response({"ok": True})

    async def reintentar(request):
        datos = await request.json()
        try:
            orq.pedir_reintento(str(datos.get("puerto")))
        except KeyError:
            return web.json_response({"ok": False, "error": "Puerto desconocido"}, status=400)
        return web.json_response({"ok": True})

    async def operadores(_):
        try:
            return web.json_response({"ok": True, "operadores": await orq.pp.operadores()})
        except ErrorPortapapeles as e:
            return web.json_response({"ok": False, "error": str(e)}, status=502)

    async def entrar(request):
        datos = await request.json()
        try:
            op = await orq.pp.entrar(str(datos.get("operador", "")), str(datos.get("pin", "")))
            orq.actualizar_portapapeles()
        except ErrorPortapapeles as e:
            return web.json_response({"ok": False, "error": str(e)}, status=400)
        return web.json_response({"ok": True, "operador": op})

    async def pp_actualizar(_):
        orq.actualizar_portapapeles()
        return web.json_response({"ok": True})

    async def salir(_):
        orq.pp.salir()
        return web.json_response({"ok": True})

    app.router.add_get("/", inicio)
    app.router.add_get("/api/estado", estado)
    app.router.add_get("/api/vista/{puerto}", vista)
    app.router.add_post("/api/clave", clave)
    app.router.add_post("/api/reintentar", reintentar)
    app.router.add_get("/api/operadores", operadores)
    app.router.add_post("/api/portapapeles/entrar", entrar)
    app.router.add_post("/api/portapapeles/salir", salir)
    app.router.add_post("/api/portapapeles/actualizar", pp_actualizar)
    return app


async def principal(args) -> None:
    cfg = configuracion.cargar(args.config)
    if args.visible:
        cfg.visible = True
    Path(cfg.carpeta_registros).mkdir(parents=True, exist_ok=True)
    manejador = RotatingFileHandler(Path(cfg.carpeta_registros) / "agente.log", maxBytes=2_000_000,
                                    backupCount=3, encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s",
                        handlers=[manejador, logging.StreamHandler(sys.stdout)])
    orq = Orquestador(cfg)
    await orq.iniciar()
    runner = web.AppRunner(crear_app(orq), access_log=None)
    await runner.setup()
    sitio = web.TCPSite(runner, "127.0.0.1", cfg.puerto_ui)
    await sitio.start()
    url = f"http://127.0.0.1:{cfg.puerto_ui}/"
    print(f"\nAgente listo: {url}  (Ctrl+C para salir)\n")
    if not args.sin_abrir:
        webbrowser.open(url)
    try:
        await asyncio.Event().wait()
    finally:
        await runner.cleanup()
        await orq.detener()


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=str(RAIZ / "config.json"))
    ap.add_argument("--visible", action="store_true", help="muestra los navegadores (para diagnosticar)")
    ap.add_argument("--sin-abrir", action="store_true", help="no abre el panel en el navegador")
    args = ap.parse_args()
    try:
        asyncio.run(principal(args))
    except KeyboardInterrupt:
        pass
    except SystemExit as e:
        # con doble clic en el .exe la ventana se cerraría sin dejar leer el error
        if getattr(sys, "frozen", False) and e.code not in (0, None):
            print(e.code if isinstance(e.code, str) else f"Salida con código {e.code}")
            input("\nPulsa Enter para cerrar...")
            raise SystemExit(1) from None
        raise


if __name__ == "__main__":
    main()

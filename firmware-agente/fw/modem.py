"""Maneja la web del módem Sagemcom F@st 5670V2 con un navegador oculto (Playwright).

Hace lo mismo que el técnico en el video: login → Mantenimiento → Actualización de software
→ elegir el .gsdf → "Actualización". Todo por el DOM, sin clics por coordenadas.
Si algo falla, guarda captura + HTML en registros/diagnostico/ para corregir el selector.
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
from pathlib import Path

from playwright.async_api import Browser, BrowserContext, Page, Playwright, TimeoutError as PWTimeout

from .config import Config

log = logging.getLogger("modem")

RUTA_LOGIN = "/2.0/gui/#/login"
RUTA_FIRMWARE = "/2.0/gui/#/mybox/maintenance/firmware-update"

RE_VERSION = re.compile(r"(?:Versi[oó]n\s+de\s+firmware|Firmware\s+version|Versi[oó]n\s+de\s+software)\s*:?\s*([A-Z0-9][A-Za-z0-9._-]{5,})", re.I)
RE_BOTON_LOGIN = re.compile(r"^\s*(login|iniciar sesi[oó]n|entrar|acceder)\s*$", re.I)
RE_BOTON_ACTUALIZAR = re.compile(r"^\s*(actualizaci[oó]n|actualizar|actualizar software|update|upgrade)\s*$", re.I)
RE_BOTON_CONFIRMAR = re.compile(r"^\s*(aceptar|ok|s[ií]|confirmar|continuar|yes)\s*$", re.I)
# Modal de confirmación tras pulsar "Actualización" (visto en el video):
#   "Update Software Firmware — Su gateway se actualizará con firmware seleccionado.  [No] [Sí]"
RE_CONFIRMACION = re.compile(r"se actualizar[aá] con (el )?firmware|update software firmware|are you sure|est[aá] seguro", re.I)
# OJO: la nota naranja fija de la página dice "...el portal de acceso se reiniciará"; por eso aquí
# solo vale la frase exacta del modal de espera, nunca "se reinicia" a secas.
RE_REINICIANDO = re.compile(r"espere mientras se reinicia|rebooting", re.I)
RE_ERROR_LOGIN = re.compile(r"contrase[nñ]a (incorrecta|inv[aá]lida)|incorrect|invalid|bloquead|locked|demasiados intentos", re.I)


class ErrorModem(Exception):
    """Fallo con mensaje para el técnico."""


class ClaveIncorrecta(ErrorModem):
    pass


class SesionModem:
    """Un navegador oculto que sale por el proxy de un adaptador."""

    def __init__(self, pw: Playwright, cfg: Config, puerto_proxy: int, etiqueta: str, carpeta: Path,
                 evento=None, captura=None):
        self.evento = evento or (lambda m, n="info": None)
        self.captura = captura
        self._vista: asyncio.Task | None = None
        self.pw = pw
        self.cfg = cfg
        self.puerto_proxy = puerto_proxy
        self.etiqueta = etiqueta
        self.carpeta = carpeta
        self.browser: Browser | None = None
        self.ctx: BrowserContext | None = None
        self.page: Page | None = None
        self.har: Path | None = None

    async def abrir(self, grabar_har: bool) -> None:
        args = [
            f"--proxy-server=http://127.0.0.1:{self.puerto_proxy}",
            "--proxy-bypass-list=<-loopback>",
            "--no-first-run", "--no-default-browser-check",
            "--disable-background-networking", "--disable-component-update",
            "--disable-sync", "--disable-features=Translate,OptimizationHints,MediaRouter",
        ]
        opciones = {"headless": not self.cfg.visible, "args": args}
        nav = self.cfg.navegador
        if nav in ("msedge", "chrome"):
            opciones["channel"] = nav
        elif nav and nav != "chromium":
            opciones["executable_path"] = nav
        self.browser = await self.pw.chromium.launch(**opciones)
        ctx_op = {"ignore_https_errors": True, "locale": "es-ES", "viewport": {"width": 1366, "height": 900}}
        if grabar_har:
            self.carpeta.mkdir(parents=True, exist_ok=True)
            self.har = self.carpeta / f"{time.strftime('%Y%m%d-%H%M%S')}_{self.etiqueta}.har"
            ctx_op.update(record_har_path=str(self.har), record_har_content="omit")
        self.ctx = await self.browser.new_context(**ctx_op)
        self.ctx.set_default_timeout(20000)
        self.page = await self.ctx.new_page()

        def dialogo(d):
            self.evento(f"Diálogo del navegador aceptado: {d.message[:120]}")
            asyncio.ensure_future(d.accept())

        self.page.on("dialog", dialogo)
        self.page.on("requestfinished", lambda r: asyncio.ensure_future(self._red_ok(r)))
        self.page.on("requestfailed", self._red_fallo)
        if self.captura:
            self._vista = asyncio.ensure_future(self._previsualizar())

    async def _red_ok(self, req) -> None:
        """Registra las peticiones que cambian algo (POST/PUT) y los errores HTTP."""
        try:
            resp = await req.response()
            estado = resp.status if resp else 0
            if req.method != "GET" or estado >= 400:
                ruta = req.url.split("://", 1)[-1].split("/", 1)[-1]
                if "json-req" in ruta and estado < 400:
                    return   # el panel del 5670 hace decenas por segundo: solo ensucian el registro
                tam = len(req.post_data_buffer or b"") if req.method != "GET" else 0
                extra = f" · {tam / 1048576:.1f} MB" if tam > 1048576 else ""
                self.evento(f"Red: {req.method} /{ruta[:60]} → {estado}{extra}",
                            "warn" if estado >= 400 else "info")
        except Exception:
            pass

    def _red_fallo(self, req) -> None:
        ruta = req.url.split("://", 1)[-1].split("/", 1)[-1]
        if "upload" in ruta and "ABORTED" in str(req.failure):
            # el 5670 corta la conexión de la subida al empezar a grabar: es lo esperado
            self.evento("Subida: el módem cerró la conexión al empezar a grabar (normal)")
        elif req.method != "GET" or "cgi" in ruta:
            self.evento(f"Red: {req.method} /{ruta[:60]} falló ({req.failure})", "warn")

    async def _previsualizar(self) -> None:
        """Vista previa en vivo: una captura JPEG cada ~1.5 s mientras el navegador está abierto."""
        while self.page is not None:
            try:
                jpg = await self.page.screenshot(type="jpeg", quality=55, timeout=4000)
                self.captura(jpg)
            except asyncio.CancelledError:
                raise
            except Exception:
                pass
            await asyncio.sleep(1.5)

    async def cerrar(self) -> None:
        if self._vista:
            self._vista.cancel()
            self._vista = None
            if self.page is not None and self.captura:
                try:   # última imagen antes de cerrar
                    self.captura(await self.page.screenshot(type="jpeg", quality=55, timeout=3000))
                except Exception:
                    pass
        for paso in (self.ctx, self.browser):
            if paso is None:
                continue
            try:
                await asyncio.wait_for(paso.close(), 30)
            except Exception:
                pass
        self.ctx = self.browser = self.page = None

    # ---------- pasos ----------
    async def login(self, clave: str) -> None:
        p = self.page
        await p.goto(self.cfg.base_url + RUTA_LOGIN, wait_until="domcontentloaded", timeout=45000)
        campo_clave = p.locator("input[type=password]:visible").first
        limite = time.monotonic() + 45
        while not await campo_clave.count():
            # si el módem ya tenía la sesión abierta, la GUI salta del login al inicio
            if time.monotonic() > limite:
                raise ErrorModem("No apareció la página de login del módem")
            if "login" not in p.url.lower() and len((await self._texto()).strip()) > 15:
                self.evento("El panel ya tenía la sesión abierta")
                return
            await asyncio.sleep(0.5)
        usuario = p.locator("input:visible:not([type=password]):not([type=hidden])"
                            ":not([type=checkbox]):not([type=radio]):not([type=file])").first
        if await usuario.count():
            await usuario.fill(self.cfg.usuario)
        await campo_clave.fill(clave)
        boton = p.get_by_role("button", name=RE_BOTON_LOGIN)
        if not await boton.count():
            boton = p.locator("button, input[type=submit], input[type=button], a").filter(has_text=RE_BOTON_LOGIN)
        if await boton.count():
            await boton.first.click()
        else:
            await campo_clave.press("Enter")

        limite = time.monotonic() + 25
        while time.monotonic() < limite:
            await asyncio.sleep(0.5)
            if "login" not in p.url.lower() and not await p.locator("input[type=password]:visible").count():
                return
            texto = await self._texto()
            if RE_ERROR_LOGIN.search(texto):
                raise ClaveIncorrecta("El módem rechazó la contraseña")
        raise ClaveIncorrecta("El login no avanzó (contraseña incorrecta o panel bloqueado)")

    async def version(self) -> str:
        p = self.page
        if "firmware-update" not in p.url:
            await p.goto(self.cfg.base_url + RUTA_FIRMWARE, wait_until="domcontentloaded")
        limite = time.monotonic() + 30
        while time.monotonic() < limite:
            m = RE_VERSION.search(await self._texto())
            if m:
                return m.group(1)
            await asyncio.sleep(0.5)
        raise ErrorModem("No encontré 'Versión de firmware' en la página de actualización")

    async def subir_firmware(self, ruta: str) -> None:
        p = self.page
        archivo = p.locator("input[type=file]").first
        await archivo.wait_for(state="attached", timeout=20000)
        await archivo.set_input_files(ruta)
        self.evento(f"Archivo elegido: {Path(ruta).name}")
        await asyncio.sleep(0.5)
        boton = p.get_by_role("button", name=RE_BOTON_ACTUALIZAR)
        if not await boton.count():
            boton = p.locator("button, input[type=submit], input[type=button], a").filter(has_text=RE_BOTON_ACTUALIZAR)
        if not await boton.count():
            raise ErrorModem("No encontré el botón 'Actualización'")
        await boton.first.click()
        self.evento("Clic en 'Actualización'")

        # Tras "Actualización" el módem pregunta "Su gateway se actualizará…  [No] [Sí]".
        # Sin pulsar "Sí" no sube nada y el módem nunca se reinicia.
        limite = time.monotonic() + self.cfg.t("subida_max_s")
        confirmado = False
        while time.monotonic() < limite:
            await asyncio.sleep(0.5)
            try:
                texto = await self._texto()
            except Exception:
                if confirmado:
                    return   # la página cayó tras confirmar: el módem ya se está reiniciando
                raise ErrorModem("La página dejó de responder antes de confirmar la actualización")
            if not confirmado and RE_CONFIRMACION.search(texto):
                si = p.get_by_role("button", name=RE_BOTON_CONFIRMAR)
                if not await si.count():
                    si = p.locator("button, input[type=button], input[type=submit], a").filter(has_text=RE_BOTON_CONFIRMAR)
                visibles = [b for b in await si.all() if await b.is_visible()]
                if visibles:
                    await visibles[-1].click()
                    confirmado = True
                    self.evento("Confirmación 'Su gateway se actualizará…' → clic en 'Sí'")
                    continue
            if RE_REINICIANDO.search(texto):
                if not confirmado:
                    self.evento("Apareció la espera sin pedir confirmación", "warn")
                return
        raise ErrorModem("Tras pulsar 'Actualización' no apareció la confirmación ni 'Espere mientras se reinicia'"
                         if not confirmado else "Confirmé con 'Sí' pero no apareció 'Espere mientras se reinicia'")

    async def diagnostico(self, motivo: str) -> Path | None:
        """Guarda captura y HTML de la página actual."""
        if not self.page:
            return None
        destino = self.carpeta / "diagnostico" / f"{time.strftime('%Y%m%d-%H%M%S')}_{self.etiqueta}"
        try:
            destino.mkdir(parents=True, exist_ok=True)
            (destino / "motivo.txt").write_text(f"{motivo}\nURL: {self.page.url}\n", encoding="utf-8")
            await self.page.screenshot(path=str(destino / "pantalla.png"), full_page=True, timeout=10000)
            (destino / "pagina.html").write_text(await self.page.content(), encoding="utf-8")
        except Exception as e:  # el diagnóstico nunca debe tapar el error original
            log.warning("diagnóstico incompleto: %s", e)
        return destino

    async def _texto(self) -> str:
        return await self.page.evaluate("() => document.body ? document.body.innerText : ''")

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
RE_REINICIANDO = re.compile(r"espere mientras se reinicia|se reinicia|reiniciando|rebooting|please wait", re.I)
RE_ERROR_LOGIN = re.compile(r"contrase[nñ]a (incorrecta|inv[aá]lida)|incorrect|invalid|bloquead|locked|demasiados intentos", re.I)


class ErrorModem(Exception):
    """Fallo con mensaje para el técnico."""


class ClaveIncorrecta(ErrorModem):
    pass


class SesionModem:
    """Un navegador oculto que sale por el proxy de un adaptador."""

    def __init__(self, pw: Playwright, cfg: Config, puerto_proxy: int, etiqueta: str, carpeta: Path):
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
        self.page.on("dialog", lambda d: asyncio.ensure_future(d.accept()))

    async def cerrar(self) -> None:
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
        await campo_clave.wait_for(state="visible", timeout=45000)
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
        await asyncio.sleep(0.5)
        boton = p.get_by_role("button", name=RE_BOTON_ACTUALIZAR)
        if not await boton.count():
            boton = p.locator("button, input[type=submit], input[type=button], a").filter(has_text=RE_BOTON_ACTUALIZAR)
        if not await boton.count():
            raise ErrorModem("No encontré el botón 'Actualización'")
        await boton.first.click()

        # Algunas versiones piden confirmar en un modal propio (no un alert del navegador)
        limite = time.monotonic() + self.cfg.t("subida_max_s")
        confirmado = False
        while time.monotonic() < limite:
            await asyncio.sleep(0.5)
            try:
                texto = await self._texto()
            except Exception:
                return   # la página cayó: el módem ya se está reiniciando
            if RE_REINICIANDO.search(texto):
                return
            if not confirmado:
                conf = p.get_by_role("button", name=RE_BOTON_CONFIRMAR)
                if await conf.count() and await conf.first.is_visible():
                    await conf.first.click()
                    confirmado = True
        raise ErrorModem("Tras pulsar 'Actualización' no apareció 'Espere mientras se reinicia'")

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

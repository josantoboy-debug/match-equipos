"""Lee las contraseñas escaneadas en Portapapeles (Apps Script + login de operador de Supabase).

Solo lectura: el agente nunca guarda, fija ni borra entradas.
"""
from __future__ import annotations

import json
import logging
import time
from datetime import datetime
from email.utils import parsedate_to_datetime
from pathlib import Path

import aiohttp

log = logging.getLogger("portapapeles")


class ErrorPortapapeles(Exception):
    pass


class Portapapeles:
    SESION_H = 7.5   # Supabase da 8 h; se guarda un poco menos

    def __init__(self, conf: dict, archivo_sesion: Path | None = None):
        self.conf = conf
        self.token: str | None = None
        self.operador: dict | None = None
        self.sesion_http: aiohttp.ClientSession | None = None
        self.desfase = 0.0          # reloj del servidor - reloj de la PC (s), por la cabecera Date
        self.archivo_sesion = archivo_sesion
        self._cargar_sesion()

    # La sesión se guarda en registros/ para no tener que volver a entrar al reiniciar el agente
    def _cargar_sesion(self) -> None:
        try:
            d = json.loads(self.archivo_sesion.read_text(encoding="utf-8"))
            if d.get("app") == self.conf.get("app") and float(d["expira"]) > time.time():
                self.token, self.operador = str(d["token"]), dict(d["operador"])
                log.info("Sesión de Portapapeles recuperada (%s)", self.operador.get("name"))
        except (OSError, AttributeError, ValueError, KeyError, TypeError):
            pass

    def _guardar_sesion(self) -> None:
        if not self.archivo_sesion:
            return
        try:
            if self.token:
                self.archivo_sesion.parent.mkdir(parents=True, exist_ok=True)
                self.archivo_sesion.write_text(json.dumps({
                    "token": self.token, "operador": self.operador, "app": self.conf.get("app"),
                    "expira": time.time() + self.SESION_H * 3600}), encoding="utf-8")
            else:
                self.archivo_sesion.unlink(missing_ok=True)
        except OSError:
            log.warning("No se pudo guardar la sesión de Portapapeles", exc_info=True)

    @property
    def configurado(self) -> bool:
        return bool(self.conf.get("api_url") and self.conf.get("supabase_url") and self.conf.get("supabase_key"))

    @property
    def conectado(self) -> bool:
        return bool(self.token)

    async def _http(self) -> aiohttp.ClientSession:
        if self.sesion_http is None or self.sesion_http.closed:
            self.sesion_http = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=45))
        return self.sesion_http

    async def cerrar(self) -> None:
        if self.sesion_http:
            await self.sesion_http.close()

    async def _rpc(self, funcion: str, cuerpo: dict) -> dict:
        s = await self._http()
        url = self.conf["supabase_url"].rstrip("/") + "/rest/v1/rpc/" + funcion
        try:
            async with s.post(url, json=cuerpo, headers={"apikey": self.conf["supabase_key"]}) as r:
                if r.status != 200:
                    raise ErrorPortapapeles(f"Supabase respondió {r.status}")
                return await r.json(content_type=None)
        except aiohttp.ClientError as e:
            raise ErrorPortapapeles(f"Sin conexión con Supabase: {e}") from e

    async def operadores(self) -> list[dict]:
        r = await self._rpc("core_list_operators_service", {"p_app_name": self.conf["app"]})
        if not r.get("ok") or not isinstance(r.get("operators"), list):
            raise ErrorPortapapeles("No se pudo cargar la lista de operadores")
        return [{"id": str(o["id"]), "name": str(o.get("name") or "Operador")}
                for o in r["operators"] if o and o.get("id") and o.get("active") is not False]

    async def entrar(self, operador_id: str, pin: str) -> dict:
        r = await self._rpc("core_operator_login_service", {
            "p_operator_id": operador_id, "p_pin": pin, "p_app_name": self.conf["app"],
            "p_device_info": {"app": "firmware-agente", "platform": "windows"},
        })
        if not r.get("ok") or not r.get("token"):
            raise ErrorPortapapeles("Operador o PIN incorrecto")
        self.token = r["token"]
        self.operador = {"id": str(r["operator"]["id"]), "name": str(r["operator"].get("name") or "")}
        self._guardar_sesion()
        return self.operador

    def salir(self) -> None:
        self.token = None
        self.operador = None
        self._guardar_sesion()

    async def listar(self) -> list[dict]:
        """Entradas del operador: [{id, fecha, texto, ...}] (la más reciente primero, tras las fijadas)."""
        if not self.token:
            raise ErrorPortapapeles("Portapapeles sin sesión")
        s = await self._http()
        cuerpo = json.dumps({"accion": "listar", "token": self.token})
        try:
            async with s.post(self.conf["api_url"], data=cuerpo,
                              headers={"Content-Type": "text/plain;charset=utf-8"}) as r:
                if r.status != 200:
                    raise ErrorPortapapeles(f"Portapapeles respondió {r.status}")
                self._medir_desfase(r.headers.get("Date"))
                datos = await r.json(content_type=None)
        except (aiohttp.ClientError, TimeoutError, json.JSONDecodeError) as e:
            raise ErrorPortapapeles(f"Sin conexión con Portapapeles: {e}") from e
        if not datos.get("ok"):
            if datos.get("code") == "SESION":
                self.salir()
                raise ErrorPortapapeles("La sesión de Portapapeles caducó; vuelve a entrar")
            raise ErrorPortapapeles(datos.get("error") or "Error de Portapapeles")
        return list(datos.get("items") or [])

    def _medir_desfase(self, cabecera: str | None) -> None:
        """Las fechas de las entradas las pone Google; se compara con su reloj, no con el de la PC."""
        try:
            medido = parsedate_to_datetime(cabecera).timestamp() - time.time()
        except (TypeError, ValueError):
            return
        if abs(medido - self.desfase) > 1.5:
            if abs(medido) > 3:
                log.warning("Reloj de la PC desfasado %+.0f s respecto a Google", -medido)
            self.desfase = medido


def clave_de(texto: str) -> str:
    """La clave admin es la primera línea no vacía de la entrada (el escáner guarda solo esa)."""
    for linea in str(texto).splitlines():
        linea = linea.strip()
        if linea:
            return linea
    return ""


def mas_reciente(items: list[dict]) -> dict | None:
    def fecha(it):
        try:
            return datetime.fromisoformat(str(it.get("fecha", "")).replace("Z", "+00:00"))
        except ValueError:
            return datetime.min.replace(tzinfo=None)
    validos = [it for it in items if clave_de(it.get("texto", ""))]
    if not validos:
        return None
    try:
        return max(validos, key=fecha)
    except TypeError:   # mezcla de fechas con y sin zona: se usa el orden del servidor
        return validos[0]

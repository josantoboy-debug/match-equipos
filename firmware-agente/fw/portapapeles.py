"""Lee las contraseñas escaneadas en Portapapeles (Apps Script + login de operador de Supabase).

Solo lectura: el agente nunca guarda, fija ni borra entradas.
"""
from __future__ import annotations

import json
import logging
from datetime import datetime

import aiohttp

log = logging.getLogger("portapapeles")


class ErrorPortapapeles(Exception):
    pass


class Portapapeles:
    def __init__(self, conf: dict):
        self.conf = conf
        self.token: str | None = None
        self.operador: dict | None = None
        self.sesion_http: aiohttp.ClientSession | None = None

    @property
    def configurado(self) -> bool:
        return bool(self.conf.get("api_url") and self.conf.get("supabase_url") and self.conf.get("supabase_key"))

    @property
    def conectado(self) -> bool:
        return bool(self.token)

    async def _http(self) -> aiohttp.ClientSession:
        if self.sesion_http is None or self.sesion_http.closed:
            self.sesion_http = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=20))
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
        return self.operador

    def salir(self) -> None:
        self.token = None
        self.operador = None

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
                datos = await r.json(content_type=None)
        except (aiohttp.ClientError, json.JSONDecodeError) as e:
            raise ErrorPortapapeles(f"Sin conexión con Portapapeles: {e}") from e
        if not datos.get("ok"):
            if datos.get("code") == "SESION":
                self.salir()
                raise ErrorPortapapeles("La sesión de Portapapeles caducó; vuelve a entrar")
            raise ErrorPortapapeles(datos.get("error") or "Error de Portapapeles")
        return list(datos.get("items") or [])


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

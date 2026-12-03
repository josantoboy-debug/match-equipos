"""Descubre los adaptadores de red conectados a módems y comprueba el enlace de cada uno.

Todos los módems responden en la misma IP (192.168.60.1). Para hablar con uno concreto,
cada conexión sale "atada" a la IP local del adaptador donde está ese módem
(Windows usa el modelo de host fuerte: una conexión con IP de origen fija sale por
la interfaz que tiene esa IP).
"""
from __future__ import annotations

import asyncio
import re
import socket
import ssl
import subprocess
import sys
from dataclasses import dataclass

import psutil

from .config import Config


@dataclass(frozen=True)
class Adaptador:
    nombre: str      # nombre de la interfaz en Windows ("Ethernet 3") o el dado en config
    ip: str          # IP local del adaptador (origen de las conexiones)


def descubrir(cfg: Config) -> list[Adaptador]:
    """Adaptadores fijos de config, o todos los que tengan una IP de la subred del módem."""
    if cfg.adaptadores:
        return [Adaptador(str(a["nombre"]), str(a["ip"])) for a in cfg.adaptadores]
    encontrados = []
    for nombre, direcciones in psutil.net_if_addrs().items():
        for d in direcciones:
            if d.family == socket.AF_INET and d.address.startswith(cfg.subred) and d.address != cfg.modem_host:
                encontrados.append(Adaptador(nombre, d.address))
    # Dos adaptadores con la misma IP no se pueden distinguir: se descartan y se avisa.
    por_ip: dict[str, list[Adaptador]] = {}
    for a in encontrados:
        por_ip.setdefault(a.ip, []).append(a)
    return sorted((v[0] for v in por_ip.values() if len(v) == 1), key=lambda a: a.nombre)


def ips_duplicadas(cfg: Config) -> list[str]:
    vistos: dict[str, int] = {}
    for direcciones in psutil.net_if_addrs().values():
        for d in direcciones:
            if d.family == socket.AF_INET and d.address.startswith(cfg.subred):
                vistos[d.address] = vistos.get(d.address, 0) + 1
    return sorted(ip for ip, n in vistos.items() if n > 1)


async def web_responde(cfg: Config, ip_origen: str, timeout: float = 2.5) -> bool:
    """True si la web del módem contesta algo (cualquier HTTP) por ese adaptador."""
    contexto = None
    if cfg.modem_esquema == "https":
        contexto = ssl.create_default_context()
        contexto.check_hostname = False
        contexto.verify_mode = ssl.CERT_NONE   # el módem usa un certificado autofirmado
    try:
        lector, escritor = await asyncio.wait_for(
            asyncio.open_connection(cfg.modem_host, cfg.modem_puerto, ssl=contexto,
                                    local_addr=(ip_origen, 0),
                                    server_hostname=cfg.modem_host if contexto else None),
            timeout)
    except (OSError, asyncio.TimeoutError, ssl.SSLError):
        return False
    try:
        escritor.write(f"HEAD /2.0/gui/ HTTP/1.1\r\nHost: {cfg.modem_host}\r\nConnection: close\r\n\r\n".encode())
        await escritor.drain()
        linea = await asyncio.wait_for(lector.readline(), timeout)
        return linea.startswith(b"HTTP/")
    except (OSError, asyncio.TimeoutError, ssl.SSLError):
        return False
    finally:
        escritor.close()
        try:
            await asyncio.wait_for(escritor.wait_closed(), 1)
        except Exception:
            pass


_MAC = re.compile(r"([0-9a-f]{2}(?:[-:][0-9a-f]{2}){5})", re.I)


async def mac_del_modem(cfg: Config, ip_origen: str) -> str | None:
    """MAC del módem vista desde ese adaptador (tabla ARP de Windows). Sirve para saber
    si en el puerto hay otro módem. None si no se puede leer (no es un error)."""
    if sys.platform != "win32":
        return None
    try:
        proc = await asyncio.create_subprocess_exec(
            "arp", "-a", "-N", ip_origen, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        salida, _ = await asyncio.wait_for(proc.communicate(), 5)
    except (OSError, asyncio.TimeoutError):
        return None
    for linea in salida.decode(errors="ignore").splitlines():
        partes = linea.split()
        if partes and partes[0] == cfg.modem_host:
            m = _MAC.search(linea)
            if m:
                return m.group(1).lower().replace(":", "-")
    return None


async def rutas_por_modem(cfg: Config) -> list[str]:
    """Puertas de enlace por defecto que apuntan a la subred de los módems (solo Windows).

    Si un adaptador tomó IP por DHCP del módem, Windows puede mandar Internet por ahí:
    el módem no tiene salida y Portapapeles se corta.
    """
    if sys.platform != "win32":
        return []
    try:
        proc = await asyncio.create_subprocess_exec(
            "route", "print", "-4", "0.0.0.0", stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        salida, _ = await asyncio.wait_for(proc.communicate(), 5)
    except (OSError, asyncio.TimeoutError):
        return []
    malas = []
    for linea in salida.decode("latin-1", "replace").splitlines():
        c = linea.split()
        if len(c) >= 4 and c[0] == "0.0.0.0" and c[1] == "0.0.0.0" and c[2].startswith(cfg.subred):
            malas.append(c[3])
    return sorted(set(malas))

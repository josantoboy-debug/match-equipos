"""Proxy HTTP local, uno por adaptador.

El Chrome oculto de cada puerto navega a https://192.168.60.1 a través de su proxy;
el proxy abre la conexión real atada a la IP del adaptador, así cada navegador llega
a SU módem aunque todos tengan la misma IP. Solo deja pasar tráfico hacia el módem.
"""
from __future__ import annotations

import asyncio
import logging

log = logging.getLogger("proxy")


class ProxyAdaptador:
    def __init__(self, ip_origen: str, host_permitido: str, puertos_permitidos: set[int]):
        self.ip_origen = ip_origen
        self.host = host_permitido
        self.puertos = puertos_permitidos
        self.servidor: asyncio.base_events.Server | None = None
        self.puerto = 0
        self.enviados = 0     # bytes navegador → módem (sirve para ver si la subida del .gsdf llegó)

    async def iniciar(self) -> int:
        self.servidor = await asyncio.start_server(self._atender, "127.0.0.1", 0)
        self.puerto = self.servidor.sockets[0].getsockname()[1]
        return self.puerto

    async def cerrar(self) -> None:
        if self.servidor:
            self.servidor.close()
            await self.servidor.wait_closed()

    async def _atender(self, lector: asyncio.StreamReader, escritor: asyncio.StreamWriter) -> None:
        try:
            cabecera = await asyncio.wait_for(lector.readuntil(b"\r\n\r\n"), 30)
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError, OSError):
            escritor.close()
            return
        primera, _, resto = cabecera.partition(b"\r\n")
        try:
            metodo, destino, version = primera.decode("latin-1").split(" ", 2)
        except ValueError:
            await self._responder(escritor, 400)
            return

        if metodo.upper() == "CONNECT":
            host, _, puerto = destino.rpartition(":")
            if not self._permitido(host, puerto):
                await self._responder(escritor, 403)
                return
            remoto = await self._conectar(host, int(puerto))
            if remoto is None:
                await self._responder(escritor, 502)
                return
            escritor.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
            await escritor.drain()
            await self._tubo(lector, escritor, *remoto, contar=self._contar)
            return

        # HTTP plano con URI absoluta (p. ej. una redirección http:// del módem)
        if not destino.startswith("http://"):
            await self._responder(escritor, 400)
            return
        sin_esquema = destino[len("http://"):]
        hostport, _, ruta = sin_esquema.partition("/")
        host, _, puerto = hostport.partition(":")
        puerto = puerto or "80"
        if not self._permitido(host, puerto):
            await self._responder(escritor, 403)
            return
        remoto = await self._conectar(host, int(puerto))
        if remoto is None:
            await self._responder(escritor, 502)
            return
        r_lector, r_escritor = remoto
        lineas = [l for l in resto.split(b"\r\n") if l and not l.lower().startswith(b"proxy-")]
        r_escritor.write(f"{metodo} /{ruta} {version}\r\n".encode("latin-1") + b"\r\n".join(lineas) + b"\r\n\r\n")
        await self._tubo(lector, escritor, r_lector, r_escritor, contar=self._contar)

    def _contar(self, n: int) -> None:
        self.enviados += n

    def _permitido(self, host: str, puerto: str) -> bool:
        return host.strip("[]") == self.host and puerto.isdigit() and int(puerto) in self.puertos

    async def _conectar(self, host: str, puerto: int):
        try:
            return await asyncio.wait_for(
                asyncio.open_connection(host, puerto, local_addr=(self.ip_origen, 0)), 8)
        except (OSError, asyncio.TimeoutError) as e:
            log.debug("sin conexión %s:%s desde %s: %s", host, puerto, self.ip_origen, e)
            return None

    @staticmethod
    async def _responder(escritor: asyncio.StreamWriter, codigo: int) -> None:
        try:
            escritor.write(f"HTTP/1.1 {codigo} Proxy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
            await escritor.drain()
        except OSError:
            pass
        escritor.close()

    @staticmethod
    async def _tubo(l1, e1, l2, e2, contar=None) -> None:
        async def copiar(origen: asyncio.StreamReader, destino: asyncio.StreamWriter, cuenta=None):
            try:
                while True:
                    datos = await origen.read(65536)
                    if not datos:
                        break
                    if cuenta:
                        cuenta(len(datos))
                    destino.write(datos)
                    await destino.drain()
            except (OSError, asyncio.IncompleteReadError):
                pass
            finally:
                try:
                    destino.close()
                except OSError:
                    pass

        await asyncio.gather(copiar(l1, e2, contar), copiar(l2, e1))

"""Máquina de estados por puerto y turno de escaneo.

Cada adaptador USB-LAN es un "puerto" con su propio ciclo:

  SIN_ENLACE → ESPERANDO_CLAVE → INICIANDO_SESION → LEYENDO_VERSION → SUBIENDO
             → REINICIANDO → VERIFICANDO → LISTO_OK / LISTO_FALLO / SIN_VERIFICAR
  (o LISTO_YA si ya tenía la versión, CLAVE_INCORRECTA si el módem rechaza la clave, ERROR)

Turno de escaneo: solo el puerto que va primero en la cola toma la siguiente entrada
nueva de Portapapeles; así una clave nunca va a otro módem. Un puerto nunca reintenta
con una clave ya usada: tras un rechazo espera un escaneo nuevo o una clave manual.
"""
from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

import psutil
from playwright.async_api import async_playwright

from . import puertos as red
from .config import Config
from .modem import ClaveIncorrecta, ErrorModem, SesionModem
from .portapapeles import ErrorPortapapeles, Portapapeles, clave_de, mas_reciente
from .proxy import ProxyAdaptador
from .registro import Registro

log = logging.getLogger("orquestador")

ETIQUETAS = {
    "SIN_ENLACE": "Conecta un módem",
    "ESPERANDO_CLAVE": "Esperando contraseña",
    "CLAVE_INCORRECTA": "Contraseña rechazada",
    "ESPERANDO_WEB": "Módem encendiendo",
    "INICIANDO_SESION": "Entrando al panel",
    "LEYENDO_VERSION": "Leyendo versión",
    "SUBIENDO": "Subiendo firmware",
    "REINICIANDO": "Reiniciando (no desconectar)",
    "VERIFICANDO": "Verificando versión",
    "LISTO_OK": "Actualizado",
    "LISTO_YA": "Ya estaba actualizado",
    "LISTO_FALLO": "No se actualizó",
    "SIN_VERIFICAR": "Subido, sin verificar",
    "ERROR": "Error",
}
FINALES = {"LISTO_OK", "LISTO_YA", "LISTO_FALLO", "SIN_VERIFICAR", "ERROR"}


class Desconectado(Exception):
    pass


@dataclass
class Puerto:
    adaptador: red.Adaptador
    estado: str = "SIN_ENLACE"
    detalle: str = ""
    clave: str | None = None
    clave_origen: str = ""
    clave_id: str | None = None
    clave_manual: str | None = None
    mac: str | None = None
    version_antes: str = ""
    version_despues: str = ""
    inicio: float | None = None
    cambio: float = field(default_factory=time.time)
    intentos: int = 0
    marca: set | None = None          # ids de Portapapeles que ya existían cuando el puerto quedó libre
    libre_desde: float = field(default_factory=time.time)
    reintentar: bool = False
    web_ok: bool = False
    pasos: list = field(default_factory=list)
    proxy: ProxyAdaptador | None = None
    diagnostico: str = ""
    eventos: deque = field(default_factory=lambda: deque(maxlen=80))
    oyente: object = None              # función que recibe cada evento (registro global)
    vista: bytes | None = None         # última captura del navegador oculto (JPEG)
    vista_t: float = 0.0

    def evento(self, mensaje: str, nivel: str = "info") -> None:
        """Registro de eventos visible en el panel (y en agente.log)."""
        e = {"t": time.time(), "puerto": self.adaptador.nombre, "m": mensaje, "n": nivel}
        self.eventos.append(e)
        if self.oyente:
            self.oyente(e)
        log.log(logging.WARNING if nivel in ("warn", "error") else logging.INFO,
                "[%s] %s", self.adaptador.nombre, mensaje)

    def poner(self, estado: str, detalle: str = "") -> None:
        if estado == self.estado and detalle == self.detalle:
            return
        if estado != self.estado:
            self.pasos.append({"t": time.time(), "estado": estado})
            self.pasos = self.pasos[-20:]
            self.cambio = time.time()
        self.estado = estado
        self.detalle = detalle
        nivel = "ok" if estado in ("LISTO_OK", "LISTO_YA") else (
            "error" if estado in ("ERROR", "LISTO_FALLO", "CLAVE_INCORRECTA") else (
                "warn" if estado == "SIN_VERIFICAR" else "info"))
        self.evento(ETIQUETAS.get(estado, estado) + (f": {detalle}" if detalle else ""), nivel)

    def nuevo_ciclo(self) -> None:
        self.clave = self.clave_manual = self.clave_id = None
        self.clave_origen = self.version_antes = self.version_despues = self.diagnostico = ""
        self.mac = None
        self.inicio = None
        self.intentos = 0
        self.reintentar = False
        self.pasos = []


class Orquestador:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.puertos: dict[str, Puerto] = {}
        self.cola: list[str] = []                    # puertos esperando clave, en orden de llegada
        self.ids_usados: set[str] = set()
        self.pp = Portapapeles(cfg.portapapeles, Path(cfg.carpeta_registros) / "sesion-portapapeles.json")
        self.pp_error = ""
        self.pp_fallos = 0
        self.pp_items: list[dict] = []               # últimas entradas leídas (para el panel)
        self.pp_items_t = 0.0
        self.pp_uso: dict[str, str] = {}             # id de entrada → puerto donde se usó
        self._pp_ya = asyncio.Event()
        self.registro = Registro(Path(cfg.carpeta_registros))
        self.avisos: list[str] = []
        self._tareas: list[asyncio.Task] = []
        self._pw = None
        self._har_grabados = 0
        self._cerrando = False
        self.eventos: deque = deque(maxlen=400)

    def evento_global(self, mensaje: str, nivel: str = "info") -> None:
        self.eventos.append({"t": time.time(), "puerto": "Agente", "m": mensaje, "n": nivel})
        log.log(logging.WARNING if nivel in ("warn", "error") else logging.INFO, "%s", mensaje)

    # ---------- ciclo de vida ----------
    async def iniciar(self) -> None:
        self._pw = await async_playwright().start()
        self._tareas.append(asyncio.create_task(self._vigilar_adaptadores()))
        self._tareas.append(asyncio.create_task(self._sondear_portapapeles()))

    async def detener(self) -> None:
        self._cerrando = True
        for t in self._tareas:
            t.cancel()
        await asyncio.gather(*self._tareas, return_exceptions=True)
        for p in self.puertos.values():
            if p.proxy:
                await p.proxy.cerrar()
        await self.pp.cerrar()
        if self._pw:
            await self._pw.stop()

    async def _vigilar_adaptadores(self) -> None:
        vuelta, rutas = 0, []
        while True:
            vuelta += 1
            try:
                for a in red.descubrir(self.cfg):
                    if a.nombre not in self.puertos:
                        p = Puerto(a)
                        p.oyente = self.eventos.append
                        p.proxy = ProxyAdaptador(a.ip, self.cfg.modem_host, {self.cfg.modem_puerto, 80})
                        await p.proxy.iniciar()
                        self.puertos[a.nombre] = p
                        self._tareas.append(asyncio.create_task(self._ciclo_puerto(p)))
                        log.info("Adaptador nuevo: %s (%s), proxy 127.0.0.1:%s", a.nombre, a.ip, p.proxy.puerto)
                dup = [] if self.cfg.adaptadores else red.ips_duplicadas(self.cfg)
                avisos = [f"Hay adaptadores con la misma IP ({', '.join(dup)}): ponles IP fija con "
                          "configurar-adaptadores.ps1"] if dup else []
                if vuelta % 6 == 1:
                    rutas = await red.rutas_por_modem(self.cfg)
                if rutas:
                    avisos.append(f"Internet puede estar saliendo por un módem (puerta de enlace en {', '.join(rutas)}). "
                                  "Portapapeles se cortará: ejecuta configurar-adaptadores.ps1 en ese adaptador")
                self.avisos = avisos
            except Exception:
                log.exception("Error buscando adaptadores")
            await asyncio.sleep(5)

    # ---------- Portapapeles ----------
    async def _sondear_portapapeles(self) -> None:
        espera = 0.0
        while True:
            # sin errores: cada intervalo_s; con errores: 5, 10, 20, 30 s para no saturar el servidor
            # (el celular guarda en el mismo servidor y compite con estas consultas)
            try:
                await asyncio.wait_for(self._pp_ya.wait(),
                                       max(float(self.cfg.portapapeles.get("intervalo_s", 5)), espera))
            except asyncio.TimeoutError:
                pass
            forzado = self._pp_ya.is_set()
            self._pp_ya.clear()
            if not self.pp.conectado:
                continue
            # con un módem esperando clave: cada intervalo_s; si no, el historial cada 30 s
            # (Apps Script usa un candado global: consultar sin parar bloquea los guardados del celular)
            if not self.cola and not forzado and time.time() - self.pp_items_t < 30:
                continue
            libres = [p for p in self.puertos.values() if p.marca is None]
            try:
                items = await self.pp.listar()
            except ErrorPortapapeles as e:
                self.pp_fallos += 1
                espera = min(15.0, 5.0 * self.pp_fallos)
                log.warning("Portapapeles (fallo %d seguido): %s", self.pp_fallos, e)
                if self.pp_fallos >= 3 or not self.pp.conectado:
                    if not self.pp_error:
                        self.evento_global(f"Portapapeles no responde: {e}", "warn")
                    self.pp_error = f"{e} · reintento en {espera:.0f} s"
                continue
            if self.pp_fallos >= 3:
                self.evento_global(f"Portapapeles vuelve a responder tras {self.pp_fallos} fallos")
            self.pp_fallos, espera, self.pp_error = 0, 0.0, ""
            self.pp_items, self.pp_items_t = items, time.time()
            for p in libres:
                # lo escaneado ANTES de que el puerto quedara libre no es para este módem
                # (las fechas son del reloj de Google: se corrige el desfase de la PC)
                p.marca = {str(it.get("id")) for it in items
                           if not _posterior(it, p.libre_desde + self.pp.desfase)}
                viejas = [it for it in items if str(it.get("id")) in p.marca
                          and _posterior(it, p.libre_desde + self.pp.desfase - 120)]
                if viejas and p.adaptador.nombre in self.cola:
                    p.evento("Hay un escaneo de antes de conectar este módem: no se usa. Escanea de nuevo", "warn")
            if not self.cola:
                continue
            cabeza = self.puertos[self.cola[0]]
            if cabeza.clave or cabeza.marca is None:
                continue
            nuevas = [it for it in items
                      if str(it.get("id")) not in cabeza.marca and str(it.get("id")) not in self.ids_usados]
            elegida = mas_reciente(nuevas)
            if elegida:
                # la más reciente gana; las anteriores sin usar se descartan para que no lleguen a otro módem
                self.ids_usados.update(str(it.get("id")) for it in nuevas)
                cabeza.clave = clave_de(elegida.get("texto", ""))
                cabeza.clave_id = str(elegida.get("id"))
                cabeza.clave_origen = "portapapeles"
                self.pp_uso[cabeza.clave_id] = cabeza.adaptador.nombre
                cabeza.evento("Clave tomada de Portapapeles (escaneo nuevo)")

    def marcar_libre(self, p: Puerto) -> None:
        p.marca = None   # el sondeo tomará la foto de lo que ya existía
        p.libre_desde = time.time()

    # ---------- acciones desde la interfaz ----------
    def clave_manual(self, nombre: str, clave: str, id_entrada: str | None = None) -> None:
        p = self.puertos[nombre]
        if p.estado not in ("ESPERANDO_CLAVE", "CLAVE_INCORRECTA", "ESPERANDO_WEB"):
            raise ValueError("Ese puerto no está esperando contraseña")
        p.clave = clave.strip()
        if id_entrada:
            # elegida en el panel desde el historial de Portapapeles
            self.ids_usados.add(id_entrada)
            self.pp_uso[id_entrada] = nombre
            p.clave_origen, p.clave_id = "portapapeles (panel)", id_entrada
            p.evento("Clave elegida del historial de Portapapeles")
        else:
            p.clave_origen, p.clave_id = "manual", None
            p.evento("Clave escrita a mano")

    def actualizar_portapapeles(self) -> None:
        self._pp_ya.set()

    def pedir_reintento(self, nombre: str) -> None:
        self.puertos[nombre].reintentar = True
        self.puertos[nombre].evento("Reintento pedido desde el panel")

    # ---------- ciclo por puerto ----------
    def _enlace_fisico(self, p: Puerto) -> bool | None:
        stats = psutil.net_if_stats().get(p.adaptador.nombre)
        return None if stats is None else bool(stats.isup)

    async def _vivo(self, p: Puerto) -> bool:
        p.web_ok = await red.web_responde(self.cfg, p.adaptador.ip)
        return p.web_ok

    async def _esperar(self, p: Puerto, condicion, maximo: float, cada: float = 1.0) -> bool:
        limite = time.monotonic() + maximo
        while time.monotonic() < limite:
            if await condicion():
                return True
            await asyncio.sleep(cada)
        return False

    async def _ciclo_puerto(self, p: Puerto) -> None:
        self.marcar_libre(p)
        siguiente_con_enlace = False
        while not self._cerrando:
            try:
                siguiente_con_enlace = await self._un_modem(p, siguiente_con_enlace)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("[%s] fallo inesperado", p.adaptador.nombre)
                p.poner("ERROR", "Fallo inesperado del agente (ver agente.log)")
                await asyncio.sleep(3)
            finally:
                if p.adaptador.nombre in self.cola:
                    self.cola.remove(p.adaptador.nombre)

    async def _un_modem(self, p: Puerto, ya_conectado: bool) -> bool:
        """Atiende un módem de principio a fin. Devuelve True si al terminar ya hay otro conectado."""
        cfg = self.cfg
        if not ya_conectado:
            p.nuevo_ciclo()
            p.poner("SIN_ENLACE")
            # espera cable (enlace físico) o, si no se puede leer, que la web responda
            while True:
                fisico = self._enlace_fisico(p)
                if fisico or await self._vivo(p):
                    break
                await asyncio.sleep(1)
        p.inicio = p.inicio or time.time()

        # 1) Contraseña y web listas, en paralelo: se puede escanear mientras el módem enciende
        estable = 0.0
        caido_desde = None
        en_cola = False
        while True:
            vivo = await self._vivo(p)
            fisico = self._enlace_fisico(p)
            if not vivo and fisico is False:
                caido_desde = caido_desde or time.monotonic()
                if time.monotonic() - caido_desde > cfg.t("desconexion_s"):
                    self._fin_ciclo(p, "")
                    return False
            else:
                caido_desde = None
            estable = estable + 1 if vivo else 0
            if not p.clave and not en_cola:
                self.cola.append(p.adaptador.nombre)
                en_cola = True
            if p.clave and en_cola:
                self.cola.remove(p.adaptador.nombre)
                en_cola = False
            if p.clave and estable >= cfg.t("enlace_estable_s"):
                break
            if not p.clave:
                p.poner("CLAVE_INCORRECTA" if p.intentos else "ESPERANDO_CLAVE",
                        "Escanea otra vez la etiqueta o escribe la clave" if p.intentos else "")
            else:
                p.poner("ESPERANDO_WEB", "La web del módem aún no responde")
            await asyncio.sleep(1)

        # 2) Login + versión + subida (navegador abierto hasta que el módem cae)
        sesion = self._sesion(p)
        try:
            await sesion.abrir(grabar_har=self._grabar())
            p.poner("INICIANDO_SESION")
            try:
                await sesion.login(p.clave)
                p.evento("Login correcto en el panel del módem")
            except ClaveIncorrecta as e:
                p.intentos += 1
                if p.clave_id:
                    self.ids_usados.add(p.clave_id)
                p.clave = None
                p.clave_id = None
                p.poner("CLAVE_INCORRECTA", str(e))
                await sesion.cerrar()
                return True   # mismo módem: vuelve a esperar un escaneo nuevo o clave manual
            p.mac = await red.mac_del_modem(cfg, p.adaptador.ip)
            if p.mac:
                p.evento(f"MAC del módem: {p.mac}")
            p.poner("LEYENDO_VERSION")
            p.version_antes = await sesion.version()
            p.evento(f"Versión actual: {p.version_antes}")
            if cfg.version_objetivo.lower() in p.version_antes.lower():
                p.version_despues = p.version_antes
                p.poner("LISTO_YA", p.version_antes)
                self.registro.anotar(p, "ya_actualizado")
                await sesion.cerrar()
                return await self._esperar_retiro(p)
            p.poner("SUBIENDO", f"{Path(cfg.firmware).name} sobre {p.version_antes}")
            base = p.proxy.enviados
            await sesion.subir_firmware(cfg.firmware)
            p.evento(f"Apareció 'Espere mientras se reinicia' · enviados {_mb(p.proxy.enviados - base)}")
            p.poner("REINICIANDO", "Grabando firmware; no desconectes la corriente")
            cayo = await self._esperar_caida(p, base)
            if not cayo:
                destino = await sesion.diagnostico("No se detectó el reinicio")
                p.diagnostico = str(destino or "")
        except Exception as e:
            destino = await sesion.diagnostico(str(e))
            p.diagnostico = str(destino or "")
            await sesion.cerrar()
            p.poner("ERROR", str(e) if isinstance(e, ErrorModem) else f"Error del navegador: {e}")
            self.registro.anotar(p, "error")
            return await self._esperar_retiro(p)
        await sesion.cerrar()
        if not cayo:
            # Puede que se reiniciara sin que lo viéramos: se comprueba la versión antes de dar error
            p.poner("VERIFICANDO", "No detecté el reinicio; reviso la versión")
            p.version_despues, ultimo = await self._leer_version(p)
            if cfg.version_objetivo.lower() in p.version_despues.lower():
                p.poner("LISTO_OK", f"{p.version_antes} → {p.version_despues}")
                self.registro.anotar(p, "ok")
            else:
                sigue = f" (sigue en {p.version_despues})" if p.version_despues else (f" ({ultimo})" if ultimo else "")
                p.poner("ERROR", f"El módem no se reinició tras subir el firmware{sigue}")
                self.registro.anotar(p, "no_reinicio")
            return await self._esperar_retiro(p)
        p.evento("El módem dejó de responder: está reiniciando")

        # 3) Reinicio: esperar a que vuelva
        volvio = await self._esperar(p, lambda: self._estable(p, 3), cfg.t("reinicio_max_s"), 3)
        if volvio:
            p.evento(f"El módem volvió a responder tras {_mmss(time.time() - p.cambio)}")
        if not volvio:
            p.poner("SIN_VERIFICAR", "Subido; el módem no volvió a responder (¿se desconectó?)")
            self.registro.anotar(p, "sin_verificar")
            return await self._esperar_retiro(p)
        mac = await red.mac_del_modem(cfg, p.adaptador.ip)
        if p.mac and mac and mac != p.mac:
            p.poner("SIN_VERIFICAR", "Subido; se cambió el módem antes de verificar")
            self.registro.anotar(p, "sin_verificar")
            return True   # ya hay otro módem en este puerto

        # 4) Verificación
        p.poner("VERIFICANDO", "Esperando a que cargue el panel")
        await asyncio.sleep(cfg.t("espera_web_s"))
        p.version_despues, ultimo = await self._leer_version(p)
        if cfg.version_objetivo.lower() in p.version_despues.lower():
            p.poner("LISTO_OK", f"{p.version_antes} → {p.version_despues}")
            self.registro.anotar(p, "ok")
        elif p.version_despues:
            p.poner("LISTO_FALLO", f"Sigue en {p.version_despues}")
            self.registro.anotar(p, "version_distinta")
        else:
            p.poner("SIN_VERIFICAR", ultimo or "No pude leer la versión")
            self.registro.anotar(p, "sin_verificar")
        return await self._esperar_retiro(p)

    def _sesion(self, p: Puerto) -> SesionModem:
        etiqueta = "".join(c if c.isalnum() else "-" for c in p.adaptador.nombre)

        def captura(jpg: bytes) -> None:
            p.vista, p.vista_t = jpg, time.time()

        return SesionModem(self._pw, self.cfg, p.proxy.puerto, etiqueta, Path(self.cfg.carpeta_registros),
                           evento=p.evento, captura=captura)

    async def _leer_version(self, p: Puerto) -> tuple[str, str]:
        """Nueva sesión: login + versión, hasta 3 intentos. Devuelve (versión, último error)."""
        ultimo = ""
        for intento in range(3):
            sesion = self._sesion(p)
            try:
                await sesion.abrir(grabar_har=False)
                await sesion.login(p.clave)
                v = await sesion.version()
                p.evento(f"Versión leída: {v}")
                await sesion.cerrar()
                return v, ""
            except ClaveIncorrecta as e:
                ultimo = f"No pude entrar: {e}"
                p.evento(ultimo, "error")
                await sesion.cerrar()
                return "", ultimo
            except Exception as e:
                ultimo = str(e)
                p.evento(f"Lectura de versión {intento + 1}/3 falló: {e}", "warn")
                await sesion.diagnostico(f"verificación {intento + 1}: {e}")
                await sesion.cerrar()
                await asyncio.sleep(20)
        return "", ultimo

    async def _esperar_caida(self, p: Puerto, base: int) -> bool:
        """Tras la subida: espera a que la web caiga (o el enlace físico), contando lo enviado."""
        limite = time.monotonic() + self.cfg.t("caida_max_s")
        inicio = time.monotonic()
        ultimo_aviso = inicio
        seguidas = 0
        while time.monotonic() < limite:
            vivo = await self._vivo(p)
            fisico = self._enlace_fisico(p)
            seguidas = seguidas + 1 if (not vivo or fisico is False) else 0
            if seguidas >= 2:
                p.evento(f"Caída detectada a los {_mmss(time.monotonic() - inicio)} de la subida "
                         f"({'sin enlace físico' if fisico is False else 'la web no responde'})")
                return True
            enviados = _mb(p.proxy.enviados - base)
            p.detalle = f"Grabando firmware; no desconectes la corriente · enviados {enviados}"
            if time.monotonic() - ultimo_aviso >= 30:
                ultimo_aviso = time.monotonic()
                p.evento(f"Esperando el reinicio ({_mmss(time.monotonic() - inicio)}): la web sigue "
                         f"respondiendo · enviados {enviados}")
            await asyncio.sleep(2)
        p.evento(f"Pasaron {_mmss(self.cfg.t('caida_max_s'))} sin detectar el reinicio "
                 f"(caida_max_s) · enviados {_mb(p.proxy.enviados - base)}", "warn")
        return False

    def _grabar(self) -> bool:
        # El .har solo se graba en las 2 primeras sesiones (sirve para aprender la API del módem)
        if not self.cfg.grabar_har or self._har_grabados >= 2:
            return False
        self._har_grabados += 1
        return True

    @staticmethod
    async def _no(corutina) -> bool:
        return not await corutina

    async def _estable(self, p: Puerto, segundos: int) -> bool:
        for _ in range(segundos):
            if not await self._vivo(p):
                return False
            await asyncio.sleep(1)
        return True

    async def _esperar_retiro(self, p: Puerto) -> bool:
        """Estado final: espera a que retiren el cable (o cambien el módem, o pidan reintentar)."""
        caido_desde = None
        mac_inicial = p.mac
        vueltas = 0
        while True:
            if p.reintentar:
                p.reintentar = False
                clave = p.clave if p.estado not in ("CLAVE_INCORRECTA",) else None
                intentos = p.intentos
                p.nuevo_ciclo()
                p.clave, p.clave_origen, p.intentos = clave, ("anterior" if clave else ""), intentos
                return True
            vivo = await self._vivo(p)
            if not vivo:
                caido_desde = caido_desde or time.monotonic()
                if time.monotonic() - caido_desde >= self.cfg.t("desconexion_s"):
                    self._fin_ciclo(p, "")
                    return False
            else:
                caido_desde = None
                vueltas += 1
                if mac_inicial and vueltas % 5 == 0:
                    mac = await red.mac_del_modem(self.cfg, p.adaptador.ip)
                    if mac and mac != mac_inicial:
                        self._fin_ciclo(p, "")
                        return True
            await asyncio.sleep(1)

    def _fin_ciclo(self, p: Puerto, _motivo: str) -> None:
        self.marcar_libre(p)
        p.nuevo_ciclo()
        p.poner("SIN_ENLACE")

    # ---------- estado para la interfaz ----------
    def _item_ui(self, it: dict) -> dict:
        iid = str(it.get("id"))
        try:
            f = datetime.fromisoformat(str(it.get("fecha", "")).replace("Z", "+00:00"))
            h = f.astimezone().strftime("%H:%M:%S")
        except ValueError:
            h = ""
        usado = self.pp_uso.get(iid) or ("descartada" if iid in self.ids_usados else "")
        return {"id": iid, "h": h, "clave": clave_de(it.get("texto", "")), "usado": usado}

    def estado(self) -> dict:
        ahora = time.time()
        lista = []
        for nombre, p in sorted(self.puertos.items()):
            lista.append({
                "nombre": nombre,
                "ip": p.adaptador.ip,
                "estado": p.estado,
                "etiqueta": ETIQUETAS.get(p.estado, p.estado),
                "detalle": p.detalle,
                "final": p.estado in FINALES,
                "turno": bool(self.cola) and self.cola[0] == nombre and not p.clave,
                "en_cola": self.cola.index(nombre) + 1 if nombre in self.cola else 0,
                "clave": _enmascarar(p.clave),
                "clave_origen": p.clave_origen,
                "intentos": p.intentos,
                "mac": p.mac or "",
                "version_antes": p.version_antes,
                "version_despues": p.version_despues,
                "transcurrido": int(ahora - p.inicio) if p.inicio else 0,
                "en_estado": int(ahora - p.cambio),
                "web": p.web_ok,
                "diagnostico": p.diagnostico,
                "pasos": [s["estado"] for s in p.pasos],
                "eventos": [_evento_ui(e) for e in list(p.eventos)[-6:]],
                "vista_t": round(p.vista_t, 2),
            })
        return {
            "firmware": Path(self.cfg.firmware).name,
            "objetivo": self.cfg.version_objetivo,
            "puertos": lista,
            "turno": self.cola[0] if self.cola else None,
            "portapapeles": {
                "configurado": self.pp.configurado,
                "conectado": self.pp.conectado,
                "operador": (self.pp.operador or {}).get("name", ""),
                "error": self.pp_error,
                "leido": time.strftime("%H:%M:%S", time.localtime(self.pp_items_t)) if self.pp_items_t else "",
                "leido_hace": round(time.time() - self.pp_items_t) if self.pp_items_t else None,
                "items": [self._item_ui(it) for it in self.pp_items if clave_de(it.get("texto", ""))][:15],
            },
            "avisos": self.avisos,
            "hoy": self.registro.resumen_hoy(),
            "eventos": [_evento_ui(e) for e in list(self.eventos)[-200:]],
        }


def _evento_ui(e: dict) -> dict:
    return {"h": time.strftime("%H:%M:%S", time.localtime(e["t"])), "p": e["puerto"], "m": e["m"], "n": e["n"]}


def _mb(n: int) -> str:
    return f"{n / 1048576:.1f} MB"


def _mmss(s: float) -> str:
    s = int(max(0, s))
    return f"{s // 60}:{s % 60:02d}"


def _posterior(item: dict, instante: float) -> bool:
    """True si la entrada se creó después de `instante` (con 2 s de margen por relojes)."""
    try:
        fecha = datetime.fromisoformat(str(item.get("fecha", "")).replace("Z", "+00:00"))
    except ValueError:
        return False
    if fecha.tzinfo is None:
        fecha = fecha.replace(tzinfo=timezone.utc)
    return fecha.timestamp() > instante - 2


def _enmascarar(clave: str | None) -> str:
    if not clave:
        return ""
    return clave[:2] + "•" * max(3, len(clave) - 2)

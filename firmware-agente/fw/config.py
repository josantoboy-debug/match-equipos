"""Carga y valida config.json (ver config.example.json)."""
from __future__ import annotations

import json
import os
import sys
from dataclasses import dataclass, field
from pathlib import Path

# Compilado con PyInstaller: config.json y registros/ van junto al .exe
if getattr(sys, "frozen", False):
    RAIZ = Path(sys.executable).resolve().parent
else:
    RAIZ = Path(__file__).resolve().parent.parent

TIEMPOS_POR_DEFECTO = {
    "enlace_estable_s": 3,     # segundos seguidos con la web del módem respondiendo antes de empezar
    "espera_web_s": 20,        # margen tras volver del reinicio para que la GUI termine de cargar
    "subida_max_s": 300,       # máximo para que aparezca "Espere mientras se reinicia"
    "caida_max_s": 600,        # máximo entre la subida y la caída del módem (empieza a grabar)
    "reinicio_max_s": 900,     # máximo con el módem caído antes de marcarlo "sin verificar"
    "desconexion_s": 6,        # segundos sin respuesta en estado final = cable retirado
}

PORTAPAPELES_POR_DEFECTO = {
    "api_url": "",
    "supabase_url": "",
    "supabase_key": "",
    "app": "match-equipos",
    "intervalo_s": 5,
}


@dataclass
class Config:
    firmware: str
    version_objetivo: str
    usuario: str = "admin"
    modem_host: str = "192.168.60.1"
    modem_puerto: int = 443
    modem_esquema: str = "https"
    subred: str = "192.168.60."
    adaptadores: list = field(default_factory=list)   # [{"nombre": "Puerto 1", "ip": "192.168.60.101"}]
    navegador: str = "msedge"                        # msedge | chrome | chromium | ruta a un ejecutable
    visible: bool = False
    grabar_har: bool = True
    puerto_ui: int = 8765
    tiempos: dict = field(default_factory=dict)
    portapapeles: dict = field(default_factory=dict)
    carpeta_registros: str = str(RAIZ / "registros")

    @property
    def base_url(self) -> str:
        defecto = 443 if self.modem_esquema == "https" else 80
        puerto = "" if self.modem_puerto == defecto else f":{self.modem_puerto}"
        return f"{self.modem_esquema}://{self.modem_host}{puerto}"

    def t(self, clave: str) -> float:
        return float(self.tiempos.get(clave, TIEMPOS_POR_DEFECTO[clave]))


def cargar(ruta: str | os.PathLike) -> Config:
    ruta = Path(ruta)
    if not ruta.exists():
        raise SystemExit(
            f"No existe {ruta}. Copia config.example.json como config.json y pon la ruta del firmware.")
    datos = json.loads(ruta.read_text(encoding="utf-8"))
    conocidos = set(Config.__dataclass_fields__)
    desconocidos = set(datos) - conocidos
    if desconocidos:
        raise SystemExit(f"Claves desconocidas en {ruta.name}: {', '.join(sorted(desconocidos))}")
    cfg = Config(**datos)
    cfg.tiempos = {**TIEMPOS_POR_DEFECTO, **(cfg.tiempos or {})}
    cfg.portapapeles = {**PORTAPAPELES_POR_DEFECTO, **(cfg.portapapeles or {})}
    if not Path(cfg.firmware).is_file():
        raise SystemExit(f"No encuentro el firmware: {cfg.firmware}")
    if not cfg.version_objetivo.strip():
        raise SystemExit("version_objetivo está vacío")
    if not Path(cfg.carpeta_registros).is_absolute():
        cfg.carpeta_registros = str((ruta.parent / cfg.carpeta_registros).resolve())
    return cfg

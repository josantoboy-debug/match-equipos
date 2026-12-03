"""Registro CSV por equipo: registros/actualizaciones.csv (se abre con Excel)."""
from __future__ import annotations

import csv
import threading
import time
from pathlib import Path

COLUMNAS = ["fecha", "hora", "puerto", "mac_modem", "version_antes", "version_despues",
            "resultado", "duracion_s", "clave_origen", "detalle"]


class Registro:
    def __init__(self, carpeta: Path):
        self.carpeta = carpeta
        self.archivo = carpeta / "actualizaciones.csv"
        self._lock = threading.Lock()

    def anotar(self, p, resultado: str) -> None:
        self.carpeta.mkdir(parents=True, exist_ok=True)
        nuevo = not self.archivo.exists()
        fila = {
            "fecha": time.strftime("%Y-%m-%d"),
            "hora": time.strftime("%H:%M:%S"),
            "puerto": p.adaptador.nombre,
            "mac_modem": p.mac or "",
            "version_antes": p.version_antes,
            "version_despues": p.version_despues,
            "resultado": resultado,
            "duracion_s": int(time.time() - p.inicio) if p.inicio else "",
            "clave_origen": p.clave_origen,
            "detalle": p.detalle,
        }
        with self._lock:
            # utf-8-sig: Excel en Windows abre bien los acentos
            with self.archivo.open("a", newline="", encoding="utf-8-sig" if nuevo else "utf-8") as f:
                w = csv.DictWriter(f, fieldnames=COLUMNAS, delimiter=";")
                if nuevo:
                    w.writeheader()
                w.writerow(fila)

    def resumen_hoy(self) -> dict:
        hoy = time.strftime("%Y-%m-%d")
        cuenta = {"ok": 0, "ya_actualizado": 0, "fallos": 0}
        if not self.archivo.exists():
            return cuenta
        try:
            with self._lock, self.archivo.open(encoding="utf-8-sig", newline="") as f:
                for fila in csv.DictReader(f, delimiter=";"):
                    if fila.get("fecha") != hoy:
                        continue
                    r = fila.get("resultado")
                    if r == "ok":
                        cuenta["ok"] += 1
                    elif r == "ya_actualizado":
                        cuenta["ya_actualizado"] += 1
                    else:
                        cuenta["fallos"] += 1
        except OSError:
            pass
        return cuenta

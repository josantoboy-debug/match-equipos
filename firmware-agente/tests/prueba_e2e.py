"""Prueba de punta a punta: 4 módems simulados en 4 "adaptadores" a la vez.

  Puerto A: escaneo correcto en Portapapeles → actualiza y verifica.
  Puerto B: primero se escanea una clave equivocada → 1 solo intento fallido;
            luego un escaneo nuevo correcto → actualiza.
  Puerto C: ya tiene la versión nueva, clave escrita a mano → "ya estaba actualizado".
  Además: una entrada vieja de Portapapeles nunca se usa, el firmware llega a cada
  módem por su propio adaptador, el panel rechaza órdenes sin su cabecera, y retirar
  el cable devuelve el puerto a "Conecta un módem".

Uso:  python tests/prueba_e2e.py [--chromium RUTA]
"""
from __future__ import annotations

import argparse
import asyncio
import csv
import json
import logging
import os
import sys
import tempfile
import time
from pathlib import Path

import aiohttp
from aiohttp import web

AQUI = Path(__file__).resolve().parent
sys.path.insert(0, str(AQUI.parent))
sys.path.insert(0, str(AQUI))

from agente import crear_app  # noqa: E402
from fw import config as configuracion  # noqa: E402
from fw.orquestador import Orquestador  # noqa: E402
from simuladores import Modem, ModemsSimulados, PortapapelesSimulado  # noqa: E402

VIEJA, NUEVA = "SGFA610000207", "SGFA610000217"
CLAVES = {"Puerto A": "6#Uw&4gxkycR", "Puerto B": "mByTaGoGJK#D", "Puerto C": "7pVoYydmky2m",
          "Puerto D": "GXYS-Af6pu-J"}
IPS = {"Puerto A": "127.0.0.2", "Puerto B": "127.0.0.3", "Puerto C": "127.0.0.4", "Puerto D": "127.0.0.5"}
P_MODEM, P_PP, P_UI = 18443, 18099, 18765


def comprobar(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(msg)
    print("  ✓", msg)


async def principal(chromium: str, carpeta_capturas: str | None) -> None:
    tmp = Path(tempfile.mkdtemp(prefix="fw-e2e-"))
    firmware = tmp / "SGFA610000217-prueba.gsdf"
    firmware.write_bytes(b"GSDF 10\x00" + os.urandom(3 * 1024 * 1024))

    modems = ModemsSimulados(tmp, NUEVA, firmware.stat().st_size, retraso_caida=2, duracion_reinicio=5)
    modems.agregar(Modem(IPS["Puerto A"], CLAVES["Puerto A"], VIEJA))
    modems.agregar(Modem(IPS["Puerto B"], CLAVES["Puerto B"], VIEJA, mensaje_error=False))
    modems.agregar(Modem(IPS["Puerto C"], CLAVES["Puerto C"], NUEVA))
    modems.agregar(Modem(IPS["Puerto D"], CLAVES["Puerto D"], VIEJA, no_reinicia=True))
    await modems.iniciar(P_MODEM)
    pp = PortapapelesSimulado()
    pp.escanear("CLAVE-VIEJA-QUE-NO-DEBE-USARSE")
    pp.items[0]["fecha"] = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - 3600))
    await pp.iniciar(P_PP)

    cfg_ruta = tmp / "config.json"
    cfg_ruta.write_text(json.dumps({
        "firmware": str(firmware), "version_objetivo": NUEVA, "modem_host": "127.0.0.1",
        "modem_puerto": P_MODEM, "modem_esquema": "https", "subred": "127.0.0.",
        "adaptadores": [{"nombre": n, "ip": ip} for n, ip in IPS.items()],
        "navegador": chromium, "puerto_ui": P_UI, "grabar_har": True,
        "carpeta_registros": str(tmp / "registros"),
        "tiempos": {"enlace_estable_s": 1, "espera_web_s": 1, "subida_max_s": 60, "caida_max_s": 12,
                    "reinicio_max_s": 60, "desconexion_s": 3},
        "portapapeles": {"api_url": f"http://127.0.0.1:{P_PP}/exec", "supabase_url": f"http://127.0.0.1:{P_PP}",
                         "supabase_key": "clave-publica", "intervalo_s": 1},
    }), encoding="utf-8")
    cfg = configuracion.cargar(cfg_ruta)
    orq = Orquestador(cfg)
    await orq.iniciar()
    runner = web.AppRunner(crear_app(orq), access_log=None)
    await runner.setup()
    await web.TCPSite(runner, "127.0.0.1", P_UI).start()
    ui = f"http://127.0.0.1:{P_UI}"
    H = {"X-Agente": "1"}
    capturas = {} if carpeta_capturas else None
    navegador_cap = None
    if carpeta_capturas:
        Path(carpeta_capturas).mkdir(parents=True, exist_ok=True)
        navegador_cap = await orq._pw.chromium.launch(executable_path=chromium if "/" in chromium else None)
        pagina_cap = await navegador_cap.new_page(viewport={"width": 1600, "height": 720})
        await pagina_cap.goto(ui)

    async def capturar(n: int) -> None:
        await pagina_cap.reload()
        await asyncio.sleep(1.2)
        await pagina_cap.screenshot(path=str(Path(carpeta_capturas) / f"panel-{n}.png"), full_page=True)

    try:
        async with aiohttp.ClientSession() as s:
            print("Panel y seguridad")
            async with s.post(ui + "/api/portapapeles/entrar", json={"operador": "7", "pin": "1234"}) as r:
                comprobar(r.status == 403, "una orden sin la cabecera del panel se rechaza (403)")
            async with s.post(ui + "/api/portapapeles/entrar", json={"operador": "7", "pin": "1234"},
                              headers={**H, "Origin": "https://sitio-ajeno.example"}) as r:
                comprobar(r.status == 403, "una orden desde otro origen se rechaza (403)")
            async with s.get(ui + "/api/operadores") as r:
                d = await r.json()
                comprobar(d["ok"] and d["operadores"][0]["name"] == "Tecnico", "lista de operadores de Portapapeles")
            async with s.post(ui + "/api/portapapeles/entrar", json={"operador": "7", "pin": "1234"}, headers=H) as r:
                comprobar((await r.json())["ok"], "login de operador en Portapapeles")
            async with s.get(ui + "/") as r:
                comprobar(r.status == 200 and "Actualizador de firmware" in await r.text(), "el panel carga")

            print("Cuatro módems a la vez")
            b_equivocada = False
            c_manual = False
            d_manual = False
            escaneados: set[tuple] = set()
            vistos_estados: dict[str, set] = {n: set() for n in IPS}
            limite = time.monotonic() + 240
            while time.monotonic() < limite:
                async with s.get(ui + "/api/estado") as r:
                    est = await r.json()
                ps = {p["nombre"]: p for p in est["puertos"]}
                for n, p in ps.items():
                    vistos_estados[n].add(p["estado"])
                if capturas is not None:
                    clave_cap = tuple(sorted(x["estado"] for x in ps.values()))
                    if clave_cap not in capturas and len(capturas) < 10 and len(ps) == 4:
                        capturas[clave_cap] = True
                        await capturar(len(capturas))
                if len(ps) == 4:
                    d = ps["Puerto D"]
                    if d["estado"] == "ESPERANDO_CLAVE" and not d_manual:
                        async with s.post(ui + "/api/clave", json={"puerto": "Puerto D", "clave": CLAVES["Puerto D"]},
                                          headers=H) as r:
                            d_manual = (await r.json())["ok"]
                    c = ps["Puerto C"]
                    if c["estado"] == "ESPERANDO_CLAVE" and not c_manual:
                        async with s.post(ui + "/api/clave", json={"puerto": "Puerto C", "clave": CLAVES["Puerto C"]},
                                          headers=H) as r:
                            c_manual = (await r.json())["ok"]
                    turno = est["turno"]
                    if turno in ("Puerto A", "Puerto B") and ps[turno]["turno"]:
                        if turno == "Puerto B" and not b_equivocada:
                            clave = "ClaveMalLeida1"
                            b_equivocada = True
                        else:
                            clave = CLAVES[turno]
                        marca = (turno, ps[turno]["intentos"])   # un escaneo por turno e intento: no adelantarse al sondeo
                        if marca not in escaneados:
                            escaneados.add(marca)
                            pp.escanear(clave + "\n")
                    if all(ps[n]["final"] for n in ps):
                        break
                await asyncio.sleep(0.5)
            print("  estados por puerto:", {n: sorted(v) for n, v in vistos_estados.items()})
            for n, p in ps.items():
                print(f"  {n}: {p['estado']} {p['detalle']}")

            a, b, c = ps["Puerto A"], ps["Puerto B"], ps["Puerto C"]
            mA, mB, mC = (modems.modems[IPS[n]] for n in ("Puerto A", "Puerto B", "Puerto C"))
            comprobar(a["estado"] == "LISTO_OK" and a["version_despues"] == NUEVA, "A: actualizado y verificado")
            comprobar("REINICIANDO" in vistos_estados["Puerto A"] and "VERIFICANDO" in vistos_estados["Puerto A"],
                      "A: pasó por reinicio y verificación")
            comprobar(b["estado"] == "LISTO_OK", "B: actualizado tras re-escanear")
            comprobar(mB.logins_fallidos == 1, f"B: un solo intento con la clave mala (fallidos={mB.logins_fallidos})")
            comprobar("CLAVE_INCORRECTA" in vistos_estados["Puerto B"], "B: se mostró 'Contraseña rechazada'")
            comprobar(c["estado"] == "LISTO_YA" and mC.subidas == 0, "C: ya actualizado, no se le subió nada")
            comprobar(c["clave_origen"] == "manual", "C: usó la clave manual")
            comprobar(mA.subidas == 1 and mB.subidas == 1, "cada módem recibió el firmware una vez")
            comprobar(mA.bytes_subidos == firmware.stat().st_size, "A recibió el archivo completo")
            mD = modems.modems[IPS["Puerto D"]]
            dd = ps["Puerto D"]
            comprobar(dd["estado"] == "ERROR" and VIEJA in dd["detalle"] and mD.subidas == 1,
                      f"D (no se reinicia): error que dice en qué versión sigue ({dd['detalle']})")
            eventos_a = [e["m"] for e in est["eventos"] if e["p"] == "Puerto A"]
            comprobar(any("clic en 'Sí'" in m for m in eventos_a), "registro: A confirmó con 'Sí'")
            comprobar(any("POST /cgi/upload" in m and "→ 200" in m for m in eventos_a),
                      "registro: se ve la subida POST /cgi/upload → 200")
            comprobar(any("Caída detectada" in m for m in eventos_a), "registro: A registró la caída del módem")
            comprobar(any("sin detectar el reinicio" in e["m"] for e in est["eventos"] if e["p"] == "Puerto D"),
                      "registro: D avisa que no detectó el reinicio")
            async with s.get(ui + "/api/vista/" + "Puerto%20A") as r:
                cuerpo = await r.read()
                comprobar(r.status == 200 and cuerpo[:3] == b"\xff\xd8\xff" and a["vista_t"] > 0,
                          f"vista previa de A: JPEG de {len(cuerpo) // 1024} KB")
            comprobar(all(m.logins_fallidos == 0 for m in (mA, mC)), "A y C sin intentos fallidos")
            comprobar(sum(m.logins_fallidos for m in (mA, mB, mC)) == 1,
                      "la entrada vieja de Portapapeles nunca se probó")

            filas = list(csv.DictReader((tmp / "registros" / "actualizaciones.csv").open(encoding="utf-8-sig"),
                                        delimiter=";"))
            resultados = sorted(f["resultado"] for f in filas)
            comprobar(resultados == ["no_reinicio", "ok", "ok", "ya_actualizado"], f"registro CSV: {resultados}")
            comprobar(est["hoy"] == {"ok": 2, "ya_actualizado": 1, "fallos": 1}, f"resumen de hoy: {est['hoy']}")
            hars = list((tmp / "registros").glob("*.har"))
            comprobar(1 <= len(hars) <= 2, f"se grabaron {len(hars)} .har para aprender la API")

            print("Retirar el cable")
            mA.desconectado = True
            limite = time.monotonic() + 20
            while time.monotonic() < limite:
                async with s.get(ui + "/api/estado") as r:
                    est = await r.json()
                if {p["nombre"]: p for p in est["puertos"]}["Puerto A"]["estado"] == "SIN_ENLACE":
                    break
                await asyncio.sleep(0.5)
            comprobar({p["nombre"]: p for p in est["puertos"]}["Puerto A"]["estado"] == "SIN_ENLACE",
                      "A vuelve a 'Conecta un módem' al retirar el cable")
            comprobar({p["nombre"]: p for p in est["puertos"]}["Puerto B"]["estado"] == "LISTO_OK",
                      "B sigue en 'Actualizado' (no le afecta A)")
        print("\nTODO OK")
    finally:
        if navegador_cap:
            await navegador_cap.close()
        await runner.cleanup()
        await orq.detener()
        await modems.detener()
        await pp.detener()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--chromium", default="chromium", help="ruta a un Chromium, o 'chromium' (Playwright)")
    ap.add_argument("-v", action="store_true")
    ap.add_argument("--capturas", help="carpeta donde guardar capturas del panel")
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO if a.v else logging.WARNING,
                        format="%(asctime)s %(name)s %(message)s")
    asyncio.run(principal(a.chromium, a.capturas))

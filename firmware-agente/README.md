# Agente de firmware · Sagemcom F@st 5670V2

Actualiza varios módems a la vez al firmware `SGFA610000217` sin macros ni clics por pantalla.
El técnico solo enchufa y escanea la etiqueta en **Portapapeles**; el agente entra al panel,
sube el `.gsdf`, espera el reinicio y confirma la versión nueva con un ✓.

```mermaid
flowchart LR
  T["Técnico<br/>enchufa + escanea"] -->|clave| PP["Portapapeles<br/>(Apps Script)"]
  PP -->|última clave nueva| AG["Agente en la PC<br/>(Python)"]
  AG -->|"proxy atado a 192.168.60.101"| M1["Módem 1<br/>192.168.60.1"]
  AG -->|"proxy atado a 192.168.60.102"| M2["Módem 2<br/>192.168.60.1"]
  AG -->|"proxy atado a 192.168.60.103"| M3["Módem 3<br/>192.168.60.1"]
  AG --> UI["Panel<br/>127.0.0.1:8765"]
```

Todos los módems tienen la misma IP. Cada adaptador USB-LAN lleva una IP fija distinta y cada
navegador oculto sale por su adaptador, así cada uno habla solo con su módem.

## Programa .exe (opcional)

Para usar el agente en otra PC sin instalar Python:

1. En la PC donde ya corre (con `instalar.bat` hecho), doble clic en **`compilar.bat`**.
2. Sale la carpeta `dist\AgenteFirmware\` con `AgenteFirmware.exe`, `config.json` (copia del tuyo),
   `configurar-adaptadores.ps1` y este README.
3. Copia la carpeta entera a la otra PC (no solo el .exe) y abre `AgenteFirmware.exe`.
   `config.json` y `registros\` quedan junto al .exe. Usa Edge del sistema, no necesita más.

## Instalación (una vez, Windows 11)

1. Descarga esta carpeta `firmware-agente` en la PC (por ejemplo `C:\firmware-agente`).
2. Copia el firmware `.gsdf` en la PC (por ejemplo `C:\Firmware\`).
3. Doble clic en **`instalar.bat`**. Instala lo necesario y abre `config.json`:
   pon en `"firmware"` la ruta del `.gsdf` (con `/`, por ejemplo `C:/Firmware/archivo.gsdf`).
4. Conecta los adaptadores USB-LAN y, en PowerShell **como administrador**, ejecuta:
   ```
   powershell -ExecutionPolicy Bypass -File .\configurar-adaptadores.ps1
   ```
   Elige solo los adaptadores de los módems (no el de Internet). Quedan en
   `192.168.60.101`, `.102`, `.103`… sin puerta de enlace, para que Internet siga funcionando.

Usa Microsoft Edge oculto (ya viene en Windows 11). No necesita descargar otro navegador.

## Uso diario

1. Doble clic en **`iniciar.bat`**: se abre el panel en `http://127.0.0.1:8765`.
2. Arriba a la derecha, conecta Portapapeles con tu operador y PIN (los de Match Equipos).
3. Por cada módem: corriente + cable a un adaptador. Cuando el panel diga
   **"Escanea la etiqueta del módem en Ethernet N"**, escanéala en Portapapeles (celular).
   El panel muestra el historial de Portapapeles: si una clave no entra sola, pulsa
   **"Usar en Ethernet N"** junto a ella.
4. Mira el color de la tarjeta:

| Color | Significa | Qué haces |
|---|---|---|
| Gris | Libre o el módem está encendiendo | Nada |
| Azul | Tu turno de escanear, o trabajando | Escanear si lo pide |
| Ámbar | Reiniciando / grabando firmware | **No desconectar** (≈5 min) |
| Verde ✓ | Actualizado y verificado | Retira el módem y conecta otro |
| Rojo | Clave rechazada o error | Re-escanea o escribe la clave; o "Reintentar" |

## Reglas de seguridad de la clave

- Solo vale una entrada de Portapapeles **creada después** de que ese puerto quedó libre
  (se compara con el reloj de Google, no con el de la PC). "Usar en…" del historial no tiene esa limitación.
- Solo el puerto en turno toma la siguiente entrada: una clave nunca va a otro módem.
- Si el módem rechaza la clave, el agente **no reintenta**: espera un escaneo nuevo o la clave manual.
  Así el panel del módem no se bloquea por intentos fallidos.

## Registros

En `registros/`:

- `actualizaciones.csv`: una fila por módem (fecha, puerto, MAC, versión antes/después, resultado). Se abre con Excel.
- `agente.log`: detalle técnico.
- `diagnostico/`: captura + HTML de la página cuando algo falla. Envíalo para ajustar el agente.
- `*.har`: grabación de las 2 primeras sesiones (sin el archivo de firmware) para conocer la API
  del módem. Contiene la contraseña de ese módem: no lo compartas fuera del equipo.

## Problemas comunes

| Síntoma | Causa probable |
|---|---|
| "No hay adaptadores con IP 192.168.60.x" | Falta ejecutar `configurar-adaptadores.ps1` o el adaptador no está conectado |
| Aviso "adaptadores con la misma IP" | Dos adaptadores tomaron IP por DHCP: ejecuta el script |
| Se queda en "Módem encendiendo" | La web del módem aún no responde; el 5670 tarda 1–2 min en arrancar |
| Error "No encontré el botón 'Actualización'" | La web cambió: envía la carpeta `diagnostico` |
| Quiero ver lo que hace | `iniciar.bat --visible` muestra los navegadores |

## Desarrollo

Prueba completa sin hardware (3 módems simulados a la vez, en Linux o Windows):

```
pip install -r requirements.txt
python -m playwright install chromium
python tests/prueba_e2e.py
```

@echo off
setlocal
cd /d "%~dp0"
echo === Instalando el agente de firmware ===
where py >nul 2>nul
if errorlevel 1 (
  echo No se encontro Python. Instalando Python 3.12 con winget...
  winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements
  echo Cierra esta ventana y vuelve a abrir instalar.bat
  pause
  exit /b 1
)
if not exist .venv (
  py -3 -m venv .venv || goto error
)
.venv\Scripts\python -m pip install --upgrade pip >nul
.venv\Scripts\python -m pip install -r requirements.txt || goto error
if not exist config.json (
  copy config.example.json config.json >nul
  echo.
  echo Se creo config.json. Revisa la ruta del firmware ("firmware") y guarda.
  notepad config.json
)
echo.
echo Listo. Para empezar: doble clic en iniciar.bat
pause
exit /b 0
:error
echo.
echo ERROR durante la instalacion. Revisa el mensaje de arriba.
pause
exit /b 1

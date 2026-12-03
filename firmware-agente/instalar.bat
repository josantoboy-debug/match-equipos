@echo off
setlocal
cd /d "%~dp0"
echo === Instalando el agente de firmware ===

call :buscar_python
if defined PY goto tengo_python

echo No se encontro Python. Instalando Python 3.12 con winget...
rem --source winget evita la tienda (msstore), que pide region y falla con 0x8a15000f
winget install -e --id Python.Python.3.12 --source winget --scope user --silent --accept-package-agreements --accept-source-agreements
call :refrescar_path
call :buscar_python
if defined PY goto tengo_python

echo.
echo No se pudo instalar Python automaticamente.
echo Descargalo de https://www.python.org/downloads/windows/
echo e instalalo marcando "Add python.exe to PATH". Luego vuelve a abrir instalar.bat
pause
exit /b 1

:tengo_python
echo Python: "%PY%" %PYARG%
if exist .venv\Scripts\python.exe goto dependencias
"%PY%" %PYARG% -m venv .venv
if errorlevel 1 goto error

:dependencias
.venv\Scripts\python -m pip install --upgrade pip >nul
.venv\Scripts\python -m pip install -r requirements.txt
if errorlevel 1 goto error
if exist config.json goto fin
copy config.example.json config.json >nul
echo.
echo Se creo config.json. Revisa la ruta del firmware ("firmware") y guarda.
notepad config.json

:fin
echo.
echo Listo. Para empezar: doble clic en iniciar.bat
pause
exit /b 0

:error
echo.
echo ERROR durante la instalacion. Revisa el mensaje de arriba.
pause
exit /b 1

rem ---------- busca Python aunque el PATH de esta ventana no este actualizado ----------
:buscar_python
set "PY="
set "PYARG="
where py >nul 2>nul
if not errorlevel 1 (
  set "PY=py"
  set "PYARG=-3"
  exit /b 0
)
if exist "%LOCALAPPDATA%\Programs\Python\Launcher\py.exe" (
  set "PY=%LOCALAPPDATA%\Programs\Python\Launcher\py.exe"
  set "PYARG=-3"
  exit /b 0
)
for /d %%D in ("%LOCALAPPDATA%\Programs\Python\Python3*") do if exist "%%~D\python.exe" set "PY=%%~D\python.exe"
if defined PY exit /b 0
for /d %%D in ("%ProgramFiles%\Python3*") do if exist "%%~D\python.exe" set "PY=%%~D\python.exe"
exit /b 0

rem ---------- recarga el PATH del sistema y del usuario tras instalar ----------
:refrescar_path
for /f "usebackq delims=" %%P in (`powershell -NoProfile -Command "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"`) do set "PATH=%%P"
exit /b 0

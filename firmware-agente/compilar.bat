@echo off
setlocal
cd /d "%~dp0"
title Compilar agente de firmware
rem Genera dist\AgenteFirmware\AgenteFirmware.exe (carpeta portable, sin instalar Python en la PC destino)
rem Usa Edge del sistema: no empaqueta navegadores.

if not exist .venv\Scripts\python.exe (
  echo Primero ejecuta instalar.bat
  pause
  exit /b 1
)

echo [1/3] Instalando PyInstaller en .venv ...
.venv\Scripts\python -m pip install --disable-pip-version-check -q pyinstaller==6.22.3
if errorlevel 1 goto error

echo [2/3] Compilando (tarda 1-2 minutos) ...
if exist build rmdir /s /q build
if exist dist\AgenteFirmware rmdir /s /q dist\AgenteFirmware
.venv\Scripts\python -m PyInstaller --noconfirm --clean --onedir --console ^
  --name AgenteFirmware ^
  --add-data "web;web" ^
  --collect-all playwright ^
  agente.py
if errorlevel 1 goto error

echo [3/3] Copiando configuracion y utilidades ...
set "DEST=dist\AgenteFirmware"
copy /y config.example.json "%DEST%\" >nul
if exist config.json (
  copy /y config.json "%DEST%\" >nul
) else (
  copy /y config.example.json "%DEST%\config.json" >nul
)
copy /y configurar-adaptadores.ps1 "%DEST%\" >nul
copy /y README.md "%DEST%\" >nul
if exist build rmdir /s /q build
if exist AgenteFirmware.spec del /q AgenteFirmware.spec

echo.
echo Listo: %CD%\%DEST%\AgenteFirmware.exe
echo Copia toda la carpeta AgenteFirmware a la PC que quieras. config.json va junto al .exe.
explorer "%DEST%"
pause
exit /b 0

:error
echo.
echo La compilacion fallo. Revisa los mensajes de arriba.
pause
exit /b 1

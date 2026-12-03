@echo off
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (
  echo Primero ejecuta instalar.bat
  pause
  exit /b 1
)
title Agente de firmware - no cierres esta ventana
.venv\Scripts\python agente.py %*
pause

@echo off
setlocal
cd /d "%~dp0"
set "APP_NODE=%~dp0runtime\node.exe"
if not exist "%APP_NODE%" set "APP_NODE=node"
"%APP_NODE%" scripts\launcher.js restart
if errorlevel 1 (
  echo.
  echo Neustart fehlgeschlagen. Pruefe Installation, Port und .env-Konfiguration.
  pause
  exit /b 1
)
endlocal

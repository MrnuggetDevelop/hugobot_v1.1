@echo off
setlocal
cd /d "%~dp0"
set "APP_NODE=%~dp0runtime\node.exe"
if not exist "%APP_NODE%" set "APP_NODE=node"
"%APP_NODE%" scripts\launcher.js stop
if errorlevel 1 (
  echo.
  echo Stop fehlgeschlagen. Falls der Server manuell gestartet wurde, beende das Backend mit Strg+C.
  pause
  exit /b 1
)
endlocal

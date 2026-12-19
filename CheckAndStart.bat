@echo off
setlocal EnableExtensions
title HugoSMP - Systemcheck und Start
set "APP_ROOT=%~dp0"
pushd "%APP_ROOT%"
if errorlevel 1 (
  echo Projektordner konnte nicht geoeffnet werden.
  pause
  exit /b 1
)

echo ========================================
echo   HugoSMP - Voraussetzungen pruefen
echo ========================================
echo.

set "HAS_ERRORS=0"
set "HAS_NODE=0"
set "HAS_NPM=0"
set "HAS_PYTHON=0"
set "HAS_CPP=0"

where node.exe >nul 2>nul
if errorlevel 1 (
  if exist "%APP_ROOT%runtime\node.exe" (
    set "HAS_NODE=1"
    echo [OK] Mitgeliefertes Node.js gefunden.
  ) else (
    echo [FEHLER] Node.js fehlt. Benoetigt wird Version 22.13 oder neuer.
    set "HAS_ERRORS=1"
  )
) else (
  for /f "delims=" %%V in ('node.exe --version 2^>nul') do echo [OK] Node.js %%V gefunden.
  node.exe -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)" >nul 2>nul
  if errorlevel 1 (
    echo [FEHLER] Node.js 22.13 oder neuer wird benoetigt.
    set "HAS_ERRORS=1"
  ) else set "HAS_NODE=1"
)

where npm.cmd >nul 2>nul
if errorlevel 1 (
  if exist "%APP_ROOT%runtime\node.exe" (
    echo [INFO] npm wird bei einem vollstaendigen Release nicht benoetigt.
  ) else (
    echo [FEHLER] npm fehlt. Installiere Node.js inklusive npm.
    set "HAS_ERRORS=1"
  )
) else (
  for /f "delims=" %%V in ('npm.cmd --version 2^>nul') do echo [OK] npm %%V gefunden.
  set "HAS_NPM=1"
)

where py.exe >nul 2>nul
if not errorlevel 1 (
  py.exe -3 --version >nul 2>nul
  if not errorlevel 1 set "HAS_PYTHON=1"
)
if "%HAS_PYTHON%"=="0" (
  where python.exe >nul 2>nul
  if not errorlevel 1 (
    python.exe --version >nul 2>nul
    if not errorlevel 1 set "HAS_PYTHON=1"
  )
)
if "%HAS_PYTHON%"=="1" (
  echo [OK] Python gefunden.
) else (
  echo [HINWEIS] Python fehlt. Es wird nur bei einer nativen Paketkompilierung benoetigt.
)

set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if exist "%VSWHERE%" (
  for /f "usebackq delims=" %%I in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "HAS_CPP=1"
)
if "%HAS_CPP%"=="1" (
  echo [OK] Visual Studio C++ Build Tools gefunden.
) else (
  echo [HINWEIS] C++ Build Tools fehlen. Sie werden bei einer nativen Paketkompilierung benoetigt.
)

if "%HAS_ERRORS%"=="1" goto failed

if not exist "node_modules\better-sqlite3\package.json" (
  if "%HAS_PYTHON%"=="0" (
    echo [FEHLER] Python fehlt und Abhaengigkeiten muessen installiert werden.
    set "HAS_ERRORS=1"
  )
  if "%HAS_CPP%"=="0" (
    echo [FEHLER] C++ Build Tools fehlen und Abhaengigkeiten muessen installiert werden.
    set "HAS_ERRORS=1"
  )
)
if "%HAS_ERRORS%"=="1" goto failed

echo.
echo [OK] Voraussetzungen ausreichend. Starte HugoSMP...
echo.
call "%APP_ROOT%Start.bat"
set "RESULT=%ERRORLEVEL%"
popd
exit /b %RESULT%

:failed
echo.
echo Der Start wurde abgebrochen. Installiere die oben genannten Voraussetzungen und versuche es erneut.
pause
popd
exit /b 1

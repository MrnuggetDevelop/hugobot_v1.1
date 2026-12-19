@echo off
setlocal EnableExtensions
set "APP_ROOT=%~dp0"
pushd "%APP_ROOT%"
if errorlevel 1 (
  echo Projektordner konnte nicht geoeffnet werden.
  pause
  exit /b 1
)

set "APP_NODE=%APP_ROOT%runtime\node.exe"
set "BUNDLED_RUNTIME=1"
if not exist "%APP_NODE%" (
  set "APP_NODE=node"
  set "BUNDLED_RUNTIME=0"
  where node.exe >nul 2>nul
  if errorlevel 1 (
    echo Node.js wurde nicht gefunden. Verwende auf anderen PCs das vollstaendig entpackte Windows-ZIP oder installiere Node.js 22.13 oder neuer.
    popd
    pause
    exit /b 1
  )
)

"%APP_NODE%" -e "const [major,minor]=process.versions.node.split('.').map(Number);process.exit(major>22||(major===22&&minor>=13)?0:1)" >nul 2>nul
if errorlevel 1 (
  echo Node.js 22.13 oder neuer wird benoetigt. Installiere eine aktuelle Version oder verwende das Windows-Release-Paket.
  popd
  pause
  exit /b 1
)

set "COMMAND=%~1"
if not "%COMMAND%"=="start" if not "%COMMAND%"=="stop" if not "%COMMAND%"=="restart" (
  echo Verwendung: Start.bat, Stop.bat oder Restart.bat
  popd
  pause
  exit /b 2
)

if not "%COMMAND%"=="stop" (
  if "%BUNDLED_RUNTIME%"=="1" (
    if not exist "node_modules\express\package.json" goto incomplete_release
    if not exist "node_modules\better-sqlite3\package.json" goto incomplete_release
    if not exist "dist\index.html" goto incomplete_release
  ) else (
    where npm.cmd >nul 2>nul
    if errorlevel 1 (
      echo npm wurde nicht gefunden. Installiere Node.js inklusive npm oder verwende das Windows-Release-Paket.
      popd
      pause
      exit /b 1
    )
    if not exist "node_modules\express\package.json" call npm.cmd ci --no-audit --no-fund
    if errorlevel 1 (
      echo Abhaengigkeiten konnten nicht installiert werden. Pruefe Internetverbindung und Schreibrechte.
      popd
      pause
      exit /b 1
    )
    if not exist "node_modules\better-sqlite3\package.json" call npm.cmd ci --no-audit --no-fund
    if errorlevel 1 (
      echo Abhaengigkeiten konnten nicht repariert werden. Pruefe Internetverbindung und Schreibrechte.
      popd
      pause
      exit /b 1
    )
    if not exist "dist\index.html" call npm.cmd run build
    if errorlevel 1 (
      echo Dashboard-Build fehlgeschlagen. Pruefe die Node.js-Installation und Abhaengigkeiten.
      popd
      pause
      exit /b 1
    )
  )
)

"%APP_NODE%" "%APP_ROOT%scripts\launcher.js" %COMMAND%
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" (
  echo.
  echo HugoSMP konnte den Befehl nicht erfolgreich ausfuehren. Siehe Fehlermeldung oben.
  pause
)
popd
exit /b %RESULT%

:incomplete_release
echo Das Windows-Release ist unvollstaendig. Entpacke das gesamte ZIP erneut in einen beschreibbaren Ordner; einzelne Dateien reichen nicht.
popd
pause
exit /b 1

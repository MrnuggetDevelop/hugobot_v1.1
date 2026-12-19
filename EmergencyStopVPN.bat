@echo off
setlocal
title VPN Notfall-Stopp
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0EmergencyStopVPN.ps1"
if errorlevel 1 (
  echo.
  echo Der Notfall-Stopp wurde nicht vollstaendig ausgefuehrt.
  pause
)

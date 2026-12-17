@echo off
setlocal
cd /d "%~dp0"
title SportAnaliz Pro — 7/24 Otonom Sunucu Konsolu

echo ===================================================================
echo   SPORTANALIZ PRO — 7/24 OTONOM NESINE SUNUCUSU
echo   Her Gece Saat 00:15'te Otonom Kupon Ekler
echo   Web Panel: http://localhost:3333
echo ===================================================================
echo.

powershell -NoProfile -Command "try { $r = Invoke-WebRequest -Uri 'http://127.0.0.1:3333/api/status' -UseBasicParsing -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } else { exit 1 } } catch { exit 1 }"
if %errorlevel%==0 (
    echo [BILGI] SportAnaliz Pro sunucusu zaten arka planda calisiyor!
    echo [BILGI] Web Panel aciliyor: http://localhost:3333
    start "" "http://localhost:3333"
    timeout /t 4 >nul 2>&1
    exit /b 0
)

node scripts\server_daemon.js
pause

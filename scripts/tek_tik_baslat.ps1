$ErrorActionPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Test-Url($u) {
    try { return (Invoke-WebRequest -Uri $u -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200 } catch { return $false }
}

Write-Host "=== SportAnaliz Pro - TEK TIK BASLAT ===" -ForegroundColor Cyan

if (-not (Test-Path "$root\node_modules")) {
    Write-Host "[1/4] Paketler yukleniyor (ilk calistirma)..."
    npm install --omit=dev | Out-Null
}

# Veri bayatsa (6 saatten eski) veya bugunun kuponu yoksa arka planda tazele
$couponFile = "$root\data_cache\nesine_coupons_today.json"
$today = (Get-Date).ToString('dd.MM.yyyy')
$stale = $true
if (Test-Path $couponFile) {
    $age = (Get-Date) - (Get-Item $couponFile).LastWriteTime
    $raw = Get-Content $couponFile -Raw -Encoding UTF8
    if ($age.TotalHours -lt 6 -and $raw -match [regex]::Escape("`"date`": `"$today`"")) { $stale = $false }
}
if ($stale) {
    Write-Host "[2/4] Guncel bulten ve kuponlar hazirlaniyor..."
    Start-Process node -ArgumentList "scripts\build_and_sync_all_data.js" -WorkingDirectory $root -WindowStyle Hidden -Wait
    Start-Process node -ArgumentList "scripts\generate_excel_tracker.js" -WorkingDirectory $root -WindowStyle Hidden -Wait
} else {
    Write-Host "[2/4] Veriler guncel."
}

if (-not (Test-Url "http://127.0.0.1:3333/api/status")) {
    Write-Host "[3/4] Otomasyon sunucusu (3333) baslatiliyor..."
    Start-Process node -ArgumentList "scripts\server_daemon.js" -WorkingDirectory $root -WindowStyle Hidden
} else { Write-Host "[3/4] Otomasyon sunucusu zaten calisiyor." }

if (-not (Test-Url "http://127.0.0.1:3001/api/health")) {
    Write-Host "      Site sunucusu (3001) baslatiliyor..."
    Start-Process node -ArgumentList "proxy-server.js" -WorkingDirectory $root -WindowStyle Hidden
}

for ($i = 0; $i -lt 30; $i++) {
    if (Test-Url "http://127.0.0.1:3001/api/health") { break }
    Start-Sleep -Milliseconds 500
}

if (Test-Url "http://127.0.0.1:3001/api/health") {
    Write-Host "[4/4] Hazir! Site aciliyor: http://localhost:3001" -ForegroundColor Green
    Start-Process "http://localhost:3001"
} else {
    Write-Host "HATA: Site sunucusu baslatilamadi." -ForegroundColor Red
    Read-Host "Kapatmak icin Enter"
}
Start-Sleep -Seconds 2

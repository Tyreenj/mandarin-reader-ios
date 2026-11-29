# Sets up (or updates) the CosyVoice3 voice server on this Windows computer with an NVIDIA card.
# Run it through setup-voice.bat. Safe to run again at any time.
# (Plain ASCII on purpose: Windows PowerShell misreads other characters.)
param(
    [switch]$KeepAwake,
    [int]$Port = 0
)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

function Step($text) { Write-Host ""; Write-Host "== $text" -ForegroundColor Cyan }
function Stop-Setup($text) { Write-Host ""; Write-Host $text -ForegroundColor Red; exit 1 }
# Runs a program quietly and says whether it succeeded.
function Test-Command($line) { cmd /c "$line >nul 2>&1"; return ($LASTEXITCODE -eq 0) }

Step "Checking the graphics card and Docker"
if (-not (Test-Command "nvidia-smi")) { Stop-Setup "No NVIDIA driver found. Install the current driver from nvidia.com, then run this again." }
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Stop-Setup "Docker Desktop is not installed. Get it from https://www.docker.com/products/docker-desktop/ (keep 'Use WSL 2' ticked), restart, then run this again."
}
if (-not (Test-Command "docker info")) {
    $desktop = Join-Path $env:ProgramFiles "Docker\Docker\Docker Desktop.exe"
    if (Test-Path $desktop) {
        Write-Host "Starting Docker Desktop..."
        Start-Process $desktop
        for ($i = 0; $i -lt 60 -and -not (Test-Command "docker info"); $i++) { Start-Sleep -Seconds 3 }
    }
    if (-not (Test-Command "docker info")) { Stop-Setup "Docker isn't running. Open Docker Desktop, wait until it says it is running, then run this again." }
}

Step "Settings"
$envFile = Join-Path $PSScriptRoot ".env"
$lines = @()
if (Test-Path $envFile) { $lines = @(Get-Content $envFile) }
function Get-Setting($name) {
    foreach ($line in $script:lines) { if ($line -match "^\s*$name\s*=\s*(\S+)") { return $Matches[1] } }
    return ""
}
function Set-Setting($name, $value) {
    $found = $false
    $script:lines = @($script:lines | ForEach-Object {
        if ($_ -match "^\s*$name\s*=") { $found = $true; "$name=$value" } else { $_ }
    })
    if (-not $found) { $script:lines += "$name=$value" }
}
$key = Get-Setting "VOICE_KEY"
if (-not $key) {
    $bytes = New-Object byte[] 24
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $key = -join ($bytes | ForEach-Object { $_.ToString("x2") })
    Set-Setting "VOICE_KEY" $key
}
if ($Port -gt 0) { Set-Setting "VOICE_PORT" $Port }
elseif (Get-Setting "VOICE_PORT") { $Port = [int](Get-Setting "VOICE_PORT") }
else { $Port = 8880 }
$lines | Set-Content -Path $envFile -Encoding ascii
Write-Host "Saved in $envFile"

# The old voice server (tts-server/) would hold the same port and graphics memory.
if (Test-Command "docker inspect mandarin-reader-tts") {
    Write-Host "Removing the old voice server container (mandarin-reader-tts)..."
    cmd /c "docker rm -f mandarin-reader-tts >nul 2>&1"
}

Step "Letting your Mandarin Reader server in through Windows Firewall"
$rule = "Mandarin Reader voice ($Port)"
if (Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue) {
    Write-Host "Already allowed."
} else {
    Write-Host "Windows will ask for permission. Only computers on your local network are allowed."
    $command = "New-NetFirewallRule -DisplayName '$rule' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -RemoteAddress LocalSubnet | Out-Null"
    try { Start-Process powershell -Verb RunAs -Wait -ArgumentList "-NoProfile", "-Command", $command }
    catch { Write-Host "Not added. Run this again and accept the prompt, or your server may not reach this computer." -ForegroundColor Yellow }
}
$public = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Public' })
if ($public.Count -gt 0) {
    Write-Host "Note: Windows treats network '$($public[0].Name)' as Public. If your server can't connect, set it to Private in Settings > Network." -ForegroundColor Yellow
}

Step "Building and starting (the first time downloads several GB and can take a long while)"
docker compose up -d --build
if ($LASTEXITCODE -ne 0) { Stop-Setup "Docker could not build or start the voice server. The reason is in the messages above." }

Step "Waiting until the voice server is ready"
$ready = $false
$last = ""
for ($i = 0; $i -lt 720; $i++) {
    $running = cmd /c "docker inspect -f {{.State.Running}}:{{.RestartCount}} mandarin-reader-voice 2>nul"
    if ($running -match ":(\d+)$" -and [int]$Matches[1] -ge 3) {
        Stop-Setup "The voice server keeps stopping. See why with: docker logs mandarin-reader-voice"
    }
    try {
        $health = Invoke-RestMethod -Uri "http://localhost:$Port/health" -TimeoutSec 5
        if ($health.ready) { $ready = $true; break }
        # The status text contains non-ASCII punctuation; show it plainly.
        $status = ($health.status -replace '[^\x20-\x7E]', '...')
        if ($status -ne $last) { Write-Host $status; $last = $status }
    } catch { }
    Start-Sleep -Seconds 5
}
if (-not $ready) { Write-Host "Still not ready after an hour. Follow it with: docker logs -f mandarin-reader-voice" -ForegroundColor Yellow }

if ($KeepAwake) {
    powercfg /change standby-timeout-ac 0
    Write-Host "This computer will no longer sleep while plugged in. (Undo in Settings > System > Power.)"
}

$address = Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } |
    ForEach-Object { $_.IPv4Address.IPAddress } | Select-Object -First 1
if (-not $address) { $address = "<this-computer's-IP>" }

Write-Host ""
Write-Host "==============================================================" -ForegroundColor Green
if ($ready) { Write-Host " The voice server is running." -ForegroundColor Green }
Write-Host ""
Write-Host " 1. On your Ubuntu server, in the mandarin-reader folder, run:"
Write-Host ""
Write-Host "    ./setup-server.sh http://${address}:$Port $key" -ForegroundColor White
Write-Host ""
Write-Host " 2. Change how the voice sounds in the Voice Studio (opening now):"
Write-Host "    http://localhost:$Port/"
Write-Host ""
Write-Host " Keep this computer on and awake for narration and conversation."
Write-Host " In Docker Desktop > Settings > General, tick 'Start Docker Desktop when you sign in'."
if (-not $KeepAwake) { Write-Host " To stop it sleeping while plugged in: setup-voice.bat -KeepAwake" }
Write-Host " Give this computer a fixed IP address in your router, so $address stays the same."
Write-Host "==============================================================" -ForegroundColor Green
if ($ready) { Start-Process "http://localhost:$Port/#key=$key" }

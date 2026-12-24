#requires -Version 5.1
<#
.SYNOPSIS
  Start/stop the local Caddy HTTPS front door for the HikMCP webhook receiver.

.DESCRIPTION
  Caddy terminates TLS (internal CA by default) and proxies only the webhook
  paths to http://127.0.0.1:8787. The webhook listener itself stays on loopback.

.EXAMPLES
  .\scripts\caddy-webhook.ps1 -Action start
  .\scripts\caddy-webhook.ps1 -Action trust
  .\scripts\caddy-webhook.ps1 -Action url
  .\scripts\caddy-webhook.ps1 -Action stop
#>
[CmdletBinding()]
param(
  [ValidateSet('start', 'stop', 'restart', 'status', 'trust', 'url', 'validate')]
  [string]$Action = 'status',

  # Hostname or IP that appears in the certificate and callback URL.
  [string]$HostName = 'localhost',

  [int]$Port = 8443,

  # Optional explicit path to caddy.exe.
  [string]$CaddyExe = ''
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$CaddyFile = Join-Path $Root 'scripts\caddy\Caddyfile'
$CacheDir = Join-Path $Root '.cache\caddy'
$PidFile = Join-Path $CacheDir 'caddy.pid'
$OutLog = Join-Path $CacheDir 'caddy.out.log'
$ErrLog = Join-Path $CacheDir 'caddy.err.log'

function Resolve-Caddy {
  if ($CaddyExe) {
    if (-not (Test-Path -LiteralPath $CaddyExe)) { throw "Caddy not found at $CaddyExe" }
    return (Resolve-Path -LiteralPath $CaddyExe).Path
  }
  $cmd = Get-Command caddy.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $pkgRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
  if (Test-Path -LiteralPath $pkgRoot) {
    $candidate = Get-ChildItem -LiteralPath $pkgRoot -Directory -Filter 'CaddyServer.Caddy*' -ErrorAction SilentlyContinue |
      ForEach-Object { Join-Path $_.FullName 'caddy.exe' } |
      Where-Object { Test-Path -LiteralPath $_ } |
      Select-Object -First 1
    if ($candidate) { return $candidate }
  }
  throw 'caddy.exe not found. Install it with: winget install --id CaddyServer.Caddy -e'
}

function Get-CaddyProcess {
  if (-not (Test-Path -LiteralPath $PidFile)) { return $null }
  $raw = (Get-Content -LiteralPath $PidFile -Raw).Trim()
  if (-not $raw) { return $null }
  $proc = Get-Process -Id ([int]$raw) -ErrorAction SilentlyContinue
  if ($proc) { return $proc }
  Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
  return $null
}

function Get-Url {
  return "https://${HostName}:${Port}"
}

function Invoke-Validate {
  $exe = Resolve-Caddy
  Write-Host "Validating $CaddyFile"
  & $exe validate --config $CaddyFile --adapter caddyfile
  if ($LASTEXITCODE -ne 0) { throw "Caddy validation failed with exit code $LASTEXITCODE" }
}

function Invoke-Start {
  if (Get-CaddyProcess) {
    Write-Host "Caddy is already running: $(Get-Url)"
    return
  }
  Invoke-Validate
  New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null

  $exe = Resolve-Caddy
  $env:HIKMCP_CADDY_HOST = $HostName
  $env:HIKMCP_CADDY_PORT = [string]$Port
  if (-not $env:HIKMCP_WEBHOOK_UPSTREAM) { $env:HIKMCP_WEBHOOK_UPSTREAM = '127.0.0.1:8787' }

  $args = @('run', '--config', "`"$CaddyFile`"", '--adapter', 'caddyfile')
  $proc = Start-Process -FilePath $exe -ArgumentList $args -WorkingDirectory $Root `
    -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog `
    -WindowStyle Hidden -PassThru
  Set-Content -LiteralPath $PidFile -Value $proc.Id -Encoding ascii
  Start-Sleep -Milliseconds 1500
  if ($proc.HasExited) {
    $tail = if (Test-Path -LiteralPath $ErrLog) { Get-Content -LiteralPath $ErrLog -Tail 15 | Out-String } else { '' }
    throw "Caddy exited during startup.`n$tail"
  }
  Write-Host "Caddy listening on $(Get-Url)"
  Write-Host "Upstream: http://$($env:HIKMCP_WEBHOOK_UPSTREAM)"
  Write-Host "Logs: $OutLog / $ErrLog"
}

function Invoke-Stop {
  $proc = Get-CaddyProcess
  if (-not $proc) {
    Write-Host 'Caddy is not running.'
    return
  }
  Stop-Process -Id $proc.Id -Force
  Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
  Write-Host 'Caddy stopped.'
}

function Invoke-Status {
  $proc = Get-CaddyProcess
  if ($proc) {
    Write-Host "Caddy running (PID $($proc.Id)) on $(Get-Url)"
  } else {
    Write-Host 'Caddy stopped.'
  }
  if (Test-Path -LiteralPath $ErrLog) {
    $errors = Get-Content -LiteralPath $ErrLog -Tail 5 -ErrorAction SilentlyContinue
    if ($errors) { Write-Host "Last stderr:`n$($errors -join "`n")" }
  }
}

switch ($Action) {
  'start' { Invoke-Start }
  'stop' { Invoke-Stop }
  'restart' { Invoke-Stop; Invoke-Start }
  'status' { Invoke-Status }
  'validate' { Invoke-Validate }
  'url' { Write-Host (Get-Url) }
  'trust' {
    # The Caddyfile sets `admin off`, so `caddy trust` cannot query the admin
    # API. Import the root certificate directly into LocalMachine\Root instead.
    $rootCert = Join-Path $env:APPDATA 'Caddy\pki\authorities\local\root.crt'
    if (-not (Test-Path -LiteralPath $rootCert)) {
      Write-Host "Root certificate not found: $rootCert"
      Write-Host 'Start Caddy once so the internal CA is generated, then run trust from an elevated shell.'
      exit 1
    }
    $imported = Import-Certificate -FilePath $rootCert -CertStoreLocation Cert:\LocalMachine\Root
    Write-Host "Caddy internal root CA installed: $($imported.Thumbprint)"
    Write-Host "Subject: $($imported.Subject)"
  }
}

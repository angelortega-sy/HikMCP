#requires -Version 5.1
<#
  HikMCP uninstall helper for Windows.

  Default: removes the scheduled health task, dist/ and node_modules/.
  Keeps secrets/, .env and .cache/ unless -Purge is passed.

  Usage:
    powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
    powershell -ExecutionPolicy Bypass -File .\uninstall.ps1 -Purge
#>
[CmdletBinding()]
param([switch]$Purge)

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $root

try {
  Write-Host ''
  Write-Host 'HikMCP uninstall'
  Write-Host '================'

  if (Test-Path (Join-Path $root 'scripts\health.mjs')) {
    Write-Host 'Removing scheduled health task (if present)...'
    & node scripts/health.mjs schedule remove 2>$null | Out-Null
  }

  foreach ($dir in @('packages', 'servers')) {
    $base = Join-Path $root $dir
    if (-not (Test-Path $base)) { continue }
    Get-ChildItem -Path $base -Directory | ForEach-Object {
      $dist = Join-Path $_.FullName 'dist'
      if (Test-Path $dist) {
        Write-Host "  remove $dist"
        Remove-Item -LiteralPath $dist -Recurse -Force
      }
    }
  }

  $modules = Join-Path $root 'node_modules'
  if (Test-Path $modules) {
    Write-Host "  remove $modules"
    Remove-Item -LiteralPath $modules -Recurse -Force
  }

  if ($Purge) {
    Write-Host 'Purging secrets, .env and local cache...'
    $envFile = Join-Path $root '.env'
    if (Test-Path $envFile) { Remove-Item -LiteralPath $envFile -Force }
    $secretFiles = @()
    $secretFiles += Get-ChildItem -Path (Join-Path $root 'secrets') -Filter '*.env' -File -ErrorAction SilentlyContinue
    $secretFiles += Get-ChildItem -Path (Join-Path $root 'secrets\devices') -Filter '*.env' -File -ErrorAction SilentlyContinue
    foreach ($file in $secretFiles) { Remove-Item -LiteralPath $file.FullName -Force }
    $cache = Join-Path $root '.cache'
    if (Test-Path $cache) { Remove-Item -LiteralPath $cache -Recurse -Force }
  } else {
    Write-Host 'Kept: .env, secrets/, .cache/ (use -Purge to delete them).'
  }

  Write-Host ''
  Write-Host 'Client entries were not modified. Remove the "hikvision" entry from each client if needed.'
  Write-Host 'Done.'
  Write-Host ''
} finally {
  Pop-Location
}

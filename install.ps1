#requires -Version 5.1
<#
  HikMCP installer for Windows.

  Usage (from the unpacked folder):
    powershell -ExecutionPolicy Bypass -File .\install.ps1
    powershell -ExecutionPolicy Bypass -File .\install.ps1 -WithKnowledge

  It installs dependencies, builds dist/, optionally syncs the manual corpus
  and runs the local onboarding. It never asks for or prints credentials.
#>
[CmdletBinding()]
param(
  [switch]$WithKnowledge,
  [switch]$SkipBuild,
  [switch]$SkipOnboard
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $root

function Invoke-Pnpm {
  param([string[]]$CommandArgs)
  if ($script:UseCorepack) {
    & corepack pnpm @CommandArgs
  } else {
    & pnpm @CommandArgs
  }
  if ($LASTEXITCODE -ne 0) {
    throw "pnpm $($CommandArgs -join ' ') failed with exit code $LASTEXITCODE"
  }
}

try {
  Write-Host ''
  Write-Host 'HikMCP installer'
  Write-Host '================'

  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw 'Node.js is not installed. Install Node >= 22.12 from https://nodejs.org and reopen the terminal.'
  }
  $nodeVersion = (& node -v).Trim()
  $parsed = [version]($nodeVersion.TrimStart('v'))
  if ($parsed -lt [version]'22.12.0') {
    throw "Node $nodeVersion is older than 22.12. Install a current Node LTS and reopen the terminal."
  }
  Write-Host "  ok  Node $nodeVersion"

  $script:UseCorepack = $false
  if (Get-Command pnpm -ErrorAction SilentlyContinue) {
    $pnpmVersion = (& pnpm --version).Trim()
  } elseif (Get-Command corepack -ErrorAction SilentlyContinue) {
    $script:UseCorepack = $true
    $pnpmVersion = (& corepack pnpm --version).Trim()
  } else {
    throw 'pnpm is not available. Run: corepack enable   (or install pnpm 10.34.6).'
  }
  Write-Host "  ok  pnpm $pnpmVersion"

  Write-Host ''
  Write-Host 'Installing dependencies...'
  Invoke-Pnpm @('install', '--frozen-lockfile')

  if (-not $SkipBuild) {
    Write-Host ''
    Write-Host 'Building servers...'
    Invoke-Pnpm @('-r', '--if-present', 'build')
  }

  if ($WithKnowledge) {
    Write-Host ''
    Write-Host 'Syncing the manual corpus (soft mode)...'
    Invoke-Pnpm @('sync-knowledge', '--soft')
  } else {
    Write-Host '  info  corpus skipped; run pnpm sync-knowledge when you want the manuals.'
  }

  if (-not $SkipOnboard) {
    Write-Host ''
    & node scripts/onboard.mjs
    if ($LASTEXITCODE -ne 0) {
      throw 'onboarding reported errors; fix them and run: pnpm onboard'
    }
  }

  Write-Host ''
  Write-Host 'Installation finished.'
  Write-Host 'Next steps:'
  Write-Host '  1. pnpm setup-hikcentral   (guided credentials, never in chat)'
  Write-Host '  2. pnpm setup-clients --only claude,cursor,opencode --profile operator --yes'
  Write-Host '  3. pnpm health --save'
  Write-Host '  4. pnpm evidence --pdf'
  Write-Host ''
} finally {
  Pop-Location
}

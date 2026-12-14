# Local setup for Windows (PowerShell): checks Node 22, installs packages, seeds demo data, runs tests.
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error 'Node.js is not installed. Install Node 22 LTS from https://nodejs.org (or: winget install OpenJS.NodeJS.LTS).'
}
$v = (node -p "process.versions.node").Split('.')
if ([int]$v[0] -lt 22 -or ([int]$v[0] -eq 22 -and [int]$v[1] -lt 13)) {
  Write-Error "Node $(node -v) found; this app needs Node 22.13 or later (it uses the built-in SQLite driver)."
}

Write-Host '> Installing packages'
npm ci --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { npm install --no-audit --no-fund }

Write-Host '> Seeding the synthetic demo database (about 20 seconds)'
npm run --silent reset
npm run --silent seed

Write-Host '> Running the tests'
npm test --silent

Write-Host ''
Write-Host 'Done. Start the app with:  npm run dev'
Write-Host 'Then open http://localhost:5173 and pick a demo user.'

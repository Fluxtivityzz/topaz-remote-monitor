[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$homePath = Join-Path $PSScriptRoot 'data\acme'
$config = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'data\preview-direct.json') -Raw | ConvertFrom-Json
if (!$config.enabled) { return }
$module = Get-ChildItem -LiteralPath (Join-Path $homePath 'modules\Posh-ACME') -Directory |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (!$module) { throw 'Posh-ACME is missing from data\acme\modules' }
$env:POSHACME_HOME = Join-Path $homePath 'state'
Import-Module (Join-Path $module.FullName 'Posh-ACME.psd1')
Set-PAServer LE_PROD | Out-Null
Submit-Renewal -MainDomain ([uri]$config.origin).DnsSafeHost | Out-Null

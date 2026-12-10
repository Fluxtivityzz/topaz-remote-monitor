[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$stateDirectory = Join-Path $PSScriptRoot 'data'
$settingsFile = Join-Path $stateDirectory 'settings.json'
$settings = if (Test-Path -LiteralPath $settingsFile -PathType Leaf) { Get-Content -LiteralPath $settingsFile -Raw | ConvertFrom-Json }
$dataDirectory = if ($env:TOPAZ_DATA_DIR) { $env:TOPAZ_DATA_DIR } elseif ($settings.DataDirectory) { $settings.DataDirectory } else { $stateDirectory }
if (![IO.Path]::IsPathRooted($dataDirectory)) { $dataDirectory = Join-Path $PSScriptRoot $dataDirectory }
$homePath = Join-Path $stateDirectory 'acme'
$configFile = Join-Path $dataDirectory 'remote-access.json'
if (!(Test-Path -LiteralPath $configFile -PathType Leaf)) { $configFile = Join-Path $dataDirectory 'preview-direct.json' }
if (!(Test-Path -LiteralPath $configFile -PathType Leaf)) { return }
$config = Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json
if (!$config.enabled) { return }
$domain = if ($config.domain) { $config.domain } else { ([uri]$config.origin).DnsSafeHost }
$module = Get-ChildItem -LiteralPath (Join-Path $homePath 'modules\Posh-ACME') -Directory |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (!$module) { throw 'Posh-ACME is missing from data\acme\modules' }
$env:POSHACME_HOME = Join-Path $homePath 'state'
Import-Module (Join-Path $module.FullName 'Posh-ACME.psd1')
Set-PAServer LE_PROD | Out-Null
Submit-Renewal -MainDomain $domain | Out-Null

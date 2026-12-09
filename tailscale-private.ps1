[CmdletBinding()]
param(
    [ValidateSet('Status','Enable','Disable')][string]$Mode = 'Status',
    [ValidateRange(1,65535)][int]$Port = 8765
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$tailscale = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'

function Invoke-Tailscale([string[]]$Arguments) {
    $ErrorActionPreference = 'Continue'
    $lines = @(& $tailscale @Arguments 2>&1)
    [pscustomobject]@{ Code = $LASTEXITCODE; Output = ($lines | ForEach-Object ToString) -join [Environment]::NewLine }
}

$result = [ordered]@{ Installed = $false; Connected = $false; CanInspect = $false; PrivateUrl = ''; HostName = ''; Message = ''; AuthorizationUrl = '' }
if (-not (Test-Path -LiteralPath $tailscale -PathType Leaf)) {
    $result.Message = 'Tailscale is not installed.'
    $result | ConvertTo-Json -Compress
    return
}

$result.Installed = $true
$deviceStatus = Invoke-Tailscale @('status', '--json')
$device = if ($deviceStatus.Code -eq 0 -and $deviceStatus.Output) { $deviceStatus.Output | ConvertFrom-Json }
$dns = ([string]$device.Self.DNSName).TrimEnd('.')
if ($device.BackendState -ne 'Running' -or $dns -notmatch '^[a-z0-9.-]+\.ts\.net$') {
    $result.Message = 'Sign in to Tailscale and enable its DNS name before configuring Serve.'
    $result | ConvertTo-Json -Compress
    return
}
$result.Connected = $true
$result.HostName = $dns

$serveStatus = Invoke-Tailscale @('serve', 'status', '--json')
if ($serveStatus.Code -ne 0) {
    $result.Message = 'Serve status is unavailable to this account. The configuration button can request administrator access.'
    $result | ConvertTo-Json -Compress
    return
}
$config = if ($serveStatus.Output.Trim()) { $serveStatus.Output | ConvertFrom-Json }
$result.CanInspect = $true

$endpoint = $dns + ':443'
$target = "http://127.0.0.1:$Port"
$url = "https://$dns/"
$route = if ($config.Web) { $config.Web.PSObject.Properties[$endpoint] }
$handler = if ($route.Value.Handlers) { $route.Value.Handlers.PSObject.Properties['/'] }
$forward = if ($handler) { $handler.Value.Proxy }
$public = @($config.AllowFunnel.PSObject.Properties | Where-Object { $_.Name -like '*:443' -and $_.Value }).Count -gt 0
$expected = $forward -in $target, "http://localhost:$Port"
$ownsTarget = $false
if ($expected -or $Mode -ne 'Status') {
    $controller = Join-Path $PSScriptRoot 'monitor-control.ps1'
    $local = & $controller -Mode Status | ConvertFrom-Json
    $ownsTarget = $local.ActivePort -eq $Port
}
if (-not $public -and $expected -and $ownsTarget) { $result.PrivateUrl = $url }

if ($Mode -eq 'Status') {
    $result | ConvertTo-Json -Compress
    return
}

if ($public) { throw 'Port 443 has a public Funnel. This application only configures private Serve.' }
if (-not $ownsTarget) { throw 'Start this Topaz Monitor instance before changing private access.' }
if ($Mode -eq 'Disable') {
    if (-not $expected) { throw 'No matching Topaz Monitor HTTPS route was found.' }
    $operation = Invoke-Tailscale @('serve','--https=443','--set-path=/','off')
} else {
    if ($expected) {
        $result.Message = 'Private HTTPS is already configured.'
        $result | ConvertTo-Json -Compress
        return
    }
    $tcp = if ($config.TCP) { $config.TCP.PSObject.Properties['443'] }
    $otherWeb = @($config.Web.PSObject.Properties | Where-Object { $_.Name -like '*:443' }).Count -gt 0
    if ($tcp -or $otherWeb) { throw 'Another service is already configured on Tailscale HTTPS port 443.' }
    $operation = Invoke-Tailscale @('serve','--bg','--yes','--https=443','--set-path=/',$target)
}

$auth = [regex]::Match($operation.Output, 'https://login\.tailscale\.com/f/serve\?[A-Za-z0-9=&_%.-]+')
if ($auth.Success) { $result.AuthorizationUrl = $auth.Value }
elseif ($operation.Code -ne 0) { throw $operation.Output }
else {
    $result.PrivateUrl = if ($Mode -eq 'Enable') { $url } else { '' }
    $result.Message = if ($Mode -eq 'Enable') { 'Private HTTPS is enabled.' } else { 'Private HTTPS is disabled.' }
}
$result | ConvertTo-Json -Compress

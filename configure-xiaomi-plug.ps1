$ErrorActionPreference = 'Stop'
$ip = (Read-Host 'Plug LAN IPv4 address').Trim()
if ($ip -notmatch '^\d{1,3}(\.\d{1,3}){3}$' -or @($ip.Split('.') | Where-Object { [int]$_ -gt 255 }).Count) {
    throw 'Enter the plug IPv4 address as shown in Xiaomi Home.'
}
$ip = ($ip.Split('.') | ForEach-Object { [int]$_ }) -join '.'
$token = Read-Host 'Plug device token (32 hexadecimal characters)' -AsSecureString
$entry = [pscredential]::new($ip, $token)
if ($entry.GetNetworkCredential().Password -notmatch '^[0-9a-fA-F]{32}$') {
    throw 'The device token must contain exactly 32 hexadecimal characters.'
}
$directory = if ($env:TOPAZ_DATA_DIR) { $env:TOPAZ_DATA_DIR } else { Join-Path $PSScriptRoot 'data' }
New-Item -ItemType Directory -Path $directory -Force | Out-Null
$entry | Export-Clixml -LiteralPath (Join-Path $directory 'xiaomi-plug.credential.xml')
Write-Host 'Plug settings saved for this Windows user.'

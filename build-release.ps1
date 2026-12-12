[CmdletBinding()]
param([string]$OutputDirectory)

$ErrorActionPreference = 'Stop'
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $PSScriptRoot 'dist' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$node = Join-Path $PSScriptRoot 'runtime\node.exe'
$license = Join-Path $PSScriptRoot 'runtime\LICENSE'
$cpuRuntime = Join-Path $PSScriptRoot 'runtime\cpu-temperature'
if (-not (Test-Path -LiteralPath $node -PathType Leaf) -or -not (Test-Path -LiteralPath $license -PathType Leaf)) {
    throw 'Place the official Windows x64 Node.js executable and its matching LICENSE in runtime/.'
}
if ((Get-AuthenticodeSignature -LiteralPath $node).Status -ne 'Valid') {
    throw 'The Node.js Authenticode signature could not be validated.'
}
if (-not (Test-Path -LiteralPath (Join-Path $cpuRuntime 'CpuTemperatureProbe.exe') -PathType Leaf) -or
    -not (Test-Path -LiteralPath (Join-Path $cpuRuntime 'LibreHardwareMonitor-NOTICES.txt') -PathType Leaf)) {
    throw 'Run prepare-cpu-temperature.ps1 to build the CPU sensor component first.'
}
$runtime = (& $node -p "JSON.stringify({arch:process.arch,version:process.version,sqlite:!!require('node:sqlite').DatabaseSync})") | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $runtime.arch -ne 'x64' -or -not $runtime.sqlite) {
    throw 'An x64 Node.js runtime with node:sqlite is required.'
}

New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$out = (Resolve-Path -LiteralPath $OutputDirectory).ProviderPath
$buildPattern = '^\.build-(\d{1,9})-[a-f0-9]{32}$'
$outPrefix = $out.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
foreach ($old in Get-ChildItem -LiteralPath $out -Directory -Force -Filter '.build-*') {
    if ($old.Name -match $buildPattern -and -not (Get-Process -Id ([int]$Matches[1]) -ErrorAction SilentlyContinue) -and
        ($old.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
        $oldPath = (Resolve-Path -LiteralPath $old.FullName).ProviderPath
        if ($oldPath.StartsWith($outPrefix, [StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $oldPath -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
$staging = Join-Path $out ('.build-' + $PID + '-' + [Guid]::NewGuid().ToString('N'))
$bundle = Join-Path $staging 'Topaz Monitor'
$bundleRuntime = Join-Path $bundle 'runtime'
$archive = Join-Path $out 'Topaz-Remote-Monitor-Windows-x64.zip'
$temporaryZip = Join-Path $staging 'bundle.zip'
$sources = @('TopazMonitorLauncher.cs','WindowsProcessJob.cs','DesktopServices.cs','DesktopBackup.cs','MonitorDesktop.cs','MonitorRemoteSettings.cs','DesktopRemoteClient.cs','DesktopAppearance.cs','DesktopFields.cs','DesktopShell.cs','DesktopNotifications.cs','XiaomiSetupWindow.cs')
$payload = $sources + @(
    'README.md','build-release.ps1','build-icon.ps1','TopazMonitor.ico','TopazMonitor.manifest','DesktopTheme.xaml','index.html','app.js','style.css','monitor.mjs','monitor-settings.mjs','configuration-history.mjs',
    'monitor-control.ps1','tailscale-private.ps1','topaz-log.mjs','video-preview.mjs','video-preview.js','mp4-live.mjs','preview-direct.mjs',
    'smooth-preview.mjs','smooth-player.js','preview-storage.mjs',
    'preview-cache.js','preview-cache-worker.js','preview-bookmarks.js','preview-difference.js','preview-navigation.js','history-readings.js','renew-preview-certificate.ps1','cpu-temperature.ps1','windows-gpu.ps1',
    'CpuTemperatureProbe.cs','prepare-cpu-temperature.ps1','install-cpu-temperature.ps1',
    'xiaomi-plug.mjs','xiaomi-cloud.mjs','xiaomi-setup.mjs','xiaomi-cloud-LICENSE','windows-credentials.mjs','configure-xiaomi-plug.ps1',
    'remote-access.mjs','remote-auth.mjs','remote-login.html','remote-login.css','remote-client.js'
)

try {
    New-Item -ItemType Directory -Path $bundleRuntime -Force | Out-Null
    foreach ($file in $payload) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $bundle
    }
    $vendor = New-Item -ItemType Directory -Path (Join-Path $bundle 'vendor')
    foreach ($file in @('qrcode-generator-2.0.4.mjs', 'qrcode-generator-LICENSE.txt')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "vendor\$file") -Destination $vendor.FullName
    }
    $bundleDocs = New-Item -ItemType Directory -Path (Join-Path $bundle 'docs')
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'docs\guide.md') -Destination $bundleDocs.FullName
    $bundleImages = New-Item -ItemType Directory -Path (Join-Path $bundle 'docs\assets')
    foreach ($file in @('banner.svg', 'dashboard.png', 'desktop-remote.png')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "docs\assets\$file") -Destination $bundleImages.FullName
    }
    $bundleFonts = New-Item -ItemType Directory -Path (Join-Path $bundle 'fonts')
    foreach ($file in @('noto-sans-sc-ui-v1.woff2', 'noto-sans-sc-OFL.txt', 'build-web-font.py')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "fonts\$file") -Destination $bundleFonts.FullName
    }
    Copy-Item -LiteralPath $node,$license -Destination $bundleRuntime
    $bundleCpu = New-Item -ItemType Directory -Path (Join-Path $bundleRuntime 'cpu-temperature')
    Get-ChildItem -LiteralPath $cpuRuntime -File | Where-Object { $_.Name -eq 'CpuTemperatureProbe.exe' -or
        $_.Extension -eq '.dll' -or $_.Name -like 'LibreHardwareMonitor-*.txt' } |
        Copy-Item -Destination $bundleCpu.FullName
    $manifestFile = Join-Path $cpuRuntime 'probe-manifest.json'
    foreach ($entry in (Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json).files) {
        if ($entry.name -notmatch '^(CpuTemperatureProbe\.exe|[\w.-]+\.dll)$' -or
            (Get-FileHash -LiteralPath (Join-Path $bundleCpu.FullName $entry.name) -Algorithm SHA256).Hash -ne $entry.sha256) {
            throw 'CPU temperature component failed integrity verification.'
        }
    }
    Copy-Item -LiteralPath $manifestFile -Destination $bundleCpu.FullName
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $wpf = Join-Path (Split-Path -Parent $compiler) 'WPF'
    $exe = Join-Path $bundle 'Topaz Monitor.exe'
    $compile = @(
        '/nologo','/warnaserror','/target:winexe','/platform:x64','/codepage:65001',
        '/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll','/reference:System.Web.Extensions.dll','/reference:System.Xaml.dll','/reference:System.IO.Compression.dll','/reference:System.IO.Compression.FileSystem.dll',
        "/reference:$wpf\WindowsBase.dll","/reference:$wpf\PresentationCore.dll","/reference:$wpf\PresentationFramework.dll",
        "/resource:$(Join-Path $bundle 'DesktopTheme.xaml'),DesktopTheme.xaml",
        "/resource:$(Join-Path $bundle 'TopazMonitor.ico'),TopazMonitor.ico",
        "/win32icon:$(Join-Path $bundle 'TopazMonitor.ico')",
        "/win32manifest:$(Join-Path $bundle 'TopazMonitor.manifest')","/out:$exe"
    ) + ($sources | ForEach-Object { Join-Path $bundle $_ })
    & $compiler @compile
    if ($LASTEXITCODE -ne 0) { throw "C# compilation failed with exit code $LASTEXITCODE." }

    [IO.Compression.ZipFile]::CreateFromDirectory($bundle, $temporaryZip, [IO.Compression.CompressionLevel]::Optimal, $true)
    if (Test-Path -LiteralPath $archive) {
        [IO.File]::Replace($temporaryZip, $archive, (Join-Path $staging 'previous.zip'), $true)
    }
    else { [IO.File]::Move($temporaryZip, $archive) }
    [pscustomobject]@{
        Archive = $archive
        Bytes = (Get-Item -LiteralPath $archive).Length
        Sha256 = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
        Node = $runtime.version
    } | ConvertTo-Json -Compress
} finally {
    if (Test-Path -LiteralPath $staging) {
        $resolved = (Resolve-Path -LiteralPath $staging).ProviderPath
        if ($resolved.StartsWith($outPrefix, [StringComparison]::OrdinalIgnoreCase) -and
            (Split-Path -Leaf $resolved) -match $buildPattern) {
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
}

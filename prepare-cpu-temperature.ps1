[CmdletBinding()]
param([string]$SourceArchive)

$ErrorActionPreference = 'Stop'
$version = 'v0.9.6'
$release = "https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/releases/download/$version"
$source = "https://raw.githubusercontent.com/LibreHardwareMonitor/LibreHardwareMonitor/$version"
$destination = New-Item -ItemType Directory -Path (Join-Path $PSScriptRoot 'runtime\cpu-temperature') -Force
$scratch = New-Item -ItemType Directory -Path (Join-Path $PSScriptRoot ('dist\cpu-build-' + [guid]::NewGuid().ToString('N'))) -Force
$resolvedScratch = $scratch.FullName
$expectedPrefix = (Join-Path $PSScriptRoot 'dist\cpu-build-')

function Download([string]$Url, [string]$Path) {
    & curl.exe -fLsS --max-time 75 $Url -o $Path
    if ($LASTEXITCODE -ne 0) { throw "Download failed: $Url" }
}

try {
    if (-not $SourceArchive) {
        $SourceArchive = Join-Path $resolvedScratch 'LibreHardwareMonitor.zip'
        Download "$release/LibreHardwareMonitor.zip" $SourceArchive
    }
    if ((Get-FileHash -LiteralPath $SourceArchive -Algorithm SHA256).Hash -ne
            '086d9f1b5a99e643edc2cfaaac16051685b551e4c5ac0b32a57c58c0e529c001') {
        throw 'Unexpected Libre Hardware Monitor archive checksum.'
    }
    $expanded = Join-Path $resolvedScratch 'library'
    Expand-Archive -LiteralPath $SourceArchive -DestinationPath $expanded
    $appLibraries = @('Aga.Controls.dll', 'Microsoft.Win32.TaskScheduler.dll', 'OxyPlot.dll', 'OxyPlot.WindowsForms.dll')
    $libraries = @(Get-ChildItem -LiteralPath $expanded -Filter '*.dll' | Where-Object Name -NotIn $appLibraries)
    $libraries | Copy-Item -Destination $destination.FullName -Force
    Download "$source/LICENSE" (Join-Path $destination.FullName 'LibreHardwareMonitor-LICENSE.txt')
    Download "$source/THIRD-PARTY-NOTICES.txt" (Join-Path $destination.FullName 'LibreHardwareMonitor-NOTICES.txt')
    "LibreHardwareMonitorLib $version`r`nhttps://github.com/LibreHardwareMonitor/LibreHardwareMonitor/tree/$version" |
        Set-Content -LiteralPath (Join-Path $destination.FullName 'LibreHardwareMonitor-SOURCE.txt') -Encoding ASCII
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    & $compiler /nologo /warnaserror /target:winexe /platform:x64 "/reference:$($destination.FullName)\LibreHardwareMonitorLib.dll" `
        "/out:$($destination.FullName)\CpuTemperatureProbe.exe" (Join-Path $PSScriptRoot 'CpuTemperatureProbe.cs')
    if ($LASTEXITCODE -ne 0) { throw 'CPU temperature probe compilation failed.' }
    $files = @('CpuTemperatureProbe.exe') + @($libraries.Name) | ForEach-Object {
        @{ name = $_; sha256 = (Get-FileHash -LiteralPath (Join-Path $destination.FullName $_) -Algorithm SHA256).Hash }
    }
    @{ version = 1; files = @($files) } | ConvertTo-Json -Depth 4 |
        Set-Content -LiteralPath (Join-Path $destination.FullName 'probe-manifest.json') -Encoding ASCII
} finally {
    if ($resolvedScratch.StartsWith($expectedPrefix, [StringComparison]::OrdinalIgnoreCase) -and
        (Split-Path -Leaf $resolvedScratch) -match '^cpu-build-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $resolvedScratch -Recurse -Force
    }
}

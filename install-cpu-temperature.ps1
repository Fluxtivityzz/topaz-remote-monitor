[CmdletBinding()]
param([switch]$Elevated, [switch]$Disable)

$ErrorActionPreference = 'Stop'
if (-not $Elevated) {
    $windowsPowerShell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "' + $PSCommandPath + '" -Elevated'
    if ($Disable) { $arguments += ' -Disable' }
    $setup = Start-Process -FilePath $windowsPowerShell -ArgumentList $arguments -Verb RunAs -WindowStyle Hidden -Wait -PassThru
    exit $setup.ExitCode
}

$taskName = 'Topaz Remote Monitor CPU Temperature'
$destination = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Topaz Remote Monitor CPU Temperature'
if ((Get-Item -LiteralPath $destination -ErrorAction SilentlyContinue).Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 6 }
$running = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($Disable) {
    if ($running) {
        Stop-ScheduledTask -InputObject $running -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -InputObject $running -Confirm:$false
    }
    if (Test-Path -LiteralPath $destination) {
        $reading = Join-Path $destination 'reading.txt'
        Remove-Item -LiteralPath $reading -Force -ErrorAction SilentlyContinue
    }
    exit 0
}
if (-not (Test-Path -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Services\PawnIO')) { exit 4 }

$source = Join-Path $PSScriptRoot 'runtime\cpu-temperature'
$probeName = 'CpuTemperatureProbe.exe'
$manifest = Join-Path $source 'probe-manifest.json'
if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { exit 5 }
$payload = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
$names = @($payload.files | ForEach-Object name)
if ($payload.version -ne 1 -or $names.Count -gt 48 -or $probeName -notin $names -or
    'LibreHardwareMonitorLib.dll' -notin $names -or @($names | Sort-Object -Unique).Count -ne $names.Count) { exit 8 }
$transaction = [Guid]::NewGuid().ToString('N')
$staged = "$destination.staging-$transaction"
$previous = "$destination.previous-$transaction"
$registered = $false
$stopped = $false
$switched = $false
$committed = $false
$oldTask = if ($running) { Export-ScheduledTask -TaskName $taskName -TaskPath '\' }
$wasActive = $running.State -in 'Running', 'Queued'

function Clear-ProbeFolder([string]$folder) {
    if (-not (Test-Path -LiteralPath $folder)) { return }
    $resolved = (Resolve-Path -LiteralPath $folder).ProviderPath
    if ($resolved -in @($staged, $previous) -and $resolved.StartsWith("$destination.", [StringComparison]::OrdinalIgnoreCase) -and
        ((Get-Item -LiteralPath $resolved).Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
        Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction SilentlyContinue
    }
}

try {
    New-Item -ItemType Directory -Path $staged | Out-Null
    foreach ($entry in $payload.files) {
        if ($entry.name -notmatch '^(CpuTemperatureProbe\.exe|[A-Za-z0-9][A-Za-z0-9_.-]+\.dll)$' -or
            $entry.sha256 -notmatch '^[0-9A-Fa-f]{64}$') { exit 8 }
        $from = Join-Path $source $entry.name
        $to = Join-Path $staged $entry.name
        if (-not (Test-Path -LiteralPath $from -PathType Leaf)) { exit 5 }
        if ((Get-Item -LiteralPath $from).Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 8 }
        Copy-Item -LiteralPath $from -Destination $to
        if ((Get-FileHash -LiteralPath $to -Algorithm SHA256).Hash -ne $entry.sha256) { exit 8 }
    }
    $check = Start-Process -FilePath (Join-Path $staged $probeName) -WorkingDirectory $staged -ArgumentList '--once' -WindowStyle Hidden -PassThru
    if (-not $check.WaitForExit(12000)) { $check.Kill(); exit 7 }
    if ($check.ExitCode -ne 0) { exit 7 }
    if ($wasActive) {
        Stop-ScheduledTask -InputObject $running
        $stopped = $true
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            if ((Get-ScheduledTask -TaskName $taskName -TaskPath '\').State -notin 'Running', 'Queued') { break }
            Start-Sleep -Milliseconds 250
        }
    }
    if (Test-Path -LiteralPath $destination) { Move-Item -LiteralPath $destination -Destination $previous }
    Move-Item -LiteralPath $staged -Destination $destination
    $switched = $true
    $action = New-ScheduledTaskAction -Execute (Join-Path $destination $probeName) -Argument '--installed' -WorkingDirectory $destination
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $trigger = New-ScheduledTaskTrigger -AtLogOn
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    $registered = $true
    Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Trigger $trigger -Settings $settings -Description 'Writes a local CPU package temperature sample. No network access.' -Force | Out-Null
    Start-ScheduledTask -TaskName $taskName -TaskPath '\'
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        $reading = Get-Content -LiteralPath (Join-Path $destination 'reading.txt') -ErrorAction SilentlyContinue
        if (($reading -join ' ') -match '\s[-+]?\d+(\.\d+)?$') { $committed = $true; break }
        Start-Sleep -Milliseconds 250
    }
    if (-not $committed) { exit 7 }
} finally {
    if ($committed) { Clear-ProbeFolder $previous }
    else {
        if ($registered) {
            Stop-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
            Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false -ErrorAction SilentlyContinue
        }
        if ($switched) { Move-Item -LiteralPath $destination -Destination $staged }
        if (Test-Path -LiteralPath $previous) { Move-Item -LiteralPath $previous -Destination $destination }
        if ($registered -and $oldTask) { Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Xml $oldTask -Force | Out-Null }
        if (($stopped -or $registered) -and $wasActive) { Start-ScheduledTask -TaskName $taskName -TaskPath '\' }
    }
    Clear-ProbeFolder $staged
}
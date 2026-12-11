[CmdletBinding()]
param(
    [ValidateSet('InstallStartup', 'SyncTrayStartup', 'StartMonitor', 'RunMonitor', 'StopMonitor', 'Status', 'SaveCredential')]
    [string]$Mode = 'Status',
    [switch]$Manual,
    [switch]$Managed,
    [ValidateSet('Xiaomi','HomeAssistant')][string]$Credential
)

$ErrorActionPreference = 'Stop'
if ($Mode -eq 'SaveCredential') { [Console]::InputEncoding = [Text.UTF8Encoding]::new($false) }
if ($Mode -ne 'RunMonitor') { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) }
$launcher = Join-Path $PSScriptRoot 'Topaz Monitor.exe'
$serverScript = Join-Path $PSScriptRoot 'monitor.mjs'
$stateDirectory = Join-Path $PSScriptRoot 'data'
$settingsFile = Join-Path $stateDirectory 'settings.json'
$rollbackFile = Join-Path $stateDirectory 'settings.rollback.json'
if ($Mode -eq 'RunMonitor' -and (Test-Path -LiteralPath $rollbackFile -PathType Leaf)) {
    $applyLock = $null
    try {
        $applyLock = [IO.File]::Open((Join-Path $stateDirectory 'settings.apply.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [IO.IOException] {
        # The desktop currently owns the apply transaction.
    }
    if ($applyLock) {
        try {
            if (Test-Path -LiteralPath $rollbackFile -PathType Leaf) {
                if (Test-Path -LiteralPath $settingsFile) { [IO.File]::Replace($rollbackFile, $settingsFile, $null) }
                else { [IO.File]::Move($rollbackFile, $settingsFile) }
            }
        } finally { $applyLock.Dispose() }
    }
}
$settings = if (Test-Path -LiteralPath $settingsFile) {
    Get-Content -LiteralPath $settingsFile -Raw -Encoding UTF8 | ConvertFrom-Json
}
$port = if ($env:TOPAZ_PORT) { [int]$env:TOPAZ_PORT } elseif ($settings.Port) { [int]$settings.Port } else { 8765 }
$dataDirectory = if ($env:TOPAZ_DATA_DIR) { $env:TOPAZ_DATA_DIR } elseif ($settings.DataDirectory) { $settings.DataDirectory } else { $stateDirectory }
if (-not [IO.Path]::IsPathRooted($dataDirectory)) { $dataDirectory = Join-Path $PSScriptRoot $dataDirectory }
$quotedScript = ('"{0}"' -f $serverScript)

function Find-Node {
    $bundled = Join-Path $PSScriptRoot 'runtime\node.exe'
    if (Test-Path -LiteralPath $bundled -PathType Leaf) { return $bundled }
    (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
}

function Get-TaskName {
    $legacy = Get-ScheduledTask -TaskName 'Topaz Monitor' -TaskPath '\' -ErrorAction SilentlyContinue
    if ($legacy -and ($legacy.Actions | Where-Object { $_.WorkingDirectory -eq $PSScriptRoot -or $_.Execute -eq $launcher })) {
        return 'Topaz Monitor'
    }
    $hasher = [Security.Cryptography.SHA256]::Create()
    try {
        $key = $hasher.ComputeHash([Text.Encoding]::UTF8.GetBytes($PSScriptRoot.ToLowerInvariant()))
        'Topaz Monitor ' + ([BitConverter]::ToString($key, 0, 6) -replace '-', '')
    } finally { $hasher.Dispose() }
}

function Get-ProjectProcesses {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $arguments = ([string]$_.CommandLine).TrimEnd()
        $arguments.EndsWith($quotedScript, [StringComparison]::OrdinalIgnoreCase) -or
        $arguments.EndsWith(" $serverScript", [StringComparison]::OrdinalIgnoreCase)
    }
}

function Get-Listeners {
    Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -in '127.0.0.1', '0.0.0.0' }
}

function Register-MonitorTask([bool]$automatic) {
    if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw "Missing launcher: $launcher" }
    $account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $settingsOptions = @{
        StartWhenAvailable = $true
        MultipleInstances = 'IgnoreNew'
        ExecutionTimeLimit = [TimeSpan]::Zero
        AllowStartIfOnBatteries = $true
        DontStopIfGoingOnBatteries = $true
        RestartCount = 3
        RestartInterval = New-TimeSpan -Minutes 1
    }
    $taskOptions = @{
        TaskName = $taskName
        Action = New-ScheduledTaskAction -Execute $launcher -Argument '--monitor' -WorkingDirectory $PSScriptRoot
        Principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
        Settings = New-ScheduledTaskSettingsSet @settingsOptions
        Description = 'Runs the private Topaz Monitor dashboard.'
    }
    if ($automatic) { $taskOptions.Trigger = New-ScheduledTaskTrigger -AtLogOn -User $account }
    Register-ScheduledTask @taskOptions -Force | Out-Null
}

function Test-LoginStartup($scheduled) {
    $scheduled -and $scheduled.Settings.Enabled -and
        [bool]($scheduled.Triggers | Where-Object { $_.Enabled -and $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' })
}

function Register-TrayTask {
    if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw "Missing launcher: $launcher" }
    $account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $traySettings = @{
        StartWhenAvailable = $true
        MultipleInstances = 'IgnoreNew'
        ExecutionTimeLimit = [TimeSpan]::Zero
        AllowStartIfOnBatteries = $true
        DontStopIfGoingOnBatteries = $true
    }
    $options = @{
        TaskName = $trayTaskName
        Action = New-ScheduledTaskAction -Execute $launcher -Argument '--tray' -WorkingDirectory $PSScriptRoot
        Trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
        Principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
        Settings = New-ScheduledTaskSettingsSet @traySettings
        Description = 'Shows the Topaz Monitor tray icon at Windows sign-in.'
    }
    Register-ScheduledTask @options -Force | Out-Null
}

function Save-Credential {
    if (-not $Credential) { throw 'Specify the credential type.' }
    $credentialData = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $user = [string]$credentialData.Username
    $secret = [string]$credentialData.Password
    $file = if ($Credential -eq 'Xiaomi') { 'xiaomi-plug.credential.xml' } else { 'home-assistant.credential.xml' }
    $path = Join-Path $dataDirectory $file
    if ($Credential -eq 'Xiaomi') {
        if ($user -notmatch '^\d{1,3}(\.\d{1,3}){3}$' -or ($user.Split('.') | Where-Object { [int]$_ -gt 255 })) {
            throw 'Enter a valid Xiaomi plug IPv4 address.'
        }
        $user = ($user.Split('.') | ForEach-Object { [int]$_ }) -join '.'
        if (-not $secret -and (Test-Path -LiteralPath $path)) {
            $secret = (Import-Clixml -LiteralPath $path).GetNetworkCredential().Password
        }
        if ($secret -notmatch '^[0-9a-fA-F]{32}$') { throw 'Enter a 32-digit hexadecimal Xiaomi device token.' }
    } else {
        $user = 'Home Assistant'
        if ([string]::IsNullOrWhiteSpace($secret) -or $secret -match '\s') { throw 'Enter a valid Home Assistant access token.' }
    }
    $entry = [pscredential]::new($user, (ConvertTo-SecureString $secret -AsPlainText -Force))
    New-Item -ItemType Directory -Path $dataDirectory -Force | Out-Null
    $temporary = "$path.$([Guid]::NewGuid().ToString('N')).tmp"
    try {
        $entry | Export-Clixml -LiteralPath $temporary
        if (Test-Path -LiteralPath $path) {
            $previous = "$temporary.previous"
            [IO.File]::Replace($temporary, $path, $previous, $true)
            Remove-Item -LiteralPath $previous -Force
        } else { [IO.File]::Move($temporary, $path) }
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
    }
}

if ($Mode -eq 'SaveCredential') {
    Save-Credential
    return
}

$nodePath = Find-Node
if ($Mode -eq 'RunMonitor') {
    if ($Managed) { $env:TOPAZ_MONITOR_MANAGED = '1' }
    New-Item -ItemType Directory -Path $stateDirectory -Force | Out-Null
    $stderr = Join-Path $stateDirectory 'monitor.stderr.log'
    $env:TOPAZ_MONITOR_LOG_DIRECTORY = $stateDirectory
    try {
        if (-not $nodePath) { throw 'Node.js is missing. Extract the complete release package.' }
        $portListener = Get-Listeners | Where-Object LocalPort -eq $port | Select-Object -First 1
        if ($portListener) {
            if ($portListener.OwningProcess -in @(Get-ProjectProcesses | Select-Object -ExpandProperty ProcessId)) { exit 0 }
            throw "Port $port is already in use."
        }
        $startOptions = @{
            FilePath = $nodePath
            ArgumentList = $quotedScript
            WorkingDirectory = $PSScriptRoot
            NoNewWindow = $true
            PassThru = $true
        }
        $process = Start-Process @startOptions
        try {
            $process.WaitForExit()
            $result = $process.ExitCode
        } finally { $process.Dispose() }
        exit $result
    } catch {
        if ((Test-Path -LiteralPath $stderr) -and (Get-Item -LiteralPath $stderr).Length -ge 2MB) {
            Move-Item -LiteralPath $stderr -Destination "$stderr.previous" -Force
        }
        Add-Content -LiteralPath $stderr -Encoding UTF8 -Value ('{0:s} {1}' -f (Get-Date), $_.Exception.Message)
        exit 1
    }
}

$taskName = Get-TaskName
$task = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
$trayTaskName = "$taskName Tray"
switch ($Mode) {
    'InstallStartup' {
        $trayTask = Get-ScheduledTask -TaskName $trayTaskName -TaskPath '\' -ErrorAction SilentlyContinue
        if ($Manual) {
            if (Test-LoginStartup $trayTask) {
                Disable-ScheduledTask -InputObject $trayTask | Out-Null
            }
            if (-not $task -or $task.Triggers) { Register-MonitorTask $false }
        } else {
            if (-not (Test-LoginStartup $task)) { Register-MonitorTask $true }
            if (-not (Test-LoginStartup $trayTask)) { Register-TrayTask }
        }
    }
    'SyncTrayStartup' {
        if (Test-LoginStartup $task) {
            $trayTask = Get-ScheduledTask -TaskName $trayTaskName -TaskPath '\' -ErrorAction SilentlyContinue
            if (-not (Test-LoginStartup $trayTask)) { Register-TrayTask }
        }
    }
    'StartMonitor' {
        if (-not $nodePath) { throw 'Node.js is missing. Extract the complete release package.' }
        if (-not $task) { Register-MonitorTask $false }
        Start-ScheduledTask -TaskName $taskName -TaskPath '\'
    }
    'StopMonitor' {
        if ($task.State -in 'Running', 'Queued') { Stop-ScheduledTask -TaskName $taskName -TaskPath '\' }
        Get-ProjectProcesses | ForEach-Object {
            Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue | Stop-Process
        }
    }
    'Status' {
        $trayTask = Get-ScheduledTask -TaskName $trayTaskName -TaskPath '\' -ErrorAction SilentlyContinue
        $owned = @(Get-ProjectProcesses | Select-Object -ExpandProperty ProcessId)
        $listeners = @(Get-Listeners)
        $active = $listeners | Where-Object { $_.OwningProcess -in $owned } | Select-Object -First 1
        $lastResult = $null
        if ($task) { $lastResult = (Get-ScheduledTaskInfo -TaskName $taskName -TaskPath '\').LastTaskResult }
        [pscustomobject]@{
            State = if ($task) { $task.State.ToString() } else { 'NotInstalled' }
            AutoStart = (Test-LoginStartup $task) -and (Test-LoginStartup $trayTask)
            ActivePort = if ($active) { [int]$active.LocalPort } else { 0 }
            ProcessId = if ($active) { [int]$active.OwningProcess } else { 0 }
            DesiredPort = $port
            PortInUse = [bool]($listeners | Where-Object { $_.LocalPort -eq $port -and $_.OwningProcess -notin $owned })
            NodeAvailable = [bool]$nodePath
            HWiNFORunning = [bool](Get-Process -Name HWiNFO64 -ErrorAction SilentlyContinue)
            XiaomiConfigured = Test-Path -LiteralPath (Join-Path $dataDirectory 'xiaomi-plug.credential.xml')
            HomeAssistantConfigured = Test-Path -LiteralPath (Join-Path $dataDirectory 'home-assistant.credential.xml')
            LastResult = $lastResult
            TaskName = $taskName
        } | ConvertTo-Json -Compress
    }
}

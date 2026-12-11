$ErrorActionPreference = 'Stop'
$culture = [Globalization.CultureInfo]::InvariantCulture
$source = $env:TOPAZ_CPU_SOURCE
$sensorName = $env:TOPAZ_CPU_SENSOR
function Read-CpuTemperature {
if ($source -eq 'builtin' -or ($source -eq 'auto' -and -not $sensorName)) {
    $probe = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Topaz Remote Monitor CPU Temperature\reading.txt'
    try {
        $sample = [IO.File]::ReadAllText($probe)
        if ($sample -match '^(\d{13}) (\d{1,3}\.\d)$') {
            $age = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [long]$Matches[1]
            $celsius = [double]::Parse($Matches[2], $culture)
            if ($age -ge 0 -and $age -lt 35000 -and $celsius -gt 0 -and $celsius -lt 130) {
                $Matches[2] + ' builtin ' + $Matches[1]
                return
            }
        }
    } catch { }
    if ($source -eq 'builtin') { return }
}
$labels = if ($sensorName) { @($sensorName) } else { @('CPU (Tctl/Tdie)', 'CPU (Tdie)', 'CPU Package') }
$values = if ($source -notin 'libre', 'off') {
    Get-ItemProperty -LiteralPath 'HKCU:\Software\HWiNFO64\VSB' -ErrorAction SilentlyContinue
}
if ($values -and (Get-Process -Name 'HWiNFO64' -ErrorAction SilentlyContinue)) {
    foreach ($label in $labels) {
        foreach ($property in $values.PSObject.Properties) {
            if ($property.Name -notmatch '^Label\d+$' -or $property.Value -ne $label) { continue }
            $index = $property.Name.Substring(5)
            $raw = $values.PSObject.Properties["ValueRaw$index"].Value
            $temp = 0.0
            if ([double]::TryParse($raw, [Globalization.NumberStyles]::Float, $culture, [ref]$temp) -and $temp -gt 0 -and $temp -lt 130) {
                $temp.ToString($culture) + ' hwinfo'
                return
            }
        }
    }
}
if ($source -in 'hwinfo', 'off') { return }
if (-not $sensorName) { $labels = @('Core (Tctl/Tdie)', 'Core (Tdie)', 'CPU Package') }
try {
    $sensors = @(Get-CimInstance -Namespace 'root/LibreHardwareMonitor' -ClassName Sensor -Filter "SensorType = 'Temperature'" |
        Where-Object { $_.Identifier -match '^/(amd|intel)cpu/' -and $_.Value -gt 0 -and $_.Value -lt 130 })
    foreach ($label in $labels) {
        $sensor = $sensors | Where-Object Name -eq $label | Select-Object -First 1
        if ($sensor) {
            ([double]$sensor.Value).ToString($culture) + ' libre'
            return
        }
    }
} catch {
    # This provider is available only while Libre Hardware Monitor is running.
}
}

$parentId = $env:TOPAZ_CPU_COLLECTOR_PARENT
do {
    $reading = Read-CpuTemperature
    if (-not $parentId) {
        $reading
        break
    }
    if ($reading) { [Console]::WriteLine($reading) }
    else { [Console]::WriteLine('-') }
    Start-Sleep -Seconds 15
} while (Get-Process -Id $parentId -ErrorAction SilentlyContinue)

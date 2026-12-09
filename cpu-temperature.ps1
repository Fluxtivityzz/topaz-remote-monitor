$ErrorActionPreference = 'Stop'
$culture = [Globalization.CultureInfo]::InvariantCulture
$source = $env:TOPAZ_CPU_SOURCE
$sensorName = $env:TOPAZ_CPU_SENSOR
function Read-CpuTemperature {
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

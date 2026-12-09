$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class TopazDxgi
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Description
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Name;
        public uint VendorId, DeviceId, SubsystemId, Revision;
        public UIntPtr DedicatedVideoMemory, DedicatedSystemMemory, SharedSystemMemory;
        public uint LuidLow, LuidHigh, Flags;
    }

    public sealed class Adapter
    {
        public string Name, Luid, PciId, SubsystemId;
        public ulong DedicatedTotal, SharedTotal;
    }

    [DllImport("dxgi.dll", ExactSpelling = true)]
    private static extern int CreateDXGIFactory1(ref Guid iid, out IntPtr factory);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int EnumAdapters1(IntPtr factory, uint index, out IntPtr adapter);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetDesc1(IntPtr adapter, out Description description);

    private static IntPtr Method(IntPtr instance, int index)
    {
        return Marshal.ReadIntPtr(Marshal.ReadIntPtr(instance), index * IntPtr.Size);
    }

    public static Adapter[] NvidiaAdapters()
    {
        var iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
        IntPtr factory;
        Marshal.ThrowExceptionForHR(CreateDXGIFactory1(ref iid, out factory));
        try
        {
            var enumerate = (EnumAdapters1)Marshal.GetDelegateForFunctionPointer(Method(factory, 12), typeof(EnumAdapters1));
            var adapters = new List<Adapter>();
            for (uint i = 0; ; i++)
            {
                IntPtr adapter;
                int result = enumerate(factory, i, out adapter);
                if (result == unchecked((int)0x887A0002)) break; // DXGI_ERROR_NOT_FOUND
                Marshal.ThrowExceptionForHR(result);
                try
                {
                    var describe = (GetDesc1)Marshal.GetDelegateForFunctionPointer(Method(adapter, 10), typeof(GetDesc1));
                    Description description;
                    Marshal.ThrowExceptionForHR(describe(adapter, out description));
                    if (description.VendorId != 0x10DE) continue;
                    adapters.Add(new Adapter {
                        Name = description.Name,
                        Luid = string.Format("luid_0x{0:x8}_0x{1:x8}", description.LuidHigh, description.LuidLow),
                        PciId = string.Format("0x{0:X4}{1:X4}", description.DeviceId, description.VendorId),
                        SubsystemId = string.Format("0x{0:X8}", description.SubsystemId),
                        DedicatedTotal = description.DedicatedVideoMemory.ToUInt64(),
                        SharedTotal = description.SharedSystemMemory.ToUInt64()
                    });
                }
                finally { Marshal.Release(adapter); }
            }
            return adapters.ToArray();
        }
        finally { Marshal.Release(factory); }
    }
}
'@

$parentId = $env:TOPAZ_GPU_COLLECTOR_PARENT
do {
    try {
        $adapters = @{}
        foreach ($adapter in [TopazDxgi]::NvidiaAdapters()) {
            $adapters[$adapter.Luid] = @{
                name = $adapter.Name; pciId = $adapter.PciId; subsystemId = $adapter.SubsystemId
                dedicatedTotal = $adapter.DedicatedTotal; sharedTotal = $adapter.SharedTotal
                dedicatedUsed = $null; sharedUsed = $null; engines = @{}
            }
        }
        if ($adapters.Count) {
            $memory = Get-CimInstance -Query 'SELECT Name,DedicatedUsage,SharedUsage FROM Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory'
            foreach ($entry in $memory) {
                if ($entry.Name -notmatch '^(luid_0x[\da-f]+_0x[\da-f]+)_phys_0$') { continue }
                $adapter = $adapters[$Matches[1]]
                if ($adapter) {
                    $adapter.dedicatedUsed = $entry.DedicatedUsage
                    $adapter.sharedUsed = $entry.SharedUsage
                }
            }
            $utilization = Get-CimInstance -Query 'SELECT Name,UtilizationPercentage FROM Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine'
            $physicalEngines = @{}
            foreach ($entry in $utilization) {
                if ($entry.Name -notmatch '^pid_\d+_(luid_0x[\da-f]+_0x[\da-f]+)_phys_0_eng_(\d+)_engtype_(3D|Copy|VideoEncode|VideoDecode)$') { continue }
                if (!$adapters.ContainsKey($Matches[1])) { continue }
                $engine = "$($Matches[1]):$($Matches[3]):$($Matches[2])"
                $physicalEngines[$engine] = [double]$physicalEngines[$engine] + [double]$entry.UtilizationPercentage
            }
            foreach ($entry in $physicalEngines.GetEnumerator()) {
                $luid, $type, $engineIndex = $entry.Key.Split(':')
                $engines = $adapters[$luid].engines
                $engines[$type] = [Math]::Max([double]$engines[$type], [Math]::Min(100, [double]$entry.Value))
            }
        }
        [Console]::WriteLine((ConvertTo-Json -InputObject @($adapters.Values) -Depth 4 -Compress))
    } catch {
        [Console]::WriteLine('[]')
    }
    if (!$parentId) { break }
    Start-Sleep -Seconds 4
} while (Get-Process -Id $parentId -ErrorAction SilentlyContinue)

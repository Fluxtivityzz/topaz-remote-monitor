using System;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Web.Script.Serialization;

internal sealed class PortableSettings
{
    public int Version { get; set; }
    public int Port { get; set; }
    public int RetentionDays { get; set; }
    public int SampleSeconds { get; set; }
    public bool NvidiaEnabled { get; set; }
    public bool HardwareAcceleration { get; set; }
    public string CpuSource { get; set; }
    public string CpuSensor { get; set; }
    public string PowerSource { get; set; }
    public int XiaomiPollSeconds { get; set; }
    public string HomeAssistantEntity { get; set; }
    public string RemotePreference { get; set; }
}

internal static class DesktopBackup
{
    private const long HistoryLimit = 768L * 1024 * 1024;
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    private static PortableSettings Portable(MonitorSettings source)
    {
        return new PortableSettings {
            Version = 1, Port = source.Port, RetentionDays = source.RetentionDays, SampleSeconds = source.SampleSeconds,
            NvidiaEnabled = source.NvidiaEnabled, HardwareAcceleration = source.HardwareAcceleration, CpuSource = source.CpuSource,
            CpuSensor = source.CpuSensor, PowerSource = source.PowerSource, XiaomiPollSeconds = source.XiaomiPollSeconds,
            HomeAssistantEntity = source.HomeAssistantEntity, RemotePreference = source.RemotePreference
        };
    }

    internal static void Export(string path, bool includeHistory)
    {
        var settings = DesktopServices.AppliedSettings();
        var temp = Path.Combine(Path.GetDirectoryName(path), ".topaz-backup-" + Guid.NewGuid().ToString("N"));
        var history = temp + ".sqlite";
        try
        {
            if (includeHistory)
                DesktopServices.TransferHistory("export", Path.Combine(DesktopServices.DataPath(settings), "monitor.sqlite"), history);
            if (includeHistory && new FileInfo(history).Length > HistoryLimit)
                throw new InvalidOperationException("历史快照超过 768 MiB，可先导出配置。");
            using (var stream = File.Open(temp, FileMode.CreateNew))
            using (var archive = new ZipArchive(stream, ZipArchiveMode.Create))
            {
                using (var writer = new StreamWriter(archive.CreateEntry("settings.json").Open(), new UTF8Encoding(false)))
                    writer.Write(Json.Serialize(Portable(settings)));
                if (includeHistory) archive.CreateEntryFromFile(history, "history.sqlite", CompressionLevel.Fastest);
            }
            if (File.Exists(path)) File.Replace(temp, path, null);
            else File.Move(temp, path);
        }
        finally { File.Delete(temp); File.Delete(history); }
    }

    private static PortableSettings Read(ZipArchive archive)
    {
        var entry = archive.GetEntry("settings.json");
        if (archive.Entries.Count < 1 || archive.Entries.Count > 2 || entry == null || entry.Length > 16384 ||
            archive.Entries.Any(x => x.FullName != "settings.json" && x.FullName != "history.sqlite") ||
            archive.Entries.Select(x => x.FullName).Distinct().Count() != archive.Entries.Count)
            throw new InvalidDataException("这不是有效的 Topaz 配置备份。");
        PortableSettings value;
        using (var reader = new StreamReader(entry.Open(), Encoding.UTF8)) value = Json.Deserialize<PortableSettings>(reader.ReadToEnd());
        if (value == null || value.Version != 1 || value.Port < 1 || value.Port > 65535 || value.RetentionDays < 1 || value.RetentionDays > 30 ||
            value.SampleSeconds < 5 || value.SampleSeconds > 60 || value.XiaomiPollSeconds < 1 || value.XiaomiPollSeconds > 60 ||
            !new[] { "auto", "builtin", "hwinfo", "libre", "off" }.Contains(value.CpuSource) ||
            !new[] { "auto", "xiaomi", "ha", "off" }.Contains(value.PowerSource))
            throw new InvalidDataException("备份格式或采集设置无效。");
        return value;
    }

    internal static MonitorSettings Preview(string path, out bool includesHistory)
    {
        using (var archive = ZipFile.OpenRead(path))
        {
            var value = Read(archive);
            includesHistory = archive.GetEntry("history.sqlite") != null;
            var current = DesktopServices.ReadSettings();
            current.Port = value.Port;
            current.RetentionDays = value.RetentionDays;
            current.SampleSeconds = value.SampleSeconds;
            current.NvidiaEnabled = value.NvidiaEnabled;
            current.HardwareAcceleration = value.HardwareAcceleration;
            current.CpuSource = value.CpuSource;
            current.CpuSensor = value.CpuSensor;
            current.PowerSource = value.PowerSource == "ha" && String.IsNullOrWhiteSpace(current.HomeAssistantUrl) ? "auto" : value.PowerSource;
            current.XiaomiPollSeconds = value.XiaomiPollSeconds;
            current.HomeAssistantEntity = value.HomeAssistantEntity;
            current.RemotePreference = value.RemotePreference == "tailscale" ? "tailscale" : "ipv6";
            current.CollectorRevision = Guid.NewGuid().ToString("N");
            DesktopServices.ValidateSettings(current);
            return current;
        }
    }

    internal static void RestoreHistory(string path, MonitorSettings config)
    {
        var folder = DesktopServices.DataPath(config);
        Directory.CreateDirectory(folder);
        var stage = Path.Combine(folder, ".topaz-history-" + Guid.NewGuid().ToString("N") + ".sqlite");
        try
        {
            using (var archive = ZipFile.OpenRead(path))
            {
                Read(archive);
                var entry = archive.GetEntry("history.sqlite");
                if (entry == null || entry.Length < 512 || entry.Length > HistoryLimit)
                    throw new InvalidDataException("历史快照缺失或尺寸不正确。");
                using (var from = entry.Open())
                using (var to = File.Open(stage, FileMode.CreateNew))
                {
                    var buffer = new byte[65536];
                    long remaining = entry.Length;
                    int count;
                    while ((count = from.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        remaining -= count;
                        if (remaining < 0) throw new InvalidDataException("历史快照尺寸不正确。");
                        to.Write(buffer, 0, count);
                    }
                    if (remaining != 0) throw new InvalidDataException("历史快照不完整。");
                }
            }
            DesktopServices.TransferHistory("import", stage, Path.Combine(folder, "monitor.sqlite"));
        }
        finally { File.Delete(stage); }
    }

    internal static string Describe(MonitorSettings value)
    {
        return String.Format(CultureInfo.CurrentCulture,
            "本机采集端口 {0}，硬件采样 {1} 秒，历史保留 {2} 天\nCPU {3}，GPU {4}，功耗 {5}，米家轮询 {6} 秒\n界面硬件加速 {7}，远程偏好 {8}",
            value.Port, value.SampleSeconds, value.RetentionDays, value.CpuSource, value.NvidiaEnabled ? "启用" : "停用",
            value.PowerSource, value.XiaomiPollSeconds, value.HardwareAcceleration ? "启用" : "停用", value.RemotePreference ?? "IPv6");
    }
}
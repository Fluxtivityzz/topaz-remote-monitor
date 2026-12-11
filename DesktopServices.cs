using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed class CollectorSettingException : InvalidOperationException
{
    internal readonly string Field;

    internal CollectorSettingException(string field, string message, Exception cause = null) : base(message, cause)
    {
        Field = field;
    }
}

internal sealed class MonitorSettings
{
    public int Port { get; set; }
    public int RetentionDays { get; set; }
    public int SampleSeconds { get; set; }
    public string LogDirectory { get; set; }
    public string DataDirectory { get; set; }
    public bool NvidiaEnabled { get; set; }
    public bool HardwareAcceleration { get; set; }
    public string CpuSource { get; set; }
    public string CpuSensor { get; set; }
    public string PowerSource { get; set; }
    public int XiaomiPollSeconds { get; set; }
    public string HomeAssistantUrl { get; set; }
    public string HomeAssistantEntity { get; set; }
    public string CollectorRevision { get; set; }
    public string RemotePreference { get; set; }

    public MonitorSettings()
    {
        Port = 8765;
        RetentionDays = 7;
        SampleSeconds = 5;
        NvidiaEnabled = true;
        HardwareAcceleration = true;
        CpuSource = "auto";
        PowerSource = "auto";
        XiaomiPollSeconds = 3;
    }
}

internal sealed class MonitorStatus
{
    public string State { get; set; }
    public string TaskName { get; set; }
    public int ActivePort { get; set; }
    public int ProcessId { get; set; }
    public int DesiredPort { get; set; }
    public bool PortInUse { get; set; }
    public bool AutoStart { get; set; }
    public bool NodeAvailable { get; set; }
    public bool HWiNFORunning { get; set; }
    public bool XiaomiConfigured { get; set; }
    public bool HomeAssistantConfigured { get; set; }
    public long? LastResult { get; set; }
}

internal sealed class CollectorHealth
{
    public string Service { get; set; }
    public string Revision { get; set; }
    public int Port { get; set; }
    public int ProcessId { get; set; }
    public int ActiveJobs { get; set; }
    public long StartedAt { get; set; }
    public long? SampleAt { get; set; }
    public long? LastScan { get; set; }
    public long? LastFrameAt { get; set; }
    public bool LogReadable { get; set; }
    public bool SampleFresh { get; set; }
    public System.Collections.Generic.Dictionary<string, SensorReading> Sensors { get; set; }
    public DirectStatus Direct { get; set; }
    public ViewerRoute ViewerRoute { get; set; }
}

internal sealed class SensorReading
{
    public long? At { get; set; }
    public double? Value { get; set; }
    public string Source { get; set; }
    public string Error { get; set; }
    public int? Code { get; set; }
    public int Failures { get; set; }
    public bool Enabled { get; set; }
    public bool Fresh { get; set; }
}

internal sealed class DirectStatus
{
    public bool Listening { get; set; }
    public long? Expires { get; set; }
    public string Origin { get; set; }
    public int? Port { get; set; }
    public string Reason { get; set; }
    public string RenewalIssue { get; set; }
}

internal sealed class ViewerRoute
{
    public string Route { get; set; }
    public string Reason { get; set; }
    public long? At { get; set; }
}

internal sealed class RemoteStatus
{
    public bool Installed { get; set; }
    public bool Connected { get; set; }
    public bool CanInspect { get; set; }
    public string HostName { get; set; }
    public string PrivateUrl { get; set; }
    public string Message { get; set; }
    public string AuthorizationUrl { get; set; }
}

internal static class DesktopServices
{
    internal static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    internal static readonly string StateDirectory = Path.Combine(Root, "data");
    internal static readonly string PowerShell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
    private static readonly string SettingsFile = Path.Combine(StateDirectory, "settings.json");

    private static readonly string DraftFile = Path.Combine(StateDirectory, "settings.draft.json");
    private static readonly string RollbackFile = Path.Combine(StateDirectory, "settings.rollback.json");
    private static readonly string ApplyLock = Path.Combine(StateDirectory, "settings.apply.lock");
    private static readonly string PreviousFile = Path.Combine(StateDirectory, "settings.previous.json");

    private static MonitorSettings ReadFile(string path)
    {
        return File.Exists(path) ? Parse<MonitorSettings>(File.ReadAllText(path)) ?? new MonitorSettings() : new MonitorSettings();
    }

    internal static MonitorSettings ReadSettings() { return ReadFile(File.Exists(DraftFile) ? DraftFile : SettingsFile); }
    internal static bool HasDraft { get { return File.Exists(DraftFile); } }
    internal static MonitorSettings AppliedSettings() { return ReadFile(SettingsFile); }
    internal static MonitorSettings PreviousSettings() { return File.Exists(PreviousFile) ? ReadFile(PreviousFile) : null; }

    internal static string DataPath(MonitorSettings settings)
    {
        return Path.GetFullPath(Path.Combine(Root, Environment.GetEnvironmentVariable("TOPAZ_DATA_DIR")
            ?? (String.IsNullOrWhiteSpace(settings.DataDirectory) ? StateDirectory : settings.DataDirectory)));
    }

    internal static void ValidateSettings(MonitorSettings settings)
    {
        if (!Regex.IsMatch(settings.CpuSource ?? "", "^(auto|builtin|hwinfo|libre|off)$") ||
            !Regex.IsMatch(settings.PowerSource ?? "", "^(auto|xiaomi|ha|off)$"))
            throw new ArgumentException("采集来源无效。");
        if (settings.PowerSource == "ha")
        {
            Uri address;
            if (!Uri.TryCreate(settings.HomeAssistantUrl, UriKind.Absolute, out address)
                || (address.Scheme != "http" && address.Scheme != "https")
                || address.UserInfo.Length != 0 || address.Query.Length != 0 || address.Fragment.Length != 0)
                throw new CollectorSettingException("haUrl", "请输入 Home Assistant 的 HTTP 或 HTTPS 地址。");
            if (!Regex.IsMatch(settings.HomeAssistantEntity ?? "", @"^sensor\.[a-z0-9_]+$"))
                throw new CollectorSettingException("haEntity", "请输入以 sensor. 开头的实时功率实体。");
        }
        if (settings.Port < 1 || settings.Port > 65535 || settings.RetentionDays < 1 || settings.RetentionDays > 30 ||
            settings.SampleSeconds < 5 || settings.SampleSeconds > 60 || settings.XiaomiPollSeconds < 1 || settings.XiaomiPollSeconds > 60)
            throw new ArgumentException("请检查端口、采样间隔或保留天数。");
    }

    internal static void SaveSettings(MonitorSettings settings)
    {
        ValidateSettings(settings);
        WriteSettings(settings, DraftFile);
    }

    internal static void SaveHardwareAcceleration(bool enabled) { UpdatePreferences(s => s.HardwareAcceleration = enabled); }
    internal static void SaveRemotePreference(string value) { UpdatePreferences(s => s.RemotePreference = value); }

    private static void UpdatePreferences(Action<MonitorSettings> update)
    {
        var applied = AppliedSettings();
        update(applied);
        WriteSettings(applied, SettingsFile);
        if (!File.Exists(DraftFile)) return;
        var draft = ReadFile(DraftFile);
        update(draft);
        WriteSettings(draft, DraftFile);
    }

    private static void WriteSettings(MonitorSettings settings, string path)
    {
        Directory.CreateDirectory(StateDirectory);
        string temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temporary, new JavaScriptSerializer().Serialize(settings), new UTF8Encoding(false));
            if (File.Exists(path)) File.Replace(temporary, path, null);
            else File.Move(temporary, path);
        }
        finally { if (File.Exists(temporary)) File.Delete(temporary); }
    }

    internal static MonitorStatus Status()
    {
        return Parse<MonitorStatus>(Control("Status"));
    }

    internal static CollectorHealth Health(MonitorStatus expected)
    {
        if (expected == null || expected.ActivePort < 1 || expected.ProcessId < 1) return null;
        try
        {
            var request = WebRequest.CreateHttp("http://127.0.0.1:" + expected.ActivePort + "/api/health");
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            request.Timeout = 850;
            request.ReadWriteTimeout = 850;
            using (var response = request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
            {
                var health = Parse<CollectorHealth>(reader.ReadToEnd());
                return health.Service == "Topaz Monitor" && health.Port == expected.ActivePort &&
                    health.ProcessId == expected.ProcessId ? health : null;
            }
        }
        catch (WebException) { return null; }
        catch (ArgumentException) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (IOException) { return null; }
    }

    internal static ExportNoticeBatch ReadExportNotices(int port, long since)
    {
        if (port < 1 || port > 65535) return null;
        try
        {
            var request = WebRequest.CreateHttp("http://127.0.0.1:" + port + "/api/desktop-alerts?since=" + since.ToString(CultureInfo.InvariantCulture));
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            request.Timeout = request.ReadWriteTimeout = 850;
            request.Headers["X-Topaz-Desktop"] = "1";
            using (var response = request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
            {
                if (response.ContentLength > 64 * 1024) return null;
                var buffer = new char[24 * 1024];
                int count = reader.ReadBlock(buffer, 0, buffer.Length);
                if (count == buffer.Length) return null;
                var batch = Parse<ExportNoticeBatch>(new String(buffer, 0, count));
                return batch != null && batch.Service == "Topaz Monitor" && batch.Port == port && batch.Alerts != null &&
                    batch.Alerts.Length <= 40 ? batch : null;
            }
        }
        catch (WebException) { return null; }
        catch (IOException) { return null; }
    }

    private static void Preflight(MonitorSettings config, MonitorStatus current)
    {
        ValidateSettings(config);
        if (!current.NodeAvailable) throw new InvalidOperationException("缺少 Node.js 运行组件。");
        if (!String.IsNullOrWhiteSpace(config.LogDirectory) && !Directory.Exists(Path.Combine(Root, config.LogDirectory)))
            throw new CollectorSettingException("log", "Topaz 日志目录不存在。");
        try
        {
            var directory = DataPath(config);
            Directory.CreateDirectory(directory);
            using (File.Create(Path.Combine(directory, ".write-check-" + Guid.NewGuid().ToString("N")), 4096, FileOptions.DeleteOnClose)) { }
            var database = Path.Combine(directory, "monitor.sqlite");
            if (File.Exists(database))
                using (File.Open(database, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite | FileShare.Delete)) { }
        }
        catch (Exception error)
        {
            if (!(error is IOException || error is UnauthorizedAccessException || error is ArgumentException)) throw;
            throw new CollectorSettingException("data", "数据库或数据目录无法写入。", error);
        }
        if (current.ActivePort == config.Port) return;
        var listener = new TcpListener(IPAddress.Loopback, config.Port);
        listener.ExclusiveAddressUse = true;
        try { listener.Start(); }
        catch (SocketException) { throw new CollectorSettingException("port", "本机采集端口已被占用或无法绑定。"); }
        finally { listener.Stop(); }
    }

    internal static void RestartAndWait(MonitorSettings config)
    {
        Directory.CreateDirectory(StateDirectory);
        using (File.Open(ApplyLock, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.Read))
        {
            if (File.Exists(RollbackFile))
            {
                Control("StopMonitor");
                WriteSettings(ReadFile(RollbackFile), SettingsFile);
                File.Delete(RollbackFile);
            }
            ApplySettings(config);
        }
    }

    private static void ApplySettings(MonitorSettings config)
    {
        var current = Status();
        if (Environment.GetEnvironmentVariable("TOPAZ_PORT") != null)
            throw new InvalidOperationException("当前端口由 TOPAZ_PORT 指定，请先移除覆盖再应用。");
        Preflight(config, current);
        CommitSettings(config, current.ActivePort > 0, () => Control("StopMonitor"), StartAndWait);
    }

    private static void CommitSettings(MonitorSettings config, bool wasRunning, Action stop, Action<MonitorSettings> start)
    {
        var previous = AppliedSettings();
        WriteSettings(previous, RollbackFile);
        try
        {
            stop();
            WriteSettings(config, SettingsFile);
            start(config);
            if (previous.CollectorRevision != config.CollectorRevision) WriteSettings(previous, PreviousFile);
            File.Delete(DraftFile);
            File.Delete(RollbackFile);
        }
        catch (Exception failure)
        {
            try
            {
                stop();
                WriteSettings(previous, SettingsFile);
                File.Delete(RollbackFile);
                if (wasRunning) start(previous);
            }
            catch (Exception rollback)
            {
                throw new InvalidOperationException("应用失败，并且未能确认恢复。 " + failure.Message + " " + rollback.Message, rollback);
            }
            throw new InvalidOperationException("应用失败，已恢复上一份配置。草稿仍可编辑。 " + failure.Message, failure);
        }
    }

    private static void StartAndWait(MonitorSettings config)
    {
        long requestedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        Control("StartMonitor");
        var elapsed = Stopwatch.StartNew();
        MonitorStatus status = null;
        long nextStatus = 0;
        while (elapsed.Elapsed < TimeSpan.FromSeconds(24))
        {
            if (elapsed.ElapsedMilliseconds >= nextStatus)
            {
                status = Status();
                nextStatus = elapsed.ElapsedMilliseconds + 3000;
                if (status != null && status.PortInUse) throw new InvalidOperationException("预期端口已被占用。");
            }
            var health = status != null && status.ActivePort == config.Port ? Health(status) : null;
            if (health != null && health.StartedAt >= requestedAt && health.Revision == config.CollectorRevision && health.SampleFresh) return;
            Thread.Sleep(550);
        }
        throw new TimeoutException("未在预期端口确认到新采样。");
    }

    internal static string Control(string mode, string extra = "", string input = null)
    {
        return RunScript("monitor-control.ps1", "-Mode " + mode + " " + extra, input, 15000);
    }

    internal static void SaveCredential(string type, string username, string password)
    {
        string input = new JavaScriptSerializer().Serialize(new { Username = username, Password = password });
        Control("SaveCredential", "-Credential " + type, input);
    }

    internal static void ConfigureCpuTemperature(bool disable)
    {
        RunScript("install-cpu-temperature.ps1", disable ? "-Disable" : "", null, 120000);
    }

    internal static RemoteStatus Remote(string mode, int port)
    {
        return Parse<RemoteStatus>(RunScript("tailscale-private.ps1",
            "-Mode " + mode + " -Port " + port.ToString(CultureInfo.InvariantCulture), null, 35000));
    }

    private static T Parse<T>(string value)
    {
        return new JavaScriptSerializer().Deserialize<T>(value);
    }

    internal static void TransferHistory(string mode, string from, string to)
    {
        var runtime = Path.Combine(Root, @"runtime\node.exe");
        if (!File.Exists(runtime)) throw new InvalidOperationException("缺少 Node.js 运行组件。");
        var command = new ProcessStartInfo {
            FileName = runtime,
            Arguments = "\"" + Path.Combine(Root, "configuration-history.mjs") + "\" " + mode + " \"" + from + "\" \"" + to + "\"",
            WorkingDirectory = Root, UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true,
            StandardErrorEncoding = Encoding.UTF8
        };
        using (var process = Process.Start(command))
        {
            var log = process.StandardError.ReadToEndAsync();
            process.StandardOutput.ReadToEndAsync();
            if (!process.WaitForExit(120000))
            {
                process.Kill();
                throw new TimeoutException("历史备份操作超时。");
            }
            if (process.ExitCode != 0)
                throw new InvalidOperationException("未能迁移历史记录。请检查快照格式、磁盘空间及目录权限。", new IOException(log.Result));
        }
    }

    private static string RunScript(string script, string arguments, string input, int timeout)
    {
        var start = new ProcessStartInfo
        {
            FileName = PowerShell,
            Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File \""
                + Path.Combine(Root, script) + "\" " + arguments,
            WorkingDirectory = Root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardError = true,
            RedirectStandardOutput = true,
            RedirectStandardInput = input != null,
            StandardErrorEncoding = Encoding.UTF8,
            StandardOutputEncoding = Encoding.UTF8
        };
        // A launcher started by PowerShell 7 must let Windows PowerShell load its own modules.
        start.EnvironmentVariables.Remove("PSModulePath");
        using (var process = Process.Start(start))
        {
            Task<string> output = process.StandardOutput.ReadToEndAsync();
            Task<string> error = process.StandardError.ReadToEndAsync();
            if (input != null)
            {
                process.StandardInput.Write(input);
                process.StandardInput.Close();
            }
            if (!process.WaitForExit(timeout))
            {
                process.Kill();
                throw new TimeoutException("操作超时，请稍后重试。");
            }
            string text = output.GetAwaiter().GetResult().Trim();
            string detail = error.GetAwaiter().GetResult().Trim();
            if (process.ExitCode != 0)
            {
                if (script == "install-cpu-temperature.ps1" && detail.Length == 0)
                {
                    if (process.ExitCode == 4) detail = "请先安装官方 PawnIO 驱动。";
                    else if (process.ExitCode == 5) detail = "当前目录缺少 CPU 温度组件，请重新解压完整发布包。";
                    else if (process.ExitCode == 7) detail = "内置检测器未能读取 CPU 封装温度。";
                    else if (process.ExitCode == 8) detail = "CPU 温度组件完整性检查失败，请重新解压完整发布包。";
                }
                throw new InvalidOperationException(detail.Length == 0 ? "Windows 操作失败。" : detail);
            }
            return text;
        }
    }

    internal static void Open(string location)
    {
        using (Process.Start(new ProcessStartInfo(location) { UseShellExecute = true })) { }
    }

    internal static int ConfigurePrivateAccess(string mode, int port)
    {
        RemoteStatus state = Remote(mode, port);
        if (!String.IsNullOrEmpty(state.AuthorizationUrl))
        {
            if (MessageBox.Show("Tailscale 需要先为这台设备启用 HTTPS。打开授权页面？",
                "Tailscale 私有访问", MessageBoxButtons.YesNo, MessageBoxIcon.Information) == DialogResult.Yes)
                Open(state.AuthorizationUrl);
        }
        else
        {
            string message = !String.IsNullOrEmpty(state.PrivateUrl)
                ? "私有访问已启用。" + Environment.NewLine + state.PrivateUrl
                : mode == "Disable" && state.CanInspect ? "已关闭此实例的私有转发。" : state.Message;
            MessageBox.Show(message, "Tailscale 私有访问", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
        return 0;
    }
}

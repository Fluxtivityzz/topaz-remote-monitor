using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Threading;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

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

    internal static MonitorSettings ReadSettings()
    {
        if (!File.Exists(SettingsFile)) return new MonitorSettings();
        return new JavaScriptSerializer().Deserialize<MonitorSettings>(File.ReadAllText(SettingsFile)) ?? new MonitorSettings();
    }

    internal static void SaveSettings(MonitorSettings settings)
    {
        if (settings.PowerSource == "ha")
        {
            Uri address;
            if (!Uri.TryCreate(settings.HomeAssistantUrl, UriKind.Absolute, out address)
                || (address.Scheme != "http" && address.Scheme != "https")
                || address.UserInfo.Length != 0 || address.Query.Length != 0 || address.Fragment.Length != 0)
                throw new ArgumentException("请输入 Home Assistant 的 HTTP 或 HTTPS 地址。");
            if (!Regex.IsMatch(settings.HomeAssistantEntity ?? "", @"^sensor\.[a-z0-9_]+$"))
                throw new ArgumentException("请输入以 sensor. 开头的实时功率实体。");
        }
        WriteSettings(settings);
    }

    internal static void SaveHardwareAcceleration(bool enabled)
    {
        var settings = ReadSettings();
        settings.HardwareAcceleration = enabled;
        WriteSettings(settings);
    }

    internal static void SaveRemotePreference(string value)
    {
        var settings = ReadSettings();
        settings.RemotePreference = value;
        WriteSettings(settings);
    }

    private static void WriteSettings(MonitorSettings settings)
    {
        Directory.CreateDirectory(StateDirectory);
        string temporary = SettingsFile + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temporary, new JavaScriptSerializer().Serialize(settings), new UTF8Encoding(false));
            if (File.Exists(SettingsFile)) File.Replace(temporary, SettingsFile, null);
            else File.Move(temporary, SettingsFile);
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

    internal static void RestartAndWait(MonitorSettings config)
    {
        Control("StopMonitor");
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
                if (status != null && status.PortInUse) throw new InvalidOperationException("预期端口已被占用，设置已保存。");
            }
            var health = status != null && status.ActivePort == config.Port ? Health(status) : null;
            if (health != null && health.StartedAt >= requestedAt && health.Revision == config.CollectorRevision && health.SampleFresh) return;
            Thread.Sleep(550);
        }
        throw new TimeoutException("设置已保存，但未在预期端口确认到新采样。请刷新诊断。");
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

    internal static RemoteStatus Remote(string mode, int port)
    {
        return Parse<RemoteStatus>(RunScript("tailscale-private.ps1",
            "-Mode " + mode + " -Port " + port.ToString(CultureInfo.InvariantCulture), null, 35000));
    }

    private static T Parse<T>(string value)
    {
        return new JavaScriptSerializer().Deserialize<T>(value);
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
                throw new InvalidOperationException(detail.Length == 0 ? "Windows 操作失败。" : detail);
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

using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Cache;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal sealed class Ipv6Profile
{
    public bool enabled { get; set; }
    public string domain { get; set; }
    public int port { get; set; }
    public string certificate { get; set; }
    public string privateKey { get; set; }
    public string tailscaleUrl { get; set; }
}

internal sealed class RemoteDevice
{
    public string id { get; set; }
    public string name { get; set; }
    public string role { get; set; }
    public string origin { get; set; }
    public long? lastSeen { get; set; }
    public override string ToString() { return name; }
}

internal sealed class PairingStatus
{
    public string id { get; set; }
    public string name { get; set; }
    public string code { get; set; }
    public bool approved { get; set; }
}

internal sealed class RemoteEvent
{
    public long at { get; set; }
    public string name { get; set; }
    public string @event { get; set; }
}

internal sealed class Ipv6Status
{
    public Ipv6Profile config { get; set; }
    public bool configured { get; set; }
    public bool enabled { get; set; }
    public bool listening { get; set; }
    public string origin { get; set; }
    public long? expires { get; set; }
    public string reason { get; set; }
    public string renewalIssue { get; set; }
    public PairingStatus pairing { get; set; }
    public RemoteDevice[] devices { get; set; }
    public RemoteEvent[] events { get; set; }
}

internal sealed class RemoteLink
{
    public string url { get; set; }
    public string qr { get; set; }
    public long expires { get; set; }
}

internal sealed class DomainReachability
{
    internal long? Milliseconds { get; private set; }
    internal string Reason { get; private set; }

    internal DomainReachability(long? milliseconds, string reason = null)
    {
        Milliseconds = milliseconds;
        Reason = reason;
    }
}

internal static class DesktopRemoteClient
{
    private sealed class AccessToken
    {
        public int pid { get; set; }
        public string token { get; set; }
    }

    private sealed class Failure { public string error { get; set; } }

    internal static async Task<DomainReachability> TestDomainAsync(string origin)
    {
        Uri address;
        if (!Uri.TryCreate(origin, UriKind.Absolute, out address) || address.Scheme != Uri.UriSchemeHttps ||
            address.UserInfo.Length != 0 || address.PathAndQuery != "/" || address.Fragment.Length != 0)
            return new DomainReachability(null, "域名或 HTTPS 端口无效。");

        // The desktop compiler uses the legacy Framework profile. The gateway supports TLS 1.2.
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        var request = WebRequest.CreateHttp(address);
        request.Method = "HEAD";
        request.AllowAutoRedirect = false;
        request.KeepAlive = false;
        request.CachePolicy = new RequestCachePolicy(RequestCacheLevel.NoCacheNoStore);
        var clock = Stopwatch.StartNew();
        using (var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5)))
        using (deadline.Token.Register(request.Abort))
        {
            try
            {
                using (var response = (HttpWebResponse)await request.GetResponseAsync().ConfigureAwait(false))
                {
                    if (response.StatusCode == HttpStatusCode.OK) return new DomainReachability(Math.Max(1, clock.ElapsedMilliseconds));
                    return new DomainReachability(null, "网页返回 HTTP " + (int)response.StatusCode + "。");
                }
            }
            catch (WebException error)
            {
                using (var response = error.Response as HttpWebResponse)
                {
                    if (response != null) return new DomainReachability(null, "网页返回 HTTP " + (int)response.StatusCode + "。");
                }
                if (deadline.IsCancellationRequested || error.Status == WebExceptionStatus.Timeout)
                    return new DomainReachability(null, "连接超时。");
                if (error.Status == WebExceptionStatus.NameResolutionFailure || error.Status == WebExceptionStatus.ProxyNameResolutionFailure)
                    return new DomainReachability(null, "本机无法解析域名。");
                if (error.Status == WebExceptionStatus.TrustFailure || error.Status == WebExceptionStatus.SecureChannelFailure)
                    return new DomainReachability(null, "无法建立受信任的 HTTPS 连接。");
                return new DomainReachability(null, "本机无法连接此端口。");
            }
        }
    }

    internal static T Send<T>(MonitorStatus monitor, object data = null)
    {
        if (monitor == null || monitor.ActivePort <= 0 || monitor.ProcessId <= 0)
            throw new InvalidOperationException("请先启动后台监控。");
        var serializer = new JavaScriptSerializer();
        var directory = Environment.GetEnvironmentVariable("TOPAZ_REMOTE_CONTROL_DIR");
        if (String.IsNullOrEmpty(directory)) directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Topaz Monitor", "control");
        string port = monitor.ActivePort.ToString(CultureInfo.InvariantCulture);
        var path = Path.Combine(directory, "remote-" + port + ".json");
        AccessToken access;
        try { access = serializer.Deserialize<AccessToken>(File.ReadAllText(path)); }
        catch (IOException) { throw new InvalidOperationException("后台远程访问组件未就绪。请核对后台版本和登录账户。"); }
        if (access == null || access.pid != monitor.ProcessId || String.IsNullOrEmpty(access.token))
            throw new InvalidOperationException("后台远程访问组件未就绪，请刷新后重试。");
        var request = WebRequest.CreateHttp("http://127.0.0.1:" + port + "/api/desktop-remote");
        request.Proxy = null;
        request.AllowAutoRedirect = false;
        request.Timeout = request.ReadWriteTimeout = data == null ? 1800 : 9000;
        request.Headers["X-Topaz-Remote-Control"] = access.token;
        try
        {
            if (data != null)
            {
                byte[] bytes = Encoding.UTF8.GetBytes(serializer.Serialize(data));
                request.Method = "POST";
                request.ContentType = "application/json";
                request.ContentLength = bytes.Length;
                using (var stream = request.GetRequestStream()) stream.Write(bytes, 0, bytes.Length);
            }
            using (var response = request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                return serializer.Deserialize<T>(reader.ReadToEnd());
        }
        catch (WebException error)
        {
            string code = null;
            if (error.Response != null)
            {
                using (var response = error.Response)
                using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    var failure = reader.ReadToEnd();
                    if (failure.StartsWith("{", StringComparison.Ordinal)) code = serializer.Deserialize<Failure>(failure).error;
                }
            }
            throw new InvalidOperationException(Explain(code));
        }
    }

    internal static string Explain(string code)
    {
        switch (code)
        {
            case "invalid_config": return "请检查域名、端口和证书路径。域名只填写主机名。";
            case "invalid_tailscale": return "Tailscale 私有网址无效。";
            case "cert_missing": return "找不到证书或私钥文件。";
            case "cert_invalid": return "证书或私钥无效，请检查 PEM 格式和证书配对。";
            case "cert_hostname": return "证书不覆盖设置中的域名。";
            case "cert_not_yet_valid": return "证书尚未生效。";
            case "cert_expired": return "证书已过期。";
            case "port_in_use": return "端口已被占用，请使用其他端口。";
            case "port_denied": return "Windows 拒绝监听此端口。";
            case "address_unavailable": return "无法启动 IPv6 监听，请检查 Windows 的 IPv6 设置。";
            case "listener_failed": return "启动 IPv6 监听失败。";
            case "busy": return "入口正在更新，请稍后再试。";
            case "not_listening": return "请先启用域名 IPv6 入口。";
            case "configuration_required": return "请先配置域名和证书。";
            case "config_write": return "无法保存远程访问配置。";
            case "pairing_expired": return "配对已过期，请生成新二维码。";
            case "device_name": return "请填写 1 至 48 个字符的设备名称。";
            case "unknown_device": return "此设备已被移除。";
            case "device_limit": return "已达到 32 个设备的上限。";
            default: return "无法与后台远程访问组件通信，请刷新后重试。";
        }
    }
}

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Threading;

internal sealed class ExportNotice
{
    public string Key { get; set; }
    public string Kind { get; set; }
    public string Model { get; set; }
    public long At { get; set; }
}

internal sealed class ExportNoticeBatch
{
    public string Service { get; set; }
    public int Port { get; set; }
    public ExportNotice[] Alerts { get; set; }
}

internal sealed class ExportNoticeSession
{
    private readonly Dictionary<string, long> seen = new Dictionary<string, long>(StringComparer.Ordinal);
    internal long OpenedAt { get; private set; }

    internal ExportNoticeSession(long openedAt)
    {
        OpenedAt = openedAt;
    }

    internal ExportNotice[] Accept(ExportNotice[] alerts, long now)
    {
        long cutoff = Math.Max(OpenedAt, now - 120000);
        foreach (string key in seen.Where(entry => entry.Value <= cutoff).Select(entry => entry.Key).ToArray())
            seen.Remove(key);
        var fresh = new List<ExportNotice>();
        foreach (var item in alerts)
        {
            if (item == null || String.IsNullOrEmpty(item.Key) || item.Key.Length > 512 || item.At <= cutoff ||
                item.At > now || seen.ContainsKey(item.Key) || !IsNoticeKind(item.Kind)) continue;
            seen.Add(item.Key, item.At);
            fresh.Add(item);
        }
        return fresh.ToArray();
    }

    private static bool IsNoticeKind(string kind)
    {
        return kind == "completed" || kind == "failed" || kind == "progress" || kind == "phase";
    }
}

internal sealed class DesktopNotifications : IDisposable
{
    private static readonly string Preference = Path.Combine(DesktopServices.StateDirectory, "desktop-alerts.enabled");
    private static readonly TimeSpan PollInterval = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan OfflineInterval = TimeSpan.FromMinutes(1);
    private readonly DispatcherTimer timer;
    private readonly Action<ExportNotice[], int> show;
    private ExportNoticeSession session;
    private int port;
    private bool polling;

    internal bool Enabled { get { return session != null; } }

    internal DesktopNotifications(Action<ExportNotice[], int> show)
    {
        this.show = show;
        timer = new DispatcherTimer(DispatcherPriority.Background) { Interval = PollInterval };
        timer.Tick += async delegate { await Poll(); };
        if (File.Exists(Preference)) Enable();
    }

    internal void SetEnabled(bool enabled)
    {
        if (enabled == Enabled) return;
        if (enabled)
        {
            Directory.CreateDirectory(DesktopServices.StateDirectory);
            using (File.Open(Preference, FileMode.OpenOrCreate, FileAccess.Write, FileShare.Read)) { }
            Enable();
        }
        else
        {
            File.Delete(Preference);
            session = null;
            timer.Stop();
        }
    }

    private void Enable()
    {
        session = new ExportNoticeSession(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        timer.Interval = PollInterval;
        timer.Start();
    }

    internal void ObservePort(int activePort)
    {
        if (activePort <= 0 || activePort == port) return;
        port = activePort;
        if (Enabled) timer.Interval = PollInterval;
    }

    private async Task Poll()
    {
        var target = session;
        if (target == null || polling) return;
        polling = true;
        int preferred = port;
        try
        {
            var result = await Task.Run(delegate
            {
                var batch = DesktopServices.ReadExportNotices(preferred, target.OpenedAt);
                if (batch != null) return batch;
                int savedPort = DesktopServices.ReadSettings().Port;
                return savedPort == preferred ? null : DesktopServices.ReadExportNotices(savedPort, target.OpenedAt);
            });
            if (session != target) return;
            timer.Interval = result == null ? OfflineInterval : PollInterval;
            if (result == null) return;
            // Keep a newer port discovered by the status UI while the request was in flight.
            if (port == preferred) port = result.Port;
            var fresh = target.Accept(result.Alerts, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            if (fresh.Length > 0) show(fresh, result.Port);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        finally { polling = false; }
    }

    public void Dispose()
    {
        session = null;
        timer.Stop();
    }
}

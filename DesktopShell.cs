using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Forms = System.Windows.Forms;

internal sealed class DesktopShell : IDisposable
{
    private static readonly IntPtr MessageWindows = new IntPtr(-3);
    private const int ShowWindowMessage = 0x8001; // WM_APP + 1
    private const string IconResource = "TopazMonitor.ico";
    private readonly Application application;
    private readonly HwndSource receiver;
    private readonly System.Drawing.Icon smallIcon;
    private readonly Forms.NotifyIcon tray;
    private readonly DesktopNotifications notifications;
    private readonly Forms.ContextMenuStrip menu;
    private readonly bool forceSoftware;
    private readonly Forms.ToolStripItem openWeb, changeCollector;
    private MonitorDesktop window;
    private MonitorStatus status;
    private bool trayBusy, disposed;
    private int noticePort;

    private DesktopShell(Application app, string instance, bool forceSoftware)
    {
        application = app;
        this.forceSoftware = forceSoftware;
        using (var stream = typeof(DesktopShell).Assembly.GetManifestResourceStream(IconResource))
        {
            var size = Forms.SystemInformation.SmallIconSize;
            smallIcon = new System.Drawing.Icon(stream, size.Width, size.Height);
        }
        menu = new Forms.ContextMenuStrip();
        menu.Items.Add("打开 Topaz Monitor", null, delegate { ShowWindow(); });
        openWeb = menu.Items.Add("打开监控网页", null, delegate
        {
            if (status != null && status.ActivePort > 0)
                DesktopServices.Open("http://127.0.0.1:" + status.ActivePort + "/");
        });
        changeCollector = menu.Items.Add("启动采集", null, async delegate
        {
            if (status == null || trayBusy) return;
            bool isRunning = status.ActivePort > 0 || status.State == "Running" || status.State == "Queued";
            trayBusy = true;
            changeCollector.Enabled = false;
            try
            {
                if (window != null) await window.TrayChange(isRunning);
                else await Task.Run(() => DesktopServices.Control(isRunning ? "StopMonitor" : "StartMonitor"));
            }
            catch (Exception error)
            {
                if (!disposed) Forms.MessageBox.Show(error.Message, "Topaz Monitor", Forms.MessageBoxButtons.OK, Forms.MessageBoxIcon.Warning);
            }
            finally
            {
                trayBusy = false;
                if (!disposed) RefreshTray();
            }
        });
        menu.Opening += delegate { RefreshTray(); };
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("退出桌面应用", null, delegate { Exit(); });
        tray = new Forms.NotifyIcon { Text = "Topaz Monitor", Icon = smallIcon, ContextMenuStrip = menu, Visible = true };
        tray.MouseClick += delegate(object sender, Forms.MouseEventArgs e)
        {
            if (e.Button == Forms.MouseButtons.Left) ShowWindow();
        };
        tray.BalloonTipClicked += delegate
        {
            if (noticePort > 0 && notifications.Enabled) DesktopServices.Open("http://127.0.0.1:" + noticePort + "/");
        };
        notifications = new DesktopNotifications(ShowNotices);

        receiver = new HwndSource(new HwndSourceParameters(instance) { ParentWindow = MessageWindows });
        receiver.AddHook(OnMessage);
        application.SessionEnding += delegate { if (window != null) window.AllowExit(); };
    }

    private async void RefreshTray()
    {
        if (trayBusy || disposed) return;
        trayBusy = true;
        openWeb.Enabled = false;
        changeCollector.Enabled = false;
        changeCollector.Text = "正在检查采集状态…";
        try
        {
            var previous = status;
            status = await Task.Run(() => DesktopServices.Health(previous) != null ? previous : DesktopServices.Status());
            if (disposed || status == null) return;
            notifications.ObservePort(status.ActivePort);
            bool isRunning = status.ActivePort > 0 || status.State == "Running" || status.State == "Queued";
            openWeb.Enabled = status.ActivePort > 0;
            changeCollector.Text = isRunning ? "停止采集" : "启动采集";
            changeCollector.Enabled = isRunning || (status.NodeAvailable && !status.PortInUse);
        }
        catch (Exception)
        {
            if (!disposed) changeCollector.Text = "采集状态暂不可用";
        }
        finally { trayBusy = false; }
    }

    private void ShowNotices(ExportNotice[] notices, int port)
    {
        noticePort = port;
        string detail;
        if (notices.Length == 1)
        {
            var item = notices[0];
            string model = String.IsNullOrWhiteSpace(item.Model) ? "Topaz 导出" : item.Model.Replace("slp-2.6", "Starlight Precise 2.6");
            if (model.Length > 100) model = model.Substring(0, 99) + "…";
            detail = model + " · " + NoticeLabel(item.Kind);
        }
        else
        {
            var counts = new System.Collections.Generic.Dictionary<string, int>();
            foreach (var item in notices)
            {
                string group = item.Kind == "phase" ? "progress" : item.Kind;
                int count;
                counts.TryGetValue(group, out count);
                counts[group] = count + 1;
            }
            var labels = new System.Collections.Generic.List<string>();
            foreach (var kind in new[] { "completed", "failed", "progress" })
            {
                int count;
                if (counts.TryGetValue(kind, out count)) labels.Add(NoticeLabel(kind) + " " + count + " 项");
            }
            detail = String.Join(" · ", labels);
        }
        var icon = Array.Exists(notices, item => item.Kind != "completed") ? Forms.ToolTipIcon.Warning : Forms.ToolTipIcon.Info;
        tray.ShowBalloonTip(5000, "Topaz Monitor", detail, icon);
    }

    private static string NoticeLabel(string kind)
    {
        switch (kind)
        {
            case "completed": return "导出已完成";
            case "failed": return "导出失败";
            case "phase": return "阶段长时间无日志";
            default: return "长时间无新进度";
        }
    }

    internal static BitmapFrame LoadWindowIcon()
    {
        using (var stream = typeof(DesktopShell).Assembly.GetManifestResourceStream(IconResource))
        {
            var decoder = new IconBitmapDecoder(stream, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
            return decoder.Frames[0];
        }
    }

    internal static int Run(bool fromLogon, bool forceSoftware)
    {
        string instance = InstanceName();
        using (var mutex = new Mutex(false, @"Local\" + instance))
        {
            bool owns = TryEnter(mutex);
            if (!owns && fromLogon) return 0;
            for (int attempt = 0; !owns && attempt < 30; attempt++)
            {
                if (RaiseExisting(instance)) return 0;
                Thread.Sleep(50);
                owns = TryEnter(mutex);
            }
            if (!owns) throw new InvalidOperationException("已有 Topaz Monitor 实例，暂时无法打开窗口。");
            try
            {
                var application = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
                DesktopAppearance.Load(application);
                using (var shell = new DesktopShell(application, instance, forceSoftware))
                {
                    if (!fromLogon) shell.ShowWindow();
                    return application.Run();
                }
            }
            finally { mutex.ReleaseMutex(); }
        }
    }

    private static bool TryEnter(Mutex mutex)
    {
        try { return mutex.WaitOne(0); }
        catch (AbandonedMutexException) { return true; }
    }

    private static string InstanceName()
    {
        using (var identity = WindowsIdentity.GetCurrent())
        using (var hash = SHA256.Create())
        {
            string key = DesktopServices.Root.TrimEnd(Path.DirectorySeparatorChar).ToUpperInvariant() + "|" + identity.User.Value;
            return "TopazMonitor-" + BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(key)), 0, 12).Replace("-", "");
        }
    }

    private static bool RaiseExisting(string instance)
    {
        IntPtr target = FindWindowEx(MessageWindows, IntPtr.Zero, null, instance);
        if (target == IntPtr.Zero) return false;
        uint process;
        if (GetWindowThreadProcessId(target, out process) == 0) return false;
        AllowSetForegroundWindow(process);
        return PostMessage(target, ShowWindowMessage, IntPtr.Zero, IntPtr.Zero);
    }

    private IntPtr OnMessage(IntPtr handle, int message, IntPtr wparam, IntPtr lparam, ref bool handled)
    {
        if (message == ShowWindowMessage)
        {
            handled = true;
            application.Dispatcher.BeginInvoke(DispatcherPriority.Normal, new Action(ShowWindow));
        }
        return IntPtr.Zero;
    }

    private void ShowWindow()
    {
        if (window == null) window = new MonitorDesktop(forceSoftware, notifications);
        if (!window.IsVisible) window.Show();
        if (window.WindowState == WindowState.Minimized) window.WindowState = WindowState.Normal;
        foreach (Window owned in window.OwnedWindows)
        {
            if (owned.IsVisible && owned.Activate()) return;
        }
        window.Activate();
    }

    private void Exit()
    {
        if (window != null)
        {
            foreach (Window owned in window.OwnedWindows)
            {
                if (owned.IsVisible)
                {
                    owned.Activate();
                    return;
                }
            }
            IntPtr handle = new WindowInteropHelper(window).Handle;
            if (handle != IntPtr.Zero && !IsWindowEnabled(handle)) return;
            window.AllowExit();
        }
        application.Shutdown();
    }

    public void Dispose()
    {
        disposed = true;
        notifications.Dispose();
        receiver.Dispose();
        tray.Visible = false;
        tray.Dispose();
        menu.Dispose();
        smallIcon.Dispose();
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr previous, string className, string windowName);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(uint process);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool PostMessage(IntPtr window, int message, IntPtr wparam, IntPtr lparam);

    [DllImport("user32.dll")]
    private static extern bool IsWindowEnabled(IntPtr window);
}

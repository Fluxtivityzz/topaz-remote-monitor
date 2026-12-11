using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;

internal sealed partial class MonitorDesktop : Window
{
    private enum DesktopPage { Overview, Remote, Devices, Collection, Hardware, Application, Diagnostics }
    private static readonly Brush Ink = DesktopAppearance.Text;
    private static readonly Brush Muted = DesktopAppearance.Secondary;
    private static readonly Brush Accent = DesktopAppearance.Brand;
    private static readonly string[] PageNames = { "概览", "远程访问", "配对设备", "采集与历史", "硬件与功耗", "应用设置", "诊断" };
    private static readonly string[] PageIcons = { "\uE80F", "\uE71B", "\uE772", "\uE9D9", "\uE945", "\uE713", "\uE946" };
    private static readonly string[] CpuValues = { "auto", "builtin", "hwinfo", "libre", "off" };
    private static readonly string[] PowerValues = { "auto", "xiaomi", "ha", "off" };

    private readonly TextBlock title = Text("概览", 33, Ink, true);
    private readonly MonitorStatusBadge headline = new MonitorStatusBadge();
    private readonly TextBlock message = Text("", 12, Muted);
    private readonly DispatcherTimer timer = new DispatcherTimer(DispatcherPriority.Background) { Interval = TimeSpan.FromSeconds(8) };
    private readonly TextBlock[] pendingDots = new TextBlock[PageNames.Length];
    private FrameworkElement powerStatusCard;
    private readonly Button[] navigation = new Button[PageNames.Length];
    private readonly ScrollViewer[] pages = new ScrollViewer[PageNames.Length];
    private readonly NavigationMotion motion;
    private readonly NumberField port = new NumberField(1, 65535);
    private readonly NumberField sample = new NumberField(5, 60);
    private readonly NumberField days = new NumberField(1, 30);
    private readonly SettingField logPath = new SettingField("使用 Topaz 默认日志目录");
    private readonly SettingField dataPath = new SettingField("使用项目的 data 目录");
    private readonly ComboBox cpu = SelectBox("自动选择", "内置检测", "HWiNFO", "Libre Hardware Monitor", "关闭采集");
    private readonly SettingField sensor = new SettingField("自动选择传感器");
    private readonly SettingSwitch nvidia = new SettingSwitch("采集 NVIDIA GPU 数据");
    private readonly ComboBox power = SelectBox("自动选择", "米家智能插座 3", "Home Assistant", "关闭采集");
    private readonly NumberField xiaomiPoll = new NumberField(1, 60);
    private readonly TextBlock xiaomiStatus = Text("扫码后自动识别插座并保存凭据。", 13, Muted);
    private readonly TextBlock powerReading = Text("等待后台采集", 13, Muted);
    private readonly TextBlock cpuReading = Text("等待后台采集", 13, Muted);
    private readonly SettingField haUrl = new SettingField("http://homeassistant.local:8123");
    private readonly SettingField haEntity = new SettingField("sensor.computer_power");
    private readonly SettingField haToken = new SettingField("输入访问令牌", true);
    private readonly TextBlock localAddress = Text("正在检查…", 14, Muted);
    private readonly TextBlock remoteMessage = Text("正在检查 Tailscale…", 14, Muted);
    private readonly TextBlock diagnostics = Text("正在读取诊断信息…", 14, Muted);
    private readonly TextBlock temperatureDiagnostics = Text("—", 13, Muted);
    private readonly TextBlock reloadDescription = Text("应用已保存的草稿并验证新采样。", 13, Muted);
    private readonly TextBlock graphics = Text("", 14, Muted);
    private readonly SettingSwitch hardwareAcceleration = new SettingSwitch("硬件加速", true);
    private readonly SettingSwitch monitoring = new SettingSwitch("后台监控", true);
    private readonly Button restart = ActionButton("重启监控");
    private readonly Button open = ActionButton("打开网页");
    private readonly Button saveSettings = ActionButton("保存设置", true);
    private readonly Button saveAndApply = ActionButton("保存并重启");
    private readonly SettingSwitch autostart = new SettingSwitch("登录后自动启动", true);
    private readonly SettingSwitch exportNotices = new SettingSwitch("导出通知", true);
    private readonly Button enableRemote = ActionButton("配置私有访问", true);
    private readonly Button disableRemote = ActionButton("关闭此转发");
    private readonly Button openRemote = ActionButton("打开网页");
    private readonly Button copyRemote = ActionButton("复制网址");
    private readonly Button remoteSetup = ActionButton("查看设置");

    private MonitorStatus status;
    private CollectorHealth health;
    private RemoteStatus remote;
    private readonly bool forceSoftware;
    private readonly DesktopNotifications notifications;
    private bool working, checking, checkingRemote, remoteRefreshRequested, closed, allowExit;
    private bool startupMigration = true, statusReadFailed;
    private bool refreshAfterAction;
    private bool freshStatusRequired;
    private int statusRevision;
    private int page = -1;
    private int remotePort;
    private int configuredPort;
    private DateTime remoteRead = DateTime.MinValue;
    private DateTime taskRead = DateTime.MinValue;
    private DateTime fallbackRead = DateTime.MinValue;
    private string savedRevision;
    private string collectionSnapshot, powerSnapshot;

    internal MonitorDesktop(bool forceSoftware, DesktopNotifications notifications)
    {
        this.forceSoftware = forceSoftware;
        this.notifications = notifications;
        Title = "Topaz Monitor";
        Icon = DesktopShell.LoadWindowIcon();
        Background = DesktopAppearance.Canvas;
        Foreground = Ink;
        FontFamily = new FontFamily("Segoe UI, Microsoft YaHei UI");
        FontSize = 14;
        UseLayoutRounding = true;
        SnapsToDevicePixels = true;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        MinWidth = 720;
        MinHeight = 520;
        Width = 1060;
        Height = 745;

        var split = new Grid { Background = DesktopAppearance.Shell };
        split.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(186) });
        split.ColumnDefinitions.Add(new ColumnDefinition());
        Content = split;
        var rail = BuildRail();
        split.Children.Add(rail);
        motion = new NavigationMotion(rail, title);
        rail.Loaded += delegate { AlignRail(); };
        rail.SizeChanged += delegate { Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(AlignRail)); };

        var main = new Grid { Background = DesktopAppearance.Canvas };
        main.RowDefinitions.Add(new RowDefinition { Height = new GridLength(78) });
        main.RowDefinitions.Add(new RowDefinition());
        main.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        Place(split, main, 1, 0);
        var header = new DockPanel { Margin = new Thickness(28, 5, 32, 0) };
        title.VerticalAlignment = VerticalAlignment.Center;
        saveSettings.VerticalAlignment = VerticalAlignment.Center;
        saveAndApply.VerticalAlignment = VerticalAlignment.Center;
        headline.Margin = new Thickness(14, 0, 0, 0);
        saveSettings.Margin = new Thickness(14, 0, 0, 0);
        saveAndApply.Margin = new Thickness(8, 0, 0, 0);
        saveSettings.Click += async delegate { await SaveEdits(false); };
        saveAndApply.Click += async delegate { await SaveEdits(true); };
        DockPanel.SetDock(headline, Dock.Right);
        header.Children.Add(headline);
        header.Children.Add(title);
        main.Children.Add(header);

        LoadCollectorFields(DesktopServices.ReadSettings());
        UpdateAppliedAppearance();
        foreach (var field in new[] { port.TextEditor, sample.TextEditor, days.TextEditor, logPath.TextEditor,
            dataPath.TextEditor, sensor.TextEditor, xiaomiPoll.TextEditor, haUrl.TextEditor, haEntity.TextEditor })
            field.TextChanged += delegate { UpdateSaveControls(); };
        cpu.SelectionChanged += delegate { UpdateSaveControls(); };
        power.SelectionChanged += delegate { UpdateSaveControls(); };
        nvidia.Checked += delegate { UpdateSaveControls(); };
        nvidia.Unchecked += delegate { UpdateSaveControls(); };

        var viewport = new Grid { Margin = new Thickness(28, 0, 18, 0), ClipToBounds = true };
        Place(main, viewport, 0, 1);
        var content = new[] { BuildOverview(), BuildRemote(), BuildDevicesPage(), BuildCollection(), BuildPower(), BuildApplication(), BuildDiagnostics() };
        for (int index = 0; index < content.Length; index++)
        {
            pages[index] = new ScrollViewer
            {
                Content = content[index], Visibility = Visibility.Hidden, IsHitTestVisible = false,
                RenderTransform = new TranslateTransform(), Background = DesktopAppearance.Canvas,
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
                PanningMode = PanningMode.VerticalOnly
            };
            viewport.Children.Add(pages[index]);
        }
        var footer = new DockPanel { Margin = new Thickness(28, 4, 30, 10), MinHeight = 24 };
        DockPanel.SetDock(saveAndApply, Dock.Right);
        footer.Children.Add(saveAndApply);
        DockPanel.SetDock(saveSettings, Dock.Right);
        footer.Children.Add(saveSettings);
        message.VerticalAlignment = VerticalAlignment.Center;
        message.TextWrapping = TextWrapping.Wrap;
        footer.Children.Add(message);
        Place(main, footer, 0, 2);

        SelectPage(DesktopPage.Overview);
        UpdateStatusControls();
        timer.Tick += async delegate { await RefreshStatus(); };
        SourceInitialized += delegate { InitializeRendering(); };
        IsVisibleChanged += async delegate { await UpdateStatusTimer(); };
        StateChanged += async delegate { await UpdateStatusTimer(); };
        SystemParameters.StaticPropertyChanged += MotionPreferenceChanged;
        Closed += delegate
        {
            closed = true;
            timer.Stop();
            RenderCapability.TierChanged -= UpdateRendering;
            SystemParameters.StaticPropertyChanged -= MotionPreferenceChanged;
            motion.Settle();
        };
    }

    internal void AllowExit()
    {
        allowExit = true;
    }

    protected override void OnClosing(CancelEventArgs e)
    {
        base.OnClosing(e);
        if (allowExit || e.Cancel) return;
        e.Cancel = true;
        Dispatcher.BeginInvoke(DispatcherPriority.Normal, new Action(Hide));
    }

    private async Task UpdateStatusTimer()
    {
        if (!IsVisible || WindowState == WindowState.Minimized)
        {
            timer.Stop();
            motion.Settle();
            AlignRail();
            return;
        }
        timer.Start();
        await RefreshStatus();
    }

    private void InitializeRendering()
    {
        DesktopAppearance.ApplyDarkTitleBar(this);
        RenderCapability.TierChanged += UpdateRendering;
        UpdateRendering(this, EventArgs.Empty);
    }

    private void UpdateRendering(object sender, EventArgs e)
    {
        int tier = RenderCapability.Tier >> 16;
        graphics.Text = forceSoftware ? "软件渲染 · 本次由启动参数指定"
            : RenderOptions.ProcessRenderMode == RenderMode.SoftwareOnly ? "软件渲染 · 硬件加速已关闭"
            : tier == 0 ? "软件渲染 · 当前环境无法启用 GPU 加速"
            : "GPU 硬件加速可用 · Tier " + tier;
        if (tier == 0)
        {
            motion.Settle();
            AlignRail();
        }
    }

    private void ApplyHardwareAcceleration(bool enabled)
    {
        var mode = enabled && !forceSoftware ? RenderMode.Default : RenderMode.SoftwareOnly;
        if (mode == RenderMode.SoftwareOnly)
        {
            motion.Settle();
            AlignRail();
        }
        RenderOptions.ProcessRenderMode = mode;
        var source = PresentationSource.FromVisual(this) as HwndSource;
        if (source != null && source.CompositionTarget != null)
            source.CompositionTarget.RenderMode = mode;
        hardwareAcceleration.IsChecked = mode == RenderMode.Default;
        UpdateRendering(this, EventArgs.Empty);
    }

    private Grid BuildRail()
    {
        var rail = new Grid { Margin = new Thickness(10, 12, 10, 9) };
        var item = new GridLength(NavigationMotion.RailRowHeight);
        foreach (var height in new[] { new GridLength(28), item, item, item, new GridLength(35), item, item, item, new GridLength(1, GridUnitType.Star), item })
            rail.RowDefinitions.Add(new RowDefinition { Height = height });
        var overviewLabel = Text("工作台", 11, Muted, true);
        overviewLabel.Margin = new Thickness(13, 2, 0, 0);
        Place(rail, overviewLabel, 0, 0);
        var settingsLabel = Text("设置", 11, Muted, true);
        settingsLabel.Margin = new Thickness(13, 12, 0, 0);
        Place(rail, settingsLabel, 0, 4);
        int[] rows = { 1, 2, 3, 5, 6, 7, 9 };
        var iconFont = new FontFamily("Segoe MDL2 Assets");
        for (int index = 0; index < PageNames.Length; index++)
        {
            var destination = (DesktopPage)index;
            var label = new StackPanel { Orientation = Orientation.Horizontal };
            var icon = new TextBlock { Text = PageIcons[index], FontSize = 16, FontFamily = iconFont, Width = 31,
                VerticalAlignment = VerticalAlignment.Center };
            label.Children.Add(icon);
            label.Children.Add(new TextBlock { Text = PageNames[index], VerticalAlignment = VerticalAlignment.Center });
            var dot = Text("•", 16, Accent);
            dot.VerticalAlignment = VerticalAlignment.Center;
            dot.Margin = new Thickness(8, 0, 0, 0);
            dot.Visibility = Visibility.Collapsed;
            pendingDots[index] = dot;
            label.Children.Add(dot);
            var button = DesktopAppearance.Style(new Button { Content = label, Margin = new Thickness(0, 0, 0, NavigationMotion.RailItemGap) }, "RailButton");
            AutomationProperties.SetName(button, PageNames[index]);
            button.Click += delegate { SelectPage(destination); };
            Place(rail, button, 0, rows[index]);
            navigation[index] = button;
        }
        return rail;
    }

    private void AlignRail()
    {
        if (page >= 0 && !closed) motion.MoveRail(navigation[page], false, false);
    }

    private void MotionPreferenceChanged(object sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName != "ClientAreaAnimation" || SystemParameters.ClientAreaAnimation) return;
        if (!Dispatcher.CheckAccess())
        {
            Dispatcher.BeginInvoke(DispatcherPriority.Normal, new Action(delegate { MotionPreferenceChanged(sender, e); }));
            return;
        }
        motion.Settle();
        AlignRail();
    }

    private void SelectPage(DesktopPage destination)
    {
        int index = (int)destination;
        if (index == page) return;
        bool switching = page >= 0;
        if (switching)
        {
            if (pages[page].IsKeyboardFocusWithin) navigation[index].Focus();
            navigation[page].Tag = null;
        }
        int direction = index > page ? 1 : -1;
        page = index;
        title.Text = PageNames[index];
        UpdateSaveControls();
        navigation[index].Tag = "Selected";
        bool animate = switching && IsVisible && WindowState != WindowState.Minimized && SystemParameters.ClientAreaAnimation;
        bool enhanced = RenderOptions.ProcessRenderMode != RenderMode.SoftwareOnly && RenderCapability.Tier >= (1 << 16);
        motion.SwitchPage(pages[index], direction, animate && enhanced);
        motion.MoveRail(navigation[index], animate, enhanced);
        if (destination == DesktopPage.Remote) { RefreshRemote(); RefreshIpv6(); }
        if (destination == DesktopPage.Devices) RefreshIpv6();
    }

    private void LoadCollectorFields(MonitorSettings preferences)
    {
        configuredPort = preferences.Port;
        savedRevision = preferences.CollectorRevision;
        port.Value = preferences.Port;
        sample.Value = preferences.SampleSeconds;
        days.Value = preferences.RetentionDays;
        nvidia.IsChecked = preferences.NvidiaEnabled;
        cpu.SelectedIndex = Math.Max(0, Array.IndexOf(CpuValues, preferences.CpuSource));
        power.SelectedIndex = Math.Max(0, Array.IndexOf(PowerValues, preferences.PowerSource));
        xiaomiPoll.Value = preferences.XiaomiPollSeconds;
        logPath.Text = preferences.LogDirectory ?? "";
        dataPath.Text = preferences.DataDirectory ?? "";
        sensor.Text = preferences.CpuSensor ?? "";
        haUrl.Text = preferences.HomeAssistantUrl ?? "";
        haEntity.Text = preferences.HomeAssistantEntity ?? "";
        collectionSnapshot = CollectionFingerprint();
        powerSnapshot = PowerFingerprint();
        UpdateSaveControls();
    }

    private void UpdateAppliedAppearance()
    {
        var applied = DesktopServices.AppliedSettings();
        ApplyHardwareAcceleration(applied.HardwareAcceleration);
        remotePreference.SelectedIndex = applied.RemotePreference == "tailscale" ? 1 : 0;
    }

    private StackPanel BuildOverview()
    {
        var result = Page();
        monitoring.Requested += async delegate
        {
            if (monitoring.IsChecked == true)
                await ChangeMonitor("正在关闭…", "监控已关闭。", "StopMonitor");
            else
                await ChangeMonitor("正在启动…", "已请求启动监控。", "StartMonitor");
        };
        open.Content = "打开本机网页";
        open.Click += delegate { if (status != null && status.ActivePort > 0) OpenTarget(LocalUrl(status.ActivePort)); };
        var openPreferred = ActionButton("打开远程网页");
        openPreferred.Click += async delegate { await OpenPreferredRemote(); };
        Add(result, Card("监控网页", localAddress, Buttons(open, openPreferred)));
        Add(result, Section("采集服务"));
        Add(result, Card("后台监控", "采集导出进度和硬件读数。关闭窗口后继续运行。", monitoring));
        restart.Click += async delegate {
            if (!ConfirmRestart()) return;
            await RunAction("正在重启监控…", "监控已重启，已确认新采样。", delegate {
                DesktopServices.RestartAndWait(DesktopServices.ReadSettings());
            }, UpdateAppliedAppearance);
        };
        Add(result, Card("应用已保存设置", reloadDescription, restart));
        Add(result, Section("快捷入口"));
        var pairing = ActionButton("配对设备");
        pairing.Click += delegate { SelectPage(DesktopPage.Devices); };
        var powerStatus = ActionButton("查看功耗");
        powerStatus.Click += delegate
        {
            SelectPage(DesktopPage.Hardware);
            Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(() => powerStatusCard.BringIntoView()));
        };
        Add(result, Card("设备与功耗", "管理已配对的浏览器或查看整机实测功耗。", Buttons(pairing, powerStatus)));
        return result;
    }

    private StackPanel BuildApplication()
    {
        var result = Page();
        Add(result, Section("启动"));
        autostart.Requested += async delegate {
            if (status == null) return;
            bool enabled = !status.AutoStart;
            await RunAction("正在更新登录任务…", enabled ? "已启用登录自启。" : "已关闭登录自启。", delegate {
                DesktopServices.Control("InstallStartup", enabled ? "" : "-Manual");
            });
        };
        Add(result, Card("登录后自动启动", "登录当前 Windows 账户后开始采集，桌面应用留在系统托盘。", autostart));
        Add(result, Section("通知"));
        exportNotices.IsChecked = notifications.Enabled;
        exportNotices.Requested += delegate
        {
            try
            {
                notifications.SetEnabled(!notifications.Enabled);
                exportNotices.IsChecked = notifications.Enabled;
                message.Foreground = Muted;
                message.Text = notifications.Enabled ? "已开启导出通知。" : "已关闭导出通知。";
            }
            catch (IOException) { message.Text = "无法保存通知设置。请检查项目目录的写入权限。"; }
            catch (UnauthorizedAccessException) { message.Text = "无法保存通知设置。请检查项目目录的写入权限。"; }
        };
        Add(result, Card("导出通知", "桌面应用在托盘时，通知导出完成、失败或长时间无进展。", exportNotices));
        Add(result, Section("界面"));
        hardwareAcceleration.Requested += async delegate
        {
            if (forceSoftware) return;
            bool enabled = hardwareAcceleration.IsChecked != true;
            await RunAction("正在保存渲染设置…", enabled ? "已开启硬件加速设置。" : "已切换到软件渲染。",
                delegate { DesktopServices.SaveHardwareAcceleration(enabled); },
                delegate { ApplyHardwareAcceleration(enabled); });
        };
        Add(result, Card("界面硬件加速", graphics, hardwareAcceleration));
        Add(result, Section("备份与迁移"));
        var includeHistory = new CheckBox { Content = "包含历史快照", Foreground = Ink, VerticalAlignment = VerticalAlignment.Center };
        var export = ActionButton("导出备份", true);
        export.Click += async delegate
        {
            if (working) return;
            var dialog = new Microsoft.Win32.SaveFileDialog { Filter = "Topaz 配置备份 (*.zip)|*.zip",
                FileName = "Topaz-Backup-" + DateTime.Now.ToString("yyyyMMdd-HHmm"), AddExtension = true };
            if (dialog.ShowDialog(this) != true) return;
            bool history = includeHistory.IsChecked == true;
            await RunAction("正在生成备份…", "备份已保存。", () => DesktopBackup.Export(dialog.FileName, history));
        };
        var import = ActionButton("预览并导入");
        import.Click += async delegate
        {
            if (working) return;
            var dialog = new Microsoft.Win32.OpenFileDialog { Filter = "Topaz 配置备份 (*.zip)|*.zip", CheckFileExists = true };
            if (dialog.ShowDialog(this) != true) return;
            try
            {
                bool hasHistory;
                var incoming = DesktopBackup.Preview(dialog.FileName, out hasHistory);
                if (!ConfirmImport(incoming, hasHistory ? " 历史快照可在下一步合并。" : "")) return;
                bool mergeHistory = hasHistory && MessageBox.Show(this, "将历史合并到当前已应用的数据目录？相同记录保留本机版本。",
                    "历史快照", MessageBoxButton.YesNo, MessageBoxImage.Question) == MessageBoxResult.Yes;
                var destination = DesktopServices.AppliedSettings();
                if (await RunAction("正在导入…", "已导入为草稿。在概览应用后生效。", delegate
                {
                    if (mergeHistory) DesktopBackup.RestoreHistory(dialog.FileName, destination);
                    DesktopServices.SaveSettings(incoming);
                })) LoadCollectorFields(incoming);
            }
            catch (Exception error) { ShowError(error); }
        };
        var previous = ActionButton("恢复上一份");
        previous.Click += async delegate
        {
            if (working) return;
            try
            {
                var settings = DesktopServices.PreviousSettings();
                if (settings == null) { message.Text = "还没有已应用配置的备份。"; return; }
                if (!ConfirmImport(settings, "")) return;
                settings.CollectorRevision = Guid.NewGuid().ToString("N");
                if (await RunAction("正在恢复草稿…", "上一份配置已恢复为草稿。", () => DesktopServices.SaveSettings(settings)))
                    LoadCollectorFields(settings);
            }
            catch (Exception error) { ShowError(error); }
        };
        Add(result, Card("配置备份", "导出当前已应用设置，可选附带硬件、导出与验收记录。", Buttons(includeHistory, export)));
        Add(result, Card("导入与恢复", "迁移后重新连接插座、证书与配对设备。", Buttons(import, previous)));
        return result;
    }

    private bool ConfirmImport(MonitorSettings candidate, string extra)
    {
        var current = DesktopServices.ReadSettings();
        return MessageBox.Show(this, "当前设置\n" + DesktopBackup.Describe(current) + "\n\n导入草稿\n" +
            DesktopBackup.Describe(candidate) + "\n\n导入将替换尚未保存的设置。" + extra, "预览配置",
            MessageBoxButton.OKCancel, MessageBoxImage.Question) == MessageBoxResult.OK;
    }
    private StackPanel BuildCollection()
    {
        var result = Page();
        Add(result, Card("本机采集端口", "更改后请在「远程访问」核对 Tailscale 转发。", port));
        Add(result, Card("Topaz 日志目录", "留空时使用 Topaz Video 的 Windows 默认日志目录。", DirectoryPicker(logPath, "Topaz 日志目录")));
        Add(result, Card("数据库与凭据目录", "留空时使用项目下的 data。切换目录后会使用新目录中的历史和凭据。", DirectoryPicker(dataPath, "数据库与凭据目录")));
        Add(result, Section("采样与保留"));
        Add(result, Card("硬件采样间隔", "单位为秒。日志进度另行持续读取。", sample));
        Add(result, Card("历史保留天数", "缩短保留期后，重启监控会清理超期记录。", days));
        return result;
    }

    private string CollectionFingerprint()
    {
        return String.Join("\u001f", port.TextEditor.Text, sample.TextEditor.Text, days.TextEditor.Text, logPath.Text, dataPath.Text);
    }

    private string PowerFingerprint()
    {
        return String.Join("\u001f", cpu.SelectedIndex.ToString(), sensor.Text, nvidia.IsChecked.ToString(),
            power.SelectedIndex.ToString(), xiaomiPoll.TextEditor.Text, haUrl.Text, haEntity.Text);
    }

    private void UpdateSaveControls()
    {
        bool collection = page == (int)DesktopPage.Collection;
        bool hardware = page == (int)DesktopPage.Hardware;
        bool settingsPage = collection || hardware;
        bool changed = collection ? collectionSnapshot != CollectionFingerprint() : hardware && powerSnapshot != PowerFingerprint();
        bool pendingCollection = collectionSnapshot != null && collectionSnapshot != CollectionFingerprint();
        bool pendingHardware = powerSnapshot != null && powerSnapshot != PowerFingerprint();
        pendingDots[(int)DesktopPage.Collection].Visibility = pendingCollection ? Visibility.Visible : Visibility.Collapsed;
        pendingDots[(int)DesktopPage.Hardware].Visibility = pendingHardware ? Visibility.Visible : Visibility.Collapsed;
        foreach (var item in new[] { DesktopPage.Collection, DesktopPage.Hardware })
        {
            int index = (int)item;
            var pending = item == DesktopPage.Collection ? pendingCollection : pendingHardware;
            AutomationProperties.SetName(navigation[index], PageNames[index] + (pending ? "，有未保存更改" : ""));
        }
        saveSettings.Visibility = saveAndApply.Visibility = settingsPage ? Visibility.Visible : Visibility.Collapsed;
        saveSettings.IsEnabled = saveAndApply.IsEnabled = changed && !working;
    }

    private bool ConfirmRestart()
    {
        return health == null || health.ActiveJobs == 0 ||
            MessageBox.Show(this, "当前有导出任务。重启采集时，预览连接和硬件采样会短暂中断。继续？",
                Title, MessageBoxButton.YesNo, MessageBoxImage.Question) == MessageBoxResult.Yes;
    }

    private async Task SaveEdits(bool apply)
    {
        try
        {
            if (working) return;
            var config = DesktopServices.ReadSettings();
            var editedPage = (DesktopPage)page;
            if (editedPage == DesktopPage.Collection)
            {
                if (days.Value < config.RetentionDays && MessageBox.Show(this, "缩短历史保留期会在下次启动时清理超期记录。继续保存？",
                    Title, MessageBoxButton.YesNo, MessageBoxImage.Question) != MessageBoxResult.Yes) return;
                config.Port = port.Value;
                config.SampleSeconds = sample.Value;
                config.RetentionDays = days.Value;
                config.LogDirectory = FullPath(logPath.Text);
                config.DataDirectory = FullPath(dataPath.Text);
            }
            else if (editedPage == DesktopPage.Hardware)
            {
                config.CpuSource = CpuValues[cpu.SelectedIndex];
                config.CpuSensor = sensor.Text.Trim();
                config.NvidiaEnabled = nvidia.IsChecked == true;
                config.PowerSource = PowerValues[power.SelectedIndex];
                config.XiaomiPollSeconds = xiaomiPoll.Value;
                config.HomeAssistantUrl = haUrl.Text.Trim();
                config.HomeAssistantEntity = haEntity.Text.Trim();
            }
            else return;
            if (apply && !ConfirmRestart()) return;
            config.CollectorRevision = Guid.NewGuid().ToString("N");
            string snapshot = editedPage == DesktopPage.Collection ? CollectionFingerprint() : PowerFingerprint();
            bool saved = false;
            await RunAction(apply ? "正在保存并重新启动…" : "正在保存设置…",
                apply ? "设置已应用，已确认新采样。" : "草稿已保存。请在概览应用设置。", delegate {
                    DesktopServices.SaveSettings(config);
                    saved = true;
                    if (apply) DesktopServices.RestartAndWait(config);
                }, apply ? (Action)UpdateAppliedAppearance : null);
            if (!saved || closed) return;
            configuredPort = config.Port;
            savedRevision = config.CollectorRevision;
            if (editedPage == DesktopPage.Collection) collectionSnapshot = snapshot;
            else powerSnapshot = snapshot;
            UpdateStatusControls();
            if (page == (int)DesktopPage.Remote) RefreshRemote(true);
        }
        catch (Exception error) { ShowError(error); }
    }

    private StackPanel BuildPower()
    {
        var result = Page();
        Add(result, Section("硬件采集"));
        Add(result, Card("CPU 温度来源", "自动模式优先读取内置传感器。HWiNFO 需要开启小工具上报。", cpu));
        var installCpu = ActionButton("启用或修复");
        var disableCpu = ActionButton("停用内置检测");
        var driverSite = ActionButton("获取 PawnIO");
        installCpu.Click += async delegate { await RunAction("正在启用内置检测…", "内置检测已启用。", () => DesktopServices.ConfigureCpuTemperature(false)); };
        disableCpu.Click += async delegate { await RunAction("正在停用内置检测…", "内置检测已停用。", () => DesktopServices.ConfigureCpuTemperature(true)); };
        driverSite.Click += delegate { DesktopServices.Open("https://pawnio.eu/"); };
        Add(result, Card("内置 CPU 温度检测", cpuReading, installCpu));
        var probeOptions = new StackPanel();
        Add(probeOptions, Card("硬件读取驱动", "首次使用需安装官方 PawnIO。", driverSite));
        Add(probeOptions, Card("后台温度组件", "停用后，自动模式会尝试其他温度来源。", disableCpu));
        Add(result, Disclosure("内置检测选项", probeOptions));
        Add(result, Card("CPU 传感器名称", "留空时自动选择。", sensor));
        Add(result, Card("GPU 采集", "读取利用率、温度、显存和 GPU 引擎。", nvidia));
        Add(result, Section("整机功耗"));
        Add(result, Card("整机功耗来源", "自动模式优先使用已保存的米家插座。", power));
        var scan = ActionButton("生成二维码", true);
        scan.Click += async delegate
        {
            var setup = new XiaomiSetupWindow(this);
            if (setup.ShowDialog() != true) return;
            xiaomiStatus.Text = "已连接「" + setup.SavedName + "」。凭据已加密保存，可随时重新扫码更新。";
            message.Text = String.Format("已保存米家插座 · 验证读数 {0:0.#} W", setup.SavedWatts);
            message.Foreground = DesktopAppearance.Live;
            await RefreshStatus();
        };
        var xiaomiFields = new StackPanel();
        Add(xiaomiFields, Card("米家智能插座", xiaomiStatus, scan));
        Add(xiaomiFields, Card("米家轮询间隔（秒）", "可设 1–60 秒，默认 3 秒。间隔过短可能增加超时。", xiaomiPoll));
        Add(result, xiaomiFields);
        var testPlug = ActionButton("刷新状态");
        testPlug.Click += async delegate { await RefreshStatus(true); };
        powerStatusCard = Card("功耗采集状态", powerReading, testPlug);
        Add(result, powerStatusCard);
        var home = new StackPanel();
        Add(home, Card("服务地址", "例如 http://homeassistant.local:8123", haUrl));
        Add(home, Card("功率实体", "填写以 W 或 kW 上报的 sensor 实体。", haEntity));
        Add(home, Card("访问令牌", "由当前 Windows 账户加密保存。", haToken));
        var saveHa = ActionButton("保存 HA 令牌");
        saveHa.Click += async delegate {
            string secret = haToken.Text.Trim();
            if (await RunAction("正在保存令牌…", "Home Assistant 令牌已保存。", delegate { DesktopServices.SaveCredential("HomeAssistant", "", secret); }))
                haToken.Clear();
        };
        Add(home, Card("凭据存储", "切换电脑或 Windows 账户后需重新填写。", saveHa));
        var homeSettings = Disclosure("Home Assistant 设置", home);
        Action showProvider = delegate
        {
            xiaomiFields.Visibility = power.SelectedIndex <= 1 ? Visibility.Visible : Visibility.Collapsed;
            homeSettings.IsExpanded = power.SelectedIndex == 2;
            homeSettings.Visibility = power.SelectedIndex == 0 || power.SelectedIndex == 2 ? Visibility.Visible : Visibility.Collapsed;
        };
        showProvider();
        power.SelectionChanged += delegate { showProvider(); };
        Add(result, homeSettings);
        return result;
    }

    private StackPanel BuildRemote()
    {
        var result = Page();
        AddIpv6Settings(result);
        enableRemote.Click += async delegate { await ChangeRemote("Enable"); };
        disableRemote.Click += async delegate { await ChangeRemote("Disable"); };
        openRemote.Click += delegate { if (remote != null && !String.IsNullOrEmpty(remote.PrivateUrl)) OpenTarget(remote.PrivateUrl); };
        copyRemote.Click += delegate { CopyRemoteAddress(remote == null ? null : remote.PrivateUrl); };
        Add(result, Card("Tailscale 备用入口", remoteMessage, Buttons(openRemote, copyRemote, remoteSetup)));
        Add(result, Card("默认远程入口", "用于概览里的「打开远程网页」。", remotePreference));
        Add(result, Section("连接设置"));
        Add(result, ipv6Editor);
        var refresh = ActionButton("刷新状态");
        refresh.Click += delegate { RefreshRemote(true); };
        var setup = new StackPanel();
        Add(setup, Card("Tailscale Serve", "为已获授权的 tailnet 设备启用 HTTPS 转发。", Buttons(enableRemote, disableRemote, refresh)));
        var instructions = ActionButton("Tailscale 安装说明");
        instructions.Click += delegate { OpenTarget("https://tailscale.com/docs/install/windows"); };
        var help = ActionButton("HTTPS 配置帮助");
        help.Click += delegate { OpenTarget("https://tailscale.com/docs/features/tailscale-serve"); };
        Add(setup, Card("安装与授权", "观看设备也需要连接到获准访问的 tailnet。", Buttons(instructions, help)));
        var tailscaleSettings = Disclosure("Tailscale 设置与帮助", setup);
        remoteSetup.Click += delegate { tailscaleSettings.IsExpanded = true; tailscaleSettings.BringIntoView(); tailscaleSettings.Focus(); };
        Add(result, tailscaleSettings);
        return result;
    }

    private StackPanel BuildDiagnostics()
    {
        var result = Page();
        var refresh = ActionButton("刷新诊断");
        refresh.Click += async delegate { await RefreshStatus(true); };
        Add(result, Card("运行状态", diagnostics, refresh));
        Add(result, Card("最近成功的传感器读数", temperatureDiagnostics));
        var logs = ActionButton("打开运行日志目录");
        logs.Click += delegate {
            try { Directory.CreateDirectory(DesktopServices.StateDirectory); OpenTarget(DesktopServices.StateDirectory); }
            catch (Exception error) { ShowError(error); }
        };
        var folder = ActionButton("打开项目目录");
        folder.Click += delegate { OpenTarget(DesktopServices.Root); };
        Add(result, Section("文件"));
        Add(result, Card("运行日志", "监控启动失败时，可以查看 monitor.stderr.log。", logs));
        Add(result, Card("项目文件", "程序、设置和本机采集数据的目录。", folder));
        return result;
    }

    private async Task ChangeMonitor(string pending, string success, string mode)
    {
        await RunAction(pending, success, delegate { DesktopServices.Control(mode); });
    }

    private async Task ChangeRemote(string mode)
    {
        if (status == null) return;
        int targetPort = status.ActivePort > 0 ? status.ActivePort : status.DesiredPort;
        await RunAction("正在处理私有访问…", "已完成操作，正在更新私有访问状态。", delegate {
            var action = new ProcessStartInfo(typeof(MonitorDesktop).Assembly.Location, "--private " + mode + " " + targetPort)
            {
                UseShellExecute = true, Verb = "runas", WorkingDirectory = DesktopServices.Root
            };
            using (var child = Process.Start(action))
            {
                child.WaitForExit();
                if (child.ExitCode != 0) throw new InvalidOperationException("私有访问配置未完成。");
            }
        });
        RefreshRemote(true);
    }

    private async Task<bool> RunAction(string pending, string success, Action action, Action apply = null)
    {
        if (working) return false;
        working = true;
        freshStatusRequired = true;
        statusRevision++;
        message.Text = pending;
        message.Foreground = Muted;
        UpdateStatusControls();
        bool completed = false;
        try
        {
            await Task.Run(action);
            if (!closed)
            {
                if (apply != null) apply();
                message.Text = success;
                message.Foreground = DesktopAppearance.Live;
            }
            completed = true;
        }
        catch (Exception error)
        {
            if (!closed) ShowError(error);
        }
        finally
        {
            working = false;
            if (!closed) UpdateStatusControls();
        }
        if (!closed) await RefreshStatus(true);
        return completed;
    }

    private async Task RefreshStatus(bool afterAction = false)
    {
        if (working || closed) return;
        if (checking)
        {
            refreshAfterAction |= afterAction;
            return;
        }
        checking = true;
        int revision = statusRevision;
        try
        {
            bool migrate = startupMigration;
            startupMigration = false;
            var previous = status;
            bool full = migrate || afterAction || previous == null || DateTime.UtcNow - taskRead >= TimeSpan.FromSeconds(60);
            bool recoveryDue = DateTime.UtcNow - fallbackRead >= TimeSpan.FromSeconds(20);
            var fresh = await Task.Run(delegate
            {
                if (migrate)
                {
                    try { DesktopServices.Control("SyncTrayStartup"); }
                    catch (InvalidOperationException) { }
                    catch (TimeoutException) { }
                }
                var sample = full ? null : DesktopServices.Health(previous);
                bool queryTasks = full || (sample == null && recoveryDue);
                if (!queryTasks) return Tuple.Create(previous, sample, false);
                var windows = DesktopServices.Status();
                return Tuple.Create(windows, DesktopServices.Health(windows), true);
            });
            if (!closed && revision == statusRevision)
            {
                status = fresh.Item1;
                health = fresh.Item2;
                if (status != null) notifications.ObservePort(status.ActivePort);
                if (fresh.Item3) taskRead = fallbackRead = DateTime.UtcNow;
                statusReadFailed = false;
                freshStatusRequired = false;
                UpdateStatusControls();
                if (page == (int)DesktopPage.Remote) RefreshRemote();
                if (page == (int)DesktopPage.Remote || page == (int)DesktopPage.Devices) RefreshIpv6();
            }
        }
        catch (Exception)
        {
            if (!closed && revision == statusRevision)
            {
                statusReadFailed = true;
                freshStatusRequired = false;
                UpdateStatusControls();
                diagnostics.Text = "无法读取监控任务状态，请刷新诊断或查看运行日志。";
            }
        }
        finally { checking = false; }
        if (refreshAfterAction)
        {
            refreshAfterAction = false;
            await RefreshStatus(true);
        }
    }

    private int RemoteTargetPort
    {
        get { return status == null ? configuredPort : status.ActivePort > 0 ? status.ActivePort : status.DesiredPort; }
    }

    private async void RefreshRemote(bool force = false)
    {
        if (closed) return;
        if (checkingRemote)
        {
            remoteRefreshRequested |= force;
            return;
        }
        int targetPort = RemoteTargetPort;
        if (!force && remotePort == targetPort && DateTime.UtcNow - remoteRead < TimeSpan.FromSeconds(20)) return;

        checkingRemote = true;
        try
        {
            var fresh = await Task.Run(() => DesktopServices.Remote("Status", targetPort));
            if (closed || targetPort != RemoteTargetPort) return;
            remote = fresh;
            remotePort = targetPort;
            remoteRead = DateTime.UtcNow;
            remoteMessage.Text = !fresh.Installed ? "未安装 Tailscale"
                : !fresh.Connected ? "请先登录 Tailscale"
                : !fresh.CanInspect ? "已连接。读取 Serve 状态需要管理员权限。"
                : String.IsNullOrEmpty(fresh.PrivateUrl) ? "已连接。尚无匹配的私有转发。" : "私有访问已启用";
            if (!String.IsNullOrEmpty(fresh.PrivateUrl)) remoteMessage.Text = fresh.PrivateUrl + Environment.NewLine + "私有访问已启用";
            SyncRemoteFallback(fresh);
            UpdateStatusControls();
        }
        catch (Exception)
        {
            if (!closed && targetPort == RemoteTargetPort)
            {
                remote = null;
                remotePort = targetPort;
                remoteRead = DateTime.UtcNow;
                remoteMessage.Text = "无法读取 Tailscale 状态";
                UpdateStatusControls();
            }
        }
        finally
        {
            checkingRemote = false;
            bool repeat = remoteRefreshRequested;
            remoteRefreshRequested = false;
            if (!closed && (repeat || (page == (int)DesktopPage.Remote && RemoteTargetPort != targetPort)))
                RefreshRemote(repeat);
        }
    }

    private void UpdateStatusControls()
    {
        bool running = status != null && status.ActivePort > 0;
        bool starting = status != null && (status.State == "Running" || status.State == "Queued") && !running;
        if (statusReadFailed) headline.Show("状态读取失败", MonitorStatusBadge.Tone.Warning);
        else if (running && health == null) headline.Show("等待采集状态", MonitorStatusBadge.Tone.Waiting);
        else if (running && !health.SampleAt.HasValue) headline.Show("正在准备首个采样", MonitorStatusBadge.Tone.Waiting);
        else if (running && !health.SampleFresh) headline.Show("采样已过期", MonitorStatusBadge.Tone.Warning);
        else if (running && !health.LogReadable) headline.Show("硬件在线 · 日志异常", MonitorStatusBadge.Tone.Warning);
        else if (running) headline.Show("正在采集", MonitorStatusBadge.Tone.Active);
        else if (status == null) headline.Show("读取状态中", MonitorStatusBadge.Tone.Waiting);
        else if (starting) headline.Show("正在启动", MonitorStatusBadge.Tone.Waiting);
        else if (status.PortInUse) headline.Show("端口已占用", MonitorStatusBadge.Tone.Warning);
        else headline.Show("监控已关闭", MonitorStatusBadge.Tone.Idle);
        localAddress.Text = running ? LocalUrl(status.ActivePort) : status == null ? "—" : LocalUrl(status.DesiredPort);
        monitoring.IsChecked = running || starting;
        bool canManage = !working && !freshStatusRequired && !statusReadFailed && status != null;
        monitoring.IsEnabled = canManage && (monitoring.IsChecked == true || (status.NodeAvailable && !status.PortInUse));
        restart.IsEnabled = canManage && (running || DesktopServices.HasDraft);
        UpdateSaveControls();
        hardwareAcceleration.IsEnabled = !working && !forceSoftware;
        open.IsEnabled = running;
        autostart.IsEnabled = canManage;
        autostart.IsChecked = status != null && status.AutoStart;
        bool currentRemote = remote != null && remotePort == RemoteTargetPort;
        bool activeRemote = currentRemote && !String.IsNullOrEmpty(remote.PrivateUrl);
        enableRemote.IsEnabled = canManage && running && currentRemote && remote.Connected && !activeRemote;
        disableRemote.IsEnabled = canManage && running && (activeRemote || (currentRemote && remote.Connected && !remote.CanInspect));
        enableRemote.Visibility = activeRemote ? Visibility.Collapsed : Visibility.Visible;
        disableRemote.Visibility = activeRemote || (currentRemote && remote.Connected && !remote.CanInspect) ? Visibility.Visible : Visibility.Collapsed;
        openRemote.IsEnabled = copyRemote.IsEnabled = running && activeRemote;
        openRemote.Visibility = copyRemote.Visibility = activeRemote ? Visibility.Visible : Visibility.Collapsed;
        remoteSetup.Visibility = activeRemote ? Visibility.Collapsed : Visibility.Visible;
        bool portChanged = running && status.ActivePort != status.DesiredPort;
        reloadDescription.Text = portChanged ? "当前端口 " + status.ActivePort + " · 已保存 " + status.DesiredPort
            + "。应用后请核对 Tailscale 转发。"
            : DesktopServices.HasDraft || (running && health != null && !String.Equals(health.Revision, savedRevision, StringComparison.Ordinal))
            ? "有设置待生效。重启监控后将检查新采样。" : "重启监控以应用已保存的采集和功耗设置。";
        if (status != null)
        {
            if (!xiaomiStatus.Text.StartsWith("已连接「", StringComparison.Ordinal))
                xiaomiStatus.Text = status.XiaomiConfigured ? "已保存插座凭据，可随时重新扫码更新。"
                    : "扫码后自动识别插座并保存凭据。";
            diagnostics.Text = "Node.js　" + (status.NodeAvailable ? "可用" : "缺失")
                + "　 ·　 HWiNFO　" + (status.HWiNFORunning ? "运行中" : "未运行") + Environment.NewLine
                + "米家凭据　" + (status.XiaomiConfigured ? "已保存" : "未设置")
                + "　 ·　 HA 令牌　" + (status.HomeAssistantConfigured ? "已保存" : "未设置") + Environment.NewLine
                + "任务　" + status.TaskName + "　 ·　 " + status.State
                + (status.LastResult.HasValue ? "　[" + status.LastResult.Value + "]" : "")
                + (health == null ? "" : Environment.NewLine + "硬件采样 " + FormatStamp(health.SampleAt)
                    + "　 ·　 日志扫描 " + FormatStamp(health.LastScan)
                    + (health.ActiveJobs > 0 ? Environment.NewLine + "最近帧进展 " + FormatStamp(health.LastFrameAt) : ""));
        }
        temperatureDiagnostics.Text = health == null ? "暂无采样状态"
            : SensorLine("CPU 温度", "Cpu", "°C") + Environment.NewLine
            + SensorLine("GPU 温度", "Gpu", "°C") + Environment.NewLine
            + SensorLine("整机功耗", "Power", "W");
        cpuReading.Text = health == null ? "等待后台采集" : SensorLine("当前读数", "Cpu", "°C");
        powerReading.Text = health == null ? "等待后台采集" : SensorLine("当前读数", "Power", "W");
    }

    private static string DescribeDirectStatus(CollectorHealth health)
    {
        if (health == null) return "等待后台状态";
        var direct = health.Direct;
        if (direct == null) return "当前后台未报告 IPv6 入口状态";
        var issue = DirectIssue(direct.Reason);
        if (issue != null) return issue;
        var text = direct.Listening ? "本机正在监听" + (direct.Port.HasValue ? " · TCP " + direct.Port : "") : "本机入口未监听";
        if (direct.Expires.HasValue) text += " · 证书到期 " + FormatStamp(direct.Expires);
        if (direct.RenewalIssue != null) text += Environment.NewLine + "证书重载" + (DirectIssue(direct.RenewalIssue) ?? "失败。");
        return text;
    }

    private static string DirectIssue(string reason)
    {
        switch (reason)
        {
            case "disabled": return "未启用 IPv6 视频直连";
            case "starting": return "正在启动本机 IPv6 入口";
            case "config_invalid": return "直连配置无法读取或无效。请检查 preview-direct.json。";
            case "address_unavailable": return "未找到可绑定的 IPv6。请核对域名 AAAA 记录和 Windows 网卡地址。";
            case "dns_unavailable": return "暂时无法查询公开 DNS。后台会自动重试。";
            case "port_in_use": return "直连端口已被占用。请检查监听该端口的程序。";
            case "port_denied": return "Windows 拒绝绑定直连端口。请检查端口保留和本机权限。";
            case "listener_failed": return "本机 IPv6 监听失败。请查看运行日志。";
            case "cert_missing": return "缺少证书或私钥文件。请核对配置路径。";
            case "cert_hostname": return "证书域名与直连网址不一致。";
            case "cert_not_yet_valid": return "证书尚未生效。请核对证书及系统时间。";
            case "cert_expired": return "证书已过期。请续签直连证书。";
            case "cert_invalid": return "证书或私钥无法加载。请检查 PEM 文件和证书配对。";
            default: return null;
        }
    }

    private static string FormatStamp(long? value)
    {
        return value.HasValue ? DateTimeOffset.FromUnixTimeMilliseconds(value.Value).ToLocalTime().ToString("MM/dd HH:mm:ss") : "—";
    }

    private string SensorLine(string label, string key, string unit)
    {
        SensorReading reading;
        if (health.Sensors == null || !health.Sensors.TryGetValue(key, out reading) || !reading.Enabled) return label + " · 未启用";
        string issue = reading.Error == null ? "" : " · " + SensorIssue(reading.Error)
            + (reading.Code.HasValue ? " (" + reading.Code.Value + ")" : "")
            + " · 连续 " + reading.Failures + " 次";
        if (!reading.Value.HasValue) return label + " · 等待读数" + issue;
        return String.Format("{0} · {1:0.#} {2} · {3} · {4}{5}{6}", label, reading.Value.Value, unit,
            reading.Source, FormatStamp(reading.At), reading.Fresh ? "" : "（上次成功）", issue);
    }

    private static string SensorIssue(string error)
    {
        switch (error)
        {
            case "hello_timeout": return "握手超时";
            case "read_timeout": return "读数超时";
            case "hello_network":
            case "read_network":
            case "connection": return "网络连接失败";
            case "credential":
            case "authentication": return "凭据验证失败";
            case "device_changed": return "设备地址已变化";
            case "device_reply": return "设备拒绝查询";
            default: return "暂时读不到功率";
        }
    }

    internal Task TrayChange(bool running)
    {
        return running ? ChangeMonitor("正在关闭…", "监控已关闭。", "StopMonitor")
            : ChangeMonitor("正在启动…", "已请求启动监控。", "StartMonitor");
    }
    private void ShowError(Exception error)
    {
        message.Text = "操作未完成";
        message.Foreground = Accent;
        MessageBox.Show(this, error.Message, Title, MessageBoxButton.OK, MessageBoxImage.Warning);
        var setting = error as CollectorSettingException;
        if (setting == null) return;
        var inputs = new System.Collections.Generic.Dictionary<string, TextBox> {
            { "port", port.TextEditor }, { "log", logPath.TextEditor }, { "data", dataPath.TextEditor },
            { "haUrl", haUrl.TextEditor }, { "haEntity", haEntity.TextEditor }
        };
        TextBox field;
        if (!inputs.TryGetValue(setting.Field, out field)) return;
        var target = setting.Field.StartsWith("ha", StringComparison.Ordinal) ? DesktopPage.Hardware : DesktopPage.Collection;
        SelectPage(target);
        if (target == DesktopPage.Hardware && power.SelectedIndex != 2) return;
        Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(() => { field.BringIntoView(); field.Focus(); field.SelectAll(); }));
    }

    private void OpenTarget(string target)
    {
        try { DesktopServices.Open(target); }
        catch (Exception error) { ShowError(error); }
    }

    private static string LocalUrl(int value) { return "http://127.0.0.1:" + value + "/"; }
    private static string FullPath(string path) { return String.IsNullOrWhiteSpace(path) ? "" : Path.GetFullPath(path.Trim()); }

    private static StackPanel Page()
    {
        return new StackPanel { Margin = new Thickness(0, 0, 13, 5) };
    }

    private static void Add(StackPanel page, FrameworkElement item)
    {
        page.Children.Add(item);
    }

    private static FrameworkElement Card(string heading, string description, FrameworkElement action = null)
    {
        return Card(heading, Text(description, 13, Muted), action);
    }

    private static TextBlock Section(string name)
    {
        var label = Text(name, 15, Ink, true);
        label.Margin = new Thickness(2, 22, 0, 11);
        return label;
    }

    private static Expander Disclosure(string header, FrameworkElement body)
    {
        return new Expander { Header = header, Content = body, Margin = new Thickness(0, 3, 0, 12) };
    }

    private static Border Card(string heading, TextBlock detail, FrameworkElement action = null)
    {
        var summary = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        var name = Text(heading, 15, Ink, true);
        name.TextWrapping = TextWrapping.Wrap;
        name.Margin = new Thickness(0, 0, 0, 5);
        detail.TextWrapping = TextWrapping.Wrap;
        summary.Children.Add(name);
        summary.Children.Add(detail);

        if (action != null)
        {
            var field = action as SettingField;
            if (field != null) field.SetAccessibleName(heading);
            var number = action as NumberField;
            if (number != null) number.SetAccessibleName(heading);
            var combo = action as ComboBox;
            if (combo != null) AutomationProperties.SetName(combo, heading);
            action.VerticalAlignment = VerticalAlignment.Center;
            action.HorizontalAlignment = action is Button || action is WrapPanel || action is SettingSwitch || action is NumberField
                ? HorizontalAlignment.Right : HorizontalAlignment.Stretch;
        }

        return new Border
        {
            Child = new SettingRow(summary, action), MinHeight = 70, CornerRadius = new CornerRadius(8),
            Background = DesktopAppearance.Card, BorderBrush = DesktopAppearance.Edge, BorderThickness = new Thickness(1),
            Padding = new Thickness(18, 13, 18, 13), Margin = new Thickness(0, 0, 0, 9)
        };
    }

    private static WrapPanel Buttons(params FrameworkElement[] children)
    {
        var buttons = new WrapPanel();
        foreach (var child in children)
        {
            child.Margin = new Thickness(4, 3, 0, 3);
            buttons.Children.Add(child);
        }
        return buttons;
    }

    private Grid DirectoryPicker(SettingField field, string label)
    {
        var line = new Grid();
        line.ColumnDefinitions.Add(new ColumnDefinition());
        line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        field.SetAccessibleName(label);
        line.Children.Add(field);
        var browse = ActionButton("浏览");
        AutomationProperties.SetName(browse, "浏览" + label);
        browse.Margin = new Thickness(7, 0, 0, 0);
        browse.Click += delegate
        {
            using (var dialog = new System.Windows.Forms.FolderBrowserDialog())
            {
                var owner = new System.Windows.Forms.NativeWindow();
                owner.AssignHandle(new WindowInteropHelper(this).Handle);
                try
                {
                    if (dialog.ShowDialog(owner) == System.Windows.Forms.DialogResult.OK)
                        field.Text = dialog.SelectedPath;
                }
                finally { owner.ReleaseHandle(); }
            }
        };
        Place(line, browse, 1, 0);
        return line;
    }

    private static void Place(Grid grid, FrameworkElement child, int column, int row)
    {
        Grid.SetColumn(child, column);
        Grid.SetRow(child, row);
        grid.Children.Add(child);
    }

    private static TextBlock Text(string content, double size, Brush tone, bool strong = false)
    {
        return new TextBlock { Text = content, FontSize = size, Foreground = tone,
            FontWeight = strong ? FontWeights.SemiBold : FontWeights.Normal };
    }

    private static Button ActionButton(string name, bool primary = false)
    {
        var button = new Button { Content = name, HorizontalContentAlignment = HorizontalAlignment.Center };
        return primary ? DesktopAppearance.Style(button, "PrimaryButton") : button;
    }

    private static ComboBox SelectBox(params string[] choices)
    {
        return new ComboBox { ItemsSource = choices, MinWidth = 96 };
    }
}


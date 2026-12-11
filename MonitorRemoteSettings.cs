using System;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

internal sealed partial class MonitorDesktop
{
    private readonly SettingField publicDomain = new SettingField("monitor.example.com");
    private readonly NumberField publicPort = new NumberField(1, 65535);
    private readonly SettingField publicCertificate = new SettingField("完整证书链 PEM 文件");
    private readonly SettingField publicKey = new SettingField("私钥 PEM 文件");
    private readonly TextBlock publicStatus = Text("正在读取…", 13, Muted);
    private readonly SettingSwitch publicEnabled = new SettingSwitch("域名 IPv6 入口");
    private readonly ComboBox remotePreference = SelectBox("域名 IPv6", "Tailscale");
    private readonly Button openIpv6 = ActionButton("打开网页");
    private readonly Button copyIpv6 = ActionButton("复制网址");
    private readonly Button testIpv6 = ActionButton("测试连接");
    private readonly MonitorStatusBadge reachability = new MonitorStatusBadge { Visibility = Visibility.Collapsed, Margin = new Thickness(0, 0, 8, 0) };
    private readonly Button saveIpv6Config = ActionButton("保存配置", true);
    private readonly Button enableIpv6AfterSave = ActionButton("保存并启用");
    private readonly Button addDevice = ActionButton("添加设备", true);
    private readonly TextBlock pairedSummary = Text("正在读取配对记录…", 13, Muted);
    private readonly TextBlock pairedAudit = Text("暂无访问记录", 13, Muted);
    private readonly StackPanel pairedRows = new StackPanel();
    private Expander ipv6Editor;
    private string pairedSnapshot;
    private string testedOrigin;
    private Ipv6Status ipv6;
    private bool ipv6Checking, ipv6Working;
    private bool testingDomain;
    private int ipv6Owner, ipv6Revision;

    private void AddIpv6Settings(StackPanel result)
    {
        int preferred = DesktopServices.AppliedSettings().RemotePreference == "tailscale" ? 1 : 0;
        remotePreference.SelectedIndex = preferred;
        remotePreference.SelectionChanged += delegate
        {
            int selected = remotePreference.SelectedIndex;
            if (selected < 0 || preferred == selected) return;
            try
            {
                DesktopServices.SaveRemotePreference(selected == 1 ? "tailscale" : "ipv6");
                preferred = selected;
                message.Text = "已保存默认远程入口";
                message.Foreground = DesktopAppearance.Live;
            }
            catch (Exception error) { remotePreference.SelectedIndex = preferred; ShowError(error); }
        };
        publicEnabled.IsEnabled = false;
        publicEnabled.Requested += async delegate
        {
            if (publicEnabled.IsChecked == true)
            {
                var fresh = await RunIpv6<Ipv6Status>(new { action = "pause" });
                if (fresh != null) ShowIpv6(fresh, false);
            }
            else if (ipv6 != null && ipv6.config != null)
            {
                var saved = ipv6.config;
                await ApplyIpv6(new Ipv6Profile { enabled = true, domain = saved.domain, port = saved.port,
                    certificate = saved.certificate, privateKey = saved.privateKey, tailscaleUrl = saved.tailscaleUrl }, false);
            }
            else
            {
                ipv6Editor.IsExpanded = true;
                publicDomain.TextEditor.Focus();
            }
        };
        openIpv6.Click += delegate { if (ipv6 != null && ipv6.listening) OpenTarget(ipv6.origin); };
        copyIpv6.Click += delegate { CopyRemoteAddress(ipv6 == null ? null : ipv6.origin); };
        testIpv6.Click += async delegate { await TestDomain(); };
        var access = new StackPanel();
        var indicators = new WrapPanel { HorizontalAlignment = HorizontalAlignment.Right };
        indicators.Children.Add(reachability);
        indicators.Children.Add(publicEnabled);
        access.Children.Add(indicators);
        var actions = Buttons(openIpv6, copyIpv6, testIpv6);
        actions.HorizontalAlignment = HorizontalAlignment.Right;
        actions.Margin = new Thickness(0, 4, 0, 0);
        access.Children.Add(actions);
        Add(result, Card("IPv6 域名", publicStatus, access));
        var fields = new StackPanel();
        publicPort.Value = 8443;
        Add(fields, Card("域名", "填写指向主机公网 IPv6 的域名。", publicDomain));
        Add(fields, Card("HTTPS 端口", "网页和视频共用这个端口。", publicPort));
        Add(fields, CertificateCard("证书链", publicCertificate));
        Add(fields, CertificateCard("证书私钥", publicKey));
        saveIpv6Config.Click += async delegate { await SaveIpv6(publicEnabled.IsChecked == true); };
        enableIpv6AfterSave.Click += async delegate { await SaveIpv6(true); };
        Add(fields, Buttons(saveIpv6Config, enableIpv6AfterSave));
        ipv6Editor = Disclosure("域名、端口与证书", fields);
        UpdateIpv6Controls();
    }

    private FrameworkElement CertificateCard(string title, SettingField field)
    {
        field.SetAccessibleName(title);
        var panel = new DockPanel { LastChildFill = true };
        var browse = ActionButton("浏览");
        browse.Margin = new Thickness(6, 0, 0, 0);
        DockPanel.SetDock(browse, Dock.Right);
        panel.Children.Add(browse);
        panel.Children.Add(field);
        browse.Click += delegate
        {
            var picker = new Microsoft.Win32.OpenFileDialog { Title = title, Filter = "PEM 文件|*.pem;*.crt;*.cer;*.key|所有文件|*.*" };
            if (picker.ShowDialog(this) == true) field.Text = picker.FileName;
        };
        return Card(title, "选择本机上的文件。", panel);
    }

    private async Task<T> RunIpv6<T>(object data, Action<string> showError = null) where T : class
    {
        if (ipv6Working || closed) return null;
        ipv6Working = true;
        if (data != null) ipv6Revision++;
        UpdateIpv6Controls();
        var current = status;
        try
        {
            var response = await Task.Run(() => DesktopRemoteClient.Send<T>(current, data));
            return closed ? null : response;
        }
        catch (Exception error)
        {
            if (!closed)
            {
                if (showError == null) ShowError(error);
                else showError(error.Message);
            }
            return null;
        }
        finally
        {
            ipv6Working = false;
            UpdateIpv6Controls();
        }
    }

    private async void RefreshIpv6()
    {
        if (ipv6Checking || ipv6Working || closed) return;
        ipv6Checking = true;
        var current = status;
        int revision = ipv6Revision;
        try
        {
            var fresh = await Task.Run(() => DesktopRemoteClient.Send<Ipv6Status>(current));
            if (!closed && !ipv6Working && status != null && status.ProcessId == current.ProcessId && revision == ipv6Revision)
            {
                ShowIpv6(fresh, ipv6Owner != current.ProcessId);
                ipv6Owner = current.ProcessId;
            }
        }
        catch (Exception)
        {
            if (!closed && !ipv6Working)
            {
                bool stopped = current == null || current.ActivePort == 0;
                publicStatus.Text = stopped ? "启动后台监控后可配置。" : "正在等待后台远程访问组件。";
                pairedSummary.Text = stopped ? "启动后台监控后可管理设备。" : "正在等待后台响应。";
                ipv6 = null;
                UpdateIpv6Controls();
            }
        }
        finally { ipv6Checking = false; }
    }

    private void ShowIpv6(Ipv6Status fresh, bool populate)
    {
        ipv6 = fresh;
        if (populate && fresh.config != null)
        {
            publicDomain.Text = fresh.config.domain;
            publicPort.Value = fresh.config.port;
            publicCertificate.Text = fresh.config.certificate;
            publicKey.Text = fresh.config.privateKey;
        }
        publicEnabled.IsChecked = fresh.enabled;
        string detail = fresh.reason != null ? DesktopRemoteClient.Explain(fresh.reason)
            : fresh.listening ? fresh.origin + " · 正在监听"
            : fresh.enabled ? "正在准备 HTTPS 入口" : "已关闭";
        if (fresh.expires.HasValue) detail += Environment.NewLine + "证书到期 " + FormatStamp(fresh.expires);
        if (fresh.renewalIssue != null && fresh.listening) detail += Environment.NewLine + "证书更新：" + DesktopRemoteClient.Explain(fresh.renewalIssue);
        if (health != null && health.Direct != null && health.Direct.Origin != null)
            detail += Environment.NewLine + "旧版视频加速 · " + DescribeDirectStatus(health);
        publicStatus.Text = detail;
        UpdateIpv6Controls();
        UpdatePairedRows(fresh);
    }

    private void UpdateIpv6Controls()
    {
        bool ready = ipv6 != null && !ipv6Working;
        publicEnabled.IsEnabled = ready;
        openIpv6.IsEnabled = addDevice.IsEnabled = ready && ipv6.listening;
        copyIpv6.IsEnabled = ready && !String.IsNullOrEmpty(ipv6.origin);
        testIpv6.IsEnabled = ready && !testingDomain && !String.IsNullOrEmpty(ipv6.origin);
        if (ipv6 == null || !String.Equals(ipv6.origin, testedOrigin, StringComparison.OrdinalIgnoreCase))
            reachability.Visibility = Visibility.Collapsed;
        saveIpv6Config.IsEnabled = ready;
        enableIpv6AfterSave.Visibility = ipv6 != null && ipv6.enabled ? Visibility.Collapsed : Visibility.Visible;
        enableIpv6AfterSave.IsEnabled = ready;
        pairedRows.IsEnabled = ready;
    }

    private async Task SaveIpv6(bool enabled)
    {
        try
        {
            string privateUrl = remote != null && remote.CanInspect ? remote.PrivateUrl
                : ipv6 == null || ipv6.config == null ? "" : ipv6.config.tailscaleUrl;
            var profile = new Ipv6Profile { enabled = enabled, domain = publicDomain.Text.Trim(), port = publicPort.Value,
                certificate = publicCertificate.Text.Trim(), privateKey = publicKey.Text.Trim(), tailscaleUrl = privateUrl ?? "" };
            await ApplyIpv6(profile, true);
        }
        catch (Exception error) { ShowError(error); }
    }

    private async Task ApplyIpv6(Ipv6Profile profile, bool populate)
    {
        var fresh = await RunIpv6<Ipv6Status>(new { action = "apply", config = profile });
        if (fresh != null) ShowIpv6(fresh, populate);
    }

    private async void SyncRemoteFallback(RemoteStatus state)
    {
        if (ipv6Working || ipv6 == null || !ipv6.configured || ipv6.config == null || !state.CanInspect) return;
        string url = state.PrivateUrl ?? "";
        if ((ipv6.config.tailscaleUrl ?? "") == url) return;
        var current = status;
        try
        {
            var fresh = await Task.Run(() => DesktopRemoteClient.Send<Ipv6Status>(current, new { action = "fallback", url = url }));
            if (!closed && !ipv6Working && status != null && status.ProcessId == current.ProcessId) ShowIpv6(fresh, false);
        }
        catch (Exception) { /* The next Serve status refresh retries the sync. */ }
    }

    private async Task OpenPreferredRemote()
    {
        if (remotePreference.SelectedIndex == 1)
        {
            try
            {
                int target = RemoteTargetPort;
                var fresh = await Task.Run(() => DesktopServices.Remote("Status", target));
                if (closed) return;
                if (!String.IsNullOrEmpty(fresh.PrivateUrl)) OpenTarget(fresh.PrivateUrl);
                else ShowError(new InvalidOperationException("请先配置 Tailscale Serve。"));
            }
            catch (Exception error) { ShowError(error); }
            return;
        }
        var state = await RunIpv6<Ipv6Status>(null);
        if (state == null) return;
        if (state.listening) OpenTarget(state.origin);
        else ShowError(new InvalidOperationException("请先启用域名 IPv6 入口。"));
    }

    private void CopyRemoteAddress(string address)
    {
        try
        {
            if (String.IsNullOrEmpty(address)) throw new InvalidOperationException("当前入口暂无网址。");
            Clipboard.SetText(address);
            message.Text = "网址已复制";
            message.Foreground = DesktopAppearance.Live;
        }
        catch (Exception error) { ShowError(error); }
    }

    private async Task TestDomain()
    {
        if (testingDomain || ipv6 == null || String.IsNullOrEmpty(ipv6.origin)) return;
        testedOrigin = ipv6.origin;
        testingDomain = true;
        reachability.Visibility = Visibility.Visible;
        reachability.ToolTip = null;
        reachability.Show("测试中…", MonitorStatusBadge.Tone.Waiting);
        UpdateIpv6Controls();
        try
        {
            var result = await DesktopRemoteClient.TestDomainAsync(testedOrigin);
            if (closed || ipv6 == null || !String.Equals(testedOrigin, ipv6.origin, StringComparison.OrdinalIgnoreCase)) return;
            reachability.Visibility = Visibility.Visible;
            if (result.Milliseconds.HasValue)
            {
                reachability.Show(result.Milliseconds.Value + " ms · 可达", MonitorStatusBadge.Tone.Active);
                reachability.ToolTip = "从本机打开 HTTPS 入口的耗时。";
            }
            else
            {
                reachability.Show("不可达", MonitorStatusBadge.Tone.Warning);
                reachability.ToolTip = result.Reason;
            }
        }
        finally
        {
            testingDomain = false;
            if (!closed) UpdateIpv6Controls();
        }
    }

    private Window RemoteDialog(string title, StackPanel panel, double width = 480)
    {
        var dialog = new Window { Title = title };
        panel.Margin = new Thickness(24);
        DesktopAppearance.SetDialogLayout(dialog, this, panel, width);
        return dialog;
    }

    private static StackPanel DialogField(string title, FrameworkElement field)
    {
        var container = new StackPanel { Margin = new Thickness(0, 0, 0, 12) };
        var label = Text(title, 13, Ink, true);
        label.Margin = new Thickness(0, 0, 0, 5);
        container.Children.Add(label);
        container.Children.Add(field);
        if (field is SettingField) ((SettingField)field).SetAccessibleName(title);
        else AutomationProperties.SetLabeledBy(field, label);
        return container;
    }

    private static StackPanel PermissionField(ComboBox role)
    {
        var panel = DialogField("访问权限", role);
        var hint = Text("可编辑设备可以修改共享书签和移除导出记录。", 12, Muted);
        hint.Margin = new Thickness(0, 5, 0, 0);
        hint.TextWrapping = TextWrapping.Wrap;
        panel.Children.Add(hint);
        return panel;
    }

    private static BitmapImage LinkQr(RemoteLink link)
    {
        const string prefix = "data:image/gif;base64,";
        if (link.qr == null || !link.qr.StartsWith(prefix, StringComparison.Ordinal))
            throw new InvalidOperationException("二维码无法显示，可使用配对链接。");
        using (var stream = new MemoryStream(Convert.FromBase64String(link.qr.Substring(prefix.Length))))
        {
            var bitmap = new BitmapImage();
            bitmap.BeginInit();
            bitmap.CacheOption = BitmapCacheOption.OnLoad;
            bitmap.StreamSource = stream;
            bitmap.EndInit();
            bitmap.Freeze();
            return bitmap;
        }
    }

    private void ShowPairing(RemoteLink link)
    {
        var panel = Page();
        var window = RemoteDialog("添加设备", panel);
        var heading = Text("在另一台设备上配对", 22, Ink, true);
        heading.Margin = new Thickness(0, 0, 0, 8);
        Add(panel, heading);
        const string instructions = "用要配对的手机扫码，或在其浏览器打开链接。";
        var detail = Text(instructions, 14, Muted);
        detail.TextWrapping = TextWrapping.Wrap;
        Add(panel, detail);
        var qr = new System.Windows.Controls.Image { Width = 208, Height = 208, Margin = new Thickness(0, 14, 0, 9) };
        AutomationProperties.SetName(qr, "配对二维码");
        System.Windows.Media.RenderOptions.SetBitmapScalingMode(qr, System.Windows.Media.BitmapScalingMode.NearestNeighbor);
        Add(panel, qr);
        var code = Text("", 32, Accent, true);
        var codeBox = new Border { Child = code, Background = DesktopAppearance.Card, BorderBrush = DesktopAppearance.Edge,
            BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(8), Padding = new Thickness(15, 8, 15, 8),
            Margin = new Thickness(0, 12, 0, 8), Visibility = Visibility.Collapsed };
        AutomationProperties.SetName(codeBox, "配对确认码");
        Add(panel, codeBox);
        var remaining = Text("等待外部设备…", 13, Muted);
        remaining.TextWrapping = TextWrapping.Wrap;
        remaining.Margin = new Thickness(0, 0, 0, 12);
        Add(panel, remaining);
        var fields = new StackPanel();
        var name = new SettingField("设备名称");
        var permission = SelectBox("仅查看", "可编辑");
        permission.SelectedIndex = 0;
        var approve = ActionButton("批准此设备", true);
        Add(fields, DialogField("设备名称", name));
        Add(fields, PermissionField(permission));
        Add(fields, approve);
        fields.Visibility = Visibility.Collapsed;
        Add(panel, fields);
        var feedback = Text("", 13, Muted);
        feedback.TextWrapping = TextWrapping.Wrap;
        feedback.Margin = new Thickness(0, 8, 0, 4);
        Add(panel, feedback);
        var copy = ActionButton("复制链接");
        copy.Click += delegate
        {
            try { Clipboard.SetText(link.url); feedback.Text = "链接已复制"; }
            catch (Exception error) { feedback.Text = error.Message; }
        };
        var openLink = ActionButton("打开配对链接");
        openLink.Click += delegate
        {
            try { DesktopServices.Open(link.url); }
            catch (Exception error) { feedback.Text = error.Message; }
        };
        var regenerate = ActionButton("重新生成");
        regenerate.Visibility = Visibility.Collapsed;
        var close = ActionButton("关闭");
        close.IsCancel = true;
        Add(panel, Buttons(copy, openLink, regenerate, close));
        bool ended = false, polling = false, approved = false;
        string requestId = null;
        var monitor = status;
        var poll = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(1400) };
        window.Closed += delegate { ended = true; poll.Stop(); };
        Action showQr = delegate
        {
            try { qr.Source = LinkQr(link); qr.Visibility = Visibility.Visible; }
            catch (Exception error) { qr.Visibility = Visibility.Collapsed; feedback.Text = error.Message; }
        };
        showQr();
        poll.Tick += async delegate
        {
            if (ended || polling || approved) return;
            long seconds = (link.expires - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) / 1000;
            if (seconds <= 0)
            {
                poll.Stop();
                approve.IsEnabled = copy.IsEnabled = openLink.IsEnabled = false;
                remaining.Text = "链接已过期，请重新生成。";
                qr.Visibility = Visibility.Collapsed;
                fields.Visibility = codeBox.Visibility = Visibility.Collapsed;
                regenerate.Visibility = Visibility.Visible;
                return;
            }
            polling = true;
            try
            {
                var state = await Task.Run(() => DesktopRemoteClient.Send<Ipv6Status>(monitor));
                if (ended || approved) return;
                remaining.Text = "有效期 " + String.Format("{0}:{1:00}", seconds / 60, seconds % 60);
                if (state.pairing != null && !String.IsNullOrEmpty(state.pairing.id) && requestId == null)
                {
                    requestId = state.pairing.id;
                    name.Text = state.pairing.name;
                    heading.Text = "确认这台设备";
                    detail.Text = "确认两端显示相同的 6 位数字，再选择权限。";
                    code.Text = state.pairing.code;
                    codeBox.Visibility = Visibility.Visible;
                    qr.Visibility = Visibility.Collapsed;
                    fields.Visibility = Visibility.Visible;
                    copy.Visibility = openLink.Visibility = Visibility.Collapsed;
                    feedback.Text = "";
                }
            }
            catch (Exception error) { if (!ended) remaining.Text = error.Message; }
            finally { polling = false; }
        };
        regenerate.Click += async delegate
        {
            regenerate.IsEnabled = false;
            var fresh = await RunIpv6<RemoteLink>(new { action = "pair" }, error => feedback.Text = error);
            if (ended) return;
            regenerate.IsEnabled = true;
            if (fresh == null) return;
            link = fresh;
            requestId = null;
            heading.Text = "在另一台设备上配对";
            detail.Text = instructions;
            remaining.Text = "等待外部设备…";
            feedback.Text = "";
            regenerate.Visibility = Visibility.Collapsed;
            copy.Visibility = openLink.Visibility = Visibility.Visible;
            approve.IsEnabled = copy.IsEnabled = openLink.IsEnabled = true;
            showQr();
            poll.Start();
        };
        approve.Click += async delegate
        {
            if (requestId == null) return;
            approve.IsEnabled = false;
            var state = await RunIpv6<Ipv6Status>(new { action = "approve", id = requestId, name = name.Text,
                role = permission.SelectedIndex == 1 ? "edit" : "view" }, error => feedback.Text = error);
            if (state == null) { if (!ended) approve.IsEnabled = true; return; }
            approved = true;
            ShowIpv6(state, false);
            poll.Stop();
            if (ended) return;
            fields.Visibility = Visibility.Collapsed;
            codeBox.Visibility = Visibility.Collapsed;
            heading.Text = "设备已配对";
            detail.Text = "浏览器会自动进入仪表盘。";
            remaining.Text = "";
            close.Content = "完成";
            copy.IsEnabled = openLink.IsEnabled = false;
        };
        poll.Start();
        window.ShowDialog();
        if (!approved)
            IgnoreCancelledPair(monitor, new Uri(link.url).Fragment.TrimStart('#'));
    }

    private static async void IgnoreCancelledPair(MonitorStatus monitor, string invite)
    {
        try { await Task.Run(() => DesktopRemoteClient.Send<Ipv6Status>(monitor, new { action = "cancel-pair", invite })); }
        catch (Exception) { /* The pending invite expires even if the monitor has stopped. */ }
    }

    private StackPanel BuildDevicesPage()
    {
        var result = Page();
        addDevice.Click += async delegate
        {
            var link = await RunIpv6<RemoteLink>(new { action = "pair" });
            if (link != null) ShowPairing(link);
        };
        var refresh = ActionButton("刷新");
        refresh.Click += delegate { RefreshIpv6(); };
        Add(result, Card("浏览器配对", pairedSummary, Buttons(addDevice, refresh)));
        Add(result, pairedRows);
        pairedAudit.TextWrapping = TextWrapping.Wrap;
        pairedAudit.Margin = new Thickness(14, 8, 14, 10);
        Add(result, Disclosure("最近访问记录", pairedAudit));
        return result;
    }

    private void UpdatePairedRows(Ipv6Status state)
    {
        var devices = state.devices ?? new RemoteDevice[0];
        pairedSummary.Text = (devices.Length == 0 ? "暂无已配对设备" : devices.Length + " 台已配对设备")
            + (state.listening ? " · 域名 IPv6 在线" : " · 在「远程访问」启用 IPv6 后可添加设备");
        string snapshot = String.Join("\n", devices.Select(item => String.Join("\u001f", item.id, item.name, item.role, item.origin, item.lastSeen)));
        if (snapshot != pairedSnapshot)
        {
            pairedSnapshot = snapshot;
            pairedRows.Children.Clear();
            foreach (var device in devices)
            {
                var edit = ActionButton("管理");
                AutomationProperties.SetName(edit, "管理 " + device.name);
                edit.Click += delegate { ShowDevice(device); };
                string details = (device.role == "edit" ? "可编辑" : "仅查看") + "　·　最近访问 " + FormatStamp(device.lastSeen);
                if (!String.Equals(state.origin, device.origin, StringComparison.OrdinalIgnoreCase)) details += Environment.NewLine + device.origin;
                Add(pairedRows, Card(device.name, details, edit));
            }
        }
        var events = state.events ?? new RemoteEvent[0];
        string audit = events.Length == 0 ? "暂无访问记录" : String.Join(Environment.NewLine,
            events.Select(entry => FormatStamp(entry.at) + "　" + RemoteEventLabel(entry.@event)
                + (String.IsNullOrEmpty(entry.name) ? "" : " · " + entry.name)));
        if (pairedAudit.Text != audit) pairedAudit.Text = audit;
    }

    private void ShowDevice(RemoteDevice device)
    {
        var panel = Page();
        var window = RemoteDialog("管理配对设备", panel);
        var heading = Text(device.name, 22, Ink, true);
        heading.TextWrapping = TextWrapping.Wrap;
        Add(panel, heading);
        var origin = Text(device.origin + "\n最近访问 " + FormatStamp(device.lastSeen), 13, Muted);
        origin.TextWrapping = TextWrapping.Wrap;
        origin.Margin = new Thickness(0, 7, 0, 16);
        Add(panel, origin);
        var name = new SettingField("设备名称") { Text = device.name };
        var role = SelectBox("仅查看", "可编辑");
        role.SelectedIndex = device.role == "edit" ? 1 : 0;
        var save = ActionButton("保存修改", true);
        var revoke = ActionButton("撤销授权");
        var close = ActionButton("关闭");
        close.IsCancel = true;
        var feedback = Text("", 13, Muted);
        feedback.TextWrapping = TextWrapping.Wrap;
        Add(panel, DialogField("设备名称", name));
        Add(panel, PermissionField(role));
        Add(panel, feedback);
        Add(panel, Buttons(save, revoke, close));
        save.Click += async delegate
        {
            save.IsEnabled = revoke.IsEnabled = false;
            var state = await RunIpv6<Ipv6Status>(new { action = "device-update", id = device.id, name = name.Text,
                role = role.SelectedIndex == 1 ? "edit" : "view" }, error => feedback.Text = error);
            if (state != null)
            {
                ShowIpv6(state, false);
                if (window.IsVisible) window.Close();
            }
            if (window.IsVisible) save.IsEnabled = revoke.IsEnabled = true;
        };
        revoke.Click += async delegate
        {
            if (MessageBox.Show(window, "撤销「" + device.name + "」的公网访问权限？", "撤销授权",
                MessageBoxButton.YesNo, MessageBoxImage.Question) != MessageBoxResult.Yes) return;
            save.IsEnabled = revoke.IsEnabled = false;
            var state = await RunIpv6<Ipv6Status>(new { action = "revoke", id = device.id }, error => feedback.Text = error);
            if (state != null)
            {
                ShowIpv6(state, false);
                if (window.IsVisible) window.Close();
            }
            if (window.IsVisible) save.IsEnabled = revoke.IsEnabled = true;
        };
        window.ShowDialog();
    }

    private static string RemoteEventLabel(string value)
    {
        switch (value)
        {
            case "paired": return "批准配对";
            case "revoked": return "撤销授权";
            case "invalid_pairing": return "拒绝无效或过期的配对";
            case "unpaired_session": return "拒绝未配对的会话";
            case "invalid_signature": return "拒绝无效的会话签名";
            case "unauthorized_api": return "拒绝无会话的业务请求";
            default: return "访问事件";
        }
    }
}

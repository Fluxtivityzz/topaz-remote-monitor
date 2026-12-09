using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;

internal sealed class XiaomiSetupWindow : Window
{
    private sealed class Device
    {
        public string Name { get; set; }
        public string Region { get; set; }
        public string Label { get { return Name + " · " + Region.ToUpperInvariant(); } }
    }

    private sealed class SetupMessage
    {
        public string Type { get; set; }
        public string Image { get; set; }
        public int Seconds { get; set; }
        public string Message { get; set; }
        public Device[] Devices { get; set; }
        public string Name { get; set; }
        public string Address { get; set; }
        public string Token { get; set; }
        public double Watts { get; set; }
    }

    private readonly Image qrImage = new Image { Width = 248, Height = 248 };
    private readonly Border qrFrame = new Border
    {
        Visibility = Visibility.Collapsed, Background = Brushes.White, Padding = new Thickness(9),
        CornerRadius = new CornerRadius(8), Margin = new Thickness(0, 12, 0, 3), HorizontalAlignment = HorizontalAlignment.Center
    };
    private readonly TextBlock status = new TextBlock { TextWrapping = TextWrapping.Wrap, Foreground = DesktopAppearance.Secondary };
    private readonly ComboBox devices = new ComboBox
    {
        Visibility = Visibility.Collapsed, DisplayMemberPath = "Label", Margin = new Thickness(0, 8, 0, 0)
    };
    private readonly Button generate = new Button { Content = "重新生成二维码", Margin = new Thickness(0, 0, 8, 0) };
    private readonly Button save = new Button { Content = "连接并保存", Visibility = Visibility.Collapsed, Margin = new Thickness(0, 0, 8, 0) };
    private readonly Button close = new Button { Content = "关闭", IsCancel = true };
    private readonly DispatcherTimer countdown = new DispatcherTimer(DispatcherPriority.Background) { Interval = TimeSpan.FromSeconds(1) };
    private readonly JavaScriptSerializer json = new JavaScriptSerializer();
    private Process worker;
    private DateTime expiration;
    private bool saving, closed;
    internal string SavedName { get; private set; }
    internal double SavedWatts { get; private set; }

    internal XiaomiSetupWindow(Window owner)
    {
        Owner = owner;
        Title = "连接米家智能插座";
        Width = 500;
        SizeToContent = SizeToContent.Height;
        ResizeMode = ResizeMode.NoResize;
        ShowInTaskbar = false;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        UseLayoutRounding = true;
        Background = DesktopAppearance.Canvas;
        Foreground = DesktopAppearance.Text;
        FontFamily = owner.FontFamily;
        FontSize = 14;
        var content = new StackPanel { Margin = new Thickness(26, 21, 26, 23) };
        Content = content;
        content.Children.Add(new TextBlock
        {
            Text = "米家扫码登录", FontSize = 22, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 0, 0, 9)
        });
        content.Children.Add(new TextBlock
        {
            Text = "用手机打开米家 App，点「＋」→「扫一扫」。扫码后在手机上确认登录。",
            TextWrapping = TextWrapping.Wrap
        });
        qrFrame.Child = qrImage;
        RenderOptions.SetBitmapScalingMode(qrImage, BitmapScalingMode.NearestNeighbor);
        AutomationProperties.SetName(qrImage, "小米账号登录二维码");
        content.Children.Add(qrFrame);
        status.Margin = new Thickness(0, 12, 0, 0);
        status.MinHeight = 24;
        content.Children.Add(status);
        AutomationProperties.SetName(devices, "选择供这台电脑使用的米家插座");
        content.Children.Add(devices);
        var actions = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right,
            Margin = new Thickness(0, 18, 0, 0) };
        actions.Children.Add(generate);
        actions.Children.Add(DesktopAppearance.Style(save, "PrimaryButton"));
        actions.Children.Add(close);
        content.Children.Add(actions);

        generate.Click += async delegate { await Generate(); };
        save.Click += delegate { SelectDevice(devices.SelectedIndex); };
        devices.SelectionChanged += delegate { save.IsEnabled = devices.SelectedIndex >= 0; };
        countdown.Tick += delegate { UpdateCountdown(); };
        Loaded += async delegate { await Generate(); };
        Closing += delegate(object sender, CancelEventArgs e) { e.Cancel = saving; };
        Closed += delegate { closed = true; ResetWorker(); };
    }

    private async Task Generate()
    {
        if (saving || closed) return;
        ResetWorker();
        devices.ItemsSource = null;
        devices.Visibility = Visibility.Collapsed;
        save.Visibility = Visibility.Collapsed;
        status.Text = "正在向小米请求二维码…";
        var app = Path.Combine(DesktopServices.Root, "runtime", "node.exe");
        var script = Path.Combine(DesktopServices.Root, "xiaomi-setup.mjs");
        var process = new Process
        {
            StartInfo = new ProcessStartInfo(File.Exists(app) ? app : "node.exe", "\"" + script + "\"")
            {
                WorkingDirectory = DesktopServices.Root, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            }
        };
        worker = process;
        try
        {
            process.Start();
            process.BeginErrorReadLine();
            while (worker == process)
            {
                string line = await process.StandardOutput.ReadLineAsync();
                if (worker != process || closed) return;
                if (line == null)
                {
                    status.Text = "扫码会话已结束，请重新生成。";
                    return;
                }
                var message = json.Deserialize<SetupMessage>(line);
                if (message.Type == "qr") ShowQr(message);
                else if (message.Type == "authorized")
                {
                    HideQr();
                    status.Text = "已确认登录，正在查找米家智能插座 3…";
                }
                else if (message.Type == "devices") ShowDevices(message.Devices);
                else if (message.Type == "verified")
                {
                    await SaveDevice(message);
                    return;
                }
                else if (message.Type == "failure")
                {
                    status.Text = message.Message;
                    return;
                }
            }
        }
        catch (Exception)
        {
            if (worker == process && !closed)
                status.Text = "无法开启米家扫码会话。请检查网络或完整解压部署包后重试。";
        }
        finally
        {
            if (worker == process)
            {
                ResetWorker();
                generate.IsEnabled = true;
                save.Visibility = Visibility.Collapsed;
            }
        }
    }

    private void ShowQr(SetupMessage message)
    {
        using (var stream = new MemoryStream(Convert.FromBase64String(message.Image)))
        {
            var image = new BitmapImage();
            image.BeginInit();
            image.CacheOption = BitmapCacheOption.OnLoad;
            image.StreamSource = stream;
            image.EndInit();
            image.Freeze();
            qrImage.Source = image;
        }
        expiration = DateTime.UtcNow.AddSeconds(message.Seconds);
        qrFrame.Visibility = Visibility.Visible;
        UpdateCountdown();
        countdown.Start();
    }

    private void UpdateCountdown()
    {
        int seconds = Math.Max(0, (int)Math.Ceiling((expiration - DateTime.UtcNow).TotalSeconds));
        if (seconds == 0)
        {
            HideQr();
            status.Text = "二维码已过期，请点击「重新生成二维码」。";
        }
        else status.Text = String.Format("等待扫码确认 · 剩余 {0}:{1:00}", seconds / 60, seconds % 60);
    }

    private void HideQr()
    {
        countdown.Stop();
        qrFrame.Visibility = Visibility.Collapsed;
        qrImage.Source = null;
    }

    private void ShowDevices(Device[] choices)
    {
        if (choices.Length == 1)
        {
            SelectDevice(0);
            return;
        }
        status.Text = "找到多只插座，请选择为这台电脑供电的那一只。";
        devices.ItemsSource = choices;
        devices.Visibility = Visibility.Visible;
        save.Visibility = Visibility.Visible;
        save.IsEnabled = false;
    }

    private void SelectDevice(int index)
    {
        if (worker == null || index < 0) return;
        devices.Visibility = Visibility.Collapsed;
        save.Visibility = Visibility.Collapsed;
        status.Text = "正在自动确认插座地址并读取功率…";
        try
        {
            worker.StandardInput.WriteLine(index.ToString(CultureInfo.InvariantCulture));
            worker.StandardInput.Flush();
        }
        catch (IOException) { status.Text = "扫码会话已结束，请重新生成。"; }
        catch (InvalidOperationException) { status.Text = "扫码会话已结束，请重新生成。"; }
    }

    private async Task SaveDevice(SetupMessage device)
    {
        saving = true;
        generate.IsEnabled = close.IsEnabled = false;
        status.Text = "已读取功率，正在保存插座凭据…";
        try
        {
            await Task.Run(() => DesktopServices.SaveCredential("Xiaomi", device.Address, device.Token));
            SavedName = device.Name;
            SavedWatts = device.Watts;
        }
        catch (Exception)
        {
            status.Text = "已连通插座，但无法保存凭据。请检查项目数据目录是否可写，再重新扫码。";
        }
        finally
        {
            saving = false;
            close.IsEnabled = true;
        }
        if (SavedName != null) DialogResult = true;
    }

    private void ResetWorker()
    {
        HideQr();
        var process = worker;
        worker = null;
        if (process == null) return;
        try { if (!process.HasExited) process.Kill(); }
        catch (InvalidOperationException) { }
        catch (Win32Exception) { }
        finally { process.Dispose(); }
    }
}

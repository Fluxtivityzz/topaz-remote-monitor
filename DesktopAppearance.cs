using System;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Markup;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shapes;

internal static class DesktopAppearance
{
    internal static readonly Brush Shell = Brush(28, 28, 29);
    internal static readonly Brush Canvas = Brush(35, 35, 37);
    internal static readonly Brush Card = Brush(47, 47, 49);
    internal static readonly Brush Edge = Brush(62, 62, 65);
    internal static readonly Brush Text = Brush(246, 245, 244);
    internal static readonly Brush Secondary = Brush(192, 190, 190);
    internal static readonly Brush Brand = Brush(236, 178, 151);
    internal static readonly Brush Live = Brush(154, 204, 169);

    private static Brush Brush(byte red, byte green, byte blue)
    {
        var brush = new SolidColorBrush(Color.FromRgb(red, green, blue));
        brush.Freeze();
        return brush;
    }

    internal static void Load(Application application)
    {
        using (var stream = typeof(DesktopAppearance).Assembly.GetManifestResourceStream("DesktopTheme.xaml"))
            application.Resources.MergedDictionaries.Add((ResourceDictionary)XamlReader.Load(stream));
    }

    internal static T Style<T>(T control, string key) where T : FrameworkElement
    {
        control.SetResourceReference(FrameworkElement.StyleProperty, key);
        return control;
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    internal static void ApplyDarkTitleBar(Window window)
    {
        if (SystemParameters.HighContrast) return;
        IntPtr handle = new WindowInteropHelper(window).Handle;
        int enabled = 1;
        if (DwmSetWindowAttribute(handle, 20, ref enabled, sizeof(int)) != 0)
            DwmSetWindowAttribute(handle, 19, ref enabled, sizeof(int));
    }

    internal static void SetDialogLayout(Window window, Window owner, FrameworkElement content, double width)
    {
        window.Owner = owner;
        window.Icon = owner.Icon;
        window.Background = Canvas;
        window.Foreground = Text;
        window.FontFamily = owner.FontFamily;
        window.FontSize = 14;
        window.WindowStartupLocation = WindowStartupLocation.CenterOwner;
        window.MaxHeight = Math.Max(320, SystemParameters.WorkArea.Height - 44);
        window.Width = Math.Min(width, Math.Max(320, SystemParameters.WorkArea.Width - 48));
        window.ResizeMode = ResizeMode.NoResize;
        window.SizeToContent = SizeToContent.Height;
        window.ShowInTaskbar = false;
        window.UseLayoutRounding = true;
        window.SnapsToDevicePixels = true;
        window.Content = new ScrollViewer { Content = content, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, PanningMode = PanningMode.VerticalOnly };
        window.SourceInitialized += delegate { ApplyDarkTitleBar(window); };
    }
}

internal sealed class NavigationMotion
{
    internal const double RailRowHeight = 51;
    internal const double RailItemGap = 4;

    private static readonly BitmapCache MovingPageCache = CreatePageCache();
    private static readonly IEasingFunction Glide = new QuarticEase { EasingMode = EasingMode.EaseOut };
    private static readonly IEasingFunction FadeOut = new QuadraticEase { EasingMode = EasingMode.EaseOut };
    private readonly Grid rail;
    private readonly Grid selection;
    private readonly TranslateTransform railOffset = new TranslateTransform();
    private readonly ScaleTransform markerScale = new ScaleTransform(1, 1);
    private readonly Border highlight;
    private readonly TextBlock heading;
    private readonly TranslateTransform headingOffset = new TranslateTransform();
    private ScrollViewer current, outgoing;
    private int transition;

    internal NavigationMotion(Grid rail, TextBlock heading)
    {
        this.rail = rail;
        this.heading = heading;
        heading.RenderTransform = headingOffset;
        selection = new Grid
        {
            Height = RailRowHeight - RailItemGap, VerticalAlignment = VerticalAlignment.Top,
            IsHitTestVisible = false, Visibility = Visibility.Hidden, RenderTransform = railOffset
        };
        selection.Children.Add(new Border { Background = Solid(47, 47, 48), CornerRadius = new CornerRadius(6) });
        var sheen = new LinearGradientBrush(Color.FromArgb(88, 236, 178, 151), Colors.Transparent, 14);
        sheen.Freeze();
        highlight = new Border { Background = sheen, CornerRadius = new CornerRadius(6), Opacity = 0 };
        selection.Children.Add(highlight);
        selection.Children.Add(new Border
        {
            Background = Solid(171, 171, 174), Width = 3, Height = 16, CornerRadius = new CornerRadius(1.5),
            HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Center,
            RenderTransformOrigin = new Point(.5, .5), RenderTransform = markerScale
        });
        Grid.SetRowSpan(selection, rail.RowDefinitions.Count);
        Panel.SetZIndex(selection, -1);
        rail.Children.Add(selection);
    }

    private static SolidColorBrush Solid(byte red, byte green, byte blue)
    {
        var brush = new SolidColorBrush(Color.FromRgb(red, green, blue));
        brush.Freeze();
        return brush;
    }

    private static BitmapCache CreatePageCache()
    {
        var cache = new BitmapCache { EnableClearType = false, SnapsToDevicePixels = false };
        cache.Freeze();
        return cache;
    }

    private static DoubleAnimation Animate(double from, double to, int milliseconds, IEasingFunction easing, bool hold = false)
    {
        return new DoubleAnimation(from, to, TimeSpan.FromMilliseconds(milliseconds))
        {
            EasingFunction = easing, FillBehavior = hold ? FillBehavior.HoldEnd : FillBehavior.Stop
        };
    }

    private static DoubleAnimationUsingKeyFrames Pulse(double from, double peak, double end, int peakTime, int duration)
    {
        var animation = new DoubleAnimationUsingKeyFrames { FillBehavior = FillBehavior.Stop };
        var curve = new KeySpline(.18, .68, .24, 1);
        animation.KeyFrames.Add(new LinearDoubleKeyFrame(from, KeyTime.FromTimeSpan(TimeSpan.Zero)));
        animation.KeyFrames.Add(new SplineDoubleKeyFrame(peak, KeyTime.FromTimeSpan(TimeSpan.FromMilliseconds(peakTime)), curve));
        animation.KeyFrames.Add(new SplineDoubleKeyFrame(end, KeyTime.FromTimeSpan(TimeSpan.FromMilliseconds(duration)), curve));
        return animation;
    }

    internal void MoveRail(Button target, bool animate, bool enhanced)
    {
        if (target == null || target.ActualHeight <= 0 || rail.ActualHeight <= 0) return;
        double destination = target.TranslatePoint(new Point(0, target.ActualHeight * .5), rail).Y - selection.Height * .5;
        double start = railOffset.Y;
        double stretch = markerScale.ScaleY;
        double sheen = highlight.Opacity;
        bool initialized = selection.Visibility == Visibility.Visible;
        selection.Visibility = Visibility.Visible;
        railOffset.BeginAnimation(TranslateTransform.YProperty, null);
        markerScale.BeginAnimation(ScaleTransform.ScaleYProperty, null);
        highlight.BeginAnimation(UIElement.OpacityProperty, null);
        railOffset.Y = destination;

        double distance = Math.Abs(destination - start);
        if (!animate || !initialized || distance < .75) return;
        int duration = enhanced ? 208 + (int)Math.Min(64, distance / 5) : 155;
        railOffset.BeginAnimation(TranslateTransform.YProperty, Animate(start, destination, duration, Glide));
        if (enhanced)
        {
            markerScale.BeginAnimation(ScaleTransform.ScaleYProperty, Pulse(stretch, 1.85, 1, 65, duration));
            highlight.BeginAnimation(UIElement.OpacityProperty, Pulse(sheen, .8, 0, 75, duration));
        }
    }

    internal void SwitchPage(ScrollViewer next, int direction, bool animate)
    {
        if (current == next) return;
        if (!animate || current == null)
        {
            Settle();
            if (current != null) ResetPage(current, false);
            current = next;
            ResetPage(next, true);
            return;
        }

        int ticket = ++transition;
        if (outgoing != null && outgoing != next) ResetPage(outgoing, false);
        var previous = current;
        outgoing = previous;
        current = next;
        var oldOffset = (TranslateTransform)previous.RenderTransform;
        var newOffset = (TranslateTransform)next.RenderTransform;
        bool returning = next.Visibility == Visibility.Visible;
        double fromY = returning ? newOffset.Y : 22 * direction;
        double fromOpacity = returning ? next.Opacity : .24;

        PreparePage(previous, false);
        PreparePage(next, true);
        oldOffset.BeginAnimation(TranslateTransform.YProperty, Animate(oldOffset.Y, -13 * direction, 168, Glide, true));
        var leaving = Animate(previous.Opacity, 0, 122, FadeOut, true);
        leaving.Completed += delegate
        {
            if (ticket != transition || outgoing != previous) return;
            outgoing = null;
            ResetPage(previous, false);
        };
        previous.BeginAnimation(UIElement.OpacityProperty, leaving);
        next.BeginAnimation(UIElement.OpacityProperty, Animate(fromOpacity, 1, 192, Glide));
        headingOffset.BeginAnimation(TranslateTransform.YProperty, Animate(9 * direction, 0, 217, Glide));
        heading.BeginAnimation(UIElement.OpacityProperty, Animate(.62, 1, 171, Glide));
        var arriving = Animate(fromY, 0, 258, Glide);
        arriving.Completed += delegate
        {
            if (ticket == transition) Settle();
        };
        newOffset.BeginAnimation(TranslateTransform.YProperty, arriving);
    }

    internal void Settle()
    {
        ++transition;
        if (outgoing != null) ResetPage(outgoing, false);
        outgoing = null;
        if (current != null) ResetPage(current, true);
        headingOffset.BeginAnimation(TranslateTransform.YProperty, null);
        heading.BeginAnimation(UIElement.OpacityProperty, null);
    }

    private static void PreparePage(ScrollViewer view, bool active)
    {
        view.CacheMode = MovingPageCache;
        Panel.SetZIndex(view, active ? 1 : 0);
        SetPageInput(view, active);
        view.Visibility = Visibility.Visible;
    }

    private static void ResetPage(ScrollViewer view, bool active)
    {
        if (!active) view.Visibility = Visibility.Hidden;
        view.CacheMode = null;
        var offset = (TranslateTransform)view.RenderTransform;
        offset.BeginAnimation(TranslateTransform.YProperty, null);
        view.BeginAnimation(UIElement.OpacityProperty, null);
        Panel.SetZIndex(view, active ? 1 : 0);
        SetPageInput(view, active);
        if (active) view.Visibility = Visibility.Visible;
    }

    private static void SetPageInput(ScrollViewer view, bool active)
    {
        view.IsHitTestVisible = active;
        KeyboardNavigation.SetTabNavigation(view, active ? KeyboardNavigationMode.Continue : KeyboardNavigationMode.None);
        KeyboardNavigation.SetControlTabNavigation(view, active ? KeyboardNavigationMode.Continue : KeyboardNavigationMode.None);
    }
}

internal sealed class MonitorStatusBadge : Border
{
    internal enum Tone { Idle, Waiting, Active, Warning }

    private sealed class Palette
    {
        internal readonly Brush Text, Fill, Edge;
        internal readonly Geometry Glyph;

        internal Palette(string text, string fill, string edge, string glyph)
        {
            Text = FrozenBrush(text);
            Fill = FrozenBrush(fill);
            Edge = FrozenBrush(edge);
            Glyph = Geometry.Parse(glyph);
            Glyph.Freeze();
        }

        private static Brush FrozenBrush(string value)
        {
            var brush = new SolidColorBrush((Color)ColorConverter.ConvertFromString(value));
            brush.Freeze();
            return brush;
        }
    }

    private static readonly Palette[] Palettes =
    {
        new Palette("#D1CACC", "#2C292C", "#4B4549", "M 4,8 H 12"),
        new Palette("#F2CA92", "#382E23", "#63503A", "M 8,4.5 V 8 L 10.4,9.5 M 14,8 A 6,6 0 1 1 2,8 A 6,6 0 1 1 14,8"),
        new Palette("#A9E1BB", "#25382D", "#3D5C47", "M 1,8 H 4 L 6.5,3.5 L 9.3,12.5 L 11.8,8 H 15"),
        new Palette("#F2B7AA", "#3A2A29", "#6A4741", "M 8,3.2 V 9.2 M 8,12.3 V 12.8")
    };

    private readonly Path glyph = new Path { Width = 16, Height = 16, StrokeThickness = 1.5,
        StrokeStartLineCap = PenLineCap.Round, StrokeEndLineCap = PenLineCap.Round, StrokeLineJoin = PenLineJoin.Round,
        VerticalAlignment = VerticalAlignment.Center };
    private readonly TextBlock caption = new TextBlock { FontSize = 13, FontWeight = FontWeights.SemiBold,
        VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(7, 0, 0, 0) };

    internal MonitorStatusBadge()
    {
        CornerRadius = new CornerRadius(17);
        Padding = new Thickness(11, 0, 12, 0);
        Height = 34;
        BorderThickness = new Thickness(1);
        VerticalAlignment = VerticalAlignment.Center;
        var row = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        row.Children.Add(glyph);
        row.Children.Add(caption);
        Child = row;
    }

    internal void Show(string text, Tone tone)
    {
        var palette = Palettes[(int)tone];
        Background = palette.Fill;
        BorderBrush = palette.Edge;
        glyph.Data = palette.Glyph;
        glyph.Stroke = caption.Foreground = palette.Text;
        caption.Text = text;
    }
}

internal sealed class SettingSwitch : ToggleButton
{
    private readonly bool command;
    internal event EventHandler Requested;

    internal SettingSwitch(string name, bool command = false)
    {
        this.command = command;
        AutomationProperties.SetName(this, name);
        DesktopAppearance.Style(this, "Switch");
    }

    protected override void OnToggle()
    {
        if (command)
        {
            var requested = Requested;
            if (requested != null) requested(this, EventArgs.Empty);
        }
        else base.OnToggle();
    }
}

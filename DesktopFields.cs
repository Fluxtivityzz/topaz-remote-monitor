using System;
using System.Globalization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;

internal sealed class SettingRow : Panel
{
    private const double StackBelow = 420;
    private const double Gap = 16;
    private readonly FrameworkElement summary, action;

    internal SettingRow(FrameworkElement summary, FrameworkElement action)
    {
        this.summary = summary;
        this.action = action;
        Children.Add(summary);
        if (action != null) Children.Add(action);
    }

    protected override Size MeasureOverride(Size availableSize)
    {
        double width = Double.IsInfinity(availableSize.Width) ? 690 : availableSize.Width;
        if (action == null)
        {
            summary.Measure(new Size(width, Double.PositiveInfinity));
            return summary.DesiredSize;
        }
        bool stacked = width < StackBelow;
        double actionWidth = stacked ? width : Math.Min(380, width * .46);
        action.Measure(new Size(actionWidth, Double.PositiveInfinity));
        summary.Measure(new Size(stacked ? width : Math.Max(0, width - actionWidth - Gap), Double.PositiveInfinity));
        return new Size(width, stacked ? summary.DesiredSize.Height + 12 + action.DesiredSize.Height
            : Math.Max(summary.DesiredSize.Height, action.DesiredSize.Height));
    }

    protected override Size ArrangeOverride(Size finalSize)
    {
        if (action == null)
        {
            summary.Arrange(new Rect(finalSize));
            return finalSize;
        }
        if (finalSize.Width < StackBelow)
        {
            double height = summary.DesiredSize.Height;
            summary.Arrange(new Rect(0, 0, finalSize.Width, height));
            action.Arrange(new Rect(0, height + 12, finalSize.Width, action.DesiredSize.Height));
        }
        else
        {
            double width = Math.Min(380, finalSize.Width * .46);
            summary.Arrange(new Rect(0, 0, Math.Max(0, finalSize.Width - width - Gap), finalSize.Height));
            action.Arrange(new Rect(finalSize.Width - width, 0, width, finalSize.Height));
        }
        return finalSize;
    }
}

internal sealed class SettingField : Grid
{
    private readonly TextBox text;
    private readonly PasswordBox password;
    private readonly TextBlock placeholder;

    internal SettingField(string hint, bool secret = false)
    {
        MinWidth = 64;
        if (secret)
        {
            password = new PasswordBox();
            password.PasswordChanged += delegate { UpdatePlaceholder(); };
            Children.Add(password);
        }
        else
        {
            text = new TextBox();
            text.TextChanged += delegate
            {
                text.ToolTip = text.Text.Length > 22 ? text.Text : null;
                UpdatePlaceholder();
            };
            Children.Add(text);
        }
        placeholder = new TextBlock
        {
            Text = hint, Foreground = DesktopAppearance.Secondary, Opacity = .85,
            Margin = new Thickness(12, 0, 12, 0), VerticalAlignment = VerticalAlignment.Center,
            TextTrimming = TextTrimming.CharacterEllipsis, IsHitTestVisible = false
        };
        Children.Add(placeholder);
        UpdatePlaceholder();
    }

    internal TextBox TextEditor { get { return text; } }

    internal string Text
    {
        get { return password == null ? text.Text : password.Password; }
        set
        {
            if (password == null) text.Text = value;
            else password.Password = value;
        }
    }

    internal void Clear() { Text = ""; }

    internal void SetAccessibleName(string name)
    {
        Control editor = password == null ? (Control)text : password;
        AutomationProperties.SetName(editor, name);
    }

    private void UpdatePlaceholder()
    {
        if (placeholder != null)
            placeholder.Visibility = Text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
    }
}

internal sealed class NumberField : Grid
{
    private readonly SettingField field;
    private readonly int minimum, maximum;
    private string name;
    internal TextBox TextEditor { get { return field.TextEditor; } }

    internal NumberField(int minimum, int maximum)
    {
        this.minimum = minimum;
        this.maximum = maximum;
        Width = 122;
        HorizontalAlignment = HorizontalAlignment.Right;
        ColumnDefinitions.Add(new ColumnDefinition());
        ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        field = new SettingField("");
        field.TextEditor.PreviewKeyDown += (_, e) =>
        {
            if (e.Key == Key.Up || e.Key == Key.Down)
            {
                Step(e.Key == Key.Up ? 1 : -1);
                e.Handled = true;
            }
        };
        Children.Add(field);

        var steps = new StackPanel { Margin = new Thickness(4, 0, 0, 0) };
        var up = DesktopAppearance.Style(new Button { Content = "▴" }, "StepButton");
        var down = DesktopAppearance.Style(new Button { Content = "▾" }, "StepButton");
        AutomationProperties.SetName(up, "增加");
        AutomationProperties.SetName(down, "减少");
        up.Click += delegate { Step(1); };
        down.Click += delegate { Step(-1); };
        steps.Children.Add(up);
        steps.Children.Add(down);
        SetColumn(steps, 1);
        Children.Add(steps);
    }

    internal int Value
    {
        get
        {
            int value;
            if (!TryValue(out value))
            {
                field.TextEditor.Focus();
                throw new ArgumentException(String.Format("{0}请输入 {1}–{2} 之间的整数。", name, minimum, maximum));
            }
            return value;
        }
        set { field.Text = Math.Min(maximum, Math.Max(minimum, value)).ToString(CultureInfo.InvariantCulture); }
    }

    internal void SetAccessibleName(string label)
    {
        name = label;
        field.SetAccessibleName(label);
    }

    private bool TryValue(out int value)
    {
        return Int32.TryParse(field.Text, NumberStyles.Integer, CultureInfo.InvariantCulture, out value)
            && value >= minimum && value <= maximum;
    }

    private void Step(int amount)
    {
        int value;
        Value = TryValue(out value) ? value + amount : minimum;
    }
}

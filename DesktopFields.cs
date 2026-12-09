using System;
using System.Globalization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;

internal sealed class SettingField : Grid
{
    private readonly TextBox text;
    private readonly PasswordBox password;
    private readonly TextBlock placeholder;

    internal SettingField(string hint, bool secret = false)
    {
        MinWidth = 82;
        MaxWidth = 320;
        if (secret)
        {
            password = new PasswordBox();
            password.PasswordChanged += delegate { UpdatePlaceholder(); };
            Children.Add(password);
        }
        else
        {
            text = new TextBox();
            text.TextChanged += delegate { UpdatePlaceholder(); };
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

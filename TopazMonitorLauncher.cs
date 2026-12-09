using System;
using System.IO;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;

internal static class TopazMonitorLauncher
{
    [STAThread]
    private static int Main(string[] args)
    {
        string directory = AppDomain.CurrentDomain.BaseDirectory;
        string script = Path.Combine(directory, "monitor-control.ps1");
        bool background = args.Length == 1 && args[0] == "--monitor";
        bool fromLogon = args.Length == 1 && args[0] == "--tray";

        try
        {
            if (!File.Exists(script))
                throw new FileNotFoundException("请把启动程序和 monitor-control.ps1 放在同一个目录。", script);

            string arguments = "-NoLogo -NoProfile -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File \"" + script + "\"";
            if (background)
                return WindowsProcessJob.Run(DesktopServices.PowerShell, "-NonInteractive " + arguments + " -Mode RunMonitor -Managed", directory);
            if (args.Length == 3 && args[0] == "--private" && (args[1] == "Enable" || args[1] == "Disable"))
                return DesktopServices.ConfigurePrivateAccess(args[1], int.Parse(args[2]));
            bool forceSoftware = args.Length == 1 && args[0] == "--software-rendering";
            if (forceSoftware) RenderOptions.ProcessRenderMode = RenderMode.SoftwareOnly;
            return DesktopShell.Run(fromLogon, forceSoftware);
        }
        catch (Exception error)
        {
            if (background || fromLogon)
            {
                try
                {
                    string logs = Path.Combine(directory, "data");
                    Directory.CreateDirectory(logs);
                    File.AppendAllText(Path.Combine(logs, fromLogon ? "desktop.stderr.log" : "monitor.stderr.log"),
                        DateTime.Now.ToString("s") + " " + error.Message + Environment.NewLine);
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
            else
            {
                MessageBox.Show(error.Message, "Topaz Monitor", MessageBoxButton.OK, MessageBoxImage.Error);
            }
            return 1;
        }
    }
}

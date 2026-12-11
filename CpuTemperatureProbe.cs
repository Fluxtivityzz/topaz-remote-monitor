using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using LibreHardwareMonitor.Hardware;

internal static class CpuTemperatureProbe
{
    private static readonly string[] PackageSensors = {
        "Core (Tctl/Tdie)", "Core (Tdie)", "CPU Package", "Core (Tctl)"
    };

    private static int Main(string[] args)
    {
        bool once = args.Length == 1 && args[0] == "--once";
        bool installed = args.Length == 1 && args[0] == "--installed";
        if (args.Length != 1 || (!once && !installed)) return 2;
        string path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "reading.txt");
        var computer = new Computer { IsCpuEnabled = true };
        try
        {
            computer.Open();
            do
            {
                foreach (var processor in computer.Hardware)
                    processor.Update();
                var temperatures = computer.Hardware
                    .SelectMany(processor => processor.Sensors.Where(sensor => sensor.SensorType == SensorType.Temperature));
                var reading = PackageSensors.Select(name => temperatures.Where(sensor => sensor.Name == name)
                    .Select(sensor => sensor.Value).Where(value => value.HasValue && value.Value > 0 && value.Value < 130)
                    .DefaultIfEmpty(null).Max()).FirstOrDefault(value => value.HasValue);
                string text = reading.HasValue ? reading.Value.ToString("0.0", CultureInfo.InvariantCulture) : "-";
                if (once)
                {
                    Console.WriteLine(text);
                    return reading.HasValue ? 0 : 3;
                }
                string sample = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture) + " " + text;
                File.WriteAllText(path + ".tmp", sample);
                if (File.Exists(path)) File.Replace(path + ".tmp", path, null);
                else File.Move(path + ".tmp", path);
                Thread.Sleep(15000);
            } while (true);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.GetType().Name + ": " + error.Message);
            return 1;
        }
        finally
        {
            computer.Close();
        }
    }
}

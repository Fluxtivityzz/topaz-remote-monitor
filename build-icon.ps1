[CmdletBinding()]
param([string]$OutputPath)

$ErrorActionPreference = 'Stop'
if (-not $OutputPath) { $OutputPath = Join-Path $PSScriptRoot 'TopazMonitor.ico' }
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;

public static class TopazIconArtwork
{
    private static GraphicsPath RoundedTile()
    {
        var tile = new GraphicsPath();
        tile.AddArc(1.5f, 1.5f, 27, 27, 180, 90);
        tile.AddArc(35.5f, 1.5f, 27, 27, 270, 90);
        tile.AddArc(35.5f, 35.5f, 27, 27, 0, 90);
        tile.AddArc(1.5f, 35.5f, 27, 27, 90, 90);
        tile.CloseFigure();
        return tile;
    }

    private static byte[] Image(int size)
    {
        using (var bitmap = new Bitmap(size, size, PixelFormat.Format32bppArgb))
        using (var canvas = Graphics.FromImage(bitmap))
        using (var tile = RoundedTile())
        using (var background = new SolidBrush(Color.FromArgb(35, 29, 31)))
        using (var outline = new Pen(Color.FromArgb(118, 86, 78), size <= 24 ? 2 : 1.5f))
        using (var copper = new LinearGradientBrush(new Point(14, 10), new Point(52, 58),
            Color.FromArgb(255, 209, 183), Color.FromArgb(234, 139, 100)))
        using (var signal = new Pen(Color.FromArgb(41, 31, 32), size <= 24 ? 5.4f : 4.4f))
        using (var png = new MemoryStream())
        {
            canvas.SmoothingMode = SmoothingMode.AntiAlias;
            canvas.ScaleTransform(size / 64f, size / 64f);
            canvas.FillPath(background, tile);
            canvas.DrawPath(outline, tile);
            canvas.FillPolygon(copper, new[] {
                new PointF(30, 7.5f), new PointF(34, 7.5f), new PointF(56.5f, 30), new PointF(56.5f, 34),
                new PointF(34, 56.5f), new PointF(30, 56.5f), new PointF(7.5f, 34), new PointF(7.5f, 30)
            });

            signal.StartCap = signal.EndCap = LineCap.Round;
            signal.LineJoin = LineJoin.Round;
            canvas.DrawLines(signal, new[] {
                new PointF(17, 32), new PointF(24, 32), new PointF(29, 23),
                new PointF(35, 41), new PointF(40, 32), new PointF(47, 32)
            });
            bitmap.Save(png, ImageFormat.Png);
            return png.ToArray();
        }
    }

    public static void Write(string path)
    {
        var sizes = new[] { 16, 20, 24, 32, 40, 48, 64, 128, 256 };
        var frames = Array.ConvertAll(sizes, Image);
        using (var file = new BinaryWriter(File.Create(path)))
        {
            file.Write((ushort)0);
            file.Write((ushort)1);
            file.Write((ushort)sizes.Length);
            int offset = 6 + sizes.Length * 16;
            for (int i = 0; i < sizes.Length; i++)
            {
                file.Write((byte)(sizes[i] % 256));
                file.Write((byte)(sizes[i] % 256));
                file.Write((ushort)0);
                file.Write((ushort)1);
                file.Write((ushort)32);
                file.Write(frames[i].Length);
                file.Write(offset);
                offset += frames[i].Length;
            }
            foreach (var frame in frames) file.Write(frame);
        }
    }
}
'@
[TopazIconArtwork]::Write([IO.Path]::GetFullPath($OutputPath))

const maxEdge = 480;
const colors = [[13, 20, 30], [42, 105, 162], [180, 82, 165], [254, 158, 88], [255, 241, 176]];
const sdrTransfers = new Set(['bt709', 'smpte170m', 'iec61966-2-1', 'bt470bg', 'bt2020-10', 'bt2020-12']);

export function differencePreview(canvas) {
  const scratch = document.createElement('canvas');
  const reader = scratch.getContext('2d', { alpha: false, willReadFrequently: true, colorSpace: 'srgb' });
  const output = canvas.getContext('2d', { alpha: false, colorSpace: 'srgb' });
  return (source, enhanced) => {
    const aspect = enhanced.videoWidth / enhanced.videoHeight;
    const sourceAspect = source.videoWidth / source.videoHeight;
    if (!Number.isFinite(aspect) || Math.abs(sourceAspect / aspect - 1) > .01) return '两路画面比例不同，无法叠合差异。';
    if (typeof VideoFrame !== 'function') return '此浏览器无法识别视频的 SDR 色彩信息。';
    let originalFrame, enhancedFrame;
    try {
      originalFrame = new VideoFrame(source, { timestamp: 0 });
      enhancedFrame = new VideoFrame(enhanced, { timestamp: 0 });
      if (![originalFrame, enhancedFrame].every(frame => sdrTransfers.has(frame.colorSpace.transfer))) {
        return '需要能识别两路 SDR 的浏览器与视频。';
      }
      if (!reader || !output) return '此浏览器无法绘制差异热图。';
      const width = Math.min(maxEdge, Math.max(1, Math.round(maxEdge * aspect)));
      const height = Math.min(maxEdge, Math.max(1, Math.round(maxEdge / aspect)));
      if (scratch.width !== width || scratch.height !== height) {
        scratch.width = canvas.width = width;
        scratch.height = canvas.height = height;
      }
      reader.imageSmoothingQuality = 'high';
      reader.drawImage(originalFrame, 0, 0, width, height);
      const original = reader.getImageData(0, 0, width, height).data;
      reader.drawImage(enhancedFrame, 0, 0, width, height);
      const image = reader.getImageData(0, 0, width, height);
      const data = image.data;
      for (let i = 0; i < data.length; i += 4) {
        const red = data[i], green = data[i + 1], blue = data[i + 2];
        const difference = Math.max(Math.abs(red - original[i]), Math.abs(green - original[i + 1]), Math.abs(blue - original[i + 2]));
        const stop = Math.sqrt(Math.max(0, difference - 2) / 253) * (colors.length - 1);
        const low = Math.min(colors.length - 2, Math.floor(stop));
        const mix = stop - low;
        const scene = (.213 * red + .715 * green + .072 * blue) * .17 * (1 - stop / (colors.length - 1));
        for (let channel = 0; channel < 3; channel++) {
          data[i + channel] = colors[low][channel] + (colors[low + 1][channel] - colors[low][channel]) * mix + scene;
        }
      }
      output.putImageData(image, 0, 0);
      return '';
    } catch {
      return '暂时无法读取这两帧的颜色。';
    } finally {
      originalFrame?.close();
      enhancedFrame?.close();
    }
  };
}

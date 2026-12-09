import { closeSync, openSync, readSync } from 'node:fs';

const maxMetadata = 4 * 1024 * 1024;
const maxFrames = 2_000_000;

function header(data, offset, remaining) {
  if (data.length - offset < 8) return null;
  const short = data.readUInt32BE(offset);
  const size = short === 1 && data.length - offset >= 16 ? Number(data.readBigUInt64BE(offset + 8)) : short;
  const head = short === 1 ? 16 : 8;
  if (!Number.isSafeInteger(size) || size < head || size > remaining) return null;
  return { type: data.toString('ascii', offset + 4, offset + 8), size, head };
}

function* boxes(data) {
  for (let offset = 0; offset < data.length;) {
    const box = header(data, offset, data.length - offset);
    if (!box) break;
    yield { type: box.type, data: data.subarray(offset + box.head, offset + box.size) };
    offset += box.size;
  }
}

function child(data, name) {
  if (data) for (const box of boxes(data)) if (box.type === name) return box.data;
  return null;
}

function sampleRanges(table, frames, scale, mediaStart, delay) {
  const offsets = child(table, 'co64') ?? child(table, 'stco');
  const large = Boolean(child(table, 'co64'));
  const sizes = child(table, 'stsz'), chunks = child(table, 'stsc'), sync = child(table, 'stss');
  if (!offsets || !sizes || !chunks || sizes.readUInt32BE(8) !== frames.length) return null;
  const width = large ? 8 : 4, count = offsets.readUInt32BE(4), rules = chunks.readUInt32BE(4);
  const fixed = sizes.readUInt32BE(4), syncCount = sync?.readUInt32BE(4) ?? 0;
  const ranges = [];
  let index = 0, rule = -1, perChunk = 0, key = 0, group;
  for (let chunk = 1; chunk <= count; chunk++) {
    if (rule + 1 < rules && chunks.readUInt32BE(8 + (rule + 1) * 12) === chunk) {
      rule++;
      perChunk = chunks.readUInt32BE(12 + rule * 12);
    }
    if (!perChunk || index + perChunk > frames.length) return null;
    const pos = 8 + (chunk - 1) * width;
    let byte = large ? Number(offsets.readBigUInt64BE(pos)) : offsets.readUInt32BE(pos);
    for (let n = 0; n < perChunk; n++, index++) {
      const syncSample = key < syncCount && sync.readUInt32BE(8 + key * 4) === index + 1;
      if (!group || syncSample || (!sync && index % 12 === 0)) {
        if (syncSample) key++;
        group = { start: byte, end: byte, from: Infinity };
        ranges.push(group);
        if (ranges.length > 200_000) return null;
      }
      const time = (frames[index] - mediaStart) / scale + delay;
      group.from = Math.min(group.from, time);
      byte += fixed || sizes.readUInt32BE(12 + index * 4);
      group.end = Math.max(group.end, byte);
    }
  }
  if (index !== frames.length) return null;
  return ranges.sort((a, b) => a.from - b.from);
}

function sampleTimes(media, track, moov, scale, includeRanges) {
  const table = child(child(media, 'minf'), 'stbl');
  const timing = child(table, 'stts'), composition = child(table, 'ctts');
  if (!timing) return null;
  const frames = [];
  const entries = timing.readUInt32BE(4), offsets = composition?.readUInt32BE(4) ?? 0;
  let decodeTime = 0, offsetLeft = 0, offset = 0, offsetIndex = 0;
  for (let i = 0; i < entries; i++) {
    const count = timing.readUInt32BE(8 + i * 8), delta = timing.readUInt32BE(12 + i * 8);
    if (!delta || frames.length + count > maxFrames) return null;
    for (let n = 0; n < count; n++) {
      if (!offsetLeft && offsetIndex < offsets) {
        offsetLeft = composition.readUInt32BE(8 + offsetIndex * 8);
        offset = composition[0] === 1 ? composition.readInt32BE(12 + offsetIndex * 8) : composition.readUInt32BE(12 + offsetIndex * 8);
        offsetIndex++;
      }
      if (offsets && offsetLeft-- <= 0) return null;
      frames.push(decodeTime + offset);
      decodeTime += delta;
    }
  }
  if (!frames.length) return null;
  const edit = child(child(track, 'edts'), 'elst');
  let mediaStart = 0, delay = 0;
  if (edit) {
    const movie = child(moov, 'mvhd');
    const movieScale = movie?.readUInt32BE(movie[0] === 1 ? 20 : 12) ?? 0;
    const bits = edit[0] === 1 ? 8 : 4;
    const entries = edit.readUInt32BE(4);
    let hasMediaEdit = false;
    for (let i = 0; i < entries; i++) {
      const pos = 8 + i * (bits * 2 + 4);
      const time = bits === 8 ? Number(edit.readBigInt64BE(pos + bits)) : edit.readInt32BE(pos + bits);
      if (hasMediaEdit || !movieScale || edit.readInt32BE(pos + bits * 2) !== 65536) return null;
      if (time < 0) delay += (bits === 8 ? Number(edit.readBigUInt64BE(pos)) : edit.readUInt32BE(pos)) / movieScale;
      else { mediaStart = time; hasMediaEdit = true; }
    }
  }
  const ranges = includeRanges ? sampleRanges(table, frames, scale, mediaStart, delay) : null;
  const points = frames.sort((a, b) => a - b).filter((value, index) => value >= mediaStart && value !== frames[index - 1])
    .map(value => (value - mediaStart) / scale + delay);
  return { points, ranges };
}

function videoTrack(moov, includeSampleTable, includeRanges) {
  for (const box of boxes(moov)) {
    if (box.type !== 'trak') continue;
    const media = child(box.data, 'mdia');
    const handler = child(media, 'hdlr');
    if (handler?.toString('ascii', 8, 12) !== 'vide') continue;
    const track = child(box.data, 'tkhd'), timing = child(media, 'mdhd');
    if (!track || !timing) return null;
    const id = track.readUInt32BE(track[0] === 1 ? 20 : 12);
    const scale = timing.readUInt32BE(timing[0] === 1 ? 20 : 12);
    if (!scale) return null;
    let frameDuration = 0;
    for (const entry of boxes(child(moov, 'mvex') ?? Buffer.alloc(0))) {
      if (entry.type === 'trex' && entry.data.readUInt32BE(4) === id) {
        frameDuration = entry.data.readUInt32BE(12);
        break;
      }
    }
    let index;
    if (includeSampleTable) {
      try { index = sampleTimes(media, box.data, moov, scale, includeRanges); }
      catch (error) { if (!(error instanceof RangeError)) throw error; }
    }
    return { id, scale, frameDuration, samples: index?.points, ranges: index?.ranges };
  }
  return null;
}

function fragmentEnd(moof, track) {
  let first = Infinity, end = -Infinity;
  const frames = [];
  for (const box of boxes(moof)) {
    if (box.type !== 'traf') continue;
    const tfhd = child(box.data, 'tfhd'), tfdt = child(box.data, 'tfdt');
    if (!tfhd || !tfdt || tfhd.readUInt32BE(4) !== track.id) continue;
    const flags = tfhd.readUInt32BE(0) & 0xffffff;
    const defaultOffset = 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
    const defaultDuration = flags & 8 ? tfhd.readUInt32BE(defaultOffset) : track.frameDuration;
    let time = tfdt[0] === 1 ? Number(tfdt.readBigUInt64BE(4)) : tfdt.readUInt32BE(4);
    for (const entry of boxes(box.data)) {
      if (entry.type !== 'trun') continue;
      const data = entry.data, flags = data.readUInt32BE(0) & 0xffffff;
      const count = data.readUInt32BE(4);
      if (count > 100_000 - frames.length) return null;
      let pos = 8 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
      for (let n = 0; n < count; n++) {
        const duration = flags & 0x100 ? data.readUInt32BE(pos) : defaultDuration;
        pos += (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0);
        const offset = flags & 0x800 ? (data[0] === 1 ? data.readInt32BE(pos) : data.readUInt32BE(pos)) : 0;
        if (!duration) return null;
        pos += flags & 0x800 ? 4 : 0;
        frames.push(time + offset);
        first = Math.min(first, time + offset);
        end = Math.max(end, time + offset + duration);
        time += duration;
      }
    }
  }
  return Number.isFinite(end) ? { first, end, frames } : null;
}

export function liveMovie(file, size, state = {}) {
  state.offset ??= 0;
  if (size < state.offset) return liveMovie(file, size, { includeSampleTable: state.includeSampleTable, includeRanges: state.includeRanges });
  if (state.scannedSize === size || (state.metadataOnly && state.audio !== undefined)) return state;
  const headerBytes = Buffer.alloc(16);
  const fd = openSync(file, 'r');
  try {
    while (state.offset + 8 <= size) {
      const offset = state.offset;
      const count = readSync(fd, headerBytes, 0, 16, offset);
      const box = header(headerBytes.subarray(0, count), 0, size - offset);
      // Do not publish a fragment before its media data box has finished writing.
      if (!box) break;
      if (box.type === 'moof') state.pending = null;
      if ((box.type === 'moov' || box.type === 'moof') && box.size <= maxMetadata) {
        const data = Buffer.alloc(box.size - box.head);
        if (readSync(fd, data, 0, data.length, offset + box.head) !== data.length) return state;
        try {
          if (box.type === 'moov') {
            state.audio = [...boxes(data)].some(box => {
              const handler = box.type === 'trak' && child(child(box.data, 'mdia'), 'hdlr');
              return handler && handler.toString('ascii', 8, 12) === 'soun';
            });
            if (state.metadataOnly) return state;
            state.track = videoTrack(data, state.includeSampleTable, state.includeRanges);
          }
          if (box.type === 'moof') {
            state.pending = state.track ? fragmentEnd(data, state.track) : null;
            if (state.pending) state.pending.byteStart = offset;
          }
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          state.pending = null;
        }
      }
      if (box.type === 'mdat' && state.pending) {
        state.initial ??= state.pending.first;
        const seconds = (state.pending.end - state.initial) / state.track.scale;
        if (seconds >= (state.seconds ?? 0)) {
          state.seconds = seconds;
          state.bytes = offset + box.size;
          if (!state.rangeLimit) {
            const ranges = state.ranges ??= [];
            if (ranges.length < 200_000) ranges.push({ from: (state.pending.first - state.initial) / state.track.scale, start: state.pending.byteStart, end: state.bytes });
            else {
              state.ranges = null;
              state.rangeLimit = true;
            }
          }
          if (!state.pointLimit) {
            const points = state.points ??= [];
            const frames = state.pending.frames;
            if (points.length + frames.length > maxFrames) {
              state.points = null;
              state.pointLimit = true;
            } else {
              frames.sort((a, b) => a - b);
              for (const frame of frames) {
                const second = (frame - state.initial) / state.track.scale;
                if (!points.length || second > points.at(-1)) points.push(second);
              }
            }
          }
        }
        state.pending = null;
      }
      state.offset += box.size;
    }
    state.scannedSize = size;
    return state;
  } finally {
    closeSync(fd);
  }
}

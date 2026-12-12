// Sorted observations, including explicit missing values. Never skip a gap marker.
function lowerBound(rows, time) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].time < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function powerReading(rows, key, time, hardwareGapMs) {
  const i = lowerBound(rows, time);
  const left = rows[i - 1], right = rows[i];
  if (right?.time === time) return Number.isFinite(right[key]) ? right : null;
  if (left && !Number.isFinite(left[key])) return null;
  const nearest = !right || (left && time - left.time <= right.time - time) ? left : right;
  if (!Number.isFinite(nearest?.[key])) return null;
  const gap = key === 'wallPower' ? nearest.wallGapMs ?? hardwareGapMs : hardwareGapMs;
  return Math.abs(nearest.time - time) <= gap / 2 ? nearest : null;
}

// Speed samples are normally 15–17 s apart. Only bridge a short, bracketed
// interval with evidence of frame progress, never a stall or either endpoint.
export function nearbySpeed(rows, time) {
  const i = lowerBound(rows, time);
  const left = rows[i - 1], right = rows[i];
  if (!left || !right || right.time - left.time > 25_000) return null;
  const nearest = time - left.time <= right.time - time ? left : right;
  return Math.abs(nearest.time - time) <= 10_000 ? nearest.fps : null;
}

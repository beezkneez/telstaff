/**
 * Y-axis tick generation, shared by every chart so the axis ceiling can only be wrong
 * in one place.
 *
 * The ceiling MUST be >= the data max. An earlier version walked `v` up by `step` while
 * `v <= max`, which stops one step short whenever max isn't a clean multiple: max 261 with
 * step 100 produced [0, 100, 200], so the scale topped out at 200 and every value above it
 * rendered at a negative y — clipped off the top of the viewBox, showing up as a mystery
 * gap in the line. Round the ceiling UP to the next step instead.
 */
export function niceTicks(max: number, count = 4): number[] {
  if (!isFinite(max) || max <= 0) return [0, 1];

  const raw = max / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm >= 5 ? 10 : norm >= 2 ? 5 : norm >= 1 ? 2 : 1) * mag;

  const ceiling = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= ceiling + step * 0.001; v += step) {
    ticks.push(Math.round(v * 1000) / 1000);
  }
  return ticks;
}

/** The axis ceiling for a set of ticks — always the last one, always >= the data max. */
export function axisMax(ticks: number[]): number {
  return ticks[ticks.length - 1] || 1;
}

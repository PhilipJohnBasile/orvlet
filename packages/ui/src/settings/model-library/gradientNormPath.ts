/** Build an SVG polyline for the local training job's gradient-norm series. */
export function gradientNormPath(
  points: readonly { iteration: number; value: number }[],
  width: number,
  height: number,
  bounds?: { last: number },
): string {
  const usable = points.filter((point) => Number.isFinite(point.iteration) && Number.isFinite(point.value));
  if (usable.length < 2 || width <= 0 || height <= 0) return "";
  const first = usable[0]!.iteration;
  const last = bounds?.last ?? usable.at(-1)!.iteration;
  const min = Math.min(...usable.map((point) => point.value));
  const max = Math.max(...usable.map((point) => point.value));
  const spanX = Math.max(1, last - first);
  const spanY = max - min || 1;
  return usable
    .map((point) => {
      const x = ((point.iteration - first) / spanX) * width;
      const y = height - ((point.value - min) / spanY) * height;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

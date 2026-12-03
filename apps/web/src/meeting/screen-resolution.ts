/** Keep the configured short-side limit without upscaling smaller captures. */
export function computeResolutionScale(settings: { width?: number; height?: number }, maxVideoHeight = 1080): number | undefined {
  const { width, height } = settings;
  if (width === undefined || height === undefined || width <= 0 || height <= 0) return undefined;
  const scale = Math.min(width, height) / maxVideoHeight;
  return scale > 1 ? scale : undefined;
}

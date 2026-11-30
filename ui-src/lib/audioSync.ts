/** Keep independent audio clocks close without repeated audible decoder seeks. */
export function audioSync(videoTime: number, audioTime: number, rate: number, seeking: boolean): {seek: number | null; rate: number} {
  const drift = videoTime - audioTime;
  if (!Number.isFinite(drift) || !Number.isFinite(rate) || rate <= 0) return {seek: null, rate: 1};
  if (Math.abs(drift) > 0.75 && !seeking) return {seek: videoTime, rate};
  // Small speed corrections converge gently while preserving pitch in browsers.
  const correction = Math.abs(drift) < 0.04 ? 0 : Math.max(-0.04, Math.min(0.04, drift * 0.2));
  return {seek: null, rate: rate * (1 + correction)};
}

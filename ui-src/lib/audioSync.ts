/** Align after explicit navigation, and only jump during playback for large drift. */
export function previewNeedsSeek(drift: number, realign: boolean, sinceLastCorrectionMs: number): boolean {
  const difference = Math.abs(drift);
  return realign ? difference > 0.03 : difference > 0.35 && sinceLastCorrectionMs > 1000;
}

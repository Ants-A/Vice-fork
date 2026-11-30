/** Prefer a compatibility mix; otherwise show activity from all recorded sources. */
export function trimWaveformTracks(tracks: ReadonlyArray<{index: number; title: string}>): number[] {
  const mix = tracks.length > 2 && /^mix$/i.test(tracks[0].title.trim()) ? tracks[0] : undefined;
  return mix ? [mix.index] : tracks.map(track => track.index);
}

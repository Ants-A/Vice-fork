/** Upgrade legacy mixed capture only when the microphone is explicitly enabled. */
export function microphoneTrackUpgrade(enabled: boolean, wasEnabled: boolean, tracks: string[], desktopSource: string, backend: string): {audio_tracks: string[]; audio_tracks_mix_first: boolean} | null {
  if (!enabled || wasEnabled || tracks.length) return null;
  return {audio_tracks: [backend === 'ffmpeg' ? 'default_output' : desktopSource.trim() || 'default_output'], audio_tracks_mix_first: true};
}

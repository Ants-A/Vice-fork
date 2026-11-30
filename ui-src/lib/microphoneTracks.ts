/** Upgrade legacy mixed capture only when the microphone is explicitly enabled. */
export function microphoneTrackUpgrade(enabled: boolean, wasEnabled: boolean, tracks: string[], desktopSource: string, backend: string, microphoneSource = 'default_input', mixFirst = false): {audio_tracks: string[]; audio_tracks_mix_first: boolean} | null {
  if (!enabled || wasEnabled) return null;
  const mic = microphoneSource.trim() || 'default_input';
  if (tracks.length) {
    let separated = false;
    const updated = tracks.flatMap(track => {
      const parts = track.split('|').map(source => source.trim()).filter(Boolean);
      if (parts.length < 2 || !parts.includes(mic)) return [track];
      separated = true;
      const remaining = parts.filter(source => source !== mic);
      return remaining.length ? [remaining.join('|')] : [];
    });
    if (!separated) return null;
    if (!updated.some(track => track.split('|').some(source => source.trim() === mic))) updated.push(mic);
    return {audio_tracks: updated, audio_tracks_mix_first: mixFirst};
  }
  const parts = (desktopSource.trim() || 'default_output').split('|').map(source => source.trim()).filter(Boolean);
  const desktop = parts.filter(source => source !== mic).join('|');
  // If the old group contained only the microphone, preserve that selection.
  const source = backend === 'ffmpeg' ? 'default_output' : desktop || mic;
  return {audio_tracks: [source], audio_tracks_mix_first: true};
}

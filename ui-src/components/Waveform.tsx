import {useEffect, useMemo, useState, type CSSProperties} from 'react';
import type {Clip} from '../lib/types';

/** Cached peaks describe the whole source track; a failed request never blocks playback. */
export function useWaveforms(clip: Clip | null, indices: number[], fallback: number[] = []): number[] {
  const trackIds = JSON.stringify(indices);
  const fallbackIds = JSON.stringify(fallback);
  const key = JSON.stringify([clip?.slug, clip?.video_url, clip?.metadata_pending, trackIds, fallbackIds]);
  const [state, setState] = useState<{key: string; peaks: number[]}>({key: '', peaks: []});
  useEffect(() => {
    const tracks: number[] = JSON.parse(trackIds);
    const alternatives: number[] = JSON.parse(fallbackIds);
    if (!clip || clip.metadata_pending || !tracks.length) return;
    const abort = new AbortController();
    const revision = new URL(clip.video_url, window.location.href).search;
    const values = new Map<number, number[]>();
    const load = (index: number, canFallback: boolean) => {
      void fetch(`/api/clips/${encodeURIComponent(clip.slug)}/waveform/${index}${revision}`, {signal: abort.signal})
        .then(response => response.ok ? response.json() : Promise.reject(new Error('waveform unavailable')))
        .then(data => {
          if (!Array.isArray(data.peaks) || !data.peaks.length) throw new Error('waveform unavailable');
          const peaks: number[] = data.peaks.slice(0, 512).map((peak: unknown) => typeof peak === 'number' && Number.isFinite(peak) ? Math.max(0, Math.min(1, peak)) : 0);
          if (abort.signal.aborted) return;
          values.set(index, peaks);
          const length = Math.max(0, ...Array.from(values.values(), value => value.length));
          setState({key, peaks: Array.from({length}, (_, i) => Math.max(0, ...Array.from(values.values(), value => value[i] ?? 0)))});
        }).catch(() => {
          if (!abort.signal.aborted && canFallback) alternatives.forEach(id => load(id, false));
        });
    };
    tracks.forEach(index => load(index, tracks.length === 1 && alternatives.length > 0));
    return () => abort.abort();
  }, [clip?.slug, clip?.video_url, clip?.metadata_pending, trackIds, fallbackIds, key]);
  return state.key === key ? state.peaks : [];
}

export function useWaveform(clip: Clip | null, index: number | null): number[] {
  return useWaveforms(clip, index === null ? [] : [index]);
}

export function Waveform({peaks, className, style}: {peaks: number[]; className?: string; style?: CSSProperties}) {
  const bars = useMemo(() => {
    const max = Math.max(0, ...peaks);
    return peaks.map((peak, i) => <rect key={i} x={i + 0.16} y={50 - Math.max(2, Math.sqrt(max ? peak / max : 0) * 46)} width={0.68} height={Math.max(4, Math.sqrt(max ? peak / max : 0) * 92)} />);
  }, [peaks]);
  return peaks.length ? <svg className={className} style={style} viewBox={`0 0 ${peaks.length} 100`} preserveAspectRatio="none" aria-hidden="true">{bars}</svg> : null;
}

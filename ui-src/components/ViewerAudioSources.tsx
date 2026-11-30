import {useEffect, useId, useMemo, useRef, useState, type RefObject} from 'react';
import type {Clip} from '../lib/types';
import {t} from '../lib/i18n';
import {audioSync} from '../lib/audioSync';
import {formatDuration} from '../lib/format';

const EMPTY_LEVELS: Record<number, number> = {};

/** Independent decoded streams follow the video clock; GainNode permits amplification above 100%. */
export function ViewerAudioSources({clip, videoRef, active, currentTime, duration, onSeek, volume, muted, onReadyChange, onAudioSettings, onNativeLevelChange}: {
  clip: Clip | null; videoRef: RefObject<HTMLVideoElement | null>; active: boolean; currentTime: number; duration: number; onSeek: (time: number) => void; volume: number; muted: boolean; onReadyChange: (ready: boolean) => void; onAudioSettings: () => void; onNativeLevelChange: (level: number) => void;
}) {
  const trackData = JSON.stringify(clip?.audio_tracks ?? []);
  const tracks = useMemo(() => {
    const all: NonNullable<Clip['audio_tracks']> = JSON.parse(trackData);
    // Recordings with a compatibility mix expose that mix before their source streams.
    const sources = all.length > 2 && /^mix$/i.test(all[0].title.trim()) ? all.slice(1) : all;
    return sources.map((track, i) => ({...track, label: track.title && !/^(soundhandler|audiohandler)$/i.test(track.title.trim()) ? track.title : (i === 0 ? t('viewer.audioDevice') : i === 1 ? t('viewer.audioMicrophone') : t('viewer.audioNumber', {number: i + 1}))}));
  }, [trackData]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed' | 'stalled'>('loading');
  const [levelState, setLevelState] = useState<{slug: string | undefined; values: Record<number, number>}>({slug: clip?.slug, values: {}});
  const levels = levelState.slug === clip?.slug ? levelState.values : EMPTY_LEVELS;
  useEffect(() => { setLevelState(current => current.slug === clip?.slug ? current : {slug: clip?.slug, values: {}}); }, [clip?.slug]);
  const [nodes, setNodes] = useState<Array<{audio: HTMLAudioElement; gain: GainNode; index: number}>>([]);
  const singleLevel = tracks.length === 1 ? levels[tracks[0].index] ?? 100 : 100;
  const nativeSingle = tracks.length === 1 && singleLevel <= 100;
  useEffect(() => { onNativeLevelChange(nativeSingle ? singleLevel / 100 : 1); }, [nativeSingle, singleLevel, onNativeLevelChange]);
  useEffect(() => {
    const video = videoRef.current;
    if (!active || !video || !clip || !tracks.length) { setNodes([]); return; }
    if (nativeSingle) {
      setNodes([]);
      onReadyChange(false);
      setStatus('ready');
      return;
    }
    onReadyChange(false);
    setStatus('loading');
    let context: AudioContext;
    try { context = new AudioContext(); } catch { setStatus('failed'); return; }
    // Separate streams may be unavailable on some systems; keep native playback in that case.
    let failed = false;
    let disposed = false;
    let ready = false;
    let buffering = false;
    const stalled = new Set<HTMLAudioElement>();
    const revision = new URL(clip.video_url, window.location.href).search;
    const entries: Array<{audio: HTMLAudioElement; gain: GainNode; index: number}> = [];
    const createdAudio: HTMLAudioElement[] = [];
    try {
      for (const track of tracks) {
        const audio = new Audio(`/api/clips/${encodeURIComponent(clip.slug)}/audio/${track.index}${revision}`);
        createdAudio.push(audio);
        audio.preload = 'auto';
        const gain = context.createGain();
        context.createMediaElementSource(audio).connect(gain).connect(context.destination);
        entries.push({audio, gain, index: track.index});
      }
    } catch {
      createdAudio.forEach(audio => { audio.pause(); audio.removeAttribute('src'); audio.load(); });
      void context.close();
      setNodes([]);
      setStatus('failed');
      onReadyChange(false);
      return;
    }
    setNodes(entries);
    const fail = () => {
      if (disposed || failed) return;
      failed = true;
      setStatus('failed');
      entries.forEach(({audio}) => audio.pause());
      onReadyChange(false);
    };
    const checkReady = () => {
      if (!failed && !ready && entries.every(({audio}) => audio.readyState >= 2)) {
        ready = true;
        setStatus('ready');
        onReadyChange(context.state === 'running' && stalled.size === 0);
        sync();
      }
    };
    const sourceWaiting = (event: Event) => {
      const audio = event.currentTarget as HTMLAudioElement;
      if (!ready || failed || disposed || video.paused || video.seeking || buffering) return;
      stalled.add(audio);
      setStatus('stalled');
      entries.forEach(entry => entry.audio.pause());
      onReadyChange(false);
    };
    const recoverStalled = () => {
      if (!ready || failed || disposed || stalled.size === 0) return;
      for (const audio of stalled) {
        if (audio.seeking || audio.readyState < 3) continue;
        if (Math.abs(audio.currentTime - video.currentTime) > 0.15) audio.currentTime = video.currentTime;
        if (!audio.seeking && audio.readyState >= 3) stalled.delete(audio);
      }
      if (stalled.size === 0) {
        setStatus('ready');
        if (context.state === 'running') video.muted = true;
        onReadyChange(context.state === 'running');
        sync();
      }
    };
    const sourceCanPlay = () => {
      checkReady();
      recoverStalled();
    };
    entries.forEach(({audio}) => {
      audio.addEventListener('canplay', sourceCanPlay);
      audio.addEventListener('seeked', sourceCanPlay);
      audio.addEventListener('waiting', sourceWaiting);
      audio.addEventListener('error', fail);
    });
    const sync = (forceSeek = false) => {
      if (!ready || failed || stalled.size > 0) return;
      for (const {audio} of entries) {
        const adjustment = audioSync(video.currentTime, audio.currentTime, video.playbackRate, audio.seeking);
        if (!audio.seeking && (forceSeek || adjustment.seek !== null)) audio.currentTime = video.currentTime;
        if (audio.playbackRate !== adjustment.rate) audio.playbackRate = adjustment.rate;
        if (video.paused || video.seeking || buffering || video.readyState < 3) audio.pause();
        else if (audio.paused) void audio.play().catch(error => {
          if (error?.name !== 'AbortError') fail();
        });
      }
    };
    const play = () => { void context.resume().then(() => sync()).catch(fail); };
    const waiting = () => { buffering = true; sync(); };
    const playing = () => { buffering = false; sync(); };
    const canPlay = () => { if (video.readyState >= 3) { buffering = false; sync(); } };
    const contextChanged = () => { if (!disposed && ready && !failed) onReadyChange(context.state === 'running' && stalled.size === 0); };
    const tick = () => { recoverStalled(); sync(); };
    const seeked = () => { recoverStalled(); sync(true); };
    const events = ['pause', 'seeking', 'timeupdate', 'ratechange'];
    video.addEventListener('waiting', waiting);
    video.addEventListener('playing', playing);
    video.addEventListener('canplay', canPlay);
    context.addEventListener('statechange', contextChanged);
    video.addEventListener('play', play);
    video.addEventListener('seeked', seeked);
    events.forEach(event => video.addEventListener(event, tick));
    play();
    const timer = window.setInterval(tick, 100);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      onReadyChange(false);
      video.removeEventListener('play', play);
      video.removeEventListener('waiting', waiting);
      video.removeEventListener('playing', playing);
      video.removeEventListener('canplay', canPlay);
      context.removeEventListener('statechange', contextChanged);
      video.removeEventListener('seeked', seeked);
      events.forEach(event => video.removeEventListener(event, tick));
      entries.forEach(({audio}) => { audio.removeEventListener('canplay', sourceCanPlay); audio.removeEventListener('seeked', sourceCanPlay); audio.removeEventListener('waiting', sourceWaiting); audio.removeEventListener('error', fail); audio.pause(); audio.removeAttribute('src'); audio.load(); });
      void context.close();
    };
  }, [active, clip?.slug, clip?.video_url, tracks, videoRef, onReadyChange, nativeSingle]);
  useEffect(() => {
    nodes.forEach(({gain, index}) => { gain.gain.value = (muted ? 0 : volume) * (levels[index] ?? 100) / 100; });
  }, [nodes, levels, volume, muted]);
  return <section className="viewer-sources" aria-label={t('viewer.soundSources')}>
    <span className="eyebrow">{t('viewer.soundSources')}</span>
    {tracks.length > 0 && status !== 'ready' ? <p role="status">{t(status === 'failed' ? 'viewer.audioUnavailable' : status === 'stalled' ? 'viewer.audioStalled' : 'viewer.audioLoading')}</p> : null}
    {tracks.length === 1 && !clip?.metadata_pending ? <div className="viewer-source-help">
      <p>{t('viewer.singleAudioHelp')}</p>
      <button type="button" className="btn btn-quiet btn-sm" onClick={onAudioSettings}>{t('viewer.openAudioSettings')}</button>
    </div> : null}
    {tracks.length === 0 ? <p>{t('viewer.noAudioTracks')}</p> : tracks.map(track => <SourceLevel key={track.index}
      name={track.label} clip={clip} index={track.index} currentTime={currentTime} duration={clip?.duration || duration} onSeek={onSeek} value={levels[track.index] ?? 100} disabled={tracks.length > 1 && status !== 'ready'}
      onChange={value => setLevelState(current => ({slug: clip?.slug, values: {...(current.slug === clip?.slug ? current.values : EMPTY_LEVELS), [track.index]: value}}))} />)}
  </section>;
}

function SourceLevel({name, clip, index, currentTime, duration, onSeek, value, disabled, onChange}: {name: string; clip: Clip | null; index: number; currentTime: number; duration: number; onSeek: (time: number) => void; value: number; disabled: boolean; onChange: (value: number) => void}) {
  const [peaks, setPeaks] = useState<number[]>([]);
  useEffect(() => {
    setPeaks([]);
    if (!clip || clip.metadata_pending) return;
    const abort = new AbortController();
    const revision = new URL(clip.video_url, window.location.href).search;
    fetch(`/api/clips/${encodeURIComponent(clip.slug)}/waveform/${index}${revision}`, {signal: abort.signal})
      .then(response => response.ok ? response.json() : Promise.reject(new Error('waveform unavailable')))
      .then(data => {
        if (!abort.signal.aborted && Array.isArray(data.peaks)) {
          setPeaks(data.peaks.slice(0, 512).map((peak: unknown) => typeof peak === 'number' && Number.isFinite(peak) ? Math.max(0, Math.min(1, peak)) : 0));
        }
      }).catch(() => {});
    return () => abort.abort();
  }, [clip?.slug, clip?.video_url, clip?.metadata_pending, index]);
  const gradientId = useId();
  const length = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const time = Number.isFinite(currentTime) ? Math.max(0, Math.min(length, currentTime)) : 0;
  const progress = length ? time / length * 100 : 0;
  const bars = useMemo(() => {
    const peakMax = Math.max(0, ...peaks);
    return peaks.map((peak, i) => <rect key={i} x={i + 0.16} y={50 - Math.max(2, Math.sqrt(peakMax ? peak / peakMax : 0) * 46)} width={0.68} height={Math.max(4, Math.sqrt(peakMax ? peak / peakMax : 0) * 92)} />);
  }, [peaks]);
  const [draft, setDraft] = useState(String(value));
  const cancel = useRef(false);
  useEffect(() => { setDraft(String(value)); }, [value]);
  const commit = () => {
    if (cancel.current) { cancel.current = false; setDraft(String(value)); return; }
    const parsed = /^\d+$/.test(draft.trim()) ? Number(draft) : NaN;
    const next = Number.isFinite(parsed) ? Math.max(0, Math.min(400, parsed)) : value;
    setDraft(String(next));
    onChange(next);
  };
  return <div className="viewer-source">
    <span className="viewer-source-name">{name}</span>
    <label className="viewer-source-percent mono">
      <input type="text" inputMode="numeric" disabled={disabled} value={draft} aria-label={t('viewer.audioVolumePercent', {name})}
        onChange={event => setDraft(event.target.value)} onFocus={event => event.currentTarget.select()} onBlur={commit}
        onKeyDown={event => {
          if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel.current = true; event.currentTarget.blur(); }
        }} />%
    </label>
    <div className="viewer-source-wave" style={{['--wave-progress' as string]: `${progress}%`}}>
      {peaks.length ? <svg viewBox={`0 0 ${peaks.length} 100`} preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id={gradientId} x1="0" x2="1" y1="0" y2="0">
          <stop offset={`${progress}%`} stopColor="#fff" />
          <stop offset={`${progress}%`} stopColor="var(--color-text-secondary)" />
        </linearGradient></defs>
        <g fill={`url(#${gradientId})`}>{bars}</g>
      </svg> : <span className="viewer-source-wave-empty" aria-hidden="true" />}
      <span className="viewer-source-playhead" aria-hidden="true" />
      <input type="range" min="0" max={length || 1} step="0.01" value={time} disabled={!length}
        aria-label={t('viewer.waveformSeek', {name})} aria-valuetext={`${formatDuration(time)} / ${formatDuration(length)}`}
        onChange={event => onSeek(Number(event.target.value))} />
    </div>
  </div>;
}

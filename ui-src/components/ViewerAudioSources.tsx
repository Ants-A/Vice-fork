import {useEffect, useMemo, useRef, useState, type RefObject} from 'react';
import type {Clip} from '../lib/types';
import {t} from '../lib/i18n';

/** Independent decoded streams follow the video clock; GainNode permits amplification above 100%. */
export function ViewerAudioSources({clip, videoRef, active, volume, muted, onReadyChange, onAudioSettings}: {
  clip: Clip | null; videoRef: RefObject<HTMLVideoElement | null>; active: boolean; volume: number; muted: boolean; onReadyChange: (ready: boolean) => void; onAudioSettings: () => void;
}) {
  const trackData = JSON.stringify(clip?.audio_tracks ?? []);
  const tracks = useMemo(() => {
    const all: NonNullable<Clip['audio_tracks']> = JSON.parse(trackData);
    // Recordings with a compatibility mix expose that mix before their source streams.
    const sources = all.length > 2 && /^mix$/i.test(all[0].title.trim()) ? all.slice(1) : all;
    return sources.map((track, i) => ({...track, label: track.title && !/^(soundhandler|audiohandler)$/i.test(track.title.trim()) ? track.title : (i === 0 ? t('viewer.audioDevice') : i === 1 ? t('viewer.audioMicrophone') : t('viewer.audioNumber', {number: i + 1}))}));
  }, [trackData]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [levels, setLevels] = useState<Record<number, number>>({});
  const [nodes, setNodes] = useState<Array<{audio: HTMLAudioElement; gain: GainNode; index: number}>>([]);
  useEffect(() => { setLevels({}); }, [clip?.slug]);
  useEffect(() => {
    const video = videoRef.current;
    if (!active || !video || !clip || !tracks.length) { setNodes([]); return; }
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
    const entries = tracks.map(track => {
      const audio = new Audio(`/api/clips/${encodeURIComponent(clip.slug)}/audio/${track.index}${revision}`);
      audio.preload = 'auto';
      const gain = context.createGain();
      context.createMediaElementSource(audio).connect(gain).connect(context.destination);
      return {audio, gain, index: track.index};
    });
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
      entries.forEach(entry => entry.audio.pause());
      onReadyChange(false);
    };
    const sourceCanPlay = (event: Event) => {
      const audio = event.currentTarget as HTMLAudioElement;
      stalled.delete(audio);
      checkReady();
      if (ready && !failed && stalled.size === 0) {
        if (context.state === 'running') video.muted = true;
        onReadyChange(context.state === 'running');
        sync();
      }
    };
    entries.forEach(({audio}) => {
      audio.addEventListener('canplay', sourceCanPlay);
      audio.addEventListener('waiting', sourceWaiting);
      audio.addEventListener('error', fail);
    });
    const sync = () => {
      if (!ready || failed || stalled.size > 0) return;
      for (const {audio} of entries) {
        if (!audio.seeking && Math.abs(audio.currentTime - video.currentTime) > 0.15) audio.currentTime = video.currentTime;
        audio.playbackRate = video.playbackRate;
        if (video.paused || video.seeking || buffering || video.readyState < 3) audio.pause();
        else if (audio.paused) void audio.play().catch(error => {
          if (error?.name !== 'AbortError') fail();
        });
      }
    };
    const play = () => { void context.resume().then(sync).catch(fail); };
    const waiting = () => { buffering = true; sync(); };
    const playing = () => { buffering = false; sync(); };
    const canPlay = () => { if (video.readyState >= 3) { buffering = false; sync(); } };
    const contextChanged = () => { if (!disposed && ready && !failed) onReadyChange(context.state === 'running' && stalled.size === 0); };
    const events = ['pause', 'seeking', 'seeked', 'timeupdate', 'ratechange'];
    video.addEventListener('waiting', waiting);
    video.addEventListener('playing', playing);
    video.addEventListener('canplay', canPlay);
    context.addEventListener('statechange', contextChanged);
    video.addEventListener('play', play);
    events.forEach(event => video.addEventListener(event, sync));
    play();
    const timer = window.setInterval(sync, 100);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      onReadyChange(false);
      video.removeEventListener('play', play);
      video.removeEventListener('waiting', waiting);
      video.removeEventListener('playing', playing);
      video.removeEventListener('canplay', canPlay);
      context.removeEventListener('statechange', contextChanged);
      events.forEach(event => video.removeEventListener(event, sync));
      entries.forEach(({audio}) => { audio.removeEventListener('canplay', sourceCanPlay); audio.removeEventListener('waiting', sourceWaiting); audio.removeEventListener('error', fail); audio.pause(); audio.removeAttribute('src'); audio.load(); });
      void context.close();
    };
  }, [active, clip?.slug, clip?.video_url, tracks, videoRef, onReadyChange]);
  useEffect(() => {
    nodes.forEach(({gain, index}) => { gain.gain.value = (muted ? 0 : volume) * (levels[index] ?? 100) / 100; });
  }, [nodes, levels, volume, muted]);
  return <section className="viewer-sources" aria-label={t('viewer.soundSources')}>
    <span className="eyebrow">{t('viewer.soundSources')}</span>
    {tracks.length > 0 && status !== 'ready' ? <p role="status">{t(status === 'failed' ? 'viewer.audioUnavailable' : 'viewer.audioLoading')}</p> : null}
    {tracks.length === 1 && !clip?.metadata_pending ? <div className="viewer-source-help">
      <p>{t('viewer.singleAudioHelp')}</p>
      <button type="button" className="btn btn-quiet btn-sm" onClick={onAudioSettings}>{t('viewer.openAudioSettings')}</button>
    </div> : null}
    {tracks.length === 0 ? <p>{t('viewer.noAudioTracks')}</p> : tracks.map(track => <SourceLevel key={track.index}
      name={track.label} value={levels[track.index] ?? 100} disabled={status !== 'ready'}
      onChange={value => setLevels(current => ({...current, [track.index]: value}))} />)}
  </section>;
}

function SourceLevel({name, value, disabled, onChange}: {name: string; value: number; disabled: boolean; onChange: (value: number) => void}) {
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
    <input type="range" disabled={disabled} min="0" max="400" step="1" value={value}
      aria-label={t('viewer.audioVolume', {name})} onChange={event => onChange(Number(event.target.value))} />
    <label className="viewer-source-percent mono">
      <input type="text" inputMode="numeric" disabled={disabled} value={draft} aria-label={t('viewer.audioVolumePercent', {name})}
        onChange={event => setDraft(event.target.value)} onFocus={event => event.currentTarget.select()} onBlur={commit}
        onKeyDown={event => {
          if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel.current = true; event.currentTarget.blur(); }
        }} />%
    </label>
  </div>;
}

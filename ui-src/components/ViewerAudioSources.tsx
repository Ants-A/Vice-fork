import {useEffect, useMemo, useRef, useState, type RefObject} from 'react';
import {api} from '../lib/api';
import type {Clip} from '../lib/types';
import {t} from '../lib/i18n';
import {audioSync} from '../lib/audioSync';
import {formatDuration} from '../lib/format';
import {useWaveform, Waveform} from './Waveform';

const EMPTY_LEVELS: Record<number, number> = {};

/** Independent decoded streams follow the video clock; GainNode permits amplification above 100%. */
export function ViewerAudioSources({clip, videoRef, active, currentTime, duration, onSeek, volume, muted, onReadyChange, onAudioSettings, onNativeLevelChange, onClipUpdated, notify}: {
  clip: Clip | null; videoRef: RefObject<HTMLVideoElement | null>; active: boolean; currentTime: number; duration: number; onSeek: (time: number) => void; volume: number; muted: boolean; onReadyChange: (ready: boolean) => void; onAudioSettings: () => void; onNativeLevelChange: (level: number) => void;
  onClipUpdated: (clip: Clip) => void;
  notify: (title: string, detail?: string, tone?: 'accent' | 'error') => void;
}) {
  const trackData = JSON.stringify(clip?.audio_tracks ?? []);
  const {hasDefaultMix, tracks} = useMemo(() => {
    const all: NonNullable<Clip['audio_tracks']> = JSON.parse(trackData);
    // Recordings with a compatibility mix expose that mix before their source streams.
    const hasMix = all.length > 2 && /^mix$/i.test(all[0].title.trim());
    const hasDefaultMix = hasMix && all[0].default === true;
    const sources = hasMix ? all.slice(1) : all;
    const includesMonitor = sources.some(({title}) => /^(device|default_output|device:.*\.monitor)$/i.test(title.trim()));
    return {
      hasDefaultMix,
      tracks: sources.map((track, i) => ({
        ...track,
        label: track.title && !/^(soundhandler|audiohandler)$/i.test(track.title.trim()) ? track.title : (i === 0 ? t('viewer.audioDevice') : i === 1 ? t('viewer.audioMicrophone') : t('viewer.audioNumber', {number: i + 1})),
        isolated: hasDefaultMix && includesMonitor && /^(app:|app-inverse:)/i.test(track.title.trim()),
      })),
    };
  }, [trackData]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed' | 'stalled'>('loading');
  const clipUrl = clip?.video_url;
  const [levelState, setLevelState] = useState<{url: string | undefined; values: Record<number, number>}>({url: clipUrl, values: {}});
  const levels = levelState.url === clipUrl ? levelState.values : EMPTY_LEVELS;
  const dirty = tracks.some(track => (levels[track.index] ?? 100) !== 100);
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  useEffect(() => {
    setLevelState(current => current.url === clipUrl ? current : {url: clipUrl, values: {}});
  }, [clipUrl]);
  const saveLevels = async () => {
    if (!clip || !dirty || saveInFlight.current) return;
    const revision = new URL(clip.video_url, window.location.href).searchParams.get('v');
    if (!revision) return;
    const changed: Record<number, number> = {};
    for (const {index} of tracks) {
      const level = levels[index] ?? 100;
      if (level !== 100) changed[index] = level / 100;
    }
    saveInFlight.current = true;
    setSaving(true);
    try {
      const {clip: updated} = await api.saveClipAudioLevels(clip.slug, revision, changed);
      onClipUpdated(updated);
      setLevelState(current => current.url === clip.video_url ? {url: updated.video_url, values: {}} : current);
      notify(t('viewer.audioLevelsSaved'));
    } catch (error) {
      notify(t('viewer.audioLevelsSaveFailed'), (error as Error).message, 'error');
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  };
  const [nodes, setNodes] = useState<Array<{audio: HTMLAudioElement; gain: GainNode; index: number; isolated: boolean}>>([]);
  const output = useRef<{gain: GainNode; audible: boolean} | null>(null);
  const masterLevel = useRef(0);
  masterLevel.current = muted ? 0 : volume;
  const singleLevel = tracks.length === 1 ? levels[tracks[0].index] ?? 100 : 100;
  const nativeSingle = tracks.length === 1 && singleLevel <= 100;
  // Use the recorded compatibility mix until a source needs its own level.
  // It avoids putting ordinary playback through a separate Web Audio graph.
  const nativeMix = hasDefaultMix && tracks.every(track => (levels[track.index] ?? 100) === 100);
  useEffect(() => { onNativeLevelChange(nativeSingle ? singleLevel / 100 : 1); }, [nativeSingle, singleLevel, onNativeLevelChange]);
  useEffect(() => {
    const video = videoRef.current;
    if (!active || !video || !clip || !tracks.length) { setNodes([]); return; }
    if (nativeSingle || nativeMix) {
      setNodes([]);
      onReadyChange(false);
      setStatus('ready');
      return;
    }
    onReadyChange(false);
    setStatus('loading');
    let context: AudioContext | undefined;
    let outputGain: GainNode;
    let limiter: DynamicsCompressorNode;
    try {
      context = new AudioContext();
      outputGain = context.createGain();
      outputGain.gain.value = 0;
      // Protect the sum at high gain before applying the viewer's master volume.
      limiter = context.createDynamicsCompressor();
      limiter.threshold.value = -4;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.001;
      limiter.release.value = 0.05;
      limiter.connect(outputGain);
      outputGain.connect(context.destination);
    } catch {
      if (context) void context.close();
      setNodes([]);
      setStatus('failed');
      return;
    }
    // Separate streams may be unavailable on some systems; keep native playback in that case.
    let failed = false;
    let disposed = false;
    let ready = false;
    let buffering = false;
    const stalled = new Set<HTMLAudioElement>();
    const playingSources = new Set<HTMLAudioElement>();
    const revision = new URL(clip.video_url, window.location.href).search;
    const entries: typeof nodes = [];
    const createdAudio: HTMLAudioElement[] = [];
    const graphOutput = {gain: outputGain, audible: false};
    // Keep the embedded mix audible until every source has actually started.
    // A buffered element can still have a pending play() indefinitely.
    const updateOutput = () => {
      const audible = !disposed && !failed && ready &&
      context.state === 'running' && stalled.size === 0 &&
      entries.every(({audio}) => !audio.paused && playingSources.has(audio));
      if (graphOutput.audible === audible) return;
      graphOutput.audible = audible;
      // Hand off in one event to avoid briefly summing the native and edited mixes.
      if (audible) onReadyChange(true);
      outputGain.gain.value = audible ? masterLevel.current : 0;
      if (!audible) onReadyChange(false);
    };
    try {
      for (const track of tracks) {
        const audio = new Audio(`/api/clips/${encodeURIComponent(clip.slug)}/audio/${track.index}${revision}`);
        createdAudio.push(audio);
        audio.preload = 'auto';
        const gain = context.createGain();
        context.createMediaElementSource(audio).connect(gain).connect(limiter);
        entries.push({audio, gain, index: track.index, isolated: track.isolated});
      }
    } catch {
      createdAudio.forEach(audio => { audio.pause(); audio.removeAttribute('src'); audio.load(); });
      void context.close();
      setNodes([]);
      setStatus('failed');
      onReadyChange(false);
      return;
    }
    output.current = graphOutput;
    setNodes(entries);
    const fail = () => {
      if (disposed || failed) return;
      failed = true;
      setStatus('failed');
      entries.forEach(({audio}) => audio.pause());
      updateOutput();
    };
    const checkReady = () => {
      if (!failed && !ready && entries.every(({audio}) => audio.readyState >= 2)) {
        ready = true;
        setStatus('ready');
        updateOutput();
        sync(true);
      }
    };
    const sourceWaiting = (event: Event) => {
      const audio = event.currentTarget as HTMLAudioElement;
      if (!ready || failed || disposed || video.paused || video.seeking || audio.seeking || buffering) return;
      stalled.add(audio);
      setStatus('stalled');
      entries.forEach(entry => entry.audio.pause());
      updateOutput();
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
        updateOutput();
        sync();
      }
    };
    const sourceCanPlay = () => {
      checkReady();
      recoverStalled();
    };
    const sourcePlaying = (event: Event) => {
      playingSources.add(event.currentTarget as HTMLAudioElement);
      updateOutput();
    };
    const sourcePaused = (event: Event) => {
      playingSources.delete(event.currentTarget as HTMLAudioElement);
      updateOutput();
    };
    entries.forEach(({audio}) => {
      audio.addEventListener('canplay', sourceCanPlay);
      audio.addEventListener('seeked', sourceCanPlay);
      audio.addEventListener('waiting', sourceWaiting);
      audio.addEventListener('playing', sourcePlaying);
      audio.addEventListener('pause', sourcePaused);
      audio.addEventListener('error', fail);
    });
    const sync = (forceSeek = false) => {
      if (!ready || failed || stalled.size > 0) return;
      for (const {audio} of entries) {
        const adjustment = audioSync(video.currentTime, audio.currentTime, video.playbackRate, audio.seeking);
        if (!audio.seeking && (adjustment.seek !== null || (forceSeek && Math.abs(video.currentTime - audio.currentTime) > 0.02))) {
          audio.currentTime = video.currentTime;
        }
        if (audio.playbackRate !== adjustment.rate) audio.playbackRate = adjustment.rate;
        if (video.paused || video.seeking || audio.seeking || buffering || video.readyState < 3) audio.pause();
        else if (audio.paused) void audio.play().catch(error => {
          if (error?.name !== 'AbortError') fail();
        });
      }
    };
    const play = () => { void context.resume().then(() => sync()).catch(fail); };
    const waiting = () => { buffering = true; sync(); };
    const playing = () => { buffering = false; sync(); };
    const canPlay = () => { if (video.readyState >= 3) { buffering = false; sync(); } };
    const contextChanged = () => { if (!disposed) updateOutput(); };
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
      outputGain.gain.value = 0;
      output.current = null;
      onReadyChange(false);
      video.removeEventListener('play', play);
      video.removeEventListener('waiting', waiting);
      video.removeEventListener('playing', playing);
      video.removeEventListener('canplay', canPlay);
      context.removeEventListener('statechange', contextChanged);
      video.removeEventListener('seeked', seeked);
      events.forEach(event => video.removeEventListener(event, tick));
      entries.forEach(({audio}) => { audio.removeEventListener('canplay', sourceCanPlay); audio.removeEventListener('seeked', sourceCanPlay); audio.removeEventListener('waiting', sourceWaiting); audio.removeEventListener('playing', sourcePlaying); audio.removeEventListener('pause', sourcePaused); audio.removeEventListener('error', fail); audio.pause(); audio.removeAttribute('src'); audio.load(); });
      void context.close();
    };
  }, [active, clip?.slug, clip?.video_url, tracks, videoRef, onReadyChange, nativeSingle, nativeMix]);
  useEffect(() => {
    nodes.forEach(({gain, index, isolated}) => {
      const level = levels[index] ?? 100;
      // The desktop monitor already includes app tracks. Audition an isolated
      // app track only while it has a pending edit.
      const target = isolated && level === 100 ? 0 : level / 100;
      const now = gain.context.currentTime;
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(gain.gain.value, now);
      gain.gain.linearRampToValueAtTime(target, now + 0.01);
    });
  }, [nodes, levels]);
  useEffect(() => {
    if (output.current?.audible) output.current.gain.gain.value = muted ? 0 : volume;
  }, [volume, muted]);
  return <section className="viewer-sources" aria-label={t('viewer.soundSources')}>
    <span className="eyebrow">{t('viewer.soundSources')}</span>
    {tracks.length > 0 && status !== 'ready' ? <p role="status">{t(status === 'failed' ? 'viewer.audioUnavailable' : status === 'stalled' ? 'viewer.audioStalled' : 'viewer.audioLoading')}</p> : null}
    {tracks.length === 1 && !clip?.metadata_pending ? <div className="viewer-source-help">
      <p>{t('viewer.singleAudioHelp')}</p>
      <button type="button" className="btn btn-quiet btn-sm" onClick={onAudioSettings}>{t('viewer.openAudioSettings')}</button>
    </div> : null}
    {tracks.length === 0 ? <p>{t('viewer.noAudioTracks')}</p> : tracks.map(track => <SourceLevel key={track.index}
      name={track.label} clip={clip} index={track.index} currentTime={currentTime} duration={clip?.duration || duration} onSeek={onSeek} value={levels[track.index] ?? 100} disabled={saving || (tracks.length > 1 && status === 'loading' && !dirty)}
      onChange={value => setLevelState(current => ({url: clipUrl, values: {...(current.url === clipUrl ? current.values : EMPTY_LEVELS), [track.index]: value}}))} />)}
    {tracks.length > 0 && <div className="viewer-source-actions">
      <button type="button" className="btn btn-quiet btn-sm" disabled={!dirty || saving} onClick={() => void saveLevels()}>
        {t(saving ? 'viewer.audioLevelsSaving' : 'viewer.saveAudioLevels')}
      </button>
    </div>}
  </section>;
}

function SourceLevel({name, clip, index, currentTime, duration, onSeek, value, disabled, onChange}: {name: string; clip: Clip | null; index: number; currentTime: number; duration: number; onSeek: (time: number) => void; value: number; disabled: boolean; onChange: (value: number) => void}) {
  const peaks = useWaveform(clip, index);
  const length = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const time = Number.isFinite(currentTime) ? Math.max(0, Math.min(length, currentTime)) : 0;
  const progress = length ? time / length * 100 : 0;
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
      {peaks.length ? <Waveform peaks={peaks} /> : <span className="viewer-source-wave-empty" aria-hidden="true" />}
      <span className="viewer-source-playhead" aria-hidden="true" />
      <input type="range" min="0" max={length || 1} step="0.01" value={time} disabled={!length}
        aria-label={t('viewer.waveformSeek', {name})} aria-valuetext={`${formatDuration(time)} / ${formatDuration(length)}`}
        onChange={event => onSeek(Number(event.target.value))} />
    </div>
  </div>;
}

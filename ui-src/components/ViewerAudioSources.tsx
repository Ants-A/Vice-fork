import {useEffect, useMemo, useRef, useState, type RefObject} from 'react';
import {api} from '../lib/api';
import type {Clip} from '../lib/types';
import {t} from '../lib/i18n';
import {previewNeedsSeek} from '../lib/audioSync';
import {formatDuration} from '../lib/format';
import {useWaveform, Waveform} from './Waveform';

const EMPTY_LEVELS: Record<number, number> = {};
const PREVIEW_DELAY_MS = 160;

/** Play the original audio until the rendered preview is ready to take over. */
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
    return {
      hasDefaultMix,
      tracks: sources.map((track, i) => ({
        ...track,
        label: track.title && !/^(soundhandler|audiohandler)$/i.test(track.title.trim()) ? track.title : (i === 0 ? t('viewer.audioDevice') : i === 1 ? t('viewer.audioMicrophone') : t('viewer.audioNumber', {number: i + 1})),
      })),
    };
  }, [trackData]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed' | 'stalled'>('loading');
  const clipUrl = clip?.video_url;
  const [levelState, setLevelState] = useState<{url: string | undefined; values: Record<number, number>}>({url: clipUrl, values: {}});
  const levels = levelState.url === clipUrl ? levelState.values : EMPTY_LEVELS;
  const changedLevels = useMemo(() => Object.fromEntries(
    tracks.flatMap(({index}) => {
      const level = levels[index] ?? 100;
      return level === 100 ? [] : [[index, level / 100]];
    }),
  ), [tracks, levels]);
  const dirty = Object.keys(changedLevels).length > 0;
  const revision = clipUrl ? new URL(clipUrl, window.location.href).searchParams.get('v') : null;
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  useEffect(() => {
    setLevelState(current => current.url === clipUrl ? current : {url: clipUrl, values: {}});
  }, [clipUrl]);
  const saveLevels = async () => {
    if (!clip || !dirty || !revision || saveInFlight.current) return;
    saveInFlight.current = true;
    setSaving(true);
    try {
      const {clip: updated} = await api.saveClipAudioLevels(clip.slug, revision, changedLevels);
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
  const preview = useRef<{audio: HTMLAudioElement; audible: boolean} | null>(null);
  const master = useRef({volume, muted});
  master.current = {volume, muted};
  const singleLevel = tracks.length === 1 ? levels[tracks[0].index] ?? 100 : 100;
  const nativeSingle = tracks.length === 1 && singleLevel <= 100;
  const nativeMix = hasDefaultMix && !dirty;
  const previewUrl = active && clip && revision && tracks.length && !nativeSingle && !nativeMix
    ? `/api/clips/${encodeURIComponent(clip.slug)}/audio-preview?${new URLSearchParams({
      v: revision,
      levels: JSON.stringify(changedLevels),
    })}`
    : null;

  useEffect(() => { onNativeLevelChange(nativeSingle ? singleLevel / 100 : 1); }, [nativeSingle, singleLevel, onNativeLevelChange]);
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !previewUrl) {
      setStatus('ready');
      return;
    }
    setStatus('loading');
    const audio = new Audio();
    audio.preload = 'auto';
    audio.muted = true;
    audio.volume = master.current.volume;
    const session = {audio, audible: false};
    preview.current = session;
    const listeners = new AbortController();
    const options = {signal: listeners.signal};
    let failed = false;
    let videoWaiting = false;
    let align = true;
    let playPending = false;
    let lastCorrection = -Infinity;

    const setAudible = (audible: boolean) => {
      if (session.audible === audible) return;
      session.audible = audible;
      if (audible) onReadyChange(true);
      audio.muted = !audible || master.current.muted;
      if (!audible) onReadyChange(false);
    };
    const silence = () => {
      setAudible(false);
      audio.pause();
    };
    const fail = () => {
      if (listeners.signal.aborted || failed) return;
      failed = true;
      silence();
      setStatus('failed');
    };
    const sync = () => {
      if (failed || audio.readyState < 1) return;
      if (video.seeking || videoWaiting || video.readyState < 2) {
        align = true;
        silence();
        return;
      }
      if (audio.seeking) return;
      if (video.currentTime >= audio.duration) {
        silence();
        return;
      }
      const now = performance.now();
      // Realign on user seeks and only correct sustained clock drift. Changing
      // playback rate around the chosen speed audibly distorts source audio.
      if (previewNeedsSeek(video.currentTime - audio.currentTime, align, now - lastCorrection)) {
        align = false;
        lastCorrection = now;
        silence();
        audio.currentTime = video.currentTime;
        return;
      }
      align = false;
      if (audio.playbackRate !== video.playbackRate) audio.playbackRate = video.playbackRate;
      if (video.paused || video.ended) {
        silence();
      } else if (audio.paused && audio.readyState >= 2 && !playPending) {
        playPending = true;
        void audio.play().catch(error => {
          if (error?.name !== 'AbortError') fail();
        }).finally(() => { playPending = false; });
      }
    };
    const realign = () => { align = true; sync(); };
    const waitForVideo = () => { videoWaiting = true; realign(); };
    const resumeVideo = () => { videoWaiting = false; sync(); };
    audio.addEventListener('canplay', () => { if (!failed) setStatus('ready'); sync(); }, options);
    audio.addEventListener('seeked', sync, options);
    audio.addEventListener('playing', () => {
      sync();
      if (!audio.paused && !audio.seeking && !failed) {
        setStatus('ready');
        setAudible(true);
      }
    }, options);
    audio.addEventListener('waiting', () => {
      if (session.audible) setStatus('stalled');
      setAudible(false);
    }, options);
    for (const event of ['pause', 'ended']) audio.addEventListener(event, () => setAudible(false), options);
    audio.addEventListener('error', fail, options);
    for (const event of ['play', 'seeking', 'seeked', 'pause']) video.addEventListener(event, realign, options);
    for (const event of ['playing', 'canplay', 'loadedmetadata']) video.addEventListener(event, resumeVideo, options);
    for (const event of ['timeupdate', 'ratechange', 'ended']) video.addEventListener(event, sync, options);
    video.addEventListener('waiting', waitForVideo, options);
    const start = window.setTimeout(() => { audio.src = previewUrl; }, PREVIEW_DELAY_MS);
    return () => {
      listeners.abort();
      window.clearTimeout(start);
      silence();
      preview.current = null;
      audio.removeAttribute('src');
      audio.load();
    };
  }, [previewUrl, videoRef, onReadyChange]);
  useEffect(() => {
    const session = preview.current;
    if (session) {
      session.audio.volume = volume;
      session.audio.muted = muted || !session.audible;
    }
  }, [volume, muted]);
  return <section className="viewer-sources" aria-label={t('viewer.soundSources')}>
    <span className="eyebrow">{t('viewer.soundSources')}</span>
    {tracks.length > 0 && status !== 'ready' ? <p role="status">{t(status === 'failed' ? 'viewer.audioUnavailable' : status === 'stalled' ? 'viewer.audioStalled' : 'viewer.audioLoading')}</p> : null}
    {tracks.length === 1 && !clip?.metadata_pending ? <div className="viewer-source-help">
      <p>{t('viewer.singleAudioHelp')}</p>
      <button type="button" className="btn btn-quiet btn-sm" onClick={onAudioSettings}>{t('viewer.openAudioSettings')}</button>
    </div> : null}
    {tracks.length === 0 ? <p>{t('viewer.noAudioTracks')}</p> : tracks.map(track => <SourceLevel key={track.index}
      name={track.label} clip={clip} index={track.index} currentTime={currentTime} duration={clip?.duration || duration} onSeek={onSeek} value={levels[track.index] ?? 100} disabled={saving}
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

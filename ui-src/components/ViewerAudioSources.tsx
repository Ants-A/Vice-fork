import {useEffect, useMemo, useState, type RefObject} from 'react';
import type {Clip} from '../lib/types';
import {t} from '../lib/i18n';

/** Independent decoded streams follow the video clock; GainNode permits amplification above 100%. */
export function ViewerAudioSources({clip, videoRef, active, volume, muted, onReadyChange, onAudioSettings}: {
  clip: Clip | null; videoRef: RefObject<HTMLVideoElement | null>; active: boolean; volume: number; muted: boolean; onReadyChange: (ready: boolean) => void; onAudioSettings: () => void;
}) {
  const tracks = useMemo(() => {
    const all = clip?.audio_tracks ?? [];
    // Recordings with a compatibility mix expose that mix before their source streams.
    const sources = all.length > 2 && /^mix$/i.test(all[0].title.trim()) ? all.slice(1) : all;
    return sources.map((track, i) => ({...track, label: track.title && !/^(soundhandler|audiohandler)$/i.test(track.title.trim()) ? track.title : (i === 0 ? t('viewer.audioDevice') : i === 1 ? t('viewer.audioMicrophone') : t('viewer.audioNumber', {number: i + 1}))}));
  }, [clip]);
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
        onReadyChange(true);
        sync();
      }
    };
    entries.forEach(({audio}) => {
      audio.addEventListener('canplay', checkReady);
      audio.addEventListener('error', fail);
    });
    const sync = () => {
      if (!ready || failed) return;
      for (const {audio} of entries) {
        if (Math.abs(audio.currentTime - video.currentTime) > 0.08) audio.currentTime = video.currentTime;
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
    const events = ['pause', 'seeking', 'seeked', 'timeupdate', 'ratechange'];
    video.addEventListener('waiting', waiting);
    video.addEventListener('playing', playing);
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
      events.forEach(event => video.removeEventListener(event, sync));
      entries.forEach(({audio}) => { audio.removeEventListener('canplay', checkReady); audio.removeEventListener('error', fail); audio.pause(); audio.removeAttribute('src'); audio.load(); });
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
    {tracks.length === 0 ? <p>{t('viewer.noAudioTracks')}</p> : tracks.map(track => <label className="viewer-source" key={track.index}>
      <span className="viewer-source-name">{track.label}</span>
      <input type="range" disabled={status !== 'ready'} min="0" max="400" step="1" value={levels[track.index] ?? 100}
        aria-label={t('viewer.audioVolume', {name: track.label})} onChange={event => setLevels(current => ({...current, [track.index]: Number(event.target.value)}))} />
      <span className="mono">{levels[track.index] ?? 100}%</span>
    </label>)}
  </section>;
}

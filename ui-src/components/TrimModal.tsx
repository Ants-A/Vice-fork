import {useEffect, useRef, useState} from 'react';

import {api, newTrimJobId} from '../lib/api';
import {useVideoBuffer} from '../lib/useVideoBuffer';
import {usePlaybackSession} from '../lib/usePlaybackSession';
import {onWsMessage} from '../lib/ws';
import {useEscape} from '../lib/escape';
import {formatDuration} from '../lib/format';
import {
  playQuietly,
  playbackUrl,
  seekTarget,
  timecode,
  useVideoFailure,
  videoFailureMessage,
} from '../lib/playback';
import {clipTitle, type Clip, type Highlight, type WsMessage} from '../lib/types';
import {IconClose} from './Icons';
import {InlineRename} from './InlineRename';
import {t} from '../lib/i18n';
import {useWaveforms, Waveform} from './Waveform';
import {trimWaveformTracks} from '../lib/waveformTracks';

/** The shortest selection a handle can leave behind. */
const MIN_SELECTION = 0.5;

function captureFrame(video: HTMLVideoElement): string | null {
  if (!video.videoWidth || !video.videoHeight || video.readyState < 2) return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = Math.max(1, Math.round(320 * video.videoHeight / video.videoWidth));
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.8);
  } catch { return null; }
}

/**
 * Trim a clip down to a selection.
 *
 * Playback goes through the H.264 proxy for codecs this window cannot decode,
 * so the selection can be scrubbed; the cut itself always runs on the original
 * file, so proxying never touches what lands on disk.
 */
export function TrimModal({
  clip,
  highlights,
  onClose,
  onSaved,
  notify,
  onRename,
  onReveal,
  onOpenExternally,
  onReplace,
}: {
  clip: Clip | null;
  /** Shown on the timeline when they belong to this clip. */
  highlights: Highlight[];
  onClose: () => void;
  onSaved: () => Promise<void> | void;
  notify: (title: string, detail?: string, tone?: 'accent' | 'error') => void;
  onRename: (clip: Clip, name: string) => void;
  onReveal: (clip: Clip) => void;
  onOpenExternally: (clip: Clip) => void;
  onReplace: (clip: Clip, start: number, end: number, name: string | null, preview: string | null) => void;
}) {
  const tracks = clip?.audio_tracks ?? [];
  const selectedTracks = trimWaveformTracks(tracks);
  const fallbackTracks = selectedTracks.length === 1 && tracks.length > 2 ? tracks.slice(1).map(track => track.index) : [];
  const waveform = useWaveforms(clip, selectedTracks, fallbackTracks);
  const videoRef = useRef<HTMLVideoElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const [total, setTotal] = useState(0);
  const [selection, setSelection] = useState({start: 0, end: 0});
  const [playhead, setPlayhead] = useState(0);
  const pendingSeek = useRef<number | null>(null);
  const queuedSeek = useRef<number | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  const startFrame = useRef<{at: number; image: string} | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const source = usePlaybackSession(clip?.slug, playbackUrl(clip), clip !== null);
  const buffer = useVideoBuffer(videoRef, clip !== null, source, clip?.duration ?? 0);
  const [dragging, setDragging] = useState<'start' | 'end' | null>(null);
  const [saving, setSaving] = useState(false);
  const saveJobId = useRef<string | null>(null);
  const [saveProgress, setSaveProgress] = useState<Extract<WsMessage, {type: 'trim_progress'}> | null>(null);
  useEffect(() => onWsMessage(msg => {
    if (saveJobId.current && msg.type === 'trim_progress' && msg.job_id === saveJobId.current && Number.isFinite(msg.progress)) {
      setSaveProgress({...msg, progress: Math.max(0, Math.min(1, msg.progress))});
    }
  }), []);
  const [error, setError] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState(false);
  // Held until the dialog closes. Renaming the file straight away swapped the
  // clip under the dialog, which threw the selection away and, for an H.265
  // clip, made the preview transcode all over again (#226).
  const [pendingName, setPendingName] = useState<string | null>(null);
  // Replacing the original asks twice, because it throws away everything
  // outside the selection (#255).
  const [confirmReplace, setConfirmReplace] = useState(false);
  const failed = useVideoFailure(videoRef, clip !== null);

  // A dialog may close or switch clips before the pointer is released.
  // Remove its window listeners so that an old drag cannot seek a new clip.
  useEffect(() => () => {
    stopDrag.current?.();
    stopDrag.current = null;
  }, [clip?.slug]);

  // Preview state is read inside a media event handler, so it needs a ref as
  // well: the listener would otherwise close over whatever it was at mount.
  const previewingRef = useRef(false);
  previewingRef.current = previewing;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  const requestSeek = (video: HTMLVideoElement, target: number) => {
    setPlayhead(target);
    if (!video.seeking && Math.abs(video.currentTime - target) < 0.001) {
      pendingSeek.current = null;
      queuedSeek.current = null;
      return;
    }
    pendingSeek.current = target;
    if (video.seeking) queuedSeek.current = target;
    else {
      queuedSeek.current = null;
      video.currentTime = target;
    }
  };

  const close = () => {
    if (saving) return;
    if (clip && pendingName && pendingName !== clipTitle(clip)) onRename(clip, pendingName);
    setPendingName(null);
    onClose();
  };

  useEscape(clip !== null, close);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !clip || !source) return;
    setTotal(clip.duration ?? 0);
    setSelection({start: 0, end: clip.duration ?? 0});
    setPlayhead(0);
    pendingSeek.current = null;
    queuedSeek.current = null;
    startFrame.current = null;
    setDragging(null);
    setPreviewing(false);
    setSaving(false);
    setSaveProgress(null);
    setError(null);
    setPendingName(null);
    setConfirmReplace(false);
    video.src = source;
    video.load();
    return () => {
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }, [clip?.slug, source]);

  useEffect(() => {
    if (!clip || saving) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest('input, textarea, select') || target?.isContentEditable) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const video = videoRef.current;
      if (!video?.getAttribute('src')) return;
      if (previewingRef.current) {
        previewingRef.current = false;
        setPreviewing(false);
        video.pause();
      }
      const {start, end} = selectionRef.current;
      const seconds = Math.max(start, Math.min(end, (pendingSeek.current ?? video.currentTime) + (event.key === 'ArrowLeft' ? -5 : 5)));
      requestSeek(video, seekTarget(video, seconds));
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [clip?.slug, clip?.duration, saving]);

  if (!clip) return null;

  const stopPreview = () => {
    setPreviewing(false);
    previewingRef.current = false;
    videoRef.current?.pause();
  };

  const togglePreview = () => {
    const video = videoRef.current;
    if (!total || !video) return;
    if (previewing) {
      stopPreview();
      return;
    }
    setPreviewing(true);
    previewingRef.current = true;
    requestSeek(video, selection.start);
    playQuietly(video);
  };

  const onTimeUpdate = () => {
    const video = videoRef.current;
    if (!video) return;
    if (pendingSeek.current === null) setPlayhead(video.currentTime);
    if (video.seeking || pendingSeek.current !== null) return;
    if (!total) return;
    const {start, end} = selectionRef.current;
    if (!previewingRef.current) {
      if (video.currentTime < start - 0.02) video.currentTime = start;
      if (video.currentTime >= end && !video.paused) {
        video.pause();
        video.currentTime = end;
      }
      return;
    }
    // Loop the selection. The tolerance on the lower bound is deliberate: a
    // scrub lands a little before the in point, and a tight comparison would
    // read every ordinary frame near the start as a scrub and stutter.
    if (video.currentTime >= end - 0.05 || video.currentTime < start - 0.3) {
      video.currentTime = start;
      if (video.paused) playQuietly(video);
    }
  };

  const beginDrag = (handle: 'start' | 'end') => (event: React.PointerEvent) => {
    if (event.button !== 0 || !total) return;
    stopDrag.current?.();
    event.preventDefault();
    setDragging(handle);
    if (previewingRef.current) stopPreview();
    else videoRef.current?.pause();

    const apply = (clientX: number) => {
      const rect = timelineRef.current?.getBoundingClientRect();
      const video = videoRef.current;
      if (!rect || !video) return;
      const at = (Math.max(0, Math.min(rect.width, clientX - rect.left)) / rect.width) * total;
      const prev = selectionRef.current;
      const next = handle === 'start'
        ? {...prev, start: Math.max(0, Math.min(at, prev.end - MIN_SELECTION))}
        : {...prev, end: Math.min(total, Math.max(at, prev.start + MIN_SELECTION))};
      selectionRef.current = next;
      setSelection(next);
      const target = handle === 'start' ? next.start : next.end;
      requestSeek(video, target);
    };

    const move = (e: PointerEvent) => apply(e.clientX);
    const cleanup = () => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      if (stopDrag.current === cleanup) stopDrag.current = null;
    };
    const up = () => {
      cleanup();
      setDragging(null);
    };
    stopDrag.current = cleanup;
    const video = videoRef.current;
    if (video) {
      const target = selectionRef.current[handle];
      requestSeek(video, target);
    }
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
  };

  const save = async (copy: boolean) => {
    if (previewing) stopPreview();
    if (!copy) {
      setSaving(true);
      const video = videoRef.current;
      let preview = startFrame.current && Math.abs(startFrame.current.at - selection.start) < 0.01
        ? startFrame.current.image : null;
      if (!preview && video) {
        try {
          const deadline = Date.now() + 1500;
          while ((video.seeking || queuedSeek.current !== null) && Date.now() < deadline) {
            await new Promise(resolve => window.setTimeout(resolve, 50));
          }
          if (video.seeking || queuedSeek.current !== null || video.readyState < 2) throw new Error('Preview seek timed out');
          if (Math.abs(video.currentTime - selection.start) > 0.05) {
            const seeked = await new Promise<boolean>(resolve => {
              const timeout = window.setTimeout(() => resolve(false), 1500);
              video.addEventListener('seeked', () => {window.clearTimeout(timeout); resolve(true);}, {once: true});
              video.currentTime = selection.start;
            });
            if (!seeked) throw new Error('Preview seek timed out');
          }
          preview = captureFrame(video);
        } catch { /* Show an empty placeholder if a frame cannot be captured. */ }
      }
      onReplace(clip, selection.start, selection.end, pendingName, preview);
      setPendingName(null);
      return;
    }
    setSaving(true);
    const jobId = newTrimJobId();
    saveJobId.current = jobId;
    setSaveProgress(null);
    setError(null);
    setConfirmReplace(false);
    try {
      const result = await api.trimClip(clip.slug, selection.start, selection.end, copy, jobId);
      const name = pendingName && pendingName !== clipTitle(clip) ? pendingName : null;
      setPendingName(null);
      // A name typed while saving a copy belongs to the copy: the original is
      // the clip being kept as it was.
      if (name) onRename(copy && result.slug ? {...clip, slug: result.slug} : clip, name);
      notify(copy ? t('trim.savedCopy') : t('trim.saved'), name ?? clipTitle(clip), 'accent');
      saveJobId.current = null;
      onClose();
      await onSaved();
    } catch (err) {
      const message = (err as Error).message || t('trim.failed');
      setError(message);
      notify(t('trim.errTrim'), message, 'error');
      saveJobId.current = null;
      setSaving(false);
    }
  };

  const pct = (seconds: number) => (total ? (seconds / total) * 100 : 0);
  const startPct = pct(selection.start);
  const endPct = pct(selection.end);

  return (
    <div className="scrim" onMouseDown={e => e.target === e.currentTarget && close()}>
      <div
        className="modal trim-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('trim.trimAria', {name: clipTitle(clip)})}>
        <div className="modal-head">
          {/* The name is its own element rather than part of a templated
              sentence, so it can be renamed from here without the field
              swallowing the word "Trim" as well (#170). */}
          <h2 className="trim-head">
            <span className="trim-head-label">{t('trim.heading')}</span>
            {renamingTitle ? (
              <InlineRename
                className="trim-rename"
                label={t('card.nameLabel')}
                initial={pendingName ?? clipTitle(clip)}
                literal
                onCancel={() => setRenamingTitle(false)}
                onSubmit={name => {
                  setRenamingTitle(false);
                  setPendingName(name);
                }}
              />
            ) : (
              <span
                className="trim-head-name"
                title={t('viewer.doubleClickRename')}
                onDoubleClick={() => setRenamingTitle(true)}>
                {pendingName ?? clipTitle(clip)}
              </span>
            )}
          </h2>
          <button type="button" className="modal-close" onClick={close} disabled={saving} aria-label={t('common.close')}>
            <IconClose size={15} />
          </button>
        </div>

        <div className="modal-body">
          <div className="trim-stage">
            <video
              ref={videoRef}
              className="trim-video"
              controls
              playsInline
              onLoadedMetadata={e => {
                const seconds = Number.isFinite(e.currentTarget.duration)
                  ? e.currentTarget.duration
                  : 0;
                setTotal(seconds);
                const next = {start: 0, end: seconds};
                setSelection(next);
                selectionRef.current = next;
              }}
              onTimeUpdate={onTimeUpdate}
              onSeeked={e => {
                if (queuedSeek.current !== null) {
                  const {start, end} = selectionRef.current;
                  const target = Math.max(start, Math.min(end, queuedSeek.current));
                  queuedSeek.current = null;
                  if (Math.abs(e.currentTarget.currentTime - target) > 0.001) {
                    e.currentTarget.currentTime = target;
                    return;
                  }
                }
                const bounds = selectionRef.current;
                if (bounds.end > bounds.start && (e.currentTarget.currentTime < bounds.start - 0.02 || e.currentTarget.currentTime > bounds.end + 0.02)) {
                  requestSeek(e.currentTarget, Math.max(bounds.start, Math.min(bounds.end, e.currentTarget.currentTime)));
                  return;
                }
                pendingSeek.current = null;
                setPlayhead(e.currentTarget.currentTime);
                const start = selectionRef.current.start;
                if (Math.abs(e.currentTarget.currentTime - start) < 0.1) {
                  const image = captureFrame(e.currentTarget);
                  if (image) startFrame.current = {at: start, image};
                }
              }}
              onSeeking={e => {
                const video = e.currentTarget;
                if (pendingSeek.current !== null) return;
                const {start, end} = selectionRef.current;
                if (end > start && (video.currentTime < start - 0.02 || video.currentTime > end + 0.02)) {
                  requestSeek(video, Math.max(start, Math.min(end, video.currentTime)));
                }
              }}
              onPlay={e => {
                const video = e.currentTarget;
                const {start, end} = selectionRef.current;
                if (end > start && (video.currentTime < start || video.currentTime >= end - 0.05)) requestSeek(video, start);
              }}
              onEnded={() => {
                const video = videoRef.current;
                if (!previewingRef.current || !video) return;
                requestSeek(video, selectionRef.current.start);
                playQuietly(video);
              }}
            />
            {failed ? (
              <div className="video-overlay">
                <p>{videoFailureMessage()}</p>
                <div className="video-overlay-actions">
                  <button type="button" className="btn" onClick={() => onOpenExternally(clip)}>
                    {t('trim.openInPlayer')}
                  </button>
                  <button type="button" className="btn btn-quiet" onClick={() => onReveal(clip)}>
                    {t('trim.showInFolder')}
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <div className="trim-readout">
            <span>
              {t('trim.in')} <b className="mono">{formatDuration(selection.start, true)}</b>
            </span>
            <span>
              {t('trim.duration')}{' '}
              <b className="mono trim-readout-dur">
                {formatDuration(Math.max(0, selection.end - selection.start), true)}
              </b>
            </span>
            <span>
              {t('trim.out')} <b className="mono">{formatDuration(selection.end, true)}</b>
            </span>
          </div>

          <div className="trim-timeline" ref={timelineRef} onPointerDown={event => {
            if (event.button !== 0 || !total || (event.target as Element).closest('.trim-handle')) return;
            const video = videoRef.current;
            const rect = event.currentTarget.getBoundingClientRect();
            if (!video || !rect.width) return;
            const {start, end} = selectionRef.current;
            const at = ((event.clientX - rect.left) / rect.width) * total;
            const target = Math.max(start, Math.min(end, at));
            requestSeek(video, target);
          }}>
            <div className="trim-track" style={{['--trim-progress' as string]: `${pct(playhead)}%`}}>
              {total > 0 ? buffer.ranges.map((range, index) => (
                <div key={index} className="viewer-buffered" style={{left: `${pct(range.start)}%`, width: `${pct(range.end - range.start)}%`}} />
              )) : null}
            </div>
            <div
              className="trim-selection"
              style={{left: `${startPct}%`, width: `${endPct - startPct}%`}}
            />
            {waveform.length > 0 && total > 0 ? <div className="trim-waveform-clip" aria-hidden="true">
              <Waveform peaks={waveform} className="trim-waveform" style={{width: `${100 * (clip.duration || total) / total}%`}} />
            </div> : null}
            {highlights.map(h => (
              <div
                key={h.id}
                className="trim-hl"
                style={{left: `${pct(h.time)}%`, background: h.color || '#f59e0b'}}
                title={h.label}
              />
            ))}
            <div className="trim-excluded trim-excluded-start" style={{width: `${startPct}%`}} />
            <div className="trim-excluded trim-excluded-end" style={{left: `${endPct}%`, width: `${100 - endPct}%`}} />
            <div className="trim-playhead" style={{left: `${pct(playhead)}%`}} />
            <button
              type="button"
              className="trim-handle"
              data-dragging={dragging === 'start' || undefined}
              style={{left: `clamp(3px, ${startPct}%, calc(100% - 3px))`}}
              aria-label={t('trim.startOfSelection')}
              onPointerDown={beginDrag('start')}
            />
            <button
              type="button"
              className="trim-handle"
              data-dragging={dragging === 'end' || undefined}
              style={{left: `clamp(3px, ${endPct}%, calc(100% - 3px))`}}
              aria-label={t('trim.endOfSelection')}
              onPointerDown={beginDrag('end')}
            />
          </div>

          <div className="trim-tc mono">
            <span>start {timecode(selection.start)}</span>
            <span>end {timecode(selection.end)}</span>
          </div>
        </div>

        <div className="modal-foot trim-foot">
          <button
            type="button"
            className={previewing ? 'btn btn-sm' : 'btn btn-quiet btn-sm'}
            onClick={togglePreview}
            disabled={!total}>
            {previewing ? t('trim.stop') : t('trim.preview')}
          </button>
          <span className="trim-status" data-warning={(!error && confirmReplace) || undefined}
            role={saving ? 'status' : undefined} aria-live="polite">
            {error ?? (saving ? (
              <>
                {saveProgress?.phase === 'queued' ? t('trim.queued') : saveProgress?.phase === 'uploading' ? t('trim.uploading')
                  : saveProgress?.encoder ? t('trim.encodingProgress', {encoder: saveProgress.encoder}) : t('trim.finishing')}
                {saveProgress && saveProgress.phase !== 'queued' ? ` · ${Math.floor(saveProgress.progress * 100)}%` : ''}
                <progress className="trim-save-progress" max={1} value={saveProgress?.phase === 'queued' ? undefined : saveProgress?.progress} />
              </>
            ) : confirmReplace ? t('trim.replaceWarning') : t('trim.loopHelp'))}
          </span>
          <button type="button" className="btn btn-quiet btn-sm" onClick={close}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className={confirmReplace ? 'btn btn-danger-solid btn-sm' : 'btn btn-quiet btn-sm'}
            onClick={() => (confirmReplace ? void save(false) : setConfirmReplace(true))}
            onBlur={() => setConfirmReplace(false)}
            disabled={saving || !total}>
            {confirmReplace ? t('trim.replaceConfirm') : t('trim.replaceOriginal')}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void save(true)}
            disabled={saving || !total}>
            {saving ? t('trim.saving') : t('trim.saveCopy')}
          </button>
        </div>
      </div>
    </div>
  );
}

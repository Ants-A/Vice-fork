import {stopHoverPreview} from '../lib/hoverPreview';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import {api, newTrimJobId} from '../lib/api';
import {copyShareLink, shareButtonLabel, shareClip as runShare} from '../lib/share';
import {clipTitle, type Clip, type Highlight} from '../lib/types';
import {Modal} from '../components/Modal';
import {ShareModal} from '../components/ShareModal';
import {TrimModal} from '../components/TrimModal';
import {Viewer} from '../components/Viewer';
import {useRenameClip} from './clipActions';
import {useStore} from './store';
import {t} from '../lib/i18n';
import {onWsMessage} from '../lib/ws';
import {ThumbnailPause} from '../lib/thumbnailPause';

interface Playback {
  openViewer: (slug: string) => void;
  openTrim: (slug: string) => void;
  openShare: (slug: string) => void;
}

type PendingTrims = Record<string, {duration: number; name: string; preview: string | null}>;
const PlaybackContext = createContext<Playback | null>(null);
const PendingTrimsContext = createContext<PendingTrims | null>(null);
const ThumbnailPauseContext = createContext<ThumbnailPause | null>(null);

/**
 * Owns the viewer and the trim modal, so any screen can open a clip without
 * carrying the playback element around with it. Both surfaces live here rather
 * than inside a screen because the viewer has to survive a change of view.
 */
export function PlaybackProvider({children}: {children: ReactNode}) {
  const {state, dispatch, notify, refreshClips, deleteClip} = useStore();
  const {clips} = state;

  const [viewerSlug, setViewerSlug] = useState<string | null>(null);
  const [trimSlug, setTrimSlug] = useState<string | null>(null);
  const [highlights, setHighlights] = useState<Highlight[]>([]);
  const [confirmDelete, setConfirmDelete] = useState<Clip | null>(null);
  const [manualCopy, setManualCopy] = useState<string | null>(null);
  const [shareSlug, setShareSlug] = useState<string | null>(null);
  const [trimJobs, setTrimJobs] = useState<Record<string, {name: string; progress: number | null; phase?: string; encoder?: string}>>({});
  const [pendingTrims, setPendingTrims] = useState<PendingTrims>({});
  const [thumbnailPause] = useState(() => new ThumbnailPause());
  useEffect(() => onWsMessage(msg => {
    if (msg.type !== 'trim_progress' || !msg.job_id || !Number.isFinite(msg.progress)) return;
    const id = msg.job_id;
    setTrimJobs(jobs => jobs[id] ? {...jobs, [id]: {...jobs[id], progress: Math.max(0, Math.min(1, msg.progress)), phase: msg.phase, encoder: msg.encoder}} : jobs);
  }), []);

  const viewerClip = clips.find(c => c.slug === viewerSlug) ?? null;
  const trimClip = clips.find(c => c.slug === trimSlug) ?? null;
  const shareClip = clips.find(c => c.slug === shareSlug) ?? null;
  useLayoutEffect(() => {
    thumbnailPause.setPaused(viewerClip !== null || trimClip !== null);
  }, [thumbnailPause, viewerClip !== null, trimClip !== null]);
  useEffect(() => () => thumbnailPause.dispose(), [thumbnailPause]);
  const playableClips = useMemo(() => clips.filter(c => !pendingTrims[c.slug]), [clips, pendingTrims]);

  const openViewer = useCallback((slug: string) => {
    if (pendingTrims[slug]) return;
    // Card previews keep decoding behind the scrim otherwise, and they are
    // muted, so nothing on screen would explain the extra load.
    stopHoverPreview();
    setViewerSlug(slug);
  }, [pendingTrims]);

  // Prioritize the selected clip if its library metadata is still cold.
  useEffect(() => {
    if (!viewerSlug || !viewerClip?.metadata_pending) return;
    let live = true;
    void api.clipInfo(viewerSlug).then(clip => {
      if (live) dispatch({type: 'ws', msg: {type: 'clip_saved', clip}});
    }).catch(err => console.debug('Reading clip details failed', err));
    return () => {live = false;};
  }, [viewerSlug, viewerClip?.metadata_pending, dispatch]);

  const openTrim = useCallback((slug: string) => {if (!pendingTrims[slug]) {stopHoverPreview(); setTrimSlug(slug);}}, [pendingTrims]);

  // Highlights belong to the clip on screen, so they reload whenever it does.
  useEffect(() => {
    if (!viewerSlug) {
      setHighlights([]);
      return;
    }
    let cancelled = false;
    void api
      .highlights(viewerSlug)
      .then(list => !cancelled && setHighlights(list))
      .catch(err => {
        console.debug('Loading highlights failed', err);
        if (!cancelled) setHighlights([]);
      });
    return () => {
      cancelled = true;
    };
  }, [viewerSlug]);

  // A rename in flight. The daemon broadcasts clip_deleted for the old slug
  // the moment the file moves, which reaches the effect below well before the
  // response carrying the new slug gets back here. Without this the viewer
  // closes on the user mid-rename and there is nothing left to redirect (#170).
  const renamingFrom = useRef<string | null>(null);

  // A clip deleted underneath the viewer, from anywhere, closes it.
  useEffect(() => {
    const gone = (slug: string) => slug !== renamingFrom.current && !clips.some(c => c.slug === slug);
    if (viewerSlug && gone(viewerSlug)) setViewerSlug(null);
    if (trimSlug && gone(trimSlug)) setTrimSlug(null);
    if (shareSlug && gone(shareSlug)) setShareSlug(null);
  }, [clips, viewerSlug, trimSlug, shareSlug]);

  const renameClip = useRenameClip();
  const rename = useCallback(
    (clip: Clip, name: string) => {
      renamingFrom.current = clip.slug;
      void renameClip(clip, name)
        .then(updated => {
          if (!updated?.slug) return;
          setViewerSlug(current => (current === clip.slug ? updated.slug : current));
          setTrimSlug(current => (current === clip.slug ? updated.slug : current));
          setShareSlug(current => (current === clip.slug ? updated.slug : current));
        })
        .finally(() => {
          renamingFrom.current = null;
        });
    },
    [renameClip],
  );

  const fail = useCallback(
    (title: string) => (err: Error) =>
      notify({kind: 'error', title, detail: err.message, tone: 'error', holdMs: 7000}),
    [notify],
  );

  const say = useCallback(
    (title: string, detail?: string, tone: 'accent' | 'error' = 'accent') =>
      notify({
        kind: tone === 'error' ? 'error' : 'info',
        title,
        detail,
        tone,
        holdMs: tone === 'error' ? 7000 : 3500,
      }),
    [notify],
  );

  const replaceTrim = useCallback((clip: Clip, start: number, end: number, name: string | null, preview: string | null) => {
    const jobId = newTrimJobId();
    // If WebKit cannot draw the selected frame into a canvas, request that
    // exact frame from the daemon rather than showing the original thumbnail.
    const revision = new URL(clip.video_url, window.location.href).searchParams.get('v');
    const fallback = revision ? `/tf/${encodeURIComponent(clip.slug)}?at=${encodeURIComponent(String(start))}&v=${encodeURIComponent(revision)}` : null;
    setPendingTrims(jobs => ({...jobs, [clip.slug]: {duration: end - start, name: name || clipTitle(clip), preview: preview ?? fallback}}));
    setTrimJobs(jobs => ({...jobs, [jobId]: {name: clipTitle(clip), progress: null, phase: 'queued'}}));
    setTrimSlug(null);
    setViewerSlug(null);
    void api.trimClip(clip.slug, start, end, false, jobId).then(async () => {
      // Keep the card unavailable until the requested rename has completed as
      // well, so the subsequent refresh cannot race the rename operation.
      const renamed = name && name !== clipTitle(clip) ? await rename(clip, name) : null;
      say(t('trim.saved'), renamed ? clipTitle(renamed) : clipTitle(clip));
      await refreshClips().catch(err => console.debug('Refreshing clips after trim failed', err));
    }).catch((err: Error) => say(t('trim.errTrim'), err.message || t('trim.failed'), 'error'))
      .finally(() => {
        setTrimJobs(jobs => {const next = {...jobs}; delete next[jobId]; return next;});
        setPendingTrims(jobs => {const next = {...jobs}; delete next[clip.slug]; return next;});
      });
  }, [rename, say, refreshClips]);

  const reveal = useCallback(
    (clip: Clip) => void api.revealClip(clip.slug).catch(fail(t('viewer.errReveal'))),
    [fail],
  );

  const openExternally = useCallback(
    (clip: Clip) => void api.openClip(clip.slug).catch(fail(t('viewer.errSystemPlayer'))),
    [fail],
  );

  const discordFile = Boolean(state.config?.sharing?.share_discord_file);
  const share = useCallback(
    (clip: Clip) => void runShare(clip, discordFile, notify, setManualCopy),
    [discordFile, notify],
  );
  const shareMenu = useCallback((clip: Clip) => {stopHoverPreview(); setShareSlug(clip.slug);}, []);

  const copyLink = useCallback(
    (clip: Clip) => void copyShareLink(clip, notify, setManualCopy),
    [notify],
  );

  const copyDiscordFile = useCallback(
    (clip: Clip) =>
      void api
        .copyClipFile(clip.slug, {discord: true})
        .then(() => say(t('card.discordCopied'), t('card.discordCopiedDetail')))
        .catch(fail(t('card.errCopyVideo'))),
    [fail, say],
  );

  const value = useMemo<Playback>(
    () => ({openViewer, openTrim, openShare: setShareSlug}),
    [openViewer, openTrim],
  );

  return (
    <PlaybackContext.Provider value={value}><PendingTrimsContext.Provider value={pendingTrims}><ThumbnailPauseContext.Provider value={thumbnailPause}>
      {children}

      <div className="trim-jobs" aria-live="polite">
        {Object.entries(trimJobs).map(([jobId, job]) => (
          <div className="trim-job" key={jobId} role="status">
            <span>{job.name} · {job.phase === 'queued' ? t('trim.queued') : job.phase === 'uploading' ? t('trim.uploading') : job.encoder ? t('trim.encodingProgress', {encoder: job.encoder}) : t('trim.saving')}{job.phase !== 'queued' && job.progress !== null ? ` · ${Math.floor(job.progress * 100)}%` : ''}</span>
            <progress max={1} value={job.phase === 'queued' ? undefined : job.progress ?? undefined} />
          </div>
        ))}
      </div>

      <Viewer
        clip={viewerClip}
        clips={playableClips}
        highlights={highlights}
        onHighlightsChange={setHighlights}
        onSelect={setViewerSlug}
        onClose={() => setViewerSlug(null)}
        onAudioSettings={() => { setViewerSlug(null); dispatch({type: 'setView', view: 'settings', settingsTarget: 'audio'}); }}
        onClipUpdated={clip => dispatch({type: 'ws', msg: {type: 'clip_saved', clip}})}
        onTrim={clip => openTrim(clip.slug)}
        trimOpen={trimSlug !== null}
        onRename={rename}
        onShare={share}
        onShareMenu={shareMenu}
        shareLabel={shareButtonLabel(discordFile)}
        onReveal={reveal}
        onOpenExternally={openExternally}
        onDelete={setConfirmDelete}
        notify={say}
      />

      <ShareModal
        clip={shareClip}
        onClose={() => setShareSlug(null)}
        onCopyLink={copyLink}
        onCopyFile={copyDiscordFile}
      />

      <TrimModal
        clip={trimClip}
        highlights={trimSlug && trimSlug === viewerSlug ? highlights : []}
        onClose={() => setTrimSlug(null)}
        onSaved={refreshClips}
        notify={say}
        onRename={rename}
        onReveal={reveal}
        onOpenExternally={openExternally}
        onReplace={replaceTrim}
      />

      <Modal
        open={confirmDelete !== null}
        title={t('viewer.confirmDeleteTitle')}
        onClose={() => setConfirmDelete(null)}
        footer={
          <>
            <button type="button" className="btn btn-quiet" onClick={() => setConfirmDelete(null)}>
              {t('common.keepIt')}
            </button>
            <button
              type="button"
              className="btn btn-danger-solid"
              onClick={() => {
                const clip = confirmDelete;
                setConfirmDelete(null);
                if (!clip) return;
                setViewerSlug(null);
                void deleteClip(clip.slug)
                  .then(() => say(t('viewer.clipDeleted')))
                  .catch(fail(t('viewer.errDelete')));
              }}>
              {t('common.delete')}
            </button>
          </>
        }>
        <p>
          {t('viewer.confirmDeleteBody', {
            name: confirmDelete ? clipTitle(confirmDelete) : '',
          })}
        </p>
      </Modal>

      <Modal open={manualCopy !== null} title={t('viewer.copyLinkTitle')} onClose={() => setManualCopy(null)}>
        <p>{t('viewer.copyLinkBody')}</p>
        <textarea className="manual-copy" readOnly value={manualCopy ?? ''} rows={3} />
      </Modal>
    </ThumbnailPauseContext.Provider></PendingTrimsContext.Provider></PlaybackContext.Provider>
  );
}

export function usePendingTrim(slug: string): PendingTrims[string] | undefined {
  return useContext(PendingTrimsContext)?.[slug];
}

export function useThumbnailPause(): ThumbnailPause {
  const pause = useContext(ThumbnailPauseContext);
  if (!pause) throw new Error('useThumbnailPause was called outside the provider');
  return pause;
}

export function usePlayback(): Playback {
  const playback = useContext(PlaybackContext);
  if (!playback) throw new Error('usePlayback was called outside the provider');
  return playback;
}

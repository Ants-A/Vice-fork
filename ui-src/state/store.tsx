import {applyPlaylistGames} from '../lib/playlistGames';
import {clearListError, listErrorMessage, loadInitialState, retryFailedLists, type ListKind} from '../lib/startup';
import {ListSnapshots, retainUnchanged} from '../lib/listSnapshots';
import {PendingDeletes} from '../lib/pendingDeletes';
import {stopHoverPreview} from '../lib/hoverPreview';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useState,
  useRef,
  type ReactNode,
} from 'react';

import {api} from '../lib/api';
import {connectWs} from '../lib/ws';
import {formatDuration, hotkeyLabel} from '../lib/format';
import {H264_SUPPORTED, WEBM_SUPPORTED} from '../lib/env';
import {ACCENT_NAMES, DEFAULT_ACCENT} from '../theme/accents';
import type {AccentChoice} from '../theme/viceTheme';
import {clipTitle, imageSlug, imageTitle, type KeyOverlayState} from '../lib/types';
import type {
  Clip,
  Config,
  GsrInstall,
  Image,
  Playlist,
  Status,
  UpdateInfo,
  ViewName,
  WsMessage,
} from '../lib/types';
import {t} from '../lib/i18n';

/**
 * What the status island is showing. `ambient` is the standing state of the
 * recorder; `event` is a transient that takes over for a few seconds and then
 * hands back. Keeping them separate is what lets a clip-saved notice appear
 * without losing track of the fact that a session is still running.
 */
export type IslandTone = 'neutral' | 'accent' | 'live' | 'error';

export interface IslandEvent {
  id: number;
  kind: 'saving' | 'saved' | 'error' | 'info';
  title: string;
  detail?: string;
  tone: IslandTone;
  /** How long it holds the island before the ambient state returns. */
  holdMs: number;
}

export const CUSTOM_ACCENT_KEY = 'vice-custom-accent';

export type BannerId = 'recorder' | 'cpu' | 'codec-gpu' | 'codec-h264';

interface State {
  ready: boolean;
  loadError: string | null;
  listErrors: Partial<Record<ListKind, string>>;
  config: Config | null;
  clips: Clip[];
  images: Image[];
  playlists: Playlist[];
  /** Distinguish an authoritative empty list from startup before playlists load. */
  playlistsKnown: boolean;
  status: Status;
  tunnelUrl: string | null;
  update: UpdateInfo | null;
  /** Slugs that arrived this session, for the "new" treatment in the grid. */
  recentNew: string[];
  view: ViewName;
  settingsTarget: 'audio' | null;
  currentPlaylistId: string | null;
  searchQuery: string;
  accent: AccentChoice;
  /** The seed for a custom accent, as #rrggbb. Null when none is saved. */
  customAccent: string | null;
  event: IslandEvent | null;
  sessionStartedAt: number | null;
  dismissed: BannerId[];
  /** Bumped whenever the editor should reload its project from the daemon. */
  editorProjectRevision: number;
  gsrInstall: GsrInstall | null;
}

const INITIAL_STATUS: Status = {
  running: false,
  version: '',
  clips: 0,
  local_url: '',
  public_url: null,
  base_url: '',
  public_is_tunnel: false,
  recording: false,
  backend: 'auto',
  session_active: false,
  hotkeys_available: true,
  ready: true,
  recorder_error: null,
  cpu_fallback: false,
  codec_fallback: false,
};

const initialState: State = {
  ready: false,
  loadError: null,
  listErrors: {},
  config: null,
  clips: [],
  images: [],
  playlists: [],
  playlistsKnown: false,
  status: INITIAL_STATUS,
  tunnelUrl: null,
  update: null,
  recentNew: [],
  view: 'home',
  settingsTarget: null,
  currentPlaylistId: null,
  searchQuery: '',
  accent: DEFAULT_ACCENT,
  customAccent: null,
  event: null,
  sessionStartedAt: null,
  dismissed: [],
  editorProjectRevision: 0,
  gsrInstall: null,
};

type Action =
  | {
      type: 'loaded';
      config: Config;
      clips: Clip[] | null;
      images: Image[] | null;
      playlists: Playlist[] | null;
      status: Status;
    }
  | {type: 'loadFailed'; error: string}
  | {type: 'listFailed'; kind: ListKind; error: string}
  | {type: 'listRecovered'; kind: ListKind}
  | {type: 'ws'; msg: WsMessage}
  | {type: 'setView'; view: ViewName; playlistId?: string | null; settingsTarget?: 'audio'}
  | {type: 'setSearch'; query: string}
  | {type: 'setAccent'; accent: AccentChoice; custom?: string | null}
  | {type: 'setConfig'; config: Config}
  | {type: 'mergeConfig'; patch: Record<string, Record<string, unknown>>}
  | {type: 'setClips'; clips: Clip[]}
  | {type: 'setImages'; images: Image[]}
  | {type: 'setPlaylists'; playlists: Playlist[]}
  | {
      type: 'libraryReloaded';
      clips: Clip[] | null;
      images: Image[] | null;
      playlists: Playlist[] | null;
      status: Status;
    }
  | {type: 'event'; event: Omit<IslandEvent, 'id'>}
  | {type: 'clearEvent'; id: number}
  | {type: 'dismiss'; banner: BannerId}
  | {type: 'clearUpdate'}
  | {type: 'gsrInstall'; value: GsrInstall | null};

let eventSeq = 0;

function withEvent(state: State, event: Omit<IslandEvent, 'id'>): State {
  return {...state, event: {...event, id: ++eventSeq}};
}

function reduce(state: State, action: Action): State {
  const next = reduceState(state, action);
  if (!next.playlistsKnown || (next.clips === state.clips && next.images === state.images &&
      next.playlists === state.playlists && next.playlistsKnown === state.playlistsKnown)) return next;
  const clips = applyPlaylistGames(next.clips, next.playlists);
  const images = applyPlaylistGames(next.images, next.playlists, true);
  return clips === next.clips && images === next.images ? next : {...next, clips, images};
}

function reduceState(state: State, action: Action): State {
  switch (action.type) {
    case 'loaded':
      return {
        ...state,
        ready: true,
        loadError: null,
        config: action.config,
        clips: action.clips ?? state.clips,
        images: action.images ?? state.images,
        playlists: action.playlists ?? state.playlists,
        playlistsKnown: action.playlists !== null || state.playlistsKnown,
        status: action.status,
        tunnelUrl: action.status.public_url ?? null,
        update: action.status.update ?? null,
        sessionStartedAt: action.status.session_active ? Date.now() : null,
      };

    case 'loadFailed':
      // Still mark ready: a window stuck on the boot cover cannot tell anyone
      // what went wrong, which is the failure mode #156 was about.
      return {...state, ready: true, loadError: action.error};

    case 'listFailed':
      return {...state, listErrors: {...state.listErrors, [action.kind]: action.error}};
    case 'listRecovered': {
      const listErrors = clearListError(state.listErrors, action.kind);
      return listErrors === state.listErrors ? state : {...state, listErrors};
    }

    case 'setView':
      return {
        ...state,
        view: action.view,
        settingsTarget: action.view === 'settings' ? action.settingsTarget ?? null : null,
        currentPlaylistId:
          action.playlistId !== undefined ? action.playlistId : action.view === 'clips' ? state.currentPlaylistId : null,
      };

    case 'setSearch':
      return {...state, searchQuery: action.query};

    case 'setAccent':
      return {
        ...state,
        accent: action.accent,
        // A new seed only arrives with a custom pick; switching back to a
        // named swatch keeps the last custom colour so returning to it does
        // not mean picking it again.
        customAccent: action.custom !== undefined ? action.custom : state.customAccent,
      };

    case 'setConfig':
      return {...state, config: action.config};

    case 'mergeConfig': {
      if (!state.config) return state;
      const config = {...state.config} as unknown as Record<string, Record<string, unknown>>;
      for (const [section, values] of Object.entries(action.patch)) {
        config[section] = {...(config[section] ?? {}), ...values};
      }
      return {...state, config: config as unknown as Config};
    }

    case 'setClips':
      {
        const clips = retainUnchanged(state.clips, action.clips);
        const next = reduceState(state, {type: 'listRecovered', kind: 'clips'});
        return clips === state.clips ? next : {...next, clips};
      }

    case 'setImages':
      return {...reduceState(state, {type: 'listRecovered', kind: 'images'}), images: action.images};

    case 'setPlaylists':
      return {...reduceState(state, {type: 'listRecovered', kind: 'playlists'}), playlists: action.playlists, playlistsKnown: true};

    case 'libraryReloaded':
      return {
        ...state,
        clips: action.clips ? retainUnchanged(state.clips, action.clips) : state.clips,
        images: action.images ?? state.images,
        playlists: action.playlists ?? state.playlists,
        playlistsKnown: action.playlists !== null || state.playlistsKnown,
        status: action.status,
        tunnelUrl: action.status.public_url ?? state.tunnelUrl,
        update: action.status.update ?? state.update,
      };

    case 'event':
      return withEvent(state, action.event);

    case 'clearEvent':
      return state.event?.id === action.id ? {...state, event: null} : state;

    case 'dismiss':
      return state.dismissed.includes(action.banner)
        ? state
        : {...state, dismissed: [...state.dismissed, action.banner]};

    case 'clearUpdate':
      return {...state, update: null};

    case 'gsrInstall':
      return {...state, gsrInstall: action.value};

    case 'ws':
      return reduceWs(state, action.msg);

    default:
      return state;
  }
}

function reduceWs(state: State, msg: WsMessage): State {
  switch (msg.type) {
    case 'clip_saved': {
      const existing = state.clips.some(c => c.slug === msg.clip.slug);
      const clips = existing
        ? state.clips.map(c => (c.slug === msg.clip.slug ? {...c, ...msg.clip} : c))
        : [msg.clip, ...state.clips];
      const next = {
        ...state,
        clips,
        recentNew: existing ? state.recentNew : [...state.recentNew, msg.clip.slug],
      };
      // An update to a clip already on screen is not news; a new one is.
      return existing
        ? next
        : withEvent(next, {
            kind: 'saved',
            title: t('events.clipSaved'),
            detail: [clipTitle(msg.clip), msg.clip.game].filter(Boolean).join(' · '),
            tone: 'accent',
            holdMs: 4000,
          });
    }

    case 'clip_deleted':
      return {
        ...state,
        clips: state.clips.filter(c => c.slug !== msg.slug),
        recentNew: state.recentNew.filter(s => s !== msg.slug),
      };

    case 'image_saved': {
      const existing = state.images.some(i => i.slug === msg.image.slug);
      const images = existing
        ? state.images.map(i => (i.slug === msg.image.slug ? {...i, ...msg.image} : i))
        : [msg.image, ...state.images];
      const next = {...state, images};
      // An annotation or a rename updates a picture already on screen. Only a
      // genuinely new one is worth taking the island over.
      return existing
        ? next
        : withEvent(next, {
            kind: 'saved',
            title: t('events.imageSaved'),
            detail: [imageTitle(msg.image), msg.image.game].filter(Boolean).join(' · '),
            tone: 'accent',
            holdMs: 4000,
          });
    }

    case 'image_deleted':
      return {...state, images: state.images.filter(i => i.slug !== msg.slug)};

    case 'image_error':
      return withEvent(state, {
        kind: 'error',
        title: t('events.errScreenshot'),
        detail: msg.error || undefined,
        tone: 'error',
        holdMs: 9000,
      });

    case 'image_copy_failed':
      // The picture saved, so this is a warning rather than a failure. Worth
      // saying: the user is about to paste and would get whatever was there.
      return withEvent(state, {
        kind: 'info',
        title: t('events.screenshotNotCopied'),
        detail: msg.error || undefined,
        tone: 'neutral',
        holdMs: 6000,
      });

    case 'playlists_changed':
      return {...state, playlists: msg.playlists ?? [], playlistsKnown: true};

    // Handled in the socket listener: it refetches the lists rather than
    // trusting a delta, because a late-mounted drive can bring hundreds of
    // clips, images and playlists at once.
    case 'library_recovered':
    case 'library_changed':
      return state;

    case 'clip_saving':
      return withEvent(state, {
        kind: 'saving',
        title: t('events.savingClip'),
        tone: 'neutral',
        // Long buffers on slow disks take a while, and clip_saved supersedes
        // this anyway, so it is allowed to sit there.
        holdMs: 30000,
      });

    case 'clip_error':
      return withEvent(state, {
        kind: 'error',
        title: t('events.errSaveClip'),
        detail: msg.error || t('events.recorderSilent'),
        tone: 'error',
        holdMs: 9000,
      });

    case 'status': {
      const {type: _ignored, ...partial} = msg;
      // Merge first, then read. A status broadcast may carry only the fields
      // that changed, and deciding from the partial would stop the session
      // clock every time one arrived without session_active in it.
      const merged = {...state.status, ...partial};
      return {
        ...state,
        status: merged,
        sessionStartedAt: merged.session_active ? state.sessionStartedAt ?? Date.now() : null,
        update: partial.update ?? state.update,
      };
    }

    case 'gsr_install': {
      const {type: _ignored, ...progress} = msg;
      return {...state, gsrInstall: progress as GsrInstall};
    }

    case 'key_overlay': {
      const {type: _ignored, ...overlay} = msg;
      return {...state, status: {...state.status, key_overlay: overlay as KeyOverlayState}};
    }

    case 'tunnel_url':
      return withEvent(
        {...state, tunnelUrl: msg.url},
        {kind: 'info', title: t('events.publicLinkReady'), detail: msg.url, tone: 'accent', holdMs: 6000},
      );

    case 'tunnel_error':
      return withEvent(
        {...state, tunnelUrl: null},
        {
          kind: 'error',
          title: t('events.noPublicLink'),
          detail: msg.error || t('events.tunnelUnavailable'),
          tone: 'error',
          holdMs: 9000,
        },
      );

    case 'share_links_changed':
      return {
        ...state,
        clips: state.clips.map(clip => {
          const shareUrl = msg.links[clip.slug];
          return shareUrl === undefined
            ? clip
            : {...clip, share_url: shareUrl, share_is_public: msg.share_is_public};
        }),
      };

    case 'session_start':
      return withEvent(
        {
          ...state,
          status: {...state.status, recording: true, session_active: true},
          sessionStartedAt: Date.now(),
        },
        {
          kind: 'info',
          title: t('events.sessionRecording'),
          detail: t('events.doubleTapToStop'),
          tone: 'live',
          holdMs: 5000,
        },
      );

    case 'session_stop':
      return withEvent(
        {...state, status: {...state.status, session_active: false}, sessionStartedAt: null},
        {kind: 'saved', title: t('events.sessionSaved'), tone: 'accent', holdMs: 4000},
      );

    case 'session_highlight':
      return withEvent(state, {
        kind: 'info',
        title: t('events.highlightMarked'),
        detail: typeof msg.time === 'number' ? formatDuration(msg.time) : undefined,
        tone: 'accent',
        holdMs: 3000,
      });

    case 'update_available': {
      const {type: _ignored, ...info} = msg;
      return {...state, update: info};
    }

    case 'editor_project_changed':
      return {...state, editorProjectRevision: state.editorProjectRevision + 1};

    case 'daemon_upgrading':
      // The socket drops a moment after this and retries every 3 seconds, so
      // the window comes back on its own. Saying so is what stops the gap
      // reading as a crash.
      return withEvent(state, {
        kind: 'info',
        title: t('events.updating', {version: msg.version ?? ''}),
        detail: t('events.updatingDetail'),
        tone: 'accent',
        holdMs: 12000,
      });

    // Export progress belongs to the editor, which subscribes separately.
    case 'export_progress':
    case 'export_done':
    case 'export_error':
      return state;

    default:
      return state;
  }
}

interface Store {
  state: State;
  dispatch: React.Dispatch<Action>;
  /** Clips filtered by the sidebar search and the open playlist. */
  visibleClips: Clip[];
  visibleImages: Image[];
  hotkey: string;
  refreshClips: () => Promise<void>;
  deleteClip: (slug: string) => Promise<void>;
  deleteImage: (slug: string) => Promise<void>;
  refreshImages: () => Promise<void>;
  refreshPlaylists: () => Promise<void>;
  notify: (event: Omit<IslandEvent, 'id'>) => void;
  saveConfig: (
    patch: Record<string, Record<string, unknown>>,
  ) => Promise<{applied?: boolean; warning?: string; restart_required?: boolean}>;
}

const StoreContext = createContext<Store | null>(null);
const StoreActionsContext = createContext<Pick<Store, 'dispatch' | 'notify'> | null>(null);

export function StoreProvider({children}: {children: ReactNode}) {
  const [state, dispatch] = useReducer(reduce, initialState);
  const [pendingDeletes, setPendingDeletes] = useState<ReadonlySet<string>>(new Set());
  const deletions = useRef<PendingDeletes | null>(null);
  if (!deletions.current) deletions.current = new PendingDeletes(setPendingDeletes);
  const visibleState = useMemo(() => ({
    ...state,
    loadError: state.loadError || listErrorMessage(state.listErrors),
    clips: pendingDeletes.size ? state.clips.filter(clip => !pendingDeletes.has(`clip:${clip.slug}`)) : state.clips,
    images: pendingDeletes.size ? state.images.filter(image => !pendingDeletes.has(`image:${image.slug}`)) : state.images,
  }), [state, pendingDeletes]);


  const clipSnapshots = useRef(new ListSnapshots<Clip>());
  const imageSnapshots = useRef(new ListSnapshots<Image>());
  const playlistEvents = useRef(0);
  const loadClips = useCallback(async () => {
    const mark = clipSnapshots.current.begin();
    try {return clipSnapshots.current.finish(mark, await api.clips());}
    catch (error) {clipSnapshots.current.finish(mark, null); throw error;}
  }, []);
  const loadImages = useCallback(async () => {
    const mark = imageSnapshots.current.begin();
    try {return imageSnapshots.current.finish(mark, await api.images());}
    catch (error) {imageSnapshots.current.finish(mark, null); throw error;}
  }, []);
  const loadPlaylists = useCallback(async () => {
    const seen = playlistEvents.current;
    const list = await api.playlists();
    return seen === playlistEvents.current ? list : null;
  }, []);

  // First load. Everything the shell needs before it can show a screen.
  useEffect(() => {
    let cancelled = false;
    void loadInitialState({
      config: api.getConfig, status: api.status,
      clips: loadClips, images: loadImages, playlists: loadPlaylists,
      onReady: (config, status) => {
        if (!cancelled) dispatch({type: 'loaded', config, status, clips: null, images: null, playlists: null});
      },
      onList: (kind, list) => {
        if (cancelled) return;
        if (kind === 'clips') dispatch({type: 'setClips', clips: list as Clip[]});
        else if (kind === 'images') dispatch({type: 'setImages', images: list as Image[]});
        else dispatch({type: 'setPlaylists', playlists: list as Playlist[]});
      },
      onError: (kind, error) => {
        if (cancelled) return;
        if (kind === 'shell') dispatch({type: 'loadFailed', error: error.message});
        else dispatch({type: 'listFailed', kind, error: error.message || String(error)});
      },
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Retry only failed startup lists, regardless of the other lists' contents.
  const useListRetry = (kind: ListKind, failed: boolean) => useEffect(() => {
    if (!failed) return;
    let cancelled = false;
    let timer: number;
    const retry = async () => {
      await retryFailedLists<Clip | Image | Playlist>([kind], {
        clips: loadClips, images: loadImages, playlists: loadPlaylists,
        onList: (kind, list) => {
          if (cancelled) return;
          if (kind === 'clips') dispatch({type: 'setClips', clips: list as Clip[]});
          else if (kind === 'images') dispatch({type: 'setImages', images: list as Image[]});
          else dispatch({type: 'setPlaylists', playlists: list as Playlist[]});
        },
        onError: () => {}, // Keep the original error visible until recovery.
      });
      if (!cancelled) timer = window.setTimeout(retry, 10000);
    };
    timer = window.setTimeout(retry, 10000);
    return () => {cancelled = true; window.clearTimeout(timer);};
  }, [kind, failed, loadClips, loadImages, loadPlaylists]);
  useListRetry('clips', !!state.listErrors.clips);
  useListRetry('images', !!state.listErrors.images);
  useListRetry('playlists', !!state.listErrors.playlists);

  // The accent is a per-install preference, not a synced setting.
  useEffect(() => {
    let custom: string | null = null;
    try {
      const raw = localStorage.getItem(CUSTOM_ACCENT_KEY);
      custom = raw && /^#[0-9a-f]{6}$/i.test(raw) ? raw.toLowerCase() : null;
    } catch (err) {
      console.debug('Reading the custom accent failed', err);
    }
    const saved = localStorage.getItem('vice-theme');
    const named = saved && (ACCENT_NAMES as string[]).includes(saved);
    // A saved 'custom' with no seed behind it is not a usable accent, so it
    // falls back rather than opening the window in a half-applied theme.
    if (named || (saved === 'custom' && custom) || (saved === 'matugen' && custom)) {
      dispatch({type: 'setAccent', accent: saved === 'matugen' ? 'custom' : saved as AccentChoice, custom});
    } else if (custom) {
      dispatch({type: 'setAccent', accent: DEFAULT_ACCENT, custom});
    }
  }, []);

  // Bumped by every picture event, so a list fetched before one can tell it is
  // out of date. Listing probes every file and takes about a second on a real
  // library, long enough to delete a picture while a stale copy is in flight.
  useEffect(() => connectWs(msg => {
    if (msg.type === 'clip_saved') clipSnapshots.current.observe(msg.clip.slug, msg.clip);
    if (msg.type === 'clip_deleted') clipSnapshots.current.observe(msg.slug, null);
    if (msg.type === 'image_saved') imageSnapshots.current.observe(msg.image.slug, msg.image);
    if (msg.type === 'image_deleted') imageSnapshots.current.observe(msg.slug, null);
    if (msg.type === 'playlists_changed') playlistEvents.current++;
    // The daemon changed the config itself (the overlay was dragged, or its
    // key toggled it), so the copy here is stale.
    if (msg.type === 'config_changed') {
      void api
        .getConfig()
        .then(config => dispatch({type: 'setConfig', config}))
        .catch(err => console.debug('Reloading the config failed', err));
    }
    if (msg.type === 'library_recovered' || msg.type === 'library_changed') {
      // The clip drive mounted after the window opened. Fetch the lists the
      // daemon just discovered; the alternative was an empty gallery until
      // the app was restarted.
      void Promise.all([loadClips(), loadImages(), loadPlaylists(), api.status()])
        .then(([clips, images, playlists, status]) =>
          dispatch({type: 'libraryReloaded', clips, images, playlists, status}),
        )
        .catch(err => console.debug('Reloading the clip library failed', err));
    }
    dispatch({type: 'ws', msg});
  }), []);

  // A WebSocket can miss the one recovery broadcast if the drive mounts while
  // the daemon is restarting. An empty gallery is cheap to re-check, and this
  // stops it staying empty forever in that case.
  useEffect(() => {
    if (!state.ready || state.clips.length > 0) return;
    const timer = window.setInterval(() => {
      void Promise.all([loadClips(), loadImages(), loadPlaylists(), api.status()])
        .then(([clips, images, playlists, status]) => {
          if (clips?.length) {
            dispatch({type: 'libraryReloaded', clips, images, playlists, status});
          }
        })
        .catch(err => console.debug('Checking for recovered clips failed', err));
    }, 10000);
    return () => window.clearInterval(timer);
  }, [state.ready, state.clips.length]);

  // Migrate favorites saved by older versions only after the corresponding file
  // has been loaded. Leave failed or unavailable entries for a later retry.
  const migratingFavorites = useRef(new Set<string>());
  useEffect(() => {
    if (!state.ready) return;
    let legacy: {clips?: unknown; images?: unknown};
    try { legacy = JSON.parse(localStorage.getItem('vice-favorites') || '{}'); }
    catch { return; }
    for (const kind of ['clips', 'images'] as const) {
      const saved = legacy[kind];
      if (!Array.isArray(saved)) continue;
      for (const item of state[kind]) {
        const key = `${kind}:${item.slug}`;
        if (!saved.includes(item.slug) || item.favorite == null || migratingFavorites.current.has(key)) continue;
        migratingFavorites.current.add(key);
        void (item.favorite ? Promise.resolve(item) : api.setFavorite(kind, item.slug, true))
          .then(updated => {
            if (kind === 'clips') dispatch({type: 'ws', msg: {type: 'clip_saved', clip: updated as Clip}});
            else dispatch({type: 'ws', msg: {type: 'image_saved', image: updated as Image}});
            try {
              const latest = JSON.parse(localStorage.getItem('vice-favorites') || '{}');
              if (Array.isArray(latest[kind])) latest[kind] = latest[kind].filter((slug: unknown) => slug !== item.slug);
              localStorage.setItem('vice-favorites', JSON.stringify(latest));
            } catch (err) { console.error('Could not finish favorite migration', err); }
          })
          .catch(err => {
            console.error('Could not migrate favorite', err);
            dispatch({type: 'event', event: {kind: 'error', title: t('favorites.saveFailed'),
              detail: (err as Error).message, tone: 'error', holdMs: 7000}});
          });
      }
    }
  }, [state.ready, state.clips, state.images]);

  // Recover metadata updates even when hydration finishes before the socket opens.
  const metadataPending = state.clips.some(clip => clip.metadata_pending || (clip.duration === null && !clip.unreadable));
  useEffect(() => {
    if (!state.ready || !metadataPending) return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      try {
        const clips = await loadClips();
        if (!cancelled && clips) dispatch({type: 'setClips', clips});
      } catch (err) {console.debug('Refreshing clip details failed', err);}
      if (!cancelled) timer = window.setTimeout(poll, 5000);
    };
    timer = window.setTimeout(poll, 1500);
    return () => {cancelled = true; window.clearTimeout(timer);};
  }, [state.ready, metadataPending]);

  // Transient island events expire on their own.
  useEffect(() => {
    if (!state.event) return;
    const {id, holdMs} = state.event;
    const timer = window.setTimeout(() => dispatch({type: 'clearEvent', id}), holdMs);
    return () => window.clearTimeout(timer);
  }, [state.event]);

  // Say it once, on the machines where it is true: clips will never play here.
  useEffect(() => {
    if (state.ready && !H264_SUPPORTED && !WEBM_SUPPORTED) {
      dispatch({
        type: 'event',
        event: {
          kind: 'error',
          title: t('events.cannotPlay'),
          detail: t('events.noH264'),
          tone: 'error',
          holdMs: 10000,
        },
      });
    }
  }, [state.ready]);

  const refreshClips = useCallback(async () => {
    const clips = await loadClips();
    if (clips) dispatch({type: 'setClips', clips});
  }, [loadClips]);

  const refreshImages = useCallback(async () => {
    const images = await loadImages();
    if (images) dispatch({type: 'setImages', images});
  }, [loadImages]);

  const refreshPlaylists = useCallback(async () => {
    const playlists = await loadPlaylists();
    if (playlists) dispatch({type: 'setPlaylists', playlists});
  }, [loadPlaylists]);

  const deleteClip = useCallback((slug: string) => {
    stopHoverPreview();
    return deletions.current!.run(`clip:${slug}`, () => api.deleteClip(slug), () => {
      clipSnapshots.current.observe(slug, null);
      dispatch({type: 'ws', msg: {type: 'clip_deleted', slug}});
    });
  }, []);

  const deleteImage = useCallback((slug: string) =>
    deletions.current!.run(`image:${slug}`, () => api.deleteImage(slug), () => {
      imageSnapshots.current.observe(slug, null);
      dispatch({type: 'ws', msg: {type: 'image_deleted', slug}});
    }), []);

  const notify = useCallback((event: Omit<IslandEvent, 'id'>) => {
    dispatch({type: 'event', event});
  }, []);

  /**
   * Persist a partial config and merge it locally.
   *
   * The daemon answers with a result rather than the new config, so the patch
   * we sent is what gets merged, matching what the old UI did. Throws on
   * failure so callers can revert their own control.
   */
  const saveConfig = useCallback(
    async (patch: Record<string, Record<string, unknown>>) => {
      const result = await api.saveConfig(patch);
      if (result.ok === false) throw new Error(result.error || t('events.notSaved'));
      dispatch({type: 'mergeConfig', patch});
      return result;
    },
    [],
  );

  const visibleClips = useMemo(() => {
    const query = state.searchQuery.trim().toLowerCase();
    const playlist = state.currentPlaylistId
      ? state.playlists.find(p => p.id === state.currentPlaylistId)
      : null;
    let list = visibleState.clips;
    if (playlist) {
      const members = new Set(playlist.clip_slugs ?? []);
      list = list.filter(c => members.has(c.slug));
    }
    if (query) {
      list = list.filter(
        c => c.name.toLowerCase().includes(query) || (c.game ?? '').toLowerCase().includes(query),
      );
    }
    return list;
  }, [visibleState.clips, state.playlists, state.currentPlaylistId, state.searchQuery]);

  // Same rules as visibleClips, against the prefixed membership key. Kept
  // separate rather than folded into one list: the two grids are shown on
  // different screens and only meet inside an open playlist.
  const visibleImages = useMemo(() => {
    const query = state.searchQuery.trim().toLowerCase();
    const playlist = state.currentPlaylistId
      ? state.playlists.find(p => p.id === state.currentPlaylistId)
      : null;
    let list = visibleState.images;
    if (playlist) {
      const members = new Set(playlist.clip_slugs ?? []);
      list = list.filter(i => members.has(imageSlug(i.slug)));
    }
    if (query) {
      list = list.filter(
        i => i.name.toLowerCase().includes(query) || (i.game ?? '').toLowerCase().includes(query),
      );
    }
    return list;
  }, [visibleState.images, state.playlists, state.currentPlaylistId, state.searchQuery]);

  const hotkey = useMemo(
    () => hotkeyLabel(state.config?.hotkeys?.clip as string | undefined),
    [state.config],
  );

  const value = useMemo<Store>(
    () => ({
      state: visibleState,
      dispatch,
      visibleClips,
      visibleImages,
      hotkey,
      refreshClips,
      deleteClip,
      deleteImage,
      refreshImages,
      refreshPlaylists,
      notify,
      saveConfig,
    }),
    [
      visibleState,
      visibleClips,
      visibleImages,
      hotkey,
      refreshClips,
      deleteClip,
      deleteImage,
      refreshImages,
      refreshPlaylists,
      notify,
      saveConfig,
    ],
  );

  const actions = useMemo(() => ({dispatch, notify}), [notify]);
  return <StoreActionsContext.Provider value={actions}><StoreContext.Provider value={value}>{children}</StoreContext.Provider></StoreActionsContext.Provider>;
}

export function useStoreActions(): Pick<Store, 'dispatch' | 'notify'> {
  const actions = useContext(StoreActionsContext);
  if (!actions) throw new Error('useStoreActions was called outside the provider');
  return actions;
}

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (!store) throw new Error('useStore was called outside the provider');
  return store;
}

//! Separate loopback control and public, token-only media servers.
use crate::{
    config::{self, Config},
    editor, media,
    playlists::PlaylistStore,
    recorder::Recorder,
    runtime,
};
use anyhow::{Context, Result, bail};
use axum::{
    Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, Path, State, WebSocketUpgrade},
    http::{HeaderMap, Method, Request, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{any, get},
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path as FsPath, PathBuf},
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    process::Command,
    sync::{Mutex, RwLock, Semaphore, broadcast, watch},
};
use tower::ServiceExt;

pub type Shared = Arc<AppState>;
pub struct AppState {
    pub cfg: RwLock<Config>,
    pub recorder: Mutex<Recorder>,
    pub overlay: Mutex<crate::key_overlay::OverlayHost>,
    pub session_highlights: Mutex<Vec<Value>>,
    pub paused: std::sync::atomic::AtomicBool,
    pub recorder_error: RwLock<Option<String>>,
    pub hotkeys_available: std::sync::atomic::AtomicBool,
    pub events: broadcast::Sender<Value>,
    pub shutdown: watch::Sender<bool>,
    pub playlists: Mutex<PlaylistStore>,
    pub files: RwLock<BTreeMap<String, PathBuf>>,
    pub images: RwLock<BTreeMap<String, PathBuf>>,
    // Whether the current index for each library came from a complete scan.
    library_scan_valid: std::sync::Mutex<(bool, bool)>,
    pub tokens: Mutex<Value>,
    pub views: Mutex<Value>,
    pub app_state: Mutex<Value>,
    pub export: Mutex<Option<(String, watch::Sender<bool>)>>,
    pub export_committed: std::sync::atomic::AtomicBool,
    pub tunnel_url: RwLock<Option<String>>,
    pub local_url: String,
    pub public_url: String,
    pub active_public_port: u16,
    pub probes: Semaphore,
    pub thumbnail_slots: Semaphore,
    trim_frame_slots: Semaphore,
    pub identities: RwLock<HashMap<PathBuf, media::FileIdentity>>,
    pub tag_cache: Mutex<HashMap<PathBuf, (u64, u128, Value)>>,
    pub metadata_dirty: std::sync::atomic::AtomicBool,
    pub cache_saved_at: Mutex<Instant>,
    pub hydration_running: std::sync::atomic::AtomicBool,
    pub hydration_requested: std::sync::atomic::AtomicBool,
    pub last_video_request: std::sync::Mutex<Option<Instant>>,
    pub active_video_streams: std::sync::atomic::AtomicUsize,
    player_request_generation: std::sync::atomic::AtomicU64,
    pub metadata: Mutex<HashMap<PathBuf, (u64, u128, Value)>>,
    media_jobs: Mutex<HashMap<PathBuf, std::sync::Weak<Mutex<()>>>>,
    pub edits: Mutex<()>,
    playlist_tag_writes: Mutex<()>,
    pub clip_writing: std::sync::atomic::AtomicBool,
    clip_saves: Mutex<()>,
    game_context: Mutex<crate::game_context::GameContext>,
    status_cache: std::sync::Mutex<Option<Value>>,
    managed_names: RwLock<crate::media_names::Names>,
    pub transcodes: Semaphore,
    audio_preview_slots: Semaphore,
    waveform_slots: Semaphore,
    trim_slots: Semaphore,
    trim_locks: Mutex<HashMap<String, std::sync::Weak<Mutex<()>>>>,
    pub preview_jobs: Mutex<HashMap<PathBuf, Arc<crate::stream_preview::PreviewJob>>>,
    pub discord_validated: Mutex<HashSet<(u64, u128, u64)>>,
    pub playback_sessions: crate::playback_cache::Sessions,
}

pub fn data_dir() -> PathBuf {
    runtime::data_dir()
}
pub fn cache_dir() -> PathBuf {
    runtime::cache_dir()
}
pub fn read_json(path: &FsPath, fallback: Value) -> Value {
    std::fs::read(path)
        .ok()
        .and_then(|x| serde_json::from_slice::<Value>(&x).ok())
        .filter(|v| v.is_object() == fallback.is_object() && v.is_array() == fallback.is_array())
        .unwrap_or(fallback)
}
pub fn write_json(path: &FsPath, value: &Value) -> Result<()> {
    if let Some(p) = path.parent() {
        std::fs::create_dir_all(p)?;
    }
    let tmp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, serde_json::to_vec(value)?)?;
    std::fs::rename(tmp, path)?;
    Ok(())
}
fn preserve_clip_date(source: &FsPath, target: &FsPath) -> Result<()> {
    let modified = std::fs::metadata(source)?.modified()?;
    std::fs::OpenOptions::new().write(true).open(target)?
        .set_times(std::fs::FileTimes::new().set_modified(modified))?;
    Ok(())
}
fn revision(path: &FsPath) -> (u64, u128) {
    std::fs::metadata(path)
        .map(|m| {
            (
                m.len(),
                m.modified()
                    .unwrap_or(SystemTime::UNIX_EPOCH)
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos(),
            )
        })
        .unwrap_or_default()
}
fn cache_prefix(path: &FsPath) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(path.as_os_str().as_encoded_bytes()))[..24].to_owned() + "-"
}
fn identity_cache_key(path: &FsPath, identity: media::FileIdentity) -> String {
    format!(
        "{}{}-{}-{}",
        cache_prefix(path),
        identity.size,
        identity.mtime_ns,
        identity.inode
    )
}
fn video_revision(identity: media::FileIdentity) -> String {
    format!("{}-{}-{}", identity.size, identity.mtime_ns, identity.inode)
}
pub(crate) fn cache_key(path: &FsPath) -> String {
    identity_cache_key(path, media::FileIdentity::read(path).unwrap_or_default())
}
async fn filesystem_cache_key(path: &FsPath) -> Result<String> {
    let path = path.to_path_buf();
    Ok(tokio::task::spawn_blocking(move || cache_key(&path)).await?)
}

struct MediaTemp(PathBuf);
impl Drop for MediaTemp {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}
struct ExportWork(PathBuf);
impl Drop for ExportWork {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
pub async fn recover_library(state: Shared) -> Result<()> {
    state.recover_library().await
}
fn enc(s: &str) -> String {
    percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string()
}
fn html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}
#[cfg(test)]
fn scan(dir: &FsPath, extensions: &[&str]) -> BTreeMap<String, PathBuf> {
    scan_indexed(dir, extensions).0
}
#[cfg(test)]
fn scan_indexed(
    dir: &FsPath,
    extensions: &[&str],
) -> (
    BTreeMap<String, PathBuf>,
    HashMap<PathBuf, media::FileIdentity>,
) {
    scan_indexed_until(dir, extensions, false, || false).unwrap_or_default()
}
fn scan_indexed_until(
    dir: &FsPath,
    extensions: &[&str],
    preserve_on_error: bool,
    stop: impl Fn() -> bool,
) -> Option<(BTreeMap<String, PathBuf>, HashMap<PathBuf, media::FileIdentity>)> {
    let mut identities = HashMap::new();
    let mut result = BTreeMap::new();
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => Some(entries),
        Err(_) if preserve_on_error => return None,
        Err(_) => None,
    };
    if let Some(entries) = entries {
        for entry in entries {
            if stop() { return None; }
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) if preserve_on_error => return None,
                Err(_) => continue,
            };
            let p = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.')
                || [
                    ".trimming.",
                    ".trim.",
                    ".wm.",
                    ".levels.",
                    ".mix.",
                    ".fix.",
                    ".export.",
                    ".meta.",
                    ".vice-",
                ]
                .iter()
                .any(|s| name.contains(s))
            {
                continue;
            }
            // Never expose symlinks to files outside the library.
            let file_type = match entry.file_type() {
                Ok(file_type) => file_type,
                Err(_) if preserve_on_error => return None,
                Err(_) => continue,
            };
            if !file_type.is_file() {
                continue;
            }
            let ext = p
                .extension()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase();
            if extensions.contains(&ext.as_str()) {
                let identity = match entry
                    .metadata()
                    .and_then(|m| media::FileIdentity::from_metadata(&m))
                {
                    Ok(identity) => identity,
                    Err(_) if preserve_on_error => return None,
                    Err(_) => continue,
                };
                identities.insert(p.clone(), identity);
                result.insert(
                    p.file_stem()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                    p,
                );
            }
        }
    }
    if stop() { None } else { Some((result, identities)) }
}
const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"];

impl AppState {
    pub fn new(cfg: Config) -> Shared {
        let (events, _) = broadcast::channel(256);
        let (shutdown, _) = watch::channel(false);
        let port = cfg.sharing.port;
        let clips_scan = scan_indexed_until(
            &runtime::resolve_path(&cfg.output.directory),
            &["mp4", "mkv", "mov", "webm"],
            true,
            || false,
        );
        let images_scan = scan_indexed_until(
            &runtime::resolve_path(&cfg.output.image_directory),
            IMAGE_EXTENSIONS,
            true,
            || false,
        );
        let scan_valid = (clips_scan.is_some(), images_scan.is_some());
        let (mut files, mut identities) = clips_scan.unwrap_or_default();
        let (mut images, mut image_identities) = images_scan.unwrap_or_default();
        let managed_names: crate::media_names::Names =
            serde_json::from_value(read_json(&data_dir().join("media_names.json"), json!({})))
                .unwrap_or_default();
        crate::media_names::apply(
            &managed_names,
            &runtime::resolve_path(&cfg.output.directory),
            false,
            &mut files,
            &mut identities,
        );
        crate::media_names::apply(
            &managed_names,
            &runtime::resolve_path(&cfg.output.image_directory),
            true,
            &mut images,
            &mut image_identities,
        );
        identities.extend(image_identities);
        let (metadata, tags) =
            media::load_metadata_cache(&cache_dir().join("media.json"), &identities);
        Arc::new(Self {
            recorder: Mutex::new(Recorder::new(cfg.clone())),
            overlay: Mutex::new(crate::key_overlay::OverlayHost::default()),
            session_highlights: Mutex::new(Vec::new()),
            paused: std::sync::atomic::AtomicBool::new(!cfg.recording.start_on_launch),
            recorder_error: RwLock::new(None),
            hotkeys_available: std::sync::atomic::AtomicBool::new(false),
            cfg: RwLock::new(cfg.clone()),
            events,
            shutdown,
            playlists: Mutex::new(PlaylistStore::new(data_dir().join("playlists.json"))),
            files: RwLock::new(files),
            images: RwLock::new(images),
            library_scan_valid: std::sync::Mutex::new(scan_valid),
            identities: RwLock::new(identities),
            tag_cache: Mutex::new(tags),
            metadata_dirty: std::sync::atomic::AtomicBool::new(false),
            cache_saved_at: Mutex::new(Instant::now()),
            hydration_running: std::sync::atomic::AtomicBool::new(false),
            hydration_requested: std::sync::atomic::AtomicBool::new(false),
            last_video_request: std::sync::Mutex::new(None),
            active_video_streams: std::sync::atomic::AtomicUsize::new(0),
            player_request_generation: std::sync::atomic::AtomicU64::new(0),
            tokens: Mutex::new(read_json(&data_dir().join("share_tokens.json"), json!({}))),
            views: Mutex::new(read_json(&data_dir().join("views.json"), json!({}))),
            app_state: Mutex::new(read_json(&data_dir().join("ui_state.json"), json!({}))),
            export: Mutex::new(None),
            export_committed: std::sync::atomic::AtomicBool::new(false),
            tunnel_url: RwLock::new(None),
            local_url: format!("http://127.0.0.1:{port}"),
            active_public_port: cfg.sharing.public_port.unwrap_or(port.saturating_add(1)),
            public_url: format!(
                "http://{}:{}",
                local_ip(),
                cfg.sharing.public_port.unwrap_or(port.saturating_add(1))
            ),
            probes: Semaphore::new(2),
            thumbnail_slots: Semaphore::new(4),
            trim_frame_slots: Semaphore::new(1),
            metadata: Mutex::new(metadata),
            media_jobs: Mutex::new(HashMap::new()),
            edits: Mutex::new(()),
            playlist_tag_writes: Mutex::new(()),
            clip_writing: std::sync::atomic::AtomicBool::new(false),
            clip_saves: Mutex::new(()),
            game_context: Mutex::new(crate::game_context::GameContext::default()),
            status_cache: std::sync::Mutex::new(None),
            managed_names: RwLock::new(managed_names),
            transcodes: Semaphore::new(1),
            audio_preview_slots: Semaphore::new(2),
            waveform_slots: Semaphore::new(1),
            trim_slots: Semaphore::new(2),
            trim_locks: Mutex::new(HashMap::new()),
            preview_jobs: Mutex::new(HashMap::new()),
            discord_validated: Mutex::new(HashSet::new()),
            playback_sessions: crate::playback_cache::Sessions::new(cache_dir().join("playback")),
        })
    }
    pub fn emit(&self, value: Value) {
        let _ = self.events.send(value);
    }
    /// Periodic scans compete with video reads on network libraries. Explicit
    /// user rescans and clip publication still call `rescan` directly.
    pub(crate) async fn rescan_if_idle(self: &Arc<Self>) -> usize {
        if self.video_busy() { 0 } else { self.rescan_inner(true).await }
    }
    pub async fn rescan(self: &Arc<Self>) -> usize {
        self.rescan_inner(false).await
    }
    async fn rescan_inner(self: &Arc<Self>, interrupt_for_video: bool) -> usize {
        if self.clip_writing.load(std::sync::atomic::Ordering::Acquire) {
            return 0;
        }
        let Ok(_edit) = self.edits.try_lock() else {
            return 0;
        };
        let active_session = match self.recorder.try_lock() {
            Ok(recorder) => recorder.session_output_path(),
            Err(_) => return 0,
        };
        let managed = self.managed_names.read().await.clone();
        let cfg = self.cfg.read().await.clone();
        let directories = (
            runtime::resolve_path(&cfg.output.directory),
            runtime::resolve_path(&cfg.output.image_directory),
        );
        let scanning_state = self.clone();
        let Ok(Some(scan)) = tokio::task::spawn_blocking(move || {
            let stop = || interrupt_for_video && scanning_state.video_busy();
            let mut clips =
                scan_indexed_until(&directories.0, &["mp4", "mkv", "mov", "webm"], true, stop);
            let mut images =
                scan_indexed_until(&directories.1, IMAGE_EXTENSIONS, true, stop);
            if stop() {
                return None;
            }
            if let Some((files, identities)) = &mut clips {
                if !crate::media_names::apply_until(
                    &managed,
                    &directories.0,
                    false,
                    files,
                    identities,
                    stop,
                ) {
                    return None;
                }
                if let Some(active) = active_session {
                    files.retain(|_, path| path != &active);
                    identities.remove(&active);
                }
            }
            if let Some((images, identities)) = &mut images
                && !crate::media_names::apply_until(
                    &managed,
                    &directories.1,
                    true,
                    images,
                    identities,
                    stop,
                )
            {
                return None;
            }
            if stop() { None } else { Some((clips, images)) }
        })
        .await
        else {
            return 0;
        };
        let (clips_scan, images_scan) = scan;
        if self.clip_writing.load(std::sync::atomic::Ordering::Acquire) {
            return 0;
        }
        let active_session = match self.recorder.try_lock() {
            Ok(recorder) => recorder.session_output_path(),
            Err(_) => return 0,
        };
        let valid = (clips_scan.is_some(), images_scan.is_some());
        let old_files = self.files.read().await.clone();
        let old_images = self.images.read().await.clone();
        let previous = self.identities.read().await.clone();
        let preserve = |paths: &BTreeMap<String, PathBuf>| {
            paths
                .values()
                .filter_map(|path| previous.get(path).map(|id| (path.clone(), *id)))
                .collect::<HashMap<_, _>>()
        };
        let (mut files, mut identities) =
            clips_scan.unwrap_or_else(|| (old_files.clone(), preserve(&old_files)));
        let (images, image_identities) =
            images_scan.unwrap_or_else(|| (old_images.clone(), preserve(&old_images)));
        if valid.0
            && let Some(active) = active_session
        {
            files.retain(|_, path| path != &active);
            identities.remove(&active);
        }
        identities.extend(image_identities);
        // A portable metadata edit replaces the file while preserving its date.
        // Drop cached probes when its inode changes, even if size and date match.
        let mut changed = HashSet::new();
        for (path, identity) in &identities {
            if previous.get(path).is_some_and(|old| old != identity) {
                self.forget_media_metadata(path).await;
                changed.insert(path.clone());
            }
        }
        let changed_clips = files.values().any(|path| changed.contains(path));
        let changed_images: Vec<_> = images
            .iter()
            .filter(|(_, path)| changed.contains(*path))
            .map(|(slug, path)| (slug.clone(), path.clone()))
            .collect();
        let mut old = self.files.write().await;
        let added = files.keys().filter(|s| !old.contains_key(*s)).count();
        *old = files;
        drop(old);
        *self.images.write().await = images;
        *self.identities.write().await = identities;
        *self.library_scan_valid.lock().unwrap() = valid;
        let mut tokens = self.tokens.lock().await;
        for slug in self.files.read().await.keys() {
            if tokens.get(slug).is_none() {
                tokens[slug] = json!(uuid::Uuid::new_v4().simple().to_string());
            }
        }
        let _ = write_json(&data_dir().join("share_tokens.json"), &tokens);
        drop(tokens);
        if changed_clips {
            self.queue_metadata();
        }
        for (slug, path) in changed_images {
            self.emit(json!({"type":"image_saved", "image":self.image_json(&slug, &path).await}));
        }
        added
    }
    /// Recover portable playlist membership before seeding filename game tags.
    /// JSON definitions win when a usable store already exists.
    pub async fn recover_library(self: &Arc<Self>) -> Result<()> {
        // Serialize the snapshot and pruning with library edits.
        let _edit = self.edits.lock().await;
        let files = self.files.read().await.clone();
        let identities = self.identities.read().await.clone();
        let tags = self.tag_cache.lock().await;
        let entries: Vec<_> = files
            .iter()
            .filter_map(|(slug, path)| {
                let identity = identities.get(path)?;
                let (size, mtime, tags) = tags.get(path)?;
                (*size == identity.size && *mtime == identity.mtime_ns).then(|| {
                    (
                        slug.clone(),
                        tags.get(crate::playlists::PLAYLIST_TAG)
                            .cloned()
                            .unwrap_or(Value::Null),
                    )
                })
            })
            .collect();
        drop(tags);
        let cfg = self.cfg.read().await.clone();
        let custom: Vec<Value> = cfg
            .discord
            .custom_games
            .iter()
            .filter_map(|g| serde_json::to_value(g).ok())
            .collect();
        let mut slugs: std::collections::HashSet<String> = files.keys().cloned().collect();
        slugs.extend(self.images.read().await.keys().map(|s| format!("img:{s}")));
        let mut store = self.playlists.lock().await;
        if store.loaded_from_disk || !store.list_playlists().is_empty() {
            store.merge_metadata(&entries)?;
        } else {
            store.restore_from_metadata(&entries)?;
        }
        store.loaded_from_disk = true;
        let (complete_clips, complete_images) = *self.library_scan_valid.lock().unwrap();
        store.backfill(
            &slugs,
            &crate::playlists::build_tag_index(&custom),
            cfg.output.auto_playlist_by_game,
            complete_clips,
            complete_images,
        )?;
        self.emit(json!({"type":"playlists_changed","playlists":store.list_playlists()}));
        drop(store);
        self.queue_metadata();
        Ok(())
    }
    pub async fn identity(&self, path: &FsPath) -> Option<media::FileIdentity> {
        self.identities.read().await.get(path).copied()
    }
    pub async fn cached_meta(&self, path: &FsPath) -> Option<Value> {
        let identity = self.identity(path).await?;
        self.metadata
            .lock()
            .await
            .get(path)
            .filter(|(size, mtime, value)| *size == identity.size && *mtime == identity.mtime_ns && (value["tags"].is_object() || value["unreadable"] == true) && !missing_mix_disposition(value))
            .map(|(_, _, v)| v.clone())
    }
    pub async fn flush_metadata(&self, force: bool) {
        if !self
            .metadata_dirty
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            return;
        }
        let mut saved = self.cache_saved_at.lock().await;
        if !force && saved.elapsed() < Duration::from_secs(5) {
            return;
        }
        let identities = self.identities.read().await.clone();
        let metadata = self.metadata.lock().await.clone();
        let tags = self.tag_cache.lock().await.clone();
        self.metadata_dirty
            .store(false, std::sync::atomic::Ordering::Relaxed);
        let mut records = serde_json::Map::new();
        for (path, identity) in identities {
            let meta = metadata
                .get(&path)
                .filter(|(size, mtime, value)| {
                    *size == identity.size
                        && *mtime == identity.mtime_ns
                        && value["unreadable"] != true
                })
                .map(|(_, _, v)| v.clone());
            let tags = tags
                .get(&path)
                .filter(|(size, mtime, _)| *size == identity.size && *mtime == identity.mtime_ns)
                .map(|(_, _, v)| v.clone());
            if meta.is_some() || tags.is_some() {
                records.insert(path.to_string_lossy().into_owned(),json!({"identity":[identity.size,identity.mtime_ns],"inode":identity.inode,"meta":meta,"tags":tags}));
            }
        }
        let path = cache_dir().join("media.json");
        let result = tokio::task::spawn_blocking(move || {
            write_json(&path, &json!({"version":1,"files":records}))
        })
        .await;
        if !matches!(result, Ok(Ok(()))) {
            self.metadata_dirty
                .store(true, std::sync::atomic::Ordering::Relaxed);
            tracing::warn!("could not persist media metadata cache");
        } else {
            *saved = Instant::now();
        }
    }
    /// One worker per library, regardless of how often clients refresh the list.
    /// Recent clips hydrate first; playback pauses background network reads.
    pub fn queue_metadata(self: &Arc<Self>) {
        self.hydration_requested
            .store(true, std::sync::atomic::Ordering::Release);
        if self
            .hydration_running
            .swap(true, std::sync::atomic::Ordering::AcqRel)
        {
            return;
        }
        let state = self.clone();
        tokio::spawn(async move {
            loop {
                state
                    .hydration_requested
                    .store(false, std::sync::atomic::Ordering::Release);
                let files = state.files.read().await.clone();
                let mut pending = Vec::new();
                for (slug, path) in files {
                    if state.cached_meta(&path).await.is_none() {
                        let modified = state.identity(&path).await.map(|i| i.mtime_ns).unwrap_or(0);
                        pending.push((modified, slug, path));
                    }
                }
                pending.sort_by_key(|a| std::cmp::Reverse(a.0));
                for (_, slug, path) in pending {
                    while state.video_busy() {
                        if *state.shutdown.borrow() {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(250)).await;
                    }
                    if *state.shutdown.borrow() {
                        break;
                    }
                    if state.files.read().await.get(&slug) != Some(&path) {
                        continue;
                    }
                    let value = state.meta(&path).await;
                    // A rename/delete/trim may have finished during the probe.
                    // Publish only against the current library entry.
                    let _edit = state.edits.lock().await;
                    if state.files.read().await.get(&slug) != Some(&path) {
                        continue;
                    }
                    if let Some(raw) = value["tags"].get(crate::playlists::PLAYLIST_TAG) {
                        let mut store = state.playlists.lock().await;
                        if store
                            .merge_metadata(&[(slug.clone(), raw.clone())])
                            .unwrap_or(false)
                        {
                            state.emit(json!({"type":"playlists_changed","playlists":store.list_playlists()}));
                        }
                    }
                    state.emit(json!({"type":"clip_saved","clip":state.clip_json(&slug,&path,false).await}));
                    tokio::time::sleep(Duration::from_millis(40)).await;
                }
                state.flush_metadata(true).await;
                if *state.shutdown.borrow()
                    || !state
                        .hydration_requested
                        .swap(false, std::sync::atomic::Ordering::AcqRel)
                {
                    break;
                }
            }
            state
                .hydration_running
                .store(false, std::sync::atomic::Ordering::Release);
            if !*state.shutdown.borrow()
                && state
                    .hydration_requested
                    .load(std::sync::atomic::Ordering::Acquire)
            {
                state.queue_metadata();
            }
        });
    }
    fn video_busy(&self) -> bool {
        self.active_video_streams
            .load(std::sync::atomic::Ordering::Relaxed)
            > 0
            || self
                .last_video_request
                .lock()
                .ok()
                .and_then(|t| *t)
                .is_some_and(|t| t.elapsed() < Duration::from_secs(4))
    }
    fn thumbnails_paused(&self) -> bool {
        self.active_video_streams
            .load(std::sync::atomic::Ordering::Relaxed)
            > 0
            || self
                .last_video_request
                .lock()
                .ok()
                .and_then(|time| *time)
                .is_some_and(|time| time.elapsed() < Duration::from_millis(200))
    }
    async fn cache_lock(&self, path: &FsPath) -> Arc<Mutex<()>> {
        let mut jobs = self.media_jobs.lock().await;
        jobs.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = jobs.get(path).and_then(std::sync::Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(Mutex::new(()));
        jobs.insert(path.into(), Arc::downgrade(&lock));
        lock
    }
    async fn invalidate_media(&self, path: &FsPath) {
        self.invalidate_media_caches(path, true).await;
    }
    async fn forget_media_metadata(&self, path: &FsPath) {
        self.metadata.lock().await.remove(path);
        self.tag_cache.lock().await.remove(path);
        self.metadata_dirty
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }
    async fn invalidate_media_caches(&self, path: &FsPath, discard_discord: bool) {
        self.forget_media_metadata(path).await;
        Self::remove_cached_media(&cache_prefix(path), false, discard_discord).await;
    }
    async fn remove_cached_media(prefix: &str, exact_revision: bool, discard_discord: bool) {
        for dir in [
            "thumbs",
            "proxies",
            "audio",
            "audio-previews",
            "waveforms",
            "discord",
        ] {
            if dir == "discord" && !discard_discord {
                continue;
            }
            if let Ok(mut entries) = tokio::fs::read_dir(cache_dir().join(dir)).await {
                while let Ok(Some(entry)) = entries.next_entry().await {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let matches = name
                        .strip_prefix(prefix)
                        .is_some_and(|tail| !exact_revision || tail.starts_with(['.', '-']));
                    if matches && !name.starts_with('.') {
                        let _ = tokio::fs::remove_file(entry.path()).await;
                    }
                }
            }
        }
    }
    pub async fn public_base(&self) -> (String, bool) {
        let cfg = self.cfg.read().await;
        if let Some(url) = &cfg.sharing.base_url {
            return (url.trim_end_matches('/').into(), true);
        }
        if let Some(url) = self.tunnel_url.read().await.as_ref() {
            return (url.clone(), true);
        }
        (
            if cfg.sharing.enabled {
                self.public_url.clone()
            } else {
                self.local_url.clone()
            },
            false,
        )
    }
    pub async fn broadcast_share_links(&self) {
        let (base, public) = self.public_base().await;
        let tokens = self.tokens.lock().await;
        let links: serde_json::Map<String, Value> = self
            .files
            .read()
            .await
            .keys()
            .filter_map(|slug| {
                tokens[slug]
                    .as_str()
                    .map(|token| (slug.clone(), json!(format!("{base}/c/{token}"))))
            })
            .collect();
        self.emit(json!({"type":"share_links_changed","links":links,"share_is_public":public}));
    }
    pub async fn status(&self) -> Value {
        let mut rec = match self.recorder.try_lock() {
            Ok(rec) => rec,
            Err(_) => {
                let cached = self
                    .status_cache
                    .lock()
                    .ok()
                    .and_then(|value| value.clone());
                if let Some(mut cached) = cached {
                    cached["clips"] = json!(self.files.read().await.len());
                    cached["images"] = json!(self.images.read().await.len());
                    return cached;
                }
                self.recorder.lock().await
            }
        };
        let recording = rec.is_healthy();
        let err = self.recorder_error.read().await.clone();
        let (base, public) = self.public_base().await;
        let value = json!({"running":true,"version":crate::VERSION,"clips":self.files.read().await.len(),"images":self.images.read().await.len(),
            "local_url":self.local_url,"public_url":base,"base_url":base,"public_is_tunnel":public,
            "recording":recording,"backend":rec.name(),"gsr":{"source":rec.gsr_source,"flatpak":rec.gsr_source.as_deref()==Some("flatpak")},"session_active":rec.session_elapsed()>0.0,
            "hotkeys_available":self.hotkeys_available.load(std::sync::atomic::Ordering::Relaxed),
            "ready":recording,"recorder_error":err,"update":if self.cfg.read().await.updates.check_on_start{crate::updates::available(&crate::updates::UpdateCache::default().load(),crate::VERSION)}else{None},"key_overlay":self.overlay.lock().await.status(),"cpu_fallback":rec.cpu_fallback,"codec_fallback":rec.codec_fallback,"platform":crate::platform_info::detect_platform(),"window_capture_unavailable":if std::env::var_os("WAYLAND_DISPLAY").is_some() && self.cfg.read().await.recording.window_capture {Some("wayland")} else {None}});
        if let Ok(mut cache) = self.status_cache.lock() {
            *cache = Some(value.clone());
        }
        value
    }
    pub async fn meta(&self, path: &FsPath) -> Value {
        if let Some(value) = self.cached_meta(path).await {
            return value;
        }
        let lock = self.cache_lock(path).await;
        let _guard = lock.lock().await;
        // Another request (or the hydration worker) may have completed while
        // this caller waited. Never launch a second probe for that identity.
        if let Some(value) = self.cached_meta(path).await {
            return value;
        }
        let _slot = self.probes.acquire().await;
        let before = if let Some(identity) = self.identity(path).await {
            identity
        } else {
            let path = path.to_path_buf();
            match tokio::task::spawn_blocking(move || media::FileIdentity::read(&path)).await {
                Ok(Ok(i)) => i,
                _ => return json!({"unreadable":true,"unreadable_reason":"file is unavailable"}),
            }
        };
        let value = match media::probe_media(path).await {
            Ok(m) => serde_json::to_value(m).unwrap_or(json!({})),
            Err(e) => json!({"unreadable":true,"unreadable_reason":e.to_string()}),
        };
        let owned = path.to_path_buf();
        let current = tokio::task::spawn_blocking(move || media::FileIdentity::read(&owned))
            .await
            .ok()
            .and_then(Result::ok);
        if current != Some(before) {
            return json!({"unreadable":false,"metadata_pending":true});
        }
        self.identities.write().await.insert(path.into(), before);
        self.metadata
            .lock()
            .await
            .insert(path.into(), (before.size, before.mtime_ns, value.clone()));
        if value["unreadable"] != true {
            if value["tags"].is_object() {
                self.tag_cache.lock().await.insert(
                    path.into(),
                    (before.size, before.mtime_ns, value["tags"].clone()),
                );
            }
            self.metadata_dirty
                .store(true, std::sync::atomic::Ordering::Relaxed);
            self.flush_metadata(false).await;
        }
        value
    }
    pub async fn clip_json(&self, slug: &str, path: &FsPath, probe: bool) -> Value {
        let meta = if probe {
            self.meta(path).await
        } else {
            self.cached_meta(path).await.unwrap_or(json!({}))
        };
        let identity = self.identity(path).await.unwrap_or_default();
        let (base, public) = self.public_base().await;
        let token = self
            .tokens
            .lock()
            .await
            .get(slug)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let game = self.playlists.lock().await.game_for(slug);
        let views = self.views.lock().await[slug].as_u64().unwrap_or(0);
        clip_record(
            slug,
            path,
            identity,
            &meta,
            game.as_deref(),
            views,
            &token,
            &base,
            public,
            &data_dir().join("keys"),
        )
    }
    /// Build a gallery from one consistent in-memory snapshot. In particular,
    /// do not clone container tags or traverse every playlist for every clip.
    pub async fn clips_json(&self) -> Vec<Value> {
        let files = self.files.read().await.clone();
        let identities = self.identities.read().await.clone();
        let (base, public) = self.public_base().await;
        let tokens = self.tokens.lock().await.clone();
        let views = self.views.lock().await.clone();
        let playlists = self.playlists.lock().await.list_playlists();
        let mut games: HashMap<String, String> = HashMap::new();
        for playlist in playlists {
            if playlist["kind"] == "auto" {
                let game = playlist["game"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| playlist["name"].as_str())
                    .unwrap_or("");
                if let Some(slugs) = playlist["clip_slugs"].as_array() {
                    for slug in slugs.iter().filter_map(Value::as_str) {
                        games
                            .entry(slug.to_owned())
                            .or_insert_with(|| game.to_owned());
                    }
                }
            }
        }
        let keys_dir = data_dir().join("keys");
        let metadata = self.metadata.lock().await;
        let empty = Value::Null;
        files
            .into_iter()
            .map(|(slug, path)| {
                let identity = identities.get(&path).copied().unwrap_or_default();
                let meta = metadata
                    .get(&path)
                    .filter(|(size, mtime, _)| {
                        *size == identity.size && *mtime == identity.mtime_ns
                    })
                    .map(|(_, _, value)| value)
                    .unwrap_or(&empty);
                clip_record(
                    &slug,
                    &path,
                    identity,
                    meta,
                    games.get(&slug).map(String::as_str),
                    views[&slug].as_u64().unwrap_or(0),
                    tokens[&slug].as_str().unwrap_or(""),
                    &base,
                    public,
                    &keys_dir,
                )
            })
            .collect()
    }
    pub async fn image_json(&self, slug: &str, path: &FsPath) -> Value {
        let (size, mtime) = revision(path);
        let meta = self.meta(path).await;
        let image_path = path.to_path_buf();
        let favorite = tokio::task::spawn_blocking(move || crate::favorites::read_image(&image_path))
            .await.ok().and_then(Result::ok).unwrap_or(false);
        json!({"slug":slug,"name":path.file_name().unwrap_or_default().to_string_lossy(),"size":size,
            "created_at":chrono::DateTime::<chrono::Local>::from(std::fs::metadata(path).ok().and_then(|m|m.modified().ok()).unwrap_or(SystemTime::UNIX_EPOCH)).to_rfc3339(),
            "game":self.playlists.lock().await.game_for(&format!("img:{slug}")),"width":meta["width"],"height":meta["height"],
            "favorite":favorite,
            "image_url":format!("/i/{}?v={size}-{mtime}",enc(slug)),"thumb_url":format!("/it/{}?v={size}-{mtime}",enc(slug))})
    }
    async fn remember_name(
        &self,
        old: &FsPath,
        path: &FsPath,
        id: &str,
        image: bool,
        format: &str,
    ) -> Result<()> {
        let mut registry = self.managed_names.write().await;
        let mut names = registry.clone();
        names.remove(old);
        names.insert(
            path.into(),
            crate::media_names::NamedMedia {
                id: id.into(),
                image,
                format: format.into(),
            },
        );
        write_json(
            &data_dir().join("media_names.json"),
            &serde_json::to_value(&names)?,
        )?;
        *registry = names;
        Ok(())
    }
    async fn media_format(&self, path: &FsPath) -> String {
        self.managed_names
            .read()
            .await
            .get(path)
            .map(|entry| entry.format.clone())
            .unwrap_or_else(|| {
                path.extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("mp4")
                    .to_ascii_lowercase()
            })
    }
    pub(crate) async fn media_id(&self, path: &FsPath, image: bool) -> String {
        if let Some(id) = self
            .managed_names
            .read()
            .await
            .get(path)
            .map(|entry| entry.id.clone())
        {
            return id;
        }
        let preferred = path.file_stem().unwrap_or_default().to_string_lossy();
        let files = if image {
            self.images.read().await
        } else {
            self.files.read().await
        };
        crate::media_names::available_id(path, &preferred, &files)
    }
    pub async fn saved(&self, path: &FsPath, image: bool) -> Result<()> {
        let _edit = self.edits.lock().await;
        self.saved_locked(path, image).await
    }
    async fn saved_locked(&self, path: &FsPath, image: bool) -> Result<()> {
        let cfg = self.cfg.read().await.clone();
        let game = crate::active_window::get_active_window()
            .await
            .and_then(|win| crate::active_window::match_game(&win, &cfg.discord.custom_games));
        self.saved_locked_with_game(path, image, game).await
    }
    async fn saved_locked_with_game(
        &self,
        path: &FsPath,
        image: bool,
        game: Option<String>,
    ) -> Result<()> {
        let slug = self.media_id(path, image).await;
        if path
            .file_stem()
            .is_none_or(|stem| stem.to_string_lossy() != slug)
        {
            let format = self.media_format(path).await;
            self.remember_name(path, path, &slug, image, &format)
                .await?;
        }
        let owned = path.to_path_buf();
        let identity =
            tokio::task::spawn_blocking(move || media::FileIdentity::read(&owned)).await??;
        self.invalidate_media(path).await;
        self.identities.write().await.insert(path.into(), identity);
        if image {
            let mut images = self.images.write().await;
            images.retain(|id, candidate| candidate != path || id == &slug);
            images.insert(slug.clone(), path.into());
            drop(images);
        } else {
            let mut files = self.files.write().await;
            files.retain(|id, candidate| candidate != path || id == &slug);
            files.insert(slug.clone(), path.into());
            drop(files);
            let mut tokens = self.tokens.lock().await;
            if tokens.get(&slug).is_none() {
                tokens[&slug] = json!(uuid::Uuid::new_v4().simple().to_string());
            }
            write_json(&data_dir().join("share_tokens.json"), &tokens)?;
        }
        let cfg = self.cfg.read().await.clone();
        if cfg.output.auto_playlist_by_game
            && let Some(game) = game
        {
            let member = if image {
                format!("img:{slug}")
            } else {
                slug.clone()
            };
            let mut ps = self.playlists.lock().await;
            ps.record_auto(&game, &member, None, false)?;
            self.emit(json!({"type":"playlists_changed","playlists":ps.list_playlists()}));
        }
        if image {
            crate::audio::play(
                "screenshot",
                cfg.notifications.sound_volume,
                cfg.notifications.screenshot_sound.as_deref(),
            );
            self.emit(json!({"type":"image_saved","image":self.image_json(&slug,path).await}));
        } else {
            self.emit(json!({"type":"clip_saved","clip":self.clip_json(&slug,path,true).await}));
        }
        Ok(())
    }
    pub async fn observe_game(&self, game: Option<&str>) {
        self.game_context.lock().await.observe(game, Instant::now());
    }
    async fn replay_game(&self, seconds: u64, cfg: &Config) -> Option<String> {
        let game = crate::active_window::get_active_window()
            .await
            .and_then(|win| crate::active_window::match_game(&win, &cfg.discord.custom_games));
        let mut context = self.game_context.lock().await;
        let now = Instant::now();
        context.observe(game.as_deref(), now);
        context.game(now, Duration::from_secs(seconds.max(1)))
    }
    pub async fn save_clip(&self, duration: Option<u64>) -> Result<PathBuf> {
        // Snapshot before waiting on the recorder or doing any post-processing.
        // The replay still contains the game even when focus moves to Vice or
        // a different workspace while the resulting file is being finalized.
        let cfg = self.cfg.read().await.clone();
        let game = self
            .replay_game(
                duration.unwrap_or(cfg.recording.clip_duration.max(1) as u64),
                &cfg,
            )
            .await;
        let _save = self.clip_saves.lock().await;
        let _ = self.status().await;
        struct Publishing<'a>(&'a std::sync::atomic::AtomicBool);
        impl Drop for Publishing<'_> {
            fn drop(&mut self) {
                self.0.store(false, std::sync::atomic::Ordering::Release);
            }
        }
        self.clip_writing
            .store(true, std::sync::atomic::Ordering::Release);
        let _publishing = Publishing(&self.clip_writing);
        let cfg = self.cfg.read().await.clone();
        crate::audio::play(
            "clip",
            cfg.notifications.sound_volume,
            cfg.notifications.clip_sound.as_deref(),
        );
        self.emit(json!({"type":"clip_saving"}));
        let result = {
            let mut recorder = self.recorder.lock().await;
            recorder.game_tag = game.clone();
            recorder.save_clip(duration).await
        };
        match result {
            Ok(path) => {
                let _edit = self.edits.lock().await;
                self.saved_locked_with_game(&path, false, game).await?;
                Ok(path)
            }
            Err(e) => {
                crate::audio::play(
                    "clip_failed",
                    cfg.notifications.sound_volume,
                    cfg.notifications.clip_failed_sound.as_deref(),
                );
                self.emit(json!({"type":"clip_error","error":e.to_string()}));
                Err(e)
            }
        }
    }
}
// Old cache entries lack track dispositions. Refresh only compatibility mixes,
// while still serving the other cached details during background hydration.
fn missing_mix_disposition(meta: &Value) -> bool {
    let Some(tracks) = meta["audio_tracks"].as_array() else {
        return false;
    };
    tracks.len() > 2
        && tracks[0]["title"]
            .as_str()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("mix"))
        && !tracks[0]["default"].is_boolean()
}
#[allow(clippy::too_many_arguments)]
fn clip_record(
    slug: &str,
    path: &FsPath,
    identity: media::FileIdentity,
    meta: &Value,
    game: Option<&str>,
    views: u64,
    token: &str,
    base: &str,
    public: bool,
    keys_dir: &FsPath,
) -> Value {
    let (size, mtime) = (identity.size, identity.mtime_ns);
    let stamp = chrono::DateTime::<chrono::Local>::from(
        SystemTime::UNIX_EPOCH + Duration::from_nanos(mtime.min(u64::MAX as u128) as u64),
    )
    .to_rfc3339();
    json!({"slug":slug,"name":path.file_name().unwrap_or_default().to_string_lossy(),"size":size,"created_at":stamp,
        "game":game,"views":views,"keys":keys_dir.join(format!("{slug}.json")).exists(),
        "favorite":if meta.is_null() || meta.get("tags").is_none() { Value::Null } else { json!(meta["tags"]["vice_favorite"].as_str() == Some("1")) },
        "metadata_pending":(meta["duration"].is_null() || !meta["tags"].is_object() || missing_mix_disposition(meta))&&meta["unreadable"]!=true,"duration":meta.get("duration"),"width":meta.get("width"),"height":meta.get("height"),"vcodec":meta.get("vcodec"),
        "audio_tracks":meta.get("audio_tracks").cloned().unwrap_or(json!([])),"unreadable":meta["unreadable"].as_bool().unwrap_or(false),"unreadable_reason":meta["unreadable_reason"].as_str().unwrap_or(""),
        "share_url":format!("{base}/c/{token}"),"share_is_public":public,"video_url":format!("/v/{}?v={}",enc(slug),video_revision(identity)),"thumb_url":format!("/t/{}?v={size}-{mtime}",enc(slug))})
}

fn local_ip() -> String {
    std::net::UdpSocket::bind("0.0.0.0:0")
        .ok()
        .and_then(|s| {
            s.connect("192.0.2.1:80").ok()?;
            Some(s.local_addr().ok()?.ip().to_string())
        })
        .unwrap_or("127.0.0.1".into())
}

#[derive(Debug)]
pub(crate) struct ApiError(StatusCode, String);
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"ok":false,"error":self.1}))).into_response()
    }
}
impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        Self(StatusCode::BAD_REQUEST, e.to_string())
    }
}
type ApiResult = std::result::Result<Response, ApiError>;
const FILE_URI_ENCODE: &percent_encoding::AsciiSet = &percent_encoding::CONTROLS
    .add(b' ')
    .add(b'#')
    .add(b'?')
    .add(b'%');
fn ok(value: Value) -> ApiResult {
    Ok(Json(value).into_response())
}
fn bad(msg: &str) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, msg.into())
}
fn missing() -> ApiError {
    ApiError(StatusCode::NOT_FOUND, "not found".into())
}
async fn file(path: PathBuf, req: Request<Body>) -> ApiResult {
    // Larger reads give CIFS/NFS a useful batch per round trip. Small image
    // assets keep the default buffer and byte ranges retain their exact bounds.
    let media = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| ["mp4", "mkv", "mov", "webm", "m4a", "aac", "ogg"].contains(&e));
    if media {
        return crate::media_stream::serve(path, req)
            .await
            .map_err(ApiError::from);
    }
    let service = tower_http::services::ServeFile::new(path);
    let response = service
        .oneshot(req)
        .await
        .map_err(|e| bad(&e.to_string()))?;
    let mut response = response.map(Body::new);
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-cache"),
    );
    Ok(response)
}
async fn local_guard(req: Request<Body>, next: axum::middleware::Next) -> Response {
    let host = req
        .headers()
        .get("host")
        .and_then(|h| h.to_str().ok())
        .unwrap_or("");
    let host_ok = host.starts_with("127.0.0.1:")
        || host.starts_with("localhost:")
        || host.starts_with("[::1]:");
    let origin_ok = req
        .headers()
        .get("origin")
        .and_then(|o| o.to_str().ok())
        .is_none_or(|o| o == format!("http://{host}"));
    if !host_ok || !origin_ok {
        return (StatusCode::FORBIDDEN, "loopback origin required").into_response();
    }
    next.run(req).await
}
pub fn local_router(state: Shared) -> Router {
    Router::new()
        .route("/", get(ui))
        .route("/ws", get(ws))
        .route("/api/{*path}", any(api))
        .route("/{kind}/{slug}", get(local_media))
        .with_state(state)
        .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
        .layer(axum::middleware::from_fn(local_guard))
}
pub fn public_router(state: Shared) -> Router {
    Router::new()
        .route("/c/{slug}", get(public_embed))
        .route("/v/{slug}", get(public_video))
        .route("/t/{slug}", get(public_thumb))
        .with_state(state)
}
fn asset_root() -> PathBuf {
    if let Some(dir) = std::env::var_os("VICE_ASSET_DIR") {
        return PathBuf::from(dir);
    }
    if let Some(dir) = std::env::var_os("VICE_RESOURCE_DIR") {
        return PathBuf::from(dir).join("ui");
    }
    let exe = std::env::current_exe().unwrap_or_default();
    let installed = exe
        .parent()
        .unwrap_or(FsPath::new("."))
        .join("../share/vice/ui");
    if installed.join("index.html").exists() {
        installed
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vice/ui")
    }
}
async fn ui() -> ApiResult {
    let html = tokio::fs::read_to_string(asset_root().join("index.html"))
        .await
        .map_err(|_| missing())?;
    Ok(Html(html.replace("__VICE_VERSION__", crate::VERSION)).into_response())
}
async fn ws(
    State(state): State<Shared>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    if headers
        .get("origin")
        .and_then(|o| o.to_str().ok())
        .is_some_and(|o| o != state.local_url && !o.starts_with("http://localhost:"))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    upgrade.on_upgrade(move |socket| async move {
        let (mut sender,mut receiver)=socket.split(); let mut events=state.events.subscribe();
        let mut status=state.status().await; status["type"]=json!("status");
        if sender.send(axum::extract::ws::Message::Text(status.to_string().into())).await.is_err() {return;}
        loop {tokio::select! {
            event=events.recv()=>match event {Ok(v)=>if sender.send(axum::extract::ws::Message::Text(v.to_string().into())).await.is_err(){break;}, Err(broadcast::error::RecvError::Lagged(_))=>continue, Err(_)=>break},
            msg=receiver.next()=>match msg {Some(Ok(axum::extract::ws::Message::Ping(v)))=>{if sender.send(axum::extract::ws::Message::Pong(v)).await.is_err(){break;}},Some(Ok(axum::extract::ws::Message::Close(_)))|None|Some(Err(_))=>break,_=>{}}
        }}
    })
}
async fn public_embed(
    State(s): State<Shared>,
    Path(slug): Path<String>,
    req: Request<Body>,
) -> ApiResult {
    serve_media(s, "c", &slug, true, req).await
}
async fn public_video(
    State(s): State<Shared>,
    Path(slug): Path<String>,
    req: Request<Body>,
) -> ApiResult {
    serve_media(s, "v", &slug, true, req).await
}
async fn public_thumb(
    State(s): State<Shared>,
    Path(slug): Path<String>,
    req: Request<Body>,
) -> ApiResult {
    serve_media(s, "t", &slug, true, req).await
}
async fn local_media(
    State(s): State<Shared>,
    Path((kind, slug)): Path<(String, String)>,
    req: Request<Body>,
) -> ApiResult {
    if ["styles", "scripts", "fonts"].contains(&kind.as_str()) {
        if slug.contains('/') || slug == ".." {
            return Err(missing());
        }
        return file(asset_root().join(kind).join(slug), req).await;
    }
    serve_media(s, &kind, &slug, false, req).await
}
async fn serve_media(
    s: Shared,
    kind: &str,
    reference: &str,
    public: bool,
    req: Request<Body>,
) -> ApiResult {
    if !["c", "v", "t", "tf", "i", "it"].contains(&kind) || (public && kind == "tf") {
        return Err(missing());
    }
    if public && !s.cfg.read().await.sharing.enabled {
        return Err(missing());
    }
    let image = kind == "i" || kind == "it";
    let exact = if !public && (image || s.files.read().await.contains_key(reference)) {
        Some(reference.to_owned())
    } else {
        s.tokens.lock().await.as_object().and_then(|m| {
            m.iter()
                .find(|(_, v)| v.as_str() == Some(reference))
                .map(|(k, _)| k.clone())
        })
    };
    let slug = if let Some(slug) = exact {
        slug
    } else if kind == "v"
        && [".mp4", ".mkv"]
            .iter()
            .any(|ext| reference.to_lowercase().ends_with(ext))
    {
        let stem = &reference[..reference.len() - 4];
        if !public && s.files.read().await.contains_key(stem) {
            stem.to_owned()
        } else {
            s.tokens
                .lock()
                .await
                .as_object()
                .and_then(|m| {
                    m.iter()
                        .find(|(_, v)| v.as_str() == Some(stem))
                        .map(|(k, _)| k.clone())
                })
                .ok_or_else(missing)?
        }
    } else {
        return Err(missing());
    };
    let path = if image {
        s.images.read().await.get(&slug).cloned()
    } else {
        s.files.read().await.get(&slug).cloned()
    }
    .ok_or_else(missing)?;
    if kind == "tf" {
        let query = req.uri().query().unwrap_or("").to_owned();
        return trim_frame(s, &path, &query).await;
    }
    if kind == "c" {
        let (base, _) = s.public_base().await;
        let meta = s.meta(&path).await;
        let cfg = s.cfg.read().await;
        let color = cfg.sharing.embed_color.clone();
        return Ok(Html(format!("<!doctype html><html><head><meta charset=\"utf-8\"><title>{0} · Vice</title><meta property=\"og:title\" content=\"{0}\"><meta property=\"og:type\" content=\"video.other\"><meta property=\"og:video\" content=\"{1}/v/{2}\"><meta property=\"og:video:type\" content=\"video/mp4\"><meta property=\"og:video:width\" content=\"{3}\"><meta property=\"og:video:height\" content=\"{4}\"><meta property=\"og:image\" content=\"{1}/t/{2}\"><meta name=\"theme-color\" content=\"{5}\"><meta name=\"twitter:card\" content=\"player\"></head><body style=\"background:#111;color:#eee;margin:0\"><video controls autoplay playsinline style=\"width:100%;height:100vh\" src=\"/v/{2}\" poster=\"/t/{2}\"></video></body></html>",html(&slug),html(&base),enc(reference),meta["width"],meta["height"],html(&color))).into_response());
    }
    if kind == "t" || kind == "it" {
        let width = req.uri().query()
            .and_then(|query| query.split('&').find_map(|part| part.strip_prefix("w=")))
            .and_then(|value| value.parse::<u32>().ok())
            .filter(|width| matches!(width, 160 | 320 | 1280))
            .unwrap_or(1280);
        let suffix = format!("_{width}");
        let identity = s.identity(&path).await;
        if let Some(identity) = identity {
            let cache_key = indexed_cache_key(&s, &path).await;
            let current = cache_dir().join("thumbs").join(format!(
                "{}{}.jpg", cache_key, suffix
            ));
            if revision(&current).0 > 0 {
                return thumbnail_file(current, identity, req).await;
            }
        }
        if s.thumbnails_paused() {
            return Err(ApiError(
                StatusCode::SERVICE_UNAVAILABLE,
                "thumbnail preparation paused during playback; retry".into(),
            ));
        }
        let args = vec![
            "ffmpeg".into(),
            "-hide_banner".into(),
            "-loglevel".into(),
            "error".into(),
            "-threads".into(),
            "1".into(),
            "-filter_threads".into(),
            "1".into(),
            "-probesize".into(),
            "524288".into(),
            "-analyzeduration".into(),
            "200000".into(),
            "-i".into(),
            path.to_string_lossy().into(),
            "-map".into(),
            "0:v:0".into(),
            "-an".into(),
            "-sn".into(),
            "-dn".into(),
            "-frames:v".into(),
            "1".into(),
            "-vf".into(),
            format!("scale=w='min({},iw)':h='min({},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2", width, width * 9 / 16),
            "-q:v".into(),
            "6".into(),
            "-threads:v".into(),
            "1".into(),
            "-f".into(),
            "image2".into(),
        ];
        let thumb = match cached_media(&s, &path, "thumbs", "jpg", &suffix, args, 60, false).await {
            Ok(path) => path,
            Err(error) if error.downcast_ref::<ThumbnailPaused>().is_some() => {
                return Err(ApiError(StatusCode::SERVICE_UNAVAILABLE, error.to_string()));
            }
            Err(error) => return Err(error.into()),
        };
        return match identity {
            Some(identity) => thumbnail_file(thumb, identity, req).await,
            None => file(thumb, req).await,
        };
    }
    if kind == "v" {
        if let Ok(mut at) = s.last_video_request.lock() {
            *at = Some(Instant::now());
        }
        let requested = req
            .uri()
            .query()
            .and_then(|q| q.split('&').find_map(|p| p.strip_prefix("proxy=")));
        if !public && matches!(requested, Some("1" | "webm" | "small")) {
            let meta = s.meta(&path).await;
            let webm = requested == Some("webm");
            if webm
                || requested == Some("small")
                || !matches!(
                    meta["vcodec"].as_str(),
                    Some("h264" | "vp8" | "vp9" | "av1")
                )
            {
                if !webm
                    && requested != Some("small")
                    && let Some(identity) = s.identity(&path).await
                {
                    let legacy = cache_dir().join("proxies").join(format!(
                        "{}_{}_{}_v2.mp4",
                        path.file_stem().unwrap_or_default().to_string_lossy(),
                        identity.size,
                        identity.mtime_ns
                    ));
                    if revision(&legacy).0 > 0 {
                        return video_file(s, legacy, req).await;
                    }
                }
                let mut args: Vec<String> = [
                    "ffmpeg",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-nostats",
                    "-threads",
                    "2",
                    "-filter_threads",
                    "1",
                    "-i",
                ]
                .map(str::to_owned)
                .to_vec();
                args.extend([path.to_string_lossy().into(),"-map".into(),"0:v:0".into(),"-map".into(),"0:a:0?".into(),"-vf".into(),"scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=30".into(),"-threads:v".into(),"2".into()]);
                let ext = if webm {
                    args.extend(
                        [
                            "-c:v",
                            "libvpx",
                            "-deadline",
                            "realtime",
                            "-cpu-used",
                            "8",
                            "-b:v",
                            "1800k",
                            "-crf",
                            "12",
                            "-g",
                            "60",
                            "-pix_fmt",
                            "yuv420p",
                            "-c:a",
                            "libopus",
                            "-b:a",
                            "96k",
                            "-f",
                            "webm",
                        ]
                        .map(str::to_owned),
                    );
                    "webm"
                } else {
                    args.extend(
                        [
                            "-c:v",
                            "libx264",
                            "-b:v",
                            "1800k",
                            "-maxrate",
                            "2200k",
                            "-bufsize",
                            "3600k",
                            "-preset",
                            "veryfast",
                            "-crf",
                            "23",
                            "-pix_fmt",
                            "yuv420p",
                            "-c:a",
                            "aac",
                            "-b:a",
                            "160k",
                            "-movflags",
                            "+faststart",
                        ]
                        .map(str::to_owned),
                    );
                    "mp4"
                };
                return crate::stream_preview::serve(s, path, args, ext, req)
                    .await
                    .map_err(ApiError::from);
            }
        }
        return serve_video_file(s, path, req, !public).await;
    }
    let mime = crate::media_names::mime(&s.media_format(&path).await);
    let mut response = file(path, req).await?;
    if let Some(mime) = mime {
        response.headers_mut().insert(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static(mime),
        );
    }
    Ok(response)
}

/// Fallback for a pending trim when WebKit cannot capture its selected frame.
/// Never reuse the ordinary thumbnail: it may show discarded footage.
async fn trim_frame(s: Shared, path: &FsPath, query: &str) -> ApiResult {
    let at = query.split('&').find_map(|part| part.strip_prefix("at="))
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value >= 0.0 && *value <= 86_400.0)
        .ok_or_else(|| bad("invalid trim frame time"))?;
    let version = query.split('&').find_map(|part| part.strip_prefix("v="))
        .ok_or_else(|| bad("trim frame revision is required"))?;
    let indexed = s.identity(path).await.ok_or_else(missing)?;
    if version != video_revision(indexed)
        && version != format!("{}-{}", indexed.size, indexed.mtime_ns)
    {
        return Err(bad("clip changed before trim frame capture"));
    }
    if let Some(duration) = s.cached_meta(path).await.and_then(|meta| meta["duration"].as_f64())
        && at > duration + 0.1 {
        return Err(bad("trim frame extends beyond the clip"));
    }
    let owned = path.to_path_buf();
    let before = tokio::task::spawn_blocking(move || media::FileIdentity::read(&owned)).await
        .map_err(anyhow::Error::from)?.map_err(anyhow::Error::from)?;
    if before != indexed { return Err(bad("clip changed before trim frame capture")); }
    // A selected trim frame must not wait behind cold gallery thumbnails.
    let _slot = s.trim_frame_slots.acquire().await.map_err(anyhow::Error::from)?;
    let args = ["ffmpeg".to_owned(), "-hide_banner".into(), "-loglevel".into(), "error".into(),
        "-threads".into(), "1".into(), "-ss".into(), at.to_string(), "-i".into(),
        path.to_string_lossy().into_owned(), "-map".into(), "0:v:0".into(), "-an".into(),
        "-sn".into(), "-dn".into(), "-frames:v".into(), "1".into(), "-vf".into(),
        "scale=w='min(320,iw)':h='min(180,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2".into(),
        "-q:v".into(), "6".into(), "-threads:v".into(), "1".into(), "-f".into(),
        "image2pipe".into(), "-vcodec".into(), "mjpeg".into(), "pipe:1".into()];
    let output = media::run_command(&args, 30.0).await?;
    let owned = path.to_path_buf();
    let after = tokio::task::spawn_blocking(move || media::FileIdentity::read(&owned)).await
        .map_err(anyhow::Error::from)?.map_err(anyhow::Error::from)?;
    if after != before || !output.status.success() || output.stdout.is_empty() {
        return Err(bad("could not capture the selected trim frame"));
    }
    let mut response = Response::new(Body::from(output.stdout));
    response.headers_mut().insert(axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static("image/jpeg"));
    response.headers_mut().insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static("no-store"));
    Ok(response)
}
/// A thumbnail URL contains the source revision. Cache its small response in
/// the browser instead of making the Wi-Fi client refetch on every visit.
async fn thumbnail_file(
    path: PathBuf,
    identity: media::FileIdentity,
    req: Request<Body>,
) -> ApiResult {
    let revision = format!("{}-{}", identity.size, identity.mtime_ns);
    let version = req
        .uri()
        .query()
        .and_then(|query| query.split('&').find_map(|part| part.strip_prefix("v=")));
    let cache = match version {
        Some(version) if version == revision => "private, max-age=31536000, immutable",
        Some(_) => "no-store",
        None => "no-cache",
    };
    let mut response = file(path, req).await?;
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static(cache),
    );
    Ok(response)
}

pub(crate) async fn indexed_cache_key(s: &Shared, path: &FsPath) -> String {
    if let Some(identity) = s.identity(path).await {
        identity_cache_key(path, identity)
    } else {
        filesystem_cache_key(path).await.unwrap_or_else(|_| identity_cache_key(path, Default::default()))
    }
}
struct VideoActivity(Shared);
#[derive(Debug)]
struct ThumbnailPaused;
impl std::fmt::Display for ThumbnailPaused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("thumbnail preparation paused during playback; retry")
    }
}
impl std::error::Error for ThumbnailPaused {}
impl Drop for VideoActivity {
    fn drop(&mut self) {
        self.0
            .active_video_streams
            .fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
        if let Ok(mut at) = self.0.last_video_request.lock() {
            *at = Some(Instant::now());
        }
    }
}
pub(crate) async fn video_file(state: Shared, path: PathBuf, req: Request<Body>) -> ApiResult {
    // Completed previews have their own persistent cache and different bytes.
    // An original's viewer session must never replace a converted response.
    serve_video_file(state, path, req, false).await
}
async fn serve_video_file(
    state: Shared,
    path: PathBuf,
    req: Request<Body>,
    private: bool,
) -> ApiResult {
    // Opening a file on a network share can itself take seconds. Count the
    // request before that wait so background hydration and thumbnail work do
    // not resume while playback is still trying to start.
    state
        .active_video_streams
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let activity = VideoActivity(state.clone());
    let mime = crate::media_names::mime(&state.media_format(&path).await);
    let session = req
        .uri()
        .query()
        .filter(|_| private)
        .and_then(|query| {
            query
                .split('&')
                .find_map(|part| part.strip_prefix("playback_session="))
        })
        .map(str::to_owned);
    let response = if let Some(id) = session {
        state.playback_sessions.serve(&id, req, mime).await?
    } else {
        crate::media_stream::serve_as(path, req, mime).await?
    };
    Ok(response.map(move |body| {
        Body::from_stream(body.into_data_stream().map(move |chunk| {
            let _keep_alive = &activity;
            chunk
        }))
    }))
}
fn audio_extraction_args(path: &FsPath, index: usize, copy: bool) -> Vec<String> {
    let mut args = vec![
        "ffmpeg".into(),
        "-loglevel".into(),
        "error".into(),
        "-i".into(),
        path.to_string_lossy().into(),
        "-map".into(),
        format!("0:a:{index}"),
        "-vn".into(),
        "-c:a".into(),
        if copy { "copy" } else { "aac" }.into(),
    ];
    if !copy {
        args.extend(["-b:a".into(), "192k".into()]);
    }
    args.extend(["-f".into(), "ipod".into()]);
    args
}

const WAVEFORM_BUCKETS: usize = 160;
const WAVEFORM_SAMPLE_RATE: u64 = 48_000;
const WAVEFORM_MAX_SECONDS: f64 = 8.0 * 60.0 * 60.0;

/// Decode bounded stereo samples incrementally so opposite-phase channels do not cancel.
async fn decode_waveform(source: &FsPath, index: usize, duration: f64) -> Result<Vec<f32>> {
    if !duration.is_finite() || duration <= 0.0 || duration > WAVEFORM_MAX_SECONDS {
        bail!("recording duration is not supported for waveform generation");
    }
    let expected_frames = (duration * WAVEFORM_SAMPLE_RATE as f64).ceil().max(1.0) as u64;
    let mut child = Command::new("ffmpeg")
        .args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-threads",
            "1",
            "-filter_threads",
            "1",
            "-i",
        ])
        .arg(source)
        .args([
            "-map",
            &format!("0:a:{index}"),
            "-t",
            &duration.to_string(),
            "-vn",
            "-af",
            "aresample=48000:async=1:first_pts=0",
            "-ac",
            "2",
            "-ar",
            "48000",
            "-f",
            "s16le",
            "pipe:1",
        ])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("start waveform decoder")?;
    // Waveforms are optional background work; avoid competing with playback.
    if let Some(pid) = child.id() {
        unsafe {
            libc::setpriority(libc::PRIO_PROCESS, pid, 10);
        }
    }
    let mut output = child
        .stdout
        .take()
        .context("waveform decoder output unavailable")?;
    let decode = async {
        let mut peaks = vec![0.0_f32; WAVEFORM_BUCKETS];
        let mut pending = Vec::with_capacity(8196);
        let mut buffer = [0_u8; 8192];
        let mut frame = 0_u64;
        loop {
            let read = output.read(&mut buffer).await?;
            if read == 0 {
                break;
            }
            pending.extend_from_slice(&buffer[..read]);
            let consumed = pending.len() / 4 * 4;
            for sample in pending[..consumed].as_chunks::<4>().0 {
                let left = i16::from_le_bytes([sample[0], sample[1]]) as f32;
                let right = i16::from_le_bytes([sample[2], sample[3]]) as f32;
                let bucket = ((frame.saturating_mul(WAVEFORM_BUCKETS as u64) / expected_frames)
                    as usize)
                    .min(WAVEFORM_BUCKETS - 1);
                peaks[bucket] = peaks[bucket].max(left.abs().max(right.abs()) / 32768.0);
                frame += 1;
            }
            pending.drain(..consumed);
        }
        let status = child.wait().await?;
        if !status.success() || frame == 0 {
            bail!("could not decode the audio waveform");
        }
        Ok::<_, anyhow::Error>(peaks)
    };
    tokio::time::timeout(Duration::from_secs(120), decode)
        .await
        .context("waveform generation timed out")?
}

async fn cached_waveform(
    s: &Shared,
    source: &FsPath,
    index: usize,
    duration: f64,
) -> Result<Vec<f32>> {
    cached_waveform_in(s, &cache_dir(), source, index, duration).await
}

async fn cached_waveform_in(
    s: &Shared,
    root: &FsPath,
    source: &FsPath,
    index: usize,
    duration: f64,
) -> Result<Vec<f32>> {
    let key = filesystem_cache_key(source).await?;
    let target = root.join("waveforms").join(format!("{key}-v2-{index}.json"));
    let lock = s.cache_lock(&target).await;
    let _guard = lock.lock().await;
    if tokio::fs::metadata(&target)
        .await
        .is_ok_and(|m| m.len() <= 8192)
        && let Ok(bytes) = tokio::fs::read(&target).await
        && let Ok(peaks) = serde_json::from_slice::<Vec<f32>>(&bytes)
        && peaks.len() == WAVEFORM_BUCKETS
        && peaks
            .iter()
            .all(|p| p.is_finite() && (0.0..=1.0).contains(p))
    {
        return Ok(peaks);
    }
    let _slot = tokio::time::timeout(Duration::from_secs(30), s.waveform_slots.acquire())
        .await
        .context("waveform generation queue timed out")??;
    let peaks = decode_waveform(source, index, duration).await?;
    if filesystem_cache_key(source).await? != key {
        bail!("the clip changed while its waveform was being prepared; retry");
    }
    tokio::fs::create_dir_all(target.parent().context("waveform cache directory")?).await?;
    let temporary =
        MediaTemp(target.with_file_name(format!(".{}.json", uuid::Uuid::new_v4().simple())));
    tokio::fs::write(&temporary.0, serde_json::to_vec(&peaks)?).await?;
    tokio::fs::rename(&temporary.0, &target).await?;
    Ok(peaks)
}

/// Publish complete cache files atomically, deduplicate concurrent requests, and
/// reject a result whose source was edited while FFmpeg was reading it.
#[allow(clippy::too_many_arguments)]
async fn cached_media(
    s: &Shared,
    source: &FsPath,
    kind: &str,
    ext: &str,
    extra: &str,
    mut args: Vec<String>,
    seconds: u64,
    transcode: bool,
) -> Result<PathBuf> {
    let player_generation = s.player_request_generation.load(std::sync::atomic::Ordering::Acquire);
    let key = indexed_cache_key(s, source).await;
    let target = cache_dir().join(kind).join(format!("{key}{extra}.{ext}"));
    let lock = s.cache_lock(&target).await;
    let _guard = lock.lock().await;
    if revision(&target).0 > 0 && (kind != "discord" || validated_discord_cache(s, &target).await?)
    {
        return Ok(target);
    }
    let _slot = if kind == "audio-previews" {
        s.audio_preview_slots.acquire().await?
    } else if transcode {
        s.transcodes.acquire().await?
    } else {
        // Queue cold visible thumbnails instead of rejecting every request
        // that cannot start within 50ms and forcing exponential client retries.
        let slot = s.thumbnail_slots.acquire().await?;
        if s.thumbnails_paused() {
            return Err(ThumbnailPaused.into());
        }
        slot
    };
    tokio::fs::create_dir_all(target.parent().context("cache parent")?).await?;
    let tmp = MediaTemp(target.with_file_name(format!(".{}.{ext}", uuid::Uuid::new_v4().simple())));
    args.extend(["-y".into(), tmp.0.to_string_lossy().into_owned()]);
    if kind == "proxies" || kind == "discord" {
        run_preview_process(
            s,
            source,
            args,
            seconds,
            if kind == "discord" {
                "discord_progress"
            } else {
                "preview_progress"
            },
        )
        .await?;
    } else if kind == "thumbs" {
        run_thumbnail_until_playback(s, args, seconds, player_generation).await?;
    } else {
        run_command(args, seconds).await?;
    }
    let owned = source.to_path_buf();
    let current = tokio::task::spawn_blocking(move || cache_key(&owned)).await?;
    if key != current || revision(&tmp.0).0 == 0 {
        bail!("the clip changed while its preview was being prepared; retry");
    }
    tokio::fs::rename(&tmp.0, &target).await?;
    if kind == "discord" {
        remember_validated_discord(s, &target).await?;
    } else if kind == "audio-previews" {
        prune_audio_previews(&target).await;
    }
    Ok(target)
}

// Keep recent mixes available for range requests and repeated adjustments.
async fn prune_audio_previews(current: &FsPath) {
    const KEEP_OTHER_PREVIEWS: usize = 7;
    let Some(directory) = current.parent() else {
        return;
    };
    let Ok(mut entries) = tokio::fs::read_dir(directory).await else {
        return;
    };
    let mut completed = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        if entry.file_name().to_string_lossy().starts_with('.') || entry.path() == current {
            continue;
        }
        if let Ok(metadata) = entry.metadata().await
            && metadata.is_file()
        {
            completed.push((
                metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                entry.path(),
            ));
        }
    }
    completed.sort_unstable_by_key(|entry| std::cmp::Reverse(entry.0));
    for (_, path) in completed.into_iter().skip(KEEP_OTHER_PREVIEWS) {
        let _ = tokio::fs::remove_file(path).await;
    }
}

async fn run_preview_process(
    state: &Shared,
    source: &FsPath,
    args: Vec<String>,
    seconds: u64,
    event: &str,
) -> Result<()> {
    let mut failure = None;
    let mut corrupt_encoders = HashSet::new();
    let candidates = if event == "discord_progress" {
        let prefer_gpu_decode = state
            .cached_meta(source)
            .await
            .is_some_and(|meta| matches!(meta["vcodec"].as_str(), Some("hevc" | "h265")));
        crate::encoding::discord_command_candidates_for(&args, prefer_gpu_decode).await
    } else {
        crate::encoding::command_candidates(&args).await
    };
    for candidate in candidates {
        let encoder = crate::encoding::video_encoder(&candidate)
            .unwrap_or("unknown")
            .to_owned();
        if corrupt_encoders.contains(&encoder) {
            continue;
        }
        let output = candidate.last().map(PathBuf::from);
        match run_media_attempt(state, source, candidate, seconds, event).await {
            Ok(()) => {
                if event == "discord_progress" {
                    let output = output.context("Discord conversion has no output")?;
                    if let Err(error) = crate::encoding::validate_video_stream(
                        &output,
                        Duration::from_secs(seconds),
                    )
                    .await
                    {
                        // Retrying the same damaged rate-control path with a
                        // different input reader cannot repair its bitstream.
                        corrupt_encoders.insert(encoder.clone());
                        crate::encoding::reject_discord_encoder(&encoder).await;
                        let _ = tokio::fs::remove_file(&output).await;
                        tracing::warn!(%encoder, %error, "Converted video is malformed; trying another GPU encoder");
                        failure = Some(error);
                        continue;
                    }
                }
                return Ok(());
            }
            Err(error) => {
                if *state.shutdown.borrow() {
                    return Err(error);
                }
                tracing::warn!(%encoder, %error, task=event, "video encoder failed; trying the next available encoder");
                failure = Some(error);
            }
        }
    }
    Err(failure.unwrap_or_else(|| anyhow::anyhow!("no preview encoder available")))
}

pub(crate) async fn run_preview_attempt(
    state: &Shared,
    source: &FsPath,
    args: Vec<String>,
    seconds: u64,
) -> Result<()> {
    run_media_attempt(state, source, args, seconds, "preview_progress").await
}
async fn run_media_attempt(
    state: &Shared,
    source: &FsPath,
    args: Vec<String>,
    seconds: u64,
    event: &str,
) -> Result<()> {
    run_media_attempt_for(state, source, args, seconds, event, None, None).await
}
async fn run_media_attempt_for(
    state: &Shared,
    source: &FsPath,
    mut args: Vec<String>,
    seconds: u64,
    event: &str,
    expected_duration: Option<f64>,
    job_id: Option<&str>,
) -> Result<()> {
    use tokio::io::AsyncReadExt;
    let slug = state.media_id(source, false).await;
    let duration = expected_duration.unwrap_or(
        state
            .cached_meta(source)
            .await
            .and_then(|v| v["duration"].as_f64())
            .unwrap_or(0.0),
    );
    let encoder = crate::encoding::video_encoder(&args)
        .unwrap_or("stream copy")
        .to_owned();
    tracing::info!(%encoder, task=event, %slug, "Preparing video conversion");
    args.splice(1..1, ["-progress".into(), "pipe:1".into()]);
    let mut command = Command::new(&args[0]);
    command
        .args(&args[1..])
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = command.spawn()?;
    let mut lines = BufReader::new(child.stdout.take().context("preview stdout")?).lines();
    let mut stderr = child.stderr.take().context("preview stderr")?;
    state.emit(
        json!({"type":event,"slug":slug,"job_id":job_id,"encoder":encoder,"phase":"encoding","progress":0.0}),
    );
    let advanced = std::sync::Mutex::new(Instant::now());
    let progress = async {
        let mut furthest = -1.0_f64;
        let mut last = Instant::now() - Duration::from_secs(1);
        while let Some(line) = lines.next_line().await? {
            if let Some(fraction) = editor::parse_progress(&line, duration) {
                if fraction > furthest {
                    furthest = fraction;
                    *advanced.lock().unwrap() = Instant::now();
                }
                if last.elapsed() >= Duration::from_millis(200) {
                    state.emit(
                        json!({"type":event,"slug":slug,"job_id":job_id,"encoder":encoder,"phase":"encoding","progress":fraction}),
                    );
                    last = Instant::now();
                }
            }
        }
        Ok::<_, std::io::Error>(())
    };
    let errors = async {
        let mut tail = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let count = stderr.read(&mut chunk).await?;
            if count == 0 {
                break;
            }
            tail.extend_from_slice(&chunk[..count]);
            if tail.len() > 4096 {
                tail.drain(..tail.len() - 4096);
            }
        }
        Ok::<_, std::io::Error>(tail)
    };
    let stalled = async {
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            if advanced.lock().unwrap().elapsed() >= Duration::from_secs(90) {
                break;
            }
        }
    };
    let mut shutdown = state.shutdown.subscribe();
    let (progress, errors, status) = tokio::select! {
        result=tokio::time::timeout(Duration::from_secs(seconds),async{tokio::join!(progress,errors,child.wait())})=>result.context("preview generation timed out")?,
        _=shutdown.changed()=>bail!("video conversion stopped"),
        _=stalled=>bail!("encoder made no progress for 90 seconds"),
    };
    progress?;
    let status = status?;
    let errors = errors?;
    if !status.success() {
        bail!(
            "preview generation failed: {}",
            String::from_utf8_lossy(&errors)
        );
    }
    state.emit(
        json!({"type":event,"slug":slug,"job_id":job_id,"encoder":encoder,"phase":"encoding","progress":1.0}),
    );
    Ok(())
}
pub async fn run_command(args: Vec<String>, seconds: u64) -> Result<()> {
    crate::encoding::run_video_job(&args, Duration::from_secs(seconds)).await
}
async fn run_thumbnail_until_playback(state: &Shared, args: Vec<String>, seconds: u64, generation: u64) -> Result<()> {
    tokio::select! {
        result = run_command(args, seconds) => result,
        _ = async {
            loop {
                if state.player_request_generation.load(std::sync::atomic::Ordering::Acquire) != generation { break; }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        } => Err(ThumbnailPaused.into()),
    }
}
fn start_uninstall() -> ApiResult {
    use std::os::unix::process::CommandExt;
    let managed = |message: &str| Err(ApiError(StatusCode::CONFLICT, message.to_owned()));
    if runtime::in_vice_flatpak() {
        return managed(
            "Remove Vice with: flatpak uninstall io.github.splitshotz.Vice. Recordings remain in their output folders.",
        );
    }
    let executable = std::env::current_exe().map_err(anyhow::Error::from)?;
    if executable.starts_with("/nix/store") {
        return managed(
            "Vice is managed by Nix. Remove services.vice.enable or the package and rebuild.",
        );
    }
    if runtime::which("pacman").is_some()
        && std::process::Command::new("pacman")
            .arg("-Qo")
            .arg(&executable)
            .output()
            .is_ok_and(|out| {
                out.status.success()
                    && String::from_utf8_lossy(&out.stdout).contains("vice-clipper")
            })
    {
        return managed("Vice is managed by pacman. Run: sudo pacman -Rns vice-clipper");
    }
    let prefix = std::env::var_os("VICE_INSTALL_PREFIX")
        .map(PathBuf::from)
        .unwrap_or_else(|| runtime::actual_home_dir().join(".local"));
    if executable.canonicalize().ok() != prefix.join("bin/vice").canonicalize().ok()
        || !prefix.join("bin/vice").is_file()
    {
        return managed(
            "This binary is outside Vice's local user installation. Remove it with the package manager that installed it, or use ./install.sh --uninstall for a source installation.",
        );
    }
    let child = std::process::Command::new(&executable)
        .args(["uninstall", "--yes"])
        .env("VICE_INSTALL_PREFIX", &prefix)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(anyhow::Error::from)?;
    // The separate process stops this daemon through IPC after the HTTP
    // response completes, then removes only installer-owned artifacts.
    ok(json!({"ok":true,"started":true,"pid":child.id()}))
}

async fn api(State(s): State<Shared>, Path(path): Path<String>, req: Request<Body>) -> ApiResult {
    let method = req.method().clone();
    let query = req.uri().query().unwrap_or("").to_owned();
    let headers = req.headers().clone();
    let parts: Vec<&str> = path.split('/').collect();
    let raw = axum::body::to_bytes(req.into_body(), 32 * 1024 * 1024)
        .await
        .map_err(|_| bad("request too large"))?;
    let body = if raw.is_empty() || path.ends_with("/annotate") {
        json!({})
    } else {
        serde_json::from_slice::<Value>(&raw).map_err(|_| bad("invalid JSON"))?
    };
    match (method.as_str(), parts.as_slice()) {
        ("DELETE", ["playback", id]) => {
            s.playback_sessions.close(id);
            ok(json!({"ok":true}))
        }
        ("POST", ["playback", id, "touch"]) => {
            if !s.playback_sessions.touch(id) {
                return Err(missing());
            }
            ok(json!({"ok":true}))
        }
        ("GET", ["status"]) => ok(s.status().await),
        ("POST", ["recording", "start"]) => {
            let mut rec = s.recorder.lock().await;
            s.paused.store(false, std::sync::atomic::Ordering::Relaxed);
            let result = if rec.is_healthy() {
                Ok(())
            } else {
                rec.start().await
            };
            let error = result.err().map(|e| e.to_string());
            *s.recorder_error.write().await = error.clone();
            drop(rec);
            if let Some(error) = error {
                return Err(bad(&error));
            }
            ok(s.status().await)
        }
        ("GET", ["config"]) => {
            ok(serde_json::to_value(s.cfg.read().await.clone()).map_err(anyhow::Error::from)?)
        }
        ("GET", ["matugen-color"]) => {
            let path = crate::config::config_dir().join("matugen-color");
            let color = tokio::fs::read_to_string(path).await.unwrap_or_default();
            let color = color.trim();
            let valid = color.len() == 7
                && color.starts_with('#')
                && color[1..].bytes().all(|b| b.is_ascii_hexdigit());
            ok(json!({"color": if valid { color.to_ascii_lowercase() } else { String::new() }}))
        }
        ("POST", ["config"]) => {
            let previous = s.cfg.read().await.clone();
            let mut value = serde_json::to_value(config::load().unwrap_or(previous.clone()))
                .map_err(anyhow::Error::from)?;
            merge(&mut value, &body);
            let mut cfg: Config = serde_json::from_value(value).map_err(|e| bad(&e.to_string()))?;
            cfg.normalize();
            cfg.validate()?;
            let restart = cfg.sharing.enabled != previous.sharing.enabled
                || cfg.sharing.port != previous.sharing.port
                || cfg.sharing.public_port != previous.sharing.public_port;
            let mut rec = s.recorder.lock().await;
            let changed = serde_json::to_value(&cfg.recording).ok()
                != serde_json::to_value(&previous.recording).ok()
                || cfg.output.directory != previous.output.directory;
            if changed && rec.session_active() {
                return Err(bad("Stop the active recording session before changing recording settings or the output folder."));
            }
            config::save(&cfg)?;
            let result = if changed {
                rec.stop().await?;
                *rec = Recorder::new(cfg.clone());
                if s.paused.load(std::sync::atomic::Ordering::Relaxed) {
                    Ok(())
                } else {
                    rec.start().await
                }
            } else {
                rec.cfg = cfg.clone();
                Ok(())
            };
            *s.cfg.write().await = cfg;
            let err = result.err().map(|e| e.to_string());
            if changed {
                *s.recorder_error.write().await = err.clone();
            }
            s.emit(json!({"type":"config_changed"}));
            s.broadcast_share_links().await;
            ok(json!({"ok":true,"applied":err.is_none(),"warning":err,"restart_required":restart}))
        }
        ("GET", ["app-state"]) => ok(s.app_state.lock().await.clone()),
        ("POST", ["app-state"]) => {
            if !body.is_object() {
                return Err(bad("expected an object"));
            }
            let mut state = s.app_state.lock().await;
            for (k, v) in body.as_object().unwrap() {
                state[k] = v.clone();
            }
            write_json(&data_dir().join("ui_state.json"), &state)?;
            ok(state.clone())
        }
        ("GET", ["displays"]) => {
            let mut cfg = s.cfg.read().await.clone();
            if let Some(backend) = query.strip_prefix("backend=") {
                cfg.recording.backend = backend.into();
            }
            ok(crate::recorder::list_displays(&cfg).await)
        }
        ("GET", ["audio-sources"]) => ok(crate::recorder::list_audio_sources().await),
        ("POST", ["trigger"]) => {
            tokio::spawn(async move {
                let _ = s.save_clip(None).await;
            });
            ok(json!({"ok":true}))
        }
        ("POST", ["quit"]) => {
            let shutdown = s.shutdown.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(200)).await;
                let _ = shutdown.send(true);
            });
            ok(json!({"ok":true}))
        }
        ("POST", ["update", "check"]) => ok(crate::updates::check_update(true)
            .await
            .unwrap_or(Value::Null)),
        ("POST", ["library", "rescan"]) => {
            let added = s.rescan().await;
            let cfg = s.cfg.read().await;
            s.emit(json!({"type":"library_changed","added":added}));
            ok(
                json!({"ok":true,"added":added,"clips":s.files.read().await.len(),"directory":cfg.output.directory,"available":runtime::resolve_path(&cfg.output.directory).is_dir()}),
            )
        }
        ("GET", ["game-icon"]) => {
            let parsed = reqwest::Url::parse(&format!("http://localhost/?{query}"))
                .map_err(anyhow::Error::from)?;
            let name = parsed
                .query_pairs()
                .find(|(key, _)| key == "name")
                .map(|(_, value)| value.into_owned())
                .unwrap_or_default();
            if name.trim().is_empty() || name.len() > 256 {
                return Err(bad("a game name is required"));
            }
            Ok(crate::playlist_icons::serve_game_icon(&name).await)
        }
        ("GET", ["clips"]) => {
            let mut clips = s.clips_json().await;
            clips.sort_by(|a, b| b["created_at"].as_str().cmp(&a["created_at"].as_str()));
            let pending = clips
                .iter()
                .any(|c| c["metadata_pending"] == true);
            if pending {
                s.queue_metadata();
            }
            ok(json!({"clips":clips,"metadata_pending":pending}))
        }
        ("GET", ["images"]) => {
            let files = s.images.read().await.clone();
            let mut images = Vec::new();
            for (slug, p) in files {
                images.push(s.image_json(&slug, &p).await);
            }
            images.sort_by(|a, b| b["created_at"].as_str().cmp(&a["created_at"].as_str()));
            ok(json!({"images":images}))
        }
        (_, [kind, slug, rest @ ..]) if *kind == "clips" || *kind == "images" => {
            media_api(s, kind, slug, rest, &method, body, &query, &raw, &headers).await
        }
        ("GET", ["playlists"]) => {
            ok(json!({"playlists":s.playlists.lock().await.list_playlists()}))
        }
        (_, ["playlists", rest @ ..]) => playlist_api(s, rest, &method, &body).await,
        ("GET", ["editor", "project"]) => {
            let project =
                editor::EditorProjectStore::new(data_dir().join("editor_project.json")).load();
            let mut missing = std::collections::BTreeSet::new();
            if let Some(p) = &project
                && let Some(items) = p["items"].as_array()
            {
                for item in items {
                    if let Some(cid) = item["clipId"].as_str()
                        && !s.files.read().await.contains_key(cid)
                    {
                        missing.insert(cid.to_owned());
                    }
                }
            }
            ok(json!({"project":project,"missing":missing}))
        }
        ("POST", ["editor", "project"]) => {
            if !body["tracks"].is_array() || !body["items"].is_array() {
                return Err(bad("expected a project"));
            }
            editor::EditorProjectStore::new(data_dir().join("editor_project.json")).save(&body)?;
            ok(json!({"ok":true}))
        }
        ("POST", ["editor", "export"]) => start_export(s, body).await,
        ("POST", ["editor", "export", id, "cancel"]) => {
            if s.export_committed
                .load(std::sync::atomic::Ordering::Acquire)
            {
                return Err(ApiError(
                    StatusCode::CONFLICT,
                    "the export has already been saved".into(),
                ));
            }
            let exports = s.export.lock().await;
            if let Some((jid, cancel)) = exports.as_ref()
                && jid == id
            {
                let _ = cancel.send(true);
                return ok(json!({"ok":true}));
            }
            Err(missing())
        }
        ("POST", ["recorder", "install-gsr"]) => {
            if std::env::var_os("FLATPAK_ID").is_none() {
                return Err(ApiError(
                    StatusCode::CONFLICT,
                    "Only the Flatpak installs gpu-screen-recorder itself.".into(),
                ));
            }
            tokio::spawn(async move {
                s.emit(json!({"type":"gsr_install","phase":"installing","percent":null}));
                let result = run_command(
                    vec![
                        "flatpak-spawn".into(),
                        "--host".into(),
                        "flatpak".into(),
                        "install".into(),
                        "--user".into(),
                        "-y".into(),
                        "flathub".into(),
                        "com.dec05eba.gpu_screen_recorder".into(),
                    ],
                    1800,
                )
                .await;
                s.emit(json!({"type":"gsr_install","phase":if result.is_ok(){"done"}else{"error"},"error":result.err().map(|e|e.to_string()),"percent":null}));
            });
            ok(json!({"ok":true}))
        }
        ("POST", ["overlay", "move"]) => {
            s.overlay
                .lock()
                .await
                .moving(body["on"].as_bool().unwrap_or(false))
                .await?;
            ok(json!({"ok":true}))
        }
        ("POST", ["uninstall"]) => start_uninstall(),
        _ => Err(missing()),
    }
}
fn merge(base: &mut Value, over: &Value) {
    if let (Some(b), Some(o)) = (base.as_object_mut(), over.as_object()) {
        for (k, v) in o {
            if let Some(old) = b.get_mut(k) {
                if old.is_object() && v.is_object() && k != "audio_track_volumes" {
                    merge(old, v)
                } else {
                    *old = v.clone();
                }
            }
        }
    }
}
#[allow(clippy::too_many_arguments)]
async fn media_api(
    s: Shared,
    kind: &str,
    slug: &str,
    rest: &[&str],
    method: &Method,
    body: Value,
    query: &str,
    raw: &[u8],
    headers: &HeaderMap,
) -> ApiResult {
    let _edit = if *method == Method::DELETE
        || (*method == Method::POST && matches!(rest, ["rename"] | ["annotate"] | ["favorite"]))
    {
        Some(s.edits.lock().await)
    } else {
        None
    };
    let image = kind == "images";
    let path = if image {
        s.images.read().await.get(slug).cloned()
    } else {
        s.files.read().await.get(slug).cloned()
    }
    .ok_or_else(missing)?;
    let member = if image {
        format!("img:{slug}")
    } else {
        slug.to_owned()
    };
    let highlights = data_dir().join("highlights").join(format!("{slug}.json"));
    match (method.as_str(), rest) {
        ("POST", ["favorite"]) => {
            let favorite = body["favorite"].as_bool().ok_or_else(|| bad("favorite must be a boolean"))?;
            if image {
                let target = path.clone();
                tokio::task::spawn_blocking(move || crate::favorites::write_image(&target, favorite))
                    .await.map_err(anyhow::Error::from)??;
            } else {
                let tags = HashMap::from([("vice_favorite".to_string(), if favorite { "1" } else { "0" }.to_string())]);
                if !media::write_metadata_tags(&path, &tags, 600.0, None).await? {
                    return Err(bad("Could not save favorite in video metadata"));
                }
            }
            let target = path.clone();
            let identity = tokio::task::spawn_blocking(move || media::FileIdentity::read(&target))
                .await.map_err(anyhow::Error::from)?.map_err(anyhow::Error::from)?;
            s.identities.write().await.insert(path.clone(), identity);
            s.forget_media_metadata(&path).await;
            let record = if image { s.image_json(slug, &path).await } else { s.clip_json(slug, &path, true).await };
            s.emit(json!({"type": if image {"image_saved"} else {"clip_saved"}, if image {"image"} else {"clip"}: record.clone()}));
            ok(record)
        }
        ("POST", ["playback-session"]) if !image => {
            s.player_request_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            s.active_video_streams.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let _activity = VideoActivity(s.clone());
            let id = tokio::time::timeout(Duration::from_secs(5), s.playback_sessions.create(path))
                .await.map_err(|_| bad("playback session preparation timed out"))??;
            ok(json!({"id":id}))
        }
        ("GET", []) => ok(if image {
            s.image_json(slug, &path).await
        } else {
            s.clip_json(slug, &path, true).await
        }),
        ("DELETE", []) => {
            let identity = s.identities.read().await.get(&path).copied();
            tokio::fs::remove_file(&path)
                .await
                .map_err(anyhow::Error::from)?;
            s.forget_media_metadata(&path).await;
            if image {
                s.images.write().await.remove(slug);
            } else {
                s.files.write().await.remove(slug);
            }
            s.identities.write().await.remove(&path);
            {
                let mut names = s.managed_names.write().await;
                names.remove(&path);
                write_json(
                    &data_dir().join("media_names.json"),
                    &serde_json::to_value(&*names).map_err(anyhow::Error::from)?,
                )?;
            }
            let mut views = s.views.lock().await;
            if let Some(map) = views.as_object_mut() {
                map.remove(slug);
            }
            write_json(&data_dir().join("views.json"), &views)?;
            drop(views);
            s.playlists.lock().await.on_clip_deleted(&member)?;
            if !image {
                let mut tokens = s.tokens.lock().await;
                if let Some(o) = tokens.as_object_mut() {
                    o.remove(slug);
                }
                write_json(&data_dir().join("share_tokens.json"), &tokens)?;
                let _ = tokio::fs::remove_file(&highlights).await;
                let _ =
                    tokio::fs::remove_file(data_dir().join("keys").join(format!("{slug}.json")))
                        .await;
            }
            editor::EditorProjectStore::new(data_dir().join("editor_project.json"))
                .on_clip_deleted(slug)?;
            s.emit(json!({"type":if image{"image_deleted"}else{"clip_deleted"},"slug":slug}));
            // Unlinking the recording is the only required share operation.
            // Cached derivatives are local orphans now; do not keep the delete
            // request and edit lock waiting for an entire cache-directory walk.
            // Capture the old revision so a new file at this path is untouched.
            if let Some(identity) = identity {
                let prefix = identity_cache_key(&path, identity);
                tokio::spawn(async move {
                    AppState::remove_cached_media(&prefix, true, true).await;
                });
            }
            ok(json!({"ok":true}))
        }
        ("POST", ["rename"]) => {
            let name = body["name"]
                .as_str()
                .ok_or_else(|| bad("name is required"))?;
            if name.is_empty() || name.contains(['/', '\0']) {
                return Err(bad(
                    "invalid clip title: enter a name without a directory path or NUL",
                ));
            }
            let format = s.media_format(&path).await;
            let cached = s.cached_meta(&path).await;
            let source = path.clone();
            let title = name.to_owned();
            let (target, original_identity) = tokio::task::spawn_blocking(move || {
                let identity = media::FileIdentity::read(&source)?;
                crate::media_names::rename_numbered(&source, &title)
                    .map(|target| (target, identity))
            })
            .await
            .map_err(anyhow::Error::from)?
            .map_err(anyhow::Error::from)?;
            if target != path {
                if let Err(error) = s.remember_name(&path, &target, slug, image, &format).await {
                    let _ = tokio::fs::rename(&target, &path).await;
                    return Err(error.into());
                }
                let owned = target.clone();
                let identity =
                    tokio::task::spawn_blocking(move || media::FileIdentity::read(&owned))
                        .await
                        .map_err(anyhow::Error::from)?
                        .map_err(anyhow::Error::from)?;
                if !image && identity == original_identity {
                    reuse_discord_after_rename(
                        &identity_cache_key(&path, original_identity),
                        &identity_cache_key(&target, identity),
                    )
                    .await;
                }
                // Existing clipboard URIs refer to the old cache filename.
                // Keep those files and link the unchanged result to its new key.
                s.invalidate_media_caches(&path, false).await;
                s.identities.write().await.remove(&path);
                s.identities.write().await.insert(target.clone(), identity);
                if image {
                    s.images.write().await.insert(slug.into(), target.clone());
                } else {
                    s.files.write().await.insert(slug.into(), target.clone());
                }
                if let Some(cached) = cached {
                    s.metadata
                        .lock()
                        .await
                        .insert(target.clone(), (identity.size, identity.mtime_ns, cached));
                }
            }
            let value = if image {
                s.image_json(slug, &target).await
            } else {
                s.clip_json(slug, &target, true).await
            };
            s.emit(json!({"type":if image{"image_saved"}else{"clip_saved"},if image{"image"}else{"clip"}:value}));
            ok(value)
        }
        ("POST", ["reveal"]) | ("POST", ["open"]) => {
            let target = if rest[0] == "reveal" {
                path.parent().unwrap_or(&path)
            } else {
                &path
            };
            Command::new("xdg-open")
                .arg(target)
                .spawn()
                .map_err(anyhow::Error::from)?;
            ok(json!({"ok":true}))
        }
        ("POST", ["view"]) => {
            let mut views = s.views.lock().await;
            let n = views[slug].as_u64().unwrap_or(0) + 1;
            views[slug] = json!(n);
            write_json(&data_dir().join("views.json"), &views)?;
            ok(json!({"ok":true,"views":n}))
        }
        ("GET", ["keys"]) => ok(json!({"keys":crate::keys::load_sidecar(slug)})),
        ("GET", ["highlights"]) => ok(json!({"highlights":read_json(&highlights,json!([]))})),
        (_, ["highlights", ids @ ..]) => {
            let mut list = read_json(&highlights, json!([]))
                .as_array()
                .cloned()
                .unwrap_or_default();
            if ids.is_empty() && method == Method::POST {
                let time = body["time"]
                    .as_f64()
                    .filter(|v| v.is_finite() && *v >= 0.0)
                    .ok_or_else(|| bad("invalid highlight time"))?;
                let highlight = json!({"id":chrono::Utc::now().timestamp_micros().to_string(),"time":time,"label":body["label"].as_str().unwrap_or(""),"color":body["color"].as_str().unwrap_or("#0099ff")});
                list.push(highlight.clone());
                list.sort_by(|a, b| {
                    a["time"]
                        .as_f64()
                        .partial_cmp(&b["time"].as_f64())
                        .unwrap_or(std::cmp::Ordering::Equal)
                });
                write_json(&highlights, &json!(list))?;
                return ok(json!({"ok":true,"highlight":highlight}));
            }
            if ids.len() != 1 {
                return Err(missing());
            }
            let index = list
                .iter()
                .position(|h| h["id"].as_str() == Some(ids[0]))
                .ok_or_else(missing)?;
            if method == Method::DELETE {
                list.remove(index);
            } else if method == Method::PATCH {
                for field in ["label", "color", "time"] {
                    if let Some(v) = body.get(field) {
                        list[index][field] = v.clone();
                    }
                }
            } else {
                return Err(missing());
            }
            write_json(&highlights, &json!(list))?;
            ok(json!({"ok":true}))
        }
        ("POST", ["trim"]) => {
            let start = body["start"]
                .as_f64()
                .ok_or_else(|| bad("start is required"))?;
            let end = body["end"].as_f64().ok_or_else(|| bad("end is required"))?;
            if !start.is_finite() || !end.is_finite() || start < 0.0 || end <= start {
                return Err(bad("invalid trim range"));
            }
            let copy = body["copy"].as_bool().unwrap_or(false);
            let job_id = body["job_id"].as_str().filter(|id| !id.is_empty() && id.len() <= 128);
            let identity = filesystem_cache_key(&path).await?;
            s.emit(json!({"type":"trim_progress", "slug":slug, "job_id":job_id, "phase":"queued", "progress":0.0}));
            let clip_lock = {
                let mut locks = s.trim_locks.lock().await;
                locks.retain(|_, lock| lock.strong_count() > 0);
                match locks.get(slug).and_then(std::sync::Weak::upgrade) {
                    Some(lock) => lock,
                    None => {
                        let lock = Arc::new(Mutex::new(()));
                        locks.insert(slug.to_owned(), Arc::downgrade(&lock));
                        lock
                    }
                }
            };
            let _clip_guard = clip_lock.lock().await;
            let slot = s.trim_slots.acquire().await.map_err(anyhow::Error::from)?;
            if filesystem_cache_key(&path).await? != identity {
                return Err(bad("the clip changed while this trim was queued; select the range again"));
            }
            s.emit(json!({"type":"trim_progress", "slug":slug, "job_id":job_id, "phase":"preparing", "progress":0.0}));
            let before: media::MediaInfo =
                serde_json::from_value(s.meta(&path).await).map_err(anyhow::Error::from)?;
            if !copy && start <= 0.000_001 && (end - before.duration).abs() < 0.001 {
                return ok(json!({"ok":true,"slug":slug,"copy":false}));
            }
            let wanted = s.playlists.lock().await.metadata_for(slug, None);
            let tags = HashMap::from([("vice_playlists".into(), wanted)]);

            let final_path = if copy {
                let path = path.clone();
                tokio::task::spawn_blocking(move || trimmed_copy_path(&path)).await.map_err(anyhow::Error::from)?
            } else {
                path.clone()
            };
            let ext = s.media_format(&path).await;
            let staged_path =
                path.with_file_name(format!(".{}.trimming.{ext}", uuid::Uuid::new_v4().simple()));
            let work_dir = cache_dir().join("trims");
            tokio::fs::create_dir_all(&work_dir)
                .await
                .map_err(anyhow::Error::from)?;
            let work = MediaTemp(work_dir.join(format!("{}.{}", uuid::Uuid::new_v4(), ext)));
            let info = retry_trim_when_gpu_busy(&s, slug, job_id, &path, &identity, slot, || {
                media::trim_range_with_runner(&path, &work.0, start, end, &before, &tags, |args| {
                    run_media_attempt_for(&s, &path, args, 900, "trim_progress", Some(end - start), job_id)
                })
            }).await?;
            let (staged, staged_identity) = stage_trim(
                &s,
                slug,
                job_id,
                work,
                staged_path,
                (!copy).then(|| path.clone()),
                TRIM_LIBRARY_IDLE,
            )
            .await?;
            // Encoding and staging can overlap, but publication must not
            // race the final identity check with another file edit.
            let _edit = tokio::time::timeout(TRIM_LIBRARY_IDLE, s.edits.lock())
                .await
                .context("The clip library is busy. Please retry the trim.")?;
            let current = tokio::time::timeout(TRIM_LIBRARY_IDLE, filesystem_cache_key(&path))
                .await
                .context(
                    "The clip library is not responding. Check the library drive and retry.",
                )??;
            if current != identity {
                return Err(bad("the clip changed while it was being trimmed; retry"));
            }
            let new_slug = if copy {
                uuid::Uuid::new_v4().simple().to_string()
            } else {
                slug.to_owned()
            };
            tokio::fs::rename(&staged.0, &final_path)
                .await
                .map_err(anyhow::Error::from)?;
            if copy {
                s.remember_name(&final_path, &final_path, &new_slug, false, &ext)
                    .await?;
            }
            s.invalidate_media(&final_path).await;
            if let Some(keys) = crate::keys::load_sidecar(slug) {
                crate::keys::save_sidecar(
                    &new_slug,
                    &crate::keys::cut_intervals(&keys, start, end),
                )?;
            }
            let kept = trim_highlights(&read_json(&highlights, json!([])), start, end);
            write_json(
                &data_dir()
                    .join("highlights")
                    .join(format!("{new_slug}.json")),
                &json!(kept),
            )?;
            if copy {
                let mut store = s.playlists.lock().await;
                let memberships = store.list_playlists();
                for playlist in memberships {
                    if playlist["clip_slugs"]
                        .as_array()
                        .is_some_and(|ss| ss.iter().any(|v| v == slug))
                    {
                        store.add_clip(playlist["id"].as_str().unwrap_or(""), &new_slug)?;
                    }
                }
                s.emit(json!({"type":"playlists_changed","playlists":store.list_playlists()}));
            }
            s.files
                .write()
                .await
                .insert(new_slug.clone(), final_path.clone());
            s.identities
                .write()
                .await
                .insert(final_path.clone(), staged_identity);
            s.metadata.lock().await.insert(
                final_path.clone(),
                (
                    staged_identity.size,
                    staged_identity.mtime_ns,
                    serde_json::to_value(info).map_err(anyhow::Error::from)?,
                ),
            );
            s.metadata_dirty
                .store(true, std::sync::atomic::Ordering::Relaxed);
            {
                let mut tokens = s.tokens.lock().await;
                if tokens.get(&new_slug).is_none() {
                    tokens[&new_slug] = json!(uuid::Uuid::new_v4().simple().to_string());
                }
                write_json(&data_dir().join("share_tokens.json"), &tokens)?;
            }
            s.flush_metadata(false).await;
            s.emit(
                json!({"type":"clip_saved","clip":s.clip_json(&new_slug,&final_path,false).await}),
            );
            ok(json!({"ok":true,"slug":new_slug,"copy":copy}))
        }
        ("POST", ["frame"]) => {
            let time = body["time"].as_f64().unwrap_or(0.0);
            if !time.is_finite() || time < 0.0 {
                return Err(bad("invalid frame time"));
            }
            let cfg = s.cfg.read().await.clone();
            let dir = runtime::resolve_path(&cfg.output.image_directory);
            tokio::fs::create_dir_all(&dir)
                .await
                .map_err(anyhow::Error::from)?;
            let out = unique_path(&dir, "Vice_Shot", "png");
            run_command(
                vec![
                    "ffmpeg".into(),
                    "-loglevel".into(),
                    "error".into(),
                    "-ss".into(),
                    time.to_string(),
                    "-i".into(),
                    path.to_string_lossy().into(),
                    "-frames:v".into(),
                    "1".into(),
                    "-y".into(),
                    out.to_string_lossy().into(),
                ],
                60,
            )
            .await?;
            s.saved(&out, true).await?;
            let mut value = s.image_json(&s.media_id(&out, true).await, &out).await;
            value["ok"] = json!(true);
            value["copied"] = json!(clipboard(&out, Some("image/png")).await.is_ok());
            ok(value)
        }
        ("POST", ["annotate"]) if image => {
            if !raw.starts_with(b"\x89PNG\r\n\x1a\n") {
                return Err(bad("expected PNG image"));
            }
            let target = path.clone();
            let tmp = target.with_file_name(format!(".{}.png", uuid::Uuid::new_v4().simple()));
            let favorite = crate::favorites::read_image(&path).unwrap_or(false);
            let (_, annotated) = crate::favorites::image_marker(raw, Some(favorite))?;
            tokio::fs::write(&tmp, annotated)
                .await
                .map_err(anyhow::Error::from)?;
            media::probe_media(&tmp).await?;
            tokio::fs::rename(&tmp, &target)
                .await
                .map_err(anyhow::Error::from)?;
            s.remember_name(&path, &target, slug, true, "png").await?;
            s.saved_locked(&target, true).await?;
            ok(s.image_json(slug, &target).await)
        }
        ("GET", ["discord"]) | ("POST", ["copy-file"]) => {
            let copy = if rest[0] == "discord"
                || body["discord"] == true
                || query.split('&').any(|v| v == "discord=1")
            {
                discord_copy(&s, &path).await?
            } else {
                path
            };
            if method == Method::POST {
                clipboard(&copy, None).await?;
                ok(json!({"ok":true}))
            } else {
                ok(
                    json!({"ok":true,"path":copy,"filename":copy.file_name().unwrap_or_default().to_string_lossy(),"size":revision(&copy).0}),
                )
            }
        }
        ("POST", ["copy"]) if image => {
            match s.media_format(&path).await.as_str() {
                "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "avif" => copy_image_as_png(&path).await?,
                "png" => clipboard(&path, Some("image/png")).await?,
                _ => return Err(bad("unsupported clipboard image format")),
            }
            ok(json!({"ok":true}))
        }
        ("POST", ["audio-levels"]) if !image => {
            save_clip_audio_levels(&s, slug, &path, &body).await
        }
        ("GET", ["audio-preview"]) if !image => clip_audio_preview(&s, &path, query, headers).await,
        ("GET", ["waveform", index]) if !image => {
            let index: usize = index.parse().map_err(|_| bad("invalid audio track"))?;
            let meta = s.meta(&path).await;
            if index >= meta["audio_streams"].as_u64().unwrap_or(0) as usize {
                return Err(missing());
            }
            let duration = meta["duration"]
                .as_f64()
                .filter(|d| d.is_finite() && *d > 0.0)
                .ok_or_else(|| bad("recording duration unavailable"))?;
            ok(json!({"peaks": cached_waveform(&s, &path, index, duration).await?}))
        }
        ("GET", ["audio", index]) => {
            let index: usize = index.parse().map_err(|_| bad("invalid audio track"))?;
            let meta = s.meta(&path).await;
            if index >= meta["audio_streams"].as_u64().unwrap_or(0) as usize {
                return Err(missing());
            }
            let codec = match meta["audio_tracks"][index]["codec"].as_str() {
                Some(codec) if !codec.is_empty() => codec.to_owned(),
                _ => media::probe_media(&path)
                    .await
                    .ok()
                    .and_then(|info| {
                        info.audio_tracks
                            .get(index)
                            .and_then(|track| track["codec"].as_str())
                            .map(str::to_owned)
                    })
                    .unwrap_or_default(),
            };
            let args = |copy| audio_extraction_args(&path, index, copy);
            let copy = codec == "aac";
            let result = cached_media(
                &s,
                &path,
                "audio",
                "m4a",
                &format!("-v2-{index}"),
                args(copy),
                600,
                true,
            )
            .await;
            let out = match result {
                Ok(out) => out,
                Err(_) if copy => {
                    cached_media(
                        &s,
                        &path,
                        "audio",
                        "m4a",
                        &format!("-v2-{index}"),
                        args(false),
                        600,
                        true,
                    )
                    .await?
                }
                Err(error) => return Err(error.into()),
            };
            let mut request = Request::new(Body::empty());
            *request.headers_mut() = headers.clone();
            file(out, request).await
        }
        _ => Err(missing()),
    }
}

fn requested_audio_levels(value: &Value) -> Result<BTreeMap<usize, f64>, ApiError> {
    let requested = value
        .as_object()
        .ok_or_else(|| bad("audio levels are required"))?;
    let mut levels = BTreeMap::new();
    for (index, gain) in requested {
        let index = index
            .parse::<usize>()
            .ok()
            .filter(|i| i.to_string() == *index)
            .ok_or_else(|| bad("invalid audio source"))?;
        let gain = gain
            .as_f64()
            .filter(|gain| (0.0..=4.0).contains(gain))
            .ok_or_else(|| bad("audio level must be between 0 and 4"))?;
        if gain != 1.0 {
            levels.insert(index, gain);
        }
    }
    Ok(levels)
}

async fn clip_audio_preview(
    s: &Shared,
    path: &FsPath,
    query: &str,
    headers: &HeaderMap,
) -> ApiResult {
    use sha2::{Digest, Sha256};
    let param = |name| {
        query
            .split('&')
            .filter_map(|pair| pair.split_once('='))
            .find_map(|(key, value)| (key == name).then_some(value))
    };
    let identity = s.identity(path).await.ok_or_else(missing)?;
    if param("v") != Some(video_revision(identity).as_str()) {
        return Err(bad("the clip changed before audio could be previewed"));
    }
    let levels = param("levels").ok_or_else(|| bad("audio levels are required"))?;
    let levels = percent_encoding::percent_decode_str(levels)
        .decode_utf8()
        .map_err(|_| bad("invalid audio levels"))?;
    let requested = serde_json::from_str(&levels).map_err(|_| bad("invalid audio levels"))?;
    let levels = requested_audio_levels(&requested)?;
    let meta = s.meta(path).await;
    let tracks = meta["audio_tracks"]
        .as_array()
        .ok_or_else(|| bad("no audio sources to preview"))?;
    let args = media::audio_preview_args(path, tracks, &levels)
        .map_err(|error| bad(&error.to_string()))?;
    let suffix = format!(
        "-{:x}",
        Sha256::digest(serde_json::to_vec(&levels).map_err(anyhow::Error::from)?)
    );
    let output = cached_media(s, path, "audio-previews", "m4a", &suffix, args, 600, true).await?;
    if s.identity(path).await != Some(identity) {
        return Err(bad("the clip changed while audio was being previewed"));
    }
    let mut request = Request::new(Body::empty());
    *request.headers_mut() = headers.clone();
    file(output, request).await
}

async fn save_clip_audio_levels(s: &Shared, slug: &str, path: &FsPath, body: &Value) -> ApiResult {
    let revision = body["revision"]
        .as_str()
        .ok_or_else(|| bad("clip revision is required"))?;
    let levels = requested_audio_levels(&body["levels"])?;
    if levels.is_empty() {
        return Err(bad("no audio levels changed"));
    }

    let _slot = s.trim_slots.acquire().await.map_err(anyhow::Error::from)?;
    let read_identity = || {
        let path = path.to_path_buf();
        tokio::task::spawn_blocking(move || media::FileIdentity::read(&path))
    };
    let identity = read_identity()
        .await
        .map_err(anyhow::Error::from)?
        .map_err(anyhow::Error::from)?;
    if revision != video_revision(identity) {
        return Err(bad("the clip changed before audio levels could be saved"));
    }
    let before = media::probe_media(path).await?;
    let ext = s.media_format(path).await;
    let staged = MediaTemp(path.with_file_name(format!(
        ".vice-levels-{}.{ext}",
        uuid::Uuid::new_v4().simple()
    )));
    let args = media::audio_level_args(path, &staged.0, &before.audio_tracks, &levels)
        .map_err(|_| bad("invalid audio source"))?;
    run_media_attempt(s, path, args, 900, "audio_levels_progress").await?;
    let after = media::probe_media(&staged.0).await?;
    if before.audio_streams != after.audio_streams || (before.duration - after.duration).abs() > 0.1
    {
        return Err(bad("the edited file failed validation"));
    }
    let metadata = serde_json::to_value(after).map_err(anyhow::Error::from)?;
    let _edit = s.edits.lock().await;
    if s.files
        .read()
        .await
        .get(slug)
        .is_none_or(|current| current != path)
        || read_identity()
            .await
            .map_err(anyhow::Error::from)?
            .map_err(anyhow::Error::from)?
            != identity
    {
        return Err(bad("the clip changed while audio levels were being saved"));
    }
    let original = path.to_path_buf();
    let source = staged.0.clone();
    let target = original.clone();
    let identity = tokio::task::spawn_blocking(move || -> Result<_> {
        preserve_clip_date(&original, &source)?;
        std::fs::set_permissions(&source, std::fs::metadata(&original)?.permissions())?;
        let identity = media::FileIdentity::read(&source)?;
        std::fs::rename(source, target)?;
        Ok(identity)
    })
    .await
    .map_err(anyhow::Error::from)??;
    s.invalidate_media(path).await;
    s.identities.write().await.insert(path.into(), identity);
    s.metadata
        .lock()
        .await
        .insert(path.into(), (identity.size, identity.mtime_ns, metadata));
    s.metadata_dirty
        .store(true, std::sync::atomic::Ordering::Relaxed);
    s.flush_metadata(false).await;
    let clip = s.clip_json(slug, path, true).await;
    s.emit(json!({"type":"clip_saved","clip":clip}));
    ok(json!({"ok":true,"slug":slug,"clip":clip}))
}
#[cfg(test)]
fn safe_name(name: &str) -> Option<String> {
    crate::media_names::valid_filename(name).then(|| name.to_owned())
}
pub fn unique_path(dir: &FsPath, base: &str, ext: &str) -> PathBuf {
    for n in 1.. {
        let p = dir.join(format!("{base}_{n}.{ext}"));
        if !p.exists() {
            return p;
        }
    }
    unreachable!()
}
async fn copy_image_as_png(path: &FsPath) -> Result<()> {
    // Some paste targets only accept image/png. Convert the clipboard payload
    // once so retries can reuse it without changing the library image.
    let png = tempfile::NamedTempFile::new()?;
    let mut ffmpeg = Command::new("ffmpeg");
    ffmpeg
        .args(["-nostdin", "-v", "error", "-i"])
        .arg(path)
        .args([
            "-map",
            "0:v:0",
            "-frames:v",
            "1",
            "-c:v",
            "png",
            "-threads",
            "1",
            "-f",
            "image2pipe",
            "pipe:1",
        ])
        .stdout(png.reopen()?)
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let child = ffmpeg
        .spawn()
        .context("could not start FFmpeg for the clipboard")?;
    let output = tokio::time::timeout(Duration::from_secs(10), child.wait_with_output())
        .await
        .context("image clipboard conversion timed out")??;
    if !output.status.success() {
        bail!(
            "could not convert image for the clipboard: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    if png.as_file().metadata()?.len() == 0 {
        bail!("image clipboard conversion produced no image");
    }
    clipboard(png.path(), Some("image/png")).await
}

async fn clipboard(path: &FsPath, image_mime: Option<&str>) -> Result<()> {
    let inherited = runtime::runtime_env_snapshot();
    let error = match run_clipboard(path, image_mime, &inherited).await {
        Ok(()) => return Ok(()),
        Err(error) => error,
    };

    // The service can start before login, and the compositor can restart while
    // Vice is running. Refresh the helper's environment without changing ours.
    let mut current = inherited.clone();
    let session = tokio::task::spawn_blocking(runtime::user_systemd_env_snapshot).await?;
    if session.contains_key("WAYLAND_DISPLAY") || session.contains_key("DISPLAY") {
        for key in [
            "WAYLAND_DISPLAY",
            "DISPLAY",
            "XAUTHORITY",
            "XDG_RUNTIME_DIR",
        ] {
            if let Some(value) = session.get(key) {
                current.insert(key.into(), value.clone());
            } else if key != "XDG_RUNTIME_DIR" {
                current.remove(key);
            }
        }
        if current != inherited {
            return run_clipboard(path, image_mime, &current).await;
        }
    }
    Err(error)
}

async fn run_clipboard(
    path: &FsPath,
    image_mime: Option<&str>,
    environment: &BTreeMap<String, String>,
) -> Result<()> {
    use std::io::{Read, Seek, Write};

    let mime = image_mime.unwrap_or("text/uri-list");
    let mut command = if environment
        .get("WAYLAND_DISPLAY")
        .is_some_and(|v| !v.is_empty())
    {
        let mut command = Command::new("wl-copy");
        command.args(["--type", mime]);
        command
    } else {
        let mut command = Command::new("xclip");
        command.args(["-selection", "clipboard", "-t", mime, "-i"]);
        command
    };

    let input = if image_mime.is_some() {
        tokio::fs::File::open(path).await?.into_std().await
    } else {
        let mut input = tempfile::tempfile()?;
        write!(
            input,
            "file://{}\r\n",
            percent_encoding::utf8_percent_encode(&path.to_string_lossy(), FILE_URI_ENCODE)
        )?;
        input.rewind()?;
        input
    };
    // Clipboard tools fork a background owner. Regular files avoid pipe EOF
    // waits and let us read diagnostics if the launcher fails.
    let mut stderr = tempfile::tempfile()?;
    for key in [
        "WAYLAND_DISPLAY",
        "DISPLAY",
        "XAUTHORITY",
        "XDG_RUNTIME_DIR",
    ] {
        match environment.get(key).filter(|v| !v.is_empty()) {
            Some(value) => command.env(key, value),
            None => command.env_remove(key),
        };
    }
    let program = command
        .as_std()
        .get_program()
        .to_string_lossy()
        .into_owned();
    let mut child = command
        .stdin(input)
        .stdout(std::process::Stdio::null())
        .stderr(stderr.try_clone()?)
        .kill_on_drop(true)
        .spawn()
        .with_context(|| {
            format!("could not start {program}; install wl-clipboard (Wayland) or xclip (X11)")
        })?;
    let status = tokio::time::timeout(Duration::from_secs(10), child.wait())
        .await
        .with_context(|| format!("{program} did not finish"))??;
    if !status.success() {
        stderr.rewind()?;
        let mut diagnostics = Vec::new();
        stderr.take(4096).read_to_end(&mut diagnostics)?;
        let diagnostics = String::from_utf8_lossy(&diagnostics);
        let diagnostics = diagnostics.trim();
        if diagnostics.is_empty() {
            bail!("{program} exited with {status}; check that your desktop clipboard is available");
        }
        bail!("{program} exited with {status}: {diagnostics}");
    }
    Ok(())
}
async fn reuse_discord_after_rename(old_key: &str, new_key: &str) {
    let directory = cache_dir().join("discord");
    let mut suffixes: Vec<String> = [
        "-budget2",
        "-budget1",
        "",
        "-h264-budget2",
        "-h264-budget1",
        "-h264",
        "-hevc-budget2",
        "-hevc-budget1",
        "-hevc",
    ].into_iter().map(str::to_owned).collect();
    for codec in ["h264", "hevc"] {
        for fps in [24, 30, 50, 60] {
            for budget in ["", "-budget1", "-budget2"] {
                suffixes.push(format!("-{codec}-fps{fps}{budget}"));
            }
        }
    }
    for suffix in suffixes {
        let old = directory.join(format!("{old_key}{suffix}.mp4"));
        let new = directory.join(format!("{new_key}{suffix}.mp4"));
        match tokio::fs::hard_link(&old, &new).await {
            Ok(()) => {}
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::AlreadyExists
                ) => {}
            Err(error) => tracing::debug!(%error, "could not reuse Discord copy after rename"),
        }
    }
}
async fn remember_validated_discord(s: &Shared, path: &FsPath) -> Result<()> {
    let identity = media::FileIdentity::read(path)?;
    let mut valid = s.discord_validated.lock().await;
    if valid.len() >= 2048 {
        valid.clear();
    }
    valid.insert((identity.size, identity.mtime_ns, identity.inode));
    Ok(())
}

// Caller holds the cache file's job lock. Validity belongs to these exact
// bytes, so a replaced/truncated cache file can never inherit an earlier pass.
async fn validated_discord_cache(s: &Shared, path: &FsPath) -> Result<bool> {
    let Ok(identity) = media::FileIdentity::read(path) else {
        return Ok(false);
    };
    let key = (identity.size, identity.mtime_ns, identity.inode);
    if s.discord_validated.lock().await.contains(&key) {
        return Ok(true);
    }
    match crate::encoding::validate_video_stream(path, Duration::from_secs(120)).await {
        Ok(()) => {
            remember_validated_discord(s, path).await?;
            Ok(true)
        }
        Err(error) => {
            tracing::warn!(%error, "Removing an unusable Discord cache copy; original recording is unchanged");
            tokio::fs::remove_file(path).await?;
            s.discord_validated.lock().await.remove(&key);
            Ok(false)
        }
    }
}

async fn discord_copy(s: &Shared, path: &FsPath) -> Result<PathBuf> {
    let size = revision(path).0;
    if size > 0 && size <= editor::DISCORD_MAX_BYTES {
        return Ok(path.to_path_buf());
    }
    let cfg = s.cfg.read().await;
    let codec = cfg.recording.video_codec.clone();
    let fps = cfg.sharing.discord_fps;
    drop(cfg);
    let key = indexed_cache_key(s, path).await;
    // Reuse existing H.264 copies even after enabling HEVC. Compatibility mode
    // deliberately skips HEVC copies; the original recording is never changed.
    let families: &[&str] = if codec == "hevc" {
        &["-hevc", "-h264", ""]
    } else {
        &["-h264", ""]
    };
    for family in families {
        for budget in ["-budget2", "-budget1", ""] {
            let cached = cache_dir()
                .join("discord")
                .join(format!("{key}{family}-fps{fps}{budget}.mp4"));
            let bytes = revision(&cached).0;
            // Older ready copies used a 20 MiB cap; preserve those bytes.
            let limit = if family.is_empty() {
                20 * 1024 * 1024
            } else {
                editor::DISCORD_MAX_BYTES
            };
            if bytes > 0 && bytes <= limit {
                let lock = s.cache_lock(&cached).await;
                let _guard = lock.lock().await;
                if validated_discord_cache(s, &cached).await? {
                    return Ok(cached);
                }
            }
        }
    }
    let meta = s.meta(path).await;
    let duration = meta["duration"]
        .as_f64()
        .filter(|d| *d > 0.0)
        .context("cannot read clip duration")?;
    let (bitrate, audio) = editor::discord_bitrates(
        duration,
        meta["audio_streams"].as_u64().unwrap_or(1) as usize,
    )?;
    // Leave room for hardware rate-control overshoot and MP4 overhead.
    let bitrate = (bitrate * 9 / 10).max(1);
    let args = vec![
        "ffmpeg".into(),
        "-loglevel".into(),
        "error".into(),
        "-i".into(),
        path.to_string_lossy().into(),
        "-map".into(),
        "0:v:0".into(),
        "-map".into(),
        "0:a?".into(),
        "-vf".into(),
        "scale='trunc(min(1280,iw)/2)*2':-2".into(),
        "-r".into(),
        fps.to_string(),
        "-c:v".into(),
        if codec == "hevc" {
            "libx265"
        } else {
            "libx264"
        }
        .into(),
        "-tag:v".into(),
        if codec == "hevc" { "hvc1" } else { "avc1" }.into(),
        // Discord-compatible 8-bit 4:2:0, including when the recording is
        // 10-bit. Older NVIDIA cards cannot accept 10-bit H.264 encode input.
        "-pix_fmt".into(),
        "yuv420p".into(),
        "-preset".into(),
        "fast".into(),
        "-b:v".into(),
        format!("{bitrate}k"),
        "-maxrate".into(),
        format!("{bitrate}k"),
        "-bufsize".into(),
        format!("{}k", editor::discord_buffer_kbps(bitrate)),
        "-c:a".into(),
        "aac".into(),
        "-b:a".into(),
        format!("{audio}k"),
        "-movflags".into(),
        "+faststart".into(),
    ];
    let seconds = (duration * 8.0 + 60.0).clamp(120.0, 1800.0) as u64;
    let mut args = args;
    for attempt in 0..3 {
        let suffix = if attempt == 0 {
            format!("-{codec}-fps{fps}")
        } else {
            format!("-{codec}-fps{fps}-budget{attempt}")
        };
        let out = cached_media(
            s,
            path,
            "discord",
            "mp4",
            &suffix,
            args.clone(),
            seconds,
            true,
        )
        .await?;
        let bytes = revision(&out).0;
        if bytes > 0 && bytes <= editor::DISCORD_MAX_BYTES {
            if codec == "hevc"
                && media::probe_media(&out)
                    .await
                    .is_ok_and(|meta| meta.vcodec == "h264")
            {
                // HEVC can fall back to H.264 on older/busy GPUs. Expose those
                // same bytes to compatibility mode without another encode.
                let fallback = cache_dir()
                    .join("discord")
                    .join(format!("{key}{}.mp4", suffix.replacen("-hevc", "-h264", 1)));
                let _ = tokio::fs::hard_link(&out, fallback).await;
            }
            tracing::info!(path=%out.display(), bytes, "Discord copy ready");
            return Ok(out);
        }
        let _ = tokio::fs::remove_file(&out).await;
        // Some hardware drivers overshoot their requested VBR. Retry using the
        // observed size rather than failing an otherwise valid conversion.
        let ratio = (editor::DISCORD_TARGET_BYTES as f64 / bytes.max(1) as f64 * 0.99).min(0.98);
        for flag in ["-b:v", "-maxrate", "-bufsize"] {
            if let Some(index) = args.iter().position(|arg| arg == flag) {
                let rate = args[index + 1].trim_end_matches('k').parse::<f64>()?;
                args[index + 1] = format!("{}k", (rate * ratio).max(100.0) as u64);
            }
        }
    }
    bail!("could not fit the encoded clip under Discord's file limit; trim it shorter")
}
fn gpu_capacity_error(message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    ["out of memory", "cannot allocate memory", "resource temporarily unavailable", "too many concurrent", "encoder busy"]
        .iter().any(|reason| message.contains(reason))
}

async fn retry_trim_when_gpu_busy<'a, T, F, Fut>(
    state: &'a Shared,
    slug: &str,
    job_id: Option<&str>,
    path: &FsPath,
    identity: &str,
    mut slot: tokio::sync::SemaphorePermit<'a>,
    mut run: F,
) -> std::result::Result<T, ApiError>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    let mut retried_exclusively = false;
    loop {
        match run().await {
            Ok(value) => return Ok(value),
            Err(error) if !retried_exclusively && gpu_capacity_error(&error.to_string()) => {
                // Some GPUs or drivers allow just one encoder session.
                state.emit(json!({"type":"trim_progress", "slug":slug, "job_id":job_id, "phase":"queued", "progress":0.0}));
                drop(slot);
                slot = state.trim_slots.acquire_many(2).await.map_err(anyhow::Error::from)?;
                if filesystem_cache_key(path).await? != identity {
                    return Err(bad("the clip changed while this trim was queued; select the range again"));
                }
                state.emit(json!({"type":"trim_progress", "slug":slug, "job_id":job_id, "phase":"preparing", "progress":0.0}));
                retried_exclusively = true;
            }
            Err(error) => return Err(error.into()),
        }
    }
}

const TRIM_LIBRARY_IDLE: Duration = Duration::from_secs(30);

struct StagedTrim(PathBuf);

impl Drop for StagedTrim {
    fn drop(&mut self) {
        let path = std::mem::take(&mut self.0);
        // A filesystem can block on unlink as well as on writing.
        tokio::task::spawn_blocking(move || {
            let _ = std::fs::remove_file(path);
        });
    }
}

/// Keep slow library I/O off the async runtime. A timed-out worker owns only
/// its private staging path and can never publish over the original clip.
async fn stage_trim(
    state: &Shared,
    slug: &str,
    job_id: Option<&str>,
    source: MediaTemp,
    target: PathBuf,
    preserve_date_from: Option<PathBuf>,
    idle: Duration,
) -> Result<(StagedTrim, media::FileIdentity)> {
    let (progress, mut updates) = watch::channel((0, 0));
    let mut shutdown = state.shutdown.subscribe();
    let mut worker = tokio::task::spawn_blocking(move || {
        let target = StagedTrim(target);
        copy_trim_to_stage(&source.0, &target.0, &progress)?;
        if progress.is_closed() {
            bail!("trim upload stopped");
        }
        if let Some(original) = preserve_date_from {
            preserve_clip_date(&original, &target.0)?;
        }
        let identity = media::FileIdentity::read(&target.0)?;
        Ok((target, identity))
    });
    let emit = |done: u64, total: u64| {
        state.emit(json!({"type":"trim_progress", "slug":slug, "job_id":job_id,
            "encoder":"", "phase":"uploading", "progress":done as f64 / total.max(1) as f64, "bytes":done, "total":total}));
    };
    emit(0, 0);
    loop {
        tokio::select! {
            result = &mut worker => {
                let (target, identity) = result??;
                emit(identity.size, identity.size);
                return Ok((target, identity));
            }
            Ok(()) = updates.changed() => {
                let (done, total) = *updates.borrow_and_update();
                emit(done, total);
            }
            _ = tokio::time::sleep(idle) => {
                bail!("Copying the trim stalled. Check the library drive and retry.");
            }
            _ = shutdown.changed() => bail!("trim upload stopped"),
        }
    }
}

fn copy_trim_to_stage(
    source: &FsPath,
    target: &FsPath,
    progress: &watch::Sender<(u64, u64)>,
) -> Result<()> {
    use std::io::{Read, Write};

    match std::fs::rename(source, target) {
        Ok(()) => return Ok(()),
        Err(error) if error.raw_os_error() == Some(libc::EXDEV) => {}
        Err(error) => return Err(error.into()),
    }
    if progress.is_closed() {
        bail!("trim upload stopped");
    }
    let mut input = std::fs::File::open(source)?;
    let total = input.metadata()?.len();
    let mut output = std::fs::File::options()
        .write(true)
        .create_new(true)
        .open(target)?;
    let mut buffer = vec![0_u8; 4 * 1024 * 1024];
    let mut done = 0;
    let mut last = Instant::now();
    loop {
        if progress.is_closed() {
            bail!("trim upload stopped");
        }
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        output.write_all(&buffer[..count])?;
        done += count as u64;
        if done < total && last.elapsed() >= Duration::from_millis(200) {
            progress.send((done, total))?;
            last = Instant::now();
        }
    }
    output.sync_data()?;
    if done != total {
        bail!("trim upload ended before the completed file was copied");
    }
    Ok(())
}

fn trimmed_copy_path(path: &FsPath) -> PathBuf {
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let ext = path.extension().unwrap_or_default().to_string_lossy();
    let mut target = path.with_file_name(format!("{stem}-trim.{ext}"));
    let mut n = 2;
    while target.exists() {
        target = path.with_file_name(format!("{stem}-trim-{n}.{ext}"));
        n += 1;
    }
    target
}
fn trim_highlights(highlights: &Value, start: f64, end: f64) -> Vec<Value> {
    highlights
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|value| {
                    let time = value["time"].as_f64()?;
                    if !time.is_finite() || time < start || time > end {
                        return None;
                    }
                    let mut value = value.clone();
                    value["time"] = json!(((time - start) * 1000.0).round() / 1000.0);
                    Some(value)
                })
                .collect()
        })
        .unwrap_or_default()
}

async fn playlist_api(s: Shared, parts: &[&str], method: &Method, body: &Value) -> ApiResult {
    let mut store = s.playlists.lock().await;
    let previous = parts.first().and_then(|pid| store.get(pid)).cloned();
    let result = match (method.as_str(), parts) {
        ("POST", []) => {
            if let Some(icon) = body.get("icon")
                && !icon.as_str().is_some_and(crate::playlist_icons::valid_icon)
            {
                return Err(bad("invalid playlist icon"));
            }
            let mut playlist = store.create_custom(
                body["name"].as_str().unwrap_or(""),
                body["emoji"].as_str().unwrap_or(""),
                body["color1"].as_str().unwrap_or(""),
                body["color2"].as_str().unwrap_or(""),
            )?;
            if body.get("icon").is_some() {
                let id = playlist["id"].as_str().context("playlist id")?;
                playlist = store.update_playlist(id, &json!({"icon":body["icon"]}))?;
            }
            json!({"ok":true,"playlist":playlist})
        }
        ("PATCH", [pid]) => json!({"ok":true,"playlist":store.update_playlist(pid,body)?}),
        ("DELETE", [pid]) => {
            store.delete(pid)?;
            json!({"ok":true})
        }
        ("POST", [pid, "clips"]) => {
            let slug = body["slug"]
                .as_str()
                .ok_or_else(|| bad("slug is required"))?;
            let exists = if let Some(stem) = slug.strip_prefix("img:") {
                s.images.read().await.contains_key(stem)
            } else {
                s.files.read().await.contains_key(slug)
            };
            if !exists {
                return Err(missing());
            }
            json!({"ok":true,"playlist":store.add_clip(pid,slug)?})
        }
        ("DELETE", [pid, "clips", slug]) => {
            store.remove_clip(pid, slug)?;
            json!({"ok":true})
        }
        _ => return Err(missing()),
    };
    let artwork_only = method == Method::PATCH
        && previous.as_ref().is_some_and(|before| {
            ["name", "emoji", "color1", "color2"]
                .iter()
                .all(|key| before[key] == result["playlist"][key])
        });
    let playlists = store.list_playlists();
    drop(store);
    s.emit(json!({"type":"playlists_changed","playlists":playlists}));
    // Choosing artwork is a local presentation change, so avoid probing or
    // remuxing the library merely to update an icon.
    let affected: std::collections::HashSet<String> = previous
        .iter()
        .chain(result.get("playlist"))
        .flat_map(|playlist| {
            playlist["clip_slugs"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|slug| slug.as_str().map(str::to_owned))
        })
        .collect();
    if artwork_only || affected.is_empty() {
        return ok(result);
    }
    // Update only members of the changed playlist. Creating an empty playlist
    // or choosing artwork must never scan/remux every video on a remote share.
    tokio::spawn(async move {
        let files: Vec<_> = s
            .files
            .read()
            .await
            .iter()
            .filter(|(slug, _)| affected.contains(*slug))
            .map(|(slug, path)| (slug.clone(), path.clone()))
            .collect();
        for (slug, path) in files {
            // Portable tag remuxes read and write the full recording. Wait
            // for playback's share reads to finish instead of competing for
            // the same Wi-Fi link after a user edits a tag in the player.
            while s.video_busy() && !*s.shutdown.borrow() {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            if *s.shutdown.borrow() {
                break;
            }
            let _tag_write = s.playlist_tag_writes.lock().await;
            let tag = s.playlists.lock().await.metadata_for(&slug, None);
            let existing = media::probe_container_tags(&path).await.unwrap_or_default();
            let old = existing
                .get("vice_playlists")
                .and_then(|v| serde_json::from_str::<Value>(v).ok());
            let new = serde_json::from_str::<Value>(&tag).ok();
            // Revisions differ on each call; compare user-visible fields only.
            let mut old = old.unwrap_or(json!({"playlists":[]}));
            let mut new = new.unwrap_or(json!({"playlists":[]}));
            for value in [&mut old, &mut new] {
                if let Some(ps) = value["playlists"].as_array_mut() {
                    for p in ps {
                        if let Some(o) = p.as_object_mut() {
                            o.remove("rev");
                        }
                    }
                }
            }
            if old != new {
                let tags = HashMap::from([("vice_playlists".into(), tag)]);
                if let Err(e) = media::write_metadata_tags_with_lock(
                    &path,
                    &tags,
                    600.0,
                    Some(1.0),
                    Some(&s.edits),
                )
                .await
                {
                    tracing::warn!(%e,"playlist tag write failed");
                }
            }
        }
    });
    ok(result)
}
/// Drain stderr for the entire process lifetime, retaining only a bounded tail.
/// Stopping the reader at a byte limit can deadlock FFmpeg on a full pipe.
async fn run_export_process(
    state: &Shared,
    args: &[String],
    duration: f64,
    job_id: &str,
    discord: bool,
    cancelled: &mut watch::Receiver<bool>,
) -> Result<()> {
    let mut failure = None;
    let mut corrupt_encoders = HashSet::new();
    let candidates = if discord {
        crate::encoding::discord_command_candidates(args).await
    } else {
        crate::encoding::command_candidates(args).await
    };
    for candidate in candidates {
        if *cancelled.borrow() || *state.shutdown.borrow() {
            bail!("export canceled");
        }
        let encoder = crate::encoding::video_encoder(&candidate)
            .unwrap_or("unknown")
            .to_owned();
        if corrupt_encoders.contains(&encoder) {
            continue;
        }
        match run_export_attempt(state, &candidate, duration, job_id, cancelled).await {
            Ok(()) => {
                if discord {
                    let output = PathBuf::from(candidate.last().context("export output")?);
                    let mut shutdown = state.shutdown.subscribe();
                    let checked = tokio::select! {
                        result = crate::encoding::validate_video_stream(&output, Duration::from_secs(120)) => result,
                        _ = cancelled.changed() => bail!("export canceled"),
                        _ = shutdown.changed() => bail!("export canceled"),
                    };
                    if let Err(error) = checked {
                        corrupt_encoders.insert(encoder.clone());
                        crate::encoding::reject_discord_encoder(&encoder).await;
                        let _ = tokio::fs::remove_file(output).await;
                        tracing::warn!(%encoder, %error, "Discord export contains damaged frames; trying another encoder");
                        failure = Some(error);
                        continue;
                    }
                }
                return Ok(());
            }
            Err(error) => {
                if *cancelled.borrow() || *state.shutdown.borrow() {
                    return Err(error);
                }
                tracing::warn!(%error, "export encoder failed; trying the next available encoder");
                state.emit(json!({"type":"export_progress","job_id":job_id,"progress":0.0}));
                failure = Some(error);
            }
        }
    }
    Err(failure.unwrap_or_else(|| anyhow::anyhow!("no export encoder available")))
}

async fn run_export_attempt(
    state: &Shared,
    args: &[String],
    duration: f64,
    job_id: &str,
    cancelled: &mut watch::Receiver<bool>,
) -> Result<()> {
    use tokio::io::AsyncReadExt;
    if *cancelled.borrow() {
        bail!("export canceled");
    }
    let mut cmd = Command::new(&args[0]);
    cmd.args(&args[1..])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn()?;
    let mut lines = BufReader::new(child.stdout.take().context("export stdout")?).lines();
    let mut stderr = child.stderr.take().context("export stderr")?;
    let errors = tokio::spawn(async move {
        let mut tail = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match stderr.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    tail.extend_from_slice(&chunk[..count]);
                    if tail.len() > 4096 {
                        tail.drain(..tail.len() - 4096);
                    }
                }
            }
        }
        tail
    });
    let mut shutdown = state.shutdown.subscribe();
    let result:Result<_>=async {
        loop{tokio::select!{
            _=cancelled.changed()=>bail!("export canceled"),
            _=shutdown.changed()=>bail!("export canceled during shutdown"),
            line=lines.next_line()=>match line?{Some(line)=>{if let Some(progress)=editor::parse_progress(&line,duration){state.emit(json!({"type":"export_progress","job_id":job_id,"progress":progress}));}},None=>break}
        }}
        tokio::select!{status=child.wait()=>Ok(status?),_=cancelled.changed()=>bail!("export canceled"),_=shutdown.changed()=>bail!("export canceled during shutdown")}
    }.await;
    if result.is_err() {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    drop(lines);
    let stderr = errors.await.unwrap_or_default();
    let status = result?;
    if !status.success() {
        let reason = String::from_utf8_lossy(&stderr);
        if reason.trim().is_empty() {
            bail!("ffmpeg exited with {status}");
        }
        bail!("{reason}");
    }
    Ok(())
}
pub async fn wait_for_export(state: &Shared) {
    loop {
        if state.export.lock().await.is_none() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
async fn start_export(s: Shared, body: Value) -> ApiResult {
    let mut exports = s.export.lock().await;
    if exports.is_some() {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "an export is already running".into(),
        ));
    }
    let raw = body
        .get("project")
        .filter(|v| v.is_object())
        .ok_or_else(|| bad("expected a project"))?;
    let mut sources = HashMap::new();
    if let Some(items) = raw["items"].as_array() {
        for item in items {
            if let Some(id) = item["clipId"].as_str() {
                if sources.contains_key(id) {
                    continue;
                }
                if let Some(path) = s.files.read().await.get(id).cloned() {
                    let m = media::probe_media(&path).await?;
                    sources.insert(
                        id.to_owned(),
                        editor::Source {
                            path,
                            duration: m.duration,
                            width: m.width,
                            height: m.height,
                            has_audio: m.audio_streams > 0,
                            audio_streams: m.audio_streams,
                        },
                    );
                }
            }
        }
    }
    let (project, errors) = editor::validate_project(raw, &sources);
    if !errors.is_empty() {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({"ok":false,"errors":errors})),
        )
            .into_response());
    }
    // Preserve the game only when every source belongs to the same game.
    let source_game = {
        let playlists = s.playlists.lock().await;
        let mut games = sources.keys().map(|id| playlists.game_for(id));
        match games.next().flatten() {
            Some(game) if games.all(|other| other.as_deref() == Some(game.as_str())) => Some(game),
            _ => None,
        }
    };
    let cfg = s.cfg.read().await.clone();
    let library = runtime::resolve_path(&cfg.output.directory);
    let dir = match body["location"].as_str().unwrap_or("library") {
        "videos" => runtime::actual_home_dir().join("Videos"),
        "custom" => {
            let p = body["path"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| bad("a folder is required"))?;
            runtime::resolve_path(p)
        }
        _ => library.clone(),
    };
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(anyhow::Error::from)?;
    let name = if let Some(name) = body["filename"].as_str().filter(|s| !s.is_empty()) {
        editor::sanitize_export_name(name).ok_or_else(|| bad("invalid export name"))?
    } else {
        editor::default_export_name(&dir)
    };
    let final_path = dir.join(name);
    if final_path.exists() {
        return Err(bad("a file with that name already exists"));
    }
    let jid = format!("exp-{}", uuid::Uuid::new_v4().simple());
    let work = cache_dir().join("exports").join(&jid);
    tokio::fs::create_dir_all(&work)
        .await
        .map_err(anyhow::Error::from)?;
    let work_guard = ExportWork(work.clone());
    let temp = dir.join(format!(".{}.export.mp4", uuid::Uuid::new_v4().simple()));
    let fonts = editor::font_dir();
    for (file, text) in editor::text_file_contents(&project, &work) {
        tokio::fs::write(file, text)
            .await
            .map_err(anyhow::Error::from)?;
    }
    #[cfg(feature = "desktop")]
    let burn = if body["keys"] == true {
        Some(crate::key_overlay::build_burn(
            &project,
            &sources,
            &work.join("keys"),
            body["accent"].as_str().unwrap_or("#0099ff"),
        )?)
    } else {
        None
    };
    #[cfg(not(feature = "desktop"))]
    let burn: Option<editor::KeyBurn> = if body["keys"] == true {
        return Err(bad("Burning keyboard overlays requires a desktop build"));
    } else {
        None
    };
    let args = editor::build_export_cmd_with_keys(
        &project,
        &sources,
        &temp,
        body["accent"].as_str().unwrap_or("#0099ff"),
        &fonts,
        &work,
        body["discord_optimized"].as_bool().unwrap_or(false),
        burn.as_ref(),
    )?;
    let args = if body["discord_optimized"] == true {
        crate::encoding::preferred_codec_args(&args, &s.cfg.read().await.recording.video_codec)
    } else {
        args
    };
    let (cancel, mut cancelled) = watch::channel(false);
    s.export_committed
        .store(false, std::sync::atomic::Ordering::Release);
    *exports = Some((jid.clone(), cancel));
    drop(exports);
    let output = final_path.clone();
    let job_id = jid.clone();
    let duration = editor::project_extent(&project);
    tokio::spawn(async move {
        let _work_guard = work_guard;
        let _temp_guard = MediaTemp(temp.clone());
        let result: Result<()> = async {
            run_export_process(
                &s,
                &args,
                duration,
                &job_id,
                body["discord_optimized"] == true,
                &mut cancelled,
            )
            .await?;
            media::probe_media(&temp).await?;
            if body["discord_optimized"] == true && revision(&temp).0 > editor::DISCORD_MAX_BYTES {
                bail!("export exceeds Discord file limit");
            }
            if *cancelled.borrow() {
                bail!("export canceled");
            }
            // A new file appearing during a long render must never be replaced.
            tokio::fs::hard_link(&temp, &final_path)
                .await
                .context("cannot publish export without replacing an existing file")?;
            s.export_committed
                .store(true, std::sync::atomic::Ordering::Release);
            let target = if dir != library && body["add_to_library"] == true {
                tokio::fs::create_dir_all(&library).await?;
                let copy = unique_path(
                    &library,
                    final_path
                        .file_stem()
                        .unwrap()
                        .to_str()
                        .unwrap_or("Vice_Export"),
                    "mp4",
                );
                let library_temp = MediaTemp(
                    library.join(format!(".{}.export.mp4", uuid::Uuid::new_v4().simple())),
                );
                tokio::fs::copy(&final_path, &library_temp.0).await?;
                tokio::fs::hard_link(&library_temp.0, &copy).await?;
                Some(copy)
            } else if dir == library {
                Some(final_path.clone())
            } else {
                None
            };
            let mut clip = Value::Null;
            if let Some(path) = target {
                let _edit = s.edits.lock().await;
                let id = uuid::Uuid::new_v4().simple().to_string();
                s.remember_name(&path, &path, &id, false, "mp4").await?;
                if let Some(game) = source_game {
                    let mut playlists = s.playlists.lock().await;
                    playlists.record_auto(&game, &id, None, false)?;
                    s.emit(json!({"type":"playlists_changed","playlists":playlists.list_playlists()}));
                }
                s.saved_locked_with_game(&path, false, None).await?;
                clip = s.clip_json(&id, &path, true).await;
            }
            s.emit(json!({"type":"export_done","job_id":job_id,"path":final_path,"clip":clip}));
            Ok(())
        }
        .await;
        if let Err(e) = result {
            s.emit(json!({"type":"export_error","job_id":job_id,"error":e.to_string(),"canceled":*cancelled.borrow()}));
        }
        let _ = tokio::fs::remove_file(&temp).await;
        *s.export.lock().await = None;
    });
    ok(json!({"ok":true,"job_id":jid,"path":output}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn start_recording_unpauses_even_when_backend_fails() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = Config::default();
        cfg.recording.start_on_launch = false;
        cfg.recording.backend = "invalid-test-backend".into();
        cfg.output.directory = dir.path().to_string_lossy().into_owned();
        cfg.output.image_directory = cfg.output.directory.clone();
        let state = AppState::new(cfg);
        assert!(state.paused.load(std::sync::atomic::Ordering::Relaxed));
        let app = local_router(state.clone());
        for _ in 0..2 {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/api/recording/start")
                        .header("host", "127.0.0.1:8765")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            assert!(!state.paused.load(std::sync::atomic::Ordering::Relaxed));
            assert!(!state.recorder.lock().await.is_healthy());
            assert!(state.recorder_error.read().await.is_some());
        }
    }

    #[tokio::test]
    async fn waveform_tracks_timing_and_preserves_opposite_phase_channels() {
        if std::process::Command::new("ffmpeg")
            .arg("-version")
            .output()
            .is_err()
        {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tracks.mka");
        let status = std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "aevalsrc=if(lt(t\\,1)\\,0.5*sin(2*PI*440*t)\\,0)|-if(lt(t\\,1)\\,0.5*sin(2*PI*440*t)\\,0):s=8000:d=2", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=stereo", "-t", "2", "-map", "0:a", "-map", "1:a", "-c:a", "pcm_s16le", "-y"])
            .arg(&path).status().unwrap();
        assert!(status.success());
        let first = decode_waveform(&path, 0, 2.0).await.unwrap();
        let second = decode_waveform(&path, 1, 2.0).await.unwrap();
        assert_eq!(first.len(), WAVEFORM_BUCKETS);
        assert!(first[..70].iter().all(|peak| *peak > 0.4 && *peak <= 1.0));
        assert!(first[90..].iter().all(|peak| *peak < 0.001));
        assert!(second.iter().all(|peak| *peak < 0.001));
        assert!(decode_waveform(&path, 2, 2.0).await.is_err());
        assert!(decode_waveform(&path, 0, f64::NAN).await.is_err());
    }
    #[tokio::test]
    async fn waveform_cache_deduplicates_and_tracks_file_revisions() {
        if std::process::Command::new("ffmpeg")
            .arg("-version")
            .output()
            .is_err()
        {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tone.mka");
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=1",
                "-c:a",
                "pcm_s16le",
                "-y",
            ])
            .arg(&path)
            .status()
            .unwrap();
        assert!(status.success());
        let state = AppState::new(Config::default());
        let (a, b) = tokio::join!(
            cached_waveform_in(&state, dir.path(), &path, 0, 1.0),
            cached_waveform_in(&state, dir.path(), &path, 0, 1.0)
        );
        assert_eq!(a.unwrap(), b.unwrap());
        let cache = dir.path().join("waveforms");
        assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 1);
        let key = cache_key(&path);
        std::fs::write(
            cache.join(format!("{key}-v2-0.json")),
            serde_json::to_vec(&vec![0.25_f32; WAVEFORM_BUCKETS]).unwrap(),
        )
        .unwrap();
        assert_eq!(
            cached_waveform_in(&state, dir.path(), &path, 0, 1.0)
                .await
                .unwrap(),
            vec![0.25; WAVEFORM_BUCKETS]
        );
        use std::io::Write;
        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"revision")
            .unwrap();
        assert_ne!(
            cached_waveform_in(&state, dir.path(), &path, 0, 1.0)
                .await
                .unwrap(),
            vec![0.25; WAVEFORM_BUCKETS]
        );
        assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 2);
    }
    #[tokio::test]
    async fn waveform_respects_audio_start_offset_and_short_stream() {
        if std::process::Command::new("ffmpeg")
            .arg("-version")
            .output()
            .is_err()
        {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("offset.mkv");
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=size=32x32:rate=10:duration=2",
                "-itsoffset",
                "0.5",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=8000:duration=1",
                "-map",
                "0:v",
                "-map",
                "1:a",
                "-c:v",
                "ffv1",
                "-c:a",
                "pcm_s16le",
                "-y",
            ])
            .arg(&path)
            .status()
            .unwrap();
        assert!(status.success());
        let peaks = decode_waveform(&path, 0, 2.0).await.unwrap();
        assert!(
            peaks[..35].iter().all(|p| *p < 0.001),
            "initial silence: {peaks:?}"
        );
        assert!(
            peaks[45..115].iter().all(|p| *p > 0.05),
            "audio region: {peaks:?}"
        );
        assert!(
            peaks[125..].iter().all(|p| *p < 0.001),
            "end silence: {peaks:?}"
        );
    }
    #[tokio::test]
    async fn waveform_preserves_audio_timestamp_gaps() {
        if std::process::Command::new("ffmpeg")
            .arg("-version")
            .output()
            .is_err()
        {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("gap.mkv");
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=size=32x32:rate=10:duration=2",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=8000:duration=2",
                "-filter:a",
                "aselect=not(between(t\\,0.7\\,1.3))",
                "-map",
                "0:v",
                "-map",
                "1:a",
                "-c:v",
                "ffv1",
                "-c:a",
                "pcm_s16le",
                "-y",
            ])
            .arg(&path)
            .status()
            .unwrap();
        assert!(status.success());
        let peaks = decode_waveform(&path, 0, 2.0).await.unwrap();
        assert!(peaks[10..40].iter().all(|p| *p > 0.05));
        assert!(peaks[65..95].iter().all(|p| *p < 0.001), "gap: {peaks:?}");
        assert!(peaks[120..150].iter().all(|p| *p > 0.05));
    }
    #[tokio::test]
    async fn running_thumbnail_stops_when_playback_begins() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = Config::default();
        cfg.output.directory = dir.path().to_string_lossy().into_owned();
        cfg.output.image_directory = dir.path().to_string_lossy().into_owned();
        let state = AppState::new(cfg);
        let pid_file = dir.path().join("pid");
        let args = vec!["sh".into(), "-c".into(), "echo $$ > \"$1\"; exec sleep 30".into(),
            "thumbnail-test".into(), pid_file.to_string_lossy().into_owned()];
        let task_state = state.clone();
        let task = tokio::spawn(async move {run_thumbnail_until_playback(&task_state, args, 60, 0).await});
        tokio::time::timeout(Duration::from_secs(3), async {
            while !pid_file.exists() {tokio::time::sleep(Duration::from_millis(10)).await;}
        }).await.expect("thumbnail process did not start");
        let pid = std::fs::read_to_string(&pid_file).unwrap().trim().parse::<u32>().unwrap();
        // Hover video traffic alone must not repeatedly cancel gallery jobs.
        state.active_video_streams.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert!(!task.is_finished());
        state.player_request_generation.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        let result = tokio::time::timeout(Duration::from_secs(3), task).await.unwrap().unwrap();
        assert!(result.is_err());
        tokio::time::timeout(Duration::from_secs(3), async {
            while std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()
                .and_then(|line| line.rsplit_once(") ").and_then(|(_, rest)| rest.chars().next()))
                .is_some_and(|status| status != 'Z') {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("thumbnail process continued running");
    }
    #[tokio::test]
    async fn unavailable_clip_directory_keeps_existing_index() {
        let root = tempfile::tempdir().unwrap();
        let clips = root.path().join("clips");
        std::fs::create_dir(&clips).unwrap();
        std::fs::write(clips.join("clip.mp4"), b"fixture").unwrap();
        let mut cfg = Config::default();
        cfg.output.directory = clips.to_string_lossy().into_owned();
        cfg.output.image_directory = root.path().join("missing-images").to_string_lossy().into_owned();
        let state = AppState::new(cfg);
        assert!(state.files.read().await.contains_key("clip"));
        std::fs::remove_dir_all(&clips).unwrap();
        assert_eq!(state.rescan().await, 0);
        assert!(state.files.read().await.contains_key("clip"));
        std::fs::create_dir(&clips).unwrap();
        std::fs::write(clips.join("new.mp4"), b"fixture").unwrap();
        assert!(scan_indexed(&clips, &["mp4"]).0.contains_key("new"));
    }
    #[tokio::test]
    async fn trim_frame_uses_selected_time_and_rejects_changed_source() {
        use std::io::Write;
        if runtime::which("ffmpeg").is_none() { return; }
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("clip.mp4");
        let encoded = std::process::Command::new("ffmpeg").args([
            "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=red:s=64x64:r=10:d=1",
            "-f", "lavfi", "-i", "color=blue:s=64x64:r=10:d=1", "-filter_complex",
            "[0:v][1:v]concat=n=2:v=1:a=0[out]", "-map", "[out]", "-c:v", "libx264",
            "-threads", "1", "-pix_fmt", "yuv420p", "-y",
        ]).arg(&source).output().unwrap();
        assert!(encoded.status.success(), "{}", String::from_utf8_lossy(&encoded.stderr));
        let mut cfg = Config::default();
        cfg.output.directory = dir.path().to_string_lossy().into_owned();
        cfg.output.image_directory = dir.path().to_string_lossy().into_owned();
        let state = AppState::new(cfg);
        let identity = state.identity(&source).await.unwrap();
        let revision = format!("{}-{}", identity.size, identity.mtime_ns);
        let query = format!("at=1.2&v={revision}");
        let _gallery_busy = state.thumbnail_slots.acquire_many(4).await.unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), trim_frame(state.clone(), &source, &query))
            .await.expect("selected frame waited behind gallery thumbnails").unwrap();
        assert_eq!(response.headers()[axum::http::header::CONTENT_TYPE], "image/jpeg");
        let jpeg = axum::body::to_bytes(response.into_body(), 1_000_000).await.unwrap();
        let mut decoder = std::process::Command::new("ffmpeg").args([
            "-hide_banner", "-loglevel", "error", "-f", "image2pipe", "-i", "pipe:0", "-vf", "scale=1:1",
            "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
        ]).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).spawn().unwrap();
        decoder.stdin.take().unwrap().write_all(&jpeg).unwrap();
        let pixel = decoder.wait_with_output().unwrap();
        assert!(pixel.status.success());
        assert!(pixel.stdout[2] > 180 && pixel.stdout[0] < 60, "expected blue selected frame: {:?}", pixel.stdout);
        assert!(trim_frame(state.clone(), &source, "at=1.2&v=0-0").await.is_err());
        std::fs::write(&source, b"replacement").unwrap();
        assert!(trim_frame(state.clone(), &source, &query).await.is_err());
    }
    #[test]
    fn interrupted_scan_does_not_publish_a_partial_library() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["a.mp4", "b.mp4", "c.mp4"] {
            std::fs::write(dir.path().join(name), b"fixture").unwrap();
        }
        let checks = std::cell::Cell::new(0);
        let result = scan_indexed_until(dir.path(), &["mp4"], false, || {
            checks.set(checks.get() + 1);
            checks.get() >= 2
        });
        assert!(result.is_none());
        assert_eq!(scan_indexed(dir.path(), &["mp4"]).0.len(), 3);
    }
    #[tokio::test]
    async fn periodic_rescan_waits_for_video() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = Config::default();
        cfg.output.directory = dir.path().to_string_lossy().into_owned();
        cfg.output.image_directory = dir.path().to_string_lossy().into_owned();
        let state = AppState::new(cfg);
        std::fs::write(dir.path().join("first.mp4"), b"fixture").unwrap();
        state.active_video_streams.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        assert_eq!(state.rescan_if_idle().await, 0);
        assert!(state.files.read().await.is_empty());
        state.active_video_streams.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
    }
    #[tokio::test]
    async fn video_activity_covers_slow_open_and_cancellation() {
        let state = AppState::new(Config::default());
        let lock = state.managed_names.write().await;
        let task_state = state.clone();
        let task = tokio::spawn(async move {
            serve_video_file(task_state, PathBuf::from("/missing/clip.mp4"),
                Request::new(Body::empty()), false).await
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while state.active_video_streams.load(std::sync::atomic::Ordering::Relaxed) == 0 {
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        assert!(state.video_busy());
        assert!(state.thumbnails_paused());
        task.abort();
        let _ = task.await;
        drop(lock);
        assert_eq!(state.active_video_streams.load(std::sync::atomic::Ordering::Relaxed), 0);
    }
    #[test]
    fn replacement_keeps_library_date() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("original.mp4");
        let staged = dir.path().join("staged.mp4");
        std::fs::write(&original, b"original").unwrap();
        std::fs::write(&staged, b"trimmed").unwrap();
        let date = SystemTime::UNIX_EPOCH + Duration::from_secs(1_600_000_000);
        std::fs::OpenOptions::new().write(true).open(&original).unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(date)).unwrap();
        preserve_clip_date(&original, &staged).unwrap();
        std::fs::rename(&staged, &original).unwrap();
        assert_eq!(std::fs::metadata(&original).unwrap().modified().unwrap(), date);
    }
    #[test]
    fn gpu_session_capacity_errors_are_retryable() {
        assert!(gpu_capacity_error("Cannot open encode session: out of memory (10)"));
        assert!(gpu_capacity_error("Resource temporarily unavailable"));
        assert!(!gpu_capacity_error("unsupported pixel format"));
    }

    #[tokio::test]
    async fn audio_level_preview_matches_saved_mix_without_changing_original() {
        if !crate::recorder::has_program("ffmpeg") || !crate::recorder::has_program("ffprobe") {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clip.mp4");
        let run = |args: &[&str]| {
            std::process::Command::new("ffmpeg")
                .args(["-hide_banner", "-loglevel", "error"])
                .args(args)
                .output()
                .unwrap()
        };
        let created = run(&[
            "-f",
            "lavfi",
            "-i",
            "color=s=64x64:d=1:r=24",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=400:duration=1",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=800:duration=1",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-map",
            "1:a",
            "-map",
            "2:a",
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac",
            "-metadata:s:a:0",
            "handler_name=Mix",
            "-disposition:a:0",
            "default",
            "-metadata:s:a:1",
            "handler_name=Device",
            "-metadata:s:a:2",
            "handler_name=Microphone",
            "-metadata",
            "vice_favorite=1",
            "-movflags",
            "+use_metadata_tags",
            path.to_str().unwrap(),
        ]);
        assert!(
            created.status.success(),
            "{}",
            String::from_utf8_lossy(&created.stderr)
        );
        let packet_hash = |stream: &str| {
            let result = run(&[
                "-i",
                path.to_str().unwrap(),
                "-map",
                stream,
                "-c",
                "copy",
                "-f",
                "hash",
                "-",
            ]);
            assert!(result.status.success());
            result.stdout
        };
        let decode = |path: &FsPath, stream: &str| {
            let result = run(&[
                "-i",
                path.to_str().unwrap(),
                "-map",
                stream,
                "-ss",
                "0.1",
                "-t",
                "0.7",
                "-ac",
                "1",
                "-f",
                "f32le",
                "-",
            ]);
            assert!(result.status.success());
            result.stdout
        };
        let rms = |stream: &str| {
            let pcm = decode(&path, stream);
            let (samples, tail) = pcm.as_chunks::<4>();
            assert!(tail.is_empty());
            (samples
                .iter()
                .map(|bytes| f32::from_le_bytes(*bytes).powi(2))
                .sum::<f32>()
                / samples.len() as f32)
                .sqrt()
        };
        let video = packet_hash("0:v");
        let mic = packet_hash("0:a:2");
        let device_rms = rms("0:a:1");
        let mix_rms = rms("0:a:0");
        let identity = media::FileIdentity::read(&path).unwrap();
        let state = AppState::new(Config::default());
        state
            .files
            .write()
            .await
            .insert("clip".into(), path.clone());
        state
            .identities
            .write()
            .await
            .insert(path.clone(), identity);
        let query = format!("v={}&levels=%7B%221%22%3A4%7D", video_revision(identity));
        let response = clip_audio_preview(&state, &path, &query, &HeaderMap::new())
            .await
            .unwrap_or_else(|error| panic!("preview failed: {error:?}"));
        assert_eq!(response.status(), StatusCode::OK);
        let preview = dir.path().join("preview.m4a");
        let body = axum::body::to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap();
        std::fs::write(&preview, body).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(axum::http::header::RANGE, "bytes=0-63".parse().unwrap());
        let response = clip_audio_preview(&state, &path, &query, &headers)
            .await
            .unwrap_or_else(|error| panic!("preview range failed: {error:?}"));
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(media::FileIdentity::read(&path).unwrap(), identity);
        let request = json!({"revision":video_revision(identity), "levels":{"1":4}});
        let saved = save_clip_audio_levels(&state, "clip", &path, &request).await;
        assert!(saved.is_ok(), "{:?}", saved.err());
        assert_eq!(packet_hash("0:v"), video);
        assert_eq!(packet_hash("0:a:2"), mic);
        assert!(
            decode(&preview, "0:a:0") == decode(&path, "0:a:0"),
            "preview and saved mix differ"
        );
        assert!((rms("0:a:1") / device_rms - 4.0).abs() < 0.1);
        assert!(rms("0:a:0") > mix_rms * 2.5);
        let info = media::probe_media(&path).await.unwrap();
        assert_eq!(info.audio_tracks[0]["default"], true);
        assert_eq!(info.audio_tracks[1]["title"], "Device");
        assert_eq!(info.audio_tracks[2]["title"], "Microphone");
        assert_eq!(
            info.tags.get("vice_favorite").map(String::as_str),
            Some("1")
        );
        let updated = media::FileIdentity::read(&path).unwrap();
        assert_eq!(updated.mtime_ns, identity.mtime_ns);
        assert_ne!(video_revision(updated), video_revision(identity));
        assert!(
            clip_audio_preview(&state, &path, &query, &HeaderMap::new())
                .await
                .is_err()
        );
        assert!(
            save_clip_audio_levels(&state, "clip", &path, &request)
                .await
                .is_err()
        );
        let device = packet_hash("0:a:1");
        let request = json!({"revision":video_revision(updated), "levels":{"2":0}});
        let saved = save_clip_audio_levels(&state, "clip", &path, &request).await;
        assert!(saved.is_ok(), "{:?}", saved.err());
        assert_eq!(packet_hash("0:v"), video);
        assert_eq!(packet_hash("0:a:1"), device);
        assert!(rms("0:a:2") < 0.0001);
    }

    #[tokio::test]
    async fn gpu_capacity_failure_waits_for_other_trim_before_retrying() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clip.mp4");
        std::fs::write(&path, b"fixture").unwrap();
        let state = AppState::new(Config::default());
        let identity = cache_key(&path);
        let other = state.trim_slots.acquire().await.unwrap();
        let mut events = state.events.subscribe();
        let attempts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let task_state = state.clone();
        let task_attempts = attempts.clone();
        let task = tokio::spawn(async move {
            let slot = task_state.trim_slots.acquire().await.unwrap();
            retry_trim_when_gpu_busy(&task_state, "clip", Some("job"), &path, &identity, slot, || {
                let attempt = task_attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                async move {
                    if attempt == 0 { bail!("Cannot open encode session: out of memory"); }
                    Ok(42)
                }
            }).await
        });
        let event = tokio::time::timeout(Duration::from_secs(2), events.recv()).await.unwrap().unwrap();
        assert_eq!(event["phase"], "queued");
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(!task.is_finished());
        drop(other);
        assert_eq!(task.await.unwrap().unwrap(), 42);
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(state.trim_slots.available_permits(), 2);
    }
    #[tokio::test]
    async fn trims_run_two_at_a_time_and_queue_without_blocking_other_edits() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = Config::default();
        cfg.output.directory = dir.path().to_string_lossy().into();
        cfg.output.image_directory = dir.path().join("images").to_string_lossy().into();
        let state = AppState::new(cfg);
        for slug in ["one", "two", "three"] {
            let path = dir.path().join(format!("{slug}.mp4"));
            std::fs::write(&path, b"fixture").unwrap();
            state.files.write().await.insert(slug.into(), path);
        }
        // Hold metadata probes so admitted jobs remain active while we check
        // the queue. The requests still pass through the real API handler.
        let probes = state.probes.acquire_many(2).await.unwrap();
        let mut events = state.events.subscribe();
        let mut tasks = Vec::new();
        for slug in ["one", "two", "three"] {
            let state = state.clone();
            tasks.push(tokio::spawn(async move {
                media_api(state, "clips", slug, &["trim"], &Method::POST,
                    json!({"start":0.1,"end":1.0,"job_id":slug}), "", &[], &HeaderMap::new()).await
            }));
        }
        let mut queued = HashSet::new();
        let mut started = HashSet::new();
        while queued.len() < 3 || started.len() < 2 {
            let event = tokio::time::timeout(Duration::from_secs(2), events.recv()).await.unwrap().unwrap();
            if event["type"] != "trim_progress" { continue; }
            let id = event["job_id"].as_str().unwrap().to_owned();
            if event["phase"] == "queued" { queued.insert(id); }
            else if event["phase"] == "preparing" { started.insert(id); }
        }
        assert_eq!(started.len(), 2);
        assert!(tokio::time::timeout(Duration::from_millis(100), events.recv()).await.is_err(), "a third trim started while both slots were occupied");
        assert!(state.edits.try_lock().is_ok(), "queued and encoding trims must not lock unrelated edits");
        drop(probes);
        let event = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let event = events.recv().await.unwrap();
                if event["type"] == "trim_progress" && event["phase"] == "preparing" && !started.contains(event["job_id"].as_str().unwrap()) { break event; }
            }
        }).await.expect("queued trim did not start when a slot became free");
        assert!(queued.contains(event["job_id"].as_str().unwrap()));
        for task in tasks { let _ = task.await; }
    }
    #[tokio::test]
    async fn queued_trim_rejects_a_clip_changed_while_waiting() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = Config::default();
        cfg.output.directory = dir.path().to_string_lossy().into();
        cfg.output.image_directory = dir.path().join("images").to_string_lossy().into();
        let state = AppState::new(cfg);
        let path = dir.path().join("clip.mp4");
        std::fs::write(&path, b"original").unwrap();
        state.files.write().await.insert("clip".into(), path.clone());
        let probes = state.probes.acquire_many(2).await.unwrap();
        let mut events = state.events.subscribe();
        let start = |state: Shared, id: &'static str| tokio::spawn(async move {
            media_api(state, "clips", "clip", &["trim"], &Method::POST,
                json!({"start":0.1,"end":1.0,"job_id":id}), "", &[], &HeaderMap::new()).await
        });
        let first = start(state.clone(), "first");
        loop {
            let event = tokio::time::timeout(Duration::from_secs(2), events.recv()).await.unwrap().unwrap();
            if event["job_id"] == "first" && event["phase"] == "preparing" { break; }
        }
        let second = start(state.clone(), "second");
        loop {
            let event = tokio::time::timeout(Duration::from_secs(2), events.recv()).await.unwrap().unwrap();
            if event["job_id"] == "second" && event["phase"] == "queued" { break; }
        }
        assert!(tokio::time::timeout(Duration::from_millis(100), events.recv()).await.is_err(), "same clip must not start twice");
        std::fs::write(&path, b"changed while waiting").unwrap();
        drop(probes);
        let _ = first.await;
        let response = second.await.unwrap().unwrap_err().into_response();
        let body = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
        assert!(String::from_utf8_lossy(&body).contains("changed while this trim was queued"));
        assert_eq!(std::fs::read(path).unwrap(), b"changed while waiting");
    }
    #[tokio::test]
    async fn status_stays_responsive_during_clip_finalization() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = Config::default();
        cfg.output.directory = dir.path().join("clips").to_string_lossy().into();
        cfg.output.image_directory = dir.path().join("images").to_string_lossy().into();
        let state = AppState::new(cfg);
        let initial = state.status().await;
        let _recorder = state.recorder.lock().await;
        let status = tokio::time::timeout(Duration::from_millis(100), state.status())
            .await
            .unwrap();
        assert_eq!(status["recording"], initial["recording"]);
        assert_eq!(status["clips"], 0);
    }
    #[tokio::test]
    async fn rescan_never_publishes_a_recording_still_being_written() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = Config::default();
        cfg.output.directory = dir.path().to_string_lossy().into();
        cfg.output.image_directory = dir.path().join("images").to_string_lossy().into();
        let state = AppState::new(cfg);
        std::fs::write(dir.path().join("unfinished.mp4"), b"partial recording").unwrap();
        state
            .clip_writing
            .store(true, std::sync::atomic::Ordering::Release);
        assert_eq!(state.rescan().await, 0);
        assert!(state.files.read().await.is_empty());
    }
    #[tokio::test]
    async fn staging_a_local_trim_moves_bytes_without_another_copy() {
        use std::os::unix::fs::MetadataExt;
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("work.mp4");
        let target = dir.path().join("staged.mp4");
        std::fs::write(&source, b"finished trim").unwrap();
        let inode = source.metadata().unwrap().ino();
        let mut cfg = Config::default();
        cfg.output.directory = dir.path().join("clips").to_string_lossy().into();
        cfg.output.image_directory = dir.path().join("images").to_string_lossy().into();
        let state = AppState::new(cfg);
        let (_staged, _) = stage_trim(
            &state,
            "clip",
            None,
            MediaTemp(source.clone()),
            target.clone(),
            None,
            TRIM_LIBRARY_IDLE,
        )
        .await
        .unwrap();
        assert!(!source.exists());
        assert_eq!(target.metadata().unwrap().ino(), inode);
        assert_eq!(std::fs::read(&target).unwrap(), b"finished trim");
    }
    #[tokio::test]
    async fn staging_a_trim_across_filesystems_reports_complete_upload() {
        use std::os::unix::fs::MetadataExt;
        let Ok(remote) = tempfile::tempdir_in("/dev/shm") else {
            return;
        };
        let local = tempfile::tempdir().unwrap();
        if local.path().metadata().unwrap().dev() == remote.path().metadata().unwrap().dev() {
            return;
        }
        let source = local.path().join("work.mp4");
        let target = remote.path().join("staged.mp4");
        let data: Vec<u8> = (0..4 * 1024 * 1024 + 17).map(|i| (i % 251) as u8).collect();
        std::fs::write(&source, &data).unwrap();
        let mut cfg = Config::default();
        cfg.output.directory = local.path().join("clips").to_string_lossy().into();
        cfg.output.image_directory = local.path().join("images").to_string_lossy().into();
        let state = AppState::new(cfg);
        let mut events = state.events.subscribe();
        let (_staged, _) = stage_trim(
            &state,
            "clip",
            None,
            MediaTemp(source.clone()),
            target.clone(),
            None,
            TRIM_LIBRARY_IDLE,
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), data);
        assert!(!source.exists());
        let mut finished = false;
        while let Ok(event) = events.try_recv() {
            assert_eq!(event["phase"], "uploading");
            finished |= event["progress"] == 1.0 && event["bytes"] == data.len() as u64;
        }
        assert!(finished);
    }
    #[tokio::test]
    async fn stalled_trim_copy_times_out_without_publishing() {
        use std::os::unix::fs::MetadataExt;
        let Ok(remote) = tempfile::tempdir_in("/dev/shm") else {
            return;
        };
        let local = tempfile::tempdir().unwrap();
        if local.path().metadata().unwrap().dev() == remote.path().metadata().unwrap().dev() {
            return;
        }
        let source = local.path().join("blocked");
        let target = remote.path().join(".staged.mp4");
        let original = remote.path().join("clip.mp4");
        std::fs::write(&original, b"original clip").unwrap();
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&source)
                .status()
                .unwrap()
                .success()
        );

        // Holding this descriptor open lets the worker open the FIFO, then
        // blocks its read until after the staging deadline has expired.
        let fifo = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&source)
            .unwrap();
        let state = AppState::new(Config::default());
        let error = stage_trim(
            &state,
            "clip",
            None,
            MediaTemp(source.clone()),
            target.clone(),
            Some(original.clone()),
            Duration::from_millis(500),
        )
        .await
        .err()
        .unwrap();
        assert!(error.to_string().contains("Copying the trim stalled"));
        drop(fifo);
        tokio::time::timeout(Duration::from_secs(5), async {
            while source.exists() || target.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(std::fs::read(original).unwrap(), b"original clip");
    }
    #[test]
    fn trimmed_highlights_rebase_and_keep_user_fields() {
        assert_eq!(
            trim_highlights(
                &json!([{"time":1.0,"label":"Before"},{"time":3.5,"label":"Play","color":"#ff0000"},{"time":7.0,"label":"After"}]),
                2.0,
                6.0
            ),
            vec![json!({"time":1.5,"label":"Play","color":"#ff0000"})]
        );
    }
    #[tokio::test]
    async fn export_drains_large_stderr_without_deadlocking() {
        let state = AppState::new(Config::default());
        let (_sender, mut cancelled) = watch::channel(false);
        let args = vec![
            "sh".into(),
            "-c".into(),
            "head -c 200000 /dev/zero >&2; printf 'out_time_us=1000000\\nprogress=end\\n'".into(),
        ];
        tokio::time::timeout(
            Duration::from_secs(5),
            run_export_process(&state, &args, 1.0, "test", false, &mut cancelled),
        )
        .await
        .unwrap()
        .unwrap();
    }
    #[tokio::test]
    async fn export_cancels_after_progress_pipe_closes() {
        let state = AppState::new(Config::default());
        let (sender, mut cancelled) = watch::channel(false);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            let _ = sender.send(true);
        });
        let args = vec!["sh".into(), "-c".into(), "exec 1>&-; exec sleep 30".into()];
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            run_export_process(&state, &args, 1.0, "test", false, &mut cancelled),
        )
        .await
        .unwrap();
        assert!(result.unwrap_err().to_string().contains("canceled"));
    }
    #[tokio::test]
    async fn recovery_preserves_playlists_created_during_startup() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::new(Config::default());
        state.files.write().await.clear();
        state.images.write().await.clear();
        state.cfg.write().await.output.auto_playlist_by_game = false;
        let mut store = state.playlists.lock().await;
        *store = PlaylistStore::new(dir.path().join("playlists.json"));
        let playlist = store.create_custom("New playlist", "", "", "").unwrap();
        drop(store);
        state.recover_library().await.unwrap();
        assert!(
            state
                .playlists
                .lock()
                .await
                .list_playlists()
                .iter()
                .any(|p| p["id"] == playlist["id"])
        );
    }
    #[tokio::test]
    async fn recovery_prunes_only_libraries_with_complete_startup_scans() {
        for (clips_available, images_available) in
            [(false, true), (true, false), (true, true), (false, false)]
        {
            let root = tempfile::tempdir().unwrap();
            let clips = root.path().join("clips");
            let images = root.path().join("images");
            if clips_available {
                std::fs::create_dir(&clips).unwrap();
            }
            if images_available {
                std::fs::create_dir(&images).unwrap();
            }
            let mut cfg = Config::default();
            cfg.output.directory = clips.to_string_lossy().into_owned();
            cfg.output.image_directory = images.to_string_lossy().into_owned();
            cfg.output.auto_playlist_by_game = false;
            let state = AppState::new(cfg);
            let mut store = PlaylistStore::new(root.path().join("playlists.json"));
            let playlist = store.create_custom("Saved", "", "", "").unwrap();
            let id = playlist["id"].as_str().unwrap();
            store.add_clip(id, "clip").unwrap();
            store.add_clip(id, "img:picture").unwrap();
            *state.playlists.lock().await = store;
            // Startup calls rescan before recovery; a missing library must not
            // invalidate the independently successful scan of the other one.
            state.rescan().await;
            state.recover_library().await.unwrap();
            let store = state.playlists.lock().await;
            let members = store.get(id).unwrap()["clip_slugs"].as_array().unwrap();
            assert_eq!(members.contains(&json!("clip")), !clips_available);
            assert_eq!(members.contains(&json!("img:picture")), !images_available);
        }
    }
    #[tokio::test]
    async fn rescan_updates_available_library_when_other_is_unavailable() {
        for clips_available in [true, false] {
            let root = tempfile::tempdir().unwrap();
            let clips = root.path().join("clips");
            let images = root.path().join("images");
            let available = if clips_available { &clips } else { &images };
            std::fs::create_dir(available).unwrap();
            let mut cfg = Config::default();
            cfg.output.directory = clips.to_string_lossy().into_owned();
            cfg.output.image_directory = images.to_string_lossy().into_owned();
            let state = AppState::new(cfg);
            std::fs::write(
                available.join(if clips_available {
                    "new.mp4"
                } else {
                    "new.png"
                }),
                b"fixture",
            )
            .unwrap();
            state.rescan().await;
            if clips_available {
                assert!(state.files.read().await.contains_key("new"));
            } else {
                assert!(state.images.read().await.contains_key("new"));
            }
            assert_eq!(
                *state.library_scan_valid.lock().unwrap(),
                (clips_available, !clips_available)
            );
        }
    }
    #[tokio::test]
    async fn rescan_retains_unavailable_library_identity() {
        let root = tempfile::tempdir().unwrap();
        let clips = root.path().join("clips");
        let images = root.path().join("images");
        std::fs::create_dir(&clips).unwrap();
        std::fs::create_dir(&images).unwrap();
        let clip = clips.join("old.mp4");
        std::fs::write(&clip, b"fixture").unwrap();
        let mut cfg = Config::default();
        cfg.output.directory = clips.to_string_lossy().into_owned();
        cfg.output.image_directory = images.to_string_lossy().into_owned();
        let state = AppState::new(cfg);
        let original = *state.identities.read().await.get(&clip).unwrap();
        std::fs::remove_dir_all(&clips).unwrap();
        std::fs::write(images.join("new.png"), b"image").unwrap();
        state.rescan().await;
        assert_eq!(state.files.read().await.get("old"), Some(&clip));
        assert_eq!(state.identities.read().await.get(&clip), Some(&original));
        assert!(state.images.read().await.contains_key("new"));
        assert_eq!(*state.library_scan_valid.lock().unwrap(), (false, true));
    }
    #[tokio::test]
    async fn recovery_prunes_after_an_unavailable_library_returns_empty() {
        let root = tempfile::tempdir().unwrap();
        let clips = root.path().join("clips");
        let images = root.path().join("images");
        std::fs::create_dir(&images).unwrap();
        let mut cfg = Config::default();
        cfg.output.directory = clips.to_string_lossy().into_owned();
        cfg.output.image_directory = images.to_string_lossy().into_owned();
        cfg.output.auto_playlist_by_game = false;
        let state = AppState::new(cfg);
        let mut store = PlaylistStore::new(root.path().join("playlists.json"));
        let playlist = store.create_custom("Saved", "", "", "").unwrap();
        let id = playlist["id"].as_str().unwrap();
        store.add_clip(id, "clip").unwrap();
        *state.playlists.lock().await = store;
        state.recover_library().await.unwrap();
        assert_eq!(
            state.playlists.lock().await.get(id).unwrap()["clip_slugs"],
            json!(["clip"])
        );
        std::fs::create_dir(&clips).unwrap();
        state.rescan().await;
        state.recover_library().await.unwrap();
        assert_eq!(
            state.playlists.lock().await.get(id).unwrap()["clip_slugs"],
            json!([])
        );
    }
    #[tokio::test]
    async fn recovery_waits_for_in_progress_library_edit_before_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::new(Config::default());
        state.files.write().await.clear();
        state.images.write().await.clear();
        state.cfg.write().await.output.auto_playlist_by_game = false;
        *state.playlists.lock().await = PlaylistStore::new(dir.path().join("playlists.json"));
        let edit = state.edits.lock().await;
        let recovering = tokio::spawn({
            let state = state.clone();
            async move { state.recover_library().await.unwrap() }
        });
        tokio::task::yield_now().await;
        assert!(!recovering.is_finished());
        state
            .files
            .write()
            .await
            .insert("new-clip".into(), dir.path().join("new-clip.mp4"));
        state
            .playlists
            .lock()
            .await
            .record_auto("Game", "new-clip", None, false)
            .unwrap();
        drop(edit);
        recovering.await.unwrap();
        assert_eq!(
            state.playlists.lock().await.game_for("new-clip").as_deref(),
            Some("Game")
        );
    }
    #[test]
    fn legacy_mix_cache_requires_disposition_refresh() {
        let legacy = json!({"audio_tracks":[{"title":"Mix"},{"title":"Device"},{"title":"Mic"}]});
        assert!(missing_mix_disposition(&legacy));
        let mut current = legacy.clone();
        current["audio_tracks"][0]["default"] = json!(false);
        assert!(!missing_mix_disposition(&current));
        current["audio_tracks"][0]["default"] = json!(true);
        assert!(!missing_mix_disposition(&current));
        assert!(!missing_mix_disposition(&json!({"audio_tracks":[{"title":"Device"}]})));
    }
    #[tokio::test]
    async fn stale_mix_cache_is_reprobed_but_other_metadata_stays_warm() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("clip.mp4");
        std::fs::write(&path, b"fixture").unwrap();
        let identity = media::FileIdentity::read(&path).unwrap();
        let state = AppState::new(Config::default());
        state.identities.write().await.insert(path.clone(), identity);
        let mut old = json!({"tags":{},"duration":1,"audio_tracks":[{"title":"Mix"},{"title":"Device"},{"title":"Mic"}]});
        state.metadata.lock().await.insert(path.clone(), (identity.size, identity.mtime_ns, old.clone()));
        assert!(state.cached_meta(&path).await.is_none());
        old["audio_tracks"][0]["default"] = json!(true);
        state.metadata.lock().await.insert(path.clone(), (identity.size, identity.mtime_ns, old));
        assert!(state.cached_meta(&path).await.is_some());
    }
    #[test]
    fn malformed_state_shapes_fall_back() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        std::fs::write(&path, b"[]").unwrap();
        assert_eq!(read_json(&path, json!({})), json!({}));
        std::fs::write(&path, b"false").unwrap();
        assert_eq!(read_json(&path, json!([])), json!([]));
        assert_eq!(
            percent_encoding::utf8_percent_encode("/clips/a #1%.mp4", FILE_URI_ENCODE).to_string(),
            "/clips/a%20%231%25.mp4"
        );
    }
    #[tokio::test]
    async fn tunnel_changes_refresh_existing_share_links() {
        let state = AppState::new(Config::default());
        let mut events = state.events.subscribe();
        state
            .files
            .write()
            .await
            .insert("test".into(), PathBuf::from("test.mp4"));
        state.tokens.lock().await["test"] = json!("random-token");
        *state.tunnel_url.write().await = Some("https://sample.trycloudflare.com".into());
        state.broadcast_share_links().await;
        let event = events.recv().await.unwrap();
        assert_eq!(
            event["links"]["test"],
            "https://sample.trycloudflare.com/c/random-token"
        );
        assert_eq!(event["share_is_public"], true);
        *state.tunnel_url.write().await = None;
        state.broadcast_share_links().await;
        assert_eq!(events.recv().await.unwrap()["share_is_public"], false);
    }
    #[test]
    fn path_validation() {
        assert!(safe_name("../../passwd").is_none());
        assert_eq!(safe_name(".hidden"), Some(".hidden".into()));
        assert_eq!(safe_name("clip #1 + 2"), Some("clip #1 + 2".into()));
    }
    #[tokio::test]
    async fn aac_audio_extraction_preserves_packets_and_offset() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.mp4");
        let output = dir.path().join("track.m4a");
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=32x32:rate=10:duration=3",
                "-itsoffset",
                "1",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=2",
                "-map",
                "0:v",
                "-map",
                "1:a",
                "-c:v",
                "mpeg4",
                "-c:a",
                "aac",
                "-y",
            ])
            .arg(&source)
            .status()
            .unwrap();
        assert!(status.success());
        let args = audio_extraction_args(&source, 0, true);
        let status = std::process::Command::new(&args[0])
            .args(&args[1..])
            .arg("-y")
            .arg(&output)
            .status()
            .unwrap();
        assert!(status.success());
        let packets = |path: &FsPath| {
            let result = std::process::Command::new("ffmpeg")
                .args(["-v", "error", "-i"])
                .arg(path)
                .args([
                    "-map", "0:a:0", "-c", "copy", "-f", "hash", "-hash", "sha256", "-",
                ])
                .output()
                .unwrap();
            assert!(result.status.success());
            result.stdout
        };
        assert_eq!(packets(&source), packets(&output));
        let starts = |path: &FsPath| {
            let result = std::process::Command::new("ffprobe")
                .args([
                    "-v",
                    "error",
                    "-select_streams",
                    "a:0",
                    "-show_entries",
                    "stream=start_time",
                    "-of",
                    "default=nw=1:nk=1",
                ])
                .arg(path)
                .output()
                .unwrap();
            String::from_utf8(result.stdout)
                .unwrap()
                .trim()
                .parse::<f64>()
                .unwrap()
        };
        assert!((starts(&source) - starts(&output)).abs() < 0.001);
        assert_eq!(
            media::probe_media(&source).await.unwrap().audio_tracks[0]["codec"],
            "aac"
        );
    }
    #[tokio::test]
    async fn non_aac_audio_extraction_transcodes_with_alignment() {
        let dir = tempfile::tempdir().unwrap();
        for offset in ["0", "1"] {
            let source = dir.path().join(format!("source-{offset}.mkv"));
            let output = dir.path().join(format!("track-{offset}.m4a"));
            let status = std::process::Command::new("ffmpeg")
                .args([
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "testsrc2=size=32x32:rate=10:duration=3",
                    "-itsoffset",
                    offset,
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:duration=2",
                    "-map",
                    "0:v",
                    "-map",
                    "1:a",
                    "-c:v",
                    "mpeg4",
                    "-c:a",
                    "libopus",
                    "-y",
                ])
                .arg(&source)
                .status()
                .unwrap();
            assert!(status.success());
            assert_eq!(
                media::probe_media(&source).await.unwrap().audio_tracks[0]["codec"],
                "opus"
            );
            let args = audio_extraction_args(&source, 0, false);
            assert!(args.windows(2).any(|pair| pair == ["-b:a", "192k"]));
            let status = std::process::Command::new(&args[0])
                .args(&args[1..])
                .arg("-y")
                .arg(&output)
                .status()
                .unwrap();
            assert!(status.success());
            let result = std::process::Command::new("ffprobe")
                .args([
                    "-v",
                    "error",
                    "-select_streams",
                    "a:0",
                    "-show_entries",
                    "stream=start_time,duration,codec_name",
                    "-of",
                    "json",
                ])
                .arg(&output)
                .output()
                .unwrap();
            let info: Value = serde_json::from_slice(&result.stdout).unwrap();
            let stream = &info["streams"][0];
            assert_eq!(stream["codec_name"], "aac");
            let start: f64 = stream["start_time"].as_str().unwrap().parse().unwrap();
            let duration: f64 = stream["duration"].as_str().unwrap().parse().unwrap();
            assert!(
                (start - offset.parse::<f64>().unwrap()).abs() < 0.05,
                "start={start}"
            );
            assert!((duration - 2.).abs() < 0.1, "duration={duration}");
        }
    }
    #[test]
    fn config_maps_replace() {
        let mut a = json!({"recording":{"fps":60,"audio_track_volumes":{"old":1}}});
        merge(
            &mut a,
            &json!({"recording":{"audio_track_volumes":{"new":0.5}},"unknown":3}),
        );
        assert_eq!(
            a,
            json!({"recording":{"fps":60,"audio_track_volumes":{"new":0.5}}})
        );
    }
    #[test]
    fn no_symlinks_or_temp_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("clip.mp4"), b"test").unwrap();
        std::fs::write(dir.path().join("bad.trimming.mp4"), b"test").unwrap();
        std::os::unix::fs::symlink("/etc/passwd", dir.path().join("leak.mp4")).unwrap();
        assert_eq!(scan(dir.path(), &["mp4"]).len(), 1);
    }
    #[tokio::test]
    async fn public_cannot_control_daemon() {
        let s = AppState::new(Config::default());
        let app = public_router(s);
        for path in ["/api/config", "/api/quit", "/ws", "/", "/v/clip"] {
            let res = app
                .clone()
                .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND);
        }
    }
    #[tokio::test]
    async fn reject_foreign_origin() {
        let s = AppState::new(Config::default());
        let app = local_router(s);
        let res = app
            .oneshot(
                Request::builder()
                    .uri("/api/status")
                    .header("host", "127.0.0.1:8765")
                    .header("origin", "https://evil.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }
}

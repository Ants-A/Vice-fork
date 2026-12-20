//! Media probing and atomic, stream-copy metadata updates.
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    process::Output,
    time::Duration,
};
use tokio::process::Command;

// Leave headroom for peaks introduced by lossy encoding and keep quiet
// audio quiet by disabling automatic makeup gain.
pub(crate) const AUDIO_PEAK_LIMITER: &str = "alimiter=limit=0.95:level=0:latency=1";

/// The library scanner reads this once; gallery requests need no network stat.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileIdentity {
    pub size: u64,
    pub mtime_ns: u128,
    pub inode: u64,
}
impl FileIdentity {
    pub fn read(path: &Path) -> std::io::Result<Self> {
        Self::from_metadata(&std::fs::metadata(path)?)
    }
    pub fn from_metadata(metadata: &std::fs::Metadata) -> std::io::Result<Self> {
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            size: metadata.len(),
            mtime_ns: metadata
                .modified()?
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos(),
            inode: metadata.ino(),
        })
    }
    pub fn matches_legacy(self, value: &Value) -> bool {
        value.get(0).and_then(Value::as_u64) == Some(self.size)
            && value.get(1).and_then(Value::as_u64).map(u128::from) == Some(self.mtime_ns)
    }
}

/// Read the existing Python cache as well as Rust's extended version. Preserve
/// tag-only records so playlist recovery does not reread every recording.
pub type MetadataEntries = HashMap<PathBuf, (u64, u128, Value)>;
pub fn load_metadata_cache(
    path: &Path,
    identities: &HashMap<PathBuf, FileIdentity>,
) -> (MetadataEntries, MetadataEntries) {
    let mut metadata = HashMap::new();
    let mut tags = HashMap::new();
    let value: Value = std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or(Value::Null);
    if let Some(files) = value["files"].as_object() {
        for (name, record) in files {
            let path = PathBuf::from(name);
            let Some(identity) = identities.get(&path).copied() else {
                continue;
            };
            if !identity.matches_legacy(&record["identity"])
                || record["inode"]
                    .as_u64()
                    .is_some_and(|n| n != identity.inode)
            {
                continue;
            }
            let mut meta = record["meta"].clone();
            let known_tags = if record["tags"].is_object() {
                record["tags"].clone()
            } else {
                meta["tags"].clone()
            };
            if known_tags.is_object() {
                tags.insert(
                    path.clone(),
                    (identity.size, identity.mtime_ns, known_tags.clone()),
                );
            }
            if meta.is_object() && meta["unreadable"] != true {
                if !meta["tags"].is_object() {
                    meta["tags"] = known_tags;
                }
                metadata.insert(path, (identity.size, identity.mtime_ns, meta));
            }
        }
    }
    (metadata, tags)
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MediaInfo {
    pub width: u32,
    pub height: u32,
    pub duration: f64,
    pub vcodec: String,
    pub audio_streams: usize,
    pub audio_tracks: Vec<Value>,
    pub tags: HashMap<String, String>,
}

pub async fn run_command(argv: &[String], timeout: f64) -> Result<Output> {
    let (program, args) = argv.split_first().context("empty media command")?;
    let child = Command::new(program)
        .args(args)
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .with_context(|| format!("cannot start {program}"))?;
    tokio::time::timeout(
        Duration::from_secs_f64(timeout.max(0.01)),
        child.wait_with_output(),
    )
    .await
    .with_context(|| format!("{program} timed out after {timeout}s"))?
    .with_context(|| format!("waiting for {program}"))
}

async fn capture(program: &str, args: &[&str], path: &Path, timeout: f64) -> Result<Output> {
    let child = Command::new(program)
        .args(args)
        .arg(path)
        .kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .with_context(|| format!("{program} not found; install ffmpeg"))?;
    Ok(
        tokio::time::timeout(Duration::from_secs_f64(timeout), child.wait_with_output())
            .await
            .with_context(|| format!("{program} timed out after {timeout}s"))??,
    )
}

fn number(value: &Value) -> f64 {
    let n = value
        .as_f64()
        .or_else(|| value.as_str().and_then(|s| s.parse().ok()))
        .unwrap_or(0.0);
    if n.is_finite() && n > 0.0 { n } else { 0.0 }
}
pub fn duration_from_video_samples(stream: &Value) -> f64 {
    let frames = number(&stream["nb_frames"]);
    for key in ["avg_frame_rate", "r_frame_rate"] {
        let rate = stream[key]
            .as_str()
            .map(|s| {
                if let Some((a, b)) = s.split_once('/') {
                    a.parse::<f64>().unwrap_or(0.0) / b.parse::<f64>().unwrap_or(0.0)
                } else {
                    s.parse().unwrap_or(0.0)
                }
            })
            .unwrap_or_else(|| number(&stream[key]));
        if rate.is_finite() && rate > 0.0 && rate <= 1000.0 && frames > 0.0 {
            return frames / rate;
        }
    }
    0.0
}
pub fn ffprobe_reason(stderr: &[u8], path: &Path) -> String {
    let s = String::from_utf8_lossy(stderr);
    let s = s
        .lines()
        .rfind(|s| !s.trim().is_empty())
        .unwrap_or("")
        .trim();
    s.strip_prefix(&format!("{}: ", path.display()))
        .unwrap_or(s)
        .chars()
        .take(300)
        .collect()
}
fn tags(value: &Value) -> HashMap<String, String> {
    value
        .as_object()
        .map(|m| {
            m.iter()
                .filter(|(_, v)| !v.is_null())
                .map(|(k, v)| {
                    (
                        k.to_lowercase(),
                        v.as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| v.to_string()),
                    )
                })
                .collect()
        })
        .unwrap_or_default()
}
pub async fn probe_media(path: &Path) -> Result<MediaInfo> {
    let out = capture(
        "ffprobe",
        &[
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
        ],
        path,
        15.0,
    )
    .await?;
    if !out.status.success() {
        bail!("{}", ffprobe_reason(&out.stderr, path));
    }
    let data: Value = serde_json::from_slice(&out.stdout).context("invalid ffprobe JSON")?;
    let streams = data["streams"]
        .as_array()
        .context("ffprobe returned no streams")?;
    let video = streams
        .iter()
        .find(|s| s["codec_type"] == "video")
        .context("the file has no video stream")?;
    let mut duration = number(&data["format"]["duration"]);
    if duration <= 0.0 {
        duration = number(&video["duration"]);
    }
    if duration <= 0.0 {
        duration = duration_from_video_samples(video);
        let frames = number(&video["nb_frames"]);
        if duration > 0.0
            && frames > 1.0
            && let Ok(out) = capture(
                "ffprobe",
                &[
                    "-v",
                    "error",
                    "-count_packets",
                    "-select_streams",
                    "v:0",
                    "-show_entries",
                    "stream=nb_read_packets",
                    "-of",
                    "csv=p=0",
                ],
                path,
                30.0,
            )
            .await
            && let Ok(count) = String::from_utf8_lossy(&out.stdout)
                .trim()
                .split(',')
                .next()
                .unwrap_or("")
                .parse::<f64>()
            && count * 2.0 < frames
        {
            bail!(
                "every frame is stamped at the same time, so only {count} of its {frames} frames can be read"
            );
        }
    }
    let audio_tracks: Vec<Value>=streams.iter().filter(|s|s["codec_type"]=="audio").enumerate().map(|(index,s)| {
        let tags=tags(&s["tags"]);
        json!({"index":index,"codec":s["codec_name"].as_str().unwrap_or(""),"title":tags.get("title").or_else(|| tags.get("handler_name")).map(|s|s.chars().take(200).collect::<String>()).unwrap_or_default(),
            "language":tags.get("language").map(|s|s.chars().take(32).collect::<String>()).unwrap_or_default(),"channels":s["channels"].as_u64().unwrap_or(0),"default":s["disposition"]["default"].as_i64()==Some(1),
            "dispositions":s["disposition"].as_object().into_iter().flatten().filter_map(|(name, flag)| (flag.as_i64() == Some(1)).then_some(name)).collect::<Vec<_>>(),
            "tags": tags})
    }).collect();
    Ok(MediaInfo {
        width: video["width"].as_u64().unwrap_or(0) as u32,
        height: video["height"].as_u64().unwrap_or(0) as u32,
        duration,
        vcodec: video["codec_name"].as_str().unwrap_or("").to_lowercase(),
        audio_streams: audio_tracks.len(),
        audio_tracks,
        tags: tags(&data["format"]["tags"]),
    })
}

fn audio_mix_sources(
    tracks: &[Value],
    levels: &BTreeMap<usize, f64>,
) -> Result<(bool, Vec<usize>)> {
    let title = |index: usize| tracks[index]["title"].as_str().unwrap_or("").trim();
    let has_mix = tracks.len() > 2 && title(0).eq_ignore_ascii_case("Mix");
    if levels
        .keys()
        .any(|&i| i >= tracks.len() || (has_mix && i == 0))
    {
        bail!("invalid audio source");
    }

    // Recordings with a desktop monitor leave isolated app tracks out of
    // their default mix to avoid playing the same application twice.
    let first = usize::from(has_mix);
    let has_monitor = has_mix
        && (first..tracks.len()).any(|i| {
            let name = title(i);
            name == "Device"
                || name == "default_output"
                || (name.starts_with("device:") && name.ends_with(".monitor"))
        });
    let mix_sources = (first..tracks.len())
        .filter(|&i| {
            !(has_monitor && (title(i).starts_with("app:") || title(i).starts_with("app-inverse:")))
        })
        .collect();
    Ok((has_mix, mix_sources))
}

fn source_gain(gain: f64) -> String {
    if gain > 1.0 {
        format!("volume={gain},{AUDIO_PEAK_LIMITER}")
    } else {
        format!("volume={gain}")
    }
}

fn align_audio_for_mix(input: &str, index: usize) -> String {
    format!(
        "[{input}]aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo[mix{index}]"
    )
}

fn sum_audio_sources(sources: &[usize]) -> String {
    let inputs: String = sources.iter().map(|i| format!("[mix{i}]")).collect();
    format!(
        "{inputs}amix=inputs={}:normalize=0,{AUDIO_PEAK_LIMITER}[mix]",
        sources.len()
    )
}

/// Render one aligned preview at the same gains and peak limits as the saved mix.
pub fn audio_preview_args(
    source: &Path,
    tracks: &[Value],
    levels: &BTreeMap<usize, f64>,
) -> Result<Vec<String>> {
    let (has_mix, mut sources) = audio_mix_sources(tracks, levels)?;
    if sources.is_empty() {
        bail!("no audio sources to preview");
    }
    // Let an isolated source be auditioned when it is edited on its own.
    // Changes to the regular stems preview exactly what the rebuilt mix will play.
    if has_mix && !sources.iter().any(|index| levels.contains_key(index)) {
        sources.extend(levels.keys().copied());
    }
    let (graph, output, bitrate) = if tracks.len() == 1 {
        let gain = source_gain(levels.get(&0).copied().unwrap_or(1.0));
        let channels = tracks[0]["channels"].as_u64().unwrap_or(2).clamp(1, 4);
        (
            format!("[0:a:0]{gain},aresample=async=1:first_pts=0[preview]"),
            "[preview]",
            160 * channels,
        )
    } else {
        let mut graph = Vec::new();
        for &index in &sources {
            let gain = source_gain(levels.get(&index).copied().unwrap_or(1.0));
            graph.push(format!("[0:a:{index}]{gain}[send{index}]"));
            graph.push(align_audio_for_mix(&format!("send{index}"), index));
        }
        graph.push(sum_audio_sources(&sources));
        (graph.join(";"), "[mix]", 320)
    };
    Ok(vec![
        "ffmpeg".into(),
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-i".into(),
        source.to_string_lossy().into_owned(),
        "-filter_complex".into(),
        graph,
        "-map".into(),
        output.into(),
        "-c:a".into(),
        "aac".into(),
        "-b:a".into(),
        format!("{bitrate}k"),
        "-movflags".into(),
        "+faststart".into(),
    ])
}

/// Re-encode changed sources and the compatibility mix. All other streams
/// are mapped directly so they keep their original compressed samples.
pub fn audio_level_args(
    source: &Path,
    target: &Path,
    tracks: &[Value],
    levels: &BTreeMap<usize, f64>,
) -> Result<Vec<String>> {
    let (has_mix, mix_sources) = audio_mix_sources(tracks, levels)?;
    let rebuild_mix = has_mix && mix_sources.iter().any(|i| levels.contains_key(i));
    let mut graph = Vec::new();
    let mut args = vec![
        "ffmpeg".into(),
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-i".into(),
        source.to_string_lossy().into_owned(),
        "-map".into(),
        "0".into(),
        "-map".into(),
        "-0:a".into(),
        "-map_metadata".into(),
        "0".into(),
        "-c".into(),
        "copy".into(),
    ];
    let webm = target.extension().is_some_and(|ext| ext == "webm");
    for (index, track) in tracks.iter().enumerate() {
        let gain = levels.get(&index).copied();
        let mix_member = rebuild_mix && mix_sources.contains(&index);
        if gain.is_some() || mix_member {
            let filter = source_gain(gain.unwrap_or(1.0));
            if gain.is_some() && mix_member {
                graph.push(format!(
                    "[0:a:{index}]{filter},asplit=2[edit{index}][send{index}]"
                ));
            } else {
                let label = if mix_member { "send" } else { "edit" };
                graph.push(format!("[0:a:{index}]{filter}[{label}{index}]"));
            }
            if mix_member {
                graph.push(align_audio_for_mix(&format!("send{index}"), index));
            }
        }
        let is_mix = index == 0 && rebuild_mix;
        if is_mix || gain.is_some() {
            let channels = if is_mix {
                2
            } else {
                track["channels"].as_u64().unwrap_or(2).max(1)
            };
            let bitrate = channels.min(4) * if webm { 96 } else { 160 };
            args.extend([
                "-map".into(),
                if is_mix {
                    "[mix]".into()
                } else {
                    format!("[edit{index}]")
                },
                format!("-c:a:{index}"),
                if webm { "libopus" } else { "aac" }.into(),
                format!("-b:a:{index}"),
                format!("{bitrate}k"),
            ]);
            // Filtered streams lose their input tags. Setting their tags
            // explicitly keeps FFmpeg's automatic tag mapping for copies.
            if let Some(tags) = track["tags"].as_object() {
                for (key, value) in tags {
                    if let Some(value) = value.as_str() {
                        args.extend([format!("-metadata:s:a:{index}"), format!("{key}={value}")]);
                    }
                }
            }
        } else {
            args.extend(["-map".into(), format!("0:a:{index}")]);
        }
        let dispositions = track["dispositions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join("+");
        args.extend([
            format!("-disposition:a:{index}"),
            if dispositions.is_empty() {
                "0".into()
            } else {
                dispositions
            },
        ]);
    }
    if rebuild_mix {
        graph.push(sum_audio_sources(&mix_sources));
    }
    args.extend(["-filter_complex".into(), graph.join(";")]);
    if target
        .extension()
        .is_some_and(|ext| ext == "mp4" || ext == "mov")
    {
        args.extend(["-movflags".into(), "+faststart+use_metadata_tags".into()]);
    }
    args.extend(["-y".into(), target.to_string_lossy().into_owned()]);
    Ok(args)
}
pub async fn probe_media_detailed(path: &Path) -> (Option<MediaInfo>, String) {
    match probe_media(path).await {
        Ok(m) => (Some(m), String::new()),
        Err(e) => (None, format!("{e:#}")),
    }
}
pub async fn get_duration(path: &Path) -> f64 {
    probe_media(path).await.map(|m| m.duration).unwrap_or(0.0)
}
pub async fn probe_container_tags(path: &Path) -> Result<HashMap<String, String>> {
    let out = capture(
        "ffprobe",
        &["-v", "error", "-show_entries", "format_tags", "-of", "json"],
        path,
        10.0,
    )
    .await?;
    if !out.status.success() {
        bail!("{}", ffprobe_reason(&out.stderr, path));
    }
    Ok(tags(
        &serde_json::from_slice::<Value>(&out.stdout)?["format"]["tags"],
    ))
}
struct TempFile(PathBuf);
impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Only replace the original after verifying all requested tags survived the muxer.
pub async fn write_metadata_tags(
    path: &Path,
    requested: &HashMap<String, String>,
    timeout: f64,
    readrate: Option<f64>,
) -> Result<bool> {
    write_metadata_tags_with_lock(path, requested, timeout, readrate, None).await
}

pub(crate) async fn write_metadata_tags_with_lock(
    path: &Path,
    requested: &HashMap<String, String>,
    timeout: f64,
    readrate: Option<f64>,
    publication_lock: Option<&tokio::sync::Mutex<()>>,
) -> Result<bool> {
    use std::os::unix::fs::MetadataExt;
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();
    if requested.is_empty() || !["mp4", "mkv", "mov", "webm"].contains(&ext.as_str()) {
        return Ok(false);
    }
    let before = std::fs::metadata(path)?;
    let tmp = TempFile(path.with_file_name(format!(".vice-meta-{}.{}", uuid::Uuid::new_v4(), ext)));
    let mut cmd = Command::new("ffmpeg");
    cmd.args(["-hide_banner", "-loglevel", "error", "-y"]);
    if let Some(r) = readrate {
        cmd.args(["-readrate", &r.to_string()]);
    }
    cmd.arg("-i")
        .arg(path)
        .args(["-map", "0", "-map_metadata", "0", "-c", "copy"]);
    for (k, v) in requested {
        cmd.arg("-metadata").arg(format!("{k}={v}"));
    }
    if ext == "mp4" || ext == "mov" {
        cmd.args([
            "-metadata",
            "major_brand=",
            "-metadata",
            "minor_version=",
            "-metadata",
            "compatible_brands=",
            "-movflags",
            "+faststart+use_metadata_tags",
            "-f",
            if ext == "mov" { "mov" } else { "mp4" },
        ]);
    } else {
        cmd.args(["-f", if ext == "webm" { "webm" } else { "matroska" }]);
    }
    cmd.arg(&tmp.0)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs_f64(timeout), cmd.output()).await??;
    if !out.status.success() || std::fs::metadata(&tmp.0).map(|m| m.len()).unwrap_or(0) == 0 {
        return Ok(false);
    }
    let written = probe_container_tags(&tmp.0).await?;
    if requested
        .iter()
        .any(|(k, v)| written.get(&k.to_lowercase()) != Some(v))
    {
        return Ok(false);
    }
    std::fs::set_permissions(&tmp.0, before.permissions())?;
    let times = std::fs::FileTimes::new()
        .set_accessed(before.accessed()?)
        .set_modified(before.modified()?);
    std::fs::File::options()
        .write(true)
        .open(&tmp.0)?
        .set_times(times)?;
    // Background playlist writes only need to exclude edits during publication.
    let _publication = match publication_lock {
        Some(lock) => Some(lock.lock().await),
        None => None,
    };
    let now = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return Ok(false),
    };
    if (
        now.dev(),
        now.ino(),
        now.len(),
        now.mtime(),
        now.mtime_nsec(),
    ) != (
        before.dev(),
        before.ino(),
        before.len(),
        before.mtime(),
        before.mtime_nsec(),
    ) {
        return Ok(false);
    }
    std::fs::rename(&tmp.0, path)?;
    Ok(true)
}
pub fn is_temp_file(name: &str) -> bool {
    name.starts_with(".vice-meta-")
        || name.starts_with(".vice-levels-")
        || [
            "trim.mp4",
            "wm.mp4",
            "fix.mp4",
            "trimming.mp4",
            "trim.mkv",
            "wm.mkv",
            "fix.mkv",
            "trimming.mkv",
            "export.mp4",
            "annotating.png",
            "annotating.jpg",
            "annotating.jpeg",
        ]
        .iter()
        .any(|suffix| name.ends_with(&format!(".{suffix}")))
}
pub fn cleanup_temp_files(directory: &Path) {
    if let Ok(entries) = std::fs::read_dir(directory) {
        for entry in entries.flatten() {
            if is_temp_file(&entry.file_name().to_string_lossy())
                && entry.file_type().map(|t| t.is_file()).unwrap_or(false)
            {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

/// Trim exactly the selected interval. A stream copy is accepted only when its
/// first packet is independently decodable at zero; otherwise encode the cut.
/// The caller owns the temporary output and commits it after this succeeds.
pub async fn trim_range(source: &Path, target: &Path, start: f64, end: f64) -> Result<()> {
    let before = probe_media(source).await?;
    trim_range_with_metadata(source, target, start, end, &before, &HashMap::new())
        .await
        .map(|_| ())
}

pub async fn trim_range_with_metadata(
    source: &Path,
    target: &Path,
    start: f64,
    end: f64,
    before: &MediaInfo,
    tags: &HashMap<String, String>,
) -> Result<MediaInfo> {
    trim_range_with_runner(
        source,
        target,
        start,
        end,
        before,
        tags,
        |args| async move {
            let output = run_command(&args, 900.0).await?;
            if !output.status.success() {
                bail!("{}", String::from_utf8_lossy(&output.stderr));
            }
            Ok(())
        },
    )
    .await
}

/// The server supplies a runner to report actual encoder/progress while the
/// same validated trim path remains usable by CLI and integration tests.
pub async fn trim_range_with_runner<F, Fut>(
    source: &Path,
    target: &Path,
    start: f64,
    end: f64,
    before: &MediaInfo,
    tags: &HashMap<String, String>,
    mut run: F,
) -> Result<MediaInfo>
where
    F: FnMut(Vec<String>) -> Fut,
    Fut: std::future::Future<Output = Result<()>>,
{
    if !start.is_finite() || !end.is_finite() || start < 0.0 || end <= start {
        bail!("invalid trim range");
    }
    if before.duration <= 0.0 || end > before.duration + 0.1 {
        bail!("trim extends beyond the clip");
    }
    let duration = end - start;
    // Keep a re-encoded trim near the source's average data rate. Constant
    // quality settings alone can make a short hardware encode much larger.
    let source_kbps = std::fs::metadata(source)
        .ok()
        .map(|meta| (meta.len() as f64 * 8.0 / before.duration / 1000.0).ceil() as u64)
        .filter(|rate| *rate > 0);
    let make = |encoder: Option<&str>| {
        let mut args: Vec<String> = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-ss"]
            .map(str::to_owned)
            .to_vec();
        args.extend([
            start.to_string(),
            "-i".into(),
            source.to_string_lossy().into_owned(),
        ]);
        if encoder.is_some() {
            args.extend(["-ss".into(), "0".into()]);
        }
        args.extend([
            "-t".into(),
            duration.to_string(),
            "-map".into(),
            "0".into(),
            "-map_metadata".into(),
            "0".into(),
        ]);
        if let Some(encoder) = encoder {
            args.extend([
                "-c:v".into(),
                encoder.into(),
                "-preset".into(),
                if encoder == "libsvtav1" {
                    "8".into()
                } else {
                    "veryfast".into()
                },
                "-crf".into(),
                if encoder == "libx265" {
                    "23".into()
                } else {
                    "20".into()
                },
                "-c:a".into(),
                "copy".into(),
            ]);
            if let Some(rate) = source_kbps {
                let rate = rate.max(500);
                args.extend([
                    "-b:v".into(),
                    format!("{rate}k"),
                    "-maxrate".into(),
                    format!("{}k", rate * 3 / 2),
                    "-bufsize".into(),
                    format!("{}k", rate * 2),
                ]);
            }
        } else {
            args.extend(["-c".into(), "copy".into()]);
        }
        for (key, value) in tags {
            args.extend(["-metadata".into(), format!("{key}={value}")]);
        }
        if target.extension().is_some_and(|s| s == "mp4") {
            args.extend(["-movflags".into(), "+faststart+use_metadata_tags".into()]);
        }
        args.extend(["-y".into(), target.to_string_lossy().into_owned()]);
        args
    };
    let preferred = match before.vcodec.as_str() {
        "hevc" | "h265" => "libx265",
        "av1" => "libsvtav1",
        "vp8" => "libvpx",
        "vp9" => "libvpx-vp9",
        _ => "libx264",
    };
    let mut reason = "no compatible GPU encoder is available".to_owned();
    // Probe hardware with a real encode and validate the output. If this GPU
    // cannot encode the source codec, try H.264 on the GPU where the container
    // supports it. Never silently fall back to software encoding.
    let mut families = vec![preferred];
    if preferred != "libx264" && !target.extension().is_some_and(|ext| ext == "webm") {
        families.push("libx264");
    }
    for family in families {
        for args in crate::encoding::trim_command_candidates(&make(Some(family))).await {
            let encoder = crate::encoding::video_encoder(&args)
                .unwrap_or("unknown")
                .to_owned();
            tracing::info!(%encoder, gpu_decode=args.iter().any(|arg| arg == "-hwaccel"), "Trimming video");
            match run(args).await {
                Ok(()) => {
                    if let Some(info) = validated_trim(target, duration).await {
                        return Ok(info);
                    }
                    reason =
                        "the trimmed file does not decode correctly; the original has been kept".into();
                }
                Err(error) => reason = error.to_string(),
            }
        }
    }
    bail!("trim failed: {reason}")
}
async fn validated_trim(path: &Path, expected: f64) -> Option<MediaInfo> {
    let Ok(info) = probe_media(path).await else {
        return None;
    };
    if info.duration < expected - 0.1 || info.duration > expected + 0.2 {
        return None;
    }
    let packet = capture(
        "ffprobe",
        &[
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-read_intervals",
            "%+#1",
            "-show_entries",
            "packet=pts_time,flags",
            "-of",
            "csv=p=0",
        ],
        path,
        30.0,
    )
    .await;
    if let Ok(packet) = packet {
        let raw = String::from_utf8_lossy(&packet.stdout);
        if let Some(first) = raw.lines().next()
            && let Some((pts, flags)) = first.split_once(',')
            && (!flags.contains('K') || pts.parse::<f64>().is_ok_and(|n| n < 0.0))
        {
            return None;
        }
    }
    let argv = vec![
        "ffmpeg".into(),
        "-v".into(),
        "error".into(),
        "-i".into(),
        path.to_string_lossy().into_owned(),
        "-map".into(),
        "0:v:0".into(),
        "-frames:v".into(),
        "1".into(),
        "-f".into(),
        "null".into(),
        "-".into(),
    ];
    run_command(&argv, 30.0)
        .await
        .is_ok_and(|out| out.status.success() && out.stderr.is_empty())
        .then_some(info)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn failed_gpu_trim_preserves_source_and_never_retries_software() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.mp4");
        let target = dir.path().join("temporary.mp4");
        let original = b"original recording remains untouched";
        std::fs::write(&source, original).unwrap();
        let before = MediaInfo {
            duration: 5.0,
            vcodec: "h264".into(),
            ..Default::default()
        };
        let attempted = std::sync::Mutex::new(Vec::new());
        let result = trim_range_with_runner(
            &source, &target, 1.0, 3.0, &before, &HashMap::new(), |args| {
                attempted.lock().unwrap().push(
                    crate::encoding::video_encoder(&args).unwrap_or("").to_owned(),
                );
                async { bail!("simulated GPU failure") }
            },
        ).await;
        assert!(result.is_err());
        assert_eq!(std::fs::read(&source).unwrap(), original);
        assert!(!target.exists());
        assert!(attempted.lock().unwrap().iter().all(|name| name != "libx264"));
    }

    /// Run explicitly on an NVIDIA host with `cargo test --lib
    /// nvidia_trim_encodes_and_decodes_a_real_cut -- --ignored`. Unlike a
    /// capability-list check, this exercises and validates a real selected cut.
    #[tokio::test]
    #[ignore = "requires a working NVIDIA NVENC device"]
    async fn nvidia_trim_encodes_and_decodes_a_real_cut() {
        assert!(
            crate::encoding::video_candidates()
                .await
                .iter()
                .any(|candidate| candidate.name() == "h264_nvenc"),
            "no working NVIDIA h264_nvenc encoder was detected"
        );
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.mp4");
        let target = dir.path().join("trim.mp4");
        let fixture = Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=320x180:rate=30",
                "-t",
                "3",
                "-c:v",
                "libx264",
                "-y",
            ])
            .arg(&source)
            .output()
            .await
            .unwrap();
        assert!(
            fixture.status.success(),
            "{}",
            String::from_utf8_lossy(&fixture.stderr)
        );
        let before = probe_media(&source).await.unwrap();
        let used_nvenc = std::sync::atomic::AtomicBool::new(false);
        let info = trim_range_with_runner(
            &source,
            &target,
            0.35,
            2.1,
            &before,
            &HashMap::new(),
            |args| {
                let used_nvenc = &used_nvenc;
                async move {
                    if crate::encoding::video_encoder(&args) != Some("h264_nvenc") {
                        bail!("test requires NVIDIA NVENC");
                    }
                    let output = run_command(&args, 30.0).await?;
                    if !output.status.success() {
                        bail!("{}", String::from_utf8_lossy(&output.stderr));
                    }
                    used_nvenc.store(true, std::sync::atomic::Ordering::Relaxed);
                    Ok(())
                }
            },
        )
        .await
        .expect("NVIDIA trim failed");
        assert!(used_nvenc.load(std::sync::atomic::Ordering::Relaxed));
        assert!((info.duration - 1.75).abs() < 0.2);
        assert_eq!(info.vcodec, "h264");
    }
    #[test]
    fn legacy_cache_reuses_tags_and_duration_but_rejects_changed_content() {
        let root = tempfile::tempdir().unwrap();
        let clip = root.path().join("clip.mp4");
        std::fs::write(&clip, b"original").unwrap();
        let identity = FileIdentity::read(&clip).unwrap();
        let cache = root.path().join("media.json");
        let record = json!({"identity":[identity.size,identity.mtime_ns],"meta":{"duration":12.5,"width":1920,"height":1080,"vcodec":"h264"},"tags":{"vice_playlists":"portable membership"}});
        std::fs::write(
            &cache,
            serde_json::to_vec(&json!({"version":1,"files":{clip.to_string_lossy():record}}))
                .unwrap(),
        )
        .unwrap();
        let mut identities = HashMap::from([(clip.clone(), identity)]);
        let (meta, tags) = load_metadata_cache(&cache, &identities);
        assert_eq!(meta[&clip].2["duration"], 12.5);
        assert_eq!(
            meta[&clip].2["tags"]["vice_playlists"],
            "portable membership"
        );
        assert!(tags.contains_key(&clip));
        identities.get_mut(&clip).unwrap().size += 1;
        assert!(load_metadata_cache(&cache, &identities).0.is_empty());
    }
    #[test]
    fn rust_cache_rejects_replacement_with_identical_size_and_timestamp() {
        let root = tempfile::tempdir().unwrap();
        let clip = root.path().join("clip.mp4");
        std::fs::write(&clip, b"original").unwrap();
        let before = std::fs::metadata(&clip).unwrap();
        let identity = FileIdentity::read(&clip).unwrap();
        let cache = root.path().join("media.json");
        std::fs::write(&cache,serde_json::to_vec(&json!({"version":1,"files":{clip.to_string_lossy():{"identity":[identity.size,identity.mtime_ns],"inode":identity.inode,"meta":{"duration":12.5}}}})).unwrap()).unwrap();
        let replacement = root.path().join("replacement");
        std::fs::write(&replacement, b"new-data").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&replacement)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(before.modified().unwrap()))
            .unwrap();
        std::fs::rename(&replacement, &clip).unwrap();
        let replacement = FileIdentity::read(&clip).unwrap();
        assert_eq!(
            (identity.size, identity.mtime_ns),
            (replacement.size, replacement.mtime_ns)
        );
        assert_ne!(identity.inode, replacement.inode);
        assert!(
            load_metadata_cache(&cache, &HashMap::from([(clip, replacement)]))
                .0
                .is_empty()
        );
    }
    #[test]
    fn estimates_samples_only_with_sane_rate() {
        assert_eq!(
            duration_from_video_samples(&json!({"nb_frames":"120","avg_frame_rate":"60/1"})),
            2.0
        );
        assert_eq!(
            duration_from_video_samples(
                &json!({"nb_frames":"120","avg_frame_rate":"0/0","r_frame_rate":"30/1"})
            ),
            4.0
        );
        assert_eq!(
            duration_from_video_samples(&json!({"nb_frames":"120","avg_frame_rate":"1001/1"})),
            0.0
        );
    }
    #[test]
    fn temp_patterns_exclude_real_clips() {
        assert!(is_temp_file("clip.trim.mkv"));
        assert!(!is_temp_file("Vice_Clip_1.mp4"));
    }
    #[test]
    fn reason_removes_path() {
        assert_eq!(
            ffprobe_reason(
                b"[mov] bad\n/tmp/a.mp4: invalid data\n",
                Path::new("/tmp/a.mp4")
            ),
            "invalid data"
        );
    }
}

//! Exercise the real Rust binary with isolated state and a deliberately unavailable capture backend.
use serde_json::{Value, json};
use std::{
    os::unix::fs::PermissionsExt,
    process::{Child, Command, Stdio},
    time::Duration,
};
struct Daemon(Child);
impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}
#[tokio::test]
async fn daemon_api_media_lifecycle_and_public_isolation() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    for name in ["run", "clips", "images", "bin"] {
        std::fs::create_dir(root.join(name)).unwrap();
    }
    let fake = root.join("bin/gpu-screen-recorder");
    std::fs::write(
        &fake,
        "#!/bin/sh\necho 'test capture backend is intentionally unavailable' >&2\nexit 1\n",
    )
    .unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(root.join("clips/test.mp4"), b"test-video-data").unwrap();
    let image_bytes = vec![0xa5; 256 * 1024];
    std::fs::write(root.join("images/test.png"), &image_bytes).unwrap();
    for (name, _) in [
        ("photo.WEBP", "image/webp"),
        ("motion.GIF", "image/gif"),
        ("bitmap.BMP", "image/bmp"),
        ("modern.AVIF", "image/avif"),
    ] {
        std::fs::write(root.join("images").join(name), b"fixture-image-bytes").unwrap();
    }
    let jpeg = root.join("images/Test with spaces.JPG");
    let original_jpeg = if Command::new("ffmpeg").arg("-version").output().is_ok() {
        let output = Command::new("ffmpeg")
            .args([
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=32x24:rate=1",
                "-frames:v",
                "1",
                "-c:v",
                "mjpeg",
                "-threads",
                "1",
            ])
            .arg(&jpeg)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        Some(std::fs::read(&jpeg).unwrap())
    } else {
        None
    };
    let bitmap = root.join("images/clipboard.BMP");
    let original_bitmap = if original_jpeg.is_some() {
        let output = Command::new("ffmpeg")
            .args(["-v", "error", "-i"])
            .arg(&jpeg)
            .args(["-frames:v", "1"])
            .arg(&bitmap)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        Some(std::fs::read(&bitmap).unwrap())
    } else {
        None
    };
    // Keep these as real decodable images: arbitrary bytes only exercise routing.
    let mut clipboard_fixtures = Vec::new();
    if original_jpeg.is_some() {
        for name in [
            "valid-png.PNG",
            "valid-jpeg.JPG",
            "valid-webp.WEBP",
            "valid-gif.GIF",
            "valid-bmp.BMP",
            "valid-avif.AVIF",
        ] {
            let path = root.join("images").join(name);
            let output = Command::new("ffmpeg")
                .args([
                    "-v",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "testsrc=size=32x24:rate=1",
                    "-frames:v",
                    "1",
                    "-threads",
                    "1",
                ])
                .arg(&path)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "cannot generate {name}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            clipboard_fixtures.push((name, std::fs::read(path).unwrap()));
        }
    } else {
        eprintln!("skipping valid image clipboard fixtures: ffmpeg is unavailable");
    }
    for (name, script) in [
        (
            "systemctl",
            "#!/bin/sh\n[ \"$*\" = '--user show-environment' ] || exit 1\ncat \"$XDG_RUNTIME_DIR/session-env\"\n",
        ),
        (
            "wl-copy",
            "#!/bin/sh\n[ \"$WAYLAND_DISPLAY\" = wayland-current ] || { echo 'display disconnected' >&2; exit 1; }\n[ \"$*\" = '--type image/png' ] || exit 1\ncat > \"$XDG_RUNTIME_DIR/copied-image\"\n",
        ),
    ] {
        let helper = root.join("bin").join(name);
        std::fs::write(&helper, script).unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let mut cfg = vice::config::Config::default();
    let port = free_port();
    let public_port = free_port();
    cfg.sharing.port = port;
    cfg.sharing.public_port = Some(public_port);
    cfg.sharing.cloudflare_tunnel = false;
    cfg.recording.backend = "gsr".into();
    cfg.recording.gsr_source = "native".into();
    cfg.output.directory = root.join("clips").to_string_lossy().into();
    cfg.output.image_directory = root.join("images").to_string_lossy().into();
    cfg.discord.enabled = false;
    cfg.updates.check_on_start = false;
    cfg.hotkeys.clip.clear();
    let config = root.join("config.toml");
    std::fs::write(&config, toml::to_string(&cfg).unwrap()).unwrap();
    let log = std::fs::File::create(root.join("daemon.log")).unwrap();
    let child = Command::new(env!("CARGO_BIN_EXE_vice"))
        .args(["start", "--no-open-ui"])
        .env("VICE_CONFIG", &config)
        .env("VICE_DATA_DIR", root.join("data"))
        .env("VICE_CACHE_DIR", root.join("cache"))
        .env("XDG_RUNTIME_DIR", root.join("run"))
        .env("WAYLAND_DISPLAY", "wayland-stale")
        .env(
            "PATH",
            format!(
                "{}:{}",
                root.join("bin").display(),
                std::env::var("PATH").unwrap_or_default()
            ),
        )
        .stdout(Stdio::null())
        .stderr(log)
        .spawn()
        .unwrap();
    let mut daemon = Daemon(child);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap();
    let base = format!("http://127.0.0.1:{port}");
    let public = format!("http://127.0.0.1:{public_port}");
    let mut ready = false;
    for _ in 0..150 {
        if let Ok(response) = client.get(format!("{base}/api/status")).send().await
            && response.status().is_success()
        {
            ready = true;
            break;
        }
        if let Some(exit) = daemon.0.try_wait().unwrap() {
            panic!(
                "daemon exited {exit}: {}",
                std::fs::read_to_string(root.join("daemon.log")).unwrap()
            );
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        ready,
        "{}",
        std::fs::read_to_string(root.join("daemon.log")).unwrap()
    );
    let status: Value = client
        .get(format!("{base}/api/status"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status["running"], true);
    assert_eq!(status["recording"], false);
    assert_eq!(status["ready"], false);
    assert_eq!(status["gsr"]["source"], "native");
    let images: Value = client
        .get(format!("{base}/api/images"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let images = images["images"].as_array().unwrap();
    for (name, mime) in [
        ("photo.WEBP", "image/webp"),
        ("motion.GIF", "image/gif"),
        ("bitmap.BMP", "image/bmp"),
        ("modern.AVIF", "image/avif"),
    ] {
        let image = images
            .iter()
            .find(|image| image["name"] == name)
            .unwrap_or_else(|| panic!("missing {name} in library"));
        let url = image["image_url"].as_str().unwrap();
        let response = client.get(format!("{base}{url}")).send().await.unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["content-type"], mime);
        assert_eq!(response.bytes().await.unwrap(), &b"fixture-image-bytes"[..]);
    }
    let slug = images
        .iter()
        .find(|image| image["name"] == "test.png")
        .unwrap()["slug"]
        .as_str()
        .unwrap();
    let copy_url = format!("{base}/api/images/{slug}/copy");
    let failure = client.post(&copy_url).send().await.unwrap();
    assert_eq!(failure.status(), 400);
    let failure = failure.text().await.unwrap();
    assert!(failure.contains("display disconnected"), "{failure}");

    std::fs::write(
        root.join("run/session-env"),
        "WAYLAND_DISPLAY=wayland-current\n",
    )
    .unwrap();
    let copied = client.post(&copy_url).send().await.unwrap();
    let status = copied.status();
    assert!(status.is_success(), "{}", copied.text().await.unwrap());
    assert_eq!(
        std::fs::read(root.join("run/copied-image")).unwrap(),
        image_bytes
    );
    if let Some(original_jpeg) = original_jpeg {
        let slug = images
            .iter()
            .find(|image| image["name"] == "Test with spaces.JPG")
            .unwrap()["slug"]
            .as_str()
            .unwrap();
        let slug = percent_encoding::utf8_percent_encode(slug, percent_encoding::NON_ALPHANUMERIC);
        let response = client
            .post(format!("{base}/api/images/{slug}/copy"))
            .send()
            .await
            .unwrap();
        assert!(
            response.status().is_success(),
            "{}",
            response.text().await.unwrap()
        );
        let png = std::fs::read(root.join("run/copied-image")).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(&png[16..24], &[0, 0, 0, 32, 0, 0, 0, 24]);
        assert_eq!(std::fs::read(jpeg).unwrap(), original_jpeg);
    }
    if let Some(original_bitmap) = original_bitmap {
        let slug = images
            .iter()
            .find(|image| image["name"] == "clipboard.BMP")
            .unwrap()["slug"]
            .as_str()
            .unwrap();
        let response = client
            .post(format!("{base}/api/images/{slug}/copy"))
            .send()
            .await
            .unwrap();
        assert!(
            response.status().is_success(),
            "{}",
            response.text().await.unwrap()
        );
        let png = std::fs::read(root.join("run/copied-image")).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(&png[16..24], &[0, 0, 0, 32, 0, 0, 0, 24]);
        assert_eq!(std::fs::read(bitmap).unwrap(), original_bitmap);
    }
    for (name, original) in clipboard_fixtures {
        let slug = images
            .iter()
            .find(|image| image["name"] == name)
            .unwrap_or_else(|| panic!("missing {name}"))["slug"]
            .as_str()
            .unwrap();
        let slug = percent_encoding::utf8_percent_encode(slug, percent_encoding::NON_ALPHANUMERIC);
        // Do not allow a stale successful capture to mask a failed invocation.
        let captured = root.join("run/copied-image");
        let _ = std::fs::remove_file(&captured);
        let response = client
            .post(format!("{base}/api/images/{slug}/copy"))
            .send()
            .await
            .unwrap();
        assert!(
            response.status().is_success(),
            "{name}: {}",
            response.text().await.unwrap()
        );
        let png = std::fs::read(&captured).unwrap();
        assert!(
            png.starts_with(b"\x89PNG\r\n\x1a\n"),
            "{name} did not produce PNG"
        );
        let source = root.join("images").join(name);
        assert_eq!(
            std::fs::read(&source).unwrap(),
            original,
            "{name} was modified"
        );
        if name.ends_with("PNG") {
            assert_eq!(png, original, "PNG should be copied losslessly");
        }
        // Decode the entire payload and compare pixels, not just its header.
        let decode = |path: &std::path::Path| {
            let output = Command::new("ffmpeg")
                .args(["-v", "error", "-i"])
                .arg(path)
                .args([
                    "-frames:v",
                    "1",
                    "-f",
                    "rawvideo",
                    "-pix_fmt",
                    "rgb24",
                    "-threads",
                    "1",
                    "-",
                ])
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{name} decode failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            output.stdout
        };
        let pixels = decode(&source);
        assert_eq!(pixels.len(), 32 * 24 * 3, "{name} dimensions");
        assert_eq!(decode(&captured), pixels, "{name} clipboard pixels differ");
    }
    let clips: Value = client
        .get(format!("{base}/api/clips"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(clips["clips"].as_array().unwrap().len(), 1);
    let token = clips["clips"][0]["share_url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap()
        .to_string();
    for path in ["/api/config", "/api/quit", "/ws", "/", "/v/test"] {
        assert_eq!(
            client
                .get(format!("{public}{path}"))
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
    }
    let res = client
        .get(format!("{public}/v/{token}"))
        .header("Range", "bytes=0-3")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(res.bytes().await.unwrap().as_ref(), b"test");
    assert_eq!(
        client
            .post(format!("{base}/api/quit"))
            .header("Origin", "https://evil.example")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let playlist: Value = client
        .post(format!("{base}/api/playlists"))
        .json(&json!({"name":"Rust clips","emoji":"🦀"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let pid = playlist["playlist"]["id"].as_str().unwrap();
    assert!(
        client
            .post(format!("{base}/api/playlists/{pid}/clips"))
            .json(&json!({"slug":"test"}))
            .send()
            .await
            .unwrap()
            .status()
            .is_success()
    );
    let renamed: Value = client
        .post(format!("{base}/api/clips/test/rename"))
        .json(&json!({"name":" .renamed #1?  "}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(renamed["slug"], "test");
    assert_eq!(renamed["name"], " .renamed #1?  .mp4");
    assert!(root.join("clips/ .renamed #1?  .mp4").is_file());
    let video = client.get(format!("{base}/v/test")).send().await.unwrap();
    assert_eq!(video.headers()["content-type"], "video/mp4");
    assert_eq!(video.bytes().await.unwrap().as_ref(), b"test-video-data");
    let first = root.join("clips/Duplicate.mp4");
    let second = root.join("clips/Duplicate 2.mp4");
    std::fs::write(&first, b"first existing clip").unwrap();
    std::fs::write(&second, b"second existing clip").unwrap();
    let numbered: Value = client
        .post(format!("{base}/api/clips/test/rename"))
        .json(&json!({"name":"Duplicate"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(numbered["name"], "Duplicate 3.mp4");
    assert_eq!(numbered["slug"], "test");
    assert_eq!(std::fs::read(&first).unwrap(), b"first existing clip");
    assert_eq!(std::fs::read(&second).unwrap(), b"second existing clip");
    assert_eq!(
        std::fs::read(root.join("clips/Duplicate 3.mp4")).unwrap(),
        b"test-video-data"
    );
    let restored: Value = client
        .post(format!("{base}/api/clips/test/rename"))
        .json(&json!({"name":" .renamed #1?  "}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(restored["name"], " .renamed #1?  .mp4");
    std::fs::remove_file(first).unwrap();
    std::fs::remove_file(second).unwrap();
    let scan = client
        .post(format!("{base}/api/library/rescan"))
        .send()
        .await
        .unwrap();
    assert!(scan.status().is_success());
    let refreshed: Value = client
        .get(format!("{base}/api/clips"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(refreshed["clips"][0]["slug"], "test");
    assert_eq!(refreshed["clips"][0]["name"], " .renamed #1?  .mp4");
    assert_eq!(
        client
            .get(format!("{public}/v/{token}"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    // The recorder can reuse the filename freed by a rename. Both entries
    // must remain visible and keep their identities across repeated rescans.
    std::fs::write(root.join("clips/test.mp4"), b"second-recording").unwrap();
    let mut second_id = String::new();
    for _ in 0..2 {
        assert!(
            client
                .post(format!("{base}/api/library/rescan"))
                .send()
                .await
                .unwrap()
                .status()
                .is_success()
        );
        let rows: Value = client
            .get(format!("{base}/api/clips"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let rows = rows["clips"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        let second = rows.iter().find(|row| row["name"] == "test.mp4").unwrap();
        let id = second["slug"].as_str().unwrap();
        assert_ne!(id, "test");
        if !second_id.is_empty() {
            assert_eq!(id, second_id);
        }
        second_id = id.to_owned();
        assert!(
            rows.iter()
                .any(|row| row["slug"] == "test" && row["name"] == " .renamed #1?  .mp4")
        );
    }
    let lists: Value = client
        .get(format!("{base}/api/playlists"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(lists["playlists"][0]["clip_slugs"], json!(["test"]));
    let state: Value = client
        .post(format!("{base}/api/app-state"))
        .json(&json!({"tutorial_done":true}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(state["tutorial_done"], true);
    assert_eq!(
        client
            .get(format!("{base}/api/clips/test/keys"))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["keys"],
        Value::Null
    );
    assert!(
        client
            .delete(format!("{base}/api/clips/test"))
            .send()
            .await
            .unwrap()
            .status()
            .is_success()
    );
    assert_eq!(
        client
            .get(format!("{public}/v/{token}"))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert!(
        client
            .post(format!("{base}/api/quit"))
            .send()
            .await
            .unwrap()
            .status()
            .is_success()
    );
    for _ in 0..100 {
        if daemon.0.try_wait().unwrap().is_some() {
            assert!(!root.join("run/vice.sock").exists());
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("daemon failed to shut down");
}

#[tokio::test]
async fn waveform_endpoint_returns_real_tracks_and_rejects_invalid_indices() {
    if Command::new("ffmpeg").arg("-version").output().is_err()
        || Command::new("ffprobe").arg("-version").output().is_err()
    {
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    for name in ["run", "clips", "images", "bin"] {
        std::fs::create_dir(root.join(name)).unwrap();
    }
    let source = root.join("clips/wave.mp4");
    let status = Command::new("ffmpeg")
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=size=32x32:rate=10:duration=2",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=2",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=44100:cl=stereo",
            "-t",
            "2",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-map",
            "2:a",
            "-c:v",
            "libx264",
            "-threads",
            "1",
            "-c:a",
            "aac",
            "-y",
        ])
        .arg(&source)
        .status()
        .unwrap();
    assert!(status.success());
    let fake = root.join("bin/gpu-screen-recorder");
    std::fs::write(&fake, "#!/bin/sh\nexit 1\n").unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut cfg = vice::config::Config::default();
    let port = free_port();
    cfg.sharing.port = port;
    cfg.sharing.enabled = false;
    cfg.recording.backend = "gsr".into();
    cfg.recording.gsr_source = "native".into();
    cfg.output.directory = root.join("clips").to_string_lossy().into();
    cfg.output.image_directory = root.join("images").to_string_lossy().into();
    cfg.discord.enabled = false;
    cfg.updates.check_on_start = false;
    cfg.hotkeys.clip.clear();
    let config = root.join("config.toml");
    std::fs::write(&config, toml::to_string(&cfg).unwrap()).unwrap();
    let child = Command::new(env!("CARGO_BIN_EXE_vice"))
        .args(["start", "--no-open-ui"])
        .env("VICE_CONFIG", &config)
        .env("VICE_DATA_DIR", root.join("data"))
        .env("VICE_CACHE_DIR", root.join("cache"))
        .env("XDG_RUNTIME_DIR", root.join("run"))
        .env(
            "PATH",
            format!("{}:/usr/bin:/bin", root.join("bin").display()),
        )
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut daemon = Daemon(child);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap();
    let base = format!("http://127.0.0.1:{port}");
    let mut ready = false;
    for _ in 0..150 {
        if client
            .get(format!("{base}/api/status"))
            .send()
            .await
            .is_ok()
        {
            ready = true;
            break;
        }
        assert!(
            daemon.0.try_wait().unwrap().is_none(),
            "daemon exited before startup"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(ready);
    let first: Value = client
        .get(format!("{base}/api/clips/wave/waveform/0"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let second: Value = client
        .get(format!("{base}/api/clips/wave/waveform/1"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let tone = first["peaks"].as_array().unwrap();
    let silence = second["peaks"].as_array().unwrap();
    assert_eq!(tone.len(), 160);
    assert_eq!(silence.len(), 160);
    assert!(tone.iter().any(|value| value.as_f64().unwrap() > 0.05));
    assert!(silence.iter().all(|value| value.as_f64().unwrap() < 0.001));
    assert_eq!(
        client
            .get(format!("{base}/api/clips/wave/waveform/2"))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .get(format!("{base}/api/clips/wave/waveform/bad"))
            .send()
            .await
            .unwrap()
            .status(),
        reqwest::StatusCode::BAD_REQUEST
    );
    assert_eq!(
        std::fs::read_dir(root.join("cache/waveforms"))
            .unwrap()
            .count(),
        2
    );
}

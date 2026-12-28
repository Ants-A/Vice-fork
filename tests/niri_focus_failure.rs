//! A failed Niri query must not add retries to the daemon's focus lookup.
use std::{os::unix::fs::PermissionsExt, time::Duration};

#[tokio::test]
async fn failed_niri_query_returns_without_retry() {
    let root = tempfile::tempdir().unwrap();
    let script = root.path().join("niri");
    let calls = root.path().join("calls");
    std::fs::write(
        &script,
        format!("#!/bin/sh\nprintf 'call\\n' >> '{}'\nexit 1\n", calls.display()),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    // This integration test runs alone in its own process.
    unsafe {
        std::env::set_var("PATH", root.path());
        std::env::set_var("NIRI_SOCKET", "test");
        std::env::remove_var("HYPRLAND_INSTANCE_SIGNATURE");
        std::env::remove_var("SWAYSOCK");
    }
    let result = tokio::time::timeout(
        Duration::from_millis(500),
        vice::active_window::get_active_window(),
    )
    .await;
    assert!(result.expect("failed lookup should return promptly").is_none());
    assert_eq!(
        std::fs::read_to_string(calls).unwrap().lines().count(),
        1,
        "failed lookup must not retry"
    );
}

//! Opt-in integration proof for the offline `--poc-smoke` path.
//!
//! Ignored by default: it launches the real `kcode-gpui-spike
//! --poc-smoke` binary as a child process. That child's main thread
//! is the AppKit main thread, where creating `NSScrollView` /
//! `NSTextView` is valid. This test process never creates AppKit
//! views itself, so it never hits the libtest worker-thread
//! "NSScrollView class absent" failure. The child runs in demo mode
//! only: no external server, no clipboard, and no other app.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

static COUNTER: AtomicU64 = AtomicU64::new(0);

/// Fresh disposable temp root created by this test. Cleanup in
/// `Drop` removes only this root: the parent must be the system
/// temp dir captured at creation and the basename must carry the
/// spike prefix.
struct TempRoot {
    parent: PathBuf,
    path: PathBuf,
}

impl TempRoot {
    fn create() -> Self {
        let parent = std::env::temp_dir();
        for _ in 0..100 {
            let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let path = parent.join(format!(
                "kcode-gpui-spike-poc-smoke-{}-{nanos}-{counter}",
                std::process::id()
            ));
            match std::fs::create_dir(&path) {
                Ok(()) => return Self { parent, path },
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("create temp root {}: {e}", path.display()),
            }
        }
        panic!("could not create a fresh temp root under {}", parent.display());
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempRoot {
    fn drop(&mut self) {
        let own_root = self.path.parent() == Some(self.parent.as_path())
            && self
                .path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|s| s.starts_with("kcode-gpui-spike-"));
        if own_root {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }
}

#[test]
#[ignore = "opt-in: launches the --poc-smoke binary child; run: cargo test --locked --test poc_smoke -- --ignored"]
fn poc_smoke_child_passes() {
    let root = TempRoot::create();
    let tmpdir = root.path().join("tmp");
    std::fs::create_dir(&tmpdir).expect("create isolated TMPDIR");

    // env_clear: no credentials (SPIKE_GRANT, tokens, ...) can leak
    // into the child. HOME is the fresh spike-prefixed temp root and
    // TMPDIR is isolated under it.
    let output = Command::new(env!("CARGO_BIN_EXE_kcode-gpui-spike"))
        .arg("--poc-smoke")
        .env_clear()
        .env("HOME", root.path())
        .env("TMPDIR", &tmpdir)
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::null())
        .output()
        .expect("run --poc-smoke child");

    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output.status.success(),
        "--poc-smoke child failed ({})\\n{text}",
        output.status
    );
    for required in [
        "poc-smoke: PASS",
        "layout_proof=ok",
        "fonts=ok",
        "hit=ok",
        "poc-smoke: mode=demo",
        "poc-smoke: connect_drawn=true",
        "poc-smoke: draft_preserved=true",
    ] {
        assert!(
            text.contains(required),
            "--poc-smoke output missing {required:?}\\n{text}"
        );
    }
}

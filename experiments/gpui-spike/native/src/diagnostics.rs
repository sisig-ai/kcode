//! Bounded, opt-in stage diagnostics for package POC runs.
//!
//! Off by default: [`record`] is a no-op until [`init`] succeeds, so
//! contract binaries that drive a `Session` without calling `init`
//! never create files. `init` authors exactly one file —
//! `gpui.log` (mode `0600`, capped at [`MAX_BYTES`]) inside
//! `<home>/Library/Application Support/KCode GPUI/` (leaf dir created
//! `0700`) — and nothing else: it never opens `session.json` or
//! anything under `.kcode`, it refuses symlinked, non-regular, or
//! hardlinked (`nlink > 1`) targets before any write, permission
//! change, or truncation instead of following or clobbering them,
//! and it fails closed (stays off) on any error.
//!
//! Each record is one short line, `ts=<utc> stage=<stage> thread=<t>`,
//! so harnesses can grep `stage=...`. Stages are a fixed allowlist.
//! Thread ids are written verbatim only for known-safe shapes
//! (canonical UUID, `mcp:<uuid>`, `mcp:launch:<hex|uuid>`, `demo…`,
//! `thread-…`); anything else becomes a deterministic `fp-<hex>`
//! fingerprint. Arbitrary text — tokens, URLs, pairing codes, server
//! errors — never reaches the file. Callers must pass thread ids
//! only, never secrets.
//!
//! Cost per record is one small formatting pass and one unbuffered
//! `write_all` (no fsync). Recording uses `try_lock`: when another
//! thread holds the sink, the record is dropped rather than stalling
//! the caller (e.g. a render or mouse handler).

use jiff::Timestamp;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// Hard cap on `gpui.log` size. When the next line would cross it,
/// the file is truncated in place and writing resumes at offset 0.
const MAX_BYTES: u64 = 64 * 1024;

/// Longest input still eligible for a verbatim (safe-shape) thread
/// token. Longer inputs go straight to the fingerprint path so the
/// per-record work stays bounded regardless of input length.
const MAX_SAFE_ID_LEN: usize = 160;

/// Bytes of an over-long id mixed into its fingerprint (plus the
/// full length), keeping hashing bounded for huge inputs.
const FINGERPRINT_PREFIX_BYTES: usize = 512;

/// The only stage names that may reach the log.
const ALLOWED_STAGES: [&str; 15] = [
    "mouse-down",
    "row-click",
    "select-action",
    "timeline",
    "timeline-error",
    "select",
    "subscribe",
    "subscribed",
    "response",
    "subscribe-error",
    "fetch-error",
    "fetch-timeout",
    "dark",
    "light",
    "startup",
];

/// `O_NOFOLLOW` for opening files without following a symlink.
/// Values are per-OS (macOS 0x0100, Linux 0x20000); other Unix
/// targets fall back to the `symlink_metadata` checks alone.
#[cfg(all(unix, target_os = "macos"))]
const O_NOFOLLOW: i32 = 0x0100;
#[cfg(all(unix, target_os = "linux"))]
const O_NOFOLLOW: i32 = 0x20000;
#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
const O_NOFOLLOW: i32 = 0;

/// The one file this module may create or append to.
fn log_path(home: &Path) -> PathBuf {
    home.join("Library")
        .join("Application Support")
        .join("KCode GPUI")
        .join("gpui.log")
}

fn is_allowed_stage(stage: &str) -> bool {
    ALLOWED_STAGES.contains(&stage)
}

fn is_hex(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Canonical `8-4-4-4-12` hex UUID (either case).
fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && [8usize, 13, 18, 23].iter().all(|&i| b[i] == b'-')
        && b.iter()
            .enumerate()
            .all(|(i, &c)| [8usize, 13, 18, 23].contains(&i) || c.is_ascii_hexdigit())
}

/// Demo/test slug tail: lowercase alnum and `-`, not ending in `-`.
fn is_slug_tail(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 59
        && !s.ends_with('-')
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// True only for thread-id shapes that are safe to write verbatim.
fn is_safe_thread_id(s: &str) -> bool {
    if s.is_empty() || s.len() > MAX_SAFE_ID_LEN || !s.is_ascii() {
        return false;
    }
    if is_uuid(s) {
        return true;
    }
    if let Some(rest) = s.strip_prefix("mcp:launch:") {
        return is_uuid(rest) || ((16..=128).contains(&rest.len()) && is_hex(rest));
    }
    if let Some(rest) = s.strip_prefix("mcp:") {
        return is_uuid(rest);
    }
    if s == "demo" {
        return true;
    }
    if let Some(rest) = s.strip_prefix("demo-") {
        return is_slug_tail(rest);
    }
    if let Some(rest) = s.strip_prefix("thread-") {
        return is_slug_tail(rest);
    }
    false
}

/// Stable FNV-1a fingerprint for ids that are not safe shapes.
/// Deterministic across runs; mixes the full length plus a bounded
/// prefix so hashing stays cheap for oversized inputs.
fn fingerprint(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let take = bytes.len().min(FINGERPRINT_PREFIX_BYTES);
    let mut h: u64 =
        0xcbf2_9ce4_8422_2325 ^ (bytes.len() as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    for &b in &bytes[..take] {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("fp-{h:016x}")
}

/// Log token for a thread id: verbatim for safe shapes, a
/// fingerprint otherwise, `-` when there is no thread.
fn thread_token(thread_id: Option<&str>) -> String {
    match thread_id {
        None => "-".to_string(),
        Some(id) if is_safe_thread_id(id) => id.to_string(),
        Some(id) => fingerprint(id),
    }
}

/// UTC ISO-8601 with millisecond precision, via jiff's calendar.
/// Out-of-range inputs fall back to the epoch instead of panicking.
fn format_timestamp_ms(ms: i64) -> String {
    Timestamp::from_millisecond(ms)
        .unwrap_or(Timestamp::UNIX_EPOCH)
        .strftime("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

fn now_timestamp() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0);
    format_timestamp_ms(ms)
}

/// One log line, or `None` when the stage is not on the allowlist.
fn format_line(stage: &str, thread_id: Option<&str>, ts: &str) -> Option<String> {
    if !is_allowed_stage(stage) {
        return None;
    }
    Some(format!(
        "ts={ts} stage={stage} thread={}\n",
        thread_token(thread_id)
    ))
}

/// Open sink: the owned `gpui.log` handle plus its tracked size.
/// Writes go through this sink only, under the global mutex.
struct LogSink {
    file: File,
    size: u64,
}

impl LogSink {
    fn write_line(&mut self, line: &str) -> io::Result<()> {
        let len = line.len() as u64;
        if len > MAX_BYTES {
            return Ok(());
        }
        if self.size + len > MAX_BYTES {
            self.file.set_len(0)?;
            self.size = 0;
        }
        self.file.write_all(line.as_bytes())?;
        self.size += len;
        Ok(())
    }

    /// Format and append one record. Returns false when the stage
    /// is not allowlisted. IO errors are swallowed by callers:
    /// diagnostics must never break the UI.
    fn record(&mut self, stage: &str, thread_id: Option<&str>) -> bool {
        match format_line(stage, thread_id, &now_timestamp()) {
            Some(line) => {
                let _ = self.write_line(&line);
                true
            }
            None => false,
        }
    }
}

fn err(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, message)
}

/// Ensure `path` is a real directory, creating it when missing.
/// A symlink or a non-directory at any step is refused, never
/// followed. Only the components under the caller-supplied home
/// are checked this way; ancestors of `home` are the caller's.
/// `create_mode`, when given, is applied exactly (`0700` for the
/// leaf `KCode GPUI` dir, like the session store); pre-existing
/// dirs are left untouched.
fn ensure_real_dir(path: &Path, create_mode: Option<u32>) -> io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(md) if md.file_type().is_symlink() => Err(err("diagnostics dir is a symlink")),
        Ok(md) if md.is_dir() => Ok(()),
        Ok(_) => Err(err("diagnostics dir is not a directory")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            #[cfg(unix)]
            if let Some(mode) = create_mode {
                use std::os::unix::fs::DirBuilderExt;
                std::fs::DirBuilder::new().mode(mode).create(path)?;
            } else {
                std::fs::create_dir(path)?;
            }
            #[cfg(not(unix))]
            {
                let _ = create_mode;
                std::fs::create_dir(path)?;
            }
            #[cfg(unix)]
            if let Some(mode) = create_mode {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))?;
            }
            let md = std::fs::symlink_metadata(path)?;
            if md.file_type().is_symlink() || !md.is_dir() {
                return Err(err("diagnostics dir changed during creation"));
            }
            Ok(())
        }
        Err(e) => Err(e),
    }
}

/// Refuse a regular file with extra hardlinks (`nlink > 1`): writing
/// or truncating through one could clobber the other name (e.g. a
/// hardlinked `session.json`). Checked before any mutation.
#[cfg(unix)]
fn refuse_hardlinked_file(file: &File) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    if file.metadata()?.nlink() > 1 {
        return Err(err("gpui.log has extra hardlinks"));
    }
    Ok(())
}

/// Open (or create) `gpui.log` under `home`, enforcing: regular
/// file only, no symlink following, mode `0600`, size cap. An
/// oversize pre-existing file is truncated; a partial final line
/// is completed so the next record starts on its own line.
fn open_sink(home: &Path) -> io::Result<LogSink> {
    if home.as_os_str().is_empty() {
        return Err(err("diagnostics home is empty"));
    }
    let path = log_path(home);
    let dir = path
        .parent()
        .ok_or_else(|| err("diagnostics path has no parent"))?;
    let app_support = dir
        .parent()
        .ok_or_else(|| err("diagnostics path has no parent"))?;
    let library = app_support
        .parent()
        .ok_or_else(|| err("diagnostics path has no parent"))?;
    ensure_real_dir(library, None)?;
    ensure_real_dir(app_support, None)?;
    ensure_real_dir(dir, Some(0o700))?;

    let mut opts = OpenOptions::new();
    opts.read(true).write(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(O_NOFOLLOW);
    }

    let mut file = match std::fs::symlink_metadata(&path) {
        Ok(md) if md.file_type().is_symlink() => {
            return Err(err("gpui.log is a symlink"));
        }
        Ok(md) if !md.is_file() => {
            return Err(err("gpui.log is not a regular file"));
        }
        Ok(md) => {
            // Before opening for write (hence before permissions,
            // truncation, or any bytes): a hardlinked gpui.log may
            // be another name for a file we must never clobber.
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if md.nlink() > 1 {
                    return Err(err("gpui.log has extra hardlinks"));
                }
            }
            #[cfg(not(unix))]
            let _ = &md;
            opts.open(&path)?
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            // create_new is O_CREAT|O_EXCL: a symlink planted after
            // the metadata check fails instead of being followed.
            opts.create_new(true).open(&path)?
        }
        Err(e) => return Err(e),
    };

    // Re-check on the opened handle (guards a swap between the
    // metadata check and the open), still before any mutation:
    // opening alone changed nothing on disk.
    #[cfg(unix)]
    refuse_hardlinked_file(&file)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }

    let mut size = file.metadata()?.len();
    if size >= MAX_BYTES {
        file.set_len(0)?;
        size = 0;
    } else if size > 0 {
        file.seek(SeekFrom::Start(size - 1))?;
        let mut last = [0u8; 1];
        file.read_exact(&mut last)?;
        if last[0] != b'\n' {
            file.write_all(b"\n")?;
            size += 1;
        }
    }
    Ok(LogSink { file, size })
}

static SINK: OnceLock<Mutex<Option<LogSink>>> = OnceLock::new();

fn sink_slot() -> &'static Mutex<Option<LogSink>> {
    SINK.get_or_init(|| Mutex::new(None))
}

/// Enable diagnostics against `home` (see module docs for the exact
/// file authored). First successful init wins; later calls are
/// no-ops. Any failure leaves diagnostics off. Never panics.
pub fn init(home: &Path) {
    let mut guard = match sink_slot().lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    if guard.is_some() {
        return;
    }
    if let Ok(sink) = open_sink(home) {
        *guard = Some(sink);
    }
}

/// Append one `stage=…` line. No-op when diagnostics are off, when
/// `stage` is not allowlisted, or when the sink is contended
/// (`try_lock` drop keeps caller latency bounded). Never panics.
pub fn record(stage: &'static str, thread_id: Option<&str>) {
    if !is_allowed_stage(stage) {
        return;
    }
    // Cheap off check first so recording stays free when disabled.
    let enabled = matches!(sink_slot().try_lock(), Ok(g) if g.is_some());
    if !enabled {
        return;
    }
    let Ok(mut guard) = sink_slot().try_lock() else {
        return;
    };
    if let Some(sink) = guard.as_mut() {
        sink.record(stage, thread_id);
    }
}

#[cfg(test)]
fn reset_for_test() {
    let mut guard = match sink_slot().lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    *guard = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    /// Unique temp home, removed on drop. Tests only ever pass
    /// these temp homes to the sink — never the real home.
    struct TestHome(PathBuf);

    impl TestHome {
        fn new(label: &str) -> Self {
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "kcode-gpui-diagnostics-{}-{n}-{nanos:x}-{label}",
                std::process::id()
            ));
            std::fs::create_dir_all(&path).expect("create test home");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn log(&self) -> PathBuf {
            log_path(&self.0)
        }

        fn read_log(&self) -> String {
            std::fs::read_to_string(self.log()).expect("read gpui.log")
        }
    }

    impl Drop for TestHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(unix)]
    fn mode_777(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777
    }

    fn assert_well_formed(content: &str) {
        assert!(
            (content.len() as u64) <= MAX_BYTES,
            "log exceeds cap: {} bytes",
            content.len()
        );
        for line in content.lines() {
            assert!(line.starts_with("ts="), "line lacks ts=: {line:?}");
            assert!(!line.contains('\r'), "line has CR: {line:?}");
            let fields: Vec<&str> = line.split(' ').collect();
            assert_eq!(fields.len(), 3, "line must have 3 fields: {line:?}");
            let stage = fields[1]
                .strip_prefix("stage=")
                .expect("second field must be stage=");
            assert!(is_allowed_stage(stage), "stage not allowed: {stage}");
            let thread = fields[2]
                .strip_prefix("thread=")
                .expect("third field must be thread=");
            assert!(!thread.is_empty(), "empty thread token: {line:?}");
        }
    }

    #[test]
    fn timestamp_known_values() {
        assert_eq!(format_timestamp_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            format_timestamp_ms(1_700_000_000_042),
            "2023-11-14T22:13:20.042Z"
        );
        assert_eq!(
            format_timestamp_ms(1_767_225_600_999),
            "2026-01-01T00:00:00.999Z"
        );
        // Leap day and day rollover.
        assert_eq!(
            format_timestamp_ms(1_709_164_800_000),
            "2024-02-29T00:00:00.000Z"
        );
        assert_eq!(
            format_timestamp_ms(1_709_251_200_001),
            "2024-03-01T00:00:00.001Z"
        );
    }

    #[test]
    fn stage_allowlist_is_exact() {
        assert_eq!(ALLOWED_STAGES.len(), 15);
        for stage in ALLOWED_STAGES {
            let line = format_line(stage, None, "2026-01-01T00:00:00.000Z").unwrap();
            assert_eq!(
                line,
                format!("ts=2026-01-01T00:00:00.000Z stage={stage} thread=-\n")
            );
        }
        for bad in [
            "",
            "select ",
            " select",
            "SELECT",
            "mouse_down",
            "foo",
            "stage=select",
            "select\nstage=select",
            "select\ttimeline",
            "startup\x00",
        ] {
            assert!(format_line(bad, None, "ts").is_none(), "accepted {bad:?}");
        }
    }

    #[test]
    fn safe_thread_shapes_are_verbatim() {
        let hex64 = "a".repeat(64);
        let cases = [
            "3f8a2b1c-4d5e-4f60-9a8b-1c2d3e4f5a6b".to_string(),
            "3F8A2B1C-4D5E-4F60-9A8B-1C2D3E4F5A6B".to_string(),
            "mcp:3f8a2b1c-4d5e-4f60-9a8b-1c2d3e4f5a6b".to_string(),
            format!("mcp:launch:{hex64}"),
            format!("mcp:launch:{}", "0123456789abcdef".repeat(2)),
            "mcp:launch:3f8a2b1c-4d5e-4f60-9a8b-1c2d3e4f5a6b".to_string(),
            "demo".to_string(),
            "demo-t-rail".to_string(),
            "demo-t-new12".to_string(),
            "thread-1".to_string(),
        ];
        for id in &cases {
            assert_eq!(thread_token(Some(id)), *id, "expected verbatim: {id}");
        }
        assert_eq!(thread_token(None), "-");
    }

    #[test]
    fn unsafe_thread_ids_are_fingerprinted() {
        let cases = [
            "https://user:pass@example.invalid:8443/ws?token=SECRET".to_string(),
            "123456".to_string(), // pairing-code shaped digits
            "Bearer abcdefghijklmnop".to_string(),
            "some server error: connection refused by peer".to_string(),
            "demo evil".to_string(),
            "democracy-1".to_string(),
            "x\nstage=select thread=spoofed".to_string(),
            "café-thread".to_string(),
            "mcp:launch:abcd".to_string(), // hex too short
            "mcp:launch:not-hex-at-all!!".to_string(),
            "mcp:not-a-uuid".to_string(),
            "3f8a2b1c-4d5e-4f60-9a8b-1c2d3e4f5a6".to_string(), // short uuid
            "".to_string(),
            "a".repeat(5_000),
        ];
        for id in &cases {
            let token = thread_token(Some(id));
            assert!(token.starts_with("fp-"), "expected fingerprint for {id:?}");
            assert_eq!(token.len(), 19, "fingerprint shape: {token}");
            assert!(
                token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-'),
                "fingerprint must be a single safe token: {token}"
            );
            // The raw (secret-shaped) text must never appear.
            if id.len() >= 6 {
                assert!(!token.contains(&id[..6]), "raw prefix leaked: {id:?}");
            }
            // No fingerprint may smuggle a fake stage field.
            assert!(!token.contains("stage="), "token carries stage=: {token}");
        }
        // Raw secrets from representative inputs absent from the token.
        let url_token = thread_token(Some("https://u:SECRET@example.invalid/?t=SECRET"));
        assert!(!url_token.contains("SECRET"));
        assert!(!url_token.contains("example"));
        // Deterministic, and distinct inputs give distinct tokens.
        assert_eq!(thread_token(Some("123456")), thread_token(Some("123456")));
        assert_ne!(thread_token(Some("123456")), thread_token(Some("123457")));
        assert_ne!(thread_token(Some("")), thread_token(Some("x")));
    }

    #[test]
    fn sink_creates_0600_log_with_parseable_lines() {
        let home = TestHome::new("create");
        let mut sink = open_sink(home.path()).expect("open sink in temp home");
        assert!(sink.record("startup", None));
        assert!(sink.record("mouse-down", Some("demo-t-rail")));
        assert!(sink.record(
            "select",
            Some("mcp:launch:35472898142e8d6654dc70fc823f0caddaf559ccdfa6a3c4cd06b9be22d0efb5")
        ));
        assert!(!sink.record("not-a-stage", None));
        assert!(sink.record("timeline-error", Some("https://x/?token=SECRET")));
        drop(sink);

        #[cfg(unix)]
        {
            assert_eq!(mode_777(&home.log()), 0o600);
            // Newly created leaf dir is exactly 0700.
            let leaf = home.path().join("Library/Application Support/KCode GPUI");
            assert_eq!(mode_777(&leaf), 0o700);
        }
        let content = home.read_log();
        assert_well_formed(&content);
        assert_eq!(content.matches('\n').count(), 4);
        assert!(content.contains("stage=startup thread=-"));
        assert!(content.contains("stage=mouse-down thread=demo-t-rail"));
        assert!(content.contains("stage=select thread=mcp:launch:3547"));
        assert!(!content.contains("SECRET"));
        assert!(!content.contains("not-a-stage"));
        // Nothing but gpui.log paths was authored under the home.
        assert!(!home.path().join("session.json").exists());
        assert!(!home.path().join(".kcode").exists());
        assert!(!home
            .path()
            .join("Library/Application Support/KCode GPUI/session.json")
            .exists());
    }

    #[test]
    fn sink_truncates_oversize_and_stays_bounded() {
        let home = TestHome::new("bound");
        let dir = home.path().join("Library/Application Support/KCode GPUI");
        std::fs::create_dir_all(&dir).unwrap();
        let filler = "x".repeat((MAX_BYTES as usize) + 10_000);
        std::fs::write(home.log(), filler).unwrap();

        let mut sink = open_sink(home.path()).expect("open over-size sink");
        // Oversize pre-existing content is cut at open.
        assert_eq!(sink.size, 0);
        for _ in 0..3_000 {
            assert!(sink.record("timeline", Some("thread-1")));
        }
        let size = sink.size;
        drop(sink);
        assert!(size <= MAX_BYTES);
        let content = home.read_log();
        assert_well_formed(&content);
        assert!(content.contains("stage=timeline thread=thread-1"));
        assert!(!content.contains("xxxx"));
    }

    #[test]
    #[cfg(unix)]
    fn sink_tightens_mode_and_repairs_partial_line() {
        use std::os::unix::fs::PermissionsExt;
        let home = TestHome::new("repair");
        let dir = home.path().join("Library/Application Support/KCode GPUI");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(home.log(), "partial-no-newline").unwrap();
        std::fs::set_permissions(home.log(), std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(mode_777(&home.log()), 0o644);

        let mut sink = open_sink(home.path()).expect("open sink");
        assert!(sink.record("startup", None));
        drop(sink);

        assert_eq!(mode_777(&home.log()), 0o600);
        let content = home.read_log();
        let mut lines = content.lines();
        assert_eq!(lines.next(), Some("partial-no-newline"));
        let second = lines.next().expect("record on its own line");
        assert!(second.starts_with("ts="), "second line: {second:?}");
        assert!(second.contains("stage=startup"));
    }

    #[test]
    #[cfg(unix)]
    fn sink_refuses_symlink_dir_and_file() {
        use std::os::unix::fs::symlink;
        // Symlinked KCode GPUI dir -> victim dir must stay untouched.
        let home = TestHome::new("symlink-dir");
        let victim = TestHome::new("victim-dir");
        let app_support = home.path().join("Library/Application Support");
        std::fs::create_dir_all(&app_support).unwrap();
        symlink(victim.path(), app_support.join("KCode GPUI")).unwrap();
        assert!(open_sink(home.path()).is_err());
        assert!(!victim.log().exists(), "write followed the dir symlink");

        // Symlinked gpui.log -> victim file must stay untouched.
        let home2 = TestHome::new("symlink-file");
        let dir2 = home2.path().join("Library/Application Support/KCode GPUI");
        std::fs::create_dir_all(&dir2).unwrap();
        let victim_file = victim.path().join("victim.txt");
        std::fs::write(&victim_file, "sentinel").unwrap();
        symlink(&victim_file, home2.log()).unwrap();
        assert!(open_sink(home2.path()).is_err());
        assert_eq!(
            std::fs::read_to_string(&victim_file).unwrap(),
            "sentinel",
            "write followed the file symlink"
        );
    }

    #[test]
    #[cfg(unix)]
    fn sink_refuses_hardlinked_log_without_touching_it() {
        use std::os::unix::fs::PermissionsExt;
        let home = TestHome::new("hardlink");
        let other = TestHome::new("hardlink-other");
        let dir = home.path().join("Library/Application Support/KCode GPUI");
        std::fs::create_dir_all(&dir).unwrap();
        // Oversize victim under a second name, hardlinked in as
        // gpui.log: opening must refuse before any truncation,
        // permission change, or write reaches the shared inode.
        let victim = other.path().join("session.json");
        std::fs::write(&victim, "x".repeat((MAX_BYTES as usize) + 10)).unwrap();
        std::fs::set_permissions(&victim, std::fs::Permissions::from_mode(0o644)).unwrap();
        std::fs::hard_link(&victim, home.log()).unwrap();

        assert!(open_sink(home.path()).is_err());
        let content = std::fs::read_to_string(&victim).unwrap();
        assert_eq!(content.len(), (MAX_BYTES as usize) + 10);
        assert_eq!(mode_777(&victim), 0o644, "permissions were tightened");
    }

    #[test]
    fn sink_refuses_non_regular_log() {
        let home = TestHome::new("dirlog");
        let dir = home.path().join("Library/Application Support/KCode GPUI");
        std::fs::create_dir_all(home.log()).unwrap();
        assert!(open_sink(home.path()).is_err());
        assert!(dir.join("gpui.log").is_dir());
    }

    /// The only test that touches the global sink. It proves the
    /// off-by-default contract (no file before `init`), first-init
    /// wins, and that concurrent records never tear lines or break
    /// the size cap.
    #[test]
    fn global_default_off_then_init_and_concurrency() {
        reset_for_test();
        let home_a = TestHome::new("global-a");
        let home_b = TestHome::new("global-b");

        // Default off: recording before init creates nothing.
        record("startup", None);
        record("select", Some("demo-t-rail"));
        assert!(!home_a.log().exists(), "record before init wrote a file");

        init(home_a.path());
        record("startup", None);
        record("select", Some("demo-t-rail"));
        record("bogus-stage", None); // rejected by allowlist
        record("response", Some("https://h/?token=SECRET")); // fingerprinted

        // First init wins: this must not create anything under B.
        init(home_b.path());
        record("dark", None);
        assert!(!home_b.log().exists(), "second init took over");

        // Concurrent records: try_lock drops are fine, torn or
        // unbounded output is not.
        let uuid = "3f8a2b1c-4d5e-4f60-9a8b-1c2d3e4f5a6b";
        std::thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    for _ in 0..250 {
                        record("mouse-down", Some(uuid));
                    }
                });
            }
        });

        reset_for_test();
        let content = home_a.read_log();
        assert!(!home_b.log().exists());
        assert_well_formed(&content);
        assert!(content.contains("stage=startup thread=-"));
        assert!(content.contains("stage=select thread=demo-t-rail"));
        assert!(content.contains("stage=dark thread=-"));
        assert!(content.contains("stage=mouse-down"));
        assert!(!content.contains("SECRET"));
        assert!(!content.contains("bogus-stage"));
        assert!(!content.contains("https://"));
    }
}

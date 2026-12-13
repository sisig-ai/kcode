//! Persisted sidebar folds: collapsed project keys and collapsed
//! suite ids per server environment, in one private file.
//!
//! The file is `sidebar.json` (mode `0600`) inside
//! `<home>/Library/Application Support/KCode GPUI/` (leaf dir mode
//! `0700`): `{"version":1,"environments":{"<env>":{"projects":[…],
//! "suites":[…]}}}`. It holds fold keys only — project ids (the
//! empty string for No project, NUL-prefixed nested-parent and
//! section keys, colons, non-ASCII) and suite ids verbatim; never
//! titles, messages, or tokens. Saving one environment never drops
//! another's entry.
//!
//! Defense mirrors `diagnostics` and the `kcode-rpc` store: every
//! component under `home` and the file itself must be real (no
//! symlinks, no non-regular files, no hardlinked or group/other
//! readable file), the payload is strictly validated (exact schema,
//! version, string arrays, no duplicates, bounded size), and writes
//! are atomic (same-directory temp file `0600`, sync, rename, mode
//! enforced). An invalid existing file fails closed and is never
//! overwritten. [`load`] never writes, creates, or chmods anything;
//! an absent file or environment is empty sets. Callers treat any
//! error as "leave the defaults standing".

use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const ERR_INVALID: &str = "sidebar folds are not valid";
const ERR_READ: &str = "sidebar folds could not be read";
const ERR_WRITE: &str = "sidebar folds could not be stored";

/// Upper bound on `sidebar.json`: fold keys for one user are small;
/// anything larger is treated as tampered or corrupt.
const MAX_BYTES: u64 = 1024 * 1024;

/// `(collapsed project keys, collapsed suite ids)` for one environment.
type EnvFolds = (BTreeSet<String>, BTreeSet<String>);
type AllFolds = BTreeMap<String, EnvFolds>;

/// `O_NOFOLLOW` for opening files without following a symlink.
/// Values are per-OS (macOS 0x0100, Linux 0x20000); other Unix
/// targets fall back to the `symlink_metadata` checks alone.
#[cfg(all(unix, target_os = "macos"))]
const O_NOFOLLOW: i32 = 0x0100;
#[cfg(all(unix, target_os = "linux"))]
const O_NOFOLLOW: i32 = 0x20000;
#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
const O_NOFOLLOW: i32 = 0;

fn store_dir(home: &Path) -> PathBuf {
    home.join("Library")
        .join("Application Support")
        .join("KCode GPUI")
}

fn sidebar_file(dir: &Path) -> PathBuf {
    dir.join("sidebar.json")
}

fn over_cap(len: usize) -> bool {
    u64::try_from(len).unwrap_or(u64::MAX) > MAX_BYTES
}

/// Ensure `path` is a real directory, creating it when missing.
/// A symlink or a non-directory at any step is refused, never
/// followed. Only components under the caller-supplied home are
/// checked; ancestors of `home` are the caller's. `create_mode`,
/// when given, is applied exactly (`0700` for the leaf dir).
fn ensure_real_dir(path: &Path, create_mode: Option<u32>) -> Result<(), &'static str> {
    match std::fs::symlink_metadata(path) {
        Ok(md) if md.file_type().is_symlink() => Err(ERR_WRITE),
        Ok(md) if md.is_dir() => Ok(()),
        Ok(_) => Err(ERR_WRITE),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(unix)]
            if let Some(mode) = create_mode {
                use std::os::unix::fs::DirBuilderExt;
                std::fs::DirBuilder::new()
                    .mode(mode)
                    .create(path)
                    .map_err(|_| ERR_WRITE)?;
            } else {
                std::fs::create_dir(path).map_err(|_| ERR_WRITE)?;
            }
            #[cfg(not(unix))]
            {
                let _ = create_mode;
                std::fs::create_dir(path).map_err(|_| ERR_WRITE)?;
            }
            #[cfg(unix)]
            if let Some(mode) = create_mode {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
                    .map_err(|_| ERR_WRITE)?;
            }
            let md = std::fs::symlink_metadata(path).map_err(|_| ERR_WRITE)?;
            if md.file_type().is_symlink() || !md.is_dir() {
                return Err(ERR_WRITE);
            }
            Ok(())
        }
        Err(_) => Err(ERR_WRITE),
    }
}

/// The store dir for `home` when every component already exists as a
/// real directory; `None` when any component is missing (nothing is
/// created: reads never write).
fn existing_store_dir(home: &Path) -> Result<Option<PathBuf>, &'static str> {
    let mut cur = home.to_path_buf();
    for component in ["Library", "Application Support", "KCode GPUI"] {
        cur.push(component);
        match std::fs::symlink_metadata(&cur) {
            Ok(md) if md.file_type().is_symlink() => return Err(ERR_INVALID),
            Ok(md) if md.is_dir() => {}
            Ok(_) => return Err(ERR_INVALID),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(ERR_READ),
        }
    }
    Ok(Some(cur))
}

/// A regular file with exactly one hard link and no group/other
/// permission bits; anything else is refused before it is read,
/// replaced, or chmodded.
#[cfg(unix)]
fn file_metadata_ok(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    meta.file_type().is_file() && meta.nlink() == 1 && meta.mode() & 0o077 == 0
}

#[cfg(not(unix))]
fn file_metadata_ok(meta: &std::fs::Metadata) -> bool {
    meta.file_type().is_file()
}

fn parse_set(value: Option<&serde_json::Value>) -> Result<BTreeSet<String>, &'static str> {
    let items = value
        .and_then(serde_json::Value::as_array)
        .ok_or(ERR_INVALID)?;
    let mut set = BTreeSet::new();
    for item in items {
        let entry = item.as_str().ok_or(ERR_INVALID)?;
        if !set.insert(entry.to_string()) {
            return Err(ERR_INVALID);
        }
    }
    Ok(set)
}

/// Strictly parse one `sidebar.json` payload: exact top-level and
/// per-environment key sets, version 1, and string arrays without
/// duplicates. Any deviation is invalid; nothing partial is used.
fn parse_folds(text: &str) -> Result<AllFolds, &'static str> {
    let value: serde_json::Value = serde_json::from_str(text).map_err(|_| ERR_INVALID)?;
    let top = value.as_object().ok_or(ERR_INVALID)?;
    if top.len() != 2
        || top.get("version").and_then(serde_json::Value::as_u64) != Some(1)
        || !top.contains_key("environments")
    {
        return Err(ERR_INVALID);
    }
    let envs = top
        .get("environments")
        .and_then(serde_json::Value::as_object)
        .ok_or(ERR_INVALID)?;
    let mut all = BTreeMap::new();
    for (environment_id, raw) in envs {
        let entry = raw.as_object().ok_or(ERR_INVALID)?;
        if entry.len() != 2 || !entry.contains_key("projects") || !entry.contains_key("suites") {
            return Err(ERR_INVALID);
        }
        let projects = parse_set(entry.get("projects"))?;
        let suites = parse_set(entry.get("suites"))?;
        all.insert(environment_id.clone(), (projects, suites));
    }
    Ok(all)
}

/// Read and validate `sidebar.json` in `dir`. `Ok(None)` when the
/// file is absent; a symlinked, non-regular, hardlinked,
/// group/other-readable, oversize, or invalid file is an error and
/// is left untouched.
fn read_validated(dir: &Path) -> Result<Option<AllFolds>, &'static str> {
    let file = sidebar_file(dir);
    let meta = match std::fs::symlink_metadata(&file) {
        Ok(md) if md.file_type().is_symlink() => return Err(ERR_INVALID),
        Ok(md) => md,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(ERR_READ),
    };
    if !file_metadata_ok(&meta) || meta.len() > MAX_BYTES {
        return Err(ERR_INVALID);
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(O_NOFOLLOW);
    }
    let handle = opts.open(&file).map_err(|_| ERR_READ)?;
    // Re-check on the opened handle (guards a swap between the
    // metadata check and the open), still before trusting any byte.
    let opened = handle.metadata().map_err(|_| ERR_READ)?;
    if !file_metadata_ok(&opened) {
        return Err(ERR_INVALID);
    }
    let mut text = String::new();
    handle
        .take(MAX_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(|_| ERR_INVALID)?;
    if over_cap(text.len()) {
        return Err(ERR_INVALID);
    }
    Ok(Some(parse_folds(&text)?))
}

fn serialize(all: &AllFolds) -> String {
    let environments: BTreeMap<String, serde_json::Value> = all
        .iter()
        .map(|(environment_id, (projects, suites))| {
            (
                environment_id.clone(),
                serde_json::json!({
                    "projects": projects.iter().collect::<Vec<_>>(),
                    "suites": suites.iter().collect::<Vec<_>>(),
                }),
            )
        })
        .collect();
    serde_json::json!({ "version": 1, "environments": environments }).to_string()
}

/// Refuse a destination that must never be replaced: a symlink, a
/// non-regular file, or (on unix) a hardlinked or group/other
/// readable file. Absent is fine.
fn check_destination(file: &Path) -> Result<(), &'static str> {
    match std::fs::symlink_metadata(file) {
        Ok(md) if md.file_type().is_symlink() => Err(ERR_WRITE),
        Ok(md) if !file_metadata_ok(&md) => Err(ERR_WRITE),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(ERR_WRITE),
    }
}

/// Write `payload` to `file` atomically: a uniquely named
/// same-directory temp file created `create_new` at mode `0600`,
/// synced, renamed over `file`, then mode-enforced and
/// directory-synced (best effort). Only a temp this call created is
/// ever removed on failure.
fn write_atomic(dir: &Path, file: &Path, payload: &str) -> Result<(), &'static str> {
    check_destination(file)?;
    static TMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!(
        ".sidebar.json.tmp-{}-{nanos}-{}",
        std::process::id(),
        TMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    ));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(O_NOFOLLOW);
    }
    let mut f = opts.open(&tmp).map_err(|_| ERR_WRITE)?;
    if f.write_all(payload.as_bytes())
        .and_then(|()| f.sync_all())
        .is_err()
    {
        drop(f);
        let _ = std::fs::remove_file(&tmp);
        return Err(ERR_WRITE);
    }
    drop(f);
    // Re-check right before the rename: a destination swapped in
    // since the first check must never be silently replaced.
    if check_destination(file).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err(ERR_WRITE);
    }
    if std::fs::rename(&tmp, file).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err(ERR_WRITE);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600))
            .map_err(|_| ERR_WRITE)?;
    }
    if let Ok(dir_file) = std::fs::File::open(dir) {
        let _ = dir_file.sync_all();
    }
    Ok(())
}

/// Load the collapsed project keys and suite ids saved for
/// `environment_id`. An absent file or environment yields empty
/// sets; an invalid file yields `Err`. Never writes to disk.
pub fn load(home: &Path, environment_id: &str) -> Result<EnvFolds, &'static str> {
    if home.as_os_str().is_empty() {
        return Err(ERR_READ);
    }
    let Some(dir) = existing_store_dir(home)? else {
        return Ok((BTreeSet::new(), BTreeSet::new()));
    };
    match read_validated(&dir)? {
        Some(all) => Ok(all
            .get(environment_id)
            .cloned()
            .unwrap_or((BTreeSet::new(), BTreeSet::new()))),
        None => Ok((BTreeSet::new(), BTreeSet::new())),
    }
}

/// Persist the collapsed project keys and suite ids for
/// `environment_id`, preserving every other environment's entry.
/// Creates the private store directory (`0700`) and file (`0600`)
/// as needed and writes atomically; an existing invalid file is
/// refused and left untouched.
pub fn save(
    home: &Path,
    environment_id: &str,
    projects: &BTreeSet<String>,
    suites: &BTreeSet<String>,
) -> Result<(), &'static str> {
    if home.as_os_str().is_empty() {
        return Err(ERR_WRITE);
    }
    let dir = store_dir(home);
    let app_support = dir.parent().ok_or(ERR_WRITE)?;
    let library = app_support.parent().ok_or(ERR_WRITE)?;
    ensure_real_dir(library, None)?;
    ensure_real_dir(app_support, None)?;
    ensure_real_dir(&dir, Some(0o700))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| ERR_WRITE)?;
    }
    let mut all = read_validated(&dir)?.unwrap_or_default();
    all.insert(
        environment_id.to_string(),
        (projects.clone(), suites.clone()),
    );
    let payload = serialize(&all);
    if over_cap(payload.len()) {
        return Err(ERR_WRITE);
    }
    write_atomic(&dir, &sidebar_file(&dir), &payload)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    /// Unique temp home, removed on drop. Tests only ever pass
    /// these temp homes — never the real home.
    struct TestHome(PathBuf);

    impl TestHome {
        fn new(label: &str) -> Self {
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "kcode-gpui-folds-{}-{n}-{nanos:x}-{label}",
                std::process::id()
            ));
            std::fs::create_dir_all(&path).expect("create test home");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn dir(&self) -> PathBuf {
            store_dir(&self.0)
        }

        fn file(&self) -> PathBuf {
            sidebar_file(&self.dir())
        }

        fn names(&self) -> Vec<String> {
            let mut names: Vec<String> = std::fs::read_dir(self.dir())
                .expect("read store dir")
                .map(|e| e.expect("entry").file_name().to_string_lossy().into_owned())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for TestHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn set_of(items: &[&str]) -> BTreeSet<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn empty() -> EnvFolds {
        (BTreeSet::new(), BTreeSet::new())
    }

    fn write_private(path: &Path, content: &str) {
        std::fs::write(path, content).expect("write fixture");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
                .expect("chmod fixture");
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

    #[test]
    fn absent_loads_empty_and_writes_nothing() {
        let home = TestHome::new("absent");
        assert_eq!(load(home.path(), "env-a").expect("absent load"), empty());
        assert_eq!(load(home.path(), "").expect("absent load"), empty());
        assert!(
            !home.path().join("Library").exists(),
            "load created the store"
        );

        // An absent environment in a present file is empty too,
        // and reading it changes nothing on disk.
        save(home.path(), "env-a", &set_of(&["p1"]), &empty().1).expect("save");
        let before = std::fs::read(home.file()).expect("read saved file");
        assert_eq!(load(home.path(), "env-other").expect("load"), empty());
        assert_eq!(std::fs::read(home.file()).expect("re-read"), before);
        assert_eq!(home.names(), vec!["sidebar.json".to_string()]);
    }

    #[test]
    fn cross_launch_roundtrip_preserves_special_keys() {
        let home = TestHome::new("roundtrip");
        // "" is the No project key; NUL-prefixed keys are nested
        // parents and the Suites section; colons and non-ASCII are
        // ordinary project ids. All must survive a fresh load.
        let projects = set_of(&[
            "",
            "p:1",
            "theme:dark:extra",
            "café-日本",
            "\u{0}parent-thread",
            "\u{0}suites-section",
            "\u{0}[\"env-b\",\"thread:1\"]",
            "a\u{0}b-interior",
        ]);
        let suites = set_of(&["suite:1", "café-suite"]);
        save(home.path(), "env-a", &projects, &suites).expect("save");

        let (loaded_projects, loaded_suites) =
            load(home.path(), "env-a").expect("reload after relaunch");
        assert_eq!(loaded_projects, projects);
        assert_eq!(loaded_suites, suites);

        // The file carries fold keys only: no credential or content
        // field names ever appear.
        let raw = std::fs::read_to_string(home.file()).expect("read raw file");
        for forbidden in ["token", "\"title\"", "\"message\"", "SECRET"] {
            assert!(!raw.contains(forbidden), "file contains {forbidden}");
        }

        // Clearing the folds persists as empty sets, not a stale entry.
        save(home.path(), "env-a", &empty().0, &empty().1).expect("clear");
        assert_eq!(load(home.path(), "env-a").expect("load"), empty());
    }

    #[test]
    fn environments_stay_separate_and_sibling_saves_preserve() {
        let home = TestHome::new("envs");
        save(home.path(), "env-a", &set_of(&["a1"]), &set_of(&["sa"])).expect("save env-a");
        save(home.path(), "env-b", &set_of(&["b1"]), &set_of(&["sb"])).expect("save env-b");
        save(home.path(), "", &set_of(&["no-env"]), &empty().1).expect("save empty env");
        save(home.path(), "demo", &set_of(&["d1"]), &empty().1).expect("save demo");

        // Re-saving one environment must not drop or mix the others.
        save(home.path(), "env-a", &set_of(&["a2"]), &empty().1).expect("re-save env-a");

        assert_eq!(
            load(home.path(), "env-a").expect("load env-a"),
            (set_of(&["a2"]), empty().1)
        );
        assert_eq!(
            load(home.path(), "env-b").expect("load env-b"),
            (set_of(&["b1"]), set_of(&["sb"]))
        );
        assert_eq!(
            load(home.path(), "").expect("load empty env"),
            (set_of(&["no-env"]), empty().1)
        );
        assert_eq!(
            load(home.path(), "demo").expect("load demo"),
            (set_of(&["d1"]), empty().1)
        );
        assert_eq!(load(home.path(), "env-c").expect("load absent"), empty());
    }

    #[test]
    fn invalid_files_fail_closed_and_are_never_overwritten() {
        let cases = [
            "garbage",
            "",
            "{\"version\":2,\"environments\":{}}",
            "{\"version\":1.0,\"environments\":{}}",
            "{\"version\":1}",
            "{\"version\":1,\"environments\":[],\"extra\":true}",
            "{\"version\":1,\"environments\":{\"env-a\":{\"projects\":[],\"suites\":[]}},\"x\":1}",
            "{\"version\":1,\"environments\":{\"env-a\":{\"projects\":[1],\"suites\":[]}}}",
            "{\"version\":1,\"environments\":{\"env-a\":{\"projects\":[]}}}",
            "{\"version\":1,\"environments\":{\"env-a\":{\"projects\":[],\"suites\":[],\"titles\":[\"t\"]}}}",
            "{\"version\":1,\"environments\":{\"env-a\":{\"projects\":[\"p\",\"p\"],\"suites\":[]}}}",
            "{\"version\":1,\"environments\":{\"env-a\":{\"projects\":[],\"suites\":[]}}} trailing",
            "[]",
        ];
        for (index, raw) in cases.iter().enumerate() {
            let home = TestHome::new(&format!("invalid-{index}"));
            std::fs::create_dir_all(home.dir()).expect("create store dir");
            write_private(&home.file(), raw);
            assert!(load(home.path(), "env-a").is_err(), "accepted case {index}");
            assert!(
                save(home.path(), "env-a", &set_of(&["p"]), &empty().1).is_err(),
                "save overwrote invalid case {index}"
            );
            assert_eq!(
                std::fs::read_to_string(home.file()).expect("re-read invalid"),
                *raw,
                "invalid case {index} was modified"
            );
            assert_eq!(home.names(), vec!["sidebar.json".to_string()]);
        }

        // Oversize is invalid even before parsing.
        let home = TestHome::new("invalid-oversize");
        std::fs::create_dir_all(home.dir()).expect("create store dir");
        let big = "x".repeat((MAX_BYTES as usize) + 1);
        write_private(&home.file(), &big);
        assert!(load(home.path(), "env-a").is_err());
        assert!(save(home.path(), "env-a", &empty().0, &empty().1).is_err());
        assert_eq!(
            std::fs::metadata(home.file()).expect("metadata").len(),
            big.len() as u64
        );
    }

    #[test]
    #[cfg(unix)]
    fn symlinked_dir_file_and_non_regular_are_refused() {
        use std::os::unix::fs::symlink;
        // Symlinked leaf dir: nothing may be created in the victim.
        let home = TestHome::new("symlink-dir");
        let victim = TestHome::new("symlink-dir-victim");
        let app_support = home.path().join("Library/Application Support");
        std::fs::create_dir_all(&app_support).expect("create app support");
        symlink(victim.path(), app_support.join("KCode GPUI")).expect("symlink dir");
        assert!(load(home.path(), "env-a").is_err());
        assert!(save(home.path(), "env-a", &empty().0, &empty().1).is_err());
        assert!(
            !victim.path().join("sidebar.json").exists(),
            "write followed the dir symlink"
        );

        // Symlinked sidebar.json: load and save refuse, victim intact.
        let home2 = TestHome::new("symlink-file");
        let victim_file = victim.path().join("victim.txt");
        std::fs::write(&victim_file, "sentinel").expect("write victim");
        std::fs::create_dir_all(home2.dir()).expect("create store dir");
        symlink(&victim_file, home2.file()).expect("symlink file");
        assert!(load(home2.path(), "env-a").is_err());
        assert!(save(home2.path(), "env-a", &empty().0, &empty().1).is_err());
        assert_eq!(
            std::fs::read_to_string(&victim_file).expect("read victim"),
            "sentinel"
        );

        // A directory at sidebar.json is non-regular: refused.
        let home3 = TestHome::new("dir-file");
        std::fs::create_dir_all(home3.file()).expect("create dir at file path");
        assert!(load(home3.path(), "env-a").is_err());
        assert!(save(home3.path(), "env-a", &empty().0, &empty().1).is_err());
        assert!(home3.file().is_dir());
    }

    #[test]
    #[cfg(unix)]
    fn hardlinked_sidebar_is_refused_without_touching_other_name() {
        let home = TestHome::new("hardlink");
        let other = TestHome::new("hardlink-other");
        std::fs::create_dir_all(home.dir()).expect("create store dir");
        let victim = other.path().join("session.json");
        write_private(&victim, "credential-sentinel");
        std::fs::hard_link(&victim, home.file()).expect("hardlink");
        assert_eq!(mode_777(&victim), 0o600);

        assert!(load(home.path(), "env-a").is_err());
        assert!(save(home.path(), "env-a", &empty().0, &empty().1).is_err());
        assert_eq!(
            std::fs::read_to_string(&victim).expect("read victim"),
            "credential-sentinel"
        );
        assert_eq!(mode_777(&victim), 0o600, "victim mode was changed");
    }

    #[test]
    #[cfg(unix)]
    fn private_permissions_and_no_temp_leftovers() {
        use std::os::unix::fs::PermissionsExt;
        let home = TestHome::new("perms");
        save(home.path(), "env-a", &set_of(&["p1"]), &empty().1).expect("save");
        assert_eq!(mode_777(&home.dir()), 0o700);
        assert_eq!(mode_777(&home.file()), 0o600);
        assert_eq!(home.names(), vec!["sidebar.json".to_string()]);

        // A loosened pre-existing leaf dir is tightened back on save.
        std::fs::set_permissions(home.dir(), std::fs::Permissions::from_mode(0o755))
            .expect("loosen dir");
        save(home.path(), "env-b", &set_of(&["p2"]), &empty().1).expect("save again");
        assert_eq!(mode_777(&home.dir()), 0o700);
        assert_eq!(home.names(), vec!["sidebar.json".to_string()]);

        // A group/other-readable file is refused on load, and the
        // read must not chmod or otherwise modify it.
        let before = std::fs::read(home.file()).expect("read file");
        std::fs::set_permissions(home.file(), std::fs::Permissions::from_mode(0o644))
            .expect("loosen file");
        assert!(load(home.path(), "env-a").is_err());
        assert_eq!(mode_777(&home.file()), 0o644, "load chmodded the file");
        assert_eq!(std::fs::read(home.file()).expect("re-read"), before);
    }

    #[test]
    fn credentials_intact_through_save_load_and_failure() {
        let home = TestHome::new("credentials");
        std::fs::create_dir_all(home.dir()).expect("create store dir");
        let session = home.dir().join("session.json");
        let pairing = home.dir().join("pairing.json");
        write_private(&session, "session-sentinel");
        write_private(&pairing, "pairing-sentinel");

        save(home.path(), "env-a", &set_of(&["p1"]), &set_of(&["s1"])).expect("save");
        assert_eq!(load(home.path(), "env-a").expect("load").0, set_of(&["p1"]));
        assert_eq!(
            std::fs::read_to_string(&session).expect("read session"),
            "session-sentinel"
        );
        assert_eq!(
            std::fs::read_to_string(&pairing).expect("read pairing"),
            "pairing-sentinel"
        );

        // Failure path: replace sidebar.json with a hardlink to
        // session.json. Both folds calls must refuse, and the
        // credential file (the other name) must stay byte-identical.
        std::fs::remove_file(home.file()).expect("remove sidebar");
        #[cfg(unix)]
        std::fs::hard_link(&session, home.file()).expect("hardlink session");
        #[cfg(not(unix))]
        std::fs::write(home.file(), "garbage").expect("write garbage");
        assert!(load(home.path(), "env-a").is_err());
        assert!(save(home.path(), "env-b", &empty().0, &empty().1).is_err());
        assert_eq!(
            std::fs::read_to_string(&session).expect("read session after failure"),
            "session-sentinel"
        );
        assert_eq!(
            std::fs::read_to_string(&pairing).expect("read pairing after failure"),
            "pairing-sentinel"
        );
        for name in home.names() {
            assert!(
                ["pairing.json", "session.json", "sidebar.json"].contains(&name.as_str()),
                "unexpected file authored: {name}"
            );
        }
    }

    #[test]
    fn reads_never_modify_the_file() {
        let home = TestHome::new("read-only");
        save(home.path(), "env-a", &set_of(&["p1"]), &set_of(&["s1"])).expect("save");
        let before = std::fs::read(home.file()).expect("read file");
        for _ in 0..3 {
            assert_eq!(
                load(home.path(), "env-a").expect("load"),
                (set_of(&["p1"]), set_of(&["s1"]))
            );
            assert_eq!(
                load(home.path(), "absent").expect("load absent env"),
                empty()
            );
        }
        assert_eq!(std::fs::read(home.file()).expect("re-read"), before);
        assert_eq!(home.names(), vec!["sidebar.json".to_string()]);
    }
}

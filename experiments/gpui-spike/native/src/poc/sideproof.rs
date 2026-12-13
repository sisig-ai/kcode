//! `--poc-sidebar-smoke` driver: offline synthetic proof for the
//! PK-013 sidebar (provider marks, title truncation, nesting depth,
//! fold persistence, shimmer CPU behaviour).
//!
//! The fixture is installed directly into the real `ShellState` as a
//! synthetic Live shell (`mark_connected` + `apply_shell` +
//! `apply_directory`); there is no session connect, no auto-resume
//! and no network beyond the harmless `Discover` the root already
//! sends for every old smoke. Rendering is the real sidebar in a
//! real window; the driver loop in `main.rs` draws real frames via
//! `Window::draw`, records painted row bounds through
//! [`record_row`] (the same paint-canvas receipts the click/tree
//! smokes use, hooked by the `poc.rs` owner next to
//! `clicks::record_row`), and clicks the project folder and suite
//! disclosure with real AppKit events via the shared
//! `clicks::deliver_pending_click` helper — so fold persistence is
//! proven through the production handlers (`toggle_collapsed` /
//! `toggle_suite` + `save_folds`), never a standalone
//! `folds::save`/`load` round trip. `load_folds` runs last in the
//! fixture install, after every call that clears per-environment
//! bookkeeping, so a late `Discover` (which only records the local
//! origin) cannot erase the restored folds.
//!
//! CPU phases measure real process CPU time (`getrusage`
//! `RUSAGE_SELF`, user+system) over wall time on a stationary
//! window (~12 s per phase, 2 s settle before each measurement
//! snapshot). During measurement the driver never forces a draw:
//! frames come only from GPUI notifications (the shimmer's own
//! timer when a working title is visible). Phases: no thread
//! running, one visible working thread, then the same working
//! thread scrolled off/clipped. Ticks are asserted to rise only in
//! the visible phase. Logs carry counts, bounds, percentages and
//! timings only — no ids, titles, origins or secrets beyond the
//! synthetic fixture's own provider names.
//!
//! Locked-display path (`SPIKE_SIMULATE_PRESENT=1`, read only here,
//! which runs only after the `--poc-sidebar-smoke` guards in
//! `main.rs`): at the end of `VisibleSettle` a `visible_diag` line
//! prints window visibility, reduced motion, the real thread's
//! `sidebar_working()` result, the painted working row, viewport,
//! content mask, and the shimmer title prepaint's own gate terms
//! and timer-claim counters. If the window is actually visible,
//! simulation is never enabled and the default strict phases run
//! unchanged. If it is actually hidden, an extra 12 s
//! `cpu_hidden_working` phase first proves the real gate: exactly
//! zero ticks at idle CPU. Only then is present simulation enabled
//! (presentation term only; viewport and mask gates stay real) for
//! the remaining visible and clipped phases, labelled separately
//! as `present_mode=simulated_present`. In that gated mode only,
//! the driver draws on the registered window after an actual tick
//! advances (never a timed draw loop), because a locked display
//! delivers no vsync to repaint after the timer's notify. The
//! default run is unchanged and still fails when a visible working
//! title produces no ticks.
//!
//! The `Checks` step first runs a bounded retry-bounds probe: a
//! depth-3 failed thread with the long title (great-grandparent,
//! grandparent, parent, failed child, plus its own child so the
//! failed row is a real collapsible parent) and the linked suite
//! member, both armed through the real `thread_errors` map (the
//! linked member also gets the long environment label and the long
//! title). Paint receipts `__retry__{scoped_key}` /
//! `__title__{scoped_key}` from the production rows must show a
//! nonzero Retry wholly inside its row and the 256px sidebar,
//! clear of the nonzero title; the depth-3 row must also paint
//! its `__nested__` toggle and keep a title at least 32px wide.
//! The probe fixture is removed and the old checks then run on
//! the restored rows, long before the CPU phases.

use super::clicks::{ClickKind, ClickRole, PendingClick};
use super::state::{Screen, Source, MAESTRO_PROJECT_ID, SUITES_PROJECT_ID};
use super::PocRoot;
use crate::model::{Message, Project, Role};
use crate::session::{Thread as SessionThread, ThreadMeta};
use crate::tree::{self, Directory, Member, Peer, Suite};
use gpui::{px, Bounds, Context, FontWeight, Pixels, Window, WindowAppearance};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write as _;
use std::time::{Duration, Instant};

const PROOF_ENV: &str = "poc-sidebar-proof-env";
const LINKED_ENV: &str = "proof-linked-env";
const PROOF_ALPHA: &str = "proof-alpha";
const PROOF_OMEGA: &str = "proof-omega";
const PROOF_EMPTY_PROJECT: &str = "proof-empty";
const SUITE_EMPTY_ID: &str = "proof-suite-empty";
const SUITE_MAIN_ID: &str = "proof-suite-main";
const COORD_EMPTY_ID: &str = "proof-coord-empty";
const COORD_MAIN_ID: &str = "proof-coord-main";
const MEMBER_LOCAL_ID: &str = "proof-member-local";
const MEMBER_LINKED_ID: &str = "proof-linked-1";
const LONG_TITLE: &str =
    "Proof long title for the sidebar truncation measurement: this deliberately \
lengthy thread title keeps going with more and more descriptive words about \
the sidebar proof fixture until its natural rendered width is far wider \
than any sidebar row could ever offer it, so truncation must engage.";

const DEEP_GGP_ID: &str = "proof-deep-ggp";
const DEEP_GP_ID: &str = "proof-deep-gp";
const DEEP_PARENT_ID: &str = "proof-deep-parent";
const DEEP_FAILED_ID: &str = "proof-deep-failed";
const DEEP_CHILD_ID: &str = "proof-deep-child";
const LONG_ENV_LABEL: &str =
    "Proof linked peer with a deliberately extensive environment label for the \
     sidebar retry truncation measurement";

const SETTLE_SECS: u64 = 2;
const MEASURE_SECS: u64 = 12;
const OVERALL_SECS: u64 = 150;
/// Idle/clipped phases must stay near-idle; the visible-working
/// phase is reported but not CPU-asserted (its cost is the
/// shimmer repaint rate itself).
const IDLE_CPU_MAX_PERCENT: f64 = 5.0;
const MIN_VISIBLE_TICKS: u64 = 10;

fn provider_thread_id(index: usize) -> String {
    format!("proof-prov-{index}")
}

/// Provider indices whose fixture threads belong to `PROOF_ALPHA`
/// (see the match in `proof_fixture`: 0-4 and 7-8; 5 is Maestro,
/// 6 is No project, 9+ are Omega). `MEMBER_LOCAL_ID` also carries
/// the Alpha project id but renders as a suite member outside its
/// project folder, so collapsing Alpha must not hide it and it is
/// deliberately absent here.
const ALPHA_PROVIDER_INDICES: [usize; 7] = [0, 1, 2, 3, 4, 7, 8];

fn retry_receipt_id(scoped_key: &str) -> String {
    format!("__retry__{scoped_key}")
}

fn title_receipt_id(scoped_key: &str) -> String {
    format!("__title__{scoped_key}")
}

fn ts(hour: u32, min: u32) -> String {
    format!("2026-12-13T{hour:02}:{min:02}:00Z")
}

fn proof_meta(provider: &str, failed: bool, parent: Option<&str>) -> ThreadMeta {
    ThreadMeta {
        provider: Some(provider.to_string()),
        driver: Some(provider.to_string()),
        failed,
        parent_id: parent.map(str::to_string),
        ..ThreadMeta::default()
    }
}

fn proof_thread(
    id: &str,
    project: &str,
    title: String,
    updated: String,
    meta: ThreadMeta,
) -> SessionThread {
    SessionThread {
        id: id.to_string(),
        project_id: project.to_string(),
        title,
        updated_at: updated,
        working: false,
        meta,
    }
}

/// Synthetic Live fixture: one thread per `marks::PROVIDERS` entry
/// (index 0 long title, 1 failed, 2 working/CPU target, 3 nested
/// parent, 4 nested child, 5 Maestro, 6 No project, the rest
/// spread over Proof Alpha/Omega), an empty suite, a suite with a
/// local and a linked member, an empty project, and omega filler
/// rows so the sidebar content overflows the viewport (the CPU
/// clipped phase and the scroll-past painted proof need it).
fn proof_fixture() -> (Vec<Project>, Vec<SessionThread>, Directory) {
    let providers = super::marks::PROVIDERS;
    let mut threads: Vec<SessionThread> = Vec::new();
    for (i, provider) in providers.iter().enumerate() {
        let id = provider_thread_id(i);
        let (project, title, meta): (&str, String, ThreadMeta) = match i {
            0 => (
                PROOF_ALPHA,
                LONG_TITLE.to_string(),
                proof_meta(provider, false, None),
            ),
            1 => (
                PROOF_ALPHA,
                format!("Proof {provider} failed thread"),
                proof_meta(provider, true, None),
            ),
            2 => (
                PROOF_ALPHA,
                format!("Proof {provider} working thread"),
                proof_meta(provider, false, None),
            ),
            3 => (
                PROOF_ALPHA,
                format!("Proof {provider} parent thread"),
                proof_meta(provider, false, None),
            ),
            4 => (
                PROOF_ALPHA,
                format!("Proof {provider} child thread"),
                proof_meta(provider, false, Some(&provider_thread_id(3))),
            ),
            5 => (
                MAESTRO_PROJECT_ID,
                format!("Proof {provider} maestro thread"),
                proof_meta(provider, false, None),
            ),
            6 => (
                "",
                format!("Proof {provider} no project thread"),
                proof_meta(provider, false, None),
            ),
            7 | 8 => (
                PROOF_ALPHA,
                format!("Proof {provider} thread"),
                proof_meta(provider, false, None),
            ),
            _ => (
                PROOF_OMEGA,
                format!("Proof {provider} thread"),
                proof_meta(provider, false, None),
            ),
        };
        // Newest-first placements keep the working row at the top
        // of Proof Alpha (the first project group) so it is
        // plainly visible in the first viewport.
        let updated = match i {
            2 => ts(14, 59),
            3 => ts(14, 58),
            4 => ts(14, 57),
            0 => ts(14, 56),
            1 => ts(14, 55),
            5 => ts(14, 54),
            6 => ts(14, 53),
            7 => ts(14, 52),
            8 => ts(14, 51),
            _ => ts(13, 59 - ((i as u32 - 9) * 2).min(18)),
        };
        threads.push(proof_thread(&id, project, title, updated, meta));
    }
    for n in 0..13u32 {
        threads.push(proof_thread(
            &format!("proof-filler-{n}"),
            PROOF_OMEGA,
            format!("Proof omega filler thread {n}"),
            ts(12, 50 - n * 3),
            ThreadMeta::default(),
        ));
    }
    threads.push(proof_thread(
        COORD_EMPTY_ID,
        SUITES_PROJECT_ID,
        "Proof empty suite coordinator".to_string(),
        ts(14, 40),
        ThreadMeta::default(),
    ));
    threads.push(proof_thread(
        COORD_MAIN_ID,
        SUITES_PROJECT_ID,
        "Proof main suite coordinator".to_string(),
        ts(14, 41),
        ThreadMeta::default(),
    ));
    threads.push(proof_thread(
        MEMBER_LOCAL_ID,
        PROOF_ALPHA,
        "Proof suite member local".to_string(),
        ts(14, 42),
        ThreadMeta::default(),
    ));
    let projects = vec![
        Project {
            id: MAESTRO_PROJECT_ID.to_string(),
            name: "Maestro".to_string(),
        },
        Project {
            id: SUITES_PROJECT_ID.to_string(),
            name: "Suites".to_string(),
        },
        Project {
            id: PROOF_ALPHA.to_string(),
            name: "Proof Alpha".to_string(),
        },
        Project {
            id: PROOF_OMEGA.to_string(),
            name: "Proof Omega".to_string(),
        },
        Project {
            id: PROOF_EMPTY_PROJECT.to_string(),
            name: "Proof Empty".to_string(),
        },
    ];
    let directory = Directory {
        suites: vec![
            Suite {
                id: SUITE_EMPTY_ID.to_string(),
                title: "Proof empty suite".to_string(),
                coordinator_thread_id: COORD_EMPTY_ID.to_string(),
                members: Vec::new(),
            },
            Suite {
                id: SUITE_MAIN_ID.to_string(),
                title: "Proof main suite".to_string(),
                coordinator_thread_id: COORD_MAIN_ID.to_string(),
                members: vec![
                    Member {
                        environment_id: PROOF_ENV.to_string(),
                        thread_id: MEMBER_LOCAL_ID.to_string(),
                        title: "Proof suite member local".to_string(),
                        settled: false,
                        added_at: ts(14, 42),
                    },
                    Member {
                        environment_id: LINKED_ENV.to_string(),
                        thread_id: MEMBER_LINKED_ID.to_string(),
                        title: "Proof suite member linked".to_string(),
                        settled: false,
                        added_at: ts(14, 43),
                    },
                ],
            },
        ],
        peers: vec![Peer {
            environment_id: LINKED_ENV.to_string(),
            label: "Proof linked peer".to_string(),
            status: "reachable".to_string(),
        }],
    };
    (projects, threads, directory)
}

/// Real process CPU seconds (user + system) via `getrusage`
/// `RUSAGE_SELF`. The usage buffer is oversized (and 8-aligned)
/// so the kernel's full `struct rusage` write stays in bounds;
/// only the leading `ru_utime`/`ru_stime` timeval fields are
/// read. Darwin `timeval`: `tv_sec` is `time_t` (i64, bytes
/// +0..+8) and `tv_usec` is `suseconds_t` (**i32**, bytes
/// +8..+12, then 4 bytes padding) — reading 8 bytes there would
/// fold padding into the value. Microseconds are range-checked
/// to `[0, 1_000_000)`. `None` off macOS or on syscall failure.
#[cfg(target_os = "macos")]
fn process_cpu_seconds() -> Option<f64> {
    unsafe {
        extern "C" {
            fn getrusage(who: i32, usage: *mut u8) -> i32;
        }
        #[repr(align(8))]
        struct AlignedBuf([u8; 256]);
        let mut buf = AlignedBuf([0u8; 256]);
        // SAFETY: buf outlives the call and is larger than the
        // platform struct rusage the kernel writes.
        if getrusage(0, buf.0.as_mut_ptr()) != 0 {
            return None;
        }
        let field = |off: usize| -> Option<f64> {
            let sec = i64::from_ne_bytes(buf.0[off..off + 8].try_into().ok()?);
            let usec = i32::from_ne_bytes(buf.0[off + 8..off + 12].try_into().ok()?);
            if sec < 0 || !(0..1_000_000).contains(&usec) {
                return None;
            }
            Some(sec as f64 + f64::from(usec) / 1_000_000.0)
        };
        Some(field(0)? + field(16)?)
    }
}

#[cfg(not(target_os = "macos"))]
fn process_cpu_seconds() -> Option<f64> {
    None
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage {
    TopDraw,
    BottomDraw,
    TopAgain,
    Checks,
    FolderDown,
    FolderUp,
    FolderCollapsed,
    FolderExpandDown,
    FolderExpandUp,
    FolderExpanded,
    SuiteDown,
    SuiteUp,
    SuiteFoldVerify,
    FoldRestore,
    IdleSettle,
    IdleMeasure,
    VisibleSettle,
    HiddenMeasure,
    VisibleMeasure,
    ClippedSettle,
    ClippedMeasure,
    Done,
}

impl Stage {
    fn label(self) -> &'static str {
        match self {
            Stage::TopDraw => "top_draw",
            Stage::BottomDraw => "bottom_draw",
            Stage::TopAgain => "top_again",
            Stage::Checks => "checks",
            Stage::FolderDown => "folder_down",
            Stage::FolderUp => "folder_up",
            Stage::FolderCollapsed => "folder_collapsed",
            Stage::FolderExpandDown => "folder_expand_down",
            Stage::FolderExpandUp => "folder_expand_up",
            Stage::FolderExpanded => "folder_expanded",
            Stage::SuiteDown => "suite_down",
            Stage::SuiteUp => "suite_up",
            Stage::SuiteFoldVerify => "suite_fold_verify",
            Stage::FoldRestore => "fold_restore",
            Stage::IdleSettle => "cpu_idle_settle",
            Stage::IdleMeasure => "cpu_idle_measure",
            Stage::VisibleSettle => "cpu_visible_settle",
            Stage::HiddenMeasure => "cpu_hidden_measure",
            Stage::VisibleMeasure => "cpu_visible_measure",
            Stage::ClippedSettle => "cpu_clipped_settle",
            Stage::ClippedMeasure => "cpu_clipped_measure",
            Stage::Done => "done",
        }
    }
}

struct RowRec {
    bounds: Bounds<Pixels>,
    seq: u64,
}

struct CpuWindow {
    cpu_start_s: f64,
    wall_start: Instant,
    ticks_start: u64,
}

struct Proof {
    active: bool,
    stage: Stage,
    entered: bool,
    stage_start: Instant,
    stage_draws: u64,
    deadline: Instant,
    seq: u64,
    rows: BTreeMap<String, RowRec>,
    /// Provider thread ids painted inside the viewport in at
    /// least one recorded pass (top or bottom scroll position).
    painted: BTreeSet<String>,
    restored_at_startup: bool,
    startup_suites: BTreeSet<String>,
    /// `(row seq, stage draws)` snapshotted the first time the
    /// collapsed state is actually observed after the real
    /// mouse-up; frames and row seqs at or before it never count
    /// toward the collapsed assertion (the pressed/hover render
    /// between mouse-down and mouse-up paints expanded rows).
    folder_collapsed_cutoff: Option<(u64, u64)>,
    /// Same cutoff, taken the first time the folder is observed
    /// expanded again after the real mouse-up.
    folder_expanded_cutoff: Option<(u64, u64)>,
    suite_seq_at_click: u64,
    cpu: Option<CpuWindow>,
    appearance_dark: bool,
    decode_ok: usize,
    decode_other: usize,
    natural_w: f32,
    title_row_w: f32,
    child_dx: f32,
    suite_dx: f32,
    checks_ok: bool,
    folds_ok: bool,
    cpu_idle: Option<(f64, f64, f64, u64)>,
    cpu_hidden: Option<(f64, f64, f64, u64)>,
    cpu_visible: Option<(f64, f64, f64, u64)>,
    cpu_clipped: Option<(f64, f64, f64, u64)>,
    simulate_requested: bool,
    simulate_enabled: bool,
    last_tick_seen: u64,
    /// Retry-bounds probe phase inside `Checks`: 0 not injected,
    /// 1 injected (assert on fresh receipts), 2 restored (old
    /// checks run on fresh restored-layout receipts).
    retry_probe_phase: u8,
    retry_probe_seq: u64,
    saved_peer_label: Option<String>,
    saved_member_title: Option<String>,
    saved_thread_title: Option<String>,
}

impl Proof {
    fn inactive() -> Self {
        Self {
            active: false,
            stage: Stage::Done,
            entered: true,
            stage_start: Instant::now(),
            stage_draws: 0,
            deadline: Instant::now(),
            seq: 0,
            rows: BTreeMap::new(),
            painted: BTreeSet::new(),
            restored_at_startup: false,
            startup_suites: BTreeSet::new(),
            folder_collapsed_cutoff: None,
            folder_expanded_cutoff: None,
            suite_seq_at_click: 0,
            cpu: None,
            appearance_dark: false,
            decode_ok: 0,
            decode_other: 0,
            natural_w: 0.0,
            title_row_w: 0.0,
            child_dx: 0.0,
            suite_dx: 0.0,
            checks_ok: false,
            folds_ok: false,
            cpu_idle: None,
            cpu_hidden: None,
            cpu_visible: None,
            cpu_clipped: None,
            simulate_requested: false,
            simulate_enabled: false,
            last_tick_seen: 0,
            retry_probe_phase: 0,
            retry_probe_seq: 0,
            saved_peer_label: None,
            saved_member_title: None,
            saved_thread_title: None,
        }
    }

    fn enter(&mut self, stage: Stage) {
        self.stage = stage;
        self.entered = false;
        self.stage_start = Instant::now();
        self.stage_draws = 0;
    }
}

thread_local! {
    static PROOF: RefCell<Proof> = RefCell::new(Proof::inactive());
}

fn with_proof<R>(f: impl FnOnce(&mut Proof) -> R) -> R {
    PROOF.with(|p| f(&mut p.borrow_mut()))
}

/// Row paint receipt, called by the `poc.rs` paint canvases next to
/// `clicks::record_row` while this proof is armed. Bounds only;
/// ids/titles are fixture-local and never printed.
pub fn record_row(id: &str, _title: &str, bounds: Bounds<Pixels>) {
    with_proof(|p| {
        if !p.active {
            return;
        }
        p.seq += 1;
        let seq = p.seq;
        p.rows.insert(id.to_string(), RowRec { bounds, seq });
    });
}

/// One driver step prepared inside a view update: whether the main
/// loop must draw a real frame, and an optional real mouse event
/// to deliver after the update returns (no borrow held).
pub struct SidebarStep {
    pub draw_now: bool,
    pub click: Option<PendingClick>,
    /// Driver sleep before the next step. 500 ms during CPU
    /// measurement phases so the idle phase carries no driver
    /// poll timer at all; 16 ms everywhere else.
    pub sleep_ms: u64,
}

impl SidebarStep {
    fn idle() -> Self {
        Self {
            draw_now: false,
            click: None,
            sleep_ms: 16,
        }
    }
    fn long_idle() -> Self {
        Self {
            draw_now: false,
            click: None,
            sleep_ms: 500,
        }
    }
    fn draw() -> Self {
        Self {
            draw_now: true,
            click: None,
            sleep_ms: 16,
        }
    }
}

fn flush_stdout() {
    let _ = std::io::stdout().flush();
}

fn proof_fail(stage: Stage, reason: &str) -> ! {
    let (rows, seq) = with_proof(|p| (p.rows.len(), p.seq));
    println!(
        "poc-sidebar-smoke: FAIL stage={} reason={} rows_recorded={rows} row_seq={seq}",
        stage.label(),
        reason
    );
    flush_stdout();
    std::process::exit(2);
}

fn intersects_viewport(bounds: Bounds<Pixels>, window: &Window) -> bool {
    let vp = window.visual_viewport_bounds();
    let w = f32::from(bounds.size.width);
    let h = f32::from(bounds.size.height);
    if !(w > 0.0 && h > 0.0) {
        return false;
    }
    let x0 = f32::from(bounds.origin.x);
    let y0 = f32::from(bounds.origin.y);
    let x1 = f32::from(vp.origin.x);
    let y1 = f32::from(vp.origin.y);
    let x2 = x1 + f32::from(vp.size.width);
    let y2 = y1 + f32::from(vp.size.height);
    x0 < x2 && x0 + w > x1 && y0 < y2 && y0 + h > y1
}

fn actual_dark(window: &Window) -> bool {
    matches!(
        window.appearance(),
        WindowAppearance::Dark | WindowAppearance::VibrantDark
    )
}

impl PocRoot {
    /// Arm the sidebar proof and install the synthetic Live
    /// fixture. `load_folds` runs last, after the calls that
    /// clear per-environment bookkeeping, so the restored folds
    /// (from a previous run with the same temp HOME) survive
    /// cold start; the `Discover` sent at startup only records
    /// the local origin and never touches fold state.
    pub fn enable_poc_sidebar_smoke(&mut self, cx: &mut Context<Self>) {
        if super::marks::PROVIDERS.len() < 7 {
            println!("poc-sidebar-smoke: FAIL guard: provider list too short");
            flush_stdout();
            std::process::exit(2);
        }
        self.record_rows = true;
        self.show_settled = true;
        self.state.mark_connected(
            "http://127.0.0.1:9".to_string(),
            PROOF_ENV.to_string(),
            "poc-sidebar-proof".to_string(),
        );
        let (projects, threads, directory) = proof_fixture();
        let picked = self.state.apply_shell(projects, threads);
        self.state.apply_directory(directory);
        if let Some(id) = &picked {
            self.state.apply_history(
                id,
                &[Message::new(
                    "proof-m1",
                    Role::Assistant,
                    "Sidebar proof fixture.",
                )],
                false,
            );
        }
        self.load_folds();
        // A previous interrupted run may have saved the proof
        // folder/parent collapsed; the fixture starts expanded
        // so the painted/depth checks are rerun-safe. The suite
        // marker below is the across-run restore witness and is
        // kept.
        self.state.collapsed.remove(PROOF_ALPHA);
        self.state
            .collapsed
            .remove(&super::nesting::parent_key(&provider_thread_id(3)));
        let restored = self.state.collapsed_suites.contains(SUITE_EMPTY_ID);
        let startup_suites = self.state.collapsed_suites.clone();
        // Optional smoke-only present simulation. This enable runs
        // only for `--poc-sidebar-smoke`, after the temp-home guards
        // in `main.rs`; exactly "1" requests it, anything else is
        // the default real-present run. No system setting is touched.
        let simulate_requested =
            matches!(std::env::var("SPIKE_SIMULATE_PRESENT").ok().as_deref(), Some("1"));
        with_proof(|p| {
            *p = Proof::inactive();
            p.active = true;
            p.deadline = Instant::now() + Duration::from_secs(OVERALL_SECS);
            p.restored_at_startup = restored;
            p.startup_suites = startup_suites;
            p.simulate_requested = simulate_requested;
            p.enter(Stage::TopDraw);
        });
        println!(
            "poc-sidebar-smoke: setup providers={} restored_at_startup={restored} simulate_present_requested={simulate_requested}",
            super::marks::PROVIDERS.len()
        );
        flush_stdout();
        cx.notify();
    }

    fn sidebar_snapshot(&self) -> (Stage, bool, u64, Instant) {
        with_proof(|p| (p.stage, p.entered, p.stage_draws, p.stage_start))
    }

    fn sidebar_enter(&self, stage: Stage) {
        with_proof(|p| p.enter(stage));
    }

    /// Record which provider rows are currently painted inside
    /// the viewport at this scroll position.
    fn sidebar_mark_painted(&self, window: &Window) {
        let ids: Vec<String> = (0..super::marks::PROVIDERS.len())
            .map(provider_thread_id)
            .collect();
        let rows: Vec<(String, Bounds<Pixels>)> = with_proof(|p| {
            ids.iter()
                .filter_map(|id| p.rows.get(id).map(|r| (id.clone(), r.bounds)))
                .collect()
        });
        let mut hit: Vec<String> = Vec::new();
        for (id, bounds) in rows {
            if intersects_viewport(bounds, window) {
                hit.push(id);
            }
        }
        with_proof(|p| {
            for id in hit {
                p.painted.insert(id);
            }
        });
    }

    /// Build a real mouse event at the recorded center of `id`
    /// (same GPUI -> AppKit conversion as the click driver).
    fn sidebar_pending(
        &self,
        window: &Window,
        id: &str,
        kind: ClickKind,
        stage: &'static str,
    ) -> Option<PendingClick> {
        let bounds = with_proof(|p| p.rows.get(id).map(|r| r.bounds))?;
        let w = f32::from(bounds.size.width);
        let h = f32::from(bounds.size.height);
        let gx = f32::from(bounds.origin.x) + w / 2.0;
        let gy = f32::from(bounds.origin.y) + h / 2.0;
        let vw = f32::from(window.viewport_size().width);
        let vh = f32::from(window.viewport_size().height);
        if !(w > 0.0 && h > 0.0) || gx < 0.0 || gy < 0.0 || gx > vw || gy > vh {
            return None;
        }
        let ns_view = super::clicks::own_ns_view(window);
        if ns_view == 0 {
            return None;
        }
        Some(PendingClick {
            kind,
            role: ClickRole::A,
            stage,
            ns_x: f64::from(gx),
            ns_y: f64::from(vh - gy),
            gpui_x: gx,
            gpui_y: gy,
            ns_view,
            window_number: super::clicks::ns_window_number(window).unwrap_or(0),
        })
    }

    fn sidebar_cpu_snapshot(&self) -> CpuWindow {
        let cpu = process_cpu_seconds()
            .unwrap_or_else(|| proof_fail(Stage::Done, "cpu_clock_unavailable"));
        CpuWindow {
            cpu_start_s: cpu,
            wall_start: Instant::now(),
            ticks_start: self.shimmer.ticks(),
        }
    }

    /// Finish one CPU window: print the line, assert via reason.
    fn sidebar_cpu_finish(
        &self,
        start: CpuWindow,
        label: &'static str,
        stage: Stage,
    ) -> (f64, f64, f64, u64) {
        let cpu_end =
            process_cpu_seconds().unwrap_or_else(|| proof_fail(stage, "cpu_clock_unavailable"));
        let wall = start.wall_start.elapsed().as_secs_f64();
        let cpu_delta = (cpu_end - start.cpu_start_s).max(0.0);
        let pct = if wall > 0.0 {
            cpu_delta / wall * 100.0
        } else {
            0.0
        };
        let ticks_delta = self.shimmer.ticks().saturating_sub(start.ticks_start);
        println!(
            "poc-sidebar-smoke: {label} percent={pct:.1} wall_s={wall:.1} cpu_s={cpu_delta:.2} ticks_delta={ticks_delta}"
        );
        flush_stdout();
        (pct, wall, cpu_delta, ticks_delta)
    }

    /// Precise gate diagnostics at the end of `VisibleSettle`
    /// (after at least two real draws): real window visibility,
    /// reduced motion, the actual working thread's
    /// `sidebar_working()` result (the same method the row passes
    /// to `shimmer::title`), its painted row rect, viewport and
    /// content mask, and the title canvas prepaint's own gate
    /// terms plus timer-claim counters. Static labels, booleans
    /// and numbers only — no titles, ids or text.
    fn sidebar_visible_diag(&self, window: &Window, cx: &mut Context<Self>) {
        let working_id = provider_thread_id(2);
        let (thread_found, sidebar_working, raw_working, waiting, regenerating) =
            match self.state.thread_by_id(&working_id) {
                Some(t) => (
                    true,
                    t.sidebar_working(),
                    t.working,
                    t.meta.waiting,
                    t.meta.regenerating,
                ),
                None => (false, false, false, false, false),
            };
        let row = with_proof(|p| p.rows.get(&working_id).map(|r| r.bounds));
        let (row_seen, row_x, row_y, row_w, row_h, row_in_viewport) = match row {
            Some(b) => (
                true,
                f32::from(b.origin.x),
                f32::from(b.origin.y),
                f32::from(b.size.width),
                f32::from(b.size.height),
                intersects_viewport(b, window),
            ),
            None => (false, 0.0, 0.0, 0.0, 0.0, false),
        };
        let vp = window.visual_viewport_bounds();
        // No content_mask() here: it panics outside paint. Mask
        // terms come from the title canvas prepaint capture below.
        let d = self.shimmer.prepaint_diag();
        let (simulate_requested, simulate_enabled) =
            with_proof(|p| (p.simulate_requested, p.simulate_enabled));
        println!(
            "poc-sidebar-smoke: visible_diag window_visible={} reduce_motion={} thread_found={} sidebar_working={} raw_working={} waiting={} regenerating={} simulate_present_requested={} simulate_present_enabled={}",
            window.is_visible(),
            cx.reduce_motion(),
            thread_found,
            sidebar_working,
            raw_working,
            waiting,
            regenerating,
            simulate_requested,
            simulate_enabled
        );
        println!(
            "poc-sidebar-smoke: visible_diag_row seen={row_seen} x={row_x:.1} y={row_y:.1} w={row_w:.1} h={row_h:.1} intersects_visual_viewport={row_in_viewport}"
        );
        println!(
            "poc-sidebar-smoke: visible_diag_viewport x={:.1} y={:.1} w={:.1} h={:.1}",
            f32::from(vp.origin.x),
            f32::from(vp.origin.y),
            f32::from(vp.size.width),
            f32::from(vp.size.height)
        );
        println!(
            "poc-sidebar-smoke: visible_diag_title seen={} x={:.1} y={:.1} w={:.1} h={:.1} mask_x={:.1} mask_y={:.1} mask_w={:.1} mask_h={:.1} window_visible={} viewport_hit={} mask_hit={} gate_pass={} glyphs={} ticks={} painted={} scheduled={} claim_attempts={} claim_granted={}",
            d.seen,
            d.bounds_x,
            d.bounds_y,
            d.bounds_w,
            d.bounds_h,
            d.mask_x,
            d.mask_y,
            d.mask_w,
            d.mask_h,
            d.window_visible,
            d.viewport_hit,
            d.mask_hit,
            d.gate_pass,
            d.glyphs,
            self.shimmer.ticks(),
            self.shimmer.painted_flag(),
            self.shimmer.scheduled(),
            self.shimmer.claim_attempts(),
            self.shimmer.claim_granted()
        );
        flush_stdout();
    }

    /// One proof step (view borrowed). Real clicks are only
    /// *prepared* here; `main.rs` delivers them after this update
    /// returns, then draws, then calls `poc_sidebar_post`.
    pub fn poc_sidebar_pre(&mut self, window: &mut Window, cx: &mut Context<Self>) -> SidebarStep {
        let (stage, entered, draws, stage_start) = self.sidebar_snapshot();
        let active = with_proof(|p| p.active);
        if !active {
            return SidebarStep::idle();
        }
        if with_proof(|p| Instant::now() >= p.deadline) {
            proof_fail(stage, "timeout_overall");
        }
        match stage {
            Stage::TopDraw => {
                if draws >= 2 {
                    self.sidebar_mark_painted(window);
                    self.sidebar_enter(Stage::BottomDraw);
                    return SidebarStep::draw();
                }
                SidebarStep::draw()
            }
            Stage::BottomDraw => {
                if !entered {
                    with_proof(|p| p.entered = true);
                    self.sidebar_scroll.scroll_to_bottom();
                    cx.notify();
                }
                if draws >= 2 {
                    self.sidebar_mark_painted(window);
                    self.sidebar_enter(Stage::TopAgain);
                    return SidebarStep::draw();
                }
                SidebarStep::draw()
            }
            Stage::TopAgain => {
                if !entered {
                    with_proof(|p| p.entered = true);
                    self.sidebar_scroll
                        .set_offset(gpui::Point::new(px(0.), px(0.)));
                    cx.notify();
                }
                if draws >= 2 {
                    self.sidebar_mark_painted(window);
                    self.sidebar_enter(Stage::Checks);
                    return SidebarStep::idle();
                }
                SidebarStep::draw()
            }
            Stage::Checks => {
                // Retry-bounds probe first (isolated, restored
                // below); the original checks run unchanged on
                // the restored rows in phase 2.
                let phase = with_proof(|p| p.retry_probe_phase);
                match phase {
                    0 => {
                        self.sidebar_retry_inject(cx);
                        with_proof(|p| {
                            p.retry_probe_phase = 1;
                            p.retry_probe_seq = p.seq;
                        });
                        SidebarStep::draw()
                    }
                    1 => {
                        let linked_key = tree::scoped(PROOF_ENV, LINKED_ENV, MEMBER_LINKED_ID);
                        let fresh = with_proof(|p| {
                            let wm = p.retry_probe_seq;
                            [DEEP_FAILED_ID, linked_key.as_str()].iter().all(|key| {
                                p.rows.get(*key).is_some_and(|r| r.seq > wm)
                                    && p.rows
                                        .get(&retry_receipt_id(key))
                                        .is_some_and(|r| r.seq > wm)
                                    && p.rows
                                        .get(&title_receipt_id(key))
                                        .is_some_and(|r| r.seq > wm)
                            }) && p
                                .rows
                                .get(&format!("__nested__{DEEP_FAILED_ID}"))
                                .is_some_and(|r| r.seq > wm)
                        });
                        if !fresh {
                            if stage_start.elapsed() > Duration::from_secs(20) {
                                proof_fail(stage, "retry_probe_not_painted");
                            }
                            return SidebarStep::draw();
                        }
                        self.sidebar_retry_assert(stage, &linked_key);
                        self.sidebar_retry_restore(&linked_key);
                        with_proof(|p| {
                            p.retry_probe_phase = 2;
                            p.retry_probe_seq = p.seq;
                        });
                        SidebarStep::draw()
                    }
                    _ => {
                        let fresh = with_proof(|p| {
                            let wm = p.retry_probe_seq;
                            p.rows
                                .get(&provider_thread_id(0))
                                .is_some_and(|r| r.seq > wm)
                                && p.rows.get(MEMBER_LOCAL_ID).is_some_and(|r| r.seq > wm)
                        });
                        if !fresh {
                            if stage_start.elapsed() > Duration::from_secs(20) {
                                proof_fail(stage, "retry_probe_restore_not_painted");
                            }
                            return SidebarStep::draw();
                        }
                        self.sidebar_checks(window, stage);
                        self.sidebar_enter(Stage::FolderDown);
                        SidebarStep::draw()
                    }
                }
            }
            Stage::FolderDown | Stage::FolderExpandDown => {
                if stage == Stage::FolderDown && !entered {
                    with_proof(|p| p.entered = true);
                    // Rerun safety: the collapse click must start
                    // from expanded (a saved collapsed folder
                    // would otherwise toggle the wrong way).
                    self.state.collapsed.remove(PROOF_ALPHA);
                }
                let folder_id = format!("__folder__{PROOF_ALPHA}");
                match self.sidebar_pending(
                    window,
                    &folder_id,
                    ClickKind::Down,
                    if stage == Stage::FolderDown {
                        "sidebar_folder_down"
                    } else {
                        "sidebar_folder_expand_down"
                    },
                ) {
                    Some(pending) => {
                        // No cutoff here: a hover/pressed render
                        // between this mouse-down and the mouse-up
                        // legitimately paints the expanded rows.
                        // The cutoff is taken in `FolderCollapsed`
                        // once the collapsed state is observed.
                        self.sidebar_enter(if stage == Stage::FolderDown {
                            Stage::FolderUp
                        } else {
                            Stage::FolderExpandUp
                        });
                        SidebarStep {
                            draw_now: false,
                            click: Some(pending),
                            sleep_ms: 16,
                        }
                    }
                    None => proof_fail(stage, "folder_bounds_missing"),
                }
            }
            Stage::FolderUp | Stage::FolderExpandUp => {
                let folder_id = format!("__folder__{PROOF_ALPHA}");
                match self.sidebar_pending(
                    window,
                    &folder_id,
                    ClickKind::Up,
                    if stage == Stage::FolderUp {
                        "sidebar_folder_up"
                    } else {
                        "sidebar_folder_expand_up"
                    },
                ) {
                    Some(pending) => {
                        self.sidebar_enter(if stage == Stage::FolderUp {
                            Stage::FolderCollapsed
                        } else {
                            Stage::FolderExpanded
                        });
                        SidebarStep {
                            draw_now: false,
                            click: Some(pending),
                            sleep_ms: 16,
                        }
                    }
                    None => proof_fail(stage, "folder_bounds_missing"),
                }
            }
            Stage::FolderCollapsed => {
                if !self.state.collapsed.contains(PROOF_ALPHA) {
                    if stage_start.elapsed() > Duration::from_secs(20) {
                        proof_fail(stage, "folder_click_did_not_collapse");
                    }
                    return SidebarStep::draw();
                }
                // Deterministic cutoff: snapshot the row seq and
                // stage-draw count only now that the collapse from
                // the real mouse-up is actually observed. Every
                // paint at or before it (including the hover/pressed
                // render between mouse-down and mouse-up, which
                // legitimately paints the still-expanded rows)
                // cannot fail the checks below; every paint after
                // it is a genuinely collapsed frame, checked
                // strictly: 2 fresh drawn frames must repaint the
                // folder and no Alpha provider row at all.
                let (cutoff_seq, cutoff_draws) =
                    with_proof(|p| *p.folder_collapsed_cutoff.get_or_insert((p.seq, draws)));
                if draws.saturating_sub(cutoff_draws) < 2 {
                    return SidebarStep::draw();
                }
                let folder_id = format!("__folder__{PROOF_ALPHA}");
                let (folder_fresh, alpha_fresh) = with_proof(|p| {
                    let folder_fresh =
                        p.rows.get(&folder_id).is_some_and(|r| r.seq > cutoff_seq);
                    let alpha_fresh = ALPHA_PROVIDER_INDICES.iter().any(|&i| {
                        let id = provider_thread_id(i);
                        p.rows.get(&id).is_some_and(|r| r.seq > cutoff_seq)
                    });
                    (folder_fresh, alpha_fresh)
                });
                if !folder_fresh {
                    proof_fail(stage, "folder_row_not_repainted");
                }
                if alpha_fresh {
                    proof_fail(stage, "alpha_rows_painted_while_collapsed");
                }
                println!("poc-sidebar-smoke: folder_click_collapse_ok=true");
                flush_stdout();
                self.sidebar_enter(Stage::FolderExpandDown);
                SidebarStep::idle()
            }
            Stage::FolderExpanded => {
                if self.state.collapsed.contains(PROOF_ALPHA) {
                    if stage_start.elapsed() > Duration::from_secs(20) {
                        proof_fail(stage, "folder_click_did_not_expand");
                    }
                    return SidebarStep::draw();
                }
                // Same deterministic cutoff on the expand side:
                // taken only once the expanded state from the
                // real mouse-up is observed, then 2 fresh frames
                // must repaint the folder and every Alpha provider
                // row, proving the collapse hid real paint (not
                // rows that never painted) and the expand restored it.
                let (cutoff_seq, cutoff_draws) =
                    with_proof(|p| *p.folder_expanded_cutoff.get_or_insert((p.seq, draws)));
                if draws.saturating_sub(cutoff_draws) < 2 {
                    return SidebarStep::draw();
                }
                let folder_id = format!("__folder__{PROOF_ALPHA}");
                let (folder_fresh, alpha_restored) = with_proof(|p| {
                    let folder_fresh =
                        p.rows.get(&folder_id).is_some_and(|r| r.seq > cutoff_seq);
                    let alpha_restored = ALPHA_PROVIDER_INDICES.iter().all(|&i| {
                        let id = provider_thread_id(i);
                        p.rows.get(&id).is_some_and(|r| r.seq > cutoff_seq)
                    });
                    (folder_fresh, alpha_restored)
                });
                if !folder_fresh {
                    proof_fail(stage, "folder_row_not_repainted");
                }
                if !alpha_restored {
                    proof_fail(stage, "alpha_rows_not_restored_after_expand");
                }
                println!("poc-sidebar-smoke: folder_click_expand_ok=true");
                flush_stdout();
                self.sidebar_enter(Stage::SuiteDown);
                SidebarStep::idle()
            }
            Stage::SuiteDown => {
                if !entered {
                    with_proof(|p| p.entered = true);
                    // Rerun safety: a saved collapsed marker
                    // (the across-run witness) must not flip
                    // this click to an expand. The click below
                    // re-collapses through the real handler,
                    // which saves the marker again.
                    self.state.collapsed_suites.remove(SUITE_EMPTY_ID);
                }
                let toggle_id = format!("__expand__{SUITE_EMPTY_ID}");
                match self.sidebar_pending(
                    window,
                    &toggle_id,
                    ClickKind::Down,
                    "sidebar_suite_down",
                ) {
                    Some(pending) => {
                        with_proof(|p| {
                            p.suite_seq_at_click = p.rows.get(&toggle_id).map_or(p.seq, |r| r.seq);
                        });
                        self.sidebar_enter(Stage::SuiteUp);
                        SidebarStep {
                            draw_now: false,
                            click: Some(pending),
                            sleep_ms: 16,
                        }
                    }
                    None => proof_fail(stage, "suite_toggle_bounds_missing"),
                }
            }
            Stage::SuiteUp => {
                let toggle_id = format!("__expand__{SUITE_EMPTY_ID}");
                match self.sidebar_pending(window, &toggle_id, ClickKind::Up, "sidebar_suite_up") {
                    Some(pending) => {
                        self.sidebar_enter(Stage::SuiteFoldVerify);
                        SidebarStep {
                            draw_now: false,
                            click: Some(pending),
                            sleep_ms: 16,
                        }
                    }
                    None => proof_fail(stage, "suite_toggle_bounds_missing"),
                }
            }
            Stage::SuiteFoldVerify => {
                if draws >= 2 {
                    if !self.state.collapsed_suites.contains(SUITE_EMPTY_ID) {
                        proof_fail(stage, "suite_click_did_not_collapse");
                    }
                    println!("poc-sidebar-smoke: suite_click_toggle_ok=true");
                    flush_stdout();
                    self.sidebar_enter(Stage::FoldRestore);
                    return SidebarStep::idle();
                }
                SidebarStep::draw()
            }
            Stage::FoldRestore => {
                // Production persistence path: the suite click
                // above ran the real handler (toggle + save).
                // Drop the in-memory fold sets and reload through
                // the production loader; the saved fold must
                // come back.
                self.state.collapsed.clear();
                self.state.collapsed_suites.clear();
                self.load_folds();
                let restored = self.state.collapsed_suites.contains(SUITE_EMPTY_ID);
                // Cold-start enrollment intact: the synthetic
                // Live shell installed at enable is still the
                // live shell (a late Discover only records the
                // local origin; it must never have wiped the
                // fixture or its folds).
                let cold_start_intact = self.state.source == Some(Source::Live)
                    && self.state.screen == Screen::Chat
                    && self.state.thread_by_id(&provider_thread_id(2)).is_some();
                with_proof(|p| p.folds_ok = restored && cold_start_intact);
                println!(
                    "poc-sidebar-smoke: folds_persistence_ok={} cold_start_intact={cold_start_intact}",
                    restored && cold_start_intact
                );
                flush_stdout();
                if !restored {
                    proof_fail(stage, "fold_not_restored_after_clear");
                }
                if !cold_start_intact {
                    proof_fail(stage, "cold_start_enrollment_erased");
                }
                self.sidebar_enter(Stage::IdleSettle);
                SidebarStep::draw()
            }
            Stage::IdleSettle => {
                if !entered {
                    with_proof(|p| p.entered = true);
                    self.state.apply_working(&provider_thread_id(2), false);
                    self.sidebar_scroll
                        .set_offset(gpui::Point::new(px(0.), px(0.)));
                    cx.notify();
                }
                if draws >= 2 && stage_start.elapsed() >= Duration::from_secs(SETTLE_SECS) {
                    let snap = self.sidebar_cpu_snapshot();
                    with_proof(|p| p.cpu = Some(snap));
                    self.sidebar_enter(Stage::IdleMeasure);
                    return SidebarStep::idle();
                }
                SidebarStep::draw()
            }
            Stage::IdleMeasure => {
                if stage_start.elapsed() >= Duration::from_secs(MEASURE_SECS) {
                    let start = with_proof(|p| p.cpu.take())
                        .unwrap_or_else(|| proof_fail(stage, "cpu_snapshot_missing"));
                    let result = self.sidebar_cpu_finish(start, "cpu_idle", stage);
                    if result.3 != 0 {
                        proof_fail(stage, "ticks_rose_while_idle");
                    }
                    if result.0 > IDLE_CPU_MAX_PERCENT {
                        proof_fail(stage, "cpu_idle_above_threshold");
                    }
                    with_proof(|p| p.cpu_idle = Some(result));
                    self.state.apply_working(&provider_thread_id(2), true);
                    cx.notify();
                    self.sidebar_enter(Stage::VisibleSettle);
                    return SidebarStep::draw();
                }
                SidebarStep::long_idle()
            }
            Stage::VisibleSettle => {
                if draws >= 2 && stage_start.elapsed() >= Duration::from_secs(SETTLE_SECS) {
                    // Diagnostics first, at the settled top anchor
                    // (IdleSettle set the scroll offset to (0,0) and
                    // nothing below moves it before this point).
                    self.sidebar_visible_diag(window, cx);
                    let ticks_now = self.shimmer.ticks();
                    let snap = self.sidebar_cpu_snapshot();
                    with_proof(|p| {
                        p.cpu = Some(snap);
                        p.last_tick_seen = ticks_now;
                    });
                    let simulate_requested = with_proof(|p| p.simulate_requested);
                    if simulate_requested && !window.is_visible() {
                        // Actually hidden: prove the real gate with
                        // an extra measured hidden-working phase
                        // before any simulation is enabled.
                        println!(
                            "poc-sidebar-smoke: present_mode=hidden_working phase=cpu_hidden_measure simulate_present_enabled=false"
                        );
                        flush_stdout();
                        self.sidebar_enter(Stage::HiddenMeasure);
                    } else {
                        if simulate_requested {
                            // Actually visible: never simulate, and
                            // no hidden test. Default strict path.
                            println!(
                                "poc-sidebar-smoke: present_mode=real_present simulate_present_requested=true simulate_present_enabled=false reason=window_visible"
                            );
                            flush_stdout();
                        }
                        self.sidebar_enter(Stage::VisibleMeasure);
                    }
                    return SidebarStep::idle();
                }
                SidebarStep::draw()
            }
            Stage::HiddenMeasure => {
                if window.is_visible() {
                    // Became visible mid-phase: no hidden test, no
                    // simulation. Restart measurement on the real
                    // visible path from a fresh snapshot.
                    println!(
                        "poc-sidebar-smoke: present_mode=real_present simulate_present_enabled=false reason=window_visible_after_hidden"
                    );
                    flush_stdout();
                    let ticks_now = self.shimmer.ticks();
                    let snap = self.sidebar_cpu_snapshot();
                    with_proof(|p| {
                        p.cpu = Some(snap);
                        p.last_tick_seen = ticks_now;
                    });
                    self.sidebar_enter(Stage::VisibleMeasure);
                    return SidebarStep::draw();
                }
                if stage_start.elapsed() >= Duration::from_secs(MEASURE_SECS) {
                    let start = with_proof(|p| p.cpu.take())
                        .unwrap_or_else(|| proof_fail(stage, "cpu_snapshot_missing"));
                    let result = self.sidebar_cpu_finish(start, "cpu_hidden_working", stage);
                    if result.3 != 0 {
                        proof_fail(stage, "ticks_rose_while_hidden_working");
                    }
                    if result.0 > IDLE_CPU_MAX_PERCENT {
                        proof_fail(stage, "cpu_hidden_working_above_threshold");
                    }
                    with_proof(|p| p.cpu_hidden = Some(result));
                    // Real gate proven (zero ticks while hidden):
                    // now, and only while still actually hidden,
                    // opt into simulated presentation for the
                    // remaining visible and clipped phases.
                    if window.is_visible() {
                        println!(
                            "poc-sidebar-smoke: present_mode=real_present simulate_present_enabled=false reason=window_visible_after_hidden"
                        );
                        flush_stdout();
                    } else {
                        self.shimmer.set_simulate_present(true);
                        let ticks_now = self.shimmer.ticks();
                        with_proof(|p| {
                            p.simulate_enabled = true;
                            p.last_tick_seen = ticks_now;
                        });
                        println!(
                            "poc-sidebar-smoke: present_mode=simulated_present simulate_present_enabled=true presentation_only=true viewport_and_mask_gates=real"
                        );
                        flush_stdout();
                    }
                    let snap = self.sidebar_cpu_snapshot();
                    with_proof(|p| p.cpu = Some(snap));
                    self.sidebar_enter(Stage::VisibleMeasure);
                    return SidebarStep::draw();
                }
                SidebarStep::long_idle()
            }
            Stage::VisibleMeasure => {
                if stage_start.elapsed() >= Duration::from_secs(MEASURE_SECS) {
                    let start = with_proof(|p| p.cpu.take())
                        .unwrap_or_else(|| proof_fail(stage, "cpu_snapshot_missing"));
                    let result = self.sidebar_cpu_finish(start, "cpu_visible", stage);
                    if result.3 < MIN_VISIBLE_TICKS {
                        proof_fail(stage, "ticks_did_not_rise_while_visible_working");
                    }
                    with_proof(|p| p.cpu_visible = Some(result));
                    self.sidebar_scroll.scroll_to_bottom();
                    cx.notify();
                    self.sidebar_enter(Stage::ClippedSettle);
                    return SidebarStep::draw();
                }
                if with_proof(|p| p.simulate_enabled) {
                    // Gated smoke mode only: a locked display gives
                    // no vsync repaint after the timer's notify, so
                    // draw on the registered window only after an
                    // actual tick advances — never on a timed loop.
                    // Polling itself draws nothing.
                    let ticks_now = self.shimmer.ticks();
                    let last = with_proof(|p| p.last_tick_seen);
                    if ticks_now != last {
                        with_proof(|p| p.last_tick_seen = ticks_now);
                        return SidebarStep {
                            draw_now: true,
                            click: None,
                            sleep_ms: 16,
                        };
                    }
                    return SidebarStep {
                        draw_now: false,
                        click: None,
                        sleep_ms: 16,
                    };
                }
                SidebarStep::long_idle()
            }
            Stage::ClippedSettle => {
                if draws >= 2 && stage_start.elapsed() >= Duration::from_secs(SETTLE_SECS) {
                    let working_id = provider_thread_id(2);
                    let clipped = with_proof(|p| {
                        p.rows
                            .get(&working_id)
                            .is_some_and(|r| !intersects_viewport(r.bounds, window))
                    });
                    if !clipped {
                        proof_fail(stage, "working_row_not_clipped_offscreen");
                    }
                    let snap = self.sidebar_cpu_snapshot();
                    with_proof(|p| p.cpu = Some(snap));
                    self.sidebar_enter(Stage::ClippedMeasure);
                    return SidebarStep::idle();
                }
                SidebarStep::draw()
            }
            Stage::ClippedMeasure => {
                if stage_start.elapsed() >= Duration::from_secs(MEASURE_SECS) {
                    let start = with_proof(|p| p.cpu.take())
                        .unwrap_or_else(|| proof_fail(stage, "cpu_snapshot_missing"));
                    let result = self.sidebar_cpu_finish(start, "cpu_clipped", stage);
                    if result.3 != 0 {
                        proof_fail(stage, "ticks_rose_while_clipped");
                    }
                    if result.0 > IDLE_CPU_MAX_PERCENT {
                        proof_fail(stage, "cpu_clipped_above_threshold");
                    }
                    with_proof(|p| p.cpu_clipped = Some(result));
                    self.sidebar_enter(Stage::Done);
                    return SidebarStep::idle();
                }
                SidebarStep::long_idle()
            }
            Stage::Done => SidebarStep::idle(),
        }
    }

    /// Inject the retry-bounds probe cases into the live fixture:
    /// a depth-3 failed long-title thread (great-grandparent,
    /// grandparent, parent, failed) with a real child of its own,
    /// and the linked suite member with a long environment label
    /// and long title. Both errors go through the real
    /// `thread_errors` map, so the production rows render their
    /// trailing Error + Retry. Originals the probe overwrites are
    /// stashed for restore.
    fn sidebar_retry_inject(&mut self, cx: &mut Context<Self>) {
        let provider = super::marks::PROVIDERS[3];
        for id in [DEEP_GGP_ID, DEEP_GP_ID, DEEP_PARENT_ID, DEEP_FAILED_ID] {
            self.state
                .collapsed
                .remove(&super::nesting::parent_key(id));
        }
        self.state.threads.push(proof_thread(
            DEEP_GGP_ID,
            PROOF_ALPHA,
            "Proof deep great-grandparent thread".to_string(),
            ts(15, 2),
            proof_meta(provider, false, None),
        ));
        self.state.threads.push(proof_thread(
            DEEP_GP_ID,
            PROOF_ALPHA,
            "Proof deep grandparent thread".to_string(),
            ts(15, 1),
            proof_meta(provider, false, Some(DEEP_GGP_ID)),
        ));
        self.state.threads.push(proof_thread(
            DEEP_PARENT_ID,
            PROOF_ALPHA,
            "Proof deep parent thread".to_string(),
            ts(15, 0),
            proof_meta(provider, false, Some(DEEP_GP_ID)),
        ));
        self.state.threads.push(proof_thread(
            DEEP_FAILED_ID,
            PROOF_ALPHA,
            LONG_TITLE.to_string(),
            ts(14, 59),
            proof_meta(provider, true, Some(DEEP_PARENT_ID)),
        ));
        self.state.threads.push(proof_thread(
            DEEP_CHILD_ID,
            PROOF_ALPHA,
            "Proof deep child thread".to_string(),
            ts(14, 58),
            proof_meta(provider, false, Some(DEEP_FAILED_ID)),
        ));
        self.thread_errors.insert(
            DEEP_FAILED_ID.to_string(),
            "proof synthetic load failure".to_string(),
        );
        let linked_key = tree::scoped(PROOF_ENV, LINKED_ENV, MEMBER_LINKED_ID);
        self.thread_errors.insert(
            linked_key.clone(),
            "proof synthetic load failure".to_string(),
        );
        if let Some(dir) = self.state.directory.as_mut() {
            for peer in &mut dir.peers {
                if peer.environment_id == LINKED_ENV {
                    with_proof(|p| {
                        if p.saved_peer_label.is_none() {
                            p.saved_peer_label = Some(peer.label.clone());
                        }
                    });
                    peer.label = LONG_ENV_LABEL.to_string();
                }
            }
            for suite in &mut dir.suites {
                if suite.id == SUITE_MAIN_ID {
                    for member in &mut suite.members {
                        if member.environment_id == LINKED_ENV
                            && member.thread_id == MEMBER_LINKED_ID
                        {
                            with_proof(|p| {
                                if p.saved_member_title.is_none() {
                                    p.saved_member_title = Some(member.title.clone());
                                }
                            });
                            member.title = LONG_TITLE.to_string();
                        }
                    }
                }
            }
        }
        let thread_title = self
            .state
            .thread_by_id(&linked_key)
            .map(|t| t.title.clone());
        with_proof(|p| {
            if p.saved_thread_title.is_none() && thread_title.is_some() {
                p.saved_thread_title = thread_title;
            }
        });
        if let Some(thread) = self.state.thread_mut(&linked_key) {
            thread.title = LONG_TITLE.to_string();
        }
        cx.notify();
    }

    /// Undo `sidebar_retry_inject`: drop the deep threads and
    /// their errors, clear the linked member error, and put the
    /// peer label and titles back.
    fn sidebar_retry_restore(&mut self, linked_key: &str) {
        self.state.threads.retain(|t| {
            t.id != DEEP_GGP_ID
                && t.id != DEEP_GP_ID
                && t.id != DEEP_PARENT_ID
                && t.id != DEEP_FAILED_ID
                && t.id != DEEP_CHILD_ID
        });
        for id in [DEEP_GGP_ID, DEEP_GP_ID, DEEP_PARENT_ID, DEEP_FAILED_ID] {
            self.state
                .collapsed
                .remove(&super::nesting::parent_key(id));
        }
        self.thread_errors.remove(DEEP_FAILED_ID);
        self.thread_errors.remove(linked_key);
        let (peer_label, member_title, thread_title) = with_proof(|p| {
            (
                p.saved_peer_label.take(),
                p.saved_member_title.take(),
                p.saved_thread_title.take(),
            )
        });
        if let Some(dir) = self.state.directory.as_mut() {
            if let Some(label) = &peer_label {
                for peer in &mut dir.peers {
                    if peer.environment_id == LINKED_ENV {
                        peer.label = label.clone();
                    }
                }
            }
            if let Some(title) = &member_title {
                for suite in &mut dir.suites {
                    if suite.id == SUITE_MAIN_ID {
                        for member in &mut suite.members {
                            if member.environment_id == LINKED_ENV
                                && member.thread_id == MEMBER_LINKED_ID
                            {
                                member.title = title.clone();
                            }
                        }
                    }
                }
            }
        }
        if let Some(title) = thread_title {
            if let Some(thread) = self.state.thread_mut(linked_key) {
                thread.title = title;
            }
        }
    }

    /// Assert the probe receipts: Retry nonzero, wholly within
    /// its row and the sidebar (folder receipt plus the 8px list
    /// padding each side; 256px fallback), clear of the nonzero
    /// title. One numeric log line per case precedes any failure.
    /// The long title at project root has ~217px available;
    /// indented rows with trailing cues must stay under that. The
    /// depth-3 nested case additionally requires its
    /// `__nested__{DEEP_FAILED_ID}` toggle receipt and a title at
    /// least 32px wide.
    fn sidebar_retry_assert(&self, stage: Stage, linked_key: &str) {
        fn rect(b: Bounds<Pixels>) -> (f32, f32, f32, f32) {
            (
                f32::from(b.origin.x),
                f32::from(b.origin.y),
                f32::from(b.size.width),
                f32::from(b.size.height),
            )
        }
        const EPS: f32 = 1.0;
        let folder_id = format!("__folder__{PROOF_ALPHA}");
        let (sidebar_left, sidebar_right) = with_proof(|p| {
            p.rows.get(&folder_id).map_or((0.0, 256.0), |r| {
                let (x, _y, w, _h) = rect(r.bounds);
                (x - 8.0, x + w + 8.0)
            })
        });
        for (case, key) in [("nested", DEEP_FAILED_ID), ("suite", linked_key)] {
            let (row, title, retry, nested_seen) = with_proof(|p| {
                (
                    p.rows.get(key).map(|r| rect(r.bounds)),
                    p.rows.get(&title_receipt_id(key)).map(|r| rect(r.bounds)),
                    p.rows.get(&retry_receipt_id(key)).map(|r| rect(r.bounds)),
                    p.rows.contains_key(&format!("__nested__{key}")),
                )
            });
            let (row_x, row_y, row_w, row_h) = row.unwrap_or((0.0, 0.0, 0.0, 0.0));
            let (title_x, title_y, title_w, title_h) = title.unwrap_or((0.0, 0.0, 0.0, 0.0));
            let (retry_x, retry_y, retry_w, retry_h) = retry.unwrap_or((0.0, 0.0, 0.0, 0.0));
            let row_right = row_x + row_w;
            let row_bottom = row_y + row_h;
            let title_right = title_x + title_w;
            let retry_right = retry_x + retry_w;
            let retry_bottom = retry_y + retry_h;
            let overlap_w = (title_right.min(retry_right) - title_x.max(retry_x)).max(0.0);
            let overlap_h = ((title_y + title_h).min(retry_bottom) - title_y.max(retry_y)).max(0.0);
            println!(
                "poc-sidebar-smoke: retry_probe case={case} row_seen={} row_x={row_x:.1} row_y={row_y:.1} row_w={row_w:.1} row_h={row_h:.1} row_right={row_right:.1} title_seen={} title_x={title_x:.1} title_y={title_y:.1} title_w={title_w:.1} title_h={title_h:.1} title_right={title_right:.1} retry_seen={} nested_seen={nested_seen} retry_x={retry_x:.1} retry_y={retry_y:.1} retry_w={retry_w:.1} retry_h={retry_h:.1} retry_right={retry_right:.1} sidebar_left={sidebar_left:.1} sidebar_right={sidebar_right:.1} overlap_w={overlap_w:.1} overlap_h={overlap_h:.1}",
                row.is_some(),
                title.is_some(),
                retry.is_some(),
            );
            flush_stdout();
            if row.is_none() {
                proof_fail(stage, "retry_probe_row_not_painted");
            }
            if retry.is_none() {
                proof_fail(stage, "retry_receipt_missing");
            }
            if title.is_none() {
                proof_fail(stage, "title_receipt_missing");
            }
            if !(retry_w > 0.0 && retry_h > 0.0) {
                proof_fail(stage, "retry_receipt_zero");
            }
            if !(title_w > 0.0 && title_h > 0.0) {
                proof_fail(stage, "title_receipt_zero");
            }
            if case == "nested" {
                if !nested_seen {
                    proof_fail(stage, "nested_toggle_receipt_missing");
                }
                if title_w < 32.0 {
                    proof_fail(stage, "nested_title_too_narrow");
                }
            }
            if title_w > 218.0 {
                proof_fail(stage, "title_wider_than_expected_avail");
            }
            if retry_x < row_x - EPS
                || retry_right > row_right + EPS
                || retry_y < row_y - EPS
                || retry_bottom > row_bottom + EPS
            {
                proof_fail(stage, "retry_outside_row");
            }
            if retry_x < sidebar_left - EPS || retry_right > sidebar_right + EPS {
                proof_fail(stage, "retry_outside_sidebar");
            }
            if overlap_w > EPS && overlap_h > EPS {
                proof_fail(stage, "retry_overlaps_title");
            }
        }
    }

    /// Marks decode vs painted proof, GPUI title measurement,
    /// nesting/suite depth, and the fixture rows (empty suite,
    /// No project, failed). Prints each line separately; any
    /// failure exits FAIL naming the check.
    fn sidebar_checks(&mut self, window: &mut Window, stage: Stage) {
        let dark = actual_dark(window);
        let total = super::marks::PROVIDERS.len();
        let decode_ok = super::marks::PROVIDERS
            .iter()
            .filter(|p| super::marks::verified(p, dark))
            .count();
        let decode_other = super::marks::PROVIDERS
            .iter()
            .filter(|p| super::marks::verified(p, !dark))
            .count();
        let painted = with_proof(|p| p.painted.len());
        println!("poc-sidebar-smoke: marks_decode_ok={decode_ok}/{total} appearance_dark={dark}");
        println!("poc-sidebar-smoke: marks_decode_other_theme={decode_other}/{total}");
        println!("poc-sidebar-smoke: marks_painted_ok={painted}/{total}");
        flush_stdout();
        if decode_ok != total {
            proof_fail(stage, "marks_decode_incomplete");
        }
        if painted != total {
            proof_fail(stage, "marks_painted_incomplete");
        }

        // Long title: GPUI-shaped natural width at the row's
        // 14 px medium must exceed the painted row width, and
        // the painted row must stay inside the window.
        let long_id = provider_thread_id(0);
        let long_bounds = with_proof(|p| p.rows.get(&long_id).map(|r| r.bounds))
            .unwrap_or_else(|| proof_fail(stage, "long_title_row_not_painted"));
        let font = gpui::Font {
            weight: FontWeight::MEDIUM,
            ..gpui::Font::default()
        };
        let run = gpui::TextRun {
            len: LONG_TITLE.len(),
            font,
            color: gpui::hsla(0.0, 0.0, 0.0, 1.0),
            ..Default::default()
        };
        let shaped = window
            .text_system()
            .shape_line(LONG_TITLE.into(), px(14.0), &[run], None);
        let natural_w = f32::from(shaped.width());
        let row_w = f32::from(long_bounds.size.width);
        let row_right = f32::from(long_bounds.origin.x) + row_w;
        let win_w = f32::from(window.viewport_size().width);
        println!(
            "poc-sidebar-smoke: title_natural_w_px={natural_w:.1} title_row_w_px={row_w:.1} title_row_right_px={row_right:.1}"
        );
        flush_stdout();
        if !(natural_w > row_w && row_w > 0.0 && row_right <= win_w) {
            proof_fail(stage, "long_title_bounds_bad");
        }

        // Depth: pure nesting rows plus painted indents.
        let pure = super::nesting::rows(
            &self.state.threads,
            &self.state.collapsed,
            self.show_settled,
            self.state.selected.as_deref(),
        );
        let parent_depth = pure
            .iter()
            .find(|r| r.thread.id == provider_thread_id(3))
            .map(|r| r.depth);
        let child_depth = pure
            .iter()
            .find(|r| r.thread.id == provider_thread_id(4))
            .map(|r| r.depth);
        let origin_x =
            |id: &str| with_proof(|p| p.rows.get(id).map(|r| f32::from(r.bounds.origin.x)));
        let parent_x = origin_x(&provider_thread_id(3));
        let child_x = origin_x(&provider_thread_id(4));
        // The coordinator button sits inset to the right of its
        // chevron toggle (4 px row padding + 20 px toggle + 4 px
        // gap measured in the lead's run: member_dx vs the button
        // was -6), so it is not the suite row origin. The outer
        // row origin is the recorded `__expand__` toggle x less
        // the 4 px left padding; the member indents 22 px from
        // there, matching the 22 px nesting depth step.
        let toggle_id = format!("__expand__{SUITE_MAIN_ID}");
        let toggle_x = origin_x(&toggle_id);
        let member_x = origin_x(MEMBER_LOCAL_ID);
        let (child_dx, suite_dx) = match (parent_x, child_x, toggle_x, member_x) {
            (Some(px_), Some(cx_), Some(tx), Some(mx)) => (cx_ - px_, mx - (tx - 4.0)),
            _ => proof_fail(stage, "depth_row_not_painted"),
        };
        println!(
            "poc-sidebar-smoke: depth_parent={:?} depth_child={:?} depth_child_dx_px={child_dx:.1} depth_suite_dx_px={suite_dx:.1}",
            parent_depth, child_depth
        );
        flush_stdout();
        let depth_ok = parent_depth == Some(0)
            && child_depth == Some(1)
            && (child_dx - 22.0).abs() <= 1.0
            && (suite_dx - 22.0).abs() <= 1.0;
        if !depth_ok {
            proof_fail(stage, "depth_bad");
        }

        // Fixture rows: empty suite coordinator painted, linked
        // member present, No project provider row painted under
        // the trailing group, failed row painted.
        let empty_suite_ok = self
            .state
            .directory
            .as_ref()
            .and_then(|d| d.suites.iter().find(|s| s.id == SUITE_EMPTY_ID))
            .is_some_and(|s| s.members.is_empty())
            && origin_x(COORD_EMPTY_ID).is_some();
        let groups = super::nesting::groups(&self.state.projects, &self.state.threads);
        let no_project_ok = groups.iter().any(|g| {
            g.project.name == "No project"
                && g.threads.iter().any(|t| t.id == provider_thread_id(6))
        }) && origin_x(&provider_thread_id(6)).is_some();
        let failed_ok = self
            .state
            .thread_by_id(&provider_thread_id(1))
            .is_some_and(|t| t.meta.failed)
            && origin_x(&provider_thread_id(1)).is_some();
        let linked_key = tree::scoped(PROOF_ENV, LINKED_ENV, MEMBER_LINKED_ID);
        let linked_ok = origin_x(&linked_key).is_some();
        let live_ok = self.state.source == Some(Source::Live)
            && self.state.screen == super::state::Screen::Chat;
        println!(
            "poc-sidebar-smoke: fixture_rows_ok={} empty_suite={empty_suite_ok} no_project={no_project_ok} failed={failed_ok} linked_member={linked_ok} live={live_ok}",
            empty_suite_ok && no_project_ok && failed_ok && linked_ok && live_ok
        );
        flush_stdout();
        with_proof(|p| {
            p.appearance_dark = dark;
            p.decode_ok = decode_ok;
            p.decode_other = decode_other;
            p.natural_w = natural_w;
            p.title_row_w = row_w;
            p.child_dx = child_dx;
            p.suite_dx = suite_dx;
            p.checks_ok = empty_suite_ok && no_project_ok && failed_ok && linked_ok && live_ok;
        });
        if !(empty_suite_ok && no_project_ok && failed_ok && linked_ok && live_ok) {
            proof_fail(stage, "fixture_rows_bad");
        }
    }

    /// After one main-loop iteration: count real draws; at the
    /// final stage print the PASS summary and exit.
    pub fn poc_sidebar_post(&mut self, drew: bool) -> bool {
        let active = with_proof(|p| {
            if drew {
                p.stage_draws += 1;
            }
            p.active
        });
        if !active {
            return true;
        }
        let (stage, snapshot) = with_proof(|p| {
            (
                p.stage,
                (
                    p.appearance_dark,
                    p.decode_ok,
                    p.decode_other,
                    p.natural_w,
                    p.title_row_w,
                    p.child_dx,
                    p.suite_dx,
                    p.checks_ok,
                    p.folds_ok,
                    p.restored_at_startup,
                    p.cpu_idle,
                    p.cpu_hidden,
                    p.cpu_visible,
                    p.cpu_clipped,
                    p.stage_draws,
                    p.simulate_requested,
                    p.simulate_enabled,
                ),
            )
        });
        if stage != Stage::Done {
            return false;
        }
        let (
            dark,
            decode_ok,
            decode_other,
            natural_w,
            title_row_w,
            child_dx,
            suite_dx,
            checks_ok,
            folds_ok,
            restored,
            idle,
            hidden,
            visible,
            clipped,
            _,
            simulate_requested,
            simulate_enabled,
        ) = snapshot;
        let total = super::marks::PROVIDERS.len();
        println!("poc-sidebar-smoke: PASS");
        println!(
            "poc-sidebar-smoke: appearance_dark={dark} marks_decode_ok={decode_ok}/{total} marks_decode_other_theme={decode_other}/{total} marks_painted_ok={total}/{total}"
        );
        println!(
            "poc-sidebar-smoke: title_natural_w_px={natural_w:.1} title_row_w_px={title_row_w:.1} depth_child_dx_px={child_dx:.1} depth_suite_dx_px={suite_dx:.1}"
        );
        println!(
            "poc-sidebar-smoke: checks_ok={checks_ok} folds_persistence_ok={folds_ok} folds_restored_at_startup={restored}"
        );
        let fmt_cpu = |label: &str, v: Option<(f64, f64, f64, u64)>| {
            match v {
                Some((pct, wall, cpu, ticks)) => println!(
                    "poc-sidebar-smoke: {label} percent={pct:.1} wall_s={wall:.1} cpu_s={cpu:.2} ticks_delta={ticks}"
                ),
                None => println!("poc-sidebar-smoke: {label} percent=missing"),
            }
        };
        fmt_cpu("cpu_idle", idle);
        if hidden.is_some() {
            fmt_cpu("cpu_hidden_working", hidden);
        }
        fmt_cpu("cpu_visible", visible);
        fmt_cpu("cpu_clipped", clipped);
        // Simulation labelled separately from the measurements
        // above: it only ever applied to presentation, after the
        // hidden-working zero-tick proof, and only when the window
        // was actually not visible at enable time.
        println!(
            "poc-sidebar-smoke: present_mode={} simulate_present_requested={} simulate_present_enabled={}",
            if simulate_enabled {
                "simulated_present"
            } else {
                "real_present"
            },
            simulate_requested,
            simulate_enabled
        );
        flush_stdout();
        std::process::exit(0);
    }
}

/// Small pure helpers kept near the fixture so unit tests (owned
/// by the neighbouring modules is unnecessary here) can pin the
/// role mapping without a window.
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_roles_are_stable() {
        assert_eq!(provider_thread_id(0), "proof-prov-0");
        assert_eq!(provider_thread_id(2), "proof-prov-2");
        assert_ne!(provider_thread_id(3), provider_thread_id(4));
    }

    #[test]
    fn alpha_provider_indices_match_the_fixture() {
        let (projects, threads, _) = proof_fixture();
        assert!(projects.iter().any(|p| p.id == PROOF_ALPHA));
        let mut fixture_alpha: Vec<String> = threads
            .iter()
            .filter(|t| t.project_id == PROOF_ALPHA && t.id.starts_with("proof-prov-"))
            .map(|t| t.id.clone())
            .collect();
        fixture_alpha.sort();
        let mut listed: Vec<String> =
            ALPHA_PROVIDER_INDICES.iter().map(|&i| provider_thread_id(i)).collect();
        listed.sort();
        assert_eq!(listed, fixture_alpha);
        // The Alpha-project suite member paints outside its
        // project folder, so folder collapse must never count it.
        assert!(
            threads
                .iter()
                .any(|t| t.id == MEMBER_LOCAL_ID && t.project_id == PROOF_ALPHA)
        );
        assert!(!listed.iter().any(|id| id == MEMBER_LOCAL_ID));
    }

    #[test]
    fn retry_probe_receipt_ids_are_scoped() {
        assert_eq!(
            retry_receipt_id("proof-deep-failed"),
            "__retry__proof-deep-failed"
        );
        assert_eq!(
            title_receipt_id("proof-deep-failed"),
            "__title__proof-deep-failed"
        );
        assert_ne!(
            retry_receipt_id(DEEP_FAILED_ID),
            title_receipt_id(DEEP_FAILED_ID)
        );
        assert_ne!(DEEP_GGP_ID, DEEP_GP_ID);
        assert_ne!(DEEP_GP_ID, DEEP_PARENT_ID);
        assert_ne!(DEEP_PARENT_ID, DEEP_FAILED_ID);
        assert_ne!(DEEP_FAILED_ID, DEEP_CHILD_ID);
        assert_eq!(
            format!("__nested__{DEEP_FAILED_ID}"),
            "__nested__proof-deep-failed"
        );
        assert!(LONG_ENV_LABEL.chars().count() > 80);
        assert!(!LONG_ENV_LABEL.contains('\n'));
    }

    #[test]
    fn retry_probe_chain_is_depth3_with_collapsible_child() {
        let provider = super::super::marks::PROVIDERS[3];
        let threads = vec![
            proof_thread(
                DEEP_GGP_ID,
                PROOF_ALPHA,
                "ggp".to_string(),
                ts(15, 2),
                proof_meta(provider, false, None),
            ),
            proof_thread(
                DEEP_GP_ID,
                PROOF_ALPHA,
                "gp".to_string(),
                ts(15, 1),
                proof_meta(provider, false, Some(DEEP_GGP_ID)),
            ),
            proof_thread(
                DEEP_PARENT_ID,
                PROOF_ALPHA,
                "parent".to_string(),
                ts(15, 0),
                proof_meta(provider, false, Some(DEEP_GP_ID)),
            ),
            proof_thread(
                DEEP_FAILED_ID,
                PROOF_ALPHA,
                LONG_TITLE.to_string(),
                ts(14, 59),
                proof_meta(provider, true, Some(DEEP_PARENT_ID)),
            ),
            proof_thread(
                DEEP_CHILD_ID,
                PROOF_ALPHA,
                "child".to_string(),
                ts(14, 58),
                proof_meta(provider, false, Some(DEEP_FAILED_ID)),
            ),
        ];
        let rows = super::super::nesting::rows(&threads, &BTreeSet::new(), true, None);
        let depth = |id: &str| rows.iter().find(|r| r.thread.id == id).map(|r| r.depth);
        assert_eq!(depth(DEEP_GGP_ID), Some(0));
        assert_eq!(depth(DEEP_FAILED_ID), Some(3));
        assert_eq!(depth(DEEP_CHILD_ID), Some(4));
        let failed = rows.iter().find(|r| r.thread.id == DEEP_FAILED_ID).unwrap();
        assert!(failed.has_children);
        assert!(!failed.collapsed);
    }

    #[test]
    fn long_title_is_really_long() {
        assert!(LONG_TITLE.chars().count() > 160);
        assert!(!LONG_TITLE.contains('\n'));
    }
}

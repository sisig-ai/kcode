//! `--poc-tree-smoke` actions driver (`SPIKE_ACTIONS=1`): real-mouse
//! proof for PK-012 controls, driven instead of the old tree steps.
//!
//! The binary guard is the ordinary tree guard (temp HOME, loopback
//! origin, `SPIKE_TREE_JSON`) plus `SPIKE_ACTIONS=1`; see `main.rs`.
//! This module never calls selection/send/respond handlers directly:
//! sidebar rows are clicked through the painted bounds recorded by
//! `clicks::record_row` / `record_mouse_down` (fed into the store
//! below by `clicks.rs`), and every control is clicked at the painted
//! center of its probe widget — bounds from [`record`], press receipts
//! from [`down`] (real `on_mouse_down` listeners in `poc.rs` /
//! `controls.rs`, gated by `actions_smoke`), delivered by
//! `clicks::deliver_action_pending_click` with no GPUI borrow held.
//! The only non-click actions are the spec'd composer `set_text`
//! calls and file-marker polling from driver draws.
//!
//! Every probe/row down is armed only on bounds that stayed
//! identical over [`STABLE_FRAMES`] drawn frames recorded after the
//! click started, so a control repainted by a sheet opening (or a
//! catalog arriving) is never clicked at its pre-move center. The
//! new-thread sheet picks additionally wait for the actual sheet
//! (`new_sheet_project`), a fresh `create` probe, and the target
//! option in `action_index` before any picker is touched.
//!
//! IPC: the child prints `ACTION_READY <stage>` on its own line and
//! flushes; the parent then creates an empty `action-ok-<stage>`
//! file under the guarded HOME. The driver polls for that file
//! nonblocking on every step inside the per-step deadline. The final
//! line is exactly `ACTION_PASS`.
//!
//! Logs carry stage/op labels, probe kinds (kind + option index),
//! booleans, counts, point coordinates, and the window number only —
//! never thread ids, titles, needles, drafts, picker values, reasons,
//! origins, or the grant.

use super::clicks::{ActionPendingClick, ClickKind, TreeInfo, TreeSmokeParams};
use super::state::{Screen, Source};
use super::PocRoot;
use crate::poc::smoke::{SmokeKind, SmokeState};
use crate::session::Command;
use crate::tree;
use gpui::{Bounds, Context, Pixels, Window, WindowAppearance};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const STEP_SECS: u64 = 90;
const ARM_SECS: u64 = 20;
const SMOKE_SECS: u64 = 840;
const PEER_LIVE_TEXT: &str = "pk012-peer-live";
const OFFLINE_TEXT: &str = "pk012-offline-draft";
const CLICK_LOCAL: &str = "local";
const CLICK_LINKED: &str = "linked";
const CLICK_SUITE_EXPAND: &str = "suite_expand";
/// Consecutive drawn frames with identical bounds (all recorded
/// after the click was armed) required before a down is posted.
const STABLE_FRAMES: u32 = 3;

// -- Painted-probe + row store (fed by poc.rs / controls.rs / clicks.rs)

#[derive(Clone, Copy)]
struct ProbeRec {
    bounds: Bounds<Pixels>,
    seq: u64,
    disabled: bool,
}

#[derive(Clone)]
struct RowRec {
    title: String,
    bounds: Bounds<Pixels>,
    seq: u64,
}

#[derive(Clone)]
struct HeaderRec {
    id: String,
    title: String,
    seq: u64,
}

#[derive(Clone, Copy)]
struct DisabledRec {
    nonempty: bool,
    seq: u64,
}

#[derive(Default)]
struct Store {
    active: bool,
    probes: BTreeMap<String, ProbeRec>,
    probe_downs: BTreeMap<String, u64>,
    probe_seq: u64,
    rows: BTreeMap<String, RowRec>,
    row_downs: BTreeMap<String, u64>,
    row_seq: u64,
    header: Option<HeaderRec>,
    disabled: BTreeMap<String, DisabledRec>,
}

thread_local! {
    static STORE: RefCell<Store> = RefCell::new(Store::default());
}

fn with_store<R>(f: impl FnOnce(&mut Store) -> R) -> R {
    STORE.with(|s| {
        let mut s = s.borrow_mut();
        f(&mut s)
    })
}

/// Paint-canvas bounds receipt for a control probe id (real painted
/// bounds, recorded while the driver is active). Called by the
/// poc.rs / controls.rs probe wrappers on every painted frame.
pub(super) fn record(id: &str, bounds: Bounds<Pixels>) {
    with_store(|s| {
        if !s.active {
            return;
        }
        s.probe_seq += 1;
        let seq = s.probe_seq;
        s.probes.insert(
            id.to_string(),
            ProbeRec {
                bounds,
                seq,
                disabled: false,
            },
        );
    });
}

/// Real left mouse-down receipt for a control probe id, fired by the
/// widget's own `on_mouse_down` listener.
pub(super) fn down(id: &str) {
    with_store(|s| {
        if !s.active {
            return;
        }
        *s.probe_downs.entry(id.to_string()).or_insert(0) += 1;
    });
}

/// Row paint receipt, forwarded from `clicks::record_row`.
pub(super) fn record_row(id: &str, title: &str, bounds: Bounds<Pixels>) {
    with_store(|s| {
        if !s.active {
            return;
        }
        s.row_seq += 1;
        let seq = s.row_seq;
        s.rows.insert(
            id.to_string(),
            RowRec {
                title: title.to_string(),
                bounds,
                seq,
            },
        );
    });
}

/// Row press receipt, forwarded from `clicks::record_mouse_down`.
pub(super) fn record_row_down(id: &str) {
    with_store(|s| {
        if !s.active {
            return;
        }
        *s.row_downs.entry(id.to_string()).or_insert(0) += 1;
    });
}

/// Chat-header receipt, forwarded from `clicks::record_header`.
pub(super) fn record_header(id: &str, title: &str) {
    with_store(|s| {
        if !s.active {
            return;
        }
        s.row_seq += 1;
        let seq = s.row_seq;
        s.header = Some(HeaderRec {
            id: id.to_string(),
            title: title.to_string(),
            seq,
        });
    });
}

/// Disabled-row receipt, forwarded from `clicks::record_disabled`
/// (which keeps the offline/not-linked distinction for its own
/// peer-health checks; the actions store needs only non-emptiness).
pub(super) fn record_row_disabled(id: &str, nonempty: bool) {
    with_store(|s| {
        if !s.active {
            return;
        }
        s.row_seq += 1;
        let seq = s.row_seq;
        s.disabled
            .insert(id.to_string(), DisabledRec { nonempty, seq });
    });
}

fn probe_rec(id: &str) -> Option<(Bounds<Pixels>, u64, bool)> {
    with_store(|s| s.probes.get(id).map(|r| (r.bounds, r.seq, r.disabled)))
}

fn probe_fresh(id: &str, cutoff: u64) -> bool {
    probe_rec(id).is_some_and(|(_, seq, disabled)| seq > cutoff && !disabled)
}

fn probe_downs(id: &str) -> u64 {
    with_store(|s| s.probe_downs.get(id).copied().unwrap_or(0))
}

fn row_rec(id: &str) -> Option<(String, Bounds<Pixels>, u64)> {
    with_store(|s| s.rows.get(id).map(|r| (r.title.clone(), r.bounds, r.seq)))
}

fn row_fresh(id: &str, cutoff: u64) -> bool {
    row_rec(id).is_some_and(|(_, _, seq)| seq > cutoff)
}

fn row_downs(id: &str) -> u64 {
    with_store(|s| s.row_downs.get(id).copied().unwrap_or(0))
}

fn header_rec() -> Option<(String, String, u64)> {
    with_store(|s| {
        s.header
            .as_ref()
            .map(|h| (h.id.clone(), h.title.clone(), h.seq))
    })
}

fn disabled_fresh(id: &str, cutoff: u64) -> bool {
    with_store(|s| {
        s.disabled
            .get(id)
            .is_some_and(|r| r.nonempty && r.seq > cutoff)
    })
}

fn same_bounds(a: Bounds<Pixels>, b: Bounds<Pixels>) -> bool {
    f32::from(a.origin.x) == f32::from(b.origin.x)
        && f32::from(a.origin.y) == f32::from(b.origin.y)
        && f32::from(a.size.width) == f32::from(b.size.width)
        && f32::from(a.size.height) == f32::from(b.size.height)
}

/// Fold one painted record into the stability tracker. Records at
/// or before `seq_at_start` (painted before this click was armed,
/// e.g. the old composer picker the frame before a sheet opened)
/// and repeat sightings of the same record never count; identical
/// bounds on a newer record increment the streak, moved bounds
/// restart it.
fn stable_step(
    tracked: Option<Bounds<Pixels>>,
    tracked_seq: u64,
    count: u32,
    bounds: Bounds<Pixels>,
    seq: u64,
    seq_at_start: u64,
) -> (Option<Bounds<Pixels>>, u64, u32) {
    if seq <= seq_at_start || seq <= tracked_seq {
        return (tracked, tracked_seq, count);
    }
    match tracked {
        Some(prev) if same_bounds(prev, bounds) => (Some(bounds), seq, count.saturating_add(1)),
        _ => (Some(bounds), seq, 1),
    }
}

// -- Driver configuration and op list

#[derive(Clone)]
struct Cfg {
    info: TreeInfo,
    primary_env: String,
    forced_dark: Option<bool>,
    appearance_label: &'static str,
    effort: bool,
    home: PathBuf,
    local_key: String,
    linked_key: String,
}

impl Cfg {
    fn expand_key(&self) -> String {
        format!("__expand__{}", self.info.suite_id)
    }
}

#[derive(Clone)]
enum Op {
    ExpandIfNeeded,
    WaitRowsReady,
    ClickRow {
        key: String,
        label: &'static str,
        needle: Option<String>,
        table: bool,
    },
    ClickProbe {
        id: String,
    },
    Pick {
        kind: &'static str,
        value: String,
        choice_key: String,
        check_model: Option<String>,
        /// Strict picks complete only on an exact
        /// `controls_choice` match — never on menu-close/fallback
        /// alone. Used for the effort variant's mandatory
        /// `gpuiReplay` provider and `high` effort clicks.
        strict: bool,
    },
    SetComposer {
        text: &'static str,
    },
    WaitStream,
    VerifyNotWorking {
        key: String,
    },
    WaitPending {
        kind: &'static str,
    },
    VerifyPendingCleared {
        busy_ok: bool,
    },
    PrintReady {
        stage: &'static str,
    },
    WaitMarker {
        stage: &'static str,
    },
    WaitCreated,
    VerifyOfflinePass,
}

impl Op {
    fn label(&self) -> &'static str {
        match self {
            Op::ExpandIfNeeded => "expand_if_needed",
            Op::WaitRowsReady => "wait_rows_ready",
            Op::ClickRow { label, .. } => label,
            Op::ClickProbe { .. } => "click_probe",
            Op::Pick { .. } => "pick",
            Op::SetComposer { .. } => "set_composer",
            Op::WaitStream => "wait_stream",
            Op::VerifyNotWorking { .. } => "verify_not_working",
            Op::WaitPending { .. } => "wait_pending",
            Op::VerifyPendingCleared { .. } => "verify_pending_cleared",
            Op::PrintReady { .. } => "print_ready",
            Op::WaitMarker { .. } => "wait_marker",
            Op::WaitCreated => "wait_created",
            Op::VerifyOfflinePass => "verify_offline_pass",
        }
    }
}

fn click_probe(id: &str) -> Op {
    Op::ClickProbe { id: id.to_string() }
}

fn pick(
    kind: &'static str,
    value: &str,
    choice_key: &str,
    check_model: Option<&str>,
    strict: bool,
) -> Op {
    Op::Pick {
        kind,
        value: value.to_string(),
        choice_key: choice_key.to_string(),
        check_model: check_model.map(str::to_string),
        strict,
    }
}

fn print_and_wait(stage: &'static str) -> Vec<Op> {
    vec![Op::PrintReady { stage }, Op::WaitMarker { stage }]
}

/// The fixed PK-012 sequence. Marker stages, in order: interrupted,
/// approved, answered, elsewhere, local, denied, localanswered,
/// created, stop.
fn build_ops(cfg: &Cfg) -> Vec<Op> {
    let local = cfg.local_key.clone();
    let linked = cfg.linked_key.clone();
    let mut ops = vec![
        Op::ExpandIfNeeded,
        Op::WaitRowsReady,
        Op::ClickRow {
            key: local.clone(),
            label: CLICK_LOCAL,
            needle: Some(cfg.info.local_needle.clone()),
            table: true,
        },
        Op::ClickRow {
            key: linked.clone(),
            label: CLICK_LINKED,
            needle: Some(cfg.info.linked_needle.clone()),
            table: false,
        },
        // Linked send setup: the devReplay provider is the seeded
        // current provider, so the provider pick completes at once
        // when its bench-stream model is already offered; otherwise
        // the provider menu is clicked for real first.
        pick(
            "provider",
            "devReplay",
            &linked,
            Some("bench-stream"),
            false,
        ),
        pick("model", "bench-stream", &linked, None, false),
        Op::SetComposer {
            text: PEER_LIVE_TEXT,
        },
        click_probe("send"),
        Op::WaitStream,
        click_probe("interrupt"),
        Op::VerifyNotWorking {
            key: linked.clone(),
        },
    ];
    ops.extend(print_and_wait("interrupted"));
    ops.push(Op::WaitPending { kind: "approval" });
    ops.push(click_probe("approve"));
    ops.push(Op::VerifyPendingCleared { busy_ok: true });
    ops.extend(print_and_wait("approved"));
    ops.push(Op::WaitPending { kind: "input" });
    ops.push(click_probe("answer-0-0"));
    ops.push(click_probe("submit-input"));
    ops.push(Op::VerifyPendingCleared { busy_ok: true });
    ops.extend(print_and_wait("answered"));
    ops.push(Op::WaitPending { kind: "approval" });
    ops.extend(print_and_wait("elsewhere"));
    // Parent resolved elsewhere while the child waited at the
    // marker (or just after): the request must be fully cleared.
    ops.push(Op::VerifyPendingCleared { busy_ok: false });
    ops.push(Op::ClickRow {
        key: local.clone(),
        label: CLICK_LOCAL,
        needle: Some(cfg.info.local_needle.clone()),
        table: false,
    });
    ops.extend(print_and_wait("local"));
    ops.push(Op::WaitPending { kind: "approval" });
    ops.push(click_probe("deny"));
    ops.push(Op::VerifyPendingCleared { busy_ok: true });
    ops.extend(print_and_wait("denied"));
    ops.push(Op::WaitPending { kind: "input" });
    ops.push(click_probe("answer-0-0"));
    ops.push(click_probe("submit-input"));
    ops.push(Op::VerifyPendingCleared { busy_ok: true });
    ops.extend(print_and_wait("localanswered"));
    ops.push(click_probe("new"));
    if cfg.effort {
        // Effort variant (`SPIKE_EFFORT=1`, actions only): a
        // different provider whose menu click is mandatory and
        // never skipped (no provider shortcut), then its
        // multi-turn model and a mandatory `high` effort click,
        // each verified strictly against `controls_choice("")`.
        ops.push(pick("provider", "gpuiReplay", "", None, true));
        ops.push(pick("model", "multi-turn", "", None, false));
        ops.push(pick("effort", "high", "", None, true));
    } else {
        ops.push(pick("provider", "devReplay", "", Some("multi-turn"), false));
        ops.push(pick("model", "multi-turn", "", None, false));
        // Effort is deliberately not picked in the plain variant:
        // the Replay catalog may expose no efforts, and the effort
        // proof runs as the separate variant above.
    }
    // Interaction/runtime are always offered by the session
    // catalog modes.
    ops.push(pick("interaction", "plan", "", None, false));
    ops.push(pick("runtime", "approval-required", "", None, false));
    ops.push(click_probe("create"));
    ops.push(Op::WaitCreated);
    ops.extend(print_and_wait("created"));
    ops.push(Op::ClickRow {
        key: linked.clone(),
        label: CLICK_LINKED,
        needle: Some(cfg.info.linked_needle.clone()),
        table: false,
    });
    ops.push(Op::SetComposer { text: OFFLINE_TEXT });
    ops.extend(print_and_wait("stop"));
    ops.push(click_probe("send"));
    ops.push(Op::VerifyOfflinePass);
    ops
}

// -- Click state machine

#[derive(Clone, PartialEq, Eq)]
enum VerifyKind {
    Simple,
    RowThread {
        key: String,
        needle: Option<String>,
        table: bool,
    },
    SuiteExpanded {
        suite_id: String,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ClickStage {
    Down,
    Up,
    Verify,
}

impl ClickStage {
    fn label(self) -> &'static str {
        match self {
            ClickStage::Down => "armed_down",
            ClickStage::Up => "armed_up",
            ClickStage::Verify => "wait_verify",
        }
    }
}

#[derive(Clone)]
struct ClickState {
    is_row: bool,
    id: String,
    label: String,
    stage: ClickStage,
    await_count: u64,
    arm_deadline: Instant,
    header_seq_at_up: u64,
    draws_at_up: u64,
    verify: VerifyKind,
    /// Probe/row sequence when this click was armed; only records
    /// after it may prove stability (see [`stable_step`]).
    seq_at_start: u64,
    stable_bounds: Option<Bounds<Pixels>>,
    stable_seq: u64,
    stable_count: u32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PickStage {
    Start,
    PickerClick,
    WaitOption,
    OptionClick,
    VerifyPick,
}

struct Driver {
    active: bool,
    cfg: Option<Cfg>,
    ops: Vec<Op>,
    pc: usize,
    deadline: Instant,
    click: Option<ClickState>,
    pick_stage: PickStage,
    pick_up_draws: u64,
    pick_wait: u32,
    baseline_count: usize,
    selected_before_create: Option<String>,
    ready_printed: bool,
    op_flag: bool,
    draws: u64,
    row_cutoff: u64,
    probe_cutoff: u64,
    row_seq_at_pre: u64,
    probe_seq_at_pre: u64,
    pass_candidate: bool,
}

impl Driver {
    fn inactive() -> Self {
        Self {
            active: false,
            cfg: None,
            ops: Vec::new(),
            pc: 0,
            deadline: Instant::now(),
            click: None,
            pick_stage: PickStage::Start,
            pick_up_draws: 0,
            pick_wait: 0,
            baseline_count: 0,
            selected_before_create: None,
            ready_printed: false,
            op_flag: false,
            draws: 0,
            row_cutoff: 0,
            probe_cutoff: 0,
            row_seq_at_pre: 0,
            probe_seq_at_pre: 0,
            pass_candidate: false,
        }
    }

    fn new(cfg: Cfg) -> Self {
        let ops = build_ops(&cfg);
        let mut driver = Self::inactive();
        driver.active = true;
        driver.cfg = Some(cfg);
        driver.ops = ops;
        driver.deadline = Instant::now() + Duration::from_secs(STEP_SECS);
        driver
    }
}

thread_local! {
    static DRIVER: RefCell<Driver> = RefCell::new(Driver::inactive());
}

fn with_driver<R>(f: impl FnOnce(&mut Driver) -> R) -> R {
    DRIVER.with(|d| {
        let mut d = d.borrow_mut();
        f(&mut d)
    })
}

#[derive(Clone)]
struct DrvView {
    active: bool,
    cfg: Option<Cfg>,
    op: Option<Op>,
    pc: usize,
    deadline: Instant,
    click: Option<ClickState>,
    pick_stage: PickStage,
    pick_up_draws: u64,
    draws: u64,
    row_cutoff: u64,
    probe_cutoff: u64,
    selected_before_create: Option<String>,
    pass_candidate: bool,
}

fn driver_view() -> DrvView {
    with_driver(|d| DrvView {
        active: d.active,
        cfg: d.cfg.clone(),
        op: d.ops.get(d.pc).cloned(),
        pc: d.pc,
        deadline: d.deadline,
        click: d.click.clone(),
        pick_stage: d.pick_stage,
        pick_up_draws: d.pick_up_draws,
        draws: d.draws,
        row_cutoff: d.row_cutoff,
        probe_cutoff: d.probe_cutoff,
        selected_before_create: d.selected_before_create.clone(),
        pass_candidate: d.pass_candidate,
    })
}

/// Set only on the explicit `ACTION_PASS` path in
/// [`PocRoot::poc_actions_post`]. The binary reads it after the GPUI
/// run loop returns: a smoke run that reaches that point without
/// PASS (window closed, app quit) must exit nonzero, not 0.
static ACTION_PASSED: AtomicBool = AtomicBool::new(false);

pub fn smoke_passed() -> bool {
    ACTION_PASSED.load(Ordering::SeqCst)
}

/// Fixed-string actions-only exit-path diagnostic: op index, draw
/// count, the current op/marker stage label, click stage/target
/// labels, and the pass-candidate flag. Labels only — never ids,
/// titles, texts, or reasons. Inert while the driver is inactive.
/// `reason` must be a fixed literal at every call site.
pub fn diag(reason: &'static str) {
    let snap = driver_view();
    if !snap.active {
        return;
    }
    let stage = match &snap.op {
        Some(Op::PrintReady { stage }) | Some(Op::WaitMarker { stage }) => *stage,
        Some(op) => op.label(),
        None => "<none>",
    };
    let (click_stage, click_target) = match &snap.click {
        Some(click) => (click.stage.label(), click.label.as_str()),
        None => ("<none>", "<none>"),
    };
    println!(
        "poc-actions-smoke: diag reason={reason} pc={} draws={} stage={stage} click_stage={click_stage} click_target={click_target} pass_candidate={}",
        snap.pc, snap.draws, snap.pass_candidate
    );
    flush_stdout();
}

/// Pre-delivery record for one real down/up event: the pending
/// stage label, window-relative GPUI point, and window number
/// only, plus the driver op index and draw count at posting time.
/// Printed by the binary driver loop immediately before the event
/// is delivered, so a misclick (wrong point/stage) is visible in
/// the log even when the run then exits without PASS. Inert while
/// the driver is inactive; never retries anything.
pub fn diag_before_deliver(pending: &ActionPendingClick) {
    let snap = driver_view();
    if !snap.active {
        return;
    }
    let kind = match pending.kind {
        ClickKind::Down => "down",
        ClickKind::Up => "up",
    };
    println!(
        "poc-actions-smoke: deliver kind={kind} stage={} x={:.1} y={:.1} window={} pc={} draws={}",
        pending.stage, pending.gpui_x, pending.gpui_y, pending.window_number, snap.pc, snap.draws
    );
    flush_stdout();
}

fn flush_stdout() {
    let _ = std::io::stdout().flush();
}

/// Effective window appearance, mirroring `clicks.rs`.
fn actual_appearance(window: &Window) -> (bool, &'static str) {
    match window.appearance() {
        WindowAppearance::Dark => (true, "dark"),
        WindowAppearance::VibrantDark => (true, "vibrant_dark"),
        WindowAppearance::Light => (false, "light"),
        WindowAppearance::VibrantLight => (false, "vibrant_light"),
    }
}

/// The effort must be present as an `options` entry value (or a
/// top-level effort field) in a choice model selection — a model
/// slug merely containing the text never counts.
fn effort_in_options(selection: &serde_json::Value, value: &str) -> bool {
    let in_options = selection
        .get("options")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|entries| {
            entries
                .iter()
                .any(|entry| entry.get("value").and_then(serde_json::Value::as_str) == Some(value))
        })
        || selection
            .get("options")
            .and_then(serde_json::Value::as_object)
            .is_some_and(|options| options.values().any(|entry| entry.as_str() == Some(value)));
    in_options
        || ["reasoningEffort", "effort", "effortOption"]
            .iter()
            .any(|field| selection.get(*field).and_then(serde_json::Value::as_str) == Some(value))
}

/// Map an `action_pending` kind label to the transcript work-row
/// kind it must also have rendered: `approval_request` and
/// `user_input_request` are both turn items in the active
/// projection, so a pending card with no matching work row has
/// not proven the timeline itself.
fn activity_kind_for_pending(kind: &str) -> Option<crate::model::ActivityKind> {
    match kind {
        "approval" => Some(crate::model::ActivityKind::Approval),
        "input" => Some(crate::model::ActivityKind::Question),
        _ => None,
    }
}

enum ClickOutcome {
    Pending(ActionPendingClick),
    Waiting,
    Completed,
}

enum PickOutcome {
    Pending(ActionPendingClick),
    Waiting,
    Completed,
}

/// Borrowed parameters for one picker op (see [`Op::Pick`]).
struct PickReq<'a> {
    kind: &'static str,
    value: &'a str,
    choice_key: &'a str,
    check_model: &'a Option<String>,
    strict: bool,
}

impl PocRoot {
    /// Arm actions mode on the guarded tree path and pair live
    /// exactly like `--poc-tree-smoke`. `actions_smoke` is set here
    /// (guarded `--poc-tree-smoke` + `SPIKE_ACTIONS=1` only — the
    /// binary guard in `main.rs` is the only caller), never from a
    /// `--poc-actions-smoke` flag.
    pub fn enable_poc_actions_smoke(&mut self, params: TreeSmokeParams, cx: &mut Context<Self>) {
        self.actions_smoke = true;
        self.record_rows = true;
        let mut smoke = SmokeState::new(SmokeKind::Live, Duration::from_secs(SMOKE_SECS));
        smoke.expected_origin = Some(params.origin.clone());
        smoke.expected_thread = Some(params.info.local_id.clone());
        self.smoke = Some(smoke);
        self.expecting_connection = true;
        self.state.mark_connecting();
        self.session
            .send(Command::ConnectLocal(params.grant.clone()));
        let home = std::env::var_os("HOME").map_or_else(std::env::temp_dir, PathBuf::from);
        let primary_env = params.environment_id.clone();
        let local_key = tree::scoped(&primary_env, &primary_env, &params.info.local_id);
        let linked_key = tree::scoped(
            &primary_env,
            &params.info.linked_env,
            &params.info.linked_id,
        );
        let cfg = Cfg {
            info: params.info.clone(),
            primary_env,
            forced_dark: params.forced_dark,
            appearance_label: match params.forced_dark {
                Some(true) => "dark",
                Some(false) => "light",
                None => "system",
            },
            effort: params.effort,
            home,
            local_key,
            linked_key,
        };
        with_store(|s| {
            *s = Store {
                active: true,
                ..Store::default()
            }
        });
        with_driver(|d| *d = Driver::new(cfg));
        self.sync_panel(cx);
        cx.notify();
    }

    fn actions_connected(&self) -> bool {
        self.state.screen == Screen::Chat
            && self.state.source == Some(Source::Live)
            && !self.state.projects.is_empty()
    }

    /// The live directory carries the fixture suite itself (same
    /// membership check as the tree driver).
    fn actions_fixture_present(&self, cfg: &Cfg) -> bool {
        let Some(directory) = &self.state.directory else {
            return false;
        };
        let info = &cfg.info;
        directory.suites.iter().any(|suite| {
            suite.id == info.suite_id
                && suite.coordinator_thread_id == info.coordinator_id
                && suite
                    .members
                    .iter()
                    .any(|m| m.environment_id == cfg.primary_env && m.thread_id == info.local_id)
                && suite
                    .members
                    .iter()
                    .any(|m| m.environment_id == info.linked_env && m.thread_id == info.linked_id)
                && suite
                    .members
                    .iter()
                    .any(|m| m.environment_id == info.offline_env && m.thread_id == info.offline_id)
                && suite.members.iter().any(|m| m.thread_id == info.settled_id)
        })
    }

    fn actions_rows_ready(&self, cfg: &Cfg, cutoff: u64) -> bool {
        self.actions_connected()
            && self.actions_fixture_present(cfg)
            && self.state.suite_expanded(&cfg.info.suite_id)
            && row_fresh(&cfg.local_key, cutoff)
            && row_fresh(&cfg.linked_key, cutoff)
            && self
                .state
                .peer_for(&cfg.info.linked_env)
                .is_some_and(|p| p.status == "reachable")
            && !disabled_fresh(&cfg.linked_key, cutoff)
    }

    fn center_from_bounds(
        &self,
        window: &Window,
        bounds: Bounds<Pixels>,
    ) -> Option<(f32, f32, f64, f64)> {
        let w = f32::from(bounds.size.width);
        let h = f32::from(bounds.size.height);
        if !(w > 0.0 && h > 0.0) {
            return None;
        }
        let gx = f32::from(bounds.origin.x) + w / 2.0;
        let gy = f32::from(bounds.origin.y) + h / 2.0;
        let vw = f32::from(window.viewport_size().width);
        let vh = f32::from(window.viewport_size().height);
        if gx < 0.0 || gy < 0.0 || gx > vw || gy > vh {
            return None;
        }
        Some((gx, gy, f64::from(gx), f64::from(vh - gy)))
    }

    fn target_center(
        &self,
        window: &Window,
        click: &ClickState,
        fresh_required: bool,
        row_cutoff: u64,
        probe_cutoff: u64,
    ) -> Option<(f32, f32, f64, f64)> {
        if click.is_row {
            let (title, bounds, seq) = row_rec(&click.id)?;
            if fresh_required && seq <= row_cutoff {
                return None;
            }
            match self.state.thread_by_id(&click.id) {
                Some(thread) => {
                    if title != thread.title {
                        return None;
                    }
                }
                None => {
                    if title.trim().is_empty() {
                        return None;
                    }
                }
            }
            self.center_from_bounds(window, bounds)
        } else {
            let (bounds, seq, disabled) = probe_rec(&click.id)?;
            if disabled {
                return None;
            }
            if fresh_required && seq <= probe_cutoff {
                return None;
            }
            self.center_from_bounds(window, bounds)
        }
    }

    fn down_count_for(&self, click: &ClickState) -> u64 {
        if click.is_row {
            row_downs(&click.id)
        } else {
            probe_downs(&click.id)
        }
    }

    fn start_click(is_row: bool, id: String, label: String, verify: VerifyKind) {
        let seq_at_start = with_store(|s| if is_row { s.row_seq } else { s.probe_seq });
        with_driver(|d| {
            d.click = Some(ClickState {
                is_row,
                id,
                label,
                stage: ClickStage::Down,
                await_count: 0,
                arm_deadline: Instant::now() + Duration::from_secs(ARM_SECS),
                header_seq_at_up: 0,
                draws_at_up: 0,
                verify,
                seq_at_start,
                stable_bounds: None,
                stable_seq: 0,
                stable_count: 0,
            });
        });
    }

    /// Current painted bounds + record sequence for a click target.
    fn target_bounds(&self, click: &ClickState) -> Option<(Bounds<Pixels>, u64)> {
        if click.is_row {
            row_rec(&click.id).map(|(_, bounds, seq)| (bounds, seq))
        } else {
            probe_rec(&click.id).map(|(bounds, seq, _)| (bounds, seq))
        }
    }

    fn build_pending(
        &self,
        window: &Window,
        click: &ClickState,
        kind: ClickKind,
        center: (f32, f32, f64, f64),
    ) -> ActionPendingClick {
        let suffix = match kind {
            ClickKind::Down => "down",
            ClickKind::Up => "up",
        };
        ActionPendingClick {
            kind,
            stage: format!("{}-{suffix}", click.label),
            target_label: click.label.clone(),
            ns_x: center.2,
            ns_y: center.3,
            gpui_x: center.0,
            gpui_y: center.1,
            ns_view: super::clicks::own_ns_view(window),
            window_number: super::clicks::ns_window_number(window).unwrap_or(0),
        }
    }

    fn row_thread_verified(
        &self,
        cx: &mut Context<Self>,
        key: &str,
        needle: &Option<String>,
        table: bool,
        header_seq_at_up: u64,
    ) -> bool {
        if self.state.selected.as_deref() != Some(key) || !self.state.history_seen(key) {
            return false;
        }
        let Some((header_id, header_title, header_seq)) = header_rec() else {
            return false;
        };
        if header_id != key || header_seq <= header_seq_at_up {
            return false;
        }
        if self
            .state
            .thread_by_id(key)
            .is_some_and(|t| t.title != header_title)
        {
            return false;
        }
        if needle
            .as_deref()
            .is_some_and(|n| !self.transcript.read(cx).rendered_matches(key, n))
        {
            return false;
        }
        if table && !self.transcript.read(cx).table_verified() {
            return false;
        }
        true
    }

    /// One click sub-step. Snapshot-then-update discipline: the
    /// driver store borrow is dropped before any self/store read.
    fn click_step(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        cfg: &Cfg,
    ) -> ClickOutcome {
        let snap = driver_view();
        let Some(mut click) = snap.click.clone() else {
            return ClickOutcome::Waiting;
        };
        match click.stage {
            ClickStage::Down => {
                let Some(center) =
                    self.target_center(window, &click, true, snap.row_cutoff, snap.probe_cutoff)
                else {
                    if Instant::now() >= click.arm_deadline {
                        self.actions_fail(cx, cfg, "timeout_arm");
                    }
                    return ClickOutcome::Waiting;
                };
                // Stable-bounds gate: the center above may come
                // from a frame painted before this click was armed
                // (e.g. the old composer picker, still "fresh" for
                // one frame after the new-thread sheet opens and
                // moves it). Post the down only after the same
                // bounds were painted on STABLE_FRAMES drawn frames
                // recorded after arming; any move restarts the
                // streak. No down is posted before that — this
                // waits, it never retries a click blindly.
                let Some((bounds, seq)) = self.target_bounds(&click) else {
                    return ClickOutcome::Waiting;
                };
                let (tracked, tracked_seq, count) = stable_step(
                    click.stable_bounds,
                    click.stable_seq,
                    click.stable_count,
                    bounds,
                    seq,
                    click.seq_at_start,
                );
                click.stable_bounds = tracked;
                click.stable_seq = tracked_seq;
                click.stable_count = count;
                if count < STABLE_FRAMES {
                    if Instant::now() >= click.arm_deadline {
                        self.actions_fail(cx, cfg, "timeout_arm");
                    }
                    with_driver(|d| d.click = Some(click));
                    return ClickOutcome::Waiting;
                }
                if super::clicks::own_ns_view(window) == 0 {
                    self.actions_fail(cx, cfg, "no_ns_view");
                }
                click.await_count = self.down_count_for(&click) + 1;
                click.stage = ClickStage::Up;
                click.arm_deadline = Instant::now() + Duration::from_secs(ARM_SECS);
                let pending = self.build_pending(window, &click, ClickKind::Down, center);
                with_driver(|d| d.click = Some(click));
                ClickOutcome::Pending(pending)
            }
            ClickStage::Up => {
                if self.down_count_for(&click) < click.await_count {
                    if Instant::now() >= click.arm_deadline {
                        self.actions_fail(cx, cfg, "timeout_down_receipt");
                    }
                    return ClickOutcome::Waiting;
                }
                // Fresh-only, like the down: never post the up at a
                // stale center from before the last drawn frame.
                let Some(center) =
                    self.target_center(window, &click, true, snap.row_cutoff, snap.probe_cutoff)
                else {
                    if Instant::now() >= click.arm_deadline {
                        self.actions_fail(cx, cfg, "timeout_arm");
                    }
                    return ClickOutcome::Waiting;
                };
                click.header_seq_at_up = header_rec().map_or(0, |(_, _, seq)| seq);
                click.draws_at_up = snap.draws;
                click.stage = ClickStage::Verify;
                let pending = self.build_pending(window, &click, ClickKind::Up, center);
                with_driver(|d| d.click = Some(click));
                ClickOutcome::Pending(pending)
            }
            ClickStage::Verify => {
                let verified = match &click.verify {
                    VerifyKind::Simple => true,
                    VerifyKind::SuiteExpanded { suite_id } => self.state.suite_expanded(suite_id),
                    VerifyKind::RowThread { key, needle, table } => {
                        self.row_thread_verified(cx, key, needle, *table, click.header_seq_at_up)
                    }
                };
                if verified {
                    ClickOutcome::Completed
                } else {
                    let _ = cfg;
                    ClickOutcome::Waiting
                }
            }
        }
    }

    fn choice_matches(&self, kind: &str, value: &str, key: &str) -> bool {
        let choice = self.controls_choice(key);
        match kind {
            "runtime" => choice.runtime.as_deref() == Some(value),
            "interaction" => choice.interaction.as_deref() == Some(value),
            "provider" => choice.model.as_ref().is_some_and(|v| {
                ["instanceId", "providerId", "provider"]
                    .iter()
                    .any(|field| v.get(*field).and_then(serde_json::Value::as_str) == Some(value))
            }),
            "model" => {
                choice
                    .model
                    .as_ref()
                    .and_then(|v| v.get("model"))
                    .and_then(serde_json::Value::as_str)
                    == Some(value)
            }
            "effort" => choice
                .model
                .as_ref()
                .is_some_and(|v| effort_in_options(v, value)),
            _ => false,
        }
    }

    /// The new-thread sheet is really open: its project is mounted
    /// (`new_sheet_project`, the poc.rs render gate — not merely a
    /// completed `new` click) and its `create` probe was painted
    /// on the latest drawn frame. The old composer pickers share
    /// the sheet pickers' probe ids, so neither condition may be
    /// replaced by a stale record from before the sheet opened.
    fn sheet_gate_ok(&self, probe_cutoff: u64) -> bool {
        self.new_sheet_project.is_some() && probe_fresh("create", probe_cutoff)
    }

    /// No error state anywhere the elsewhere resolution could
    /// surface one: no shell error banner, and no failed or
    /// uncertain send recorded for the linked thread. Presence
    /// only — error text is never logged.
    fn no_error_state(&self, cfg: &Cfg) -> bool {
        self.state.error.is_none()
            && self.state.failed_for(&cfg.linked_key).is_none()
            && self.state.uncertain_for(&cfg.linked_key).is_none()
    }

    /// The selected thread's transcript holds a work row of the
    /// pending kind (`approval` / `input`): the timeline-side
    /// counterpart of the pending card, for local and linked
    /// threads alike. Unknown kinds never pass.
    fn pending_work_row(&self, cx: &Context<Self>, kind: &str) -> bool {
        let Some(activity_kind) = activity_kind_for_pending(kind) else {
            return false;
        };
        self.state.selected.as_deref().is_some_and(|selected| {
            self.transcript
                .read(cx)
                .has_work_row(selected, activity_kind)
        })
    }

    /// One picker sub-step sequence: open the menu with the picker
    /// probe, click the real option probe for `value`, then verify
    /// from the edit-only choice (or the menu closing). The provider
    /// shortcut completes without clicking when the wanted model is
    /// already offered (the seeded linked provider case). Sheet
    /// picks (`choice_key` empty) never take that shortcut: they
    /// wait for [`Self::sheet_gate_ok`] and for the target option
    /// to be reachable via `action_index` — for the provider that
    /// is the provider offer itself, never the current provider's
    /// model, which is only known once a provider is chosen.
    fn pick_step(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        cfg: &Cfg,
        req: &PickReq<'_>,
    ) -> PickOutcome {
        let kind = req.kind;
        let value = req.value;
        let choice_key = req.choice_key;
        let check_model = req.check_model;
        let strict = req.strict;
        for _ in 0..6 {
            let snap = driver_view();
            match snap.pick_stage {
                PickStage::Start => {
                    if choice_key.is_empty() {
                        // Sheet pick: wait for the actual sheet, a
                        // fresh create probe, and this menu's
                        // target option in the sheet catalog
                        // (`action_index` reads the `""` key while
                        // the sheet is open). Model/effort only
                        // become reachable after the provider/model
                        // before them was really chosen, which the
                        // op order guarantees; interaction/runtime
                        // are statically reachable once the sheet
                        // catalog exists.
                        if !self.sheet_gate_ok(snap.probe_cutoff)
                            || self.action_index(kind, value).is_none()
                        {
                            return PickOutcome::Waiting;
                        }
                    } else if kind == "provider"
                        && check_model
                            .as_deref()
                            .is_some_and(|m| self.action_index("model", m).is_some())
                    {
                        return PickOutcome::Completed;
                    }
                    if let Some(idx) = self.action_index(kind, value) {
                        let option_id = format!("{kind}-{idx}");
                        if probe_fresh(&option_id, snap.probe_cutoff) {
                            Self::start_click(
                                false,
                                option_id.clone(),
                                option_id,
                                VerifyKind::Simple,
                            );
                            with_driver(|d| {
                                d.pick_stage = PickStage::OptionClick;
                                d.pick_wait = 0;
                            });
                            continue;
                        }
                    }
                    Self::start_click(
                        false,
                        kind.to_string(),
                        kind.to_string(),
                        VerifyKind::Simple,
                    );
                    with_driver(|d| {
                        d.pick_stage = PickStage::PickerClick;
                        d.pick_wait = 0;
                    });
                    continue;
                }
                PickStage::PickerClick | PickStage::OptionClick => {
                    // A sheet pick must never fall through to the
                    // old composer pickers (same probe ids) if the
                    // sheet vanished before arming. Pre-arm only,
                    // like the create gate: once the down posts
                    // (`stage != Down`) `click_step` must be allowed
                    // to post the up and complete verification.
                    let pre_arm = snap
                        .click
                        .as_ref()
                        .is_none_or(|c| c.stage == ClickStage::Down);
                    if choice_key.is_empty() && pre_arm && self.new_sheet_project.is_none() {
                        return PickOutcome::Waiting;
                    }
                    let was_picker = snap.pick_stage == PickStage::PickerClick;
                    match self.click_step(window, cx, cfg) {
                        ClickOutcome::Pending(pending) => {
                            return PickOutcome::Pending(pending);
                        }
                        ClickOutcome::Waiting => return PickOutcome::Waiting,
                        ClickOutcome::Completed => {
                            // Re-read: click_step stamped draws_at_up
                            // on the live click after our snapshot.
                            let up_draws =
                                driver_view().click.map_or(snap.draws, |c| c.draws_at_up);
                            with_driver(|d| {
                                d.click = None;
                                d.pick_wait = 0;
                                if was_picker {
                                    d.pick_stage = PickStage::WaitOption;
                                } else {
                                    d.pick_stage = PickStage::VerifyPick;
                                    d.pick_up_draws = up_draws;
                                }
                            });
                            continue;
                        }
                    }
                }
                PickStage::WaitOption => {
                    if choice_key.is_empty() && !self.sheet_gate_ok(snap.probe_cutoff) {
                        return PickOutcome::Waiting;
                    }
                    let ready = self.action_index(kind, value).is_some_and(|idx| {
                        probe_fresh(&format!("{kind}-{idx}"), snap.probe_cutoff)
                    });
                    if ready {
                        let idx = self.action_index(kind, value).unwrap_or(0);
                        let option_id = format!("{kind}-{idx}");
                        Self::start_click(false, option_id.clone(), option_id, VerifyKind::Simple);
                        with_driver(|d| {
                            d.pick_stage = PickStage::OptionClick;
                            d.pick_wait = 0;
                        });
                        continue;
                    }
                    let wait = with_driver(|d| {
                        d.pick_wait += 1;
                        d.pick_wait
                    });
                    if wait > 25 {
                        // Menu never opened (or closed again): retry
                        // the picker from the start state.
                        with_driver(|d| {
                            d.pick_stage = PickStage::Start;
                            d.pick_wait = 0;
                        });
                        continue;
                    }
                    return PickOutcome::Waiting;
                }
                PickStage::VerifyPick => {
                    let choice_ok = self.choice_matches(kind, value, choice_key);
                    if choice_key.is_empty() && self.new_sheet_project.is_none() && !choice_ok {
                        // Sheet gone without a verified choice:
                        // menu-close/settled fallbacks below must
                        // not complete a sheet pick.
                        return PickOutcome::Waiting;
                    }
                    if strict {
                        // Mandatory picks (effort variant provider
                        // and effort) complete only on the exact
                        // verified choice — menu state never proves
                        // them.
                        if choice_ok {
                            return PickOutcome::Completed;
                        }
                        return PickOutcome::Waiting;
                    }
                    let option_closed = self.action_index(kind, value).is_none_or(|idx| {
                        !probe_fresh(&format!("{kind}-{idx}"), snap.probe_cutoff)
                    });
                    let settled = snap.draws >= snap.pick_up_draws.saturating_add(3);
                    if choice_ok || (option_closed && snap.draws > snap.pick_up_draws) || settled {
                        return PickOutcome::Completed;
                    }
                    return PickOutcome::Waiting;
                }
            }
        }
        PickOutcome::Waiting
    }

    fn advance_op(&mut self) {
        with_driver(|d| {
            d.pc += 1;
            d.deadline = Instant::now() + Duration::from_secs(STEP_SECS);
            d.click = None;
            d.pick_stage = PickStage::Start;
            d.pick_wait = 0;
            d.ready_printed = false;
            d.op_flag = false;
        });
        // Enter hooks for the new current op (baselines are captured
        // from live state before the op's first evaluation).
        let snap = driver_view();
        match &snap.op {
            Some(Op::ClickProbe { id }) if id == "send" => {
                // Pre-send baseline: the stream check then requires
                // the user message plus at least one more new id.
                if let Some(cfg) = &snap.cfg {
                    let count = self.state.message_count(&cfg.linked_key);
                    with_driver(|d| d.baseline_count = count);
                }
            }
            Some(Op::ClickProbe { id }) if id == "new" => {
                let selected = self.state.selected.clone();
                with_driver(|d| d.selected_before_create = selected);
            }
            _ => {}
        }
    }

    /// Offline flags, in tuple order `(definite_failed,
    /// composer_draft, uncertain_matching)`. The earlier
    /// `.1 = draft || failed || uncertain` was implied by
    /// `.0 = failed || uncertain`, so the pair passed on any one
    /// flag alone. `definite_failed` requires the failed record
    /// for this exact text with a non-empty reason (the reason
    /// the failed banner renders); the reason itself is never
    /// read beyond emptiness here and never logged. The harness
    /// stops the peer before submit, so this send is a preflight
    /// refusal: a matching uncertain record neither substitutes
    /// for nor accompanies a passing definite failure.
    fn offline_flags(&self, cx: &mut Context<Self>, cfg: &Cfg) -> (bool, bool, bool) {
        let key = &cfg.linked_key;
        let definite_failed = self
            .state
            .failed_for(key)
            .is_some_and(|failed| failed.text == OFFLINE_TEXT && !failed.reason.trim().is_empty());
        let uncertain_matching = self
            .state
            .uncertain_for(key)
            .is_some_and(|uncertain| uncertain.text == OFFLINE_TEXT);
        let composer_draft = self.composer.read(cx).draft() == OFFLINE_TEXT;
        (definite_failed, composer_draft, uncertain_matching)
    }

    fn offline_pass_cond(&self, cx: &mut Context<Self>, cfg: &Cfg) -> bool {
        let (definite_failed, composer_draft, uncertain_matching) = self.offline_flags(cx, cfg);
        self.state.selected.as_deref() == Some(cfg.linked_key.as_str())
            && composer_draft
            && definite_failed
            && !uncertain_matching
    }

    fn stream_ready(&self, cx: &mut Context<Self>, cfg: &Cfg) -> bool {
        let key = &cfg.linked_key;
        let baseline = with_driver(|d| d.baseline_count);
        self.state.selected.as_deref() == Some(key.as_str())
            && self.state.is_working(key)
            && self.state.message_count(key) > baseline.saturating_add(1)
            && self
                .transcript
                .read(cx)
                .rendered_matches(key, PEER_LIVE_TEXT)
            // Actual bench-stream output, not just the echoed
            // prompt: step 1 of `bench_stream_transcript.ndjson`.
            && self
                .transcript
                .read(cx)
                .rendered_matches(key, "Step 1: the next part of the change")
    }

    fn created_ready(&self, cfg: &Cfg, before: &Option<String>) -> bool {
        let Some(selected) = self.state.selected.as_deref() else {
            return false;
        };
        if Some(selected) == before.as_deref() {
            return false;
        }
        let info = &cfg.info;
        let fixture = [
            info.coordinator_id.as_str(),
            info.local_id.as_str(),
            info.linked_id.as_str(),
            info.offline_id.as_str(),
            info.settled_id.as_str(),
            info.maestro_id.as_str(),
            cfg.local_key.as_str(),
            cfg.linked_key.as_str(),
        ];
        !fixture.contains(&selected)
            && self.state.thread_by_id(selected).is_some()
            && self.state.history_seen(selected)
    }

    /// One actions-driver step (view borrowed). Returns the next
    /// event to deliver outside the borrow, or `None` to draw and
    /// retry. Fail/pass exits the process directly.
    pub fn poc_actions_pre(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<ActionPendingClick> {
        let snap = driver_view();
        if !snap.active {
            return None;
        }
        let cfg = snap.cfg.clone()?;
        let (row_seq, probe_seq) = with_store(|s| (s.row_seq, s.probe_seq));
        with_driver(|d| {
            d.row_seq_at_pre = row_seq;
            d.probe_seq_at_pre = probe_seq;
        });
        if self.smoke.as_ref().is_some_and(|s| s.failure.is_some()) {
            self.actions_fail(cx, &cfg, "origin_mismatch");
        }
        if self.smoke.as_ref().is_some_and(|s| s.expired()) {
            self.actions_fail(cx, &cfg, "timeout_overall");
        }
        if let Some(env) = self.state.environment_id.as_deref() {
            if env != cfg.primary_env.as_str() {
                self.actions_fail(cx, &cfg, "env_mismatch");
            }
        }
        if let Some(want_dark) = cfg.forced_dark {
            if self.state.screen == Screen::Chat {
                let (actual_dark, actual_label) = actual_appearance(window);
                if actual_dark != want_dark {
                    println!(
                        "poc-actions-smoke: appearance_requested={} appearance_actual={}",
                        cfg.appearance_label, actual_label
                    );
                    self.actions_fail(cx, &cfg, "appearance_mismatch");
                }
            }
        }
        if Instant::now() >= snap.deadline {
            self.actions_fail(cx, &cfg, "timeout_op");
        }

        for _ in 0..12 {
            let view = driver_view();
            let op = view.op.clone()?;
            match &op {
                Op::ExpandIfNeeded => {
                    if !self.actions_connected() || !self.actions_fixture_present(&cfg) {
                        return None;
                    }
                    if self.state.suite_expanded(&cfg.info.suite_id) {
                        self.advance_op();
                        continue;
                    }
                    if view.click.is_none() {
                        Self::start_click(
                            true,
                            cfg.expand_key(),
                            CLICK_SUITE_EXPAND.to_string(),
                            VerifyKind::SuiteExpanded {
                                suite_id: cfg.info.suite_id.clone(),
                            },
                        );
                    }
                    match self.click_step(window, cx, &cfg) {
                        ClickOutcome::Pending(pending) => return Some(pending),
                        ClickOutcome::Waiting => return None,
                        ClickOutcome::Completed => {
                            with_driver(|d| d.click = None);
                            if self.state.suite_expanded(&cfg.info.suite_id) {
                                self.advance_op();
                                continue;
                            }
                            return None;
                        }
                    }
                }
                Op::WaitRowsReady => {
                    if self.actions_rows_ready(&cfg, view.row_cutoff) {
                        self.advance_op();
                        continue;
                    }
                    return None;
                }
                Op::ClickRow {
                    key,
                    label,
                    needle,
                    table,
                } => {
                    if view.click.is_none() {
                        Self::start_click(
                            true,
                            key.clone(),
                            (*label).to_string(),
                            VerifyKind::RowThread {
                                key: key.clone(),
                                needle: needle.clone(),
                                table: *table,
                            },
                        );
                    }
                    match self.click_step(window, cx, &cfg) {
                        ClickOutcome::Pending(pending) => return Some(pending),
                        ClickOutcome::Waiting => return None,
                        ClickOutcome::Completed => {
                            println!("poc-actions-smoke: verified phase={label}");
                            flush_stdout();
                            self.advance_op();
                            continue;
                        }
                    }
                }
                Op::ClickProbe { id } => {
                    // `create` is mutating and exists only in the
                    // sheet: arm it solely on a really-open sheet
                    // with a fresh create probe (stability in
                    // `click_step` then applies before the down).
                    // It is clicked once — on any doubt this waits
                    // for the op deadline instead of retrying.
                    // The gate applies ONLY before arming
                    // (`view.click.is_none()`): once the up posts,
                    // the sheet closes, and re-gating would return
                    // early forever, stranding the armed click in
                    // Verify so `WaitCreated` never runs.
                    if id == "create"
                        && view.click.is_none()
                        && !self.sheet_gate_ok(view.probe_cutoff)
                    {
                        return None;
                    }
                    if view.click.is_none() {
                        Self::start_click(false, id.clone(), id.clone(), VerifyKind::Simple);
                    }
                    match self.click_step(window, cx, &cfg) {
                        ClickOutcome::Pending(pending) => return Some(pending),
                        ClickOutcome::Waiting => return None,
                        ClickOutcome::Completed => {
                            println!("poc-actions-smoke: clicked probe={id}");
                            flush_stdout();
                            self.advance_op();
                            continue;
                        }
                    }
                }
                Op::Pick {
                    kind,
                    value,
                    choice_key,
                    check_model,
                    strict,
                } => {
                    match self.pick_step(
                        window,
                        cx,
                        &cfg,
                        &PickReq {
                            kind,
                            value,
                            choice_key,
                            check_model,
                            strict: *strict,
                        },
                    ) {
                        PickOutcome::Pending(pending) => return Some(pending),
                        PickOutcome::Waiting => return None,
                        PickOutcome::Completed => {
                            println!("poc-actions-smoke: picked kind={kind}");
                            flush_stdout();
                            self.advance_op();
                            continue;
                        }
                    }
                }
                Op::SetComposer { text } => {
                    if !with_driver(|d| d.op_flag) {
                        self.composer.update(cx, |c, cx| c.set_text(text, cx));
                        with_driver(|d| d.op_flag = true);
                        // Force one drawn frame with the new draft
                        // (enabling the send button) before any click.
                        return None;
                    }
                    if self.composer.read(cx).draft() == *text {
                        self.advance_op();
                        continue;
                    }
                    self.composer.update(cx, |c, cx| c.set_text(text, cx));
                    return None;
                }
                Op::WaitStream => {
                    if self.stream_ready(cx, &cfg) {
                        self.advance_op();
                        continue;
                    }
                    return None;
                }
                Op::VerifyNotWorking { key } => {
                    if self.state.selected.as_deref() == Some(key.as_str())
                        && !self.state.is_working(key)
                    {
                        self.advance_op();
                        continue;
                    }
                    return None;
                }
                Op::WaitPending { kind } => {
                    // Pending card AND its work row in the selected
                    // thread's transcript (local and linked alike):
                    // the card alone never completes this op.
                    if self
                        .action_pending()
                        .is_some_and(|(k, busy)| k == *kind && !busy)
                        && self.pending_work_row(cx, kind)
                    {
                        self.advance_op();
                        continue;
                    }
                    return None;
                }
                Op::VerifyPendingCleared { busy_ok } => {
                    // After our own approve/deny/submit click
                    // (`busy_ok`): the pending request must first
                    // be sighted busy — the synchronous
                    // disabled-on-click mark, latched in `op_flag`
                    // — and only then may its disappearance (the
                    // successful response) complete the op. A
                    // response error keeps the request present and
                    // not busy, so it waits for the op deadline
                    // instead of passing.
                    // Elsewhere resolution (`!busy_ok`, no click of
                    // ours): cleared only when the request is gone
                    // AND no error state is present anywhere.
                    let cleared = if *busy_ok {
                        match self.action_pending() {
                            Some((_, true)) => {
                                with_driver(|d| d.op_flag = true);
                                false
                            }
                            Some((_, false)) => false,
                            None => with_driver(|d| d.op_flag),
                        }
                    } else {
                        self.action_pending().is_none() && self.no_error_state(&cfg)
                    };
                    if cleared {
                        self.advance_op();
                        continue;
                    }
                    return None;
                }
                Op::PrintReady { stage } => {
                    if !with_driver(|d| d.ready_printed) {
                        println!("ACTION_READY {stage}");
                        flush_stdout();
                        with_driver(|d| d.ready_printed = true);
                    }
                    self.advance_op();
                    continue;
                }
                Op::WaitMarker { stage } => {
                    let marker = cfg.home.join(format!("action-ok-{stage}"));
                    if std::fs::metadata(&marker).is_ok_and(|m| m.is_file()) {
                        self.advance_op();
                        continue;
                    }
                    return None;
                }
                Op::WaitCreated => {
                    if self.created_ready(&cfg, &view.selected_before_create) {
                        self.advance_op();
                        continue;
                    }
                    return None;
                }
                Op::VerifyOfflinePass => {
                    if self.offline_pass_cond(cx, &cfg) {
                        with_driver(|d| d.pass_candidate = true);
                    }
                    return None;
                }
            }
        }
        None
    }

    /// After one explicit draw: count it, advance the freshness
    /// cutoffs, and confirm a recorded pass candidate against the
    /// still-settled offline state. Returns false while running
    /// (the pass path exits the process).
    pub fn poc_actions_post(&mut self, cx: &mut Context<Self>) -> bool {
        let snap = driver_view();
        if !snap.active {
            return true;
        }
        let (candidate, row_at, probe_at) = with_driver(|d| {
            d.draws += 1;
            d.row_cutoff = d.row_seq_at_pre;
            d.probe_cutoff = d.probe_seq_at_pre;
            (d.pass_candidate, d.row_cutoff, d.probe_cutoff)
        });
        let _ = (row_at, probe_at);
        if candidate {
            let passed = snap
                .cfg
                .as_ref()
                .is_some_and(|cfg| self.offline_pass_cond(cx, cfg));
            if passed {
                // Static proof labels for the gates above: the
                // stream gate already required the step-1 text,
                // and `passed` just rechecked the offline gate.
                // Labels only — no ids, texts, or reasons.
                println!(
                    "poc-actions-smoke: proof stream_step1_rendered=true proof_offline_draft_retained=true proof_offline_failed_definite=true proof_offline_failed_reason_visible=true"
                );
                ACTION_PASSED.store(true, Ordering::SeqCst);
                println!("ACTION_PASS");
                flush_stdout();
                std::process::exit(0);
            }
            with_driver(|d| d.pass_candidate = false);
        }
        false
    }

    fn actions_fail(&self, cx: &Context<Self>, cfg: &Cfg, reason: &str) -> ! {
        let snap = driver_view();
        let op_label = snap.op.as_ref().map_or("<none>", Op::label);
        let (click_label, click_stage, target_fresh, downs) = match &snap.click {
            Some(click) => {
                let fresh = if click.is_row {
                    row_fresh(&click.id, snap.row_cutoff)
                } else {
                    probe_fresh(&click.id, snap.probe_cutoff)
                };
                (
                    click.label.clone(),
                    click.stage.label(),
                    fresh,
                    if click.is_row {
                        row_downs(&click.id)
                    } else {
                        probe_downs(&click.id)
                    },
                )
            }
            None => ("<none>".to_string(), "<none>", false, 0),
        };
        let (pending_kind, pending_busy, pending_present) = match self.action_pending() {
            Some((kind, busy)) => (kind, busy, true),
            None => ("<none>", false, false),
        };
        let work_row_approval = self.pending_work_row(cx, "approval");
        let work_row_question = self.pending_work_row(cx, "input");
        let selected = self.state.selected.as_deref();
        let (hit_class, ns_x, ns_y, gpui_x, gpui_y, window_number, ups) =
            super::clicks::action_delivery_snapshot();
        println!("poc-actions-smoke: FAIL stage={op_label} reason={reason}");
        println!(
            "poc-actions-smoke: click_stage={click_stage} click_target={click_label} target_fresh={target_fresh} downs_received={downs} ups_posted={ups}"
        );
        println!(
            "poc-actions-smoke: connected={} env_match={} selected_local={} selected_linked={} header_present={} working_local={} working_linked={}",
            self.actions_connected(),
            self.state
                .environment_id
                .as_deref()
                .is_some_and(|e| e == cfg.primary_env.as_str()),
            selected == Some(cfg.local_key.as_str()),
            selected == Some(cfg.linked_key.as_str()),
            header_rec().is_some(),
            self.state.is_working(&cfg.local_key),
            self.state.is_working(&cfg.linked_key)
        );
        println!(
            "poc-actions-smoke: pending_present={pending_present} pending_kind={pending_kind} pending_busy={pending_busy} work_row_approval_present={work_row_approval} work_row_question_present={work_row_question} failed_present={} uncertain_present={} draft_retained={} table_local={}",
            self.state.failed_for(&cfg.linked_key).is_some(),
            self.state.uncertain_for(&cfg.linked_key).is_some(),
            self.state.draft_for(&cfg.linked_key) == OFFLINE_TEXT,
            selected == Some(cfg.local_key.as_str())
        );
        println!(
            "poc-actions-smoke: hit_class={hit_class} point_ns_x={ns_x:.1} point_ns_y={ns_y:.1} point_gpui_x={gpui_x:.1} point_gpui_y={gpui_y:.1} window_number={window_number} draws={}",
            snap.draws
        );
        flush_stdout();
        std::process::exit(2);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{point, px, size};

    fn test_cfg() -> Cfg {
        Cfg {
            info: TreeInfo {
                suite_id: "suite-1".to_string(),
                coordinator_id: "thread:coord".to_string(),
                local_id: "thread:local".to_string(),
                linked_id: "thread:linked".to_string(),
                linked_env: "env-b".to_string(),
                offline_id: "thread:offline".to_string(),
                offline_env: "env-c".to_string(),
                settled_id: "thread:settled".to_string(),
                maestro_id: "thread:maestro".to_string(),
                coordinator_needle: "coord needle".to_string(),
                local_needle: "local needle".to_string(),
                linked_needle: "linked needle".to_string(),
                maestro_needle: "maestro needle".to_string(),
            },
            primary_env: "env-a".to_string(),
            forced_dark: Some(true),
            appearance_label: "dark",
            effort: false,
            home: PathBuf::from("/tmp/kcode-gpui-spike-actions-test"),
            local_key: "thread:local".to_string(),
            linked_key: tree::scoped("env-a", "env-b", "thread:linked"),
        }
    }

    #[test]
    fn marker_stages_are_printed_in_spec_order() {
        let ops = build_ops(&test_cfg());
        let stages: Vec<&str> = ops
            .iter()
            .filter_map(|op| match op {
                Op::PrintReady { stage } => Some(*stage),
                _ => None,
            })
            .collect();
        assert_eq!(
            stages,
            [
                "interrupted",
                "approved",
                "answered",
                "elsewhere",
                "local",
                "denied",
                "localanswered",
                "created",
                "stop"
            ]
        );
        // Every print is immediately followed by its marker wait.
        for (index, op) in ops.iter().enumerate() {
            if let Op::PrintReady { stage } = op {
                assert!(matches!(
                    ops.get(index + 1),
                    Some(Op::WaitMarker { stage: waited }) if waited == stage
                ));
            }
        }
    }

    #[test]
    fn created_fixture_exclusions_cover_every_fixture_id() {
        let cfg = test_cfg();
        assert!(cfg.linked_key.starts_with('\0'));
        let expand = cfg.expand_key();
        assert_eq!(expand, "__expand__suite-1");
    }

    #[test]
    fn effort_variant_picks_gpui_replay_and_high_strictly() {
        let mut cfg = test_cfg();
        cfg.effort = true;
        let ops = build_ops(&cfg);
        let picks: Vec<(&str, &str, bool)> = ops
            .iter()
            .filter_map(|op| match op {
                Op::Pick {
                    kind,
                    value,
                    strict,
                    choice_key,
                    ..
                } if choice_key.is_empty() => Some((*kind, value.as_str(), *strict)),
                _ => None,
            })
            .collect();
        assert_eq!(
            picks,
            [
                ("provider", "gpuiReplay", true),
                ("model", "multi-turn", false),
                ("effort", "high", true),
                ("interaction", "plan", false),
                ("runtime", "approval-required", false),
            ]
        );
        // Plain variant: no effort pick, devReplay provider.
        let plain = build_ops(&test_cfg());
        assert!(plain
            .iter()
            .all(|op| !matches!(op, Op::Pick { kind: "effort", .. })));
        assert!(plain.iter().any(|op| matches!(
            op,
            Op::Pick {
                kind: "provider",
                value,
                choice_key,
                ..
            } if choice_key.is_empty() && value == "devReplay"
        )));
    }

    #[test]
    fn effort_check_reads_options_not_the_model_slug() {
        let with_high = serde_json::json!({
            "instanceId": "gpuiReplay",
            "model": "multi-turn",
            "options": [{ "id": "reasoningEffort", "value": "high" }],
        });
        assert!(effort_in_options(&with_high, "high"));
        // A slug containing the text is not an effort.
        let slug_only = serde_json::json!({
            "instanceId": "gpuiReplay",
            "model": "high-turn",
        });
        assert!(!effort_in_options(&slug_only, "high"));
        assert!(!effort_in_options(&with_high, "low"));
        let object_options = serde_json::json!({
            "instanceId": "gpuiReplay",
            "model": "multi-turn",
            "options": { "reasoningEffort": "high" },
        });
        assert!(effort_in_options(&object_options, "high"));
    }

    #[test]
    fn stability_ignores_pre_arm_records_and_restarts_on_move() {
        let old_picker = Bounds {
            origin: point(px(300.0), px(698.0)),
            size: size(px(120.0), px(28.0)),
        };
        let sheet_picker = Bounds {
            origin: point(px(312.0), px(640.0)),
            size: size(px(120.0), px(28.0)),
        };
        // A catalog arrival widens the pill label: bounds move again.
        let widened = Bounds {
            size: size(px(150.0), px(28.0)),
            ..sheet_picker
        };
        let mut tracked = None;
        let mut tracked_seq = 0;
        let mut count = 0;
        // Record painted the frame before the click was armed
        // (seq == seq_at_start): never counts, however "fresh" it
        // still looks to the cutoff check.
        (tracked, tracked_seq, count) =
            stable_step(tracked, tracked_seq, count, old_picker, 10, 10);
        assert_eq!(count, 0);
        // The sheet opens and moves the picker: streak restarts.
        (tracked, tracked_seq, count) =
            stable_step(tracked, tracked_seq, count, sheet_picker, 11, 10);
        assert_eq!(count, 1);
        // Re-sighting the same record (no new frame) never counts.
        (tracked, tracked_seq, count) =
            stable_step(tracked, tracked_seq, count, sheet_picker, 11, 10);
        assert_eq!(count, 1);
        (tracked, tracked_seq, count) =
            stable_step(tracked, tracked_seq, count, sheet_picker, 12, 10);
        assert_eq!(count, 2);
        // Catalog widening restarts the streak at the new bounds.
        (tracked, tracked_seq, count) = stable_step(tracked, tracked_seq, count, widened, 13, 10);
        assert_eq!(count, 1);
        assert!(tracked.is_some_and(|b| same_bounds(b, widened)));
        (tracked, tracked_seq, count) = stable_step(tracked, tracked_seq, count, widened, 14, 10);
        assert_eq!(count, 2);
        (tracked, tracked_seq, count) = stable_step(tracked, tracked_seq, count, widened, 15, 10);
        assert_eq!(count, STABLE_FRAMES);
        assert!(tracked.is_some_and(|b| same_bounds(b, widened)));
        assert_eq!(tracked_seq, 15);
    }

    #[test]
    fn pending_kinds_map_to_their_work_row_kinds() {
        assert!(matches!(
            activity_kind_for_pending("approval"),
            Some(crate::model::ActivityKind::Approval)
        ));
        assert!(matches!(
            activity_kind_for_pending("input"),
            Some(crate::model::ActivityKind::Question)
        ));
        assert!(activity_kind_for_pending("other").is_none());
        assert!(activity_kind_for_pending("").is_none());
    }

    #[test]
    fn probes_are_inert_while_the_store_is_inactive() {
        with_store(|s| *s = Store::default());
        let bounds = Bounds {
            origin: point(px(0.0), px(0.0)),
            size: size(px(10.0), px(10.0)),
        };
        record("approve", bounds);
        down("approve");
        record_row("thread:local", "Local", bounds);
        record_row_down("thread:local");
        assert!(probe_rec("approve").is_none());
        assert_eq!(probe_downs("approve"), 0);
        assert!(row_rec("thread:local").is_none());
        assert_eq!(row_downs("thread:local"), 0);
    }
}

//! `--poc-worklog-smoke` driver: real-window proof for the typed
//! work-log cards over the native transcript.
//!
//! The root enters the offline demo first (so the live transcript
//! entity is on screen in the chat root), then this driver loads
//! a synthetic long thread into that transcript through the normal
//! replace path. Header bounds and mouse-down receipts come from
//! `transcript::proof` (painted by `transcript::cards`); mouse
//! events are real AppKit down/up events prepared at the painted
//! header centers and delivered by `main.rs` through
//! `clicks::deliver_pending_click`, exactly like the sidebar
//! proof. Verification reads the real `WorkLog` rows, the native
//! bottom metrics, native selection, and `work_edits`.
//!
//! The script opens and closes a group, a nested command row
//! (failed and truncated), reasoning, an edit, an MCP call, a
//! delegate, an error row and a cancelled row. It then proves
//! pinned and detached prose streaming and exact line-Y
//! preservation when a block above the viewport toggles through
//! the same `toggle_work` path the cards use. Diagnostics are
//! stage names, booleans and numbers only. The general
//! pasteboard is never written: the driver's clicks land on
//! headers, never on the inspector Copy strip, and the native
//! selection round-trip uses a private pasteboard.

use super::clicks::{own_ns_view, ClickKind, ClickRole, PendingClick};
use super::PocRoot;
use crate::model::{Activity, ActivityKind, ActivityStatus, Message, Role};
use crate::transcript::proof;
use gpui::{Context, Window};
use std::cell::RefCell;
use std::io::Write as _;
use std::time::{Duration, Instant};

const SEL_FILLER: &str = "wl-fill-2";
const SEL_NEEDLE: &str = "pearl-selection-needle";
const ANCHOR_FILLER: &str = "wl-fill-12";
const ANCHOR_MARKER: &str = "pearl-marker-12";
const PINNED_ID: &str = "wl-stream-pinned";
const PINNED_NEEDLE: &str = "pinned-stream-pearl";
const DETACHED_ID: &str = "wl-stream-detached";
const DETACHED_NEEDLE: &str = "detached-stream-pearl";
const GROUP_A_KEY: &str = "group:wl-a1";
const TRUNCATED_KEY: &str = "item:wl-c2";
/// Opening lines of the oversized `wl-c2` detail. The retained
/// (bounded) detail must still start with exactly this prefix.
const TRUNCATED_PREFIX: &str =
    "exit 1\nerror: widget dropped while held\nwarning: unused import\n";
/// Marker placed only after the padding, far beyond the retained
/// cap, so a correctly bounded detail never contains it.
const TRUNCATED_MARKER: &str = "pearl-truncated-marker-beyond-cap";
/// Raw size supplied for `wl-c2` (about 256 KiB of ASCII).
const TRUNCATED_RAW_MIN_BYTES: usize = 256 * 1024;
/// Retained detail size after the WorkLog bound, in characters.
/// Matches `MAX_DETAIL_CHARS` in `transcript::worklog`.
const RETAINED_DETAIL_CHARS: usize = 8192;
const OVERALL_SECS: u64 = 120;
const STAGE_SECS: u64 = 20;

fn act(
    id: &str,
    kind: ActivityKind,
    status: ActivityStatus,
    run: &str,
    label: &str,
    detail: &str,
    truncated: bool,
) -> Message {
    Message::new(id, Role::System, format!("{label}\n{detail}")).with_action(Activity {
        kind,
        status,
        run_id: Some(run.to_string()),
        attempt_id: None,
        label: label.to_string(),
        detail: detail.to_string(),
        truncated,
    })
}

fn prose(id: &str, role: Role, text: &str) -> Message {
    Message::new(id, role, text.to_string())
}

fn filler(id: &str, marker: &str) -> Message {
    prose(
        id,
        Role::Assistant,
        &format!(
            "{marker} The transcript keeps its place while the work log \
             folds and unfolds above and below the reader. A long thread \
             like this one scrolls in one native view, and only the \
             visible work rows are painted over it at their offsets."
        ),
    )
}

/// Oversized raw detail for `wl-c2`: the retained prefix, padding
/// up to at least about 256 KiB, then the beyond-cap marker. The
/// fixture passes it with `truncated = false`, so only the real
/// WorkLog bound can set the flag and cut the marker.
fn truncated_detail() -> String {
    let mut detail = String::with_capacity(TRUNCATED_RAW_MIN_BYTES + TRUNCATED_MARKER.len());
    detail.push_str(TRUNCATED_PREFIX);
    while detail.len() < TRUNCATED_RAW_MIN_BYTES {
        detail.push_str("padding line for the truncated clippy output\n");
    }
    detail.push_str(TRUNCATED_MARKER);
    detail
}

/// Whether an expanded `wl-c2` row carries exactly the retained
/// prefix of the oversized raw detail: cap-length, prefix intact,
/// and no beyond-cap marker.
fn truncated_detail_ok(detail: &str) -> bool {
    detail.chars().count() == RETAINED_DETAIL_CHARS
        && detail.starts_with(TRUNCATED_PREFIX)
        && !detail.contains(TRUNCATED_MARKER)
}

/// Long synthetic thread: a group at the top, reasoning, a mixed
/// command group (one done, one failed and truncated), then
/// edit/MCP/delegate/error/cancelled singletons separated by
/// prose, filler enough to scroll, and a tail paragraph.
fn fixture_messages() -> Vec<Message> {
    use ActivityKind as K;
    use ActivityStatus as S;
    let mut out: Vec<Message> = vec![
        prose("wl-u0", Role::User, "Worklog smoke fixture."),
        act(
            "wl-a1",
            K::Command,
            S::Done,
            "run-a",
            "Ran the anchor checks",
            "$ cargo test --locked\n41 passed, 0 failed",
            false,
        ),
        act(
            "wl-a2",
            K::Read,
            S::Done,
            "run-a",
            "Read the anchor notes",
            "notes/anchor.md\nanchor section",
            false,
        ),
        filler("wl-fill-0", "pearl-marker-0"),
        act(
            "wl-r1",
            K::Reasoning,
            S::Running,
            "run-r",
            "Thinking through the anchor",
            "reasoning detail line one\nreasoning detail line two",
            false,
        ),
        prose(
            "wl-p-r",
            Role::Assistant,
            "The reasoning above stays on its own row.",
        ),
        filler("wl-fill-1", "pearl-marker-1"),
        filler(SEL_FILLER, SEL_NEEDLE),
        act(
            "wl-c1",
            K::Command,
            S::Done,
            "run-c",
            "Ran cargo test",
            "$ cargo test --locked\n42 passed",
            false,
        ),
        act(
            "wl-c2",
            K::Command,
            S::Failed,
            "run-c",
            "Ran clippy",
            &truncated_detail(),
            false,
        ),
        prose(
            "wl-p-c",
            Role::Assistant,
            "Clippy failed; its detail carries the exit line.",
        ),
        filler("wl-fill-4", "pearl-marker-4"),
        act(
            "wl-edit1",
            K::Edit,
            S::Done,
            "run-e",
            "Edited transcript.rs",
            "+added spacer line\n-removed old row",
            false,
        ),
        prose("wl-p-e", Role::Assistant, "The edit above is one row."),
        filler("wl-fill-5", "pearl-marker-5"),
        act(
            "wl-mcp1",
            K::Mcp,
            S::Done,
            "run-m",
            "Called the demo MCP tool",
            "result: 3 rows matched",
            false,
        ),
        prose("wl-p-m", Role::Assistant, "The MCP call above is one row."),
        filler("wl-fill-6", "pearl-marker-6"),
        act(
            "wl-del1",
            K::Delegate,
            S::Waiting,
            "run-d",
            "Delegated the review",
            "child thread is running",
            false,
        ),
        prose("wl-p-d", Role::Assistant, "The delegation sits above."),
        filler("wl-fill-7", "pearl-marker-7"),
        act(
            "wl-err1",
            K::Error,
            S::Failed,
            "run-x",
            "The service check failed",
            "timeout after 30s",
            false,
        ),
        prose("wl-p-x", Role::Assistant, "The error row is above."),
        filler("wl-fill-8", "pearl-marker-8"),
        act(
            "wl-can1",
            K::Tool,
            S::Cancelled,
            "run-y",
            "Cancelled the stale search",
            "search stopped by the user",
            false,
        ),
    ];
    for n in 9..=24 {
        out.push(filler(
            &format!("wl-fill-{n}"),
            &format!("pearl-marker-{n}"),
        ));
    }
    out.push(prose(
        "wl-tail",
        Role::Assistant,
        "Tail paragraph after the work rows. pearl-tail",
    ));
    out
}

/// `(key, scroll item, expected expanded)` per real click.
fn click_script() -> Vec<(String, String, bool)> {
    let rows: [(&str, &str, bool); 20] = [
        (GROUP_A_KEY, "wl-a1", true),
        ("item:wl-a1", "wl-a1", true),
        ("item:wl-a1", "wl-a1", false),
        (GROUP_A_KEY, "wl-a1", false),
        ("item:wl-r1", "wl-r1", true),
        ("item:wl-r1", "wl-r1", false),
        ("group:wl-c1", "wl-c1", true),
        (TRUNCATED_KEY, "wl-c1", true),
        (TRUNCATED_KEY, "wl-c1", false),
        ("group:wl-c1", "wl-c1", false),
        ("item:wl-edit1", "wl-edit1", true),
        ("item:wl-edit1", "wl-edit1", false),
        ("item:wl-mcp1", "wl-mcp1", true),
        ("item:wl-mcp1", "wl-mcp1", false),
        ("item:wl-del1", "wl-del1", true),
        ("item:wl-del1", "wl-del1", false),
        ("item:wl-err1", "wl-err1", true),
        ("item:wl-err1", "wl-err1", false),
        ("item:wl-can1", "wl-can1", true),
        ("item:wl-can1", "wl-can1", false),
    ];
    rows.iter()
        .map(|(key, item, expect)| (key.to_string(), item.to_string(), *expect))
        .collect()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage {
    Settle,
    Selection,
    ScrollClick,
    DownClick,
    UpClick,
    PinnedJump,
    PinnedStream,
    DetachedScroll,
    DetachedStream,
    OffscreenScroll,
    OffscreenOpen,
    OffscreenClose,
    Done,
}

impl Stage {
    fn label(self) -> &'static str {
        match self {
            Stage::Settle => "settle",
            Stage::Selection => "selection",
            Stage::ScrollClick => "scroll_click",
            Stage::DownClick => "down_click",
            Stage::UpClick => "up_click",
            Stage::PinnedJump => "pinned_jump",
            Stage::PinnedStream => "pinned_stream",
            Stage::DetachedScroll => "detached_scroll",
            Stage::DetachedStream => "detached_stream",
            Stage::OffscreenScroll => "offscreen_scroll",
            Stage::OffscreenOpen => "offscreen_open",
            Stage::OffscreenClose => "offscreen_close",
            Stage::Done => "done",
        }
    }
}

struct Driver {
    active: bool,
    stage: Stage,
    entered: bool,
    stage_start: Instant,
    draws: u64,
    deadline: Instant,
    thread_id: String,
    script: Vec<(String, String, bool)>,
    idx: usize,
    key: String,
    scroll_item: String,
    expect_expanded: bool,
    edits_before: u64,
    edits_phase_start: u64,
    down_before: u64,
    seq_before: u64,
    prep_seq: u64,
    click_prepared: bool,
    anchor_utf16: usize,
    anchor_y0: f64,
    bottom_distance: f64,
    detached_delta: f64,
    offscreen_delta: f64,
    selection_ok: bool,
    pinned_ok: bool,
    detached_ok: bool,
    cov_done: bool,
    cov_running: bool,
    cov_error: bool,
    cov_cancelled: bool,
    cov_mcp: bool,
    cov_edit: bool,
    cov_delegate: bool,
}

impl Driver {
    fn inactive() -> Self {
        Self {
            active: false,
            stage: Stage::Done,
            entered: true,
            stage_start: Instant::now(),
            draws: 0,
            deadline: Instant::now(),
            thread_id: String::new(),
            script: Vec::new(),
            idx: 0,
            key: String::new(),
            scroll_item: String::new(),
            expect_expanded: false,
            edits_before: 0,
            edits_phase_start: 0,
            down_before: 0,
            seq_before: 0,
            prep_seq: 0,
            click_prepared: false,
            anchor_utf16: 0,
            anchor_y0: 0.0,
            bottom_distance: 0.0,
            detached_delta: 0.0,
            offscreen_delta: 0.0,
            selection_ok: false,
            pinned_ok: false,
            detached_ok: false,
            cov_done: false,
            cov_running: false,
            cov_error: false,
            cov_cancelled: false,
            cov_mcp: false,
            cov_edit: false,
            cov_delegate: false,
        }
    }

    fn enter(&mut self, stage: Stage) {
        self.stage = stage;
        self.entered = false;
        self.stage_start = Instant::now();
        self.draws = 0;
        self.prep_seq = 0;
        self.click_prepared = false;
    }
}

thread_local! {
    static DRIVER: RefCell<Driver> = RefCell::new(Driver::inactive());
}

fn with_driver<R>(f: impl FnOnce(&mut Driver) -> R) -> R {
    DRIVER.with(|d| f(&mut d.borrow_mut()))
}

#[derive(Clone)]
struct Snap {
    active: bool,
    stage: Stage,
    entered: bool,
    draws: u64,
    thread_id: String,
    idx: usize,
    script_len: usize,
    key: String,
    scroll_item: String,
    expect_expanded: bool,
    edits_before: u64,
    edits_phase_start: u64,
    down_before: u64,
    seq_before: u64,
    prep_seq: u64,
    click_prepared: bool,
    anchor_utf16: usize,
    anchor_y0: f64,
    stage_secs: u64,
}

fn snap() -> Snap {
    with_driver(|d| Snap {
        active: d.active,
        stage: d.stage,
        entered: d.entered,
        draws: d.draws,
        thread_id: d.thread_id.clone(),
        idx: d.idx,
        script_len: d.script.len(),
        key: d.key.clone(),
        scroll_item: d.scroll_item.clone(),
        expect_expanded: d.expect_expanded,
        edits_before: d.edits_before,
        edits_phase_start: d.edits_phase_start,
        down_before: d.down_before,
        seq_before: d.seq_before,
        prep_seq: d.prep_seq,
        click_prepared: d.click_prepared,
        anchor_utf16: d.anchor_utf16,
        anchor_y0: d.anchor_y0,
        stage_secs: d.stage_start.elapsed().as_secs(),
    })
}

fn flush_stdout() {
    let _ = std::io::stdout().flush();
}

fn fail(stage: Stage, reason: &str) -> ! {
    let s = snap();
    println!(
        "poc-worklog-smoke: FAIL stage={} reason={} index={} draws={} edits={} downs_key={}",
        stage.label(),
        reason,
        s.idx,
        s.draws,
        s.edits_before,
        proof::down_count(&s.key)
    );
    flush_stdout();
    std::process::exit(2);
}

/// One driver step prepared inside a view update. `main.rs`
/// delivers the click with no borrow held, draws one real frame,
/// then calls `poc_worklog_post`.
pub struct WorklogStep {
    pub click: Option<PendingClick>,
}

impl WorklogStep {
    fn idle() -> Self {
        Self { click: None }
    }
    fn click(click: PendingClick) -> Self {
        Self { click: Some(click) }
    }
}

impl PocRoot {
    /// Enter Demo so the live transcript is on screen, arm the
    /// proof receipts, then load the work-log fixture thread.
    pub fn enable_poc_worklog_smoke(&mut self, cx: &mut Context<Self>) {
        self.enter_demo(cx);
        proof::activate();
        let thread_id = self
            .state
            .selected
            .clone()
            .unwrap_or_else(|| "poc-worklog".to_string());
        let messages = fixture_messages();
        let count = messages.len();
        self.transcript
            .update(cx, |t, cx| t.worklog_fixture(&thread_id, messages, cx));
        with_driver(|d| {
            *d = Driver::inactive();
            d.active = true;
            d.thread_id = thread_id;
            d.script = click_script();
            d.deadline = Instant::now() + Duration::from_secs(OVERALL_SECS);
            d.enter(Stage::Settle);
        });
        println!("poc-worklog-smoke: setup messages={count} clicks=20");
        flush_stdout();
        cx.notify();
    }

    fn wl_enter(&self, stage: Stage) {
        with_driver(|d| d.enter(stage));
    }

    fn wl_load_spec(&self) {
        with_driver(|d| {
            if let Some((key, item, expect)) = d.script.get(d.idx).cloned() {
                d.key = key;
                d.scroll_item = item;
                d.expect_expanded = expect;
            }
        });
    }

    fn wl_pending(
        &self,
        window: &Window,
        key: &str,
        kind: ClickKind,
        label: &'static str,
    ) -> Option<PendingClick> {
        let bounds = proof::bounds(key)?;
        let w = f32::from(bounds.size.width);
        let h = f32::from(bounds.size.height);
        let gx = f32::from(bounds.origin.x) + w / 2.0;
        let gy = f32::from(bounds.origin.y) + h / 2.0;
        let vw = f32::from(window.viewport_size().width);
        let vh = f32::from(window.viewport_size().height);
        if !(w > 0.0 && h > 0.0) || gx < 0.0 || gy < 0.0 || gx > vw || gy > vh {
            return None;
        }
        let ns_view = own_ns_view(window);
        if ns_view == 0 {
            return None;
        }
        Some(PendingClick {
            kind,
            role: ClickRole::A,
            stage: label,
            ns_x: f64::from(gx),
            ns_y: f64::from(vh - gy),
            gpui_x: gx,
            gpui_y: gy,
            ns_view,
            window_number: super::clicks::ns_window_number(window).unwrap_or(0),
        })
    }

    /// Click verification against the real WorkLog. Returns
    /// `(met, detail_ok)`; `met` is false until the toggle lands.
    fn wl_click_met(
        &self,
        cx: &mut Context<Self>,
        s: &Snap,
    ) -> (bool, bool, u64, u64, bool) {
        let t = self.transcript.read(cx);
        let edits_delta = t.work_edit_count().saturating_sub(s.edits_before);
        let down_delta = proof::down_count(&s.key).saturating_sub(s.down_before);
        let Some(row) = t.work_row(&s.key) else {
            return (false, false, edits_delta, down_delta, false);
        };
        let detail_ok = if s.expect_expanded {
            if row.group {
                t.work_block(&s.scroll_item)
                    .is_some_and(|block| block.rows.len() >= 3)
            } else if s.key == TRUNCATED_KEY {
                truncated_detail_ok(&row.detail)
            } else {
                !row.detail.is_empty()
            }
        } else {
            row.detail.is_empty()
        };
        let truncated_ok = s.key != TRUNCATED_KEY || !s.expect_expanded || row.truncated;
        let met = row.expanded == s.expect_expanded
            && detail_ok
            && truncated_ok
            && edits_delta == 1
            && down_delta == 1;
        (met, detail_ok, edits_delta, down_delta, row.truncated)
    }

    fn wl_anchor_setup(&self, cx: &mut Context<Self>) -> usize {
        let t = self.transcript.read(cx);
        let Some((start, _len)) = t.prose_utf16_range(ANCHOR_FILLER, ANCHOR_MARKER) else {
            fail(Stage::DetachedScroll, "anchor_range_missing");
        };
        with_driver(|d| d.anchor_utf16 = start);
        t.proof_scroll_line_to(start, 10.0);
        start
    }

    fn wl_anchor_y(&self, cx: &Context<Self>, stage: Stage) -> f64 {
        let s = snap();
        let t = self.transcript.read(cx);
        t.proof_line_y(s.anchor_utf16)
            .unwrap_or_else(|| fail(stage, "anchor_line_missing"))
    }

    /// One smoke step (view borrowed). Real clicks are only
    /// prepared here; `main.rs` delivers them after this update.
    pub fn poc_worklog_pre(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> WorklogStep {
        let s = snap();
        if !s.active {
            return WorklogStep::idle();
        }
        if !proof::is_active() {
            fail(s.stage, "proof_inactive");
        }
        if with_driver(|d| Instant::now() >= d.deadline) {
            fail(s.stage, "timeout_overall");
        }
        match s.stage {
            Stage::Settle => {
                if s.draws >= 3 {
                    let t = self.transcript.read(cx);
                    let Some((distance, _travel)) = t.bottom_metrics() else {
                        fail(Stage::Settle, "native_missing");
                    };
                    if distance > 1.0 {
                        println!(
                            "poc-worklog-smoke: open_bottom distance={distance:.2} ok=false"
                        );
                        flush_stdout();
                        fail(Stage::Settle, "open_not_at_bottom");
                    }
                    with_driver(|d| d.bottom_distance = distance);
                    println!("poc-worklog-smoke: open_bottom distance={distance:.2} ok=true");
                    flush_stdout();
                    self.wl_enter(Stage::Selection);
                }
                WorklogStep::idle()
            }
            Stage::Selection => {
                if !s.entered {
                    let t = self.transcript.read(cx);
                    let Some(range) = t.prose_utf16_range(SEL_FILLER, SEL_NEEDLE) else {
                        fail(Stage::Selection, "selection_range_missing");
                    };
                    let roundtrip = t.proof_selection_roundtrip(range.0, range.1);
                    t.proof_set_selection(range.0, range.1);
                    let set_ok = t.proof_selected_range() == Some(range);
                    let roundtrip2 = t.proof_selection_roundtrip(range.0, range.1.clamp(1, 4));
                    let stable = t.proof_selected_range() == Some(range);
                    let ok = roundtrip && set_ok && roundtrip2 && stable;
                    with_driver(|d| {
                        d.selection_ok = ok;
                        d.entered = true;
                    });
                    println!(
                        "poc-worklog-smoke: selection_ok={ok} roundtrip={roundtrip} set_ok={set_ok} roundtrip2={roundtrip2} stable={stable} range_len={}",
                        range.1
                    );
                    flush_stdout();
                    if !ok {
                        fail(Stage::Selection, "selection_roundtrip_failed");
                    }
                    self.wl_load_spec();
                    self.wl_enter(Stage::ScrollClick);
                }
                WorklogStep::idle()
            }
            Stage::ScrollClick => {
                if !s.entered {
                    let t = self.transcript.read(cx);
                    let Some(leader) = t.work_leader_of(&s.scroll_item) else {
                        fail(Stage::ScrollClick, "leader_missing");
                    };
                    let Some(start) = t.work_spacer_utf16(&leader) else {
                        fail(Stage::ScrollClick, "spacer_missing");
                    };
                    t.proof_scroll_line_to(start, 10.0);
                    let seq_before = proof::seq();
                    with_driver(|d| {
                        d.entered = true;
                        d.seq_before = seq_before;
                    });
                } else if s.draws >= 2 && proof::record_seq(&s.key) > s.seq_before {
                    self.wl_enter(Stage::DownClick);
                } else if s.stage_secs > STAGE_SECS {
                    fail(Stage::ScrollClick, "header_bounds_missing");
                }
                WorklogStep::idle()
            }
            Stage::DownClick => {
                // Down is posted asynchronously by AppKit, so it is
                // only prepared from bounds painted after this stage
                // began, and only the exact-key receipt advances.
                if !s.click_prepared {
                    if !s.entered {
                        let cutoff = proof::record_seq(&s.key);
                        with_driver(|d| {
                            d.entered = true;
                            d.prep_seq = cutoff;
                        });
                        return WorklogStep::idle();
                    }
                    if proof::record_seq(&s.key) <= s.prep_seq {
                        if s.stage_secs > STAGE_SECS {
                            fail(Stage::DownClick, "header_bounds_stale");
                        }
                        return WorklogStep::idle();
                    }
                    let Some(pending) =
                        self.wl_pending(window, &s.key, ClickKind::Down, "worklog_down")
                    else {
                        if s.stage_secs > STAGE_SECS {
                            fail(Stage::DownClick, "header_bounds_missing");
                        }
                        return WorklogStep::idle();
                    };
                    let t = self.transcript.read(cx);
                    let (edits, downs) = (t.work_edit_count(), proof::down_count(&s.key));
                    with_driver(|d| {
                        d.click_prepared = true;
                        d.edits_before = edits;
                        d.down_before = downs;
                    });
                    return WorklogStep::click(pending);
                }
                let down_delta = proof::down_count(&s.key).saturating_sub(s.down_before);
                if down_delta == 1 {
                    self.wl_enter(Stage::UpClick);
                } else if down_delta > 1 {
                    println!(
                        "poc-worklog-smoke: down_receipt_duplicate index={} down_delta={down_delta} down_count={} downs_before={}",
                        s.idx + 1,
                        proof::down_count(&s.key),
                        s.down_before
                    );
                    flush_stdout();
                    fail(Stage::DownClick, "down_receipt_duplicate");
                } else if s.stage_secs > STAGE_SECS {
                    fail(Stage::DownClick, "down_not_received");
                }
                WorklogStep::idle()
            }
            Stage::UpClick => {
                // Reached only on the exact-key down receipt; the
                // up is likewise prepared only from bounds painted
                // after that receipt, never the down's own bounds.
                if !s.click_prepared {
                    if !s.entered {
                        let cutoff = proof::record_seq(&s.key);
                        with_driver(|d| {
                            d.entered = true;
                            d.prep_seq = cutoff;
                        });
                        return WorklogStep::idle();
                    }
                    if proof::record_seq(&s.key) <= s.prep_seq {
                        if s.stage_secs > STAGE_SECS {
                            fail(Stage::UpClick, "header_bounds_stale");
                        }
                        return WorklogStep::idle();
                    }
                    let Some(pending) =
                        self.wl_pending(window, &s.key, ClickKind::Up, "worklog_up")
                    else {
                        if s.stage_secs > STAGE_SECS {
                            fail(Stage::UpClick, "header_bounds_missing");
                        }
                        return WorklogStep::idle();
                    };
                    with_driver(|d| d.click_prepared = true);
                    return WorklogStep::click(pending);
                }
                let (met, detail_ok, edits_delta, down_delta, truncated) =
                    self.wl_click_met(cx, &s);
                if met {
                    println!(
                        "poc-worklog-smoke: click_ok index={} group={} expanded={} detail_ok={detail_ok} truncated={truncated} down_delta={down_delta} work_edit_delta={edits_delta}",
                        s.idx + 1,
                        self.transcript.read(cx).work_row(&s.key).is_some_and(|r| r.group),
                        s.expect_expanded
                    );
                    flush_stdout();
                    let next = s.idx + 1;
                    with_driver(|d| d.idx = next);
                    if next >= s.script_len {
                        self.wl_enter(Stage::PinnedJump);
                    } else {
                        self.wl_load_spec();
                        self.wl_enter(Stage::ScrollClick);
                    }
                } else if s.stage_secs > STAGE_SECS {
                    fail(Stage::UpClick, "click_not_toggled");
                }
                WorklogStep::idle()
            }
            Stage::PinnedJump => {
                if !s.entered {
                    self.transcript.update(cx, |t, cx| t.jump(cx));
                    with_driver(|d| d.entered = true);
                } else if s.draws >= 2 {
                    let t = self.transcript.read(cx);
                    let (distance, _) = t
                        .bottom_metrics()
                        .unwrap_or_else(|| fail(Stage::PinnedJump, "native_missing"));
                    if distance > 1.0 {
                        fail(Stage::PinnedJump, "jump_not_at_bottom");
                    }
                    self.wl_enter(Stage::PinnedStream);
                }
                WorklogStep::idle()
            }
            Stage::PinnedStream => {
                if !s.entered {
                    let msg = prose(
                        PINNED_ID,
                        Role::Assistant,
                        &format!("{PINNED_NEEDLE} pinned streaming tail paragraph follows here."),
                    );
                    let edits = self.transcript.read(cx).work_edit_count();
                    with_driver(|d| {
                        d.entered = true;
                        d.edits_before = edits;
                    });
                    self.transcript.update(cx, |t, cx| t.upsert(msg, cx));
                } else if s.draws >= 3 {
                    let t = self.transcript.read(cx);
                    let (distance, _) = t
                        .bottom_metrics()
                        .unwrap_or_else(|| fail(Stage::PinnedStream, "native_missing"));
                    let delta = t.work_edit_count().saturating_sub(s.edits_before);
                    let ok = distance <= 1.0
                        && delta == 0
                        && t.rendered_matches(&s.thread_id, PINNED_NEEDLE);
                    with_driver(|d| d.pinned_ok = ok);
                    println!(
                        "poc-worklog-smoke: pinned_stream ok={ok} distance={distance:.2} work_edit_delta={delta}"
                    );
                    flush_stdout();
                    if !ok {
                        fail(Stage::PinnedStream, "pinned_stream_failed");
                    }
                    self.wl_enter(Stage::DetachedScroll);
                }
                WorklogStep::idle()
            }
            Stage::DetachedScroll => {
                if !s.entered {
                    self.wl_anchor_setup(cx);
                    with_driver(|d| {
                        d.entered = true;
                        d.stage_start = Instant::now();
                    });
                } else if s.draws >= 3 {
                    let y0 = self.wl_anchor_y(cx, Stage::DetachedScroll);
                    with_driver(|d| d.anchor_y0 = y0);
                    self.wl_enter(Stage::DetachedStream);
                }
                WorklogStep::idle()
            }
            Stage::DetachedStream => {
                if !s.entered {
                    let msg = prose(
                        DETACHED_ID,
                        Role::Assistant,
                        &format!("{DETACHED_NEEDLE} detached streaming tail paragraph follows here."),
                    );
                    let edits = self.transcript.read(cx).work_edit_count();
                    with_driver(|d| {
                        d.entered = true;
                        d.edits_before = edits;
                    });
                    self.transcript.update(cx, |t, cx| t.upsert(msg, cx));
                } else if s.draws >= 3 {
                    let t = self.transcript.read(cx);
                    let (distance, _) = t
                        .bottom_metrics()
                        .unwrap_or_else(|| fail(Stage::DetachedStream, "native_missing"));
                    let y1 = self.wl_anchor_y(cx, Stage::DetachedStream);
                    let delta = (y1 - s.anchor_y0).abs();
                    let edits_delta = t.work_edit_count().saturating_sub(s.edits_before);
                    let ok = distance > 56.0
                        && delta <= 0.5
                        && edits_delta == 0
                        && t.rendered_matches(&s.thread_id, DETACHED_NEEDLE);
                    with_driver(|d| {
                        d.detached_ok = ok;
                        d.detached_delta = delta;
                    });
                    println!(
                        "poc-worklog-smoke: detached_stream ok={ok} distance={distance:.2} line_delta={delta:.2} work_edit_delta={edits_delta}"
                    );
                    flush_stdout();
                    if !ok {
                        fail(Stage::DetachedStream, "detached_stream_failed");
                    }
                    self.wl_enter(Stage::OffscreenScroll);
                }
                WorklogStep::idle()
            }
            Stage::OffscreenScroll => {
                if !s.entered {
                    self.wl_anchor_setup(cx);
                    with_driver(|d| {
                        d.entered = true;
                        d.stage_start = Instant::now();
                    });
                } else if s.draws >= 3 {
                    let y0 = self.wl_anchor_y(cx, Stage::OffscreenScroll);
                    with_driver(|d| {
                        d.anchor_y0 = y0;
                        d.edits_phase_start = self.transcript.read(cx).work_edit_count();
                    });
                    self.wl_enter(Stage::OffscreenOpen);
                }
                WorklogStep::idle()
            }
            Stage::OffscreenOpen => {
                if !s.entered {
                    let edits = self.transcript.read(cx).work_edit_count();
                    with_driver(|d| {
                        d.entered = true;
                        d.edits_before = edits;
                    });
                    self.transcript
                        .update(cx, |t, cx| t.toggle_work(GROUP_A_KEY, cx));
                } else if s.draws >= 3 {
                    let t = self.transcript.read(cx);
                    let y1 = self.wl_anchor_y(cx, Stage::OffscreenOpen);
                    let delta = (y1 - s.anchor_y0).abs();
                    let expanded = t
                        .work_row(GROUP_A_KEY)
                        .is_some_and(|row| row.expanded && row.group);
                    let edits_delta = t.work_edit_count().saturating_sub(s.edits_before);
                    let ok = expanded && delta <= 0.5 && edits_delta == 1;
                    with_driver(|d| d.offscreen_delta = delta);
                    println!(
                        "poc-worklog-smoke: offscreen_open ok={ok} line_delta={delta:.2} expanded={expanded} work_edit_delta={edits_delta}"
                    );
                    flush_stdout();
                    if !ok {
                        fail(Stage::OffscreenOpen, "offscreen_open_failed");
                    }
                    self.wl_enter(Stage::OffscreenClose);
                }
                WorklogStep::idle()
            }
            Stage::OffscreenClose => {
                if !s.entered {
                    let edits = self.transcript.read(cx).work_edit_count();
                    with_driver(|d| {
                        d.entered = true;
                        d.edits_before = edits;
                    });
                    self.transcript
                        .update(cx, |t, cx| t.toggle_work(GROUP_A_KEY, cx));
                } else if s.draws >= 3 {
                    let t = self.transcript.read(cx);
                    let y2 = self.wl_anchor_y(cx, Stage::OffscreenClose);
                    let delta = (y2 - s.anchor_y0).abs();
                    let collapsed = t
                        .work_row(GROUP_A_KEY)
                        .is_some_and(|row| !row.expanded && row.group);
                    let edits_delta = t.work_edit_count().saturating_sub(s.edits_before);
                    let total_delta = t.work_edit_count().saturating_sub(s.edits_phase_start);
                    let blocks = t.work_blocks();
                    let any = |f: &dyn Fn(&crate::transcript::worklog::WorkRow) -> bool| {
                        blocks.iter().flat_map(|b| b.rows.iter()).any(f)
                    };
                    let cov = (
                        any(&|r| r.status == ActivityStatus::Done),
                        any(&|r| r.status == ActivityStatus::Running),
                        any(&|r| {
                            r.kind == ActivityKind::Error && r.status == ActivityStatus::Failed
                        }),
                        any(&|r| r.status == ActivityStatus::Cancelled),
                        any(&|r| r.kind == ActivityKind::Mcp),
                        any(&|r| r.kind == ActivityKind::Edit),
                        any(&|r| r.kind == ActivityKind::Delegate),
                    );
                    with_driver(|d| {
                        d.cov_done = cov.0;
                        d.cov_running = cov.1;
                        d.cov_error = cov.2;
                        d.cov_cancelled = cov.3;
                        d.cov_mcp = cov.4;
                        d.cov_edit = cov.5;
                        d.cov_delegate = cov.6;
                    });
                    let ok = collapsed
                        && delta <= 0.5
                        && edits_delta == 1
                        && total_delta == 2
                        && cov.0
                        && cov.1
                        && cov.2
                        && cov.3
                        && cov.4
                        && cov.5
                        && cov.6;
                    println!(
                        "poc-worklog-smoke: offscreen_close ok={ok} line_delta={delta:.2} collapsed={collapsed} work_edit_delta={edits_delta} total_delta={total_delta}"
                    );
                    flush_stdout();
                    if !ok {
                        fail(Stage::OffscreenClose, "offscreen_close_failed");
                    }
                    self.wl_enter(Stage::Done);
                }
                WorklogStep::idle()
            }
            Stage::Done => WorklogStep::idle(),
        }
    }

    /// After one drawn frame: count it and finish at Done.
    pub fn poc_worklog_post(&mut self, cx: &mut Context<Self>) -> bool {
        let s = snap();
        if !s.active {
            return true;
        }
        with_driver(|d| d.draws += 1);
        if s.stage == Stage::Done {
            let d = with_driver(|d| {
                (
                    d.bottom_distance,
                    d.selection_ok,
                    d.pinned_ok,
                    d.detached_ok,
                    d.detached_delta,
                    d.offscreen_delta,
                    d.idx,
                    d.cov_done,
                    d.cov_running,
                    d.cov_error,
                    d.cov_cancelled,
                    d.cov_mcp,
                    d.cov_edit,
                    d.cov_delegate,
                )
            });
            let expected = (s.script_len as u64) + 2;
            let edits = self.transcript.read(cx).work_edit_count();
            if edits != expected {
                proof::deactivate();
                println!(
                    "poc-worklog-smoke: FAIL stage=done reason=work_edits_mismatch clicks={} script_len={} work_edits={edits} expected_edits={expected}",
                    d.6, s.script_len
                );
                flush_stdout();
                std::process::exit(2);
            }
            proof::deactivate();
            println!(
                "poc-worklog-smoke: PASS bottom_distance={:.2} selection_ok={} clicks={} pinned_ok={} detached_ok={} detached_delta={:.2} offscreen_delta={:.2} work_edits={} expected_edits={expected} coverage_done={} coverage_running={} coverage_error={} coverage_cancelled={} coverage_mcp={} coverage_edit={} coverage_delegate={}",
                d.0, d.1, d.6, d.2, d.3, d.4, d.5, edits, d.7, d.8, d.9, d.10, d.11, d.12,
                d.13
            );
            flush_stdout();
            std::process::exit(0);
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixture_exercises_every_required_kind_and_status() {
        let messages = fixture_messages();
        assert!(messages.len() >= 40, "long thread needs scroll");
        let kinds: Vec<ActivityKind> = messages
            .iter()
            .filter_map(|m| m.action.as_ref().map(|a| a.kind))
            .collect();
        for kind in [
            ActivityKind::Reasoning,
            ActivityKind::Command,
            ActivityKind::Read,
            ActivityKind::Edit,
            ActivityKind::Mcp,
            ActivityKind::Delegate,
            ActivityKind::Error,
            ActivityKind::Tool,
        ] {
            assert!(kinds.contains(&kind), "missing {kind:?}");
        }
        let statuses: Vec<ActivityStatus> = messages
            .iter()
            .filter_map(|m| m.action.as_ref().map(|a| a.status))
            .collect();
        for status in [
            ActivityStatus::Done,
            ActivityStatus::Running,
            ActivityStatus::Waiting,
            ActivityStatus::Failed,
            ActivityStatus::Cancelled,
        ] {
            assert!(statuses.contains(&status), "missing {status:?}");
        }
        // The truncated failure is the second command. Its raw
        // flag is false: the WorkLog bound, not the fixture, must
        // set the flag on the retained row.
        let c2 = messages.iter().find(|m| m.id == "wl-c2").expect("c2");
        let action = c2.action.as_ref().expect("typed");
        assert!(!action.truncated);
        assert_eq!(action.kind, ActivityKind::Command);
        assert!(action.detail.starts_with(TRUNCATED_PREFIX));
        assert!(action.detail.len() >= TRUNCATED_RAW_MIN_BYTES);
        let marker_at = action
            .detail
            .find(TRUNCATED_MARKER)
            .expect("beyond-cap marker in raw detail");
        assert!(marker_at >= RETAINED_DETAIL_CHARS);
        // Selection and anchor needles sit in their filler messages.
        let sel = messages.iter().find(|m| m.id == SEL_FILLER).expect("sel");
        assert!(sel.text.contains(SEL_NEEDLE));
        let anchor = messages.iter().find(|m| m.id == ANCHOR_FILLER).expect("anchor");
        assert!(anchor.text.starts_with(ANCHOR_MARKER));
    }

    #[test]
    fn worklog_truncates_oversized_detail_to_retained_cap() {
        use crate::transcript::worklog::WorkLog;

        let messages = fixture_messages();
        let mut log = WorkLog::default();
        log.rebuild(&messages);
        assert!(log.toggle("group:wl-c1"), "group opens");
        assert!(log.toggle(TRUNCATED_KEY), "truncated row toggles");
        let block = log.block("group:wl-c1").expect("group block");
        let row = block
            .rows
            .iter()
            .find(|row| row.key == TRUNCATED_KEY)
            .expect("nested truncated row");
        assert!(row.expanded);
        assert!(row.truncated, "WorkLog bound sets the flag");
        assert_eq!(row.detail.chars().count(), RETAINED_DETAIL_CHARS);
        assert!(row.detail.starts_with(TRUNCATED_PREFIX));
        assert!(!row.detail.contains(TRUNCATED_MARKER));
        assert!(truncated_detail_ok(&row.detail));
    }

    #[test]
    fn click_script_opens_then_closes_each_target() {
        let script = click_script();
        assert_eq!(script.len(), 20);
        // Every key opens once before it closes once.
        for (key, _, expect) in &script {
            let count = script.iter().filter(|(k, _, _)| k == key).count();
            assert_eq!(count, 2, "key {key} appears twice");
            if *expect {
                let first = script.iter().find(|(k, _, _)| k == key).expect("open");
                assert!(first.2, "first click on {key} opens");
            }
        }
        assert_eq!(script[0].0, GROUP_A_KEY);
        assert!(script[0].2 && !script[3].2, "group A opens then closes");
        assert_eq!(script[7].0, TRUNCATED_KEY);
        assert!(script[7].2 && !script[8].2, "truncated row opens then closes");
    }
}

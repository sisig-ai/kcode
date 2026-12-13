//! `--poc-click-smoke` driver: real mouse proof for sidebar switching.
//!
//! The harness creates two live threads with known user texts. This
//! module never calls `select_thread_by_id` (or any other programmatic
//! selection): it waits for whichever harness thread the shell already
//! selected, then posts real AppKit left-mouse-down/up `NSEvent`s to
//! `NSApplication` at the painted center of the other thread's sidebar
//! row. Row bounds and the header are recorded by `poc.rs` through
//! [`record_row`] / [`record_header`] (only while click mode is active
//! here); the driver then asserts, from rendered state only, that the
//! header id+title and the native transcript content changed to the
//! clicked thread — start → other → start, plus one fast switch.
//!
//! Borrow discipline: [`PocRoot::poc_click_pre`] runs inside a view
//! update and only *prepares* a [`PendingClick`] (plain data). The
//! binary's driver loop calls [`deliver_pending_click`] after that
//! update has returned, so no GPUI entity or `App` borrow is held when
//! AppKit hit-tests the point and queues the event with
//! `postEvent:atStart:false` (FIFO: a delayed down can never be
//! overtaken by its up). AppKit then delivers it through the normal
//! platform event loop (GPUI window `sendEvent:` → view `mouseDown:` /
//! `mouseUp:` → the row's real click listener). Down and up are posted
//! in separate driver iterations with a real draw between them, and
//! the up is held until the row's mouse-down listener has recorded
//! this press (see [`record_mouse_down`]); the stage deadline fails
//! the run if that receipt never arrives.
//!
//! Logs never contain thread ids, titles, message text, origins, or
//! the grant: only stage names, role letters (`A`/`B` for the two
//! harness env positions), booleans, hit class, point coordinates,
//! draw counts, and the window number.

use super::state::{Screen, Source};
use super::PocRoot;
use crate::poc::smoke::{SmokeKind, SmokeState};
use crate::session::Command;
use crate::tree;
use gpui::{Bounds, Context, Focusable, Pixels, Window, WindowAppearance};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io::Write as _;
use std::sync::atomic::AtomicUsize;
use std::time::{Duration, Instant};

/// User text the harness sends in `SPIKE_THREAD_ID` (env position A).
const NEEDLE_A: &str = "hello from the gpui spike harness";
/// User text the harness sends in `SPIKE_THREAD_ID_B` (env position B).
const NEEDLE_B: &str = "second sideline from gpui click proof";

const WAIT_START_SECS: u64 = 50;
const ARM_SECS: u64 = 10;
const UP_FULL_SECS: u64 = 25;
const UP_FAST_SECS: u64 = 15;
const HOLD_SECS: u64 = 3;

/// Which harness env position a thread id came from. Labels only —
/// the raw ids are never printed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClickRole {
    A,
    B,
}

impl ClickRole {
    fn other(self) -> Self {
        match self {
            ClickRole::A => ClickRole::B,
            ClickRole::B => ClickRole::A,
        }
    }

    fn label(self) -> &'static str {
        match self {
            ClickRole::A => "A",
            ClickRole::B => "B",
        }
    }

    fn needle(self) -> &'static str {
        match self {
            ClickRole::A => NEEDLE_A,
            ClickRole::B => NEEDLE_B,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClickKind {
    Down,
    Up,
}

impl ClickKind {
    fn label(self) -> &'static str {
        match self {
            ClickKind::Down => "down",
            ClickKind::Up => "up",
        }
    }
}

/// One prepared mouse event, produced inside a view update and
/// delivered by the driver loop after the update returns. Coordinates
/// are duplicated in both systems so failure logs can show the exact
/// painted center that was clicked.
pub struct PendingClick {
    pub kind: ClickKind,
    pub role: ClickRole,
    /// Static stage label for logs (phase + kind); never user data.
    pub stage: &'static str,
    /// AppKit `locationInWindow` / content-view point (bottom-left).
    pub ns_x: f64,
    pub ns_y: f64,
    /// GPUI painted center (top-left logical pixels).
    pub gpui_x: f32,
    pub gpui_y: f32,
    /// GPUIView pointer bits captured from the window handle.
    pub ns_view: usize,
    pub window_number: i64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage {
    WaitStart,
    ArmedDown,
    ArmedUp,
    UpPosted,
    Done,
}

impl Stage {
    fn label(self) -> &'static str {
        match self {
            Stage::WaitStart => "wait_start",
            Stage::ArmedDown => "armed_down",
            Stage::ArmedUp => "armed_up",
            Stage::UpPosted => "wait_target",
            Stage::Done => "done",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    ToOther,
    BackToStart,
    FastToOther,
    FastBack,
}

impl Phase {
    fn label(self) -> &'static str {
        match self {
            Phase::ToOther => "to_other",
            Phase::BackToStart => "back_to_start",
            Phase::FastToOther => "fast_to_other",
            Phase::FastBack => "fast_back",
        }
    }

    fn pending_label(self, kind: ClickKind) -> &'static str {
        match (self, kind) {
            (Phase::ToOther, ClickKind::Down) => "to_other_down",
            (Phase::ToOther, ClickKind::Up) => "to_other_up",
            (Phase::BackToStart, ClickKind::Down) => "back_down",
            (Phase::BackToStart, ClickKind::Up) => "back_up",
            (Phase::FastToOther, ClickKind::Down) => "fast_to_other_down",
            (Phase::FastToOther, ClickKind::Up) => "fast_to_other_up",
            (Phase::FastBack, ClickKind::Down) => "fast_back_down",
            (Phase::FastBack, ClickKind::Up) => "fast_back_up",
        }
    }
}

struct RowRec {
    title: String,
    bounds: Bounds<Pixels>,
}

struct HeaderRec {
    id: String,
    title: String,
    seq: u64,
}

struct Driver {
    active: bool,
    id_a: String,
    id_b: String,
    appearance_label: &'static str,
    forced_dark: Option<bool>,
    stage: Stage,
    phase: Phase,
    deadline: Instant,
    start_role: Option<ClickRole>,
    target_role: ClickRole,
    full_verify: bool,
    header_seq_at_up: u64,
    draws: u64,
    ups_posted: u64,
    core_passed: bool,
    rows: BTreeMap<String, RowRec>,
    header: Option<HeaderRec>,
    seq: u64,
    last_hit_class: String,
    last_ns_x: f64,
    last_ns_y: f64,
    last_gpui_x: f32,
    last_gpui_y: f32,
    last_window_number: i64,
    hold_scheduled: bool,
    last_down_role: Option<ClickRole>,
    down_receipt_seq: u64,
    await_down_role: Option<ClickRole>,
    await_down_seq: u64,
}

impl Driver {
    fn inactive() -> Self {
        Self {
            active: false,
            id_a: String::new(),
            id_b: String::new(),
            appearance_label: "system",
            forced_dark: None,
            stage: Stage::Done,
            phase: Phase::ToOther,
            deadline: Instant::now(),
            start_role: None,
            target_role: ClickRole::A,
            full_verify: true,
            header_seq_at_up: 0,
            draws: 0,
            ups_posted: 0,
            core_passed: false,
            rows: BTreeMap::new(),
            header: None,
            seq: 0,
            last_hit_class: "<none>".to_string(),
            last_ns_x: 0.0,
            last_ns_y: 0.0,
            last_gpui_x: 0.0,
            last_gpui_y: 0.0,
            last_window_number: 0,
            hold_scheduled: false,
            last_down_role: None,
            down_receipt_seq: 0,
            await_down_role: None,
            await_down_seq: 0,
        }
    }

    fn new(id_a: String, id_b: String, forced_dark: Option<bool>) -> Self {
        let mut driver = Self::inactive();
        driver.active = true;
        driver.id_a = id_a;
        driver.id_b = id_b;
        driver.appearance_label = match forced_dark {
            Some(true) => "dark",
            Some(false) => "light",
            None => "system",
        };
        driver.forced_dark = forced_dark;
        driver.stage = Stage::WaitStart;
        driver.deadline = Instant::now() + Duration::from_secs(WAIT_START_SECS);
        driver
    }

    fn enter(&mut self, stage: Stage, secs: u64) {
        self.stage = stage;
        self.deadline = Instant::now() + Duration::from_secs(secs);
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

/// Plain-data copy of the driver fields the root needs per step, so
/// no store borrow is held across root/transcript reads.
struct DriverView {
    active: bool,
    stage: Stage,
    phase: Phase,
    deadline: Instant,
    start_role: Option<ClickRole>,
    target_role: ClickRole,
    full_verify: bool,
    header_seq_at_up: u64,
    id_a: String,
    id_b: String,
    appearance_label: &'static str,
    forced_dark: Option<bool>,
    draws: u64,
    ups_posted: u64,
    core_passed: bool,
    last_hit_class: String,
    last_ns_x: f64,
    last_ns_y: f64,
    last_gpui_x: f32,
    last_gpui_y: f32,
    last_window_number: i64,
    hold_scheduled: bool,
    last_down_role: Option<ClickRole>,
    down_receipt_seq: u64,
    await_down_role: Option<ClickRole>,
    await_down_seq: u64,
}

impl DriverView {
    fn id_of(&self, role: ClickRole) -> &str {
        match role {
            ClickRole::A => &self.id_a,
            ClickRole::B => &self.id_b,
        }
    }

    fn role_of(&self, id: &str) -> Option<ClickRole> {
        if id == self.id_a {
            Some(ClickRole::A)
        } else if id == self.id_b {
            Some(ClickRole::B)
        } else {
            None
        }
    }
}

fn driver_view() -> DriverView {
    with_driver(|d| DriverView {
        active: d.active,
        stage: d.stage,
        phase: d.phase,
        deadline: d.deadline,
        start_role: d.start_role,
        target_role: d.target_role,
        full_verify: d.full_verify,
        header_seq_at_up: d.header_seq_at_up,
        id_a: d.id_a.clone(),
        id_b: d.id_b.clone(),
        appearance_label: d.appearance_label,
        forced_dark: d.forced_dark,
        draws: d.draws,
        ups_posted: d.ups_posted,
        core_passed: d.core_passed,
        last_hit_class: d.last_hit_class.clone(),
        last_ns_x: d.last_ns_x,
        last_ns_y: d.last_ns_y,
        last_gpui_x: d.last_gpui_x,
        last_gpui_y: d.last_gpui_y,
        last_window_number: d.last_window_number,
        hold_scheduled: d.hold_scheduled,
        last_down_role: d.last_down_role,
        down_receipt_seq: d.down_receipt_seq,
        await_down_role: d.await_down_role,
        await_down_seq: d.await_down_seq,
    })
}

/// Called by `poc.rs` from the row canvas prepaint with the row's
/// painted bounds. Stored only while click mode is active.
pub fn record_row(id: &str, title: &str, bounds: Bounds<Pixels>) {
    with_driver(|d| {
        if !d.active {
            return;
        }
        d.seq += 1;
        d.rows.insert(
            id.to_string(),
            RowRec {
                title: title.to_string(),
                bounds,
            },
        );
    });
    with_tree(|t| {
        if !t.active {
            return;
        }
        t.seq += 1;
        t.rows.insert(
            id.to_string(),
            TreeRowRec {
                title: title.to_string(),
                bounds,
                seq: t.seq,
            },
        );
    });
    // Actions driver (`--poc-tree-smoke` + SPIKE_ACTIONS=1) reuses
    // these same row receipts; inert while its store is inactive.
    super::actions::record_row(id, title, bounds);
    // Sidebar proof (`--poc-sidebar-smoke`) keeps its own paint
    // receipts here; inert while its store is inactive.
    super::sideproof::record_row(id, title, bounds);
}

/// Called by `poc.rs` on every chat header render. Stored only while
/// click mode is active; the sequence number lets verification prove
/// the header *changed* after a click, not merely matches stale data.
pub fn record_header(id: &str, title: &str) {
    with_driver(|d| {
        if !d.active {
            return;
        }
        d.seq += 1;
        d.header = Some(HeaderRec {
            id: id.to_string(),
            title: title.to_string(),
            seq: d.seq,
        });
    });
    with_tree(|t| {
        if !t.active {
            return;
        }
        t.header_ctr += 1;
        t.header = Some(TreeHeaderRec {
            id: id.to_string(),
            title: title.to_string(),
            seq: t.header_ctr,
        });
    });
    super::actions::record_header(id, title);
}

/// Called by `poc.rs` from the row's real left mouse-down listener
/// (click-smoke only) with that row's stable id. Records actual
/// receipt of a press so the driver holds the matching mouse-up
/// until GPUI has delivered this down. The id is mapped to a role
/// here; neither the id nor any other row data is stored or printed.
pub fn record_mouse_down(id: &str) {
    with_driver(|d| {
        if !d.active {
            return;
        }
        let role = if id == d.id_a {
            ClickRole::A
        } else if id == d.id_b {
            ClickRole::B
        } else {
            return;
        };
        d.down_receipt_seq += 1;
        d.last_down_role = Some(role);
    });
    with_tree(|t| {
        if !t.active {
            return;
        }
        t.down_total += 1;
        *t.down_counts.entry(id.to_string()).or_insert(0) += 1;
        t.last_down_key = Some(id.to_string());
    });
    super::actions::record_row_down(id);
}

/// Static classification of a disabled row's short reason:
/// `(nonempty, genuine_offline, not_linked)`. The reason text
/// itself is never stored or printed, so it cannot leak into
/// smoke diagnostics — only these booleans survive.
fn disabled_flags(reason: &str) -> (bool, bool, bool) {
    let reason = reason.trim();
    (
        !reason.is_empty(),
        reason == "Offline",
        reason == "Not linked",
    )
}

/// Called by the POC sidebar from a disabled row's canvas prepaint
/// with the row id (the scoped key for linked rows) and its short
/// visible reason. Only the [`disabled_flags`] booleans are kept —
/// see there. Stored only while tree mode is active.
pub fn record_disabled(id: &str, reason: &str) {
    let (nonempty, offline, not_linked) = disabled_flags(reason);
    with_tree(|t| {
        if !t.active {
            return;
        }
        t.seq += 1;
        t.disabled.insert(
            id.to_string(),
            TreeDisabledRec {
                nonempty,
                offline,
                not_linked,
                seq: t.seq,
            },
        );
    });
    super::actions::record_row_disabled(id, nonempty);
}

/// This window's own `NSWindow` number, or `None` off macOS / without
/// an AppKit handle. The binary prints it at startup so the lead can
/// target this window only (e.g. `screencapture -l <number>`).
pub fn ns_window_number(window: &Window) -> Option<i64> {
    #[cfg(target_os = "macos")]
    {
        let view = mac::ns_view_ptr(window);
        (view != 0).then(|| mac::window_number_of_view(view))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        None
    }
}

pub(super) fn own_ns_view(window: &Window) -> usize {
    #[cfg(target_os = "macos")]
    {
        mac::ns_view_ptr(window)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        0
    }
}

/// Boolean/role snapshot for one verification moment. Contains no
/// ids, titles, or text — safe to print whole on failure.
struct Snapshot {
    expect: ClickRole,
    connected: bool,
    both_present: bool,
    titles_distinct: bool,
    both_unsettled: bool,
    selected_role: Option<ClickRole>,
    selected_is_expect: bool,
    header_id_match: bool,
    header_title_match: bool,
    header_changed: bool,
    transcript_match: bool,
    composer_focused: bool,
    expect_row_ready: bool,
    meta_provider_present: bool,
    meta_model_present: bool,
    meta_runtime_mode_present: bool,
    meta_interaction_mode_present: bool,
}

fn nonblank(value: &Option<String>) -> bool {
    value.as_deref().is_some_and(|s| !s.trim().is_empty())
}

impl Snapshot {
    fn meta_complete(&self) -> bool {
        self.meta_provider_present
            && self.meta_model_present
            && self.meta_runtime_mode_present
            && self.meta_interaction_mode_present
    }

    fn selected_is_start_ready(&self) -> bool {
        self.connected
            && self.both_present
            && self.titles_distinct
            && self.both_unsettled
            && self.selected_role.is_some()
            && self.header_id_match
            && self.header_title_match
            && self.transcript_match
            && self.meta_complete()
    }
}

fn flush_stdout() {
    let _ = std::io::stdout().flush();
}

/// Effective (not requested) window appearance: `(is_dark, label)`.
/// This is the platform/GPUI state the window actually rendered
/// with, independent of the `--dark`/`--light` flag that asked for it.
fn actual_appearance(window: &Window) -> (bool, &'static str) {
    match window.appearance() {
        WindowAppearance::Dark => (true, "dark"),
        WindowAppearance::VibrantDark => (true, "vibrant_dark"),
        WindowAppearance::Light => (false, "light"),
        WindowAppearance::VibrantLight => (false, "vibrant_light"),
    }
}

impl PocRoot {
    /// Arm click mode and pair live exactly like `--poc-live-smoke`
    /// (same session/UI path, no demo fallback). The origin is still
    /// checked on every `Connected` via the smoke state, and both
    /// harness thread ids plus the forced appearance come from the
    /// guarded binary entry point.
    pub fn enable_poc_click_smoke(
        &mut self,
        grant: String,
        id_a: String,
        id_b: String,
        expected_origin: String,
        forced_dark: Option<bool>,
        cx: &mut Context<Self>,
    ) {
        self.click_smoke = true;
        let mut smoke = SmokeState::new(SmokeKind::Live, Duration::from_secs(75));
        smoke.expected_origin = Some(expected_origin);
        smoke.expected_thread = Some(id_a.clone());
        self.smoke = Some(smoke);
        self.expecting_connection = true;
        self.state.mark_connecting();
        self.session.send(Command::ConnectLocal(grant));
        with_driver(|d| *d = Driver::new(id_a, id_b, forced_dark));
        self.sync_panel(cx);
        cx.notify();
    }

    /// One click-driver step (view borrowed). Returns the next event
    /// to deliver outside the borrow, or `None` to draw and retry.
    /// Fail/finish exits the process directly, like `poc_smoke_post`.
    pub fn poc_click_pre(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<PendingClick> {
        let dv = driver_view();
        if !dv.active || dv.stage == Stage::Done || dv.hold_scheduled {
            return None;
        }
        // Origin mismatch recorded by the session drain: fail at the
        // current stage without printing either origin.
        if self.smoke.as_ref().is_some_and(|s| s.failure.is_some()) {
            let expect = self.click_expect_role(&dv);
            let snap = self.click_snapshot(window, cx, &dv, expect);
            self.click_fail(dv.stage.label(), "origin_mismatch", &snap, &dv);
        }
        if self.smoke.as_ref().is_some_and(|s| s.expired()) {
            let expect = self.click_expect_role(&dv);
            let snap = self.click_snapshot(window, cx, &dv, expect);
            self.click_fail(dv.stage.label(), "timeout_overall", &snap, &dv);
        }
        if Instant::now() >= dv.deadline {
            let expect = self.click_expect_role(&dv);
            let snap = self.click_snapshot(window, cx, &dv, expect);
            self.click_fail(dv.stage.label(), "timeout_stage", &snap, &dv);
        }
        match dv.stage {
            Stage::WaitStart => self.click_wait_start(window, cx, &dv),
            Stage::ArmedDown => self.click_armed(window, cx, &dv, ClickKind::Down),
            Stage::ArmedUp => self.click_armed(window, cx, &dv, ClickKind::Up),
            Stage::UpPosted => self.click_up_posted(window, cx, &dv),
            Stage::Done => None,
        }
    }

    /// Count one driver draw. Returns true once the PASS hold is
    /// scheduled (the binary then stops stepping; a timer thread
    /// exits the process after the screenshot hold).
    pub fn poc_click_post(&mut self) -> bool {
        with_driver(|d| {
            d.draws += 1;
            d.hold_scheduled
        })
    }

    fn click_expect_role(&self, dv: &DriverView) -> ClickRole {
        match dv.stage {
            Stage::WaitStart => self
                .state
                .selected
                .as_deref()
                .and_then(|id| dv.role_of(id))
                .unwrap_or(dv.target_role),
            _ => dv.target_role,
        }
    }

    fn click_snapshot(
        &self,
        window: &Window,
        cx: &mut Context<Self>,
        dv: &DriverView,
        expect: ClickRole,
    ) -> Snapshot {
        let expect_id = dv.id_of(expect).to_string();
        let thread_a = self.state.thread_by_id(&dv.id_a);
        let thread_b = self.state.thread_by_id(&dv.id_b);
        let both_present = thread_a.is_some() && thread_b.is_some();
        let titles_distinct = both_present
            && thread_a.map(|t| t.title.as_str()) != thread_b.map(|t| t.title.as_str());
        let both_unsettled = both_present
            && thread_a.is_some_and(|t| !t.meta.settled)
            && thread_b.is_some_and(|t| !t.meta.settled);
        let selected_role = self.state.selected.as_deref().and_then(|id| dv.role_of(id));
        let header = with_driver(|d| {
            d.header
                .as_ref()
                .map(|h| (h.id.clone(), h.title.clone(), h.seq))
        });
        let expect_thread = self.state.thread_by_id(&expect_id);
        let (header_id, header_title, header_seq) = match &header {
            Some((id, title, seq)) => (id.clone(), title.clone(), *seq),
            None => (String::new(), String::new(), 0),
        };
        let selected_thread = self
            .state
            .selected
            .as_deref()
            .and_then(|id| self.state.thread_by_id(id));
        let meta_provider_present = selected_thread.is_some_and(|t| nonblank(&t.meta.provider));
        let meta_model_present = selected_thread.is_some_and(|t| nonblank(&t.meta.model));
        let meta_runtime_mode_present =
            selected_thread.is_some_and(|t| nonblank(&t.meta.runtime_mode));
        let meta_interaction_mode_present =
            selected_thread.is_some_and(|t| nonblank(&t.meta.interaction_mode));
        Snapshot {
            expect,
            connected: self.state.screen == Screen::Chat
                && self.state.source == Some(Source::Live)
                && !self.state.projects.is_empty(),
            both_present,
            titles_distinct,
            both_unsettled,
            selected_role,
            selected_is_expect: selected_role == Some(expect),
            header_id_match: header.is_some() && header_id == expect_id,
            header_title_match: expect_thread.is_some_and(|t| t.title == header_title),
            header_changed: header.is_some() && header_seq > dv.header_seq_at_up,
            transcript_match: expect_thread.is_some()
                && self
                    .transcript
                    .read(cx)
                    .rendered_matches(&expect_id, expect.needle()),
            composer_focused: self.click_composer_focused(window, cx),
            expect_row_ready: self.click_row_center(window, dv, expect).is_some(),
            meta_provider_present,
            meta_model_present,
            meta_runtime_mode_present,
            meta_interaction_mode_present,
        }
    }

    fn click_composer_focused(&self, window: &Window, cx: &mut Context<Self>) -> bool {
        self.composer.read(cx).focus_handle(cx).is_focused(window)
    }

    /// Painted center of `role`'s row as `(gpui_x, gpui_y, ns_x, ns_y)`
    /// (AppKit bottom-left), `None` until a draw has recorded a row
    /// whose title still matches shell state and whose center lies
    /// inside the viewport.
    fn click_row_center(
        &self,
        window: &Window,
        dv: &DriverView,
        role: ClickRole,
    ) -> Option<(f32, f32, f64, f64)> {
        let id = dv.id_of(role);
        let rec = with_driver(|d| d.rows.get(id).map(|r| (r.title.clone(), r.bounds)))?;
        let thread = self.state.thread_by_id(id)?;
        if rec.0 != thread.title {
            return None;
        }
        let bounds = rec.1;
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
        // GPUI top-left -> AppKit window/content bottom-left, exactly
        // GPUI's own convert_mouse_position (content height based).
        Some((gx, gy, f64::from(gx), f64::from(vh - gy)))
    }

    fn click_build_pending(
        &self,
        window: &Window,
        dv: &DriverView,
        kind: ClickKind,
    ) -> Option<PendingClick> {
        let (gx, gy, ns_x, ns_y) = self.click_row_center(window, dv, dv.target_role)?;
        let ns_view = own_ns_view(window);
        if ns_view == 0 {
            self.click_fail_bare("build_pending", "no_ns_view", dv);
        }
        Some(PendingClick {
            kind,
            role: dv.target_role,
            stage: dv.phase.pending_label(kind),
            ns_x,
            ns_y,
            gpui_x: gx,
            gpui_y: gy,
            ns_view,
            window_number: ns_window_number(window).unwrap_or(0),
        })
    }

    fn click_wait_start(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        dv: &DriverView,
    ) -> Option<PendingClick> {
        let expect = self.click_expect_role(dv);
        let snap = self.click_snapshot(window, cx, dv, expect);
        if snap.both_present && !snap.titles_distinct {
            self.click_fail("wait_start", "titles_not_distinct", &snap, dv);
        }
        if let Some(want_dark) = dv.forced_dark {
            let (actual_dark, actual_label) = actual_appearance(window);
            if actual_dark != want_dark {
                println!(
                    "poc-click-smoke: appearance_requested={} appearance_actual={}",
                    dv.appearance_label, actual_label
                );
                self.click_fail("wait_start", "appearance_mismatch", &snap, dv);
            }
        }
        if snap.selected_is_start_ready() && snap.selected_role == Some(expect) {
            if !snap.composer_focused {
                // Focus is setup, never selection: refocus and let a
                // drawn frame prove it before any click is prepared.
                self.focus_composer(window, cx);
                return None;
            }
            println!(
                "poc-click-smoke: meta phase=initial provider_present={} model_present={} runtime_mode_present={} interaction_mode_present={}",
                snap.meta_provider_present,
                snap.meta_model_present,
                snap.meta_runtime_mode_present,
                snap.meta_interaction_mode_present
            );
            flush_stdout();
            let start = expect;
            let other = start.other();
            with_driver(|d| {
                d.start_role = Some(start);
                d.target_role = other;
                d.phase = Phase::ToOther;
                d.full_verify = true;
                d.enter(Stage::ArmedDown, ARM_SECS);
            });
            let dv2 = driver_view();
            return self.click_armed(window, cx, &dv2, ClickKind::Down);
        }
        None
    }

    fn click_armed(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        dv: &DriverView,
        kind: ClickKind,
    ) -> Option<PendingClick> {
        if kind == ClickKind::Up
            && !(dv.last_down_role == dv.await_down_role
                && dv.down_receipt_seq >= dv.await_down_seq)
        {
            // Hold the release until the row listener has recorded
            // this press. FIFO queueing orders the pair, but posting
            // up before the press lands can still lose it; the stage
            // deadline fails the run if the receipt never arrives.
            return None;
        }
        if kind == ClickKind::Down && !self.click_composer_focused(window, cx) {
            // Composer must own focus before every press. Refocusing
            // is not selection; the next drawn frame re-proves it.
            if self.state.screen == Screen::Chat {
                self.focus_composer(window, cx);
            }
            return None;
        }
        let pending = self.click_build_pending(window, dv, kind)?;
        match kind {
            ClickKind::Down => {
                with_driver(|d| {
                    d.await_down_role = Some(d.target_role);
                    d.await_down_seq = d.down_receipt_seq + 1;
                    d.enter(Stage::ArmedUp, ARM_SECS);
                });
            }
            ClickKind::Up => {
                with_driver(|d| {
                    let secs = if d.full_verify {
                        UP_FULL_SECS
                    } else {
                        UP_FAST_SECS
                    };
                    d.header_seq_at_up = d.header.as_ref().map_or(0, |h| h.seq);
                    d.enter(Stage::UpPosted, secs);
                });
            }
        }
        Some(pending)
    }

    fn click_advance(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        phase: Phase,
        target: ClickRole,
        full_verify: bool,
    ) -> Option<PendingClick> {
        with_driver(|d| {
            d.phase = phase;
            d.target_role = target;
            d.full_verify = full_verify;
            d.enter(Stage::ArmedDown, ARM_SECS);
        });
        let dv = driver_view();
        self.click_armed(window, cx, &dv, ClickKind::Down)
    }

    fn click_up_posted(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        dv: &DriverView,
    ) -> Option<PendingClick> {
        let snap = self.click_snapshot(window, cx, dv, dv.target_role);
        if !snap.selected_is_expect
            || !snap.header_id_match
            || !snap.header_title_match
            || !snap.header_changed
        {
            return None;
        }
        if !dv.full_verify {
            // Fast arm: header+selection already switched; click back
            // without waiting for the other transcript to render.
            let start = dv.start_role.unwrap_or(dv.target_role.other());
            println!(
                "poc-click-smoke: verified phase={}",
                Phase::FastToOther.label()
            );
            flush_stdout();
            return self.click_advance(window, cx, Phase::FastBack, start, true);
        }
        if !snap.transcript_match {
            return None;
        }
        if !snap.meta_complete() {
            return None;
        }
        if !snap.composer_focused {
            self.focus_composer(window, cx);
            return None;
        }
        let start = dv.start_role.unwrap_or(dv.target_role.other());
        let other = start.other();
        match dv.phase {
            Phase::ToOther => {
                println!("poc-click-smoke: verified phase=to_other");
                println!(
                    "poc-click-smoke: meta phase=to_other provider_present={} model_present={} runtime_mode_present={} interaction_mode_present={}",
                    snap.meta_provider_present,
                    snap.meta_model_present,
                    snap.meta_runtime_mode_present,
                    snap.meta_interaction_mode_present
                );
                flush_stdout();
                self.click_advance(window, cx, Phase::BackToStart, start, true)
            }
            Phase::BackToStart => {
                println!("poc-click-smoke: verified phase=back_to_start");
                println!(
                    "poc-click-smoke: meta phase=back_to_start provider_present={} model_present={} runtime_mode_present={} interaction_mode_present={}",
                    snap.meta_provider_present,
                    snap.meta_model_present,
                    snap.meta_runtime_mode_present,
                    snap.meta_interaction_mode_present
                );
                println!("poc-click-smoke: core=start-other-start");
                flush_stdout();
                with_driver(|d| d.core_passed = true);
                self.click_advance(window, cx, Phase::FastToOther, other, false)
            }
            Phase::FastBack => {
                println!("poc-click-smoke: verified phase=fast_back");
                println!(
                    "poc-click-smoke: meta phase=fast_back provider_present={} model_present={} runtime_mode_present={} interaction_mode_present={}",
                    snap.meta_provider_present,
                    snap.meta_model_present,
                    snap.meta_runtime_mode_present,
                    snap.meta_interaction_mode_present
                );
                flush_stdout();
                self.click_finish(window, &driver_view());
                None
            }
            Phase::FastToOther => {
                // Unreachable by construction (that phase is
                // header-only); treat a full match as its verify.
                self.click_advance(window, cx, Phase::FastBack, start, true)
            }
        }
    }

    fn click_finish(&self, window: &Window, dv: &DriverView) {
        let (actual_dark, actual_label) = actual_appearance(window);
        if let Some(want_dark) = dv.forced_dark {
            if actual_dark != want_dark {
                println!("poc-click-smoke: FAIL stage=appearance reason=appearance_mismatch");
                println!(
                    "poc-click-smoke: appearance_requested={} appearance_actual={}",
                    dv.appearance_label, actual_label
                );
                flush_stdout();
                std::process::exit(2);
            }
        }
        let window_number = if dv.last_window_number != 0 {
            dv.last_window_number
        } else {
            ns_window_number(window).unwrap_or(0)
        };
        println!("poc-click-smoke: window_number={window_number}");
        println!("poc-click-smoke: PASS");
        println!(
            "poc-click-smoke: start_role={}",
            dv.start_role.map_or("<none>", |r| r.label())
        );
        println!("poc-click-smoke: arms=start-other-start+fast");
        println!("poc-click-smoke: mouse_pairs_posted={}", dv.ups_posted);
        println!(
            "poc-click-smoke: mouse_downs_received={}",
            dv.down_receipt_seq
        );
        println!("poc-click-smoke: core_passed={}", dv.core_passed);
        println!(
            "poc-click-smoke: appearance_requested={}",
            dv.appearance_label
        );
        println!("poc-click-smoke: appearance_actual={actual_label}");
        println!("poc-click-smoke: draws={}", dv.draws);
        println!("poc-click-smoke: hit_class={}", dv.last_hit_class);
        flush_stdout();
        with_driver(|d| {
            d.hold_scheduled = true;
            d.stage = Stage::Done;
        });
        // Hold the final frame ~3s so the lead can capture this exact
        // window (`screencapture -l <window_number> -x`). We never
        // capture anything ourselves.
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_secs(HOLD_SECS));
            flush_stdout();
            std::process::exit(0);
        });
    }

    fn click_fail_bare(&self, stage: &str, reason: &str, dv: &DriverView) -> ! {
        println!("poc-click-smoke: FAIL stage={stage} reason={reason}");
        println!(
            "poc-click-smoke: phase={} stage_state={} start_role={} target_role={}",
            dv.phase.label(),
            dv.stage.label(),
            dv.start_role.map_or("<none>", |r| r.label()),
            dv.target_role.label()
        );
        println!(
            "poc-click-smoke: hit_class={} point_ns_x={:.1} point_ns_y={:.1} point_gpui_x={:.1} point_gpui_y={:.1} window_number={} draws={} mouse_pairs_posted={} mouse_downs_received={}",
            dv.last_hit_class,
            dv.last_ns_x,
            dv.last_ns_y,
            dv.last_gpui_x,
            dv.last_gpui_y,
            dv.last_window_number,
            dv.draws,
            dv.ups_posted,
            dv.down_receipt_seq
        );
        flush_stdout();
        std::process::exit(2);
    }

    fn click_fail(&self, stage: &str, reason: &str, snap: &Snapshot, dv: &DriverView) -> ! {
        println!("poc-click-smoke: FAIL stage={stage} reason={reason}");
        println!(
            "poc-click-smoke: phase={} stage_state={} start_role={} target_role={} expect_role={}",
            dv.phase.label(),
            dv.stage.label(),
            dv.start_role.map_or("<none>", |r| r.label()),
            dv.target_role.label(),
            snap.expect.label()
        );
        println!(
            "poc-click-smoke: connected={} both_present={} titles_distinct={} both_unsettled={} selected_known={} selected_is_expect={}",
            snap.connected,
            snap.both_present,
            snap.titles_distinct,
            snap.both_unsettled,
            snap.selected_role.is_some(),
            snap.selected_is_expect
        );
        println!(
            "poc-click-smoke: header_id_match={} header_title_match={} header_changed={} transcript_match={} composer_focused={} expect_row_ready={}",
            snap.header_id_match,
            snap.header_title_match,
            snap.header_changed,
            snap.transcript_match,
            snap.composer_focused,
            snap.expect_row_ready
        );
        println!(
            "poc-click-smoke: meta_provider_present={} meta_model_present={} meta_runtime_mode_present={} meta_interaction_mode_present={}",
            snap.meta_provider_present,
            snap.meta_model_present,
            snap.meta_runtime_mode_present,
            snap.meta_interaction_mode_present
        );
        println!(
            "poc-click-smoke: hit_class={} point_ns_x={:.1} point_ns_y={:.1} point_gpui_x={:.1} point_gpui_y={:.1} window_number={} draws={} mouse_pairs_posted={} mouse_downs_received={}",
            dv.last_hit_class,
            dv.last_ns_x,
            dv.last_ns_y,
            dv.last_gpui_x,
            dv.last_gpui_y,
            dv.last_window_number,
            dv.draws,
            dv.ups_posted,
            dv.down_receipt_seq
        );
        flush_stdout();
        std::process::exit(2);
    }
}

static EVENT_NUMBER: AtomicUsize = AtomicUsize::new(1);

/// Deliver one prepared event with no GPUI borrow held (the calling
/// driver loop runs this after `poc_click_pre`'s update returned, on
/// GPUI's foreground/main executor). Hit-tests the content view first
/// and refuses to post unless the hit view is GPUI's own host view —
/// never a native text/scroll/composer view covering the row. The
/// event itself is queued FIFO with `postEvent:atStart:false` so a
/// delayed down is never overtaken by its up; AppKit delivers it for
/// real on a later platform-loop turn, outside any borrow of ours.
/// Exits nonzero with stage details on any failure.
pub fn deliver_pending_click(pending: &PendingClick) {
    #[cfg(target_os = "macos")]
    {
        mac::deliver(pending);
    }
    #[cfg(not(target_os = "macos"))]
    {
        deliver_fail(pending, "unsupported_platform", "<none>", 0);
    }
}

fn note_delivery(pending: &PendingClick, hit_class: &str, window_number: i64) {
    with_driver(|d| {
        d.last_hit_class = hit_class.to_string();
        d.last_ns_x = pending.ns_x;
        d.last_ns_y = pending.ns_y;
        d.last_gpui_x = pending.gpui_x;
        d.last_gpui_y = pending.gpui_y;
        d.last_window_number = window_number;
        if pending.kind == ClickKind::Up {
            d.ups_posted += 1;
        }
    });
}

fn deliver_fail(pending: &PendingClick, reason: &str, hit_class: &str, window_number: i64) -> ! {
    println!(
        "poc-click-smoke: FAIL stage={} reason={} kind={} role={}",
        pending.stage,
        reason,
        pending.kind.label(),
        pending.role.label()
    );
    println!(
        "poc-click-smoke: hit_class={} point_ns_x={:.1} point_ns_y={:.1} point_gpui_x={:.1} point_gpui_y={:.1} window_number={}",
        hit_class, pending.ns_x, pending.ns_y, pending.gpui_x, pending.gpui_y, window_number
    );
    flush_stdout();
    std::process::exit(2);
}

/// Tree-mode delivery failure. Same safe fields as the click driver:
/// static stage/target labels, hit class, point coordinates, and the
/// window number only.
fn tree_deliver_fail(
    pending: &TreePendingClick,
    reason: &str,
    hit_class: &str,
    window_number: i64,
) -> ! {
    println!(
        "poc-tree-smoke: FAIL stage={} reason={} kind={} target={}",
        pending.stage,
        reason,
        pending.kind.label(),
        pending.target_label
    );
    println!(
        "poc-tree-smoke: hit_class={} point_ns_x={:.1} point_ns_y={:.1} point_gpui_x={:.1} point_gpui_y={:.1} window_number={}",
        hit_class, pending.ns_x, pending.ns_y, pending.gpui_x, pending.gpui_y, window_number
    );
    flush_stdout();
    std::process::exit(2);
}

fn note_tree_delivery(pending: &TreePendingClick, hit_class: &str, window_number: i64) {
    with_tree(|t| {
        t.last_hit_class = hit_class.to_string();
        t.last_ns_x = pending.ns_x;
        t.last_ns_y = pending.ns_y;
        t.last_gpui_x = pending.gpui_x;
        t.last_gpui_y = pending.gpui_y;
        t.last_window_number = window_number;
        if pending.kind == ClickKind::Up {
            t.ups_posted += 1;
        }
    });
}

/// Tree-mode counterpart of [`deliver_pending_click`]: same FIFO
/// AppKit posting, same GPUI-host hit-test refusal, tree labels.
pub fn deliver_tree_pending_click(pending: &TreePendingClick) {
    #[cfg(target_os = "macos")]
    {
        mac::deliver_tree(pending);
    }
    #[cfg(not(target_os = "macos"))]
    {
        tree_deliver_fail(pending, "unsupported_platform", "<none>", 0);
    }
}

// -- Actions smoke (`--poc-tree-smoke` + `SPIKE_ACTIONS=1`) -------------
//
// Same FIFO AppKit posting and GPUI-host hit-test refusal as the
// click/tree drivers, generalized to a dynamically identified target
// (a probe id such as `provider-2`, or a static row label). The
// driver in `poc/actions.rs` prepares these inside a view update and
// the binary delivers them after the update returns. Failure lines
// carry the static stage/target labels, hit class, point
// coordinates, and window number only.

/// One prepared actions-mode mouse event, delivered outside the view
/// borrow exactly like [`PendingClick`]. `target_label` is a probe
/// id (kind + optional option index) or a static row label — never a
/// thread id or any fixture value.
pub struct ActionPendingClick {
    pub kind: ClickKind,
    pub stage: String,
    pub target_label: String,
    pub ns_x: f64,
    pub ns_y: f64,
    pub gpui_x: f32,
    pub gpui_y: f32,
    pub ns_view: usize,
    pub window_number: i64,
}

struct ActionDeliveryRec {
    last_hit_class: String,
    last_ns_x: f64,
    last_ns_y: f64,
    last_gpui_x: f32,
    last_gpui_y: f32,
    last_window_number: i64,
    ups_posted: u64,
}

impl Default for ActionDeliveryRec {
    fn default() -> Self {
        Self {
            last_hit_class: "<none>".to_string(),
            last_ns_x: 0.0,
            last_ns_y: 0.0,
            last_gpui_x: 0.0,
            last_gpui_y: 0.0,
            last_window_number: 0,
            ups_posted: 0,
        }
    }
}

thread_local! {
    static ACTION_DELIVERY: RefCell<ActionDeliveryRec> =
        RefCell::new(ActionDeliveryRec::default());
}

fn with_action_delivery<R>(f: impl FnOnce(&mut ActionDeliveryRec) -> R) -> R {
    ACTION_DELIVERY.with(|d| {
        let mut d = d.borrow_mut();
        f(&mut d)
    })
}

/// Delivery diagnostics for the actions driver's failure lines:
/// `(hit_class, ns_x, ns_y, gpui_x, gpui_y, window_number, ups)`.
pub(super) fn action_delivery_snapshot() -> (String, f64, f64, f32, f32, i64, u64) {
    with_action_delivery(|d| {
        (
            d.last_hit_class.clone(),
            d.last_ns_x,
            d.last_ns_y,
            d.last_gpui_x,
            d.last_gpui_y,
            d.last_window_number,
            d.ups_posted,
        )
    })
}

fn note_action_delivery(pending: &ActionPendingClick, hit_class: &str, window_number: i64) {
    with_action_delivery(|d| {
        d.last_hit_class = hit_class.to_string();
        d.last_ns_x = pending.ns_x;
        d.last_ns_y = pending.ns_y;
        d.last_gpui_x = pending.gpui_x;
        d.last_gpui_y = pending.gpui_y;
        d.last_window_number = window_number;
        if pending.kind == ClickKind::Up {
            d.ups_posted += 1;
        }
    });
}

fn action_deliver_fail(
    pending: &ActionPendingClick,
    reason: &str,
    hit_class: &str,
    window_number: i64,
) -> ! {
    println!(
        "poc-actions-smoke: FAIL stage={} reason={} kind={} target={}",
        pending.stage,
        reason,
        pending.kind.label(),
        pending.target_label
    );
    println!(
        "poc-actions-smoke: hit_class={} point_ns_x={:.1} point_ns_y={:.1} point_gpui_x={:.1} point_gpui_y={:.1} window_number={}",
        hit_class, pending.ns_x, pending.ns_y, pending.gpui_x, pending.gpui_y, window_number
    );
    flush_stdout();
    std::process::exit(2);
}

/// Actions-mode counterpart of [`deliver_pending_click`].
pub fn deliver_action_pending_click(pending: &ActionPendingClick) {
    #[cfg(target_os = "macos")]
    {
        mac::deliver_action(pending);
    }
    #[cfg(not(target_os = "macos"))]
    {
        action_deliver_fail(pending, "unsupported_platform", "<none>", 0);
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::{
        action_deliver_fail, deliver_fail, note_action_delivery, note_delivery, note_tree_delivery,
        tree_deliver_fail, ActionPendingClick, ClickKind, PendingClick, TreePendingClick,
    };
    use gpui::Window;
    use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};
    use objc2_core_foundation::CGPoint;

    pub fn ns_view_ptr(window: &Window) -> usize {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        let Ok(handle) = <Window as HasWindowHandle>::window_handle(window) else {
            return 0;
        };
        match handle.as_raw() {
            RawWindowHandle::AppKit(appkit) => appkit.ns_view.as_ptr() as usize,
            _ => 0,
        }
    }

    pub fn window_number_of_view(view: usize) -> i64 {
        if view == 0 {
            return 0;
        }
        unsafe {
            let obj: &AnyObject = &*(view as *mut AnyObject);
            let window: *mut AnyObject = msg_send![obj, window];
            if window.is_null() {
                0
            } else {
                msg_send![window, windowNumber]
            }
        }
    }

    pub fn deliver(pending: &PendingClick) {
        deliver_at(
            pending.kind,
            pending.stage,
            pending.role.label(),
            pending.ns_x,
            pending.ns_y,
            pending.ns_view,
            pending.window_number,
            &|reason, hit, wn| deliver_fail(pending, reason, hit, wn),
            &|hit, wn| note_delivery(pending, hit, wn),
        );
    }

    pub fn deliver_tree(pending: &TreePendingClick) {
        deliver_at(
            pending.kind,
            pending.stage,
            pending.target_label,
            pending.ns_x,
            pending.ns_y,
            pending.ns_view,
            pending.window_number,
            &|reason, hit, wn| tree_deliver_fail(pending, reason, hit, wn),
            &|hit, wn| note_tree_delivery(pending, hit, wn),
        );
    }

    pub fn deliver_action(pending: &ActionPendingClick) {
        deliver_at(
            pending.kind,
            &pending.stage,
            &pending.target_label,
            pending.ns_x,
            pending.ns_y,
            pending.ns_view,
            pending.window_number,
            &|reason, hit, wn| action_deliver_fail(pending, reason, hit, wn),
            &|hit, wn| note_action_delivery(pending, hit, wn),
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn deliver_at(
        kind: ClickKind,
        _stage: &str,
        _tag: &str,
        ns_x: f64,
        ns_y: f64,
        ns_view: usize,
        wanted_window_number: i64,
        fail: &dyn Fn(&str, &str, i64) -> !,
        note: &dyn Fn(&str, i64),
    ) {
        unsafe {
            if ns_view == 0 {
                fail("no_ns_view", "<none>", wanted_window_number);
            }
            let view: &AnyObject = &*(ns_view as *mut AnyObject);
            let window: *mut AnyObject = msg_send![view, window];
            if window.is_null() {
                fail("no_window", "<none>", wanted_window_number);
            }
            let window_number: i64 = msg_send![window, windowNumber];
            // Own window only: make it key so AppKit routes the press
            // normally. Never touches any other window.
            let _: () = msg_send![window, makeKeyWindow];

            // Content-view hit test at the painted center. The
            // GPUIView's superview is the NSWindow content view;
            // native transcript/composer views are its siblings. A
            // GPUI-host hit (GPUIView itself) proves no native
            // text/scroll view covers the row point.
            let content_view: *mut AnyObject = msg_send![view, superview];
            let hit_host: *mut AnyObject = if content_view.is_null() {
                ns_view as *mut AnyObject
            } else {
                content_view
            };
            let point = CGPoint::new(ns_x, ns_y);
            let hit: *mut AnyObject = msg_send![hit_host, hitTest: point];
            let hit_class = if hit.is_null() {
                "<null>".to_string()
            } else {
                (*hit)
                    .class()
                    .name()
                    .to_str()
                    .unwrap_or("<bad-class>")
                    .to_string()
            };
            if hit_class != "GPUIView" {
                fail("hit_not_gpui_host", &hit_class, window_number);
            }
            note(&hit_class, window_number);

            let date: Retained<AnyObject> = msg_send![class!(NSDate), date];
            let timestamp: f64 = msg_send![&*date, timeIntervalSinceReferenceDate];
            let event_number =
                super::EVENT_NUMBER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            // `pressure:` is an ObjC `float` ('f'), not `double`:
            // passing f64 panics in msg_send signature checking.
            let (event_type, pressure) = match kind {
                ClickKind::Down => (1_usize, 1.0_f32),
                ClickKind::Up => (2_usize, 0.0_f32),
            };
            let event: Retained<AnyObject> = msg_send![
                class!(NSEvent),
                mouseEventWithType: event_type,
                location: point,
                modifierFlags: 0_usize,
                timestamp: timestamp,
                windowNumber: window_number,
                context: std::ptr::null_mut::<AnyObject>(),
                eventNumber: event_number,
                clickCount: 1_usize,
                pressure: pressure
            ];
            let app: Retained<AnyObject> = msg_send![class!(NSApplication), sharedApplication];
            // Queue FIFO only: AppKit delivers this event for real
            // through the window's sendEvent: in posted order, with
            // no GPUI borrow of ours held.
            let _: () = msg_send![&*app, postEvent: &*event, atStart: false];
        }
    }
}

// -- Tree smoke (`--poc-tree-smoke`) -------------------------------------
//
// Real-mouse proof over the suite directory: same FIFO AppKit
// posting and down-receipt discipline as `--poc-click-smoke`, but
// the rows are the directory tree (coordinator, local member,
// linked member on a peer environment, Maestro) recorded by the
// sidebar under scoped keys. The driver waits for the live
// directory to carry the fixture suite, expands it only when the
// authoritative expanded flag says collapsed (suites start
// expanded, and unpainted rows prove nothing), and on the
// initially-open path proves the toggle both ways — fresh member
// rows visible, close, members hidden across drawn frames via
// the freshness cutoff, reopen — before the initial assertions.
// It then clicks each thread row in both settled-filter states,
// proves the settled member hidden then shown (and Maestro plus
// the disabled offline member in both), requires the full
// local-thread opening check including
// `Transcript::bottom_metrics` (>200pt travel, <=1pt from bottom,
// printed, never scrolled programmatically) in both states, and
// prints `TREE_STREAM_READY` the first time the linked thread is
// rendered so the harness can post a follow-up the live stream
// must deliver while this window stays open. Logs carry stage
// labels, booleans, counts, point coordinates, layout metrics,
// and the window number only — never ids, titles, needles,
// reasons, origins, or the grant.

const TREE_WAIT_START_SECS: u64 = 90;
const TREE_ARM_SECS: u64 = 15;
const TREE_UP_SECS: u64 = 60;
const TREE_ASSERT_SECS: u64 = 30;
const TREE_LAYOUT_SECS: u64 = 30;
const TREE_FOLLOWUP_SECS: u64 = 60;
const TREE_LAYOUT_MIN_TRAVEL_PT: f64 = 200.0;
const TREE_LAYOUT_MAX_BOTTOM_PT: f64 = 1.0;
/// Exact user text the harness posts on the linked peer thread
/// after `TREE_STREAM_READY`; the driver must observe it in the
/// native transcript through the live stream.
const LINKED_FOLLOWUP_TEXT: &str = "pk011-linked-followup";
/// Sidebar row id the UI records for the Show-settled toggle.
const SETTLED_TOGGLE_KEY: &str = "__settled__";

/// Harness fixture identity for `--poc-tree-smoke`, parsed from
/// `SPIKE_TREE_JSON`. Every field is a harness-owned string; none
/// of them is ever printed by the driver.
#[derive(Clone, PartialEq, Eq)]
pub struct TreeInfo {
    pub suite_id: String,
    pub coordinator_id: String,
    pub local_id: String,
    pub linked_id: String,
    pub linked_env: String,
    pub offline_id: String,
    pub offline_env: String,
    pub settled_id: String,
    pub maestro_id: String,
    pub coordinator_needle: String,
    pub local_needle: String,
    pub linked_needle: String,
    pub maestro_needle: String,
}

/// Guarded `--poc-tree-smoke` parameters (grant is never printed).
/// `actions` is the guarded PK-012 variant (`SPIKE_ACTIONS=1`): the
/// actions driver in `poc/actions.rs` runs instead of the tree
/// steps; unset, the PK-011 tree proof is unchanged. `effort` is
/// the guarded effort variant (`SPIKE_EFFORT=1`, only ever set
/// together with `actions`): the create steps then pick the
/// `gpuiReplay` provider and a mandatory `high` effort instead of
/// the plain Replay picks.
#[derive(Clone)]
pub struct TreeSmokeParams {
    pub grant: String,
    pub origin: String,
    pub environment_id: String,
    pub info: TreeInfo,
    pub forced_dark: Option<bool>,
    pub actions: bool,
    pub effort: bool,
}

impl std::fmt::Debug for TreeSmokeParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TreeSmokeParams")
            .field("origin", &self.origin)
            .field("environment_id", &self.environment_id)
            .field("grant", &"<redacted>")
            .field("forced_dark", &self.forced_dark)
            .field("actions", &self.actions)
            .field("effort", &self.effort)
            .finish()
    }
}

/// Parse and validate `SPIKE_TREE_JSON` against the primary
/// environment (`SPIKE_ENVIRONMENT_ID`) and the local member id
/// (`SPIKE_THREAD_ID`). Every refusal is a fixed safe string: no
/// fixture value (id, env, or needle) ever appears in it.
pub fn parse_tree_info(raw: &str, primary_env: &str, thread_id: &str) -> Result<TreeInfo, String> {
    let invalid = "SPIKE_TREE_JSON is not valid JSON".to_string();
    let value: serde_json::Value = serde_json::from_str(raw).map_err(|_| invalid.clone())?;
    if !value.is_object() {
        return Err(invalid);
    }
    let field_error = "SPIKE_TREE_JSON field is missing, empty, or not a string".to_string();
    let req = |key: &str| -> Result<String, String> {
        value
            .get(key)
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .ok_or_else(|| field_error.clone())
    };
    let info = TreeInfo {
        suite_id: req("suiteId")?,
        coordinator_id: req("coordinatorId")?,
        local_id: req("localId")?,
        linked_id: req("linkedId")?,
        linked_env: req("linkedEnv")?,
        offline_id: req("offlineId")?,
        offline_env: req("offlineEnv")?,
        settled_id: req("settledId")?,
        maestro_id: req("maestroId")?,
        coordinator_needle: req("coordinatorNeedle")?,
        local_needle: req("localNeedle")?,
        linked_needle: req("linkedNeedle")?,
        maestro_needle: req("maestroNeedle")?,
    };
    if info.local_id != thread_id {
        return Err("SPIKE_TREE_JSON localId does not match SPIKE_THREAD_ID".to_string());
    }
    if info.linked_env == primary_env {
        return Err("SPIKE_TREE_JSON linkedEnv must differ from SPIKE_ENVIRONMENT_ID".to_string());
    }
    if info.offline_env == primary_env {
        return Err("SPIKE_TREE_JSON offlineEnv must differ from SPIKE_ENVIRONMENT_ID".to_string());
    }
    fn all_distinct(values: &[&str]) -> bool {
        let mut sorted: Vec<&str> = values.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        sorted.len() == values.len()
    }
    if !all_distinct(&[
        info.coordinator_needle.as_str(),
        info.local_needle.as_str(),
        info.linked_needle.as_str(),
        info.maestro_needle.as_str(),
    ]) {
        return Err("SPIKE_TREE_JSON needles must be distinct".to_string());
    }
    let thread_ids = [
        info.coordinator_id.as_str(),
        info.local_id.as_str(),
        info.linked_id.as_str(),
        info.offline_id.as_str(),
        info.settled_id.as_str(),
        info.maestro_id.as_str(),
    ];
    if !all_distinct(&thread_ids) {
        return Err("SPIKE_TREE_JSON thread ids must be distinct".to_string());
    }
    // Reserved smoke-row keys and NUL-prefixed spoofed linked keys
    // can never be fixture ids.
    let reserved =
        |id: &str| id.starts_with('\0') || id == SETTLED_TOGGLE_KEY || id.starts_with("__expand__");
    if reserved(&info.suite_id)
        || thread_ids.iter().any(|id| reserved(id))
        || info.linked_env.contains('\0')
        || info.offline_env.contains('\0')
    {
        return Err("SPIKE_TREE_JSON ids must not use reserved smoke keys".to_string());
    }
    Ok(info)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TreeTarget {
    Coordinator,
    Local,
    Linked,
    Maestro,
    SettledToggle,
    ExpandSuite,
}

impl TreeTarget {
    fn label(self) -> &'static str {
        match self {
            TreeTarget::Coordinator => "coordinator",
            TreeTarget::Local => "local",
            TreeTarget::Linked => "linked",
            TreeTarget::Maestro => "maestro",
            TreeTarget::SettledToggle => "settled_toggle",
            TreeTarget::ExpandSuite => "suite_expand",
        }
    }

    fn pending_label(self, kind: ClickKind) -> &'static str {
        match (self, kind) {
            (TreeTarget::Coordinator, ClickKind::Down) => "coordinator_down",
            (TreeTarget::Coordinator, ClickKind::Up) => "coordinator_up",
            (TreeTarget::Local, ClickKind::Down) => "local_down",
            (TreeTarget::Local, ClickKind::Up) => "local_up",
            (TreeTarget::Linked, ClickKind::Down) => "linked_down",
            (TreeTarget::Linked, ClickKind::Up) => "linked_up",
            (TreeTarget::Maestro, ClickKind::Down) => "maestro_down",
            (TreeTarget::Maestro, ClickKind::Up) => "maestro_up",
            (TreeTarget::SettledToggle, ClickKind::Down) => "settled_toggle_down",
            (TreeTarget::SettledToggle, ClickKind::Up) => "settled_toggle_up",
            (TreeTarget::ExpandSuite, ClickKind::Down) => "expand_down",
            (TreeTarget::ExpandSuite, ClickKind::Up) => "expand_up",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TreeStep {
    ExpandIfNeeded,
    SuiteClose,
    SuiteAssertHidden,
    SuiteReopen,
    AssertInitial,
    ClickCoordinator1,
    ClickLocal1,
    ClickLinked1,
    FollowupWait,
    ClickMaestro1,
    ToggleOn,
    AssertShown,
    ClickCoordinator2,
    ClickLocal2,
    ClickLinked2,
    ClickMaestro2,
    ToggleOff,
    AssertHiddenAgain,
}

impl TreeStep {
    fn label(self) -> &'static str {
        match self {
            TreeStep::ExpandIfNeeded => "expand_if_needed",
            TreeStep::SuiteClose => "suite_close",
            TreeStep::SuiteAssertHidden => "suite_assert_hidden",
            TreeStep::SuiteReopen => "suite_reopen",
            TreeStep::AssertInitial => "assert_initial",
            TreeStep::ClickCoordinator1 => "coordinator_initial",
            TreeStep::ClickLocal1 => "local_initial",
            TreeStep::ClickLinked1 => "linked_initial",
            TreeStep::FollowupWait => "linked_followup",
            TreeStep::ClickMaestro1 => "maestro_initial",
            TreeStep::ToggleOn => "settled_on",
            TreeStep::AssertShown => "assert_shown",
            TreeStep::ClickCoordinator2 => "coordinator_flipped",
            TreeStep::ClickLocal2 => "local_flipped",
            TreeStep::ClickLinked2 => "linked_flipped",
            TreeStep::ClickMaestro2 => "maestro_flipped",
            TreeStep::ToggleOff => "settled_off",
            TreeStep::AssertHiddenAgain => "assert_hidden_again",
        }
    }

    fn target(self) -> Option<TreeTarget> {
        match self {
            TreeStep::ExpandIfNeeded | TreeStep::SuiteClose | TreeStep::SuiteReopen => {
                Some(TreeTarget::ExpandSuite)
            }
            TreeStep::ClickCoordinator1 | TreeStep::ClickCoordinator2 => {
                Some(TreeTarget::Coordinator)
            }
            TreeStep::ClickLocal1 | TreeStep::ClickLocal2 => Some(TreeTarget::Local),
            TreeStep::ClickLinked1 | TreeStep::ClickLinked2 => Some(TreeTarget::Linked),
            TreeStep::ClickMaestro1 | TreeStep::ClickMaestro2 => Some(TreeTarget::Maestro),
            TreeStep::ToggleOn | TreeStep::ToggleOff => Some(TreeTarget::SettledToggle),
            TreeStep::SuiteAssertHidden
            | TreeStep::AssertInitial
            | TreeStep::FollowupWait
            | TreeStep::AssertShown
            | TreeStep::AssertHiddenAgain => None,
        }
    }
}

/// A suite-toggle press is only ever built when the authoritative
/// expanded flag already matches the direction the step needs:
/// close presses while expanded, expand/reopen presses while
/// collapsed. Rows merely not having painted yet (the startup
/// race that collapsed an already-open suite) never decide
/// direction, and neither does a stale frame.
fn suite_toggle_precondition(step: TreeStep, expanded: bool) -> bool {
    match step {
        TreeStep::SuiteClose => expanded,
        TreeStep::ExpandIfNeeded | TreeStep::SuiteReopen => !expanded,
        _ => true,
    }
}

/// Settled-toggle presses likewise require the observed flag to be
/// the opposite of the wanted end state, so `__settled__` is never
/// clicked on an assumption about its starting direction.
fn settled_toggle_precondition(step: TreeStep, show_settled: bool) -> bool {
    match step {
        TreeStep::ToggleOn => !show_settled,
        TreeStep::ToggleOff => show_settled,
        _ => true,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TreeStage {
    Waiting,
    ArmedDown,
    ArmedUp,
    UpPosted,
    LayoutWait,
    Done,
}

impl TreeStage {
    fn label(self) -> &'static str {
        match self {
            TreeStage::Waiting => "waiting",
            TreeStage::ArmedDown => "armed_down",
            TreeStage::ArmedUp => "armed_up",
            TreeStage::UpPosted => "wait_target",
            TreeStage::LayoutWait => "wait_layout",
            TreeStage::Done => "done",
        }
    }
}

/// Driver configuration: the fixture plus the primary environment
/// the scoped keys are computed against.
#[derive(Clone)]
struct TreeCfg {
    info: TreeInfo,
    primary_env: String,
    forced_dark: Option<bool>,
    appearance_label: &'static str,
}

impl TreeCfg {
    fn key_of(&self, target: TreeTarget) -> String {
        let primary = self.primary_env.as_str();
        match target {
            TreeTarget::Coordinator => tree::scoped(primary, primary, &self.info.coordinator_id),
            TreeTarget::Local => self.info.local_id.clone(),
            TreeTarget::Linked => {
                tree::scoped(primary, &self.info.linked_env, &self.info.linked_id)
            }
            TreeTarget::Maestro => self.info.maestro_id.clone(),
            TreeTarget::SettledToggle => SETTLED_TOGGLE_KEY.to_string(),
            TreeTarget::ExpandSuite => format!("__expand__{}", self.info.suite_id),
        }
    }

    fn needle_of(&self, target: TreeTarget) -> Option<&str> {
        match target {
            TreeTarget::Coordinator => Some(self.info.coordinator_needle.as_str()),
            TreeTarget::Local => Some(self.info.local_needle.as_str()),
            TreeTarget::Linked => Some(self.info.linked_needle.as_str()),
            TreeTarget::Maestro => Some(self.info.maestro_needle.as_str()),
            TreeTarget::SettledToggle | TreeTarget::ExpandSuite => None,
        }
    }

    /// Row keys the settled member may be recorded under: its raw
    /// local id, or its linked scoped key when it lives on the
    /// linked peer (the fixture carries no settled environment, so
    /// both spellings are accepted for visibility only).
    fn settled_candidates(&self) -> [String; 2] {
        [
            self.info.settled_id.clone(),
            tree::scoped(
                &self.primary_env,
                &self.info.linked_env,
                &self.info.settled_id,
            ),
        ]
    }

    fn offline_candidates(&self) -> [String; 2] {
        [
            tree::scoped(
                &self.primary_env,
                &self.info.offline_env,
                &self.info.offline_id,
            ),
            self.info.offline_id.clone(),
        ]
    }
}

/// One prepared tree-mode mouse event, delivered outside the view
/// borrow exactly like [`PendingClick`].
pub struct TreePendingClick {
    pub kind: ClickKind,
    pub stage: &'static str,
    pub target_label: &'static str,
    pub ns_x: f64,
    pub ns_y: f64,
    pub gpui_x: f32,
    pub gpui_y: f32,
    pub ns_view: usize,
    pub window_number: i64,
}

struct TreeRowRec {
    title: String,
    bounds: Bounds<Pixels>,
    seq: u64,
}

struct TreeHeaderRec {
    id: String,
    title: String,
    seq: u64,
}

struct TreeDisabledRec {
    nonempty: bool,
    /// The recorded reason was the genuine `Offline` text.
    offline: bool,
    /// The recorded reason was `Not linked` (no peer entry yet).
    not_linked: bool,
    seq: u64,
}

struct TreeDriver {
    active: bool,
    cfg: Option<TreeCfg>,
    step: TreeStep,
    stage: TreeStage,
    deadline: Instant,
    seq: u64,
    fresh_cutoff: u64,
    seq_at_pre: u64,
    rows: std::collections::BTreeMap<String, TreeRowRec>,
    header: Option<TreeHeaderRec>,
    header_ctr: u64,
    disabled: std::collections::BTreeMap<String, TreeDisabledRec>,
    down_counts: std::collections::BTreeMap<String, u64>,
    down_total: u64,
    last_down_key: Option<String>,
    await_down_key: String,
    await_down_expected: u64,
    header_seq_at_up: u64,
    stream_ready_printed: bool,
    settled_absent_streak: u64,
    suite_hidden_streak: u64,
    last_metrics: Option<(f64, f64)>,
    draws: u64,
    ups_posted: u64,
    hold_scheduled: bool,
    last_hit_class: String,
    last_ns_x: f64,
    last_ns_y: f64,
    last_gpui_x: f32,
    last_gpui_y: f32,
    last_window_number: i64,
}

impl TreeDriver {
    fn inactive() -> Self {
        Self {
            active: false,
            cfg: None,
            step: TreeStep::ExpandIfNeeded,
            stage: TreeStage::Done,
            deadline: Instant::now(),
            seq: 0,
            fresh_cutoff: 0,
            seq_at_pre: 0,
            rows: std::collections::BTreeMap::new(),
            header: None,
            header_ctr: 0,
            disabled: std::collections::BTreeMap::new(),
            down_counts: std::collections::BTreeMap::new(),
            down_total: 0,
            last_down_key: None,
            await_down_key: String::new(),
            await_down_expected: 0,
            header_seq_at_up: 0,
            stream_ready_printed: false,
            settled_absent_streak: 0,
            suite_hidden_streak: 0,
            last_metrics: None,
            draws: 0,
            ups_posted: 0,
            hold_scheduled: false,
            last_hit_class: "<none>".to_string(),
            last_ns_x: 0.0,
            last_ns_y: 0.0,
            last_gpui_x: 0.0,
            last_gpui_y: 0.0,
            last_window_number: 0,
        }
    }

    fn new(cfg: TreeCfg) -> Self {
        let mut driver = Self::inactive();
        driver.active = true;
        driver.cfg = Some(cfg);
        driver.step = TreeStep::ExpandIfNeeded;
        driver.stage = TreeStage::Waiting;
        driver.deadline = Instant::now() + Duration::from_secs(TREE_WAIT_START_SECS);
        driver
    }

    fn enter(&mut self, step: TreeStep, stage: TreeStage, secs: u64) {
        self.step = step;
        self.stage = stage;
        self.deadline = Instant::now() + Duration::from_secs(secs);
    }
}

thread_local! {
    static TREE_DRIVER: RefCell<TreeDriver> = RefCell::new(TreeDriver::inactive());
}

fn with_tree<R>(f: impl FnOnce(&mut TreeDriver) -> R) -> R {
    TREE_DRIVER.with(|d| {
        let mut d = d.borrow_mut();
        f(&mut d)
    })
}

/// Plain-data snapshot of the tree driver for one step, so no store
/// borrow is held across root/transcript reads.
struct TreeSnap {
    active: bool,
    cfg: Option<TreeCfg>,
    step: TreeStep,
    stage: TreeStage,
    deadline: Instant,
    fresh_cutoff: u64,
    header_seq_at_up: u64,
    await_down_key: String,
    await_down_expected: u64,
    stream_ready_printed: bool,
    last_metrics: Option<(f64, f64)>,
    down_total: u64,
    ups_posted: u64,
    draws: u64,
    hold_scheduled: bool,
    last_hit_class: String,
    last_ns_x: f64,
    last_ns_y: f64,
    last_gpui_x: f32,
    last_gpui_y: f32,
    last_window_number: i64,
}

fn tree_view() -> TreeSnap {
    with_tree(|d| TreeSnap {
        active: d.active,
        cfg: d.cfg.clone(),
        step: d.step,
        stage: d.stage,
        deadline: d.deadline,
        fresh_cutoff: d.fresh_cutoff,
        header_seq_at_up: d.header_seq_at_up,
        await_down_key: d.await_down_key.clone(),
        await_down_expected: d.await_down_expected,
        stream_ready_printed: d.stream_ready_printed,
        last_metrics: d.last_metrics,
        down_total: d.down_total,
        ups_posted: d.ups_posted,
        draws: d.draws,
        hold_scheduled: d.hold_scheduled,
        last_hit_class: d.last_hit_class.clone(),
        last_ns_x: d.last_ns_x,
        last_ns_y: d.last_ns_y,
        last_gpui_x: d.last_gpui_x,
        last_gpui_y: d.last_gpui_y,
        last_window_number: d.last_window_number,
    })
}

fn tree_set(step: TreeStep, stage: TreeStage, secs: u64) {
    with_tree(|d| d.enter(step, stage, secs));
}

fn t_row(key: &str) -> Option<(String, Bounds<Pixels>, u64)> {
    with_tree(|t| t.rows.get(key).map(|r| (r.title.clone(), r.bounds, r.seq)))
}

fn t_fresh(key: &str, cutoff: u64) -> bool {
    t_row(key).is_some_and(|(_, _, seq)| seq > cutoff)
}

fn t_any_fresh(keys: &[String], cutoff: u64) -> bool {
    keys.iter().any(|k| t_fresh(k, cutoff))
}

fn t_disabled_fresh(key: &str, cutoff: u64) -> bool {
    with_tree(|t| {
        t.disabled
            .get(key)
            .is_some_and(|r| r.nonempty && r.seq > cutoff)
    })
}

/// Whether a disabled reason matching `want` was recorded for
/// the key after the freshness cutoff.
fn t_disabled_fresh_where<F: Fn(&TreeDisabledRec) -> bool>(
    key: &str,
    cutoff: u64,
    want: F,
) -> bool {
    with_tree(|t| {
        t.disabled
            .get(key)
            .is_some_and(|r| r.seq > cutoff && want(r))
    })
}

/// Whether a non-empty disabled reason was ever recorded for the
/// key (diagnostics only; the reason text is never stored).
fn t_disabled_any(key: &str) -> bool {
    with_tree(|t| t.disabled.get(key).is_some_and(|r| r.nonempty))
}

/// Per-role row/thread presence for failure diagnostics. Booleans
/// only: ids, titles, and reasons never appear.
#[derive(Clone, Copy, Default)]
struct RoleDiag {
    present: bool,
    fresh: bool,
    thread: bool,
    title_ok: bool,
}

/// Peer-health booleans for the linked/offline fixture peers.
/// Static labels only — no peer status text, label, or env id.
#[derive(Clone, Copy, Default)]
struct PeerHealth {
    linked_present: bool,
    linked_reachable: bool,
    linked_unreachable: bool,
    offline_present: bool,
    offline_reachable: bool,
    offline_unreachable: bool,
    linked_row_fresh: bool,
    linked_disabled_fresh: bool,
    linked_enabled_fresh: bool,
    offline_row_fresh: bool,
    offline_disabled_fresh: bool,
    offline_receipt_fresh: bool,
    not_linked_receipt_fresh: bool,
    eligible: bool,
}

fn t_down_count(key: &str) -> u64 {
    with_tree(|t| t.down_counts.get(key).copied().unwrap_or(0))
}

fn t_header() -> Option<(String, String, u64)> {
    with_tree(|t| {
        t.header
            .as_ref()
            .map(|h| (h.id.clone(), h.title.clone(), h.seq))
    })
}

/// Boolean/role snapshot for one tree verification moment. Contains
/// no ids, titles, or text — safe to print whole on failure.
struct TreeDiag {
    connected: bool,
    env_match: bool,
    selected_is_expect: bool,
    header_id_match: bool,
    header_title_match: bool,
    header_changed: bool,
    transcript_match: bool,
    row_ready: bool,
    thread_error_present: bool,
    settled_fresh: bool,
    maestro_fresh: bool,
    offline_fresh: bool,
    offline_disabled: bool,
}

impl TreeDiag {
    fn thread_verified(&self) -> bool {
        self.connected
            && self.selected_is_expect
            && self.header_id_match
            && self.header_title_match
            && self.header_changed
            && self.transcript_match
    }
}

impl PocRoot {
    /// Arm tree mode and pair live exactly like the click smoke
    /// (same session/UI path, no demo fallback, no auto-resume).
    /// Row recording is enabled for the directory rows
    /// (`record_rows`) and the legacy project rows (`click_smoke`,
    /// which the Maestro section renders through) alike.
    pub fn enable_poc_tree_smoke(&mut self, params: TreeSmokeParams, cx: &mut Context<Self>) {
        self.click_smoke = true;
        self.record_rows = true;
        let mut smoke = SmokeState::new(SmokeKind::Live, Duration::from_secs(240));
        smoke.expected_origin = Some(params.origin.clone());
        smoke.expected_thread = Some(params.info.local_id.clone());
        self.smoke = Some(smoke);
        self.expecting_connection = true;
        self.state.mark_connecting();
        self.session
            .send(Command::ConnectLocal(params.grant.clone()));
        let cfg = TreeCfg {
            info: params.info.clone(),
            primary_env: params.environment_id.clone(),
            forced_dark: params.forced_dark,
            appearance_label: match params.forced_dark {
                Some(true) => "dark",
                Some(false) => "light",
                None => "system",
            },
        };
        with_tree(|t| *t = TreeDriver::new(cfg));
        self.sync_panel(cx);
        cx.notify();
    }

    fn tree_connected(&self) -> bool {
        self.state.screen == Screen::Chat
            && self.state.source == Some(Source::Live)
            && !self.state.projects.is_empty()
    }

    fn tree_row_center(
        &self,
        window: &Window,
        snap: &TreeSnap,
        cfg: &TreeCfg,
        key: &str,
    ) -> Option<(f32, f32, f64, f64)> {
        let _ = cfg;
        let (title, bounds, seq) = t_row(key)?;
        if seq <= snap.fresh_cutoff {
            return None;
        }
        match self.state.thread_by_id(key) {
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

    fn tree_diag(
        &self,
        window: &Window,
        cx: &mut Context<Self>,
        snap: &TreeSnap,
        expect_key: Option<&str>,
        needle: Option<&str>,
    ) -> TreeDiag {
        let cfg = snap.cfg.as_ref();
        let header = t_header();
        let (header_id, header_title, header_seq) = match &header {
            Some((id, title, seq)) => (id.clone(), title.clone(), *seq),
            None => (String::new(), String::new(), 0),
        };
        let header_title_match = match expect_key {
            Some(key) => {
                if header.is_none() || header_title.trim().is_empty() {
                    false
                } else if let Some(thread) = self.state.thread_by_id(key) {
                    thread.title == header_title
                } else {
                    t_row(key).is_some_and(|(row_title, _, _)| row_title == header_title)
                }
            }
            None => false,
        };
        let settled_fresh =
            cfg.is_some_and(|c| t_any_fresh(&c.settled_candidates(), snap.fresh_cutoff));
        let maestro_fresh = cfg.is_some_and(|c| t_fresh(&c.info.maestro_id, snap.fresh_cutoff));
        let offline_fresh =
            cfg.is_some_and(|c| t_any_fresh(&c.offline_candidates(), snap.fresh_cutoff));
        let offline_disabled = cfg.is_some_and(|c| {
            c.offline_candidates()
                .iter()
                .any(|k| t_disabled_fresh(k, snap.fresh_cutoff))
        });
        TreeDiag {
            connected: self.tree_connected(),
            env_match: cfg.is_some_and(|c| {
                self.state
                    .environment_id
                    .as_deref()
                    .is_some_and(|env| env == c.primary_env.as_str())
            }),
            selected_is_expect: expect_key
                .is_some_and(|key| self.state.selected.as_deref() == Some(key)),
            header_id_match: header.is_some() && expect_key.is_some_and(|key| header_id == key),
            header_title_match,
            header_changed: header.is_some() && header_seq > snap.header_seq_at_up,
            transcript_match: match (expect_key, needle) {
                (Some(key), Some(needle)) => self.transcript.read(cx).rendered_matches(key, needle),
                _ => false,
            },
            row_ready: match (expect_key, cfg) {
                (Some(key), Some(cfg)) => self.tree_row_center(window, snap, cfg, key).is_some(),
                _ => false,
            },
            thread_error_present: expect_key
                .is_some_and(|key| self.thread_errors.contains_key(key)),
            settled_fresh,
            maestro_fresh,
            offline_fresh,
            offline_disabled,
        }
    }

    fn tree_core_rows_fresh(&self, snap: &TreeSnap, cfg: &TreeCfg) -> bool {
        t_fresh(&cfg.key_of(TreeTarget::Coordinator), snap.fresh_cutoff)
            && t_fresh(&cfg.key_of(TreeTarget::Local), snap.fresh_cutoff)
            && t_fresh(&cfg.key_of(TreeTarget::Linked), snap.fresh_cutoff)
            && t_fresh(&cfg.key_of(TreeTarget::Maestro), snap.fresh_cutoff)
    }

    /// Peer health for the fixture peers. The directory can
    /// arrive before peer health: until it does, every peer row
    /// renders briefly `Not linked` and disabled, which must
    /// never count as the offline member's genuine `Offline`
    /// nor as the linked member being enabled. `eligible` (the
    /// gate for the initial disclosure clicks and every
    /// required-member case) needs the linked peer reachable,
    /// the offline peer unreachable, a fresh genuine `Offline`
    /// receipt on an offline row, and the linked row enabled in
    /// a fresh rendered frame (row fresh, no fresh disabled
    /// receipt).
    fn tree_peer_health(&self, snap: &TreeSnap, cfg: &TreeCfg) -> PeerHealth {
        let linked_peer = self.state.peer_for(&cfg.info.linked_env);
        let offline_peer = self.state.peer_for(&cfg.info.offline_env);
        let linked_key = cfg.key_of(TreeTarget::Linked);
        let linked_row_fresh = t_fresh(&linked_key, snap.fresh_cutoff);
        let linked_disabled_fresh = t_disabled_fresh(&linked_key, snap.fresh_cutoff);
        let linked_enabled_fresh = linked_row_fresh && !linked_disabled_fresh;
        let offline_keys = cfg.offline_candidates();
        let offline_row_fresh = t_any_fresh(&offline_keys, snap.fresh_cutoff);
        let offline_disabled_fresh = offline_keys
            .iter()
            .any(|k| t_disabled_fresh(k, snap.fresh_cutoff));
        let offline_receipt_fresh = offline_keys
            .iter()
            .any(|k| t_disabled_fresh_where(k, snap.fresh_cutoff, |r| r.offline));
        let not_linked_receipt_fresh = offline_keys
            .iter()
            .any(|k| t_disabled_fresh_where(k, snap.fresh_cutoff, |r| r.not_linked));
        let linked_reachable = linked_peer.is_some_and(|p| p.status == "reachable");
        let offline_unreachable = offline_peer.is_some_and(|p| p.status == "unreachable");
        PeerHealth {
            linked_present: linked_peer.is_some(),
            linked_reachable,
            linked_unreachable: linked_peer.is_some_and(|p| p.status == "unreachable"),
            offline_present: offline_peer.is_some(),
            offline_reachable: offline_peer.is_some_and(|p| p.status == "reachable"),
            offline_unreachable,
            linked_row_fresh,
            linked_disabled_fresh,
            linked_enabled_fresh,
            offline_row_fresh,
            offline_disabled_fresh,
            offline_receipt_fresh,
            not_linked_receipt_fresh,
            eligible: linked_reachable
                && offline_unreachable
                && offline_receipt_fresh
                && linked_enabled_fresh,
        }
    }

    /// True once the live directory carries the harness fixture
    /// suite itself (id, coordinator, and the local/linked/offline/
    /// settled members). Direction decisions wait for this: before
    /// it, `suite_expanded` is only the expanded-by-default start,
    /// and unpainted member rows prove nothing either way.
    fn tree_fixture_suite_present(&self, cfg: &TreeCfg) -> bool {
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

    /// Row/thread presence for one role under one or more candidate
    /// keys (offline/settled accept two spellings). `thread` is
    /// shell-state presence independent of painting; `title_ok`
    /// mirrors the row-center title rule without exposing titles.
    fn tree_role_diag(&self, snap: &TreeSnap, keys: &[String]) -> RoleDiag {
        let mut diag = RoleDiag::default();
        for key in keys {
            if self.state.thread_by_id(key).is_some() {
                diag.thread = true;
            }
            if let Some((title, _, seq)) = t_row(key) {
                diag.present = true;
                if seq > snap.fresh_cutoff {
                    diag.fresh = true;
                }
                let ok = match self.state.thread_by_id(key) {
                    Some(thread) => title == thread.title,
                    None => !title.trim().is_empty(),
                };
                if ok {
                    diag.title_ok = true;
                }
            }
        }
        diag
    }

    /// Compact per-role failure diagnostics: for each fixture role
    /// whether its row was ever painted, is fresh in the latest
    /// frame, has a title-consistent recording, and has shell
    /// thread state — plus linked selection/error, the recorded
    /// offline reason, and both toggle flags. Stale-vs-absent and
    /// unjoined-vs-unpainted are distinguishable at a glance;
    /// nothing identifying is printed.
    fn tree_print_role_diags(&self, snap: &TreeSnap) {
        let Some(cfg) = snap.cfg.as_ref() else {
            return;
        };
        let coordinator = self.tree_role_diag(snap, &[cfg.key_of(TreeTarget::Coordinator)]);
        let local = self.tree_role_diag(snap, &[cfg.key_of(TreeTarget::Local)]);
        let linked = self.tree_role_diag(snap, &[cfg.key_of(TreeTarget::Linked)]);
        let maestro = self.tree_role_diag(snap, std::slice::from_ref(&cfg.info.maestro_id));
        let offline = self.tree_role_diag(snap, &cfg.offline_candidates());
        let settled = self.tree_role_diag(snap, &cfg.settled_candidates());
        let suite_toggle = self.tree_role_diag(snap, &[cfg.key_of(TreeTarget::ExpandSuite)]);
        let mut settled_toggle = self.tree_role_diag(snap, &[SETTLED_TOGGLE_KEY.to_string()]);
        let want_label = if self.show_settled {
            "Hide settled"
        } else {
            "Show settled"
        };
        settled_toggle.title_ok =
            t_row(SETTLED_TOGGLE_KEY).is_some_and(|(title, _, _)| title == want_label);
        println!(
            "poc-tree-smoke: rows_present coordinator={} local={} linked={} maestro={} offline={} settled={} suite_toggle={} settled_toggle={}",
            coordinator.present,
            local.present,
            linked.present,
            maestro.present,
            offline.present,
            settled.present,
            suite_toggle.present,
            settled_toggle.present
        );
        println!(
            "poc-tree-smoke: rows_fresh coordinator={} local={} linked={} maestro={} offline={} settled={} suite_toggle={} settled_toggle={}",
            coordinator.fresh,
            local.fresh,
            linked.fresh,
            maestro.fresh,
            offline.fresh,
            settled.fresh,
            suite_toggle.fresh,
            settled_toggle.fresh
        );
        println!(
            "poc-tree-smoke: role_threads coordinator={} local={} linked={} maestro={} offline={} settled={} coordinator_title_ok={} local_title_ok={} linked_title_ok={} maestro_title_ok={} offline_title_ok={} settled_title_ok={} suite_toggle_title_ok={} settled_toggle_title_ok={}",
            coordinator.thread,
            local.thread,
            linked.thread,
            maestro.thread,
            offline.thread,
            settled.thread,
            coordinator.title_ok,
            local.title_ok,
            linked.title_ok,
            maestro.title_ok,
            offline.title_ok,
            settled.title_ok,
            suite_toggle.title_ok,
            settled_toggle.title_ok
        );
        let linked_key = cfg.key_of(TreeTarget::Linked);
        println!(
            "poc-tree-smoke: linked_selected={} linked_error={} offline_reason_recorded={} show_settled={} suite_expanded={}",
            self.state.selected.as_deref() == Some(linked_key.as_str()),
            self.thread_errors.contains_key(&linked_key),
            cfg.offline_candidates().iter().any(|k| t_disabled_any(k)),
            self.show_settled,
            self.state.suite_expanded(&cfg.info.suite_id)
        );
        let peer = self.tree_peer_health(snap, cfg);
        println!(
            "poc-tree-smoke: peer_linked present={} reachable={} unreachable={} row_fresh={} disabled_fresh={} enabled_fresh={}",
            peer.linked_present,
            peer.linked_reachable,
            peer.linked_unreachable,
            peer.linked_row_fresh,
            peer.linked_disabled_fresh,
            peer.linked_enabled_fresh
        );
        println!(
            "poc-tree-smoke: peer_offline present={} reachable={} unreachable={} row_fresh={} disabled_fresh={} offline_receipt_fresh={} not_linked_receipt_fresh={} eligible={}",
            peer.offline_present,
            peer.offline_reachable,
            peer.offline_unreachable,
            peer.offline_row_fresh,
            peer.offline_disabled_fresh,
            peer.offline_receipt_fresh,
            peer.not_linked_receipt_fresh,
            peer.eligible
        );
    }

    fn tree_build_pending(
        &self,
        window: &Window,
        snap: &TreeSnap,
        cfg: &TreeCfg,
        target: TreeTarget,
        kind: ClickKind,
    ) -> Option<TreePendingClick> {
        let key = cfg.key_of(target);
        let (gx, gy, ns_x, ns_y) = self.tree_row_center(window, snap, cfg, &key)?;
        let ns_view = own_ns_view(window);
        if ns_view == 0 {
            self.tree_fail_bare("build_pending", "no_ns_view", snap);
        }
        Some(TreePendingClick {
            kind,
            stage: target.pending_label(kind),
            target_label: target.label(),
            ns_x,
            ns_y,
            gpui_x: gx,
            gpui_y: gy,
            ns_view,
            window_number: ns_window_number(window).unwrap_or(0),
        })
    }

    fn tree_armed(
        &mut self,
        window: &mut Window,
        snap: &TreeSnap,
        cfg: &TreeCfg,
        target: TreeTarget,
        kind: ClickKind,
    ) -> Option<TreePendingClick> {
        let key = cfg.key_of(target);
        if kind == ClickKind::Up
            && (snap.await_down_key != key || t_down_count(&key) < snap.await_down_expected)
        {
            // Hold the release until the row listener has recorded
            // this press; the stage deadline fails the run otherwise.
            return None;
        }
        if kind == ClickKind::Down {
            // Toggle presses are direction-sensitive: only build
            // one when the observed flag is the side the step
            // needs to click from. Retrying frames re-check this,
            // so a toggle is never flipped on a stale assumption.
            if target == TreeTarget::ExpandSuite
                && !suite_toggle_precondition(
                    snap.step,
                    self.state.suite_expanded(&cfg.info.suite_id),
                )
            {
                return None;
            }
            if target == TreeTarget::SettledToggle
                && !settled_toggle_precondition(snap.step, self.show_settled)
            {
                return None;
            }
        }
        let pending = self.tree_build_pending(window, snap, cfg, target, kind)?;
        match kind {
            ClickKind::Down => {
                let expected = t_down_count(&key) + 1;
                with_tree(|t| {
                    t.await_down_key = key.clone();
                    t.await_down_expected = expected;
                    t.enter(t.step, TreeStage::ArmedUp, TREE_ARM_SECS);
                });
            }
            ClickKind::Up => {
                let header_seq = t_header().map_or(0, |(_, _, seq)| seq);
                with_tree(|t| {
                    t.header_seq_at_up = header_seq;
                    t.enter(t.step, TreeStage::UpPosted, TREE_UP_SECS);
                });
            }
        }
        Some(pending)
    }

    /// Enter a click step and prepare its mouse-down in the same
    /// step (mirrors the click driver's advance).
    fn tree_advance_to_click(
        &mut self,
        window: &mut Window,
        step: TreeStep,
    ) -> Option<TreePendingClick> {
        tree_set(step, TreeStage::ArmedDown, TREE_ARM_SECS);
        let snap = tree_view();
        let cfg = snap.cfg.as_ref()?;
        let target = step.target()?;
        self.tree_armed(window, &snap, cfg, target, ClickKind::Down)
    }

    fn tree_up_posted(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        snap: &TreeSnap,
        cfg: &TreeCfg,
        target: TreeTarget,
    ) -> Option<TreePendingClick> {
        match target {
            TreeTarget::ExpandSuite => {
                let expanded = self.state.suite_expanded(&cfg.info.suite_id);
                let offline_fresh = t_any_fresh(&cfg.offline_candidates(), snap.fresh_cutoff);
                match snap.step {
                    TreeStep::SuiteClose => {
                        if expanded {
                            return None;
                        }
                        println!("poc-tree-smoke: verified phase=suite_close");
                        flush_stdout();
                        with_tree(|t| {
                            t.suite_hidden_streak = 0;
                            t.settled_absent_streak = 0;
                        });
                        tree_set(
                            TreeStep::SuiteAssertHidden,
                            TreeStage::Waiting,
                            TREE_ASSERT_SECS,
                        );
                        None
                    }
                    TreeStep::SuiteReopen => {
                        if !expanded
                            || !self.tree_core_rows_fresh(snap, cfg)
                            || !offline_fresh
                            || !self.tree_peer_health(snap, cfg).eligible
                        {
                            return None;
                        }
                        println!("poc-tree-smoke: verified phase=suite_expand");
                        flush_stdout();
                        with_tree(|t| t.settled_absent_streak = 0);
                        tree_set(
                            TreeStep::AssertInitial,
                            TreeStage::Waiting,
                            TREE_ASSERT_SECS,
                        );
                        None
                    }
                    _ => {
                        // Initial expand, reached only from the truly
                        // collapsed branch. Converge on the same
                        // close-and-reopen proof as the initially-open
                        // path so both toggle directions are proven
                        // regardless of the starting state.
                        if !expanded
                            || !self.tree_core_rows_fresh(snap, cfg)
                            || !self.tree_peer_health(snap, cfg).eligible
                        {
                            return None;
                        }
                        println!("poc-tree-smoke: verified phase=suite_expand");
                        flush_stdout();
                        self.tree_advance_to_click(window, TreeStep::SuiteClose)
                    }
                }
            }
            TreeTarget::SettledToggle => {
                let want_shown = snap.step == TreeStep::ToggleOn;
                if self.show_settled != want_shown {
                    return None;
                }
                println!(
                    "poc-tree-smoke: verified phase={}",
                    if want_shown {
                        "settled_on"
                    } else {
                        "settled_off"
                    }
                );
                flush_stdout();
                let next = if want_shown {
                    TreeStep::AssertShown
                } else {
                    TreeStep::AssertHiddenAgain
                };
                tree_set(next, TreeStage::Waiting, TREE_ASSERT_SECS);
                None
            }
            _ => {
                let key = cfg.key_of(target);
                let needle = cfg.needle_of(target).unwrap_or_default();
                let diag = self.tree_diag(window, cx, snap, Some(&key), Some(needle));
                if !diag.thread_verified() {
                    return None;
                }
                println!("poc-tree-smoke: verified phase={}", snap.step.label());
                flush_stdout();
                match snap.step {
                    TreeStep::ClickLocal1 | TreeStep::ClickLocal2 => {
                        tree_set(snap.step, TreeStage::LayoutWait, TREE_LAYOUT_SECS);
                        None
                    }
                    TreeStep::ClickLinked1 => {
                        if !snap.stream_ready_printed {
                            with_tree(|t| t.stream_ready_printed = true);
                            println!("TREE_STREAM_READY");
                            flush_stdout();
                        }
                        tree_set(
                            TreeStep::FollowupWait,
                            TreeStage::Waiting,
                            TREE_FOLLOWUP_SECS,
                        );
                        None
                    }
                    TreeStep::ClickCoordinator1 => {
                        self.tree_advance_to_click(window, TreeStep::ClickLocal1)
                    }
                    TreeStep::ClickCoordinator2 => {
                        self.tree_advance_to_click(window, TreeStep::ClickLocal2)
                    }
                    TreeStep::ClickLinked2 => {
                        self.tree_advance_to_click(window, TreeStep::ClickMaestro2)
                    }
                    TreeStep::ClickMaestro1 => {
                        self.tree_advance_to_click(window, TreeStep::ToggleOn)
                    }
                    TreeStep::ClickMaestro2 => {
                        self.tree_advance_to_click(window, TreeStep::ToggleOff)
                    }
                    _ => None,
                }
            }
        }
    }

    fn tree_click_pre(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        snap: &TreeSnap,
        cfg: &TreeCfg,
        target: TreeTarget,
    ) -> Option<TreePendingClick> {
        match snap.stage {
            TreeStage::ArmedDown => self.tree_armed(window, snap, cfg, target, ClickKind::Down),
            TreeStage::ArmedUp => self.tree_armed(window, snap, cfg, target, ClickKind::Up),
            TreeStage::UpPosted => self.tree_up_posted(window, cx, snap, cfg, target),
            _ => None,
        }
    }

    fn tree_layout_pre(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        snap: &TreeSnap,
        cfg: &TreeCfg,
    ) -> Option<TreePendingClick> {
        let key = cfg.key_of(TreeTarget::Local);
        let needle = cfg.info.local_needle.as_str();
        // Metrics count only against the fully rendered local
        // timeline; the driver never scrolls (no jump call here).
        if !self.transcript.read(cx).rendered_matches(&key, needle) {
            with_tree(|t| t.last_metrics = None);
            return None;
        }
        let metrics = self.transcript.read(cx).bottom_metrics();
        with_tree(|t| t.last_metrics = metrics);
        let (distance, travel) = metrics?;
        if travel <= TREE_LAYOUT_MIN_TRAVEL_PT || distance > TREE_LAYOUT_MAX_BOTTOM_PT {
            return None;
        }
        let phase = if snap.step == TreeStep::ClickLocal1 {
            "initial"
        } else {
            "flipped"
        };
        println!(
            "poc-tree-smoke: layout phase={phase} distance_from_bottom_pt={distance:.2} max_travel_pt={travel:.2}"
        );
        flush_stdout();
        let next = if snap.step == TreeStep::ClickLocal1 {
            TreeStep::ClickLinked1
        } else {
            TreeStep::ClickLinked2
        };
        self.tree_advance_to_click(window, next)
    }

    fn tree_assert_pre(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        snap: &TreeSnap,
        cfg: &TreeCfg,
    ) -> Option<TreePendingClick> {
        let settled_fresh = t_any_fresh(&cfg.settled_candidates(), snap.fresh_cutoff);
        let maestro_fresh = t_fresh(&cfg.info.maestro_id, snap.fresh_cutoff);
        let offline_fresh = t_any_fresh(&cfg.offline_candidates(), snap.fresh_cutoff);
        let offline_disabled = cfg
            .offline_candidates()
            .iter()
            .any(|k| t_disabled_fresh(k, snap.fresh_cutoff));
        let suite_expanded = self.state.suite_expanded(&cfg.info.suite_id);
        let local_fresh = t_fresh(&cfg.key_of(TreeTarget::Local), snap.fresh_cutoff);
        let linked_fresh = t_fresh(&cfg.key_of(TreeTarget::Linked), snap.fresh_cutoff);
        let coordinator_fresh = t_fresh(&cfg.key_of(TreeTarget::Coordinator), snap.fresh_cutoff);
        let suite_toggle_fresh = t_fresh(&cfg.key_of(TreeTarget::ExpandSuite), snap.fresh_cutoff);
        let members_hidden = !local_fresh && !linked_fresh && !offline_fresh && !settled_fresh;
        let suite_streak = with_tree(|t| {
            if members_hidden && !suite_expanded {
                t.suite_hidden_streak += 1;
            } else {
                t.suite_hidden_streak = 0;
            }
            t.suite_hidden_streak
        });
        let streak = with_tree(|t| {
            if settled_fresh {
                t.settled_absent_streak = 0;
            } else {
                t.settled_absent_streak += 1;
            }
            t.settled_absent_streak
        });
        let connected = self.tree_connected();
        // Required-member cases additionally need genuine peer
        // health: a `Not linked` receipt must never satisfy the
        // offline member (see `tree_peer_health`).
        let peer_eligible = self.tree_peer_health(snap, cfg).eligible;
        let pass = match snap.step {
            TreeStep::SuiteAssertHidden => {
                connected
                    && suite_streak >= 2
                    && !suite_expanded
                    && self.tree_fixture_suite_present(cfg)
                    && suite_toggle_fresh
                    && coordinator_fresh
                    && maestro_fresh
                    && members_hidden
            }
            TreeStep::AssertInitial => {
                connected
                    && streak >= 2
                    && !settled_fresh
                    && maestro_fresh
                    && offline_fresh
                    && offline_disabled
                    && peer_eligible
                    && self.tree_core_rows_fresh(snap, cfg)
            }
            TreeStep::AssertShown => {
                connected
                    && settled_fresh
                    && maestro_fresh
                    && offline_fresh
                    && offline_disabled
                    && peer_eligible
                    && self.tree_core_rows_fresh(snap, cfg)
            }
            TreeStep::AssertHiddenAgain => {
                connected && streak >= 2 && !settled_fresh && maestro_fresh
            }
            _ => false,
        };
        if !pass {
            return None;
        }
        println!(
            "poc-tree-smoke: verified phase={} settled_fresh={} maestro_fresh={} offline_fresh={} offline_disabled={} suite_expanded={}",
            snap.step.label(),
            settled_fresh,
            maestro_fresh,
            offline_fresh,
            offline_disabled,
            suite_expanded
        );
        flush_stdout();
        match snap.step {
            TreeStep::SuiteAssertHidden => {
                self.tree_advance_to_click(window, TreeStep::SuiteReopen)
            }
            TreeStep::AssertInitial => {
                self.tree_advance_to_click(window, TreeStep::ClickCoordinator1)
            }
            TreeStep::AssertShown => {
                self.tree_advance_to_click(window, TreeStep::ClickCoordinator2)
            }
            TreeStep::AssertHiddenAgain => {
                self.tree_finish(window, &tree_view());
                None
            }
            _ => {
                let _ = cx;
                None
            }
        }
    }

    /// One tree-driver step (view borrowed). Returns the next event
    /// to deliver outside the borrow, or `None` to draw and retry.
    pub fn poc_tree_pre(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<TreePendingClick> {
        with_tree(|t| {
            if t.active {
                t.seq_at_pre = t.seq;
            }
        });
        let snap = tree_view();
        if !snap.active || snap.stage == TreeStage::Done || snap.hold_scheduled {
            return None;
        }
        let cfg = snap.cfg.clone()?;
        let step = snap.step;
        let expect = step.target().map(|target| {
            (
                cfg.key_of(target),
                cfg.needle_of(target).map(str::to_string),
            )
        });
        let (expect_key, expect_needle) = match &expect {
            Some((key, needle)) => (Some(key.as_str()), needle.as_deref()),
            None => (None, None),
        };
        if self.smoke.as_ref().is_some_and(|s| s.failure.is_some()) {
            let diag = self.tree_diag(window, cx, &snap, expect_key, expect_needle);
            self.tree_fail(snap.stage.label(), "origin_mismatch", &diag, &snap);
        }
        if self.smoke.as_ref().is_some_and(|s| s.expired()) {
            let diag = self.tree_diag(window, cx, &snap, expect_key, expect_needle);
            self.tree_fail(snap.stage.label(), "timeout_overall", &diag, &snap);
        }
        if Instant::now() >= snap.deadline {
            let reason = if snap.stage == TreeStage::LayoutWait {
                "timeout_layout"
            } else if step == TreeStep::FollowupWait {
                "timeout_followup"
            } else {
                "timeout_stage"
            };
            let diag = self.tree_diag(window, cx, &snap, expect_key, expect_needle);
            self.tree_fail(snap.stage.label(), reason, &diag, &snap);
        }
        if let Some(env) = self.state.environment_id.as_deref() {
            if env != cfg.primary_env.as_str() {
                let diag = self.tree_diag(window, cx, &snap, expect_key, expect_needle);
                self.tree_fail(snap.stage.label(), "env_mismatch", &diag, &snap);
            }
        }
        if let Some(want_dark) = cfg.forced_dark {
            if self.state.screen == Screen::Chat {
                let (actual_dark, actual_label) = actual_appearance(window);
                if actual_dark != want_dark {
                    println!(
                        "poc-tree-smoke: appearance_requested={} appearance_actual={}",
                        cfg.appearance_label, actual_label
                    );
                    let diag = self.tree_diag(window, cx, &snap, expect_key, expect_needle);
                    self.tree_fail(snap.stage.label(), "appearance_mismatch", &diag, &snap);
                }
            }
        }
        match step {
            TreeStep::ExpandIfNeeded if snap.stage == TreeStage::Waiting => {
                // Wait for the fixture directory first. Direction
                // then comes from the authoritative expanded flag:
                // (a) truly collapsed rows are absent because the
                // suite is closed, so expand; but on the normal
                // initially-open path rows are merely unpainted at
                // startup and must never be read as "collapsed".
                if !self.tree_connected() || !self.tree_fixture_suite_present(&cfg) {
                    None
                } else if self.state.suite_expanded(&cfg.info.suite_id) {
                    let offline_fresh = t_any_fresh(&cfg.offline_candidates(), snap.fresh_cutoff);
                    // Startup race: the fixture directory can
                    // arrive before peer health, leaving every
                    // peer row briefly `Not linked` and disabled.
                    // Wait (within this stage's initial deadline,
                    // never reset here) for genuine peer health
                    // before the first disclosure click.
                    if self.tree_core_rows_fresh(&snap, &cfg)
                        && offline_fresh
                        && self.tree_peer_health(&snap, &cfg).eligible
                    {
                        // Freshly visible members on an open suite:
                        // prove the toggle both ways (close, hidden,
                        // reopen) before the initial assertions.
                        self.tree_advance_to_click(window, TreeStep::SuiteClose)
                    } else {
                        None
                    }
                } else {
                    tree_set(
                        TreeStep::ExpandIfNeeded,
                        TreeStage::ArmedDown,
                        TREE_ARM_SECS,
                    );
                    let snap2 = tree_view();
                    self.tree_armed(
                        window,
                        &snap2,
                        &cfg,
                        TreeTarget::ExpandSuite,
                        ClickKind::Down,
                    )
                }
            }
            TreeStep::SuiteAssertHidden
            | TreeStep::AssertInitial
            | TreeStep::AssertShown
            | TreeStep::AssertHiddenAgain => self.tree_assert_pre(window, cx, &snap, &cfg),
            TreeStep::FollowupWait => {
                let key = cfg.key_of(TreeTarget::Linked);
                if self.state.selected.as_deref() == Some(key.as_str())
                    && self
                        .transcript
                        .read(cx)
                        .rendered_matches(&key, LINKED_FOLLOWUP_TEXT)
                {
                    println!("poc-tree-smoke: verified phase=linked_followup");
                    flush_stdout();
                    self.tree_advance_to_click(window, TreeStep::ClickMaestro1)
                } else {
                    None
                }
            }
            _ => {
                if snap.stage == TreeStage::LayoutWait {
                    return self.tree_layout_pre(window, cx, &snap, &cfg);
                }
                let target = step.target().unwrap_or(TreeTarget::Local);
                self.tree_click_pre(window, cx, &snap, &cfg, target)
            }
        }
    }

    /// Count one driver draw and advance the row-freshness cutoff:
    /// rows recorded after this pre-step's sequence mark belong to
    /// the frame just drawn, so a row hidden in that frame goes
    /// stale immediately instead of lingering at its old bounds.
    pub fn poc_tree_post(&mut self) -> bool {
        with_tree(|d| {
            d.draws += 1;
            d.fresh_cutoff = d.seq_at_pre;
            d.hold_scheduled
        })
    }

    fn tree_finish(&self, window: &Window, snap: &TreeSnap) {
        let (actual_dark, actual_label) = actual_appearance(window);
        let cfg = snap.cfg.as_ref();
        if let Some(want_dark) = cfg.and_then(|c| c.forced_dark) {
            if actual_dark != want_dark {
                println!("poc-tree-smoke: FAIL stage=appearance reason=appearance_mismatch");
                println!(
                    "poc-tree-smoke: appearance_requested={} appearance_actual={}",
                    cfg.map_or("system", |c| c.appearance_label),
                    actual_label
                );
                flush_stdout();
                std::process::exit(2);
            }
        }
        let window_number = if snap.last_window_number != 0 {
            snap.last_window_number
        } else {
            ns_window_number(window).unwrap_or(0)
        };
        println!("poc-tree-smoke: PASS");
        println!("poc-tree-smoke: window_number={window_number}");
        println!("poc-tree-smoke: mouse_pairs_posted={}", snap.ups_posted);
        println!("poc-tree-smoke: mouse_downs_received={}", snap.down_total);
        println!(
            "poc-tree-smoke: appearance_requested={}",
            cfg.map_or("system", |c| c.appearance_label)
        );
        println!("poc-tree-smoke: appearance_actual={actual_label}");
        println!("poc-tree-smoke: draws={}", snap.draws);
        println!("poc-tree-smoke: hit_class={}", snap.last_hit_class);
        match snap.last_metrics {
            Some((distance, travel)) => println!(
                "poc-tree-smoke: layout_last distance_from_bottom_pt={distance:.2} max_travel_pt={travel:.2}"
            ),
            None => println!("poc-tree-smoke: layout_last=none"),
        }
        flush_stdout();
        with_tree(|d| {
            d.hold_scheduled = true;
            d.stage = TreeStage::Done;
        });
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_secs(HOLD_SECS));
            flush_stdout();
            std::process::exit(0);
        });
    }

    fn tree_fail_bare(&self, stage: &str, reason: &str, snap: &TreeSnap) -> ! {
        println!("poc-tree-smoke: FAIL stage={stage} reason={reason}");
        println!(
            "poc-tree-smoke: phase={} stage_state={} target={}",
            snap.step.label(),
            snap.stage.label(),
            snap.step.target().map_or("<none>", |t| t.label())
        );
        self.tree_print_role_diags(snap);
        println!(
            "poc-tree-smoke: hit_class={} point_ns_x={:.1} point_ns_y={:.1} point_gpui_x={:.1} point_gpui_y={:.1} window_number={} draws={} mouse_pairs_posted={} mouse_downs_received={}",
            snap.last_hit_class,
            snap.last_ns_x,
            snap.last_ns_y,
            snap.last_gpui_x,
            snap.last_gpui_y,
            snap.last_window_number,
            snap.draws,
            snap.ups_posted,
            snap.down_total
        );
        match snap.last_metrics {
            Some((distance, travel)) => println!(
                "poc-tree-smoke: layout_last distance_from_bottom_pt={distance:.2} max_travel_pt={travel:.2}"
            ),
            None => println!("poc-tree-smoke: layout_last=none"),
        }
        flush_stdout();
        std::process::exit(2);
    }

    fn tree_fail(&self, stage: &str, reason: &str, diag: &TreeDiag, snap: &TreeSnap) -> ! {
        println!("poc-tree-smoke: FAIL stage={stage} reason={reason}");
        println!(
            "poc-tree-smoke: phase={} stage_state={} target={}",
            snap.step.label(),
            snap.stage.label(),
            snap.step.target().map_or("<none>", |t| t.label())
        );
        println!(
            "poc-tree-smoke: connected={} env_match={} selected_is_expect={} header_id_match={} header_title_match={} header_changed={} transcript_match={} row_ready={} thread_error_present={}",
            diag.connected,
            diag.env_match,
            diag.selected_is_expect,
            diag.header_id_match,
            diag.header_title_match,
            diag.header_changed,
            diag.transcript_match,
            diag.row_ready,
            diag.thread_error_present
        );
        println!(
            "poc-tree-smoke: settled_fresh={} maestro_fresh={} offline_fresh={} offline_disabled={} stream_ready_printed={}",
            diag.settled_fresh,
            diag.maestro_fresh,
            diag.offline_fresh,
            diag.offline_disabled,
            snap.stream_ready_printed
        );
        self.tree_print_role_diags(snap);
        match snap.last_metrics {
            Some((distance, travel)) => println!(
                "poc-tree-smoke: layout_last distance_from_bottom_pt={distance:.2} max_travel_pt={travel:.2}"
            ),
            None => println!("poc-tree-smoke: layout_last=none"),
        }
        println!(
            "poc-tree-smoke: hit_class={} point_ns_x={:.1} point_ns_y={:.1} point_gpui_x={:.1} point_gpui_y={:.1} window_number={} draws={} mouse_pairs_posted={} mouse_downs_received={}",
            snap.last_hit_class,
            snap.last_ns_x,
            snap.last_ns_y,
            snap.last_gpui_x,
            snap.last_gpui_y,
            snap.last_window_number,
            snap.draws,
            snap.ups_posted,
            snap.down_total
        );
        flush_stdout();
        std::process::exit(2);
    }
}

// -- Resume smoke (`--poc-resume-smoke`) ---------------------------------
//
// Startup proof over the normal root path: `PocRoot::new` already
// sent the one-shot `AutoResume` for this launch (the resume flag
// is not one of the old explicit-pairing smokes), so this driver
// sends nothing — no manual Discover, no manual Resume — and only
// observes the shell state the auto-resume path settles into.
// Success emits the exact line `AUTO_RESUME_PASS <mode>` after one
// more drawn frame proves the settled state; failure diagnostics
// carry booleans and counts only.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResumeExpect {
    Workspace,
    Error,
    Connect,
}

impl ResumeExpect {
    pub fn label(self) -> &'static str {
        match self {
            ResumeExpect::Workspace => "workspace",
            ResumeExpect::Error => "error",
            ResumeExpect::Connect => "connect",
        }
    }
}

struct ResumeDriverT {
    active: bool,
    expect: ResumeExpect,
    started: Instant,
    deadline: Instant,
    draws: u64,
    candidate: bool,
}

impl ResumeDriverT {
    fn inactive() -> Self {
        Self {
            active: false,
            expect: ResumeExpect::Connect,
            started: Instant::now(),
            deadline: Instant::now(),
            draws: 0,
            candidate: false,
        }
    }

    fn new(expect: ResumeExpect) -> Self {
        let started = Instant::now();
        Self {
            active: true,
            expect,
            started,
            deadline: started + Duration::from_secs(90),
            draws: 0,
            candidate: false,
        }
    }
}

thread_local! {
    static RESUME_DRIVER: RefCell<ResumeDriverT> = RefCell::new(ResumeDriverT::inactive());
}

fn with_resume<R>(f: impl FnOnce(&mut ResumeDriverT) -> R) -> R {
    RESUME_DRIVER.with(|d| {
        let mut d = d.borrow_mut();
        f(&mut d)
    })
}

impl PocRoot {
    /// Arm the resume observer. The startup AutoResume was already
    /// sent by `PocRoot::new` on the normal path (which also marks
    /// the connection expected); this observer alters no control
    /// flow and sends no session command — it only watches the
    /// state the normal startup path settles into.
    pub fn enable_poc_resume_smoke(&mut self, expect: ResumeExpect, cx: &mut Context<Self>) {
        with_resume(|r| *r = ResumeDriverT::new(expect));
        cx.notify();
    }

    fn resume_pass(&self, expect: ResumeExpect, started: Instant) -> bool {
        let elapsed = started.elapsed();
        match expect {
            ResumeExpect::Workspace => {
                // Reached the workspace *and* received a thread
                // history result for the selected thread — a bare
                // shell snapshot alone does not pass.
                self.state.screen == Screen::Chat
                    && self.state.source == Some(Source::Live)
                    && !self.state.projects.is_empty()
                    && self
                        .state
                        .selected
                        .as_deref()
                        .is_some_and(|id| self.state.history_seen(id))
            }
            ResumeExpect::Error => {
                // Explicit auth error on the connect screen, with
                // the saved origin re-reported after it (the
                // session re-emits `Saved(Some(origin))` following
                // a rejection, which also proves the still-saved
                // session was retained rather than forgotten).
                self.state.screen == Screen::Connect
                    && !self.state.auto_resuming
                    && self.state.saved_origin.is_some()
                    && self
                        .state
                        .error
                        .as_deref()
                        .is_some_and(|e| !e.trim().is_empty())
            }
            ResumeExpect::Connect => {
                self.state.screen == Screen::Connect
                    && !self.state.auto_resuming
                    && !self.state.busy
                    && self.state.saved_origin.is_none()
                    && self
                        .state
                        .error
                        .as_deref()
                        .is_none_or(|e| e.trim().is_empty())
                    && (self.state.local_origin.is_some() || elapsed >= Duration::from_secs(5))
            }
        }
    }

    /// One resume-observer step (view borrowed): record a pass
    /// candidate once the settled state matches the expectation.
    /// The following drawn frame confirms it in `poc_resume_post`.
    pub fn poc_resume_pre(&mut self, _window: &mut Window, _cx: &mut Context<Self>) {
        let (active, expect, started, deadline, draws) =
            with_resume(|r| (r.active, r.expect, r.started, r.deadline, r.draws));
        if !active {
            return;
        }
        if Instant::now() >= deadline {
            println!(
                "poc-resume-smoke: FAIL stage=wait_result reason=timeout expect={}",
                expect.label()
            );
            println!(
                "poc-resume-smoke: screen_chat={} source_live={} projects_nonempty={} selected_history_seen={} error_present={} auto_resuming={} busy={} saved_present={} local_present={} elapsed_secs={} draws={}",
                self.state.screen == Screen::Chat,
                self.state.source == Some(Source::Live),
                !self.state.projects.is_empty(),
                self.state
                    .selected
                    .as_deref()
                    .is_some_and(|id| self.state.history_seen(id)),
                self.state
                    .error
                    .as_deref()
                    .is_some_and(|e| !e.trim().is_empty()),
                self.state.auto_resuming,
                self.state.busy,
                self.state.saved_origin.is_some(),
                self.state.local_origin.is_some(),
                started.elapsed().as_secs(),
                draws
            );
            flush_stdout();
            std::process::exit(2);
        }
        if self.resume_pass(expect, started) {
            with_resume(|r| r.candidate = true);
        }
    }

    /// After one explicit draw: count it, confirm a recorded pass
    /// candidate against the still-settled state, then emit the
    /// exact pass line and exit. Returns true when finished
    /// (process exits, so this is only defensive).
    pub fn poc_resume_post(&mut self, _cx: &mut Context<Self>) -> bool {
        let (active, expect, started, candidate) = with_resume(|r| {
            r.draws += 1;
            (r.active, r.expect, r.started, r.candidate)
        });
        if !active {
            return true;
        }
        if candidate && self.resume_pass(expect, started) {
            let draws = with_resume(|r| r.draws);
            println!(
                "poc-resume-smoke: draws={} elapsed_secs={}",
                draws,
                started.elapsed().as_secs()
            );
            println!("AUTO_RESUME_PASS {}", expect.label());
            flush_stdout();
            std::process::exit(0);
        }
        if candidate {
            with_resume(|r| r.candidate = false);
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree_json(overrides: &[(&str, &str)]) -> String {
        let mut map = serde_json::json!({
            "suiteId": "suite-1",
            "coordinatorId": "thread:coord",
            "localId": "thread:local",
            "linkedId": "thread:linked",
            "linkedEnv": "env-b",
            "offlineId": "thread:offline",
            "offlineEnv": "env-c",
            "settledId": "thread:settled",
            "maestroId": "thread:maestro",
            "coordinatorNeedle": "coord needle",
            "localNeedle": "local needle",
            "linkedNeedle": "linked needle",
            "maestroNeedle": "maestro needle",
        });
        for (key, value) in overrides {
            map[*key] = serde_json::Value::String((*value).to_string());
        }
        map.to_string()
    }

    #[test]
    fn tree_info_parses_the_fixture_shape() {
        let info = parse_tree_info(&tree_json(&[]), "env-a", "thread:local")
            .expect("fixture shape parses");
        assert_eq!(info.suite_id, "suite-1");
        assert_eq!(info.local_id, "thread:local");
        assert_eq!(info.linked_env, "env-b");
        assert_eq!(info.maestro_needle, "maestro needle");
    }

    #[test]
    fn tree_info_refusals_never_echo_fixture_values() {
        let marker = "marker-secret-needle";
        for (raw, primary, thread_id) in [
            ("not json".to_string(), "env-a", "thread:local"),
            (
                tree_json(&[("localId", "thread:other")]),
                "env-a",
                "thread:local",
            ),
            (
                tree_json(&[("linkedEnv", "env-a")]),
                "env-a",
                "thread:local",
            ),
            (
                tree_json(&[("offlineEnv", "env-a")]),
                "env-a",
                "thread:local",
            ),
            (
                tree_json(&[("localNeedle", marker), ("linkedNeedle", marker)]),
                "env-a",
                "thread:local",
            ),
            (
                tree_json(&[("settledId", "thread:local")]),
                "env-a",
                "thread:local",
            ),
            (
                tree_json(&[("coordinatorId", "\u{0}[\"env-b\",\"thread:x\"]")]),
                "env-a",
                "thread:local",
            ),
            (
                tree_json(&[("maestroId", "__settled__")]),
                "env-a",
                "thread:local",
            ),
            (
                tree_json(&[("coordinatorNeedle", marker), ("suiteId", "")]),
                "env-a",
                "thread:local",
            ),
        ] {
            let error = match parse_tree_info(&raw, primary, thread_id) {
                Ok(_) => panic!("malformed fixture refused"),
                Err(error) => error,
            };
            assert!(!error.contains(marker), "{error}");
            assert!(!error.contains("thread:local"), "{error}");
        }
    }

    #[test]
    fn tree_params_debug_redacts_the_grant() {
        let info = parse_tree_info(&tree_json(&[]), "env-a", "thread:local").expect("parses");
        let params = TreeSmokeParams {
            grant: "do-not-print-this".to_string(),
            origin: "http://127.0.0.1:56707".to_string(),
            environment_id: "env-a".to_string(),
            info,
            forced_dark: Some(true),
            actions: false,
            effort: false,
        };
        let rendered = format!("{params:?}");
        assert!(!rendered.contains("do-not-print-this"), "{rendered}");
        assert!(rendered.contains("<redacted>"), "{rendered}");
    }

    #[test]
    fn disabled_flags_distinguish_offline_from_not_linked() {
        // The startup `Not linked` race must never read as the
        // offline member's genuine `Offline` receipt.
        assert_eq!(disabled_flags("Offline"), (true, true, false));
        assert_eq!(disabled_flags("Not linked"), (true, false, true));
        assert_eq!(disabled_flags("Link expired"), (true, false, false));
        assert_eq!(disabled_flags("  "), (false, false, false));
        assert_eq!(disabled_flags(" Offline "), (true, true, false));
    }

    #[test]
    fn toggle_preconditions_never_click_the_wrong_direction() {
        // Suite toggle: close only while expanded, expand/reopen
        // only while collapsed (the startup race clicked close on
        // an expanded suite whose rows had not painted yet).
        assert!(suite_toggle_precondition(TreeStep::SuiteClose, true));
        assert!(!suite_toggle_precondition(TreeStep::SuiteClose, false));
        assert!(suite_toggle_precondition(TreeStep::ExpandIfNeeded, false));
        assert!(!suite_toggle_precondition(TreeStep::ExpandIfNeeded, true));
        assert!(suite_toggle_precondition(TreeStep::SuiteReopen, false));
        assert!(!suite_toggle_precondition(TreeStep::SuiteReopen, true));
        // Settled toggle: on only while hidden, off only while shown.
        assert!(settled_toggle_precondition(TreeStep::ToggleOn, false));
        assert!(!settled_toggle_precondition(TreeStep::ToggleOn, true));
        assert!(settled_toggle_precondition(TreeStep::ToggleOff, true));
        assert!(!settled_toggle_precondition(TreeStep::ToggleOff, false));
    }
}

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

fn own_ns_view(window: &Window) -> usize {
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
        let meta_provider_present =
            selected_thread.is_some_and(|t| nonblank(&t.meta.provider));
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

#[cfg(target_os = "macos")]
mod mac {
    use super::{deliver_fail, note_delivery, ClickKind, PendingClick};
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
        unsafe {
            if pending.ns_view == 0 {
                deliver_fail(pending, "no_ns_view", "<none>", pending.window_number);
            }
            let view: &AnyObject = &*(pending.ns_view as *mut AnyObject);
            let window: *mut AnyObject = msg_send![view, window];
            if window.is_null() {
                deliver_fail(pending, "no_window", "<none>", pending.window_number);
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
                pending.ns_view as *mut AnyObject
            } else {
                content_view
            };
            let point = CGPoint::new(pending.ns_x, pending.ns_y);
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
                deliver_fail(pending, "hit_not_gpui_host", &hit_class, window_number);
            }
            note_delivery(pending, &hit_class, window_number);

            let date: Retained<AnyObject> = msg_send![class!(NSDate), date];
            let timestamp: f64 = msg_send![&*date, timeIntervalSinceReferenceDate];
            let event_number =
                super::EVENT_NUMBER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            // `pressure:` is an ObjC `float` ('f'), not `double`:
            // passing f64 panics in msg_send signature checking.
            let (event_type, pressure) = match pending.kind {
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

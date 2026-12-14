//! New POC root: the explicit Connect screen first, then the chat shell
//! (sidebar, transcript, composer) over either a live `Session` or the
//! clearly badged offline Demo. Phase 0 diagnostics (`view`) are reached
//! only through their explicit flags in `main.rs`; this root never falls
//! back to Demo silently and never pairs without a panel intent.
//!
//! Session events wake a parked drain task (the actor signals a
//! `Notify` after every queued event), coalesced over one short
//! timer after each wake (last shell wins, updates keyed by message
//! id, histories last-per-thread), and applied with a single notify
//! — an empty drain never redraws, and idle costs no timer wakeups.
//! Transcript bounds changes reach the Jump-to-latest button through
//! an entity observation instead of a poll.

pub mod actions;
pub mod clicks;
pub mod controls;
pub mod demo;
pub mod folds;
pub mod logproof;
pub mod marks;
pub mod nesting;
pub mod shimmer;
pub mod sidebar;
pub mod sideproof;
pub mod smoke;
pub mod state;

use crate::connect::{ConnectPanel, Intent};
use crate::model::Message;
use crate::session::catalog::Choice;
use crate::session::{Command, Event, Session, ThreadMeta};
use crate::transcript::Transcript;
use demo::{demo_reply_text, demo_tool_steps_typed, DemoEngine};
use gpui::{
    div, prelude::*, px, rgb, Context, Entity, Focusable, FontWeight, InteractiveElement,
    IntoElement, MouseButton, ParentElement, Render, ScrollHandle, StatefulInteractiveElement,
    Styled, Subscription, Task, Window, WindowVisibility,
};
use kcode_composer::{Composer, ComposerEvent, Palette, CHAT_COMPOSER_PLACEHOLDER};
use smoke::{normalize_origin, SmokeKind, SmokeState};
use state::{group_threads, Screen, ShellState, Source, MAESTRO_PROJECT_ID, SUITES_PROJECT_ID};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

// All colors come from `Palette::for_window` (kcode-composer), computed on
// each render from the window's current appearance. No hardcoded hex here.

fn button_base(id: &'static str) -> gpui::Stateful<gpui::Div> {
    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .h(px(28.))
        .px(px(10.))
        .rounded_md()
        .cursor_pointer()
        .text_sm()
}

fn badge(source: Option<Source>, palette: Palette) -> gpui::Div {
    match source {
        Some(Source::Live) => div()
            .flex()
            .items_center()
            .h(px(22.))
            .px(px(8.))
            .rounded_md()
            .bg(rgb(palette.indigo_tint))
            .border_1()
            .border_color(rgb(palette.indigo))
            .text_xs()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(palette.indigo))
            .child("● Live"),
        Some(Source::Demo) => div()
            .flex()
            .items_center()
            .h(px(22.))
            .px(px(8.))
            .rounded_md()
            .bg(rgb(palette.demo_bg))
            .border_1()
            .border_color(rgb(palette.demo_border))
            .text_xs()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(palette.demo_text))
            .child("● Demo · offline"),
        None => div().h(px(22.)),
    }
}

/// Tooltip body for a header badge: the badge's full value (e.g. a
/// worktree path whose basename is all the badge shows).
struct MetaTooltip {
    text: String,
    bg: u32,
    border: u32,
    fg: u32,
}

impl Render for MetaTooltip {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let mut body = div().flex().flex_col().max_w(px(480.));
        for line in self.text.lines() {
            body = body.child(div().child(line.to_string()));
        }
        body.px(px(8.))
            .py(px(4.))
            .rounded_md()
            .bg(rgb(self.bg))
            .border_1()
            .border_color(rgb(self.border))
            .text_xs()
            .text_color(rgb(self.fg))
    }
}

/// One labeled header metadata segment (`Effort: high`): muted label,
/// navy value, clamped so a long value cannot push the row wide.
fn labeled_value(label: &'static str, value: String, palette: Palette) -> gpui::Div {
    div()
        .flex_none()
        .flex()
        .items_center()
        .gap_1()
        .child(
            div()
                .flex_none()
                .text_xs()
                .text_color(rgb(palette.slate))
                .child(format!("{label}:")),
        )
        .child(
            div()
                .min_w(px(0.))
                .max_w(px(220.))
                .truncate()
                .text_xs()
                .font_weight(FontWeight::MEDIUM)
                .text_color(rgb(palette.navy))
                .child(value),
        )
}

/// A distinctly legible header badge (branch / worktree): fixed
/// height, tinted surface, semibold value, clamped width, and the
/// full value on hover for when the clamp cuts it.
fn meta_badge(
    label: &'static str,
    display: String,
    full: String,
    bg: u32,
    border: u32,
    fg: u32,
) -> gpui::Stateful<gpui::Div> {
    // Stateful (id'd) because gpui tooltips live on
    // StatefulInteractiveElement. The id is unique in the header:
    // at most one branch badge and one worktree badge can render.
    div()
        .id(format!("poc-meta:{label}:{full}"))
        .flex_none()
        .flex()
        .items_center()
        .gap_1()
        .max_w(px(280.))
        .h(px(20.))
        .px(px(8.))
        .rounded_md()
        .bg(rgb(bg))
        .border_1()
        .border_color(rgb(border))
        .child(div().flex_none().text_xs().text_color(rgb(fg)).child(label))
        .child(
            div()
                .min_w(px(0.))
                .truncate()
                .text_xs()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgb(fg))
                .child(display),
        )
        .tooltip(move |_window, cx| {
            let text = full.clone();
            cx.new(move |_cx| MetaTooltip {
                text,
                bg,
                border,
                fg,
            })
            .into()
        })
}

/// Read-only thread info for the wide right gutter (the web's
/// `--thread-details-panel-width` 17.5rem column): the selected
/// thread's actual metadata fields, nothing else. Branch/worktree
/// reuse `meta_badge` (basename shown, full value on hover); the
/// rest render as labeled values.
fn thread_info_column(fields: &[(&'static str, String)], palette: Palette) -> gpui::Div {
    let mut col = div()
        .flex()
        .flex_col()
        .gap_2()
        .w(px(280.))
        .flex_none()
        .px(px(12.))
        .pt(px(12.));
    for (label, value) in fields {
        if *label == "Branch" {
            col = col.child(meta_badge(
                "Branch",
                value.clone(),
                value.clone(),
                palette.mist,
                palette.border,
                palette.navy,
            ));
        } else if *label == "Worktree" {
            // Basename in the badge; the full path stays on hover.
            let display = std::path::Path::new(value)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| value.clone());
            col = col.child(meta_badge(
                "Worktree",
                display,
                value.clone(),
                palette.indigo_tint,
                palette.indigo,
                palette.indigo,
            ));
        } else {
            col = col.child(labeled_value(label, value.clone(), palette));
        }
    }
    col
}

pub struct PocRoot {
    session: Session,
    panel: Entity<ConnectPanel>,
    transcript: Entity<Transcript>,
    composer: Entity<Composer>,
    _panel_sub: Subscription,
    _composer_sub: Subscription,
    _activation_sub: Subscription,
    _appearance_sub: Subscription,
    _visibility_sub: Subscription,
    _transcript_sub: Subscription,
    state: ShellState,
    demo: Option<DemoEngine>,
    demo_gen: u64,
    demo_task: Option<Task<()>>,
    _session_task: Task<()>,
    sidebar_scroll: ScrollHandle,
    last_at_bottom: bool,
    pending_focus: bool,
    /// True only between an explicit connect intent (panel Local/Remote/
    /// Resume, or the live-smoke enable) and a user disconnect. A
    /// `Connected` arriving while this is false (and the shell is not
    /// already Live) is stale — e.g. a reconnect that completes after
    /// the user disconnected mid-reconnect — and is dropped.
    expecting_connection: bool,
    /// Project of the in-flight `NewThread` command, so `Created` can
    /// place the placeholder thread correctly even when the user
    /// clicked +New on a non-selected project.
    pending_new_project: Option<String>,
    smoke: Option<SmokeState>,
    /// True only under `--poc-click-smoke`: gates the one-time legacy
    /// re-borrow probe in the row callback. Never set interactively.
    click_smoke: bool,
    /// Row-bounds/mouse-down smoke hooks (`clicks::record_row` /
    /// `record_mouse_down` / `record_disabled`) are enabled under
    /// `--poc-click-smoke`, `--poc-tree-smoke`, and
    /// `--poc-sidebar-smoke` only.
    record_rows: bool,
    /// Sidebar filter: settled threads hidden unless active/working/
    /// waiting. Default false per brief.
    show_settled: bool,
    /// Per-thread receipt failures (`Event::ThreadError`), scoped to
    /// their thread; only the selected thread's is ever displayed.
    thread_errors: BTreeMap<String, String>,
    /// Provider/model/runtime/interaction pickers, pending runtime
    /// requests, and the new-thread confirm flow (see `controls`).
    /// Reset to default on every server change and disconnect so no
    /// catalog or request can cross environments.
    controls: controls::Controls,
    /// True only under `--poc-tree-smoke` with `SPIKE_ACTIONS=1`:
    /// gates the real-hit probes (`actions::record` /
    /// `actions::down`) painted over the send/interrupt/new/retry
    /// controls. Never set interactively.
    actions_smoke: bool,
    /// Project the open new-thread confirm sheet targets, set when
    /// poc.rs opens the sheet so the composer area can caption the
    /// project and server openly above the controls. Cleared on
    /// confirm, server change, and disconnect; the controls owner
    /// clears its own sheet state on dismiss.
    new_sheet_project: Option<String>,
    /// The app-support home the session was built with, cloned for
    /// the sidebar's private fold-preference file (`folds`): the
    /// session owns its copy, the sidebar keeps its own so fold
    /// load/save never reach through the actor.
    sidebar_home: PathBuf,
    /// Working-title shimmer clock shared by every sidebar row
    /// (`shimmer::title`): one pulse source, ticked while any
    /// working title is on screen.
    shimmer: shimmer::Shimmer,
}

impl PocRoot {
    pub fn new(home: PathBuf, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let sidebar_home = home.clone();
        let session = Session::new(home);
        let session_changed = session.changed();
        let panel = cx.new(ConnectPanel::new);
        let transcript = cx.new(Transcript::new);
        let composer = cx.new(Composer::new);
        // Main chat composer only: the web prompt placeholder, drawn
        // by the native editor over its empty draft.
        composer.update(cx, |editor, cx| {
            editor.set_placeholder(CHAT_COMPOSER_PLACEHOLDER, cx)
        });

        let _panel_sub = cx.subscribe(
            &panel,
            |root: &mut Self,
             _entity: Entity<ConnectPanel>,
             intent: &Intent,
             cx: &mut Context<Self>| {
                root.handle_intent(intent.clone(), cx);
            },
        );
        let _composer_sub = cx.subscribe(
            &composer,
            |root: &mut Self,
             _entity: Entity<Composer>,
             event: &ComposerEvent,
             cx: &mut Context<Self>| match event {
                ComposerEvent::Send(text) => root.handle_composer_send(text.clone(), cx),
                ComposerEvent::Cancel => root.handle_composer_cancel(cx),
            },
        );
        // Jump-to-latest follows the viewport: the transcript
        // notifies on native bounds changes (and on replace/jump),
        // GPUI delivers this observer after that update completes
        // (never re-entrantly inside it), and the root re-renders
        // only when the at-bottom state actually flipped. Scrolls
        // that net out within one update batch cost no root frame.
        let _transcript_sub = cx.observe(
            &transcript,
            |root: &mut Self, _entity: Entity<Transcript>, cx: &mut Context<Self>| {
                if root.check_at_bottom_changed(cx) {
                    cx.notify();
                }
            },
        );

        // Restore composer focus whenever the window is re-activated
        // while the chat is up (the panel owns focus on Connect).
        let _activation_sub = cx.observe_window_activation(window, |root, window, cx| {
            if window.is_window_active() {
                root.on_activate(window, cx);
            }
        });
        let _appearance_sub = cx.observe_window_appearance(window, |root, window, cx| {
            root.on_appearance(window, cx);
        });
        // GPUI's visibility refresh only notifies observers; it
        // never marks views dirty. Without this, a working-title
        // shimmer stopped while the window was hidden, minimized,
        // or occluded would stay stopped after the window becomes
        // visible again until some unrelated event forces a frame.
        // Becoming visible refreshes the root so the next prepaint
        // can re-arm the tick (see `shimmer`).
        let _visibility_sub =
            cx.observe_window_visibility(window, |_root, visibility, _window, cx| {
                if visibility == WindowVisibility::Visible {
                    cx.notify();
                }
            });

        let mut root = Self {
            session,
            panel,
            transcript,
            composer,
            _panel_sub,
            _composer_sub,
            _activation_sub,
            _appearance_sub,
            _visibility_sub,
            _transcript_sub,
            state: ShellState::default(),
            demo: None,
            demo_gen: 0,
            demo_task: None,
            _session_task: Task::ready(()),
            sidebar_scroll: ScrollHandle::new(),
            last_at_bottom: true,
            pending_focus: false,
            expecting_connection: false,
            pending_new_project: None,
            smoke: None,
            click_smoke: std::env::args_os().any(|a| a.to_str() == Some("--poc-click-smoke")),
            record_rows: std::env::args_os().any(|a| {
                matches!(
                    a.to_str(),
                    Some("--poc-click-smoke" | "--poc-tree-smoke" | "--poc-sidebar-smoke")
                )
            }),
            show_settled: false,
            thread_errors: BTreeMap::new(),
            controls: controls::Controls::default(),
            actions_smoke: std::env::args_os().any(|a| a.to_str() == Some("--poc-tree-smoke"))
                && std::env::var("SPIKE_ACTIONS").ok().as_deref() == Some("1"),
            new_sheet_project: None,
            sidebar_home,
            shimmer: shimmer::Shimmer::default(),
        };
        let palette = Palette::for_window(window);
        crate::diagnostics::record(if palette.dark { "dark" } else { "light" }, None);
        // Startup path: the old smoke harnesses pair explicitly
        // through their enable methods (no auto-resume there, ever);
        // every other launch — normal app and `--poc-resume-smoke`
        // alike — takes the one-shot AutoResume path, which falls
        // back to discovery plus `Saved(None)` when nothing is saved.
        let old_smoke = std::env::args_os().any(|a| {
            matches!(
                a.to_str(),
                Some(
                    "--poc-smoke"
                        | "--poc-live-smoke"
                        | "--poc-click-smoke"
                        | "--poc-tree-smoke"
                        | "--poc-sidebar-smoke"
                        | "--poc-worklog-smoke"
                )
            )
        });
        if old_smoke {
            root.session.send(Command::Discover);
        } else {
            // The auto-resume is an expected connection: without
            // this the drain's stale-result guard would drop the
            // actor's Connected (and the splash would never lift
            // into the chat). Failure still clears the splash via
            // Disconnected/Error/Saved handling in the drain.
            root.expecting_connection = true;
            root.state.auto_resuming = true;
            root.session.send(Command::AutoResume);
        }
        // Event-driven drain: park on the actor's signal instead
        // of ticking. The queue push precedes each notify and the
        // permit is stored while nobody is parked, so an emit
        // landing between the drain below and the next park wakes
        // the next loop immediately rather than being missed.
        let session_task = cx.spawn(async move |this, cx| loop {
            session_changed.notified().await;
            // A permit stored while the previous batch coalesced
            // or drained (its events already applied) must not
            // spend another coalesce wait: peek the queue first.
            // A fresh emit queues before its notify, and a stored
            // permit covers one landing after this peek, so the
            // check cannot miss either.
            let pending = match this.update(cx, |root, _cx| root.session.has_pending_events()) {
                Ok(pending) => pending,
                Err(_) => break,
            };
            if !pending {
                continue;
            }
            // One short coalesce window per wake, as the old 16 ms
            // tick batched a frame: events arriving inside it ride
            // this drain; one landing after it stores a permit for
            // the next loop. No timer runs while idle.
            cx.background_executor()
                .timer(Duration::from_millis(8))
                .await;
            let alive = this
                .update_in(cx, |root, window, cx| {
                    let applied = root.drain_session_batch(window, cx);
                    let bottom_changed = root.check_at_bottom_changed(cx);
                    if applied || bottom_changed {
                        cx.notify();
                    }
                })
                .is_ok();
            if !alive {
                break;
            }
        });
        root._session_task = session_task;
        root
    }

    fn check_at_bottom_changed(&mut self, cx: &mut gpui::App) -> bool {
        if self.state.screen != Screen::Chat {
            return false;
        }
        let now = self.transcript.read(cx).at_bottom();
        let changed = now != self.last_at_bottom;
        self.last_at_bottom = now;
        changed
    }

    fn focus_composer(&self, window: &mut Window, cx: &mut gpui::App) {
        let handle = self.composer.read(cx).focus_handle(cx);
        window.focus(&handle, cx);
    }

    /// Sensible focus when the window/app is activated at launch: the
    /// composer when the chat is already up; on the connect screen the
    /// panel owns focus for its fields.
    pub fn on_activate(&self, window: &mut Window, cx: &mut gpui::App) {
        if self.state.screen == Screen::Chat {
            self.focus_composer(window, cx);
        }
    }

    /// Window appearance changed (system light/dark flip): log the new
    /// mode and refresh every embedded surface so each re-renders with
    /// `Palette::for_window` for the new appearance.
    fn on_appearance(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let palette = Palette::for_window(window);
        crate::diagnostics::record(if palette.dark { "dark" } else { "light" }, None);
        self.transcript.update(cx, |_t, cx| cx.notify());
        self.composer.update(cx, |_c, cx| cx.notify());
        self.panel.update(cx, |_p, cx| cx.notify());
        cx.notify();
    }

    fn sync_panel(&self, cx: &mut gpui::App) {
        let local = self.state.local_origin.clone();
        let saved = self.state.saved_origin.clone();
        let busy = self.state.busy;
        let error = self.state.error.clone();
        self.panel.update(cx, |panel, cx| {
            panel.set_state(local, saved, busy, error, cx)
        });
    }

    // -- Connect intents --------------------------------------------------

    fn handle_intent(&mut self, intent: Intent, cx: &mut Context<Self>) {
        match intent {
            Intent::Discover => {
                self.state.mark_connecting();
                self.session.send(Command::Discover);
            }
            Intent::Local(code) => {
                self.expecting_connection = true;
                self.state.mark_connecting();
                self.session.send(Command::ConnectLocal(code));
            }
            Intent::Remote { url, code } => {
                self.expecting_connection = true;
                self.state.mark_connecting();
                self.session.send(Command::ConnectRemote { url, code });
            }
            Intent::Resume => {
                self.expecting_connection = true;
                self.state.mark_connecting();
                self.session.send(Command::Resume);
            }
            Intent::Forget => {
                self.leave_session(cx, true);
                return;
            }
            Intent::Demo => {
                self.enter_demo(cx);
                return;
            }
        }
        self.sync_panel(cx);
        cx.notify();
    }

    fn enter_demo(&mut self, cx: &mut Context<Self>) {
        // Switching source invalidates any earlier demo stream and any
        // in-flight live new-thread placement.
        self.demo_gen += 1;
        self.demo_task = None;
        self.pending_new_project = None;
        self.thread_errors.clear();
        self.controls = controls::Controls::default();
        self.new_sheet_project = None;
        if self.demo.is_none() {
            self.demo = Some(DemoEngine::new());
        }
        self.state.enter_demo();
        self.load_folds();
        let engine = self.demo.as_ref().expect("demo engine");
        let picked = self
            .state
            .apply_shell(engine.data.projects.clone(), engine.data.threads.clone());
        if let Some(id) = picked {
            self.load_demo_thread(&id, cx);
        } else if self.state.selected.is_none() {
            // No demo thread to show: don't leave the previous
            // source's timeline in the transcript entity.
            self.transcript
                .update(cx, |t, cx| t.replace("", Vec::new(), cx));
            self.state.note_transcript_replace();
        }
        // Never carry a live composer text into the demo thread.
        self.restore_draft_for_selected(cx);
        self.pending_focus = true;
        cx.notify();
    }

    /// Load this environment's persisted sidebar folds (collapsed
    /// projects — including NUL-namespaced nested-thread and
    /// section keys — and collapsed suites) from the private
    /// sidebar home. Called on entering Live (after
    /// `mark_connected` settles the environment identity) and on
    /// entering Demo. An absent or unreadable file leaves the
    /// defaults standing: everything expanded, Suites included,
    /// for discoverability.
    fn load_folds(&mut self) {
        let environment_id = self.state.primary_env();
        if let Ok((projects, suites)) = folds::load(&self.sidebar_home, &environment_id) {
            self.state.collapsed = projects;
            self.state.collapsed_suites = suites;
        }
    }

    /// Persist the current sidebar folds for this environment.
    /// Called only from explicit disclosure toggles (project
    /// folders, the Suites section and suite rows, nested-thread
    /// disclosures, the Maestro folder) — never from load,
    /// rendering, or environment changes. Best-effort: a failed
    /// write leaves the in-memory folds standing.
    fn save_folds(&mut self) {
        let environment_id = self.state.primary_env();
        let _ = folds::save(
            &self.sidebar_home,
            &environment_id,
            &self.state.collapsed,
            &self.state.collapsed_suites,
        );
    }

    fn load_demo_thread(&mut self, thread_id: &str, cx: &mut Context<Self>) {
        let Some(engine) = self.demo.as_mut() else {
            return;
        };
        let (page, has_more) = engine.page(thread_id);
        self.state.apply_history(thread_id, &page, has_more);
        self.transcript
            .update(cx, |t, cx| t.replace(thread_id, page, cx));
        self.state.note_transcript_replace();
        // Explicit opens (initial pick, selection, retry) start at
        // the newest message; the transcript owner applies the
        // jump after layout. Updates and load-earlier never jump.
        self.transcript.update(cx, |t, cx| t.jump(cx));
        crate::diagnostics::record("timeline", Some(thread_id));
        self.thread_errors.remove(thread_id);
    }

    // -- Session drain (frame-batched) ------------------------------------

    fn drain_session_batch(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let events = self.session.drain();
        if events.is_empty() {
            if self.pending_focus && self.state.screen == Screen::Chat {
                self.pending_focus = false;
                self.focus_composer(window, cx);
            }
            return false;
        }
        // Coalesce within the frame: last shell, last history per thread,
        // last working per thread, updates keyed by (thread, message id).
        // Event positions are kept so an update that precedes a history
        // snapshot for the same thread in this batch is suppressed —
        // the (newer) snapshot already contains its effect, and applying
        // the stale update after `replace` would regress the text.
        let in_demo = self.state.source == Some(Source::Demo);
        // Epoch boundary: coalesced Shell/History/Update/Working events
        // preceding the last Connected/Disconnected in this batch belong
        // to the previous connection and are dropped, so no history can
        // cross from one environment into the next within a frame.
        let mut boundary: Option<usize> = None;
        let mut last_shell: Option<(
            usize,
            Vec<crate::model::Project>,
            Vec<crate::session::Thread>,
        )> = None;
        let mut last_directory: Option<(usize, crate::tree::Directory)> = None;
        let mut histories: BTreeMap<String, (usize, Vec<Message>, bool)> = BTreeMap::new();
        // Metadata is deferred past the shell application below: a
        // later-in-batch Metadata must not be overwritten by the
        // (earlier) deferred Shell snapshot replacing the thread list.
        let mut metadatas: Vec<(usize, String, ThreadMeta)> = Vec::new();
        // ThreadError is deferred likewise and dropped when it predates
        // the batch's last connection transition (an error from the
        // previous connection must never surface in the new one).
        let mut deferred_errors: Vec<(usize, String, String)> = Vec::new();
        // Controls traffic (catalog / requests / response / policy)
        // is deferred like Metadata: applied once, after the shell,
        // and only when it postdates this batch's last connection
        // transition, so nothing from a previous epoch can land in
        // the new connection's controls. `Uncertain` is NOT deferred
        // (see the in-order handler below).
        let mut deferred_catalogs: Vec<(
            usize,
            String,
            Option<crate::session::catalog::Catalog>,
            Option<serde_json::Value>,
        )> = Vec::new();
        let mut deferred_requests: Vec<(usize, String, Vec<crate::session::requests::Request>)> =
            Vec::new();
        let mut deferred_responses: Vec<(usize, String, String, Option<String>)> = Vec::new();
        let mut deferred_policies: Vec<(usize, String, bool, bool, Option<String>)> = Vec::new();
        let mut working: BTreeMap<String, (bool, usize)> = BTreeMap::new();
        let mut updates: Vec<(String, Message, usize)> = Vec::new();
        let mut simple: Vec<Event> = Vec::new();
        for (idx, event) in events.into_iter().enumerate() {
            if matches!(event, Event::Connected { .. } | Event::Disconnected) {
                boundary = Some(idx);
            }
            match event {
                Event::Shell { projects, threads } => last_shell = Some((idx, projects, threads)),
                Event::History {
                    thread_id,
                    messages,
                    has_more,
                } => {
                    histories.insert(thread_id, (idx, messages, has_more));
                }
                Event::Update { thread_id, message } => {
                    if let Some(slot) = updates
                        .iter_mut()
                        .find(|(t, m, _)| *t == thread_id && m.id == message.id)
                    {
                        slot.1 = message;
                        slot.2 = idx;
                    } else {
                        updates.push((thread_id, message, idx));
                    }
                }
                Event::Working { thread_id, active } => {
                    working.insert(thread_id, (active, idx));
                }
                Event::Metadata { thread_id, meta } => {
                    metadatas.push((idx, thread_id, meta));
                }
                Event::ThreadError { thread_id, reason } => {
                    deferred_errors.push((idx, thread_id, reason));
                }
                Event::Directory(directory) => {
                    last_directory = Some((idx, directory));
                }
                Event::Catalog {
                    thread_id,
                    catalog,
                    current,
                } => {
                    deferred_catalogs.push((idx, thread_id, catalog, current));
                }
                Event::Requests {
                    thread_id,
                    requests,
                } => {
                    deferred_requests.push((idx, thread_id, requests));
                }
                Event::Response {
                    thread_id,
                    request_id,
                    error,
                } => {
                    deferred_responses.push((idx, thread_id, request_id, error));
                }
                Event::Policy {
                    thread_id,
                    started,
                    handoff,
                    runtime_instance,
                } => {
                    deferred_policies.push((idx, thread_id, started, handoff, runtime_instance));
                }
                other => simple.push(other),
            }
        }

        for event in simple {
            match event {
                Event::Discovered(origin) => {
                    self.smoke_check_origin(origin.as_deref());
                    self.state.apply_discovered(origin);
                    self.state.busy = false;
                }
                Event::Saved(origin) => self.state.apply_saved(origin),
                // Stale-result guard: while the explicit Demo is showing,
                // late session connection events must not flip the shell
                // back to Live or raise banners over the demo.
                Event::Connecting => {
                    if !in_demo
                        && (self.expecting_connection || self.state.source == Some(Source::Live))
                    {
                        self.state.mark_connecting();
                    }
                }
                Event::Connected {
                    origin,
                    environment_id,
                    server_version,
                } => {
                    // Accepted only for an explicit connect attempt or
                    // an established Live session reconnecting. A user
                    // disconnect during reconnect clears both, so its
                    // late Connected cannot resurrect the chat.
                    if !in_demo
                        && (self.expecting_connection || self.state.source == Some(Source::Live))
                    {
                        self.smoke_check_origin(Some(&origin));
                        // Snapshot the native draft under the OLD
                        // environment key before the identity changes.
                        if self.state.source == Some(Source::Live) {
                            self.save_current_draft(cx);
                        }
                        let was_connect = self.state.screen == Screen::Connect;
                        let prev_env = self.state.env_key.clone();
                        self.state
                            .mark_connected(origin, environment_id, server_version);
                        if prev_env.is_some() && prev_env != self.state.env_key {
                            // Environment changed under us: no stale
                            // transcript text or composer draft may cross.
                            self.transcript
                                .update(cx, |t, cx| t.replace("", Vec::new(), cx));
                            self.state.note_transcript_replace();
                            self.composer.update(cx, |c, cx| c.set_text("", cx));
                            self.pending_new_project = None;
                            // Identical thread ids in another
                            // environment must not inherit failures.
                            self.thread_errors.clear();
                            self.controls = controls::Controls::default();
                            self.new_sheet_project = None;
                        }
                        // Sidebar folds are per-server preferences:
                        // load this environment's saved folds now
                        // that its identity (and any bookkeeping
                        // clear) has landed. A reconnect to the same
                        // environment reloads the last saved state,
                        // which every disclosure toggle maintains.
                        self.load_folds();
                        if was_connect {
                            self.pending_focus = true;
                        }
                    }
                }
                Event::Reconnecting => {
                    if !in_demo
                        && (self.expecting_connection || self.state.source == Some(Source::Live))
                    {
                        self.state.mark_reconnecting();
                    }
                }
                Event::Disconnected => {
                    if self.state.source != Some(Source::Demo) {
                        // Actor-driven disconnect: snapshot the native
                        // draft under the current env key first.
                        if self.state.source == Some(Source::Live) {
                            self.save_current_draft(cx);
                        }
                        self.thread_errors.clear();
                        self.controls = controls::Controls::default();
                        self.new_sheet_project = None;
                        self.state.mark_disconnected();
                    }
                }
                Event::Error(message) => {
                    if !in_demo {
                        self.state.mark_error(message);
                    }
                }
                Event::Created(thread_id) => {
                    if self.state.source == Some(Source::Live) {
                        self.apply_created(thread_id, cx);
                    }
                }
                Event::Sent(thread_id) => {
                    if self.state.source == Some(Source::Live) {
                        self.state.apply_sent(&thread_id);
                    }
                }
                // In-order like Rejected, never deferred past a
                // connection boundary: `stop_session` emits
                // Uncertain (for attempted pending sends) before
                // Disconnected in the same batch, so deferring it
                // dropped it entirely. Applied here it still names
                // the live scoped environment, is retained under
                // that environment across the disconnect, and is
                // display-only (never retried, never resent).
                Event::Uncertain {
                    thread_id,
                    text,
                    reason,
                } => {
                    if self.state.source == Some(Source::Live) {
                        self.state.apply_uncertain(&thread_id, &text, &reason);
                    }
                }
                Event::Rejected {
                    thread_id,
                    text,
                    reason,
                } => {
                    if self.state.source == Some(Source::Live) {
                        // The cached draft for the active thread is stale:
                        // typing lives in the native composer until a
                        // switch saves it. Snapshot the composer's real
                        // draft first so typing done after the send is
                        // never clobbered by the restore below. (Enter
                        // and the Send button share this path.)
                        if self.state.selected.as_deref() == Some(thread_id.as_str()) {
                            let current = self.composer.read(cx).draft();
                            self.state.set_draft(&thread_id, &current);
                        }
                        let restored = self.state.apply_rejected(&thread_id, &text, &reason);
                        if restored && self.state.selected.as_deref() == Some(thread_id.as_str()) {
                            self.composer.update(cx, |c, cx| c.set_text(&text, cx));
                        }
                    }
                }
                // Coalesced/deferred kinds never reach `simple`.
                Event::Shell { .. }
                | Event::History { .. }
                | Event::Update { .. }
                | Event::Working { .. }
                | Event::Metadata { .. }
                | Event::Directory(_)
                | Event::Catalog { .. }
                | Event::Requests { .. }
                | Event::Response { .. }
                | Event::Policy { .. }
                | Event::ThreadError { .. } => {}
            }
        }

        // Chat-scoped session results count only in Live. Anything
        // queued before a disconnect/source switch is stale by the time
        // this batch runs and is dropped rather than applied to the
        // Demo or the connect screen.
        let live_now = self.state.source == Some(Source::Live);
        let before_boundary = |idx: usize| boundary.is_some_and(|b| idx < b);
        let shell_pos = last_shell.as_ref().map(|(i, _, _)| *i);
        if let Some((shell_idx, projects, threads)) = last_shell {
            if live_now && !before_boundary(shell_idx) {
                // Snapshot the outgoing thread's native draft before
                // apply_shell repicks, under the current env key.
                // Saving is a no-op without a selection, and saving
                // a surviving selection's draft is harmless (the
                // composer holds exactly that text).
                let selected_before = self.state.selected.clone();
                self.save_current_draft(cx);
                let picked = self.state.apply_shell(projects, threads);
                // Disappeared is judged AFTER the join, from the
                // post-apply selection: a linked (or synthetic)
                // selection resolves through the rebuilt directory
                // rows even though it is absent from the local
                // shell list, and must never blank its timeline on
                // every snapshot.
                let disappeared = selected_before.is_some() && self.state.selected.is_none();
                match picked {
                    Some(id) => {
                        // Never leave the previous thread's timeline
                        // visible under its replacement while the
                        // replacement's history loads.
                        self.transcript
                            .update(cx, |t, cx| t.replace(&id, Vec::new(), cx));
                        self.state.note_transcript_replace();
                        crate::diagnostics::record("timeline", Some(&id));
                        // apply_shell only picks an id present in
                        // the new shell; never Select a vanished one.
                        self.session.send(Command::Select(id));
                        // An initial/replacement pick is an explicit
                        // open: start at the newest message.
                        self.transcript.update(cx, |t, cx| t.jump(cx));
                        // A reconnect may re-pick a thread whose draft was
                        // preserved under this same environment. This
                        // also replaces the outgoing composer text with
                        // the replacement's draft (possibly empty).
                        self.restore_draft_for_selected(cx);
                    }
                    None if disappeared => {
                        // No replacement: clear the visible stale
                        // timeline and composer (the draft captured
                        // above stays in env-scoped state), and send
                        // nothing — there is no thread to select.
                        self.transcript
                            .update(cx, |t, cx| t.replace("", Vec::new(), cx));
                        self.state.note_transcript_replace();
                        self.composer.update(cx, |c, cx| c.set_text("", cx));
                    }
                    None => {}
                }
            }
        }

        // Directory joins after the shell so synthetic rows rebuild
        // against the freshest thread list in this batch; the actor
        // emits Directory after Connected, so the boundary guard
        // drops only a previous connection's directory.
        if let Some((directory_idx, directory)) = last_directory {
            if live_now && !before_boundary(directory_idx) {
                self.state.apply_directory(directory);
            }
        }

        // Deferred Metadata: apply only facts newer than this batch's
        // shell snapshot, after that snapshot replaced the thread
        // list, so a later Metadata is never overwritten by it.
        if live_now {
            for (meta_idx, thread_id, meta) in metadatas {
                if before_boundary(meta_idx) {
                    continue;
                }
                if shell_pos.is_some_and(|sp| meta_idx < sp) {
                    continue;
                }
                self.apply_metadata(&thread_id, meta);
            }
        }

        // Deferred ThreadError: same boundary guard as Metadata. The
        // actor emits a reconnect failure after `Connected`, so an
        // error accepted here belongs to the current connection.
        if live_now {
            for (error_idx, thread_id, reason) in deferred_errors {
                if before_boundary(error_idx) {
                    continue;
                }
                crate::diagnostics::record("timeline-error", Some(&thread_id));
                self.thread_errors.insert(thread_id, reason);
            }
        }

        for (thread_id, (history_idx, messages, has_more)) in &histories {
            if !live_now {
                break;
            }
            if before_boundary(*history_idx) {
                continue;
            }
            self.state.apply_history(thread_id, messages, *has_more);
            if self.state.selected.as_deref() == Some(thread_id.as_str())
                && self.state.screen == Screen::Chat
            {
                let page = messages.clone();
                self.transcript
                    .update(cx, |t, cx| t.replace(thread_id, page, cx));
                self.state.note_transcript_replace();
                crate::diagnostics::record("timeline", Some(thread_id.as_str()));
                self.thread_errors.remove(thread_id);
            }
        }

        if live_now {
            for (thread_id, (active, working_idx)) in working {
                if !before_boundary(working_idx) {
                    self.state.apply_working(&thread_id, active);
                }
            }
        }

        for (thread_id, message, update_idx) in updates {
            if !live_now {
                break;
            }
            if before_boundary(update_idx) {
                continue;
            }
            // A history snapshot later in this same batch supersedes
            // earlier updates for the thread; never regress its text.
            if let Some((history_idx, _, _)) = histories.get(&thread_id) {
                if update_idx < *history_idx {
                    continue;
                }
            }
            // Regular streaming deltas ride the single-message
            // upsert below (never a whole-transcript replace, which
            // is reserved for history snapshots). The decoder sends
            // complete updates with the typed action on every
            // turn-item update, so the message forwards untouched.
            self.state.apply_update(&thread_id, &message);
            if self.state.selected.as_deref() == Some(thread_id.as_str())
                && self.state.screen == Screen::Chat
            {
                self.transcript.update(cx, |t, cx| t.upsert(message, cx));
                self.state.note_transcript_upsert();
            }
        }

        // Controls events, epoch-guarded like Metadata: only in Live
        // and only when they postdate this batch's last connection
        // transition. Catalog/Requests/Response go to the controls
        // owner keyed by their exact scoped thread key. (Uncertain
        // is handled in-order above, like Rejected.)
        //
        // The pending strip lives in the timeline area, so a
        // Requests/Response flip changes the transcript's height on
        // the next layout. Capture the pin state now — before that
        // layout, while the native viewport still reports the
        // pre-flip position — so the flip below can re-pin only a
        // viewport that was already at the bottom.
        let pending_before = self.controls_pending_visible();
        let pinned_at_bottom = self.transcript.read(cx).at_bottom();
        if live_now {
            for (catalog_idx, thread_id, catalog, current) in deferred_catalogs {
                if !before_boundary(catalog_idx) {
                    self.controls_catalog(thread_id, catalog, current, cx);
                }
            }
            for (requests_idx, thread_id, requests) in deferred_requests {
                if !before_boundary(requests_idx) {
                    self.controls_requests(thread_id, requests, cx);
                }
            }
            for (response_idx, thread_id, request_id, error) in deferred_responses {
                if !before_boundary(response_idx) {
                    self.controls_response(thread_id, request_id, error, cx);
                }
            }
            for (policy_idx, thread_id, started, handoff, runtime_instance) in deferred_policies {
                if !before_boundary(policy_idx) {
                    self.controls_policy(thread_id, started, handoff, runtime_instance, cx);
                }
            }
        }

        // Pending strip appeared or cleared: the transcript area
        // grows/shrinks on the next layout. Preserve the bottom pin
        // explicitly for a viewport that was at the bottom before
        // the flip — `jump` re-pins immediately and again after
        // layout, so the strip cannot strand it mid-document. A
        // detached (scrolled-up) viewport is never touched: its
        // reading anchor stays exactly where the user left it.
        if pending_before != self.controls_pending_visible() && pinned_at_bottom {
            self.transcript.update(cx, |t, cx| t.jump(cx));
        }

        self.sync_panel(cx);
        if self.pending_focus && self.state.screen == Screen::Chat {
            self.pending_focus = false;
            self.focus_composer(window, cx);
        }
        true
    }

    fn apply_created(&mut self, thread_id: String, cx: &mut Context<Self>) {
        // Save the active thread's real (native) draft before the
        // selection switches to the new thread.
        self.save_current_draft(cx);
        let project_id = self
            .pending_new_project
            .take()
            .or_else(|| self.state.selected_thread().map(|t| t.project_id.clone()))
            .or_else(|| self.state.projects.first().map(|p| p.id.clone()))
            .unwrap_or_default();
        self.state
            .note_created(&thread_id, &project_id, &demo::now_iso_utc());
        // A newly created thread is an explicit open at its newest
        // (empty) timeline.
        self.transcript.update(cx, |t, cx| t.jump(cx));
        // A fresh thread starts with an empty composer.
        self.composer.update(cx, |c, cx| c.set_text("", cx));
        if self.state.source == Some(Source::Live) {
            self.session.send(Command::Select(thread_id));
        }
        self.pending_focus = true;
    }

    // -- Drafts, selection, new thread ------------------------------------

    fn save_current_draft(&mut self, cx: &mut gpui::App) {
        if let Some(selected) = self.state.selected.clone() {
            let draft = self.composer.read(cx).draft();
            self.state.set_draft(&selected, &draft);
        }
    }

    fn restore_draft_for_selected(&mut self, cx: &mut gpui::App) {
        let draft = self
            .state
            .selected
            .as_deref()
            .map(|id| self.state.draft_for(id))
            .unwrap_or_default();
        self.composer.update(cx, |c, cx| c.set_text(&draft, cx));
    }

    /// Apply a receipt `Metadata` snapshot to the thread it names.
    /// The actor sends fully merged field state, so a `None` can be an
    /// explicit clear (branch/worktree/effort): replace wholesale.
    fn apply_metadata(&mut self, thread_id: &str, meta: ThreadMeta) {
        if let Some(thread) = self.state.thread_mut(thread_id) {
            thread.meta = meta;
        }
    }

    /// Inline thread-error Retry: clear the stored failure and re-select
    /// the same thread, which resubscribes its timeline.
    fn retry_thread_action(&mut self, thread_id: &str, cx: &mut Context<Self>) {
        self.thread_errors.remove(thread_id);
        crate::diagnostics::record("select-action", Some(thread_id));
        match self.state.source {
            Some(Source::Live) => {
                // Loading until the fresh history lands; the cleared
                // timeline keeps nothing stale visible meanwhile.
                self.state.loading_thread = true;
                self.session.send(Command::Select(thread_id.to_string()));
                self.transcript
                    .update(cx, |t, cx| t.replace(thread_id, Vec::new(), cx));
                self.state.note_transcript_replace();
                self.transcript.update(cx, |t, cx| t.jump(cx));
                crate::diagnostics::record("timeline", Some(thread_id));
            }
            Some(Source::Demo) => self.load_demo_thread(thread_id, cx),
            None => {}
        }
        cx.notify();
    }

    pub(crate) fn select_thread_by_id(
        &mut self,
        thread_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.state.selected.as_deref() == Some(thread_id) {
            // Re-clicking even the selected row is an explicit open:
            // jump to the newest message (updates never do this).
            self.transcript.update(cx, |t, cx| t.jump(cx));
            self.focus_composer(window, cx);
            return;
        }
        self.save_current_draft(cx);
        if !self.state.select(thread_id) {
            return;
        }
        crate::diagnostics::record("select-action", Some(thread_id));
        match self.state.source {
            Some(Source::Live) => {
                self.session.send(Command::Select(thread_id.to_string()));
                // Never leave the previous thread's timeline visible
                // under the new selection while its history loads.
                self.transcript
                    .update(cx, |t, cx| t.replace(thread_id, Vec::new(), cx));
                self.state.note_transcript_replace();
                self.transcript.update(cx, |t, cx| t.jump(cx));
                crate::diagnostics::record("timeline", Some(thread_id));
            }
            Some(Source::Demo) => self.load_demo_thread(thread_id, cx),
            None => {}
        }
        self.restore_draft_for_selected(cx);
        self.focus_composer(window, cx);
        cx.notify();
    }

    /// Projects a new live thread may be created in: the connected
    /// server's regular projects. The reserved Maestro/Suites
    /// projects never qualify; empty projects do (their folder
    /// keeps its + New control).
    fn eligible_new_project_ids(&self) -> Vec<String> {
        self.state
            .projects
            .iter()
            .filter(|p| !p.id.is_empty() && p.id != MAESTRO_PROJECT_ID && p.id != SUITES_PROJECT_ID)
            .map(|p| p.id.clone())
            .collect()
    }

    fn project_is_eligible_new_target(&self, project_id: &str) -> bool {
        !project_id.is_empty()
            && project_id != MAESTRO_PROJECT_ID
            && project_id != SUITES_PROJECT_ID
            && self.state.projects.iter().any(|p| p.id == project_id)
    }

    /// Caption naming the project and server a new thread will be
    /// created in, shown openly above the new-thread confirm sheet
    /// so a Cmd+N fallback can never create in surprise.
    pub(super) fn new_thread_target_caption(&self, project_id: &str) -> String {
        let name = self
            .state
            .projects
            .iter()
            .find(|p| p.id == project_id)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| project_id.to_string());
        match self.state.source {
            Some(Source::Demo) => format!("New thread in {name} (Demo)"),
            _ => {
                let server = self
                    .state
                    .origin
                    .clone()
                    .filter(|origin| !origin.trim().is_empty())
                    .or_else(|| self.state.environment_id.clone())
                    .filter(|id| !id.trim().is_empty())
                    .unwrap_or_else(|| "this server".to_string());
                format!("New thread in {name} on {server}")
            }
        }
    }

    fn new_thread_action(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.state.screen != Screen::Chat {
            self.state.mark_error(
                "Connect to KCode or start the demo before creating a thread.".to_string(),
            );
            self.sync_panel(cx);
            cx.notify();
            return;
        }
        // Normal selection: a primary thread in a regular project
        // keeps its own project.
        if !self.selected_is_linked() {
            let own_project = self
                .state
                .selected_thread()
                .map(|t| t.project_id.clone())
                .filter(|id| self.project_is_eligible_new_target(id));
            if let Some(project_id) = own_project {
                self.new_thread_in_project(&project_id, window, cx);
                return;
            }
        }
        // Linked, reserved (Maestro/Suites), or no/unknown project:
        // never create locally by surprise. Open the confirm sheet
        // only for the one eligible primary project, and only in
        // Live where the sheet plus the target caption above it
        // name the project and server before anything dispatches.
        let eligible = self.eligible_new_project_ids();
        if self.state.source == Some(Source::Live) {
            if let [project_id] = eligible.as_slice() {
                let project_id = project_id.clone();
                self.new_thread_in_project(&project_id, window, cx);
                return;
            }
        }
        self.state
            .mark_error("Click + New in the project where you want the new thread.".to_string());
        cx.notify();
    }

    pub(crate) fn new_thread_in_project(
        &mut self,
        project_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.state.screen != Screen::Chat {
            return;
        }
        if !self.project_is_eligible_new_target(project_id) {
            self.state
                .mark_error("Choose a local project for the new thread.".to_string());
            cx.notify();
            return;
        }
        self.save_current_draft(cx);
        match self.state.source {
            Some(Source::Live) => {
                // Creation is deferred to the controls confirm step:
                // open the new-thread controls for this project and
                // send nothing until `confirm_new`.
                self.new_sheet_project = Some(project_id.to_string());
                self.controls_new(project_id.to_string(), cx);
            }
            Some(Source::Demo) => {
                self.new_sheet_project = None;
                let now = demo::now_iso_utc();
                let created = match self.demo.as_mut() {
                    Some(engine) => engine.new_thread(project_id, &now),
                    None => return,
                };
                self.state
                    .note_created(&created.id, project_id, &created.updated_at);
                self.transcript
                    .update(cx, |t, cx| t.replace(&created.id, Vec::new(), cx));
                self.state.note_transcript_replace();
                self.transcript.update(cx, |t, cx| t.jump(cx));
                crate::diagnostics::record("timeline", Some(&created.id));
                self.composer.update(cx, |c, cx| c.set_text("", cx));
                self.focus_composer(window, cx);
            }
            None => {}
        }
        cx.notify();
    }

    /// Controls confirm for a new live thread: create it in the
    /// explicitly chosen local project with the picked choice. The
    /// project is never inferred from the current selection (which
    /// may be a linked, Maestro, or Suites thread), and an unknown
    /// project is refused visibly instead of guessed.
    pub(super) fn confirm_new(
        &mut self,
        project_id: String,
        choice: Choice,
        cx: &mut Context<Self>,
    ) {
        if self.state.source != Some(Source::Live) || self.state.screen != Screen::Chat {
            return;
        }
        self.new_sheet_project = None;
        if project_id == MAESTRO_PROJECT_ID || project_id == SUITES_PROJECT_ID {
            self.state
                .mark_error("Choose a regular project for the new thread.".to_string());
            cx.notify();
            return;
        }
        if !self.state.projects.iter().any(|p| p.id == project_id) {
            self.state
                .mark_error("Choose a local project for the new thread.".to_string());
            cx.notify();
            return;
        }
        self.pending_new_project = Some(project_id.clone());
        self.session
            .send(Command::CreateWith { project_id, choice });
        cx.notify();
    }

    // -- Composer send / interrupt / retry --------------------------------

    fn handle_composer_send(&mut self, text: String, cx: &mut Context<Self>) {
        let Some(thread_id) = self.state.selected.clone() else {
            return;
        };
        // The composer cleared itself when Return sent; the button path
        // clears before calling here. This thread's draft is now empty.
        self.state.set_draft(&thread_id, "");
        // Resubmitting the identical rejected text consumes the
        // recorded failure synchronously, before enqueue, so neither a
        // second submit nor the Retry action can mint a second send
        // for it while this one is in flight (an ambiguous outcome
        // records no rejection, so nothing reappears for it).
        if matches!(self.state.source, Some(Source::Live) | Some(Source::Demo)) {
            self.state.take_failed_matching(&thread_id, &text);
        }
        match self.state.source {
            Some(Source::Live) => {
                // `thread_id` is the exact scoped key (local plain,
                // linked NUL tuple). The choice carries only the
                // pickers' edits for this thread and is frozen into
                // shell state, so a definite rejection's retry
                // resends with this same choice.
                let choice = self.controls_choice(&thread_id);
                self.state.note_send_choice(&thread_id, choice.clone());
                self.session.send(Command::SendWith {
                    thread_id,
                    text,
                    choice,
                });
            }
            Some(Source::Demo) => self.demo_send(&thread_id, text, cx),
            None => {}
        }
        cx.notify();
    }

    fn submit_from_button(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let draft = self.composer.read(cx).draft();
        if draft.trim().is_empty() {
            return;
        }
        self.composer.update(cx, |c, cx| c.clear(cx));
        self.handle_composer_send(draft, cx);
        self.focus_composer(window, cx);
    }

    fn handle_composer_cancel(&mut self, cx: &mut Context<Self>) {
        let Some(thread_id) = self.state.selected.clone() else {
            return;
        };
        if !self.state.is_working(&thread_id) {
            // Escape with nothing running keeps the draft (composer rule);
            // there is nothing for the shell to do.
            return;
        }
        match self.state.source {
            Some(Source::Live) => self.session.send(Command::Cancel(thread_id)),
            Some(Source::Demo) => self.interrupt_demo(cx),
            None => {}
        }
        cx.notify();
    }

    fn interrupt_demo(&mut self, cx: &mut Context<Self>) {
        self.demo_gen += 1;
        self.demo_task = None;
        let Some(thread_id) = self.state.selected.clone() else {
            return;
        };
        if let Some(engine) = self.demo.as_mut() {
            engine.set_working(&thread_id, false);
        }
        self.state.apply_working(&thread_id, false);
        let seq = self.demo.as_mut().map_or(0, |e| e.next_seq());
        let message = Message::new(
            format!("demo-interrupt-{seq}"),
            crate::model::Role::System,
            "Interrupted by you\nThe demo reply was stopped; any partial text above is all that was generated.",
        );
        if let Some(engine) = self.demo.as_mut() {
            engine.append(&thread_id, message.clone());
        }
        self.state.apply_update(&thread_id, &message);
        self.transcript.update(cx, |t, cx| t.upsert(message, cx));
        self.state.note_transcript_upsert();
        cx.notify();
    }

    /// Explicit message retry exists only for a definite rejection
    /// (`Rejected` recorded in `failed`). An uncertain send result is
    /// never retransmitted here — that could duplicate a message the
    /// server may already have accepted under its original id.
    /// Connection trouble uses `reconnect_action` instead.
    fn retry_action(&mut self, cx: &mut Context<Self>) {
        let Some(thread_id) = self.state.selected.clone() else {
            return;
        };
        if !matches!(self.state.source, Some(Source::Live) | Some(Source::Demo)) {
            return;
        }
        // Take the failure synchronously, before enqueue: a fast
        // second click finds nothing and cannot issue a second fresh
        // send while this one awaits Sent. An ambiguous outcome for
        // this resend emits no Rejected, so no retry reappears for it.
        let Some(failed) = self.state.take_failed(&thread_id) else {
            return;
        };
        // Clear the composer only when it still holds exactly the
        // failed text (the restored draft being retried). Newer
        // typing in the native composer is never replaced.
        let current = self.composer.read(cx).draft();
        if current == failed.text {
            self.composer.update(cx, |c, cx| c.clear(cx));
            self.state.set_draft(&thread_id, "");
        } else {
            self.state.set_draft(&thread_id, &current);
        }
        match self.state.source {
            Some(Source::Live) => {
                // Frozen at the original send: the recorded failure
                // carries its choice forward, so Retry never silently
                // swaps provider/model/runtime/interaction. Only a
                // failure recorded without a send-time choice falls
                // back to the current controls choice.
                let choice = failed
                    .choice
                    .clone()
                    .unwrap_or_else(|| self.controls_choice(&thread_id));
                self.state.note_send_choice(&thread_id, choice.clone());
                self.session.send(Command::SendWith {
                    thread_id: thread_id.clone(),
                    text: failed.text,
                    choice,
                });
            }
            Some(Source::Demo) => {
                self.demo_send(&thread_id, failed.text, cx);
            }
            None => {}
        }
        self.state.dismiss_error();
        cx.notify();
    }

    /// Connection-level recovery only: no message is resent, and the
    /// session keeps pending ids across this reconnect.
    fn reconnect_action(&mut self, cx: &mut Context<Self>) {
        if self.state.source == Some(Source::Live) {
            self.session.send(Command::ForceReconnect);
            cx.notify();
        }
    }

    fn load_older_action(&mut self, cx: &mut Context<Self>) {
        let Some(thread_id) = self.state.selected.clone() else {
            return;
        };
        if self.state.has_more.get(&thread_id).copied() != Some(true) || self.state.loading_older {
            return;
        }
        self.state.start_loading_older();
        match self.state.source {
            Some(Source::Live) => {
                self.session.send(Command::Older(thread_id));
            }
            Some(Source::Demo) => {
                if let Some(engine) = self.demo.as_mut() {
                    let (page, has_more) = engine.load_older(&thread_id);
                    self.state.apply_history(&thread_id, &page, has_more);
                    self.transcript
                        .update(cx, |t, cx| t.replace(&thread_id, page, cx));
                    self.state.note_transcript_replace();
                }
            }
            None => {}
        }
        cx.notify();
    }

    fn jump_action(&mut self, cx: &mut Context<Self>) {
        self.transcript.update(cx, |t, cx| t.jump(cx));
        cx.notify();
    }

    /// Header Disconnect: switch server while retaining the saved
    /// credentials for a later Resume.
    fn disconnect_action(&mut self, cx: &mut Context<Self>) {
        self.leave_session(cx, false);
    }

    /// Leave the current session. `forget` additionally removes the
    /// saved credentials (`Command::Disconnect`, the panel's Forget
    /// this server); without it the session switches server and the
    /// saved entry stays (`Command::SwitchServer`).
    fn leave_session(&mut self, cx: &mut Context<Self>, forget: bool) {
        self.expecting_connection = false;
        self.pending_new_project = None;
        self.thread_errors.clear();
        self.controls = controls::Controls::default();
        self.new_sheet_project = None;
        self.save_current_draft(cx);
        self.demo_gen += 1;
        self.demo_task = None;
        let was_demo = self.state.source == Some(Source::Demo);
        let selected = self.state.selected.clone().unwrap_or_default();
        self.state.mark_disconnected();
        if forget {
            self.state.apply_saved(None);
        }
        if !was_demo {
            if forget {
                self.session.send(Command::Disconnect);
            } else {
                self.session.send(Command::SwitchServer);
            }
            // Flush anything already queued: it belongs to the
            // connection just closed and must not land afterwards.
            let _ = self.session.drain();
        }
        // Pending UI must not cross into the next environment: clear
        // the transcript's timeline and the composer text (the draft
        // itself is preserved in env-scoped state above).
        self.transcript
            .update(cx, |t, cx| t.replace(&selected, Vec::new(), cx));
        self.state.note_transcript_replace();
        self.composer.update(cx, |c, cx| c.set_text("", cx));
        self.sync_panel(cx);
        // Keyboard focus returns to the connect panel's first field.
        self.panel
            .update(cx, |panel, cx| panel.focus_first_field(cx));
        cx.notify();
    }

    // -- Demo replies -------------------------------------------------------

    fn sync_demo_thread_meta(&mut self, thread_id: &str) {
        let Some(engine) = self.demo.as_ref() else {
            return;
        };
        let Some(src) = engine.data.threads.iter().find(|t| t.id == thread_id) else {
            return;
        };
        if let Some(dst) = self.state.threads.iter_mut().find(|t| t.id == thread_id) {
            dst.title = src.title.clone();
            dst.updated_at = src.updated_at.clone();
            dst.working = src.working;
            dst.meta = src.meta.clone();
        }
    }

    fn demo_send(&mut self, thread_id: &str, text: String, cx: &mut Context<Self>) {
        let seq = match self.demo.as_mut() {
            Some(engine) => engine.next_seq(),
            None => return,
        };
        let now = demo::now_iso_utc();
        let user = Message::new(
            format!("demo-u-{seq}"),
            crate::model::Role::User,
            text.clone(),
        );
        let tool_steps = demo_tool_steps_typed(&text);
        let reply = demo_reply_text(&text);
        {
            let engine = self.demo.as_mut().expect("demo engine");
            engine.append(thread_id, user.clone());
            engine.retitle_if_placeholder(thread_id, &text);
            engine.bump_updated(thread_id, &now);
            engine.set_working(thread_id, true);
        }
        self.state.apply_update(thread_id, &user);
        self.state.apply_working(thread_id, true);
        self.sync_demo_thread_meta(thread_id);
        if self.state.selected.as_deref() == Some(thread_id) {
            self.transcript.update(cx, |t, cx| t.upsert(user, cx));
            self.state.note_transcript_upsert();
        }

        self.demo_gen += 1;
        let gen = self.demo_gen;
        let thread_owned = thread_id.to_string();
        let task = cx.spawn(async move |this, cx| {
            // Tool steps first, then the assistant text grows by upserts.
            let mut steps: Vec<(String, Message)> = Vec::new();
            for (i, (summary, details, activity)) in tool_steps.iter().enumerate() {
                // Typed card attached at construction in demo.rs;
                // the legacy summary/details text is unchanged.
                steps.push((
                    thread_owned.clone(),
                    Message::new(
                        format!("demo-tool-{seq}-{i}"),
                        crate::model::Role::System,
                        format!("{summary}\n{details}"),
                    )
                    .with_action(activity.clone()),
                ));
            }
            let chars: Vec<char> = reply.chars().collect();
            let increments = 10usize;
            for inc in 0..increments {
                let delay = if inc < tool_steps.len() { 320 } else { 120 };
                cx.background_executor()
                    .timer(Duration::from_millis(delay))
                    .await;
                let alive = this
                    .update(cx, |root, cx| {
                        if root.demo_gen != gen {
                            return false;
                        }
                        if inc < steps.len() {
                            let (tid, message) = steps[inc].clone();
                            if let Some(engine) = root.demo.as_mut() {
                                engine.append(&tid, message.clone());
                            }
                            root.state.apply_update(&tid, &message);
                            if root.state.selected.as_deref() == Some(tid.as_str()) {
                                root.transcript.update(cx, |t, cx| t.upsert(message, cx));
                                root.state.note_transcript_upsert();
                            }
                        } else {
                            let upto = ((inc - steps.len() + 1) * chars.len())
                                .div_ceil(increments - steps.len().min(increments - 1).max(1))
                                .min(chars.len());
                            let partial: String = chars[..upto].iter().collect();
                            let message = Message::new(
                                format!("demo-a-{seq}"),
                                crate::model::Role::Assistant,
                                partial,
                            );
                            if let Some(engine) = root.demo.as_mut() {
                                // Replace the streaming copy in history.
                                let hist = engine
                                    .data
                                    .histories
                                    .entry(thread_owned.clone())
                                    .or_default();
                                if let Some(slot) = hist.iter_mut().find(|m| m.id == message.id) {
                                    *slot = message.clone();
                                } else {
                                    hist.push(message.clone());
                                }
                            }
                            root.state.apply_update(&thread_owned, &message);
                            if root.state.selected.as_deref() == Some(thread_owned.as_str()) {
                                root.transcript.update(cx, |t, cx| t.upsert(message, cx));
                                root.state.note_transcript_upsert();
                            }
                        }
                        cx.notify();
                        true
                    })
                    .unwrap_or(false);
                if !alive {
                    return;
                }
            }
            let _ = this.update(cx, |root, cx| {
                if root.demo_gen != gen {
                    return;
                }
                if let Some(engine) = root.demo.as_mut() {
                    engine.set_working(&thread_owned, false);
                }
                root.state.apply_working(&thread_owned, false);
                root.sync_demo_thread_meta(&thread_owned);
                cx.notify();
            });
        });
        self.demo_task = Some(task);
    }

    // -- Smoke drivers (--poc-smoke / --poc-live-smoke) ---------------------

    pub fn enable_poc_smoke(&mut self) {
        self.smoke = Some(SmokeState::new(SmokeKind::Demo, Duration::from_secs(30)));
    }

    pub fn enable_poc_live_smoke(
        &mut self,
        grant: String,
        thread_id: String,
        expected_origin: String,
        cx: &mut Context<Self>,
    ) {
        let mut smoke = SmokeState::new(SmokeKind::Live, Duration::from_secs(45));
        smoke.expected_origin = Some(expected_origin);
        smoke.expected_thread = Some(thread_id);
        self.smoke = Some(smoke);
        self.expecting_connection = true;
        self.state.mark_connecting();
        self.session.send(Command::ConnectLocal(grant));
        self.sync_panel(cx);
        cx.notify();
    }

    fn smoke_check_origin(&mut self, origin: Option<&str>) {
        let Some(smoke) = self.smoke.as_mut() else {
            return;
        };
        if smoke.kind != SmokeKind::Live {
            return;
        }
        let (Some(expected), Some(got)) = (smoke.expected_origin.clone(), origin) else {
            return;
        };
        if normalize_origin(got) != expected {
            smoke.failure = Some(format!(
                "origin mismatch: expected {expected}, server presented {}",
                normalize_origin(got)
            ));
        }
    }

    /// One smoke step (view borrowed). The driver in `main` draws a real
    /// frame after each step via `Window::draw`, exactly like Phase 0.
    pub fn poc_smoke_pre(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(kind) = self.smoke.as_ref().map(|s| s.kind) else {
            return;
        };
        match kind {
            SmokeKind::Demo => self.poc_demo_smoke_pre(window, cx),
            SmokeKind::Live => self.poc_live_smoke_pre(window, cx),
        }
    }

    fn poc_demo_smoke_pre(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let step = self.smoke.as_ref().map_or(0, |s| s.step);
        match step {
            0 => {
                // Initial Connect panel frame: the driver draws this
                // step through Window::draw (panel incl. native fields)
                // before Demo is entered. Post-step advances to 1.
            }
            1 => {
                // Real Connect screen → explicit Demo intent → chat root.
                self.enter_demo(cx);
                if let Some(smoke) = self.smoke.as_mut() {
                    smoke.step = 2;
                }
            }
            2 => {
                // Sidebar select: pick a thread other than the current one.
                let groups = group_threads(&self.state.projects, &self.state.threads);
                let target: Option<String> = groups
                    .iter()
                    .flat_map(|g| g.threads.iter())
                    .find(|t| Some(&t.id) != self.state.selected.as_ref())
                    .map(|t| t.id.clone());
                if let Some(target) = target {
                    self.select_thread_by_id(&target, window, cx);
                    if let Some(smoke) = self.smoke.as_mut() {
                        smoke.step = 3;
                    }
                }
            }
            3 => {
                // Sidebar new thread in the first project.
                let project_id = group_threads(&self.state.projects, &self.state.threads)
                    .first()
                    .map(|g| g.project.id.clone());
                if let Some(project_id) = project_id {
                    self.new_thread_in_project(&project_id, window, cx);
                    if let Some(smoke) = self.smoke.as_mut() {
                        smoke.new_thread_id = self.state.selected.clone();
                        smoke.step = 4;
                    }
                }
            }
            4 => {
                // Composer draft on the new thread, then switch away and back.
                self.composer
                    .update(cx, |c, cx| c.set_text("smoke draft kept", cx));
                let away: Option<String> = group_threads(&self.state.projects, &self.state.threads)
                    .iter()
                    .flat_map(|g| g.threads.iter())
                    .find(|t| self.state.selected.as_deref() != Some(t.id.as_str()))
                    .map(|t| t.id.clone());
                if let Some(away) = away {
                    self.select_thread_by_id(&away, window, cx);
                    if let Some(smoke) = self.smoke.as_mut() {
                        smoke.step = 5;
                    }
                }
            }
            5 => {
                let back = self.smoke.as_ref().and_then(|s| s.new_thread_id.clone());
                if let Some(back) = back {
                    self.select_thread_by_id(&back, window, cx);
                    let draft = self.composer.read(cx).draft();
                    if draft == "smoke draft kept" {
                        if let Some(smoke) = self.smoke.as_mut() {
                            smoke.draft_preserved = true;
                            smoke.step = 6;
                        }
                    }
                }
            }
            6 => {
                self.composer.update(cx, |c, cx| {
                    c.set_text("Please run the tests for the timeline smoke", cx)
                });
                if let Some(smoke) = self.smoke.as_mut() {
                    smoke.sent_user_text =
                        Some("Please run the tests for the timeline smoke".to_string());
                }
                self.submit_from_button(window, cx);
                if let Some(smoke) = self.smoke.as_mut() {
                    smoke.step = 7;
                }
            }
            7 => {
                // Wait for the simulated reply to finish (working clears).
                let selected = self.state.selected.clone().unwrap_or_default();
                if !self.state.is_working(&selected) && self.state.message_count(&selected) >= 2 {
                    if let Some(smoke) = self.smoke.as_mut() {
                        smoke.step = 8;
                    }
                }
            }
            8 => {
                // Exercise Jump through the transcript, then finish in post.
                self.jump_action(cx);
                if let Some(smoke) = self.smoke.as_mut() {
                    smoke.step = 9;
                }
            }
            _ => {}
        }
    }

    fn poc_live_smoke_pre(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let step = self.smoke.as_ref().map_or(0, |s| s.step);
        let expected_thread = self
            .smoke
            .as_ref()
            .and_then(|s| s.expected_thread.clone())
            .unwrap_or_default();
        let connected_chat = self.state.screen == Screen::Chat
            && self.state.source == Some(Source::Live)
            && !self.state.projects.is_empty();
        let needs_select = self.state.selected.as_deref() != Some(expected_thread.as_str())
            && self.state.thread_by_id(&expected_thread).is_some();
        let evidence_ready = self.state.history_seen(&expected_thread)
            && self.state.has_messages(&expected_thread)
            && self.state.msg_evidence.contains_key(&expected_thread);
        match step {
            0 if connected_chat && needs_select => {
                self.select_thread_by_id(&expected_thread, window, cx);
                if let Some(smoke) = self.smoke.as_mut() {
                    smoke.step = 1;
                }
            }
            0 if connected_chat => {
                if let Some(smoke) = self.smoke.as_mut() {
                    smoke.step = 1;
                }
            }
            1 if evidence_ready => {
                if let Some(smoke) = self.smoke.as_mut() {
                    smoke.step = 2;
                }
            }
            _ => {}
        }
    }

    /// After one explicit draw: count it, evaluate pass/fail, exit like
    /// the Phase 0 drivers. Returns true when finished (process exits,
    /// so this is only defensive).
    pub fn poc_smoke_post(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(smoke) = self.smoke.as_mut() else {
            return true;
        };
        smoke.draws += 1;
        let draws = smoke.draws;
        let failure = smoke.failure.clone();
        let expired = smoke.expired();
        let kind = smoke.kind;
        let step = smoke.step;
        use std::io::Write;
        if let Some(reason) = failure {
            println!("poc-smoke: FAIL {reason}");
            println!("poc-smoke: draws={draws}");
            let _ = std::io::stdout().flush();
            std::process::exit(2);
        }
        if expired {
            match kind {
                SmokeKind::Demo => {
                    println!("poc-smoke: FAIL timeout at step {step}");
                    println!("poc-smoke: draws={draws} screen={:?}", self.state.screen);
                }
                SmokeKind::Live => {
                    println!("poc-live-smoke: FAIL timeout at step {step}");
                    println!(
                        "poc-live-smoke: draws={draws} screen={:?}",
                        self.state.screen
                    );
                    if let Some(error) = &self.state.error {
                        println!("poc-live-smoke: status={error}");
                    }
                }
            }
            let _ = std::io::stdout().flush();
            std::process::exit(2);
        }
        match kind {
            SmokeKind::Demo => {
                if step == 0 {
                    // The frame just drawn was the initial Connect panel
                    // (native fields included); record it, then proceed.
                    smoke.connect_drawn = true;
                    smoke.step = 1;
                    return false;
                }
                if step >= 9 && draws >= 9 {
                    let selected = self.state.selected.clone().unwrap_or_default();
                    println!("poc-smoke: PASS");
                    println!("poc-smoke: mode=demo");
                    println!("poc-smoke: connect_drawn={}", smoke.connect_drawn);
                    println!("poc-smoke: projects={}", self.state.projects.len());
                    println!("poc-smoke: threads={}", self.state.threads.len());
                    println!("poc-smoke: selected={selected}");
                    println!("poc-smoke: new_thread={:?}", smoke.new_thread_id);
                    println!("poc-smoke: draft_preserved={}", smoke.draft_preserved);
                    println!(
                        "poc-smoke: messages_in_selected={}",
                        self.state.message_count(&selected)
                    );
                    println!(
                        "poc-smoke: transcript_replaces={} transcript_upserts={}",
                        self.state.transcript_replaces, self.state.transcript_upserts
                    );
                    println!("poc-smoke: draws={draws}");
                    let _ = std::io::stdout().flush();
                    std::process::exit(0);
                }
            }
            SmokeKind::Live => {
                if step >= 2 && draws >= 3 {
                    let expected = smoke.expected_thread.clone().unwrap_or_default();
                    let project = self.state.projects.first();
                    let thread = self.state.thread_by_id(&expected);
                    let evidence = self.state.msg_evidence.get(&expected).cloned();
                    if let (Some(p), Some(t), Some((mid, role, len))) = (project, thread, evidence)
                    {
                        println!("poc-live-smoke: PASS");
                        println!(
                            "poc-live-smoke: origin={}",
                            self.state.origin.as_deref().unwrap_or_default()
                        );
                        println!(
                            "poc-live-smoke: environment_id={}",
                            self.state.environment_id.as_deref().unwrap_or_default()
                        );
                        println!("poc-live-smoke: project_id={}", p.id);
                        println!("poc-live-smoke: project_name={}", p.name);
                        println!("poc-live-smoke: thread_id={}", t.id);
                        println!("poc-live-smoke: thread_title={}", t.title);
                        println!("poc-live-smoke: message_id={mid}");
                        println!("poc-live-smoke: message_role={role}");
                        println!("poc-live-smoke: message_text_len={len}");
                        println!("poc-live-smoke: draws={draws}");
                        let _ = std::io::stdout().flush();
                        std::process::exit(0);
                    }
                }
            }
        }
        let _ = cx;
        false
    }

    /// Draw one frame explicitly (same pattern as Phase 0's drivers).
    /// Callers invoke from a window update that does not borrow this view.
    pub fn draw_window(window: &mut Window, cx: &mut gpui::App) {
        let arena_clear = window.draw(cx);
        arena_clear.clear(cx);
    }

    // -- Render -------------------------------------------------------------

    /// One compact sidebar thread row (Electron's folder variant):
    /// a 28px line on the list's 32px pitch — provider mark, nested
    /// disclosure when the thread has children, a status dot for
    /// failed/waiting, then the single ellipsized title — indented
    /// as Electron indents folder rows: a 22px base for the folder
    /// root plus 22px per nesting level, capped at four steps so
    /// deep rows keep a legible title in the 256px sidebar, with
    /// the elbow marker before the mark. Working titles sweep via
    /// `shimmer::title` (no static
    /// dot in normal motion; the dot is Electron's reduced-motion
    /// cue and its closed-folder aggregate). Settled rows recede
    /// to the secondary label at 70% (settled parents at 75% ink),
    /// restored to ink on hover because the static title inherits
    /// the row color.
    fn thread_row_at(
        &self,
        row: &nesting::Row,
        selected: bool,
        palette: Palette,
        cx: &mut Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        let thread = &row.thread;
        let depth = row.depth;
        let has_children = row.has_children;
        let nested_collapsed = row.collapsed;
        let colors = sidebar::SideColors::new(palette.dark);
        let working = sidebar::shimmer_working(thread, cx.reduce_motion());
        let id = thread.id.clone();
        let title = thread.title.clone();
        let provider_id = thread
            .meta
            .driver
            .clone()
            .or_else(|| thread.meta.provider.clone())
            .filter(|p| !p.trim().is_empty());
        let receding = thread.meta.settled && !selected;
        // Electron folder title: receding rows read ink at 75%
        // (parents included), restored to full ink on hover.
        let title_color = if receding {
            sidebar::mix(colors.ink, colors.surface, 0.75)
        } else {
            colors.ink
        };
        let has_error = self.thread_errors.contains_key(&thread.id);
        // Painting only: a collapsed row hiding the selected
        // thread reads selected too. Selection itself is unchanged.
        let paint_selected = selected || row.selected_descendant;
        // Electron folder indent: 22px base (depth 1) plus 22px per
        // nesting level, capped at four steps (88px) so deep rows
        // keep a legible title in the 256px sidebar.
        let indent = (depth + 1).min(4) as f32 * 22.;
        // Deep rows trade cues for title room: past the first
        // nesting level the elbow marker drops, and at depth 3+
        // gaps and side padding shrink too, so a crowded row
        // (children, disclosure, provider, Retry) still leaves
        // the title a legible one-line slot.
        let show_marker = depth == 1;
        let row_gap = if depth >= 3 { 3. } else { 6. };
        let row_px = if depth >= 3 {
            4.
        } else if depth > 0 {
            10.
        } else {
            8.
        };
        let primary = self.state.primary_env();
        let click_id = id.clone();
        let mouse_id = id.clone();
        let bounds_id = id.clone();
        let bounds_title = title.clone();
        // Handlers go through `cx.listener`, which receives the window
        // GPUI supplies for this input event. The old path called
        // `weak.update_in(cx, ..)` here, re-borrowing the current
        // window during input handling, which silently failed.
        let mut row = div()
            .id(format!("poc-thread:{id}"))
            .relative()
            .flex_none()
            .h(px(28.))
            .ml(px(indent))
            .flex()
            .items_center()
            .gap(px(row_gap))
            .px(px(row_px))
            .rounded_md()
            .cursor_pointer()
            .text_sm()
            .text_color(rgb(title_color))
            .font_weight(if receding {
                FontWeight::NORMAL
            } else {
                FontWeight::MEDIUM
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, _window, _cx| {
                    crate::diagnostics::record("mouse-down", Some(&mouse_id));
                    if this.record_rows {
                        clicks::record_mouse_down(&mouse_id);
                    }
                }),
            )
            .on_click(cx.listener(move |this, _ev, window, cx| {
                if this.click_smoke {
                    // Click-smoke only: reproduce the legacy re-entrant
                    // re-borrow with a no-op closure and report whether
                    // it failed, before the corrected handling below.
                    let weak = cx.entity().downgrade();
                    let failed = weak.update_in(cx, |_, _, _| ()).is_err();
                    println!("legacy_window_reborrow_failed={failed}");
                }
                crate::diagnostics::record("row-click", Some(&click_id));
                this.select_thread_by_id(&click_id, window, cx);
            }));
        row = if paint_selected {
            let mut row = row.bg(rgb(colors.selected));
            if !palette.dark {
                // Light selection carries a 1px inset border at 70%.
                row = row.border_1().border_color(rgb(sidebar::mix(
                    colors.border,
                    colors.selected,
                    0.7,
                )));
            }
            row
        } else if receding {
            row.hover(|s| s.bg(rgb(colors.hover)).text_color(rgb(colors.ink)))
        } else {
            row.hover(|s| s.bg(rgb(colors.hover)))
        };
        if show_marker {
            row = row.child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .child(sidebar::nested_marker(colors.muted)),
            );
        }
        if let Some(provider_id) = &provider_id {
            // marks::icon carries its own 60% opacity.
            row = row.child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .child(marks::icon(provider_id, palette.dark)),
            );
        }
        if has_children {
            let parent_key = nesting::parent_key(&id);
            let nested_record_id = format!("__nested__{id}");
            let nested_mouse = nested_record_id.clone();
            let nested_bounds_title = title.clone();
            let toggle_key = parent_key.clone();
            let mut toggle = div()
                .id(format!("poc-nested-toggle:{id}"))
                .relative()
                .flex_none()
                .w(px(20.))
                .h(px(20.))
                .flex()
                .items_center()
                .justify_center()
                .rounded_md()
                .cursor_pointer()
                .hover(|s| s.bg(rgb(colors.hover)))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _ev, _window, cx| {
                        if this.record_rows {
                            clicks::record_mouse_down(&nested_mouse);
                        }
                        cx.stop_propagation();
                    }),
                )
                .on_click(cx.listener(move |this, _ev, _window, cx| {
                    cx.stop_propagation();
                    this.state.toggle_collapsed(&toggle_key);
                    this.save_folds();
                    cx.notify();
                }))
                .child(
                    div()
                        .text_sm()
                        .text_color(rgb(colors.muted))
                        .child(if nested_collapsed { "▸" } else { "▾" }.to_string()),
                );
            toggle = self.with_row_canvas(toggle, &nested_record_id, &nested_bounds_title, None);
            row = row.child(toggle);
        }
        if thread.meta.failed {
            row = row.child(
                div()
                    .flex_none()
                    .w(px(6.))
                    .h(px(6.))
                    .rounded_full()
                    .bg(rgb(colors.red)),
            );
        } else if thread.meta.waiting {
            row = row.child(
                div()
                    .flex_none()
                    .w(px(6.))
                    .h(px(6.))
                    .rounded_full()
                    .bg(rgb(colors.amber)),
            );
        }
        // Width budget for the peer label: the 256px sidebar less
        // the list's 8px side padding (240px), this row's indent
        // and side padding. The label takes what the leading cues,
        // trailing cues, and the title reserve leave; the title
        // then ellipsizes into whatever remains.
        let content_w = 240. - indent - row_px * 2.;
        let peer_present = crate::tree::linked(&id)
            .is_some_and(|(env, _)| env != primary.as_str());
        let leading_w = (if show_marker { 14. + row_gap } else { 0. })
            + (if provider_id.is_some() {
                14. + row_gap
            } else {
                0.
            })
            + (if has_children { 20. + row_gap } else { 0. })
            + (if thread.meta.failed || thread.meta.waiting {
                6. + row_gap
            } else {
                0.
            });
        // The Error label shows only when the title reserve still
        // fits beside it; crowded rows keep the red Retry alone
        // (with the failed dot) so the title stays legible.
        let show_error = has_error
            && content_w
                - leading_w
                - sidebar::error_retry_w(row_gap)
                - if peer_present { row_gap } else { 0. }
                >= sidebar::TITLE_RESERVE_W;
        let trailing_w = if has_error {
            if show_error {
                sidebar::error_retry_w(row_gap)
            } else {
                sidebar::retry_w(row_gap)
            }
        } else {
            0.
        };
        let peer_max = sidebar::peer_label_max(content_w, leading_w, trailing_w);
        // One-line shrinkable title slot: no minimum width, so it
        // ellipsizes instead of pushing trailing cues out. In smoke
        // modes the slot paints a geometry receipt under
        // `__title__<scoped key>` on its actual bounds.
        let title_slot = div()
            .relative()
            .flex()
            .flex_1()
            .min_w(px(0.))
            .child(shimmer::title(
                title.clone(),
                title_color,
                colors.sweep_muted,
                working,
                &self.shimmer,
                cx,
            ));
        let title_slot =
            self.with_row_canvas(title_slot, &format!("__title__{id}"), &title, None);
        row = row.child(title_slot);
        if let Some((env, _)) = crate::tree::linked(&id) {
            if env != primary.as_str() {
                let label = self.state.peer_for(&env).map_or_else(
                    || "Remote".to_string(),
                    |peer| {
                        if peer.label.trim().is_empty() {
                            "Remote".to_string()
                        } else {
                            peer.label.clone()
                        }
                    },
                );
                row = row.child(
                    div()
                        .flex_none()
                        .max_w(px(peer_max))
                        .min_w(px(0.))
                        .truncate()
                        .text_xs()
                        .text_color(rgb(colors.muted))
                        .child(label),
                );
            }
        }
        if show_error {
            row = row.child(
                div()
                    .flex_none()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(colors.red))
                    .child("Error"),
            );
        }
        if has_error {
            row = row.child(self.row_retry_button(&id, colors, cx));
        }
        if self.record_rows {
            row = row.child(
                gpui::canvas(
                    move |bounds, _window, _cx| {
                        clicks::record_row(&bounds_id, &bounds_title, bounds);
                    },
                    |_bounds, _state, _window, _cx| {},
                )
                .absolute()
                .inset_0(),
            );
        }
        row
    }

    fn render_sidebar(
        &mut self,
        palette: Palette,
        cx: &mut Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        let colors = sidebar::SideColors::new(palette.dark);
        // Local suite members render nested under their suite and
        // Maestro threads under the Maestro folder: neither is
        // duplicated in the projects list. Grouping (No project
        // last, empty projects kept, latest-activity order) and
        // per-thread nesting (settled filtering with ancestors
        // kept) belong to `nesting`; the groups it returns carry
        // every project thread unfiltered so selected, working,
        // and waiting rows survive exactly as Electron keeps them.
        let project_threads: Vec<crate::session::Thread> = self
            .state
            .threads
            .iter()
            .filter(|t| !self.state.excluded_from_projects(t))
            .cloned()
            .collect();
        let mut groups = nesting::groups(&self.state.projects, &project_threads);
        // The reserved suites/maestro projects never render as
        // regular folders: their dedicated sections own those
        // threads, and they must not offer new-thread creation.
        groups.retain(|g| g.project.id != MAESTRO_PROJECT_ID && g.project.id != SUITES_PROJECT_ID);
        let mut entries: Vec<(state::ProjectGroup, Vec<nesting::Row>)> = Vec::new();
        for group in groups {
            let rows = nesting::rows(
                &group.threads,
                &self.state.collapsed,
                self.show_settled,
                self.state.selected.as_deref(),
            );
            // Hide a folder left empty only because every thread
            // settled out of view; genuinely empty projects (and
            // projects whose threads all live under a suite) keep
            // their folder and its + New affordance.
            if group.threads.is_empty() || !rows.is_empty() {
                entries.push((group, rows));
            }
        }
        let selected = self.state.selected.clone();
        let mut list = div()
            .id("poc-sidebar-scroll")
            .flex()
            .flex_col()
            .flex_1()
            .min_h(px(0.))
            .gap_1()
            .px(px(8.))
            .pb(px(10.))
            .overflow_y_scroll()
            .track_scroll(&self.sidebar_scroll);
        // Dedicated directory sections first (Suites expanded by
        // default so its rows stay discoverable, Maestro always
        // visible), then the project folders, No project last.
        if self.state.source == Some(Source::Live) || self.state.directory.is_some() {
            list = list.child(self.render_suites_section(palette, cx));
        }
        list = list.child(self.render_maestro_section(palette, cx));
        // Threads section heading (Electron `sidebar-threads-header`):
        // 12px medium muted label under a 12px chevron. Static in
        // the POC: it never folds the project folders below it.
        let threads_toggle = div()
            .id("poc-threads-section-toggle")
            .flex_1()
            .min_w(px(0.))
            .flex()
            .items_center()
            .gap_1()
            .h(px(32.))
            .child(
                div()
                    .flex_none()
                    .w(px(20.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(colors.muted))
                            .child("▾".to_string()),
                    ),
            )
            .child(
                div()
                    .min_w(px(0.))
                    .truncate()
                    .text_xs()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(colors.muted))
                    .child("Threads"),
            );
        let threads_header = div()
            .flex_none()
            .flex()
            .items_center()
            .gap_1()
            .h(px(32.))
            .px(px(4.))
            .mt(px(8.))
            .child(threads_toggle);
        let threads_header = self.with_row_canvas(
            threads_header,
            "__threads-section__",
            "Threads",
            None,
        );
        list = list.child(threads_header);
        for (group, rows) in &entries {
            let project_id = group.project.id.clone();
            let collapsed = self.state.collapsed.contains(&project_id);
            let chevron = if collapsed { "▸" } else { "▾" };
            // Closed-folder aggregate dot: the most urgent hidden
            // state (attention, then failed, then working).
            let dot_color = if collapsed {
                if group.threads.iter().any(|t| t.meta.waiting) {
                    Some(colors.amber)
                } else if group.threads.iter().any(|t| t.meta.failed) {
                    Some(colors.red)
                } else if group.threads.iter().any(|t| t.sidebar_working()) {
                    Some(colors.blue)
                } else {
                    None
                }
            } else {
                None
            };
            // Reserved suites/maestro projects never offer
            // new-thread creation (defense in depth: their groups
            // are already dropped above), and the trailing
            // No-project group has no + New either.
            let known_project = !project_id.is_empty()
                && project_id != MAESTRO_PROJECT_ID
                && project_id != SUITES_PROJECT_ID
                && self.state.projects.iter().any(|p| p.id == project_id);
            // Electron folder header: the chevron and the name are
            // separate toggle targets (20px chevron button, 28px
            // name button at 8px gap); known projects reserve 28px
            // of trailing padding for the absolute new-thread
            // button, keeping the status dot and hidden count clear
            // of it.
            let toggle_id = project_id.clone();
            let name_toggle_id = project_id.clone();
            let mut folder = div()
                .id(format!("poc-folder:{project_id}"))
                .relative()
                .flex_none()
                .flex()
                .items_center()
                .gap(px(2.))
                .h(px(32.))
                .pr(px(if known_project { 28. } else { 4. }))
                .child(
                    div()
                        .id(format!("poc-folder-toggle:{project_id}"))
                        .flex_none()
                        .w(px(20.))
                        .h(px(20.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded_md()
                        .cursor_pointer()
                        .hover(|s| s.bg(rgb(colors.hover)))
                        .on_click(cx.listener(move |this, _ev, _window, cx| {
                            cx.stop_propagation();
                            this.state.toggle_collapsed(&toggle_id);
                            this.save_folds();
                            cx.notify();
                        }))
                        .child(
                            div()
                                .text_sm()
                                .text_color(rgb(colors.muted))
                                .child(chevron.to_string()),
                        ),
                )
                .child(
                    div()
                        .id(format!("poc-folder-name:{project_id}"))
                        .flex_1()
                        .min_w(px(0.))
                        .h(px(28.))
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .pl(px(4.))
                        .rounded_md()
                        .cursor_pointer()
                        .hover(|s| s.bg(rgb(colors.hover)))
                        .on_click(cx.listener(move |this, _ev, _window, cx| {
                            cx.stop_propagation();
                            this.state.toggle_collapsed(&name_toggle_id);
                            this.save_folds();
                            cx.notify();
                        }))
                        .child(sidebar::folder_glyph(colors.muted, colors.surface))
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.))
                                .truncate()
                                .text_sm()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(rgb(colors.ink))
                                .child(group.project.name.clone()),
                        ),
                );
            let show_count = collapsed && !group.threads.is_empty();
            if dot_color.is_some() || show_count {
                let mut trailing = div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .pr(px(4.));
                if let Some(dot) = dot_color {
                    trailing = trailing.child(
                        div()
                            .flex_none()
                            .w(px(6.))
                            .h(px(6.))
                            .rounded_full()
                            .bg(rgb(dot)),
                    );
                }
                if show_count {
                    trailing = trailing.child(
                        div()
                            .flex_none()
                            .text_xs()
                            .text_color(rgb(colors.muted))
                            .child(group.threads.len().to_string()),
                    );
                }
                folder = folder.child(trailing);
            }
            let folder = if known_project {
                let new_id = project_id.clone();
                let new_button = div()
                    .id(format!("poc-new-thread:{project_id}"))
                    .absolute()
                    .right(px(4.))
                    .top(px(6.))
                    .flex_none()
                    .w(px(20.))
                    .h(px(20.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded_md()
                    .text_sm()
                    .text_color(rgb(colors.muted))
                    .cursor_pointer()
                    .hover(|s| s.bg(rgb(colors.selected)).text_color(rgb(colors.ink)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |_this, _ev, _window, cx| {
                            cx.stop_propagation();
                        }),
                    )
                    .on_click(cx.listener(move |this, _ev, window, cx| {
                        cx.stop_propagation();
                        this.new_thread_in_project(&new_id, window, cx);
                    }))
                    .child("+");
                folder.child(self.with_action_probe(new_button, "new", cx))
            } else {
                folder
            };
            let folder = self.with_row_canvas(
                folder,
                &format!("__folder__{project_id}"),
                &group.project.name,
                None,
            );
            list = list.child(folder);
            if !collapsed {
                for row in rows {
                    let is_selected = selected.as_deref() == Some(row.thread.id.as_str());
                    list = list.child(self.thread_row_at(row, is_selected, palette, cx));
                }
            }
        }
        if entries.is_empty() {
            let text = if self.state.threads.is_empty() {
                "No projects yet."
            } else {
                "No visible threads."
            };
            list = list.child(
                div()
                    .px(px(8.))
                    .py(px(10.))
                    .text_sm()
                    .text_color(rgb(colors.muted))
                    .child(text),
            );
        }
        list
    }

    fn render_chat_center(&mut self, palette: Palette, cx: &mut Context<Self>) -> gpui::Div {
        let selected_id = self.state.selected.clone();
        let mut center = div()
            .flex()
            .flex_col()
            .flex_1()
            .min_w(px(0.))
            .min_h(px(0.))
            .bg(rgb(palette.paper));

        // Load-earlier row (root-owned per the transcript contract).
        let show_older = selected_id
            .as_deref()
            .is_some_and(|id| self.state.has_more.get(id).copied() == Some(true));
        if show_older {
            let loading = self.state.loading_older;
            center = center.child(
                div()
                    .flex_none()
                    .flex()
                    .justify_center()
                    .py(px(6.))
                    .border_b_1()
                    .border_color(rgb(palette.border))
                    .child(
                        button_base("poc-load-earlier")
                            .h(px(24.))
                            .text_xs()
                            .text_color(rgb(palette.indigo))
                            .hover(|s| s.bg(rgb(palette.indigo_tint)))
                            .on_click(cx.listener(|this, _ev, _window, cx| {
                                this.load_older_action(cx);
                            }))
                            .child(if loading {
                                "Loading earlier…"
                            } else {
                                "Load earlier"
                            }),
                    ),
            );
        }

        // Pending approval/input requests render as the sticky
        // trailing rows immediately after the transcript area below
        // (`render_pending_rows`), still inside the timeline column
        // and above the composer — not in the composer area.

        // Transcript area with its loading/error/empty states. A thread
        // error or pending load never shows the previous timeline.
        let loading = self.state.loading_thread;
        let has_messages = selected_id
            .as_deref()
            .is_some_and(|id| self.state.has_messages(id));
        let seen = selected_id
            .as_deref()
            .is_some_and(|id| self.state.history_seen(id));
        let thread_error = selected_id
            .as_deref()
            .and_then(|id| self.thread_errors.get(id))
            .cloned();
        let at_bottom = self.transcript.read(cx).at_bottom();
        let mut transcript_area = div().relative().flex_1().min_h(px(0.)).overflow_hidden();
        if selected_id.is_none() {
            transcript_area = transcript_area.child(
                div()
                    .size_full()
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap_2()
                    .child(
                        div()
                            .text_base()
                            .text_color(rgb(palette.slate))
                            .child("No threads yet."),
                    ),
            );
            if self.state.source == Some(Source::Live) {
                transcript_area = transcript_area.child(
                    button_base("poc-reconnect-empty")
                        .border_1()
                        .border_color(rgb(palette.border))
                        .text_color(rgb(palette.navy))
                        .on_click(cx.listener(|this, _ev, _window, cx| {
                            this.reconnect_action(cx);
                        }))
                        .child("Reconnect"),
                );
            }
        } else if let Some(error) = thread_error {
            let error_id = selected_id.clone().unwrap_or_default();
            transcript_area = transcript_area.child(
                div()
                    .size_full()
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap_2()
                    .px(px(16.))
                    .child(
                        div()
                            .text_base()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(palette.error_text))
                            .child("Couldn't load this thread."),
                    )
                    .child(
                        div()
                            .w_full()
                            .max_w(px(480.))
                            .text_sm()
                            .text_color(rgb(palette.error_text))
                            .child(error),
                    )
                    .child(
                        button_base("poc-thread-retry")
                            .border_1()
                            .border_color(rgb(palette.error_border))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(palette.error_text))
                            .hover(|s| s.bg(rgb(palette.error_bg)))
                            .on_click(cx.listener(move |this, _ev, _window, cx| {
                                this.retry_thread_action(&error_id, cx);
                            }))
                            .child("Retry"),
                    ),
            );
        } else if loading && !has_messages {
            transcript_area = transcript_area.child(
                div()
                    .size_full()
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_sm()
                    .text_color(rgb(palette.slate))
                    .child("Loading conversation…"),
            );
        } else if seen && !has_messages {
            transcript_area = transcript_area.child(
                div()
                    .size_full()
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_sm()
                    .text_color(rgb(palette.slate))
                    .child("Send a message to start the conversation."),
            );
        } else {
            transcript_area = transcript_area.child(self.transcript.clone());
            if !at_bottom {
                transcript_area = transcript_area.child(
                    div().absolute().bottom(px(12.)).right(px(12.)).child(
                        button_base("poc-jump-latest")
                            .bg(rgb(palette.button))
                            .text_color(rgb(palette.on_button))
                            .font_weight(FontWeight::SEMIBOLD)
                            .on_click(cx.listener(|this, _ev, _window, cx| {
                                this.jump_action(cx);
                            }))
                            .child("↓ Jump to latest"),
                    ),
                );
            }
        }
        center = center.child(transcript_area);
        // Sticky trailing pending rows within the timeline area:
        // flex-none below the scrollable transcript, so the strip
        // stays put while the transcript scrolls, and the composer
        // area remains the next sibling in the center column.
        center = center.child(self.render_pending_rows(palette, cx));
        center
    }

    /// Real-hit smoke probe for the actions driver: when
    /// `actions_smoke` is on, paint a bounds canvas over the element
    /// and record every real left mouse-down on it under `id` (the
    /// same paint-canvas + listener pattern as the click smokes).
    /// Completely inert otherwise — no canvas, no listener.
    fn with_action_probe(
        &self,
        element: gpui::Stateful<gpui::Div>,
        id: &'static str,
        cx: &mut Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        if !self.actions_smoke {
            return element;
        }
        element
            .relative()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |_this, _ev, _window, _cx| {
                    actions::down(id);
                }),
            )
            .child(
                gpui::canvas(
                    move |bounds, _window, _cx| {
                        actions::record(id, bounds);
                    },
                    |_bounds, _state, _window, _cx| {},
                )
                .absolute()
                .inset_0(),
            )
    }

    fn render_composer_area(&mut self, palette: Palette, cx: &mut Context<Self>) -> gpui::Div {
        let selected_id = self.state.selected.clone().unwrap_or_default();
        let working = self.state.is_working(&selected_id);
        let draft_empty = self.composer.read(cx).text().trim().is_empty();

        // Lane-constrained by the caller: no full-width top border or
        // padding here. The single rounded composer surface below is
        // the only border in this area; banners keep their own.
        let mut area = div()
            .flex_none()
            .flex()
            .flex_col()
            .py(px(8.))
            .gap_2();

        if let Some(failed) = self.state.failed_for(&selected_id).cloned() {
            let fid = selected_id.clone();
            let retry_button = self.with_action_probe(
                button_base("poc-retry-send")
                    .h(px(24.))
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(palette.demo_text))
                    .on_click(cx.listener(|this, _ev, _window, cx| {
                        this.retry_action(cx);
                    }))
                    .child("Retry send"),
                "retry-send",
                cx,
            );
            area = area.child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .px(px(10.))
                    .py(px(6.))
                    .rounded_md()
                    .bg(rgb(palette.demo_bg))
                    .border_1()
                    .border_color(rgb(palette.demo_border))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.))
                            .truncate()
                            .text_sm()
                            .text_color(rgb(palette.demo_text))
                            .child(format!("Couldn't send that message. {}", failed.reason)),
                    )
                    .child(retry_button)
                    .child(
                        button_base("poc-dismiss-failed")
                            .h(px(24.))
                            .text_xs()
                            .text_color(rgb(palette.demo_text))
                            .on_click(cx.listener(move |this, _ev, _window, cx| {
                                this.state.clear_failed(&fid);
                                cx.notify();
                            }))
                            .child("Dismiss"),
                    ),
            );
        }

        // Uncertain delivery: the original text stays fully visible
        // with its reason, but there is deliberately no retry — the
        // server may already have accepted that exact text.
        if let Some(uncertain) = self.state.uncertain_for(&selected_id).cloned() {
            let uid = selected_id.clone();
            area = area.child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .px(px(10.))
                    .py(px(6.))
                    .rounded_md()
                    .bg(rgb(palette.demo_bg))
                    .border_1()
                    .border_color(rgb(palette.demo_border))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.))
                                    .truncate()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(palette.demo_text))
                                    .child(format!(
                                        "Couldn't confirm that message was sent. {}",
                                        uncertain.reason
                                    )),
                            )
                            .child(
                                button_base("poc-dismiss-uncertain")
                                    .h(px(24.))
                                    .text_xs()
                                    .text_color(rgb(palette.demo_text))
                                    .on_click(cx.listener(move |this, _ev, _window, cx| {
                                        this.state.clear_uncertain(&uid);
                                        cx.notify();
                                    }))
                                    .child("Dismiss"),
                            ),
                    )
                    .child(
                        div()
                            .text_sm()
                            .text_color(rgb(palette.demo_text))
                            .child(uncertain.text),
                    ),
            );
        }

        if let Some(error) = self.state.error.clone() {
            let is_live = self.state.source == Some(Source::Live);
            let mut banner = div()
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .px(px(10.))
                .py(px(6.))
                .rounded_md()
                .bg(rgb(palette.error_bg))
                .border_1()
                .border_color(rgb(palette.error_border))
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.))
                        .truncate()
                        .text_sm()
                        .text_color(rgb(palette.error_text))
                        .child(error),
                );
            if is_live {
                banner = banner.child(
                    button_base("poc-reconnect-error")
                        .h(px(24.))
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(palette.error_text))
                        .on_click(cx.listener(|this, _ev, _window, cx| {
                            this.reconnect_action(cx);
                        }))
                        .child("Reconnect"),
                );
            }
            banner = banner.child(
                button_base("poc-dismiss-error")
                    .h(px(24.))
                    .text_xs()
                    .text_color(rgb(palette.error_text))
                    .on_click(cx.listener(|this, _ev, _window, cx| {
                        this.state.dismiss_error();
                        cx.notify();
                    }))
                    .child("Dismiss"),
            );
            area = area.child(banner);
        } else if self.state.reconnecting && self.state.source == Some(Source::Live) {
            area = area.child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .px(px(10.))
                    .py(px(6.))
                    .rounded_md()
                    .bg(rgb(palette.indigo_tint))
                    .border_1()
                    .border_color(rgb(palette.border))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.))
                            .truncate()
                            .text_sm()
                            .text_color(rgb(palette.navy))
                            .child("Connection lost — reconnecting…"),
                    )
                    .child(
                        button_base("poc-reconnect-now")
                            .h(px(24.))
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(palette.indigo))
                            .on_click(cx.listener(|this, _ev, _window, cx| {
                                this.session.send(Command::ForceReconnect);
                                cx.notify();
                            }))
                            .child("Reconnect now"),
                    ),
            );
        }

        // Provider/model pickers and the new-thread confirm step
        // (controls owner). Rendered above the composer even with
        // no thread selected, so creating a thread works before any
        // selection exists. Pending approval/input request cards
        // are NOT here: they render as the timeline's sticky
        // trailing rows (`render_pending_rows` in the chat center).
        // While the confirm sheet is open, caption its project and
        // server openly above it (see `new_thread_target_caption`).
        if let Some(project_id) = self.new_sheet_project.clone() {
            area = area.child(
                div()
                    .px(px(2.))
                    .text_sm()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(palette.navy))
                    .child(self.new_thread_target_caption(&project_id)),
            );
        }
        // One controls render, placed after its own stale-sheet drop:
        // the confirm sheet stays above the surface at lane width;
        // the pickers sit inside the surface, below the input.
        let controls = self.render_controls(palette, cx);
        let sheet_open = self.new_sheet_project.is_some();

        let send_button = if working {
            button_base("poc-interrupt")
                .bg(rgb(palette.error_bg))
                .border_1()
                .border_color(rgb(palette.error_border))
                .text_color(rgb(palette.error_text))
                .font_weight(FontWeight::SEMIBOLD)
                .on_click(cx.listener(|this, _ev, _window, cx| {
                    this.handle_composer_cancel(cx);
                }))
                .child("Interrupt")
        } else if draft_empty {
            button_base("poc-send")
                .bg(rgb(palette.hover_bg))
                .text_color(rgb(palette.slate))
                .child("Send")
        } else {
            button_base("poc-send")
                .bg(rgb(palette.button))
                .text_color(rgb(palette.on_button))
                .font_weight(FontWeight::SEMIBOLD)
                .hover(|s| s.bg(rgb(palette.button_hover)))
                .on_click(cx.listener(|this, _ev, window, cx| {
                    this.submit_from_button(window, cx);
                }))
                .child("Send")
        };
        let send_button =
            self.with_action_probe(send_button, if working { "interrupt" } else { "send" }, cx);

        let mut controls = Some(controls);
        if sheet_open {
            area = area.child(controls.take().expect("controls render"));
        }
        // The one composer surface (web `ComposerSurface`): a single
        // 16px-rounded thin border, input first, controls below with
        // Send/interrupt pinned right. The composer entity draws no
        // border of its own, so nothing nests a second one. No
        // keyboard-hint line: the native editor keeps its keys.
        let footer_controls = match controls.take() {
            Some(controls) => div().flex_1().min_w(px(0.)).child(controls),
            None => div().flex_1().min_w(px(0.)),
        };
        area.child(
            div()
                .flex()
                .flex_col()
                .gap_2()
                .px(px(12.))
                .py(px(8.))
                .rounded_2xl()
                .border_1()
                .border_color(rgb(palette.border))
                .bg(rgb(palette.paper))
                .child(self.composer.clone())
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(footer_controls)
                        .child(send_button),
                ),
        )
    }
}

impl Render for PocRoot {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // Fresh frame for the working-title shimmer: clear its
        // painted flag. A visible working prepaint this frame sets
        // it again; an outstanding timer that fires without it is
        // stale (last working row clipped/collapsed/resolved, or
        // the window hidden) and must not tick or notify.
        self.shimmer.begin_frame();
        if self.pending_focus && self.state.screen == Screen::Chat {
            self.pending_focus = false;
            self.focus_composer(window, cx);
        }
        let palette = Palette::for_window(window);
        let root = div()
            .id("poc-root")
            .flex()
            .size_full()
            .bg(rgb(palette.paper))
            .text_color(rgb(palette.navy));

        match self.state.screen {
            Screen::Connect => {
                if self.state.auto_resuming {
                    // Startup auto-resume in flight: progress only,
                    // until it resolves to Chat or the connect panel
                    // (with any terminal error visible there).
                    root.child(
                        div()
                            .id("poc-auto-resume-progress")
                            .size_full()
                            .flex()
                            .flex_col()
                            .items_center()
                            .justify_center()
                            .gap_2()
                            .bg(rgb(palette.mist))
                            .child(
                                div()
                                    .text_base()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(palette.navy))
                                    .child("Connecting to your saved server…"),
                            )
                            .child(
                                div()
                                    .text_sm()
                                    .text_color(rgb(palette.slate))
                                    .child("Resuming your saved session."),
                            ),
                    )
                } else {
                    root.child(self.panel.clone())
                }
            }
            Screen::Chat => {
                let title = self
                    .state
                    .selected_thread()
                    .map(|t| t.title.clone())
                    .unwrap_or_else(|| "KCode".to_string());
                if let Some(t) = self.state.selected_thread() {
                    clicks::record_header(&t.id, &t.title);
                }
                // No persistent metadata bar: the selected thread's
                // fields live in the wide right gutter (below) and,
                // at every width, on the breadcrumb hover. Provider/
                // model are also the PK-012 composer pickers.
                let cleaned = |v: &Option<String>| {
                    v.as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                };
                let meta_fields: Vec<(&'static str, String)> =
                    self.state
                        .selected_thread()
                        .map(|t| {
                            let mut fields = Vec::new();
                            for (label, value) in [
                                ("Provider", &t.meta.provider),
                                ("Model", &t.meta.model),
                                ("Effort", &t.meta.effort),
                                ("Runtime", &t.meta.runtime_mode),
                                ("Interaction", &t.meta.interaction_mode),
                                ("Branch", &t.meta.branch),
                                ("Worktree", &t.meta.worktree),
                            ] {
                                if let Some(value) = cleaned(value) {
                                    fields.push((label, value));
                                }
                            }
                            fields
                        })
                        .unwrap_or_default();
                let meta_tooltip = (!meta_fields.is_empty()).then(|| {
                    meta_fields
                        .iter()
                        .map(|(label, value)| format!("{label}: {value}"))
                        .collect::<Vec<_>>()
                        .join("\n")
                });
                let project_name = self.state.selected_thread().and_then(|t| {
                    self.state
                        .projects
                        .iter()
                        .find(|p| p.id == t.project_id)
                        .map(|p| p.name.clone())
                        .filter(|name| !name.trim().is_empty())
                });
                let working_selected = self
                    .state
                    .selected
                    .as_deref()
                    .is_some_and(|id| self.state.is_working(id));
                let status = if self.state.reconnecting {
                    "Reconnecting…"
                } else if working_selected {
                    "Working…"
                } else if self.state.error.is_some() {
                    "Needs attention"
                } else {
                    "Ready"
                };
                let disconnect_label = match self.state.source {
                    Some(Source::Demo) => "Exit demo",
                    _ => "Switch server",
                };
                let footer_text = match self.state.source {
                    Some(Source::Demo) => "Demo data stays on this Mac.".to_string(),
                    _ => self
                        .state
                        .origin
                        .clone()
                        .unwrap_or_else(|| "Live connection".to_string()),
                };

                // Compact 52px header over the right pane only (web
                // `--workspace-topbar-height`): project / thread
                // breadcrumb left, connection badge + status +
                // switch-server right. The breadcrumb carries the
                // full thread metadata on hover.
                let mut breadcrumb = div()
                    .id("poc-breadcrumb")
                    .flex()
                    .items_center()
                    .gap_2()
                    .flex_1()
                    .min_w(px(0.));
                if let Some(project_name) = project_name {
                    breadcrumb = breadcrumb
                        .child(
                            div()
                                .flex_none()
                                .max_w(px(220.))
                                .min_w(px(0.))
                                .truncate()
                                .text_sm()
                                .text_color(rgb(palette.slate))
                                .child(project_name),
                        )
                        .child(
                            div()
                                .flex_none()
                                .text_sm()
                                .text_color(rgb(palette.slate))
                                .child("/"),
                        );
                }
                breadcrumb = breadcrumb.child(
                    div()
                        .flex_1()
                        .min_w(px(0.))
                        .truncate()
                        .text_sm()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(palette.navy))
                        .child(title),
                );
                if let Some(text) = meta_tooltip {
                    breadcrumb = breadcrumb.tooltip(move |_window, cx| {
                        let text = text.clone();
                        cx.new(move |_cx| MetaTooltip {
                            text,
                            bg: palette.mist,
                            border: palette.border,
                            fg: palette.navy,
                        })
                        .into()
                    });
                }
                let header = div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .flex_none()
                    .h(px(52.))
                    .px(px(20.))
                    .border_b_1()
                    .border_color(rgb(palette.border))
                    .bg(rgb(palette.paper))
                    .child(breadcrumb)
                    .child(
                        div()
                            .flex_none()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(badge(self.state.source, palette))
                            .child(
                                div()
                                    .flex_none()
                                    .text_xs()
                                    .text_color(rgb(palette.slate))
                                    .child(status.to_string()),
                            )
                            .child(
                                button_base("poc-disconnect")
                                    .border_1()
                                    .border_color(rgb(palette.border))
                                    .text_color(rgb(palette.indigo))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .hover(|s| s.bg(rgb(palette.indigo_tint)))
                                    .on_click(cx.listener(|this, _ev, _window, cx| {
                                        this.disconnect_action(cx);
                                    }))
                                    .child(disconnect_label),
                            ),
                    );

                let side = sidebar::SideColors::new(palette.dark);
                let show_settled = self.show_settled;
                let sidebar = div()
                    .w(px(256.))
                    .flex_none()
                    .flex()
                    .flex_col()
                    .min_h(px(0.))
                    .overflow_hidden()
                    .border_r_1()
                    .border_color(rgb(side.border))
                    .bg(rgb(side.surface))
                    .child(
                        // Full-height sidebar: the KCode wordmark owns
                        // the top 52px, level with the right header.
                        div()
                            .flex_none()
                            .flex()
                            .items_center()
                            .h(px(52.))
                            .px(px(16.))
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(rgb(side.ink))
                                    .child("KCode"),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .flex_1()
                            .min_h(px(0.))
                            .overflow_hidden()
                            .child(self.render_sidebar(palette, cx)),
                    )
                    .child(
                        div()
                            .flex_none()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .border_t_1()
                            .border_color(rgb(side.border))
                            .px(px(14.))
                            .py(px(8.))
                            .child(
                                self.with_row_canvas(
                                    button_base("poc-toggle-settled")
                                        .relative()
                                        .h(px(24.))
                                        .text_xs()
                                        .font_weight(if show_settled {
                                            FontWeight::SEMIBOLD
                                        } else {
                                            FontWeight::NORMAL
                                        })
                                        .text_color(if show_settled {
                                            rgb(side.ink)
                                        } else {
                                            rgb(side.muted)
                                        })
                                        .hover(|s| s.bg(rgb(side.selected)))
                                        .on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(|this, _ev, _window, _cx| {
                                                if this.record_rows {
                                                    clicks::record_mouse_down("__settled__");
                                                }
                                            }),
                                        )
                                        .on_click(cx.listener(|this, _ev, _window, cx| {
                                            this.show_settled = !this.show_settled;
                                            cx.notify();
                                        }))
                                        .child(if show_settled {
                                            "Hide settled"
                                        } else {
                                            "Show settled"
                                        }),
                                    "__settled__",
                                    if show_settled {
                                        "Hide settled"
                                    } else {
                                        "Show settled"
                                    },
                                    None,
                                ),
                            )
                            .child(
                                div()
                                    .truncate()
                                    .text_xs()
                                    .text_color(rgb(side.muted))
                                    .child(footer_text),
                            ),
                    );

                // One centered 46rem (736px) lane for timeline AND
                // composer (web `--chat-content-max-width`, canvas
                // store padding 48 at sm+, min width 40rem). When the
                // pane fits the thread-info gutter beside it (280px
                // panel + 12 gap + 32 clearance, per
                // `threadDetailsCardLayout`), the lane shifts left
                // clear of the actual metadata column — at 1440 wide
                // that is the web's x380 lane. The transcript's own
                // 16pt text inset sits inside the lane.
                let total_w = f32::from(window.viewport_size().width);
                let main_w = (total_w - 256.).max(0.);
                let pad = if total_w >= 640. { 48. } else { 12. };
                let show_info = !meta_fields.is_empty()
                    && main_w - 280. - 12. - 32. - pad >= 640.;
                let lane_right = if show_info {
                    main_w - 280. - 12. - 32.
                } else {
                    main_w - pad
                };
                let lane_w = (main_w - 2. * pad)
                    .clamp(0., 736.)
                    .min((lane_right - pad).max(0.))
                    .max(0.);
                let lane_left = (((main_w - lane_w) / 2.).min((lane_right - lane_w).max(0.)))
                    .max(pad)
                    .min(main_w);
                let lane_column = div()
                    .w(px(lane_w))
                    .flex_none()
                    .flex()
                    .flex_col()
                    .min_w(px(0.))
                    .min_h(px(0.))
                    .child(self.render_chat_center(palette, cx))
                    .child(self.render_composer_area(palette, cx));
                let mut main_row = div()
                    .flex()
                    .flex_1()
                    .min_w(px(0.))
                    .min_h(px(0.))
                    .overflow_hidden()
                    .child(div().w(px(lane_left)).flex_none())
                    .child(lane_column)
                    .child(div().flex_1().min_w(px(0.)));
                if show_info {
                    main_row = main_row
                        .child(thread_info_column(&meta_fields, palette))
                        .child(div().w(px(12.)).flex_none());
                }
                let right_column = div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_w(px(0.))
                    .min_h(px(0.))
                    .child(header)
                    .child(main_row);

                root.child(
                    div()
                        .id("poc-chat")
                        .on_action(
                            cx.listener(|this, _: &crate::chrome::NewThread, window, cx| {
                                this.new_thread_action(window, cx);
                            }),
                        )
                        .flex()
                        .flex_1()
                        .min_w(px(0.))
                        .min_h(px(0.))
                        .child(sidebar)
                        .child(right_column),
                )
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::state::{ShellState, Source};
    use crate::model::Role;

    #[test]
    fn root_state_demo_entry_is_explicit() {
        let mut s = ShellState::default();
        assert_eq!(s.screen, super::state::Screen::Connect);
        assert_eq!(s.source, None);
        s.enter_demo();
        assert_eq!(s.source, Some(Source::Demo));
        s.mark_disconnected();
        assert_eq!(s.source, None);
    }

    #[test]
    fn child_module_reachable() {
        // Guards the module wiring: smoke guards + demo paging are the
        // same objects the root drives.
        assert!(super::smoke::is_temp_spike_home(std::path::Path::new(
            "/tmp/kcode-gpui-spike-x"
        )));
        let engine = super::demo::DemoEngine::new();
        let (page, more) = engine.page("demo-t-rail");
        assert!(more && !page.is_empty());
        assert_eq!(page[0].role, Role::User);
    }
}

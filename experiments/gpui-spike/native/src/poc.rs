//! New POC root: the explicit Connect screen first, then the chat shell
//! (sidebar, transcript, composer) over either a live `Session` or the
//! clearly badged offline Demo. Phase 0 diagnostics (`view`) are reached
//! only through their explicit flags in `main.rs`; this root never falls
//! back to Demo silently and never pairs without a panel intent.
//!
//! Session events are drained on a timer, coalesced per frame (last
//! shell wins, updates keyed by message id, histories last-per-thread),
//! and applied with a single notify — an empty drain never redraws.

pub mod demo;
pub mod smoke;
pub mod state;

use crate::connect::{ConnectPanel, Intent};
use crate::model::Message;
use crate::session::{Command, Event, Session};
use crate::transcript::Transcript;
use demo::{demo_reply_text, demo_tool_steps, DemoEngine};
use gpui::{
    div, prelude::*, px, rgb, Context, Entity, Focusable, FontWeight, InteractiveElement,
    IntoElement, ParentElement, Render, ScrollHandle, Styled, Subscription, Task, Window,
};
use kcode_composer::{Composer, ComposerEvent};
use smoke::{normalize_origin, SmokeKind, SmokeState};
use state::{group_threads, Screen, ShellState, Source};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

// Light palette from the PK-009 brief.
const PAPER: u32 = 0xffffff;
const MIST: u32 = 0xf5f6f8;
const NAVY: u32 = 0x202831;
const SLATE: u32 = 0x637083;
const INDIGO: u32 = 0x4055c8;
const INDIGO_TINT: u32 = 0xe9ecfb;
const BORDER: u32 = 0xe2e6ee;
const DEMO_BG: u32 = 0xfdf0d5;
const DEMO_TEXT: u32 = 0x8a5a12;
const DEMO_BORDER: u32 = 0xf0dcae;
const ERROR_BG: u32 = 0xfdecec;
const ERROR_TEXT: u32 = 0x8c2b23;
const ERROR_BORDER: u32 = 0xf3c2c2;
const HOVER_BG: u32 = 0xeceff5;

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

fn badge(source: Option<Source>) -> gpui::Div {
    match source {
        Some(Source::Live) => div()
            .flex()
            .items_center()
            .h(px(22.))
            .px(px(8.))
            .rounded_md()
            .bg(rgb(INDIGO_TINT))
            .border_1()
            .border_color(rgb(INDIGO))
            .text_xs()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(INDIGO))
            .child("● Live"),
        Some(Source::Demo) => div()
            .flex()
            .items_center()
            .h(px(22.))
            .px(px(8.))
            .rounded_md()
            .bg(rgb(DEMO_BG))
            .border_1()
            .border_color(rgb(DEMO_BORDER))
            .text_xs()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(DEMO_TEXT))
            .child("● Demo · offline"),
        None => div().h(px(22.)),
    }
}

pub struct PocRoot {
    session: Session,
    panel: Entity<ConnectPanel>,
    transcript: Entity<Transcript>,
    composer: Entity<Composer>,
    _panel_sub: Subscription,
    _composer_sub: Subscription,
    _activation_sub: Subscription,
    state: ShellState,
    demo: Option<DemoEngine>,
    demo_gen: u64,
    demo_task: Option<Task<()>>,
    _poll_task: Task<()>,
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
}

impl PocRoot {
    pub fn new(home: PathBuf, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let session = Session::new(home);
        let panel = cx.new(ConnectPanel::new);
        let transcript = cx.new(Transcript::new);
        let composer = cx.new(Composer::new);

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

        // Restore composer focus whenever the window is re-activated
        // while the chat is up (the panel owns focus on Connect).
        let _activation_sub = cx.observe_window_activation(window, |root, window, cx| {
            if window.is_window_active() {
                root.on_activate(window, cx);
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
            state: ShellState::default(),
            demo: None,
            demo_gen: 0,
            demo_task: None,
            _poll_task: Task::ready(()),
            sidebar_scroll: ScrollHandle::new(),
            last_at_bottom: true,
            pending_focus: false,
            expecting_connection: false,
            pending_new_project: None,
            smoke: None,
        };
        root.session.send(Command::Discover);
        let poll = cx.spawn(async move |this, cx| loop {
            cx.background_executor()
                .timer(Duration::from_millis(16))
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
        root._poll_task = poll;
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
        if self.demo.is_none() {
            self.demo = Some(DemoEngine::new());
        }
        self.state.enter_demo();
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

    fn load_demo_thread(&mut self, thread_id: &str, cx: &mut Context<Self>) {
        let Some(engine) = self.demo.as_mut() else {
            return;
        };
        let (page, has_more) = engine.page(thread_id);
        self.state.apply_history(thread_id, &page, has_more);
        self.transcript
            .update(cx, |t, cx| t.replace(thread_id, page, cx));
        self.state.note_transcript_replace();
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
        let mut histories: BTreeMap<String, (usize, Vec<Message>, bool)> = BTreeMap::new();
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
                        }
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
                // Coalesced kinds never reach `simple`.
                Event::Shell { .. }
                | Event::History { .. }
                | Event::Update { .. }
                | Event::Working { .. } => {}
            }
        }

        // Chat-scoped session results count only in Live. Anything
        // queued before a disconnect/source switch is stale by the time
        // this batch runs and is dropped rather than applied to the
        // Demo or the connect screen.
        let live_now = self.state.source == Some(Source::Live);
        let before_boundary = |idx: usize| boundary.is_some_and(|b| idx < b);
        if let Some((shell_idx, projects, threads)) = last_shell {
            if live_now && !before_boundary(shell_idx) {
                // Snapshot the outgoing thread's native draft before
                // apply_shell repicks (only when it actually replaces
                // the selection), under the current env key.
                // `disappeared` includes the empty-shell case, where
                // there is no replacement thread at all.
                let disappeared = self
                    .state
                    .selected
                    .as_ref()
                    .is_some_and(|id| !threads.iter().any(|t| &t.id == id));
                if disappeared || self.state.selected.is_none() {
                    self.save_current_draft(cx);
                }
                let picked = self.state.apply_shell(projects, threads);
                match picked {
                    Some(id) => {
                        if disappeared {
                            // Never leave the vanished thread's
                            // timeline visible under its replacement
                            // while the replacement's history loads.
                            self.transcript
                                .update(cx, |t, cx| t.replace(&id, Vec::new(), cx));
                            self.state.note_transcript_replace();
                        }
                        // apply_shell only picks an id present in
                        // the new shell; never Select a vanished one.
                        self.session.send(Command::Select(id));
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
            self.state.apply_update(&thread_id, &message);
            if self.state.selected.as_deref() == Some(thread_id.as_str())
                && self.state.screen == Screen::Chat
            {
                self.transcript.update(cx, |t, cx| t.upsert(message, cx));
                self.state.note_transcript_upsert();
            }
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

    pub(crate) fn select_thread_by_id(
        &mut self,
        thread_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.state.selected.as_deref() == Some(thread_id) {
            self.focus_composer(window, cx);
            return;
        }
        self.save_current_draft(cx);
        if !self.state.select(thread_id) {
            return;
        }
        match self.state.source {
            Some(Source::Live) => self.session.send(Command::Select(thread_id.to_string())),
            Some(Source::Demo) => self.load_demo_thread(thread_id, cx),
            None => {}
        }
        self.restore_draft_for_selected(cx);
        self.focus_composer(window, cx);
        cx.notify();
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
        let project_id = self
            .state
            .selected_thread()
            .map(|t| t.project_id.clone())
            .or_else(|| {
                group_threads(&self.state.projects, &self.state.threads)
                    .first()
                    .map(|g| g.project.id.clone())
            });
        let project_id: Option<String> = project_id;
        match project_id {
            Some(project_id) => self.new_thread_in_project(&project_id, window, cx),
            None => {
                self.state
                    .mark_error("No project is available for a new thread yet.".to_string());
                cx.notify();
            }
        }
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
        self.save_current_draft(cx);
        match self.state.source {
            Some(Source::Live) => {
                self.pending_new_project = Some(project_id.to_string());
                self.session
                    .send(Command::NewThread(project_id.to_string()));
            }
            Some(Source::Demo) => {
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
                self.composer.update(cx, |c, cx| c.set_text("", cx));
                self.focus_composer(window, cx);
            }
            None => {}
        }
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
                self.session.send(Command::Send { thread_id, text });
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
                self.session.send(Command::Send {
                    thread_id: thread_id.clone(),
                    text: failed.text,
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

    fn disconnect_action(&mut self, cx: &mut Context<Self>) {
        self.expecting_connection = false;
        self.pending_new_project = None;
        self.save_current_draft(cx);
        self.demo_gen += 1;
        self.demo_task = None;
        let was_demo = self.state.source == Some(Source::Demo);
        let selected = self.state.selected.clone().unwrap_or_default();
        self.state.mark_disconnected();
        if !was_demo {
            self.session.send(Command::Disconnect);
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
        let tool_steps = demo_tool_steps(&text);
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
            for (i, (summary, details)) in tool_steps.iter().enumerate() {
                steps.push((
                    thread_owned.clone(),
                    Message::new(
                        format!("demo-tool-{seq}-{i}"),
                        crate::model::Role::System,
                        format!("{summary}\n{details}"),
                    ),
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

    fn thread_row(
        &self,
        thread: &crate::session::Thread,
        selected: bool,
        row_index: usize,
        weak: gpui::WeakEntity<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        let working = self.state.is_working(&thread.id);
        let id = thread.id.clone();
        let mut row = div()
            .id(("poc-thread", row_index))
            .h(px(34.))
            .px(px(8.))
            .flex()
            .items_center()
            .gap_2()
            .rounded_md()
            .cursor_pointer()
            .text_sm()
            .text_color(rgb(if selected { NAVY } else { 0x33404f }))
            .on_click(move |_ev, _window, cx| {
                let tid = id.clone();
                let _ = weak.update_in(cx, |root, window, cx| {
                    root.select_thread_by_id(&tid, window, cx)
                });
            });
        if selected {
            row = row.bg(rgb(INDIGO_TINT)).font_weight(FontWeight::SEMIBOLD);
        } else {
            row = row.hover(|s| s.bg(rgb(HOVER_BG)));
        }
        let label = state::format_ts_label(&thread.updated_at);
        row.child(
            div()
                .flex_1()
                .min_w(px(0.))
                .truncate()
                .child(thread.title.clone()),
        )
        .child(div().text_xs().text_color(rgb(SLATE)).child(label))
        .when(working, |d| {
            d.child(
                div()
                    .flex()
                    .items_center()
                    .h(px(18.))
                    .px(px(6.))
                    .rounded_md()
                    .bg(rgb(INDIGO_TINT))
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(INDIGO))
                    .child("Working"),
            )
        })
    }

    fn render_sidebar(&mut self, cx: &mut Context<Self>) -> gpui::Stateful<gpui::Div> {
        let weak = cx.entity().downgrade();
        let groups = group_threads(&self.state.projects, &self.state.threads);
        let selected = self.state.selected.clone();
        let mut list = div()
            .id("poc-sidebar-scroll")
            .flex()
            .flex_col()
            .gap_1()
            .px(px(8.))
            .pb(px(10.))
            .overflow_y_scroll()
            .track_scroll(&self.sidebar_scroll);
        let mut row_index = 0usize;
        for group in &groups {
            let project_id = group.project.id.clone();
            let collapsed = self.state.collapsed.contains(&project_id);
            let chevron = if collapsed { "▸" } else { "▾" };
            let weak_toggle = weak.clone();
            let toggle_id = project_id.clone();
            let folder = div()
                .id(("poc-folder", row_index))
                .flex()
                .items_center()
                .gap_1()
                .h(px(30.))
                .px(px(6.))
                .rounded_md()
                .cursor_pointer()
                .hover(|s| s.bg(rgb(HOVER_BG)))
                .on_click(move |_ev, _window, cx| {
                    cx.stop_propagation();
                    let _ = weak_toggle.update(cx, |root, cx| {
                        root.state.toggle_collapsed(&toggle_id);
                        cx.notify();
                    });
                })
                .child(
                    div()
                        .text_xs()
                        .text_color(rgb(SLATE))
                        .child(chevron.to_string()),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.))
                        .truncate()
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(SLATE))
                        .child(group.project.name.clone()),
                )
                .child(
                    div()
                        .text_xs()
                        .text_color(rgb(SLATE))
                        .child(group.threads.len().to_string()),
                );
            let weak_new = weak.clone();
            let new_id = project_id.clone();
            let folder = folder.child(
                div()
                    .id(("poc-new-thread", row_index))
                    .flex()
                    .items_center()
                    .h(px(20.))
                    .px(px(6.))
                    .rounded_md()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(INDIGO))
                    .cursor_pointer()
                    .hover(|s| s.bg(rgb(INDIGO_TINT)))
                    .on_click(move |_ev, _window, cx| {
                        cx.stop_propagation();
                        let _ = weak_new.update_in(cx, |root, window, cx| {
                            root.new_thread_in_project(&new_id, window, cx)
                        });
                    })
                    .child("+ New"),
            );
            list = list.child(folder);
            row_index += 1;
            if !collapsed {
                for thread in &group.threads {
                    let is_selected = selected.as_deref() == Some(thread.id.as_str());
                    list =
                        list.child(self.thread_row(thread, is_selected, row_index, weak.clone()));
                    row_index += 1;
                }
            }
        }
        if groups.is_empty() {
            list = list.child(
                div()
                    .px(px(8.))
                    .py(px(10.))
                    .text_sm()
                    .text_color(rgb(SLATE))
                    .child("No projects yet."),
            );
        }
        list
    }

    fn render_chat_center(&mut self, cx: &mut Context<Self>) -> gpui::Div {
        let weak = cx.entity().downgrade();
        let selected_id = self.state.selected.clone();
        let mut center = div()
            .flex()
            .flex_col()
            .flex_1()
            .min_w(px(0.))
            .bg(rgb(PAPER));

        // Load-earlier row (root-owned per the transcript contract).
        let show_older = selected_id
            .as_deref()
            .is_some_and(|id| self.state.has_more.get(id).copied() == Some(true));
        if show_older {
            let weak_older = weak.clone();
            let loading = self.state.loading_older;
            center = center.child(
                div()
                    .flex()
                    .justify_center()
                    .py(px(6.))
                    .border_b_1()
                    .border_color(rgb(BORDER))
                    .child(
                        button_base("poc-load-earlier")
                            .h(px(24.))
                            .text_xs()
                            .text_color(rgb(INDIGO))
                            .hover(|s| s.bg(rgb(INDIGO_TINT)))
                            .on_click(move |_ev, _window, cx| {
                                let _ =
                                    weak_older.update(cx, |root, cx| root.load_older_action(cx));
                            })
                            .child(if loading {
                                "Loading earlier…"
                            } else {
                                "Load earlier"
                            }),
                    ),
            );
        }

        // Transcript area with its loading/empty states.
        let loading = self.state.loading_thread;
        let has_messages = selected_id
            .as_deref()
            .is_some_and(|id| self.state.has_messages(id));
        let seen = selected_id
            .as_deref()
            .is_some_and(|id| self.state.history_seen(id));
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
                            .text_color(rgb(SLATE))
                            .child("No threads yet."),
                    ),
            );
            if self.state.source == Some(Source::Live) {
                let weak_reconnect = weak.clone();
                transcript_area = transcript_area.child(
                    button_base("poc-reconnect-empty")
                        .border_1()
                        .border_color(rgb(BORDER))
                        .text_color(rgb(NAVY))
                        .on_click(move |_ev, _window, cx| {
                            let _ = weak_reconnect.update(cx, |root, cx| root.reconnect_action(cx));
                        })
                        .child("Reconnect"),
                );
            }
        } else if loading && !has_messages {
            transcript_area = transcript_area.child(
                div()
                    .size_full()
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_sm()
                    .text_color(rgb(SLATE))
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
                    .text_color(rgb(SLATE))
                    .child("No messages yet — send the first one below."),
            );
        } else {
            transcript_area = transcript_area.child(self.transcript.clone());
            if !at_bottom {
                let weak_jump = weak.clone();
                transcript_area = transcript_area.child(
                    div().absolute().bottom(px(12.)).right(px(12.)).child(
                        button_base("poc-jump-latest")
                            .bg(rgb(NAVY))
                            .text_color(rgb(PAPER))
                            .font_weight(FontWeight::SEMIBOLD)
                            .on_click(move |_ev, _window, cx| {
                                let _ = weak_jump.update(cx, |root, cx| root.jump_action(cx));
                            })
                            .child("↓ Jump to latest"),
                    ),
                );
            }
        }
        center = center.child(transcript_area);
        center
    }

    fn render_composer_area(&mut self, cx: &mut Context<Self>) -> gpui::Div {
        let weak = cx.entity().downgrade();
        let selected_id = self.state.selected.clone().unwrap_or_default();
        let working = self.state.is_working(&selected_id);
        let draft_empty = self.composer.read(cx).text().trim().is_empty();
        let weak_submit = weak.clone();
        let weak_interrupt = weak.clone();

        let mut area = div()
            .flex()
            .flex_col()
            .border_t_1()
            .border_color(rgb(BORDER))
            .bg(rgb(PAPER))
            .px(px(16.))
            .py(px(10.))
            .gap_2();

        if let Some(failed) = self.state.failed_for(&selected_id).cloned() {
            let weak_retry = weak.clone();
            let weak_dismiss = weak.clone();
            let fid = selected_id.clone();
            area = area.child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .px(px(10.))
                    .py(px(6.))
                    .rounded_md()
                    .bg(rgb(DEMO_BG))
                    .border_1()
                    .border_color(rgb(DEMO_BORDER))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.))
                            .truncate()
                            .text_sm()
                            .text_color(rgb(DEMO_TEXT))
                            .child(format!("Couldn't send that message. {}", failed.reason)),
                    )
                    .child(
                        button_base("poc-retry-send")
                            .h(px(24.))
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(DEMO_TEXT))
                            .on_click(move |_ev, _window, cx| {
                                let _ = weak_retry.update(cx, |root, cx| root.retry_action(cx));
                            })
                            .child("Retry send"),
                    )
                    .child(
                        button_base("poc-dismiss-failed")
                            .h(px(24.))
                            .text_xs()
                            .text_color(rgb(DEMO_TEXT))
                            .on_click(move |_ev, _window, cx| {
                                let _ = weak_dismiss.update(cx, |root, cx| {
                                    root.state.clear_failed(&fid);
                                    cx.notify();
                                });
                            })
                            .child("Dismiss"),
                    ),
            );
        }

        if let Some(error) = self.state.error.clone() {
            let weak_retry = weak.clone();
            let weak_dismiss = weak.clone();
            let is_live = self.state.source == Some(Source::Live);
            let mut banner = div()
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .px(px(10.))
                .py(px(6.))
                .rounded_md()
                .bg(rgb(ERROR_BG))
                .border_1()
                .border_color(rgb(ERROR_BORDER))
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.))
                        .truncate()
                        .text_sm()
                        .text_color(rgb(ERROR_TEXT))
                        .child(error),
                );
            if is_live {
                banner = banner.child(
                    button_base("poc-reconnect-error")
                        .h(px(24.))
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(ERROR_TEXT))
                        .on_click(move |_ev, _window, cx| {
                            let _ = weak_retry.update(cx, |root, cx| root.reconnect_action(cx));
                        })
                        .child("Reconnect"),
                );
            }
            banner = banner.child(
                button_base("poc-dismiss-error")
                    .h(px(24.))
                    .text_xs()
                    .text_color(rgb(ERROR_TEXT))
                    .on_click(move |_ev, _window, cx| {
                        let _ = weak_dismiss.update(cx, |root, cx| {
                            root.state.dismiss_error();
                            cx.notify();
                        });
                    })
                    .child("Dismiss"),
            );
            area = area.child(banner);
        } else if self.state.reconnecting && self.state.source == Some(Source::Live) {
            let weak_reconnect = weak.clone();
            area = area.child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .px(px(10.))
                    .py(px(6.))
                    .rounded_md()
                    .bg(rgb(INDIGO_TINT))
                    .border_1()
                    .border_color(rgb(BORDER))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.))
                            .truncate()
                            .text_sm()
                            .text_color(rgb(NAVY))
                            .child("Connection lost — reconnecting…"),
                    )
                    .child(
                        button_base("poc-reconnect-now")
                            .h(px(24.))
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(INDIGO))
                            .on_click(move |_ev, _window, cx| {
                                let _ = weak_reconnect.update(cx, |root, cx| {
                                    root.session.send(Command::ForceReconnect);
                                    cx.notify();
                                });
                            })
                            .child("Reconnect now"),
                    ),
            );
        }

        let send_button = if working {
            button_base("poc-interrupt")
                .bg(rgb(ERROR_BG))
                .border_1()
                .border_color(rgb(ERROR_BORDER))
                .text_color(rgb(ERROR_TEXT))
                .font_weight(FontWeight::SEMIBOLD)
                .on_click(move |_ev, _window, cx| {
                    let _ = weak_interrupt.update(cx, |root, cx| root.handle_composer_cancel(cx));
                })
                .child("Interrupt")
        } else if draft_empty {
            button_base("poc-send")
                .bg(rgb(HOVER_BG))
                .text_color(rgb(SLATE))
                .child("Send")
        } else {
            button_base("poc-send")
                .bg(rgb(INDIGO))
                .text_color(rgb(PAPER))
                .font_weight(FontWeight::SEMIBOLD)
                .hover(|s| s.bg(rgb(0x35479e)))
                .on_click(move |_ev, _window, cx| {
                    let _ = weak_submit
                        .update_in(cx, |root, window, cx| root.submit_from_button(window, cx));
                })
                .child("Send")
        };

        area.child(
            div()
                .flex()
                .flex_col()
                .gap_2()
                .px(px(12.))
                .py(px(8.))
                .rounded_lg()
                .border_1()
                .border_color(rgb(BORDER))
                .bg(rgb(PAPER))
                .child(self.composer.clone())
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .text_xs()
                                .text_color(rgb(SLATE))
                                .child(
                                    "Return to send · Shift+Return for a new line · Esc interrupts a running reply",
                                ),
                        )
                        .child(send_button),
                ),
        )
    }
}

impl Render for PocRoot {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.pending_focus && self.state.screen == Screen::Chat {
            self.pending_focus = false;
            self.focus_composer(window, cx);
        }
        let root = div()
            .id("poc-root")
            .flex()
            .size_full()
            .bg(rgb(PAPER))
            .text_color(rgb(NAVY));

        match self.state.screen {
            Screen::Connect => root.child(self.panel.clone()),
            Screen::Chat => {
                let weak_disconnect = cx.entity().downgrade();
                let weak_new_thread = cx.entity().downgrade();
                let title = self
                    .state
                    .selected_thread()
                    .map(|t| t.title.clone())
                    .unwrap_or_else(|| "KCode".to_string());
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
                    _ => "Disconnect",
                };
                let footer_text = match self.state.source {
                    Some(Source::Demo) => "Demo data stays on this Mac.".to_string(),
                    _ => self
                        .state
                        .origin
                        .clone()
                        .unwrap_or_else(|| "Live connection".to_string()),
                };

                let header = div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .h(px(54.))
                    .px(px(16.))
                    .border_b_1()
                    .border_color(rgb(BORDER))
                    .bg(rgb(PAPER))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_3()
                            .min_w(px(0.))
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(rgb(NAVY))
                                    .child("KCode"),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.))
                                    .truncate()
                                    .text_base()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(NAVY))
                                    .child(title),
                            )
                            .child(badge(self.state.source)),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(SLATE))
                                    .child(status.to_string()),
                            )
                            .child(
                                button_base("poc-disconnect")
                                    .border_1()
                                    .border_color(rgb(BORDER))
                                    .text_color(rgb(INDIGO))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .hover(|s| s.bg(rgb(INDIGO_TINT)))
                                    .on_click(move |_ev, _window, cx| {
                                        let _ = weak_disconnect
                                            .update(cx, |root, cx| root.disconnect_action(cx));
                                    })
                                    .child(disconnect_label),
                            ),
                    );

                let sidebar = div()
                    .w(px(264.))
                    .flex_none()
                    .flex()
                    .flex_col()
                    .border_r_1()
                    .border_color(rgb(BORDER))
                    .bg(rgb(MIST))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .px(px(14.))
                            .pt(px(12.))
                            .pb(px(6.))
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(SLATE))
                                    .child("PROJECTS"),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(SLATE))
                                    .child(self.state.threads.len().to_string()),
                            ),
                    )
                    .child(div().flex_1().min_h(px(0.)).child(self.render_sidebar(cx)))
                    .child(
                        div()
                            .border_t_1()
                            .border_color(rgb(BORDER))
                            .px(px(14.))
                            .py(px(8.))
                            .child(
                                div()
                                    .truncate()
                                    .text_xs()
                                    .text_color(rgb(SLATE))
                                    .child(footer_text),
                            ),
                    );

                let center_column = div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_w(px(0.))
                    .child(self.render_chat_center(cx))
                    .child(self.render_composer_area(cx));

                root.child(
                    div()
                        .id("poc-chat")
                        .on_action(move |_: &crate::chrome::NewThread, _window, cx| {
                            let _ = weak_new_thread.update_in(cx, |root, window, cx| {
                                root.new_thread_action(window, cx)
                            });
                        })
                        .flex()
                        .flex_col()
                        .flex_1()
                        .min_w(px(0.))
                        .child(header)
                        .child(
                            div()
                                .flex()
                                .flex_1()
                                .min_h(px(0.))
                                .child(sidebar)
                                .child(center_column),
                        ),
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

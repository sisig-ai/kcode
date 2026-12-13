//! The KCode GPUI spike window: project/thread sidebar (uniform_list),
//! virtualized chat (uniform_list over flattened fixed-height lines),
//! the sibling `kcode-composer` view, live updates over `kcode-rpc`, and
//! the bounded `--benchmark` driver.

use crate::bench::{BenchKind, BenchResults};
use crate::live::{LiveCommand, LiveEvent, LiveHandle, decode_shell_value, decode_thread_value, extract_run_id, extract_stream_delta, merge_shell};
use crate::markdown::LineKind;
use crate::model::{Message, Role, SidebarRow, ThreadData, Timeline, Workspace, build_sidebar_rows};
use gpui::{
    Context, Entity, Focusable, FontWeight, InteractiveElement, IntoElement, ParentElement,
    Render, ScrollStrategy, SharedString, Styled, Subscription, Task, UniformListScrollHandle,
    Window, div, prelude::*, px, rgb, uniform_list,
};
use kcode_composer::{Composer, ComposerEvent};
use std::collections::HashMap;
use std::time::{Duration, Instant};

pub const SIDEBAR_W: f32 = 264.0;
pub const SIDEBAR_ROW_H: f32 = 28.0;
pub const CHAT_ROW_H: f32 = 22.0;
const BENCH_SWITCHES: usize = 100;
const BENCH_WARMUP_SWITCHES: usize = 3;
const BENCH_PREPENDS: usize = 5;
const BENCH_RESIZES: usize = 6;
const BENCH_INPUTS: usize = 10;
const BENCH_DEADLINE_SECS: u64 = 180;

fn wrap_chars_for_viewport(viewport_width: f32) -> usize {
    let chat_w = (viewport_width - SIDEBAR_W - 32.0).max(160.0);
    // The default UI font at text_sm averages roughly 7px per character.
    // This estimate only sets line-break positions; the rows themselves
    // are clipped, never re-measured, so a resize rewrap is O(changed
    // text) with no layout pass over hidden rows.
    ((chat_w / 7.0) as usize).clamp(20, 220)
}

#[derive(Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
enum BenchPhase {
    Warmup,
    Switch,
    Prepend,
    Resize,
    Input,
    Done,
}

#[derive(Clone, Debug)]
enum BenchInputExpect {
    /// Composer draft must equal the accumulated typed text.
    Typed(String),
    /// Return must have sent the accumulated text as a user message.
    ReturnSend(String),
}

struct BenchState {
    phase: BenchPhase,
    count_in_phase: usize,
    results: BenchResults,
    op_started: Option<Instant>,
    op_kind: Option<BenchKind>,
    /// Anchor (message id, intra-message offset) captured before the
    /// current prepend/resize op, checked after the painted frame.
    check_anchor: Option<(String, usize)>,
    /// True when the current op must produce an anchor; a missing
    /// capture is counted missing, never passed as zero drift.
    op_expect_anchor: bool,
    op_input: Option<BenchInputExpect>,
    key_buffer: String,
    last_frame_tick: Option<Instant>,
    offscreen: bool,
    deadline: Instant,
    long_thread: usize,
    other_thread: usize,
}

pub struct KCodeView {
    workspace: Workspace,
    sidebar_rows: Vec<SidebarRow>,
    sidebar_scroll: UniformListScrollHandle,
    chat_scroll: UniformListScrollHandle,
    current_thread: usize,
    timelines: HashMap<String, Timeline>,
    wrap_chars: usize,
    last_viewport_bucket: u32,
    chat_top_row: usize,
    at_bottom: bool,
    composer: Entity<Composer>,
    _composer_sub: Option<Subscription>,
    status: String,
    live: Option<LiveHandle>,
    live_task: Option<Task<()>>,
    current_run_id: Option<String>,
    // --live-smoke evidence state
    live_smoke: bool,
    smoke_deadline: Option<Instant>,
    smoke_project: Option<(String, String)>,
    smoke_thread: Option<(String, String)>,
    // (message id, role label, text length in chars) — live message
    // text itself is never stored for or printed by the smoke check.
    smoke_message: Option<(String, String, usize)>,
    smoke_rendered_rows: usize,
    smoke_switch_sent: Option<String>,
    stream_gen: u64,
    stream_task: Option<Task<()>>,
    bench: Option<BenchState>,
    long_thread: Option<usize>,
}

impl KCodeView {
    pub fn new(
        workspace: Workspace,
        initial_thread_id: Option<String>,
        long_thread: Option<usize>,
        live: Option<LiveHandle>,
        cx: &mut Context<Self>,
    ) -> Self {
        let sidebar_rows = build_sidebar_rows(&workspace);
        let current_thread = initial_thread_id
            .as_deref()
            .and_then(|id| workspace.threads.iter().position(|t| t.summary.id == id))
            .unwrap_or(0);

        let status = if live.is_some() {
            "live: pairing via SPIKE_ORIGIN / SPIKE_ENVIRONMENT_ID / SPIKE_GRANT".to_string()
        } else {
            "synthetic workspace (no live SPIKE_* environment configured)".to_string()
        };

        let composer = cx.new(Composer::new);
        let _composer_sub = Some(cx.subscribe(
            &composer,
            |view: &mut Self,
             _entity: Entity<Composer>,
             event: &ComposerEvent,
             cx: &mut Context<Self>| match event {
                ComposerEvent::Send(text) => view.on_composer_send(text.clone(), cx),
                ComposerEvent::Cancel => view.on_composer_cancel(cx),
            },
        ));

        let mut view = Self {
            workspace,
            sidebar_rows,
            sidebar_scroll: UniformListScrollHandle::new(),
            chat_scroll: UniformListScrollHandle::new(),
            current_thread,
            timelines: HashMap::new(),
            wrap_chars: 90,
            last_viewport_bucket: 0,
            chat_top_row: 0,
            at_bottom: true,
            composer,
            _composer_sub,
            status,
            live,
            live_task: None,
            current_run_id: None,
            live_smoke: false,
            smoke_deadline: None,
            smoke_project: None,
            smoke_thread: None,
            smoke_message: None,
            smoke_rendered_rows: 0,
            smoke_switch_sent: None,
            stream_gen: 0,
            stream_task: None,
            bench: None,
            long_thread,
        };
        view.ensure_timeline_for_current();
        view.chat_scroll.scroll_to_bottom();
        view
    }

    /// Start the live polling task (GPUI side of the Tokio actor bridge).
    pub fn start_live_polling(
        &mut self,
        cx: &mut Context<Self>,
        window_handle: gpui::WindowHandle<Self>,
    ) {
        if self.live.is_none() {
            return;
        }
        let task = cx.spawn(async move |this, cx| loop {
            cx.background_executor().timer(Duration::from_millis(16)).await;
            let (live_smoke, rendered_rows) = this
                .update(cx, |view, cx| {
                    let applied = view.drain_live_events(cx);
                    let _ = applied;
                    (view.live_smoke, view.smoke_rendered_rows)
                })
                .unwrap_or((false, 0));
            if live_smoke && rendered_rows == 0 {
                // Locked/occluded screens get no platform frames;
                // draw explicitly via the erased handle (window-only
                // borrow, no root-view borrow) so the smoke evidence
                // can be produced by a real render.
                let any_handle: gpui::AnyWindowHandle = window_handle.into();
                let _ = cx.update(|cx| {
                    any_handle.update(cx, |_view, window, cx| {
                        Self::draw_window(window, cx);
                    })
                });
            }
        });
        self.live_task = Some(task);
    }

    /// Enable `--live-smoke`: exit PASS only after a live project,
    /// a live thread, and live message text have all been observed
    /// and rendered (timeline rows exist), with evidence on stdout.
    /// Times out after 30s with FAIL. Never synthesizes evidence.
    pub fn enable_live_smoke(&mut self) {
        self.live_smoke = true;
        self.smoke_deadline = Some(Instant::now() + Duration::from_secs(30));
    }

    fn drain_live_events(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(live) = &self.live else { return false };
        let events = live.drain_events();
        let applied = !events.is_empty();
        for event in events {
            self.apply_live_event(event, cx);
        }
        self.check_live_smoke();
        if applied {
            cx.notify();
        }
        applied
    }

    fn check_live_smoke(&self) {
        if !self.live_smoke {
            return;
        }
        use std::io::Write;
        let ready = self.smoke_project.is_some()
            && self.smoke_thread.is_some()
            && self.smoke_message.is_some()
            && self.smoke_rendered_rows > 0;
        if ready {
            let (pid, pname) = self.smoke_project.as_ref().expect("project");
            let (tid, ttitle) = self.smoke_thread.as_ref().expect("thread");
            let (mid, role, text_len) = self.smoke_message.as_ref().expect("message");
            println!("live-smoke: PASS");
            println!("live-smoke: project_id={pid}");
            println!("live-smoke: project_name={pname}");
            println!("live-smoke: thread_id={tid}");
            println!("live-smoke: thread_title={ttitle}");
            println!("live-smoke: message_id={mid}");
            println!("live-smoke: message_role={role}");
            println!("live-smoke: message_text_len={text_len}");
            println!("live-smoke: rendered_rows={}", self.smoke_rendered_rows);
            let _ = std::io::stdout().flush();
            std::process::exit(0);
        }
        if self.smoke_deadline.is_some_and(|d| Instant::now() >= d) {
            println!("live-smoke: FAIL timeout after 30s");
            println!(
                "live-smoke: project_observed={}",
                self.smoke_project.is_some()
            );
            println!(
                "live-smoke: thread_observed={}",
                self.smoke_thread.is_some()
            );
            println!(
                "live-smoke: message_observed={}",
                self.smoke_message.is_some()
            );
            println!("live-smoke: rendered_rows={}", self.smoke_rendered_rows);
            println!("live-smoke: status={}", self.status);
            let _ = std::io::stdout().flush();
            std::process::exit(2);
        }
    }

    fn apply_live_event(&mut self, event: LiveEvent, _cx: &mut Context<Self>) {
        match event {
            LiveEvent::Status(s) => self.status = s,
            LiveEvent::Failed(s) => self.status = format!("live error: {s}"),
            LiveEvent::Shell(value) => {
                if let Some(run) = extract_run_id(&value) {
                    self.current_run_id = Some(run);
                }
                let decode = decode_shell_value(&value);
                if decode.projects.is_empty() && decode.threads.is_empty() {
                    return;
                }
                let current_id = self
                    .workspace
                    .threads
                    .get(self.current_thread)
                    .map(|t| t.summary.id.clone());
                self.workspace = merge_shell(&self.workspace, decode);
                self.sidebar_rows = build_sidebar_rows(&self.workspace);
                if let Some(id) = current_id {
                    if let Some(idx) = self
                        .workspace
                        .threads
                        .iter()
                        .position(|t| t.summary.id == id)
                    {
                        self.current_thread = idx;
                    }
                }
                if self.workspace.threads.is_empty() {
                    self.current_thread = 0;
                } else {
                    self.current_thread = self.current_thread.min(self.workspace.threads.len() - 1);
                    self.ensure_timeline_for_current();
                }
                self.status = format!(
                    "live: {} projects, {} threads",
                    self.workspace.projects.len(),
                    self.workspace.threads.len()
                );
                if self.live_smoke {
                    if let Some(p) = self.workspace.projects.first() {
                        self.smoke_project = Some((p.id.clone(), p.name.clone()));
                    }
                    if let Some(t) = self.workspace.threads.get(self.current_thread) {
                        self.smoke_thread =
                            Some((t.summary.id.clone(), t.summary.title.clone()));
                        if self.smoke_switch_sent.as_deref() != Some(t.summary.id.as_str()) {
                            let id = t.summary.id.clone();
                            if let Some(live) = &self.live {
                                live.send(LiveCommand::SwitchThread(id.clone()));
                            }
                            self.smoke_switch_sent = Some(id);
                        }
                    }
                }
            }
            LiveEvent::Thread(thread_id, value) => {
                if let Some(run) = extract_run_id(&value) {
                    self.current_run_id = Some(run);
                }
                let messages = decode_thread_value(&value);
                let delta = extract_stream_delta(&value);
                if !messages.is_empty() {
                    if self.live_smoke {
                        if let Some(m) = messages.last() {
                            self.smoke_message = Some((
                                m.id.clone(),
                                m.role.label().to_string(),
                                m.text.chars().count(),
                            ));
                        }
                        if let Some(t) = self
                            .workspace
                            .threads
                            .iter()
                            .find(|t| t.summary.id == thread_id)
                        {
                            self.smoke_thread =
                                Some((t.summary.id.clone(), t.summary.title.clone()));
                        }
                    }
                    self.set_thread_messages(&thread_id, messages);
                    if self.live_smoke {
                        // Thread rows can arrive before the shell row
                        // that selects them; make the observed thread
                        // current so its timeline is the rendered one.
                        if let Some(idx) = self
                            .workspace
                            .threads
                            .iter()
                            .position(|t| t.summary.id == thread_id)
                        {
                            if idx != self.current_thread {
                                self.current_thread = idx;
                                self.ensure_timeline_for_current();
                                self.chat_scroll.scroll_to_bottom();
                            }
                        }
                    }
                } else if let Some(delta) = delta {
                    if let Some(tl) = self.timelines.get_mut(&thread_id) {
                        tl.append_stream_delta(&delta);
                    }
                }
            }
        }
    }

    fn set_thread_messages(&mut self, thread_id: &str, messages: Vec<Message>) {
        if let Some(thread) = self
            .workspace
            .threads
            .iter_mut()
            .find(|t| t.summary.id == thread_id)
        {
            thread.messages = messages.clone();
        } else {
            self.workspace.threads.push(ThreadData {
                summary: crate::model::ThreadSummary {
                    id: thread_id.to_string(),
                    project_id: String::new(),
                    title: thread_id.to_string(),
                },
                messages: messages.clone(),
            });
            self.sidebar_rows = build_sidebar_rows(&self.workspace);
        }
        self.timelines
            .insert(thread_id.to_string(), Timeline::new(messages, self.wrap_chars));
    }

    fn ensure_timeline_for(&mut self, thread_index: usize) -> &Timeline {
        let thread = &self.workspace.threads[thread_index];
        let id = thread.summary.id.clone();
        if !self.timelines.contains_key(&id) {
            let tl = Timeline::new(thread.messages.clone(), self.wrap_chars);
            self.timelines.insert(id.clone(), tl);
        }
        self.timelines.get(&id).expect("timeline just inserted")
    }

    fn ensure_timeline_for_current(&mut self) {
        if !self.workspace.threads.is_empty() {
            let idx = self.current_thread.min(self.workspace.threads.len() - 1);
            self.current_thread = idx;
            self.ensure_timeline_for(idx);
        }
    }

    fn current_timeline(&mut self) -> Option<&Timeline> {
        if self.workspace.threads.is_empty() {
            return None;
        }
        Some(self.ensure_timeline_for(self.current_thread))
    }

    fn current_thread_id(&self) -> String {
        self.workspace
            .threads
            .get(self.current_thread)
            .map(|t| t.summary.id.clone())
            .unwrap_or_default()
    }

    pub fn switch_thread(&mut self, thread_index: usize, cx: &mut Context<Self>) {
        if thread_index >= self.workspace.threads.len() || thread_index == self.current_thread {
            // Still scroll the sidebar row into view on a re-click.
            self.scroll_sidebar_to_thread(thread_index);
            return;
        }
        self.stream_gen += 1;
        self.stream_task = None;
        self.current_thread = thread_index;
        self.ensure_timeline_for_current();
        self.chat_scroll.scroll_to_bottom();
        self.scroll_sidebar_to_thread(thread_index);
        self.status = format!("thread: {}", self.current_thread_id());
        if let Some(live) = &self.live {
            live.send(LiveCommand::SwitchThread(self.current_thread_id()));
        }
        cx.notify();
    }

    fn scroll_sidebar_to_thread(&self, thread_index: usize) {
        if let Some(row) = self
            .sidebar_rows
            .iter()
            .position(|r| *r == SidebarRow::Thread(thread_index))
        {
            self.sidebar_scroll.scroll_to_item(row, ScrollStrategy::Nearest);
        }
    }

    fn on_composer_send(&mut self, text: String, cx: &mut Context<Self>) {
        self.apply_outgoing_text(&text);
        let thread_id = self.current_thread_id();
        if let Some(live) = &self.live {
            live.send(LiveCommand::Send { thread_id, text });
            cx.notify();
        } else {
            self.start_synthetic_stream(cx);
        }
        cx.notify();
    }

    fn on_composer_cancel(&mut self, cx: &mut Context<Self>) {
        self.stream_gen += 1;
        self.stream_task = None;
        if let Some(live) = &self.live {
            live.send(LiveCommand::Cancel {
                thread_id: self.current_thread_id(),
                run_id: self.current_run_id.clone(),
            });
        }
        self.status = "cancelled".to_string();
        cx.notify();
    }

    /// Append a user message and reserve the assistant message that the
    /// stream (live or synthetic) fills. Shared by composer events and the
    /// benchmark input ops so both time the same path.
    fn apply_outgoing_text(&mut self, text: &str) {
        let thread_id = self.current_thread_id();
        let user = Message::new(
            format!("local-user-{thread_id}-{}", self.stream_gen),
            Role::User,
            text.to_string(),
        );
        let assistant = Message::new(
            format!("local-assistant-{thread_id}-{}", self.stream_gen),
            Role::Assistant,
            String::new(),
        );
        {
            let Some(thread) = self.workspace.threads.get_mut(self.current_thread) else {
                return;
            };
            thread.messages.push(user.clone());
            thread.messages.push(assistant.clone());
        }
        if let Some(tl) = self.timelines.get_mut(&thread_id) {
            tl.append_message(user);
            tl.append_message(assistant);
        }
        if self.at_bottom {
            self.chat_scroll.scroll_to_bottom();
        }
    }

    fn start_synthetic_stream(&mut self, cx: &mut Context<Self>) {
        self.stream_gen += 1;
        let gen = self.stream_gen;
        let chunks = [
            "Working on it. ",
            "Here is a streamed reply with **markdown** and a code block:\n\n",
            "```rust\nfn streamed() {}\n```\n\n",
            "The timeline re-flattens only this message on each delta.",
        ];
        let task = cx.spawn(async move |this, cx| {
            for chunk in chunks {
                cx.background_executor().timer(Duration::from_millis(120)).await;
                let alive = this
                    .update(cx, |view, cx| {
                        if view.stream_gen != gen {
                            return false;
                        }
                        if let Some(tl) = view.current_timeline_mut() {
                            tl.append_stream_delta(chunk);
                        }
                        if view.at_bottom {
                            view.chat_scroll.scroll_to_bottom();
                        }
                        cx.notify();
                        true
                    })
                    .unwrap_or(false);
                if !alive {
                    break;
                }
            }
        });
        self.stream_task = Some(task);
    }

    fn current_timeline_mut(&mut self) -> Option<&mut Timeline> {
        if self.workspace.threads.is_empty() {
            return None;
        }
        let id = self.current_thread_id();
        if !self.timelines.contains_key(&id) {
            self.ensure_timeline_for_current();
        }
        self.timelines.get_mut(&id)
    }

    // -- Benchmark driver -------------------------------------------------

    /// Focus the composer (host responsibility per kcode-composer docs).
    pub fn focus_composer(&self, window: &mut Window, cx: &mut gpui::App) {
        let handle = self.composer.read(cx).focus_handle(cx);
        window.focus(&handle, cx);
    }

    pub fn start_benchmark(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let long_thread = self.long_thread.unwrap_or(0);
        let other_thread = if long_thread == 0 && self.workspace.threads.len() > 1 {
            1
        } else {
            0
        };
        self.bench = Some(BenchState {
            phase: BenchPhase::Warmup,
            count_in_phase: 0,
            results: BenchResults::default(),
            op_started: None,
            op_kind: None,
            check_anchor: None,
            op_expect_anchor: false,
            op_input: None,
            key_buffer: String::new(),
            last_frame_tick: None,
            offscreen: false,
            deadline: Instant::now() + Duration::from_secs(BENCH_DEADLINE_SECS),
            long_thread,
            other_thread,
        });
        self.bench_perform_op(window, cx);
        self.bench_schedule_after_paint(window, cx);
        self.bench_schedule_ticker(window, cx);
    }

    /// Offscreen variant: initialize only. `main` drives
    /// `bench_offscreen_step` via outer window updates.
    pub fn start_benchmark_offscreen(&mut self) {
        let long_thread = self.long_thread.unwrap_or(0);
        let other_thread = if long_thread == 0 && self.workspace.threads.len() > 1 {
            1
        } else {
            0
        };
        let results = BenchResults {
            mode: crate::bench::BenchMode::OffscreenCpu,
            ..Default::default()
        };
        self.bench = Some(BenchState {
            phase: BenchPhase::Warmup,
            count_in_phase: 0,
            results,
            op_started: None,
            op_kind: None,
            check_anchor: None,
            op_expect_anchor: false,
            op_input: None,
            key_buffer: String::new(),
            last_frame_tick: None,
            offscreen: true,
            deadline: Instant::now() + Duration::from_secs(BENCH_DEADLINE_SECS),
            long_thread,
            other_thread,
        });
    }

    /// Perpetual frame ticker: records consecutive frame intervals
    /// separately from op samples while the benchmark runs.
    fn bench_schedule_ticker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let weak = cx.weak_entity();
        window.on_next_frame(move |window, cx| {
            let _ = weak.update(cx, |view, cx| view.bench_frame_tick(window, cx));
        });
    }

    fn bench_frame_tick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        {
            let Some(bench) = self.bench.as_mut() else { return };
            let now = Instant::now();
            if let Some(last) = bench.last_frame_tick {
                bench.results.note_frame_interval(last);
            }
            bench.last_frame_tick = Some(now);
        }
        self.bench_schedule_ticker(window, cx);
    }

    /// Double `on_next_frame`: the inner callback runs on the frame tick
    /// after the first frame that painted the mutation (see bench.rs for
    /// the printed timing definition).
    fn bench_schedule_after_paint(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let weak = cx.weak_entity();
        window.on_next_frame(move |window, _cx| {
            let weak_inner = weak.clone();
            window.on_next_frame(move |window, cx| {
                let _ = weak_inner.update(cx, |view, cx| view.bench_after_paint(window, cx));
            });
        });
    }

    fn bench_after_paint(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(bench) = self.bench.as_mut() else { return };
        if Instant::now() > bench.deadline {
            self.bench_finish(cx, true);
            return;
        }
        if let (Some(kind), Some(started)) = (bench.op_kind, bench.op_started) {
            bench.results.record(kind, started);
        }
        bench.op_kind = None;
        bench.op_started = None;
        if self.bench_post_op(cx) {
            self.bench_finish(cx, false);
        } else {
            self.bench_perform_op(window, cx);
            self.bench_schedule_after_paint(window, cx);
        }
    }

    /// Verify the just-executed op (anchor + real keyDown outcome),
    /// advance the phase machine, and report completion. Shared by
    /// the display-frame driver and the offscreen-CPU driver.
    fn bench_post_op(&mut self, cx: &mut Context<Self>) -> bool {
        let (check_anchor, expect_anchor) = {
            let bench = self.bench.as_mut().expect("bench state");
            let expect = bench.op_expect_anchor;
            bench.op_expect_anchor = false;
            (bench.check_anchor.take(), expect)
        };

        match (expect_anchor, check_anchor) {
            (true, Some((id, off))) => {
                match self.anchor_drift_px(&id, off) {
                    Some(drift) => {
                        if let Some(bench) = self.bench.as_mut() {
                            bench.results.note_anchor_drift(drift);
                        }
                    }
                    None => {
                        if let Some(bench) = self.bench.as_mut() {
                            bench.results.note_anchor_missing();
                        }
                    }
                }
            }
            (true, None) => {
                if let Some(bench) = self.bench.as_mut() {
                    bench.results.note_anchor_missing();
                }
            }
            (false, _) => {}
        }

        // Verify real keyDown outcomes landed before counting the sample
        // as evidence. Absent/mismatched effects are failures, never
        // silently treated as a keystroke.
        let input_expect = self
            .bench
            .as_mut()
            .expect("bench state")
            .op_input
            .take();
        if let Some(expect) = input_expect {
            let ok = match &expect {
                BenchInputExpect::Typed(expected) => {
                    self.composer.read(cx).text() == expected.as_str()
                }
                BenchInputExpect::ReturnSend(sent) => {
                    let thread_id = self.current_thread_id();
                    self.timelines
                        .get(&thread_id)
                        .is_some_and(|tl| {
                            tl.messages()
                                .iter()
                                .any(|m| m.role == Role::User && &m.text == sent)
                        }) || self
                        .workspace
                        .threads
                        .iter()
                        .any(|t| {
                            t.messages
                                .iter()
                                .any(|m| m.role == Role::User && &m.text == sent)
                        })
                }
            };
            if !ok {
                eprintln!(
                    "bench input verify failed: expect={expect:?} draft={:?}",
                    self.composer.read(cx).text()
                );
                if let Some(bench) = self.bench.as_mut() {
                    bench.results.note_dispatch_failure();
                }
            }
        }
        if self
            .bench
            .as_ref()
            .is_some_and(|b| b.results.dispatch_failures >= 3)
        {
            self.bench_finish(cx, false);
            return true;
        }

        let finished = {
            let bench = self.bench.as_mut().expect("bench state");
            bench.count_in_phase += 1;
            match bench.phase {
                BenchPhase::Warmup if bench.count_in_phase >= BENCH_WARMUP_SWITCHES => {
                    bench.phase = BenchPhase::Switch;
                    bench.count_in_phase = 0;
                    false
                }
                BenchPhase::Switch if bench.count_in_phase >= BENCH_SWITCHES => {
                    bench.phase = BenchPhase::Prepend;
                    bench.count_in_phase = 0;
                    false
                }
                BenchPhase::Prepend if bench.count_in_phase >= BENCH_PREPENDS => {
                    bench.phase = BenchPhase::Resize;
                    bench.count_in_phase = 0;
                    false
                }
                BenchPhase::Resize if bench.count_in_phase >= BENCH_RESIZES => {
                    bench.phase = BenchPhase::Input;
                    bench.count_in_phase = 0;
                    false
                }
                BenchPhase::Input if bench.count_in_phase >= BENCH_INPUTS => true,
                BenchPhase::Done => true,
                _ => false,
            }
        };
        finished
    }

    /// One offscreen step: perform the current op, draw one frame
    /// explicitly with `Window::draw` + arena clear (the outer frame
    /// loop's own pattern), record CPU time, verify, and advance.
    /// Driven by outer `window.update` calls from `main` — no view
    /// borrow is held across steps, no display frames are faked.
    /// Returns true when finished (finish exits the process).
    /// Offscreen phase 1 (view borrowed): perform the current op.
    pub fn bench_offscreen_pre(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.bench.as_ref().is_some_and(|b| b.offscreen) {
            return;
        }
        if self
            .bench
            .as_ref()
            .is_some_and(|b| Instant::now() > b.deadline)
        {
            self.bench_finish(cx, true);
            return;
        }
        self.bench_perform_op(window, cx);
    }

    /// Offscreen phase 3 (view borrowed again, after the draw):
    /// record the sample from op dispatch through draw, verify,
    /// advance. Returns true when finished.
    pub fn bench_offscreen_post(
        &mut self,
        cx: &mut Context<Self>,
        draw_ended: Instant,
    ) -> bool {
        if !self.bench.as_ref().is_some_and(|b| b.offscreen) {
            return true;
        }
        {
            let bench = self.bench.as_mut().expect("bench state");
            if let (Some(kind), Some(started)) = (bench.op_kind, bench.op_started) {
                bench.results.record_at(kind, started, draw_ended);
            }
            bench.op_kind = None;
            bench.op_started = None;
        }
        if self.bench_post_op(cx) {
            self.bench_finish(cx, false);
            return true;
        }
        false
    }

    /// Draw one frame explicitly. Callers must invoke this from a
    /// window update whose closure does not borrow the root view
    /// (GPUI's own frame loop pattern, window.rs frame handling):
    /// `handle.update(|_, window, cx| draw_window(window, cx))`.
    pub fn draw_window(window: &mut Window, cx: &mut gpui::App) {
        let arena_clear = window.draw(cx);
        arena_clear.clear(cx);
    }

    /// `None` when the anchor cannot be located — callers count that as
    /// missing, never as zero drift.
    fn anchor_drift_px(&self, message_id: &str, offset: usize) -> Option<f64> {
        let tl = self.timelines.get(&self.current_thread_id())?;
        let expected = tl.row_for_message_id(message_id, offset)?;
        Some((self.chat_top_row as f64 - expected as f64).abs() * CHAT_ROW_H as f64)
    }

    /// This window's own NSView pointer (for scoped keyDown dispatch).
    fn own_ns_view(window: &Window) -> Option<*mut std::ffi::c_void> {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        let handle = <Window as HasWindowHandle>::window_handle(window).ok()?;
        match handle.as_raw() {
            RawWindowHandle::AppKit(appkit) => Some(appkit.ns_view.as_ptr()),
            _ => None,
        }
    }

    fn dispatch_bench_key(&self, window: &Window, chars: &str, key_code: u16) -> bool {
        // Always scoped to our own window: no key-window or global
        // focus dependence, in display and offscreen modes alike.
        match Self::own_ns_view(window) {
            Some(root) => crate::keyinject::dispatch_key_down_in_window(root, chars, key_code),
            None => false,
        }
    }

    fn bench_perform_op(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        // Copy the small phase fields out first; holding `&mut self.bench`
        // across `self` method calls would not compile.
        let (phase, count, long_thread, other_thread) = {
            let Some(bench) = self.bench.as_ref() else { return };
            (
                bench.phase,
                bench.count_in_phase,
                bench.long_thread,
                bench.other_thread,
            )
        };
        let set_op = |kind: Option<BenchKind>, check_anchor: Option<(String, usize)>, view: &mut Self| {
            if let Some(bench) = view.bench.as_mut() {
                bench.op_kind = kind;
                bench.op_started = kind.map(|_| Instant::now());
                bench.check_anchor = check_anchor;
            }
        };
        match phase {
            BenchPhase::Warmup => {
                let target = if count % 2 == 0 { long_thread } else { other_thread };
                self.switch_thread(target, cx);
                set_op(None, None, self);
            }
            BenchPhase::Switch => {
                let target = if count % 2 == 0 { other_thread } else { long_thread };
                let started = Instant::now();
                self.switch_thread(target, cx);
                if let Some(bench) = self.bench.as_mut() {
                    bench.op_kind = Some(BenchKind::Switch);
                    bench.op_started = Some(started);
                }
            }
            BenchPhase::Prepend => {
                let check_anchor = self.capture_anchor();
                let started = Instant::now();
                let step = count;
                let older: Vec<Message> = (0..40)
                    .map(|i| {
                        Message::new(
                            format!("bench-old-{step}-{i}"),
                            Role::Assistant,
                            format!(
                                "Older history batch {step}, message {i}. {:?}",
                                "word ".repeat(12)
                            ),
                        )
                    })
                    .collect();
                let thread_id = self.current_thread_id();
                let mut anchor_row: Option<usize> = None;
                if let Some(tl) = self.timelines.get_mut(&thread_id) {
                    tl.prepend_messages(older);
                    if let Some((id, off)) = &check_anchor {
                        anchor_row = tl.row_for_message_id(id, *off);
                    }
                }
                if let Some(row) = anchor_row {
                    self.chat_scroll.scroll_to_item_strict(row, ScrollStrategy::Top);
                }
                if let Some(bench) = self.bench.as_mut() {
                    bench.op_kind = Some(BenchKind::Prepend);
                    bench.op_started = Some(started);
                    bench.check_anchor = check_anchor;
                    bench.op_expect_anchor = true;
                }
                cx.notify();
            }
            BenchPhase::Resize => {
                let check_anchor = self.capture_anchor();
                let started = Instant::now();
                let width = if count % 2 == 0 { 1400.0 } else { 1040.0 };
                window.resize(gpui::size(px(width), px(820.)));
                if let Some(bench) = self.bench.as_mut() {
                    bench.op_kind = Some(BenchKind::Resize);
                    bench.op_started = Some(started);
                    bench.check_anchor = check_anchor;
                    bench.op_expect_anchor = true;
                }
                cx.notify();
            }
            BenchPhase::Input => {
                // Real keyDown dispatch to the composer's NSTextView.
                // Ops 0..9 type "bench-key" one character at a time;
                // op 9 presses Return (keyCode 36), which runs the
                // composer's real send path into on_composer_send.
                let started = Instant::now();
                // GPUI-focus the composer so AppKit key delivery
                // routes to its native text view like real typing.
                self.focus_composer(window, cx);
                const WORD: &str = "bench-key";
                let (expect, dispatched) = if count < WORD.len() {
                    let ch = WORD.chars().nth(count).expect("word index");
                    let ok = self.dispatch_bench_key(
                        window,
                        &ch.to_string(),
                        crate::keyinject::ansi_key_code(ch),
                    );
                    let mut expected = self
                        .bench
                        .as_ref()
                        .map(|b| b.key_buffer.clone())
                        .unwrap_or_default();
                    expected.push(ch);
                    (BenchInputExpect::Typed(expected), ok)
                } else {
                    let sent = self
                        .bench
                        .as_ref()
                        .map(|b| b.key_buffer.clone())
                        .unwrap_or_default();
                    let ok = self.dispatch_bench_key(window, "\r", 36);
                    (BenchInputExpect::ReturnSend(sent), ok)
                };
                if !dispatched {
                    eprintln!(
                        "bench key dispatch failed: own_ns_view={:?} expect={expect:?}",
                        Self::own_ns_view(window).is_some()
                    );
                }
                if let Some(bench) = self.bench.as_mut() {
                    bench.op_kind = Some(BenchKind::Input);
                    bench.op_started = Some(started);
                    bench.op_expect_anchor = false;
                    if !dispatched {
                        bench.results.note_dispatch_failure();
                    } else {
                        // Verify only genuinely dispatched keys; a
                        // failed dispatch is already counted once.
                        bench.op_input = Some(expect.clone());
                    }
                    match &expect {
                        BenchInputExpect::Typed(text) => bench.key_buffer = text.clone(),
                        BenchInputExpect::ReturnSend(_) => bench.key_buffer.clear(),
                    }
                }
                cx.notify();
            }
            BenchPhase::Done => {}
        }
    }

    fn capture_anchor(&self) -> Option<(String, usize)> {
        let tl = self.timelines.get(&self.current_thread_id())?;
        let (msg, off) = tl.anchor_at(self.chat_top_row)?;
        Some((tl.messages()[msg].id.clone(), off))
    }

    fn bench_finish(&mut self, cx: &mut Context<Self>, timed_out: bool) {
        let Some(bench) = self.bench.take() else { return };
        let passed = bench.results.passed(timed_out);
        let report = bench.results.report(CHAT_ROW_H as f64);
        if timed_out {
            println!("kcode-gpui-spike benchmark TIMEOUT\n{report}");
        } else {
            print!("{report}");
        }
        println!(
            "kcode-gpui-spike benchmark {}",
            if passed { "PASS" } else { "FAIL" }
        );
        use std::io::Write;
        let _ = std::io::stdout().flush();
        let _ = cx;
        std::process::exit(if passed { 0 } else { 2 });
    }
}

impl Render for KCodeView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // Resize: rewrap the current timeline when the viewport bucket
        // changes, preserving the top-visible anchor message.
        let viewport_w: f32 = window.viewport_size().width.into();
        let bucket = (viewport_w / 16.0) as u32;
        if bucket != self.last_viewport_bucket && bucket > 0 {
            self.last_viewport_bucket = bucket;
            let new_wrap = wrap_chars_for_viewport(viewport_w);
            if new_wrap != self.wrap_chars {
                self.wrap_chars = new_wrap;
                let thread_id = self.current_thread_id();
                // Other cached timelines rebuild lazily at the new wrap.
                let cached_ids: Vec<String> =
                    self.timelines.keys().filter(|id| **id != thread_id).cloned().collect();
                for id in cached_ids {
                    self.timelines.remove(&id);
                }
                if let Some(tl) = self.timelines.get_mut(&thread_id) {
                    if let Some(new_row) = tl.rewrap(new_wrap, self.chat_top_row) {
                        if !self.at_bottom {
                            self.chat_scroll
                                .scroll_to_item_strict(new_row, ScrollStrategy::Top);
                        }
                    }
                }
            }
        }

        let title: SharedString = self
            .workspace
            .threads
            .get(self.current_thread)
            .map(|t| t.summary.title.clone().into())
            .unwrap_or_else(|| "no thread".into());

        let sidebar = {
            let rows = self.sidebar_rows.clone();
            let workspace_projects: Vec<String> = self
                .workspace
                .projects
                .iter()
                .map(|p| p.name.clone())
                .collect();
            let workspace_threads: Vec<(String, String)> = self
                .workspace
                .threads
                .iter()
                .map(|t| (t.summary.id.clone(), t.summary.title.clone()))
                .collect();
            let current = self.current_thread;
            let scroll = self.sidebar_scroll.clone();
            uniform_list(
                "kcode-sidebar",
                rows.len(),
                cx.processor(move |this, range: std::ops::Range<usize>, _window, cx| {
                    let _ = this;
                    let entity = cx.entity();
                    let mut items: Vec<gpui::AnyElement> = Vec::with_capacity(range.len());
                    for ix in range {
                        let row = rows[ix];
                        let el = match row {
                            SidebarRow::ProjectHeader(pi) => div()
                                .id(("sidebar-project", ix))
                                .h(px(SIDEBAR_ROW_H))
                                .px(px(10.))
                                .flex()
                                .items_center()
                                .text_xs()
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(0x9db2c8))
                                .child(div().truncate().child(workspace_projects[pi].clone())),
                            SidebarRow::Thread(ti) => {
                                let selected = ti == current;
                                let weak = entity.clone();
                                div()
                                    .id(("sidebar-thread", ix))
                                    .h(px(SIDEBAR_ROW_H))
                                    .px(px(14.))
                                    .flex()
                                    .items_center()
                                    .cursor_pointer()
                                    .when(selected, |d| d.bg(rgb(0x2b4a73)))
                                    .text_sm()
                                    .text_color(if selected {
                                        rgb(0xffffff)
                                    } else {
                                        rgb(0xd7dee8)
                                    })
                                    .on_click(move |_ev, _window, cx| {
                                        weak.update(cx, |view, cx| view.switch_thread(ti, cx));
                                    })
                                    .child(div().truncate().child(workspace_threads[ti].1.clone()))
                            }
                        };
                        items.push(el.into_any_element());
                    }
                    items
                }),
            )
            .track_scroll(&scroll)
            .h_full()
            .w_full()
        };

        let chat_total = self
            .current_timeline()
            .map(|tl| tl.row_count())
            .unwrap_or(0);

        let chat = {
            let scroll = self.chat_scroll.clone();
            uniform_list(
                "kcode-chat",
                chat_total,
                cx.processor(move |this, range: std::ops::Range<usize>, _window, _cx| {
                    this.chat_top_row = range.start;
                    this.at_bottom = range.end >= chat_total.saturating_sub(2);
                    let mut items = Vec::with_capacity(range.len());
                    // Clone only the visible rows' text.
                    let visible: Vec<(LineKind, String, usize)> = this
                        .current_timeline()
                        .map(|tl| {
                            tl.row_range(range.clone())
                                .iter()
                                .map(|r| (r.kind, r.text.clone(), r.message_index))
                                .collect()
                        })
                        .unwrap_or_default();
                    if this.live_smoke {
                        // Rendered evidence = rows actually passed to
                        // this processor for the observed live message
                        // (not mere timeline existence).
                        let smoke_msg = this.smoke_message.as_ref().and_then(|(id, _, _)| {
                            this.timelines.get(&this.current_thread_id()).and_then(|tl| {
                                tl.messages().iter().position(|m| &m.id == id)
                            })
                        });
                        if let Some(msg_idx) = smoke_msg {
                            let passed = visible
                                .iter()
                                .filter(|(_, _, mi)| *mi == msg_idx)
                                .count();
                            if passed > 0 {
                                this.smoke_rendered_rows = passed;
                            }
                        }
                    }
                    for (kind, text, _message_index) in visible {
                        let mut row = div()
                            .h(px(CHAT_ROW_H))
                            .px(px(12.))
                            .w_full()
                            .flex()
                            .items_center()
                            .overflow_hidden();
                        row = match kind {
                            LineKind::Meta => row
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgb(0x8fa3bf)),
                            LineKind::Heading => row
                                .text_base()
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(0xffffff)),
                            LineKind::Code => row
                                .bg(rgb(0x1b2433))
                                .text_sm()
                                .font_family("Menlo")
                                .text_color(rgb(0xa5d6a7)),
                            LineKind::Quote => row.text_sm().text_color(rgb(0xb0bec5)),
                            LineKind::List => row.text_sm().text_color(rgb(0xe8eef6)),
                            LineKind::Body => row.text_sm().text_color(rgb(0xe8eef6)),
                        };
                        items.push(row.child(div().truncate().child(text)));
                    }
                    items
                }),
            )
            .track_scroll(&scroll)
            .h_full()
            .w_full()
        };

        div()
            .id("kcode-root")
            .flex()
            .flex_col()
            .size_full()
            .bg(rgb(0x0f1722))
            .text_color(rgb(0xe8eef6))
            .child(
                div()
                    .h(px(38.))
                    .px(px(12.))
                    .flex()
                    .items_center()
                    .justify_between()
                    .border_b_1()
                    .border_color(rgb(0x24344d))
                    .child(div().text_sm().font_weight(FontWeight::BOLD).child("KCode GPUI spike"))
                    .child(div().text_xs().text_color(rgb(0x8fa3bf)).child(self.status.clone())),
            )
            .child(
                div()
                    .flex()
                    .flex_row()
                    .flex_1()
                    .min_h(px(0.))
                    .child(
                        div()
                            .w(px(SIDEBAR_W))
                            .flex_none()
                            .border_r_1()
                            .border_color(rgb(0x24344d))
                            .bg(rgb(0x131e2e))
                            .child(sidebar),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .flex_1()
                            .min_w(px(0.))
                            .child(
                                div()
                                    .h(px(34.))
                                    .px(px(12.))
                                    .flex()
                                    .items_center()
                                    .border_b_1()
                                    .border_color(rgb(0x24344d))
                                    .child(div().truncate().text_sm().child(title)),
                            )
                            .child(div().flex_1().min_h(px(0.)).overflow_hidden().child(chat))
                            .child(
                                div()
                                    .border_t_1()
                                    .border_color(rgb(0x24344d))
                                    .p(px(8.))
                                    .child(self.composer.clone()),
                            ),
                    ),
            )
    }
}

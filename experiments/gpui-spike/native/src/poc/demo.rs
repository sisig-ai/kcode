//! Explicit offline Demo data and reply simulation. No network, no
//! session, no real home: every thread, message, and reply here is
//! synthetic text written for the POC. The long thread carries enough
//! history that the transcript's Load-earlier paging is exercised, and
//! tool activity appears as `Role::System` messages (first line summary,
//! remaining lines details), matching the live session's convention,
//! each with its typed activity card authored at the fixture site
//! (text unchanged; prose messages carry no action).

use crate::model::{Activity, ActivityKind, ActivityStatus, Message, Project, Role};
use crate::session::{Thread as SessionThread, ThreadMeta};
use std::collections::BTreeMap;

/// Messages revealed per page when paging demo history backwards.
pub const DEMO_PAGE: usize = 20;

#[derive(Clone, Debug)]
pub struct DemoData {
    pub projects: Vec<Project>,
    pub threads: Vec<SessionThread>,
    pub histories: BTreeMap<String, Vec<Message>>,
}

fn msg(id: &str, role: Role, text: &str) -> Message {
    Message::new(id.to_string(), role, text.to_string())
}

/// One demo tool fixture: legacy `summary\n details` text plus the
/// typed card authored alongside it at this construction site. The
/// kind is written here by the fixture author — never inferred
/// from message prose — and the text is exactly what it was
/// before the typed card existed.
fn tool_msg(id: &str, kind: ActivityKind, summary: &str, details: &str) -> Message {
    Message::new(
        id.to_string(),
        Role::System,
        format!("{summary}\n{details}"),
    )
    .with_action(Activity {
        kind,
        status: ActivityStatus::Done,
        run_id: None,
        attempt_id: None,
        label: summary.to_string(),
        detail: details.to_string(),
        truncated: false,
    })
}

fn thread(
    id: &str,
    project: &str,
    title: &str,
    updated: &str,
    working: bool,
    meta: ThreadMeta,
) -> SessionThread {
    SessionThread {
        id: id.to_string(),
        project_id: project.to_string(),
        title: title.to_string(),
        updated_at: updated.to_string(),
        working,
        meta,
    }
}

const TOPICS: [(&str, &str); 6] = [
    (
        "How should the timeline anchor behave when older history prepends while the user is scrolled up?",
        "## Anchor rule\n\nThe anchor is the **first visible message**, not a row number. When a page prepends:\n\n- keep that message pinned at the same viewport offset\n- shift the scroll position by the added height\n- only auto-follow the bottom when the user was already there\n\n> Prepending without an anchor makes long threads feel like they jump under the reader.\n\n```rust\nlet anchor = rows.first_visible_anchor();\nscroll.shift_by(added_height);\nscroll.restore(anchor);\n```\n\nNext step is measuring drift across a resize, which the benchmark already covers.",
    ),
    (
        "Sketch a sidebar that stays calm with hundreds of threads.",
        "## Sidebar shape\n\nFolders are **collapsible** and sorted by latest activity, newest first. Each row shows:\n\n- title (truncated, never wrapped)\n- a short working pill only while a run is active\n- the last-active time in the muted label style\n\n```text\nKCode                          Dec 13\n  Timeline anchor              15:48\n  Sidebar density                14:05\nNorthwind client               Dec 12\n  Release notes                17:20\n```\n\nCollapsed folders keep their latest thread one click away via the folder row itself.",
    ),
    (
        "What does a batched stream update loop look like on the GPUI side?",
        "Three rules keep streaming cheap:\n\n1. **Drain everything** that arrived since the last frame.\n2. **Coalesce by message id** — only the newest text per message is applied.\n3. **Notify once** per batch, and never when the queue was empty.\n\nThat gives one render per frame during a burst and zero redraws while idle. The composer draft is snapshotted on switch, so typing is never lost to a concurrent update.",
    ),
    (
        "Write the release note paragraph for a friendly scrolling fix.",
        "## Draft release note\n\n> Scrolling through long conversations no longer jumps when older messages load. The view now remembers exactly where you were reading and puts you right back there.\n\nSupporting changes:\n\n- the timeline re-renders only the message that changed\n- loading older history keeps its place in the scroll position\n- the Jump-to-latest button appears only when you have scrolled away\n\nTone check: plain words, one benefit per sentence, no internals.",
    ),
    (
        "Compare two ways to show a running tool call sequence.",
        "## Tool activity, two options\n\n**Option A — one summary row per tool.** Clean, but hides the command that failed.\n\n**Option B — summary line plus expandable details.** First line stays scannable:\n\n- `Ran cargo test — 41 passed`\n- `Edited native/src/poc.rs`\n- `Ran service check — timed out after 30s`\n\nThe details carry the command and output tail. Option B keeps failures diagnosable without turning the chat into a log file.",
    ),
    (
        "Give me a checklist before calling this POC done.",
        "## POC checklist\n\n- [ ] Connect panel is always the first screen\n- [ ] Demo is explicit and clearly badged, fully offline\n- [ ] Drafts survive thread switches, disconnect, and a rejected send\n- [ ] Load earlier and Jump to latest both behave while scrolled up\n- [ ] Resize keeps the reading position\n- [ ] No idle redraws while nothing is happening\n\n```bash\ncargo +1.100.0 test --locked\ncargo +1.100.0 clippy --locked --all-targets -- -D warnings\n```",
    ),
];

fn long_history() -> Vec<Message> {
    let mut out: Vec<Message> = Vec::new();
    for i in 0..24 {
        let (q, a) = TOPICS[i % TOPICS.len()];
        out.push(msg(&format!("demo-long-u{i}"), Role::User, q));
        if i % 4 == 2 {
            out.push(tool_msg(
                &format!("demo-long-tool{i}"),
                ActivityKind::Command,
                "Ran the offline checks",
                "$ cargo test --locked\n41 passed, 0 failed in 3.2s",
            ));
        }
        out.push(msg(
            &format!("demo-long-a{i}"),
            Role::Assistant,
            &format!("{a}\n\n_(exchange {}, demo data)_", i + 1),
        ));
    }
    out
}

pub fn demo_data() -> DemoData {
    let projects = vec![
        Project {
            id: "demo-p-kcode".to_string(),
            name: "KCode".to_string(),
        },
        Project {
            id: "demo-p-client".to_string(),
            name: "Northwind client".to_string(),
        },
        Project {
            id: "demo-p-lab".to_string(),
            name: "Home lab".to_string(),
        },
    ];
    // Each thread carries its own believable metadata: one waiting
    // example (the release-notes draft run) and one settled example
    // (the finished backup check, hidden until Show settled). The
    // latest thread stays non-settled, so Demo still opens on it.
    let threads = vec![
        thread(
            "demo-t-rail",
            "demo-p-kcode",
            "Reworking the GPUI timeline anchor",
            "2026-12-13T15:48:00Z",
            false,
            ThreadMeta {
                provider: Some("codex".to_string()),
                model: Some("gpt-5-codex".to_string()),
                effort: Some("high".to_string()),
                runtime_mode: Some("approval-required".to_string()),
                interaction_mode: Some("default".to_string()),
                branch: Some("kp-gpui-timeline-anchor".to_string()),
                worktree: Some("gpui-timeline-anchor".to_string()),
                waiting: false,
                settled: false,
                ..ThreadMeta::default()
            },
        ),
        thread(
            "demo-t-density",
            "demo-p-kcode",
            "Sidebar grouping and density",
            "2026-12-13T14:05:00Z",
            false,
            ThreadMeta {
                provider: Some("devReplay".to_string()),
                model: Some("showcase".to_string()),
                effort: Some("medium".to_string()),
                runtime_mode: Some("approval-required".to_string()),
                interaction_mode: Some("default".to_string()),
                branch: Some("main".to_string()),
                worktree: None,
                waiting: false,
                settled: false,
                ..ThreadMeta::default()
            },
        ),
        thread(
            "demo-t-release",
            "demo-p-client",
            "Release notes for the December update",
            "2026-12-12T17:20:00Z",
            true,
            ThreadMeta {
                provider: Some("devReplay".to_string()),
                model: Some("multi-turn".to_string()),
                effort: Some("low".to_string()),
                runtime_mode: Some("approval-required".to_string()),
                interaction_mode: Some("default".to_string()),
                branch: Some("kp-december-release-notes".to_string()),
                worktree: None,
                waiting: true,
                settled: false,
                ..ThreadMeta::default()
            },
        ),
        thread(
            "demo-t-standup",
            "demo-p-client",
            "Standup notes, week 50",
            "2026-12-11T09:15:00Z",
            false,
            ThreadMeta {
                provider: Some("codex".to_string()),
                model: Some("gpt-5-codex".to_string()),
                effort: Some("low".to_string()),
                runtime_mode: Some("approval-required".to_string()),
                interaction_mode: Some("default".to_string()),
                branch: Some("main".to_string()),
                worktree: None,
                waiting: false,
                settled: false,
                ..ThreadMeta::default()
            },
        ),
        thread(
            "demo-t-backup",
            "demo-p-lab",
            "Quiet-hours backup check",
            "2026-12-10T23:40:00Z",
            false,
            ThreadMeta {
                provider: Some("devReplay".to_string()),
                model: Some("showcase".to_string()),
                effort: Some("low".to_string()),
                runtime_mode: Some("approval-required".to_string()),
                interaction_mode: Some("default".to_string()),
                branch: None,
                worktree: None,
                waiting: false,
                settled: true,
                ..ThreadMeta::default()
            },
        ),
        thread(
            "demo-t-scratch",
            "demo-p-lab",
            "Scratchpad",
            "2026-12-09T08:00:00Z",
            false,
            ThreadMeta::default(),
        ),
    ];
    let mut histories: BTreeMap<String, Vec<Message>> = BTreeMap::new();
    histories.insert("demo-t-rail".to_string(), long_history());
    histories.insert(
        "demo-t-density".to_string(),
        vec![
            msg(
                "demo-d-u0",
                Role::User,
                "The sidebar feels shouty at this density. What would you calm down first?",
            ),
            tool_msg(
                "demo-dtool0",
                ActivityKind::Tool,
                "Measured the sidebar rows",
                "264px wide, 28px rows, 6 projects visible without scrolling",
            ),
            msg(
                "demo-d-a0",
                Role::Assistant,
                "## First calmers\n\n- **Weight, not size.** Titles at regular weight, folder names semibold — hierarchy without shouting.\n- **One accent.** Indigo is reserved for selection, badges, and the primary button.\n- **Time as a whisper.** The timestamp uses the smallest, muted label style.\n\nThe working pill stays indigo-tinted so a running thread is findable at a glance, but a finished thread goes quiet.",
            ),
        ],
    );
    histories.insert(
        "demo-t-release".to_string(),
        vec![
            msg(
                "demo-r-u0",
                Role::User,
                "Draft the December release notes around scrolling and offline demo.",
            ),
            msg(
                "demo-r-a0",
                Role::Assistant,
                "## December update (draft)\n\n- Long conversations scroll without jumping when older history loads.\n- A new **offline demo** shows the full experience with sample data — no server needed.\n- Drafts are kept per thread, even if a send fails.\n\n_Wording is a draft for review; nothing is published from the demo._",
            ),
        ],
    );
    histories.insert(
        "demo-t-standup".to_string(),
        vec![
            msg(
                "demo-s-u0",
                Role::User,
                "Summarize week 50 standup notes into three bullets.",
            ),
            msg(
                "demo-s-a0",
                Role::Assistant,
                "- Timeline anchor work landed behind the POC flag.\n- Sidebar grouping is in review.\n- The demo environment is ready for the Friday walkthrough.",
            ),
        ],
    );
    histories.insert(
        "demo-t-backup".to_string(),
        vec![
            msg(
                "demo-b-u0",
                Role::User,
                "Did last night's backup check pass?",
            ),
            tool_msg(
                "demo-btool0",
                ActivityKind::Tool,
                "Checked the quiet-hours backup",
                "snapshot verified, 0 errors, 12s",
            ),
            msg(
                "demo-b-a0",
                Role::Assistant,
                "Yes — last night's check passed cleanly. The snapshot verified with no errors. Next scheduled check is tonight at the usual quiet hour.",
            ),
        ],
    );
    histories.insert("demo-t-scratch".to_string(), Vec::new());
    DemoData {
        projects,
        threads,
        histories,
    }
}

/// Offline demo engine: owns synthetic histories and page windows. The
/// root feeds pages to the transcript and simulated replies through it.
#[derive(Clone, Debug)]
pub struct DemoEngine {
    pub data: DemoData,
    loaded_start: BTreeMap<String, usize>,
    seq: u64,
}

impl DemoEngine {
    pub fn new() -> Self {
        Self {
            data: demo_data(),
            loaded_start: BTreeMap::new(),
            seq: 0,
        }
    }

    pub fn next_seq(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    /// The currently loaded window for a thread plus whether more exists.
    pub fn page(&self, thread_id: &str) -> (Vec<Message>, bool) {
        let all = self
            .data
            .histories
            .get(thread_id)
            .cloned()
            .unwrap_or_default();
        let start = self.loaded_start(thread_id, all.len());
        let has_more = start > 0;
        (all[start..].to_vec(), has_more)
    }

    fn loaded_start(&self, thread_id: &str, len: usize) -> usize {
        match self.loaded_start.get(thread_id) {
            Some(start) => (*start).min(len),
            None => len.saturating_sub(DEMO_PAGE),
        }
    }

    /// Widen the loaded window by one page. Returns the full loaded
    /// window (so the transcript can preserve its anchor on replace)
    /// and whether still more remains.
    pub fn load_older(&mut self, thread_id: &str) -> (Vec<Message>, bool) {
        let len = self.data.histories.get(thread_id).map_or(0, Vec::len);
        let start = self.loaded_start(thread_id, len).saturating_sub(DEMO_PAGE);
        self.loaded_start.insert(thread_id.to_string(), start);
        self.page(thread_id)
    }

    pub fn append(&mut self, thread_id: &str, message: Message) {
        self.data
            .histories
            .entry(thread_id.to_string())
            .or_default()
            .push(message);
    }

    pub fn set_working(&mut self, thread_id: &str, active: bool) {
        if let Some(t) = self.data.threads.iter_mut().find(|t| t.id == thread_id) {
            t.working = active;
        }
    }

    pub fn bump_updated(&mut self, thread_id: &str, updated_at: &str) {
        if let Some(t) = self.data.threads.iter_mut().find(|t| t.id == thread_id) {
            t.updated_at = updated_at.to_string();
        }
    }

    /// Give a placeholder "New thread" a real title from its first message.
    pub fn retitle_if_placeholder(&mut self, thread_id: &str, first_text: &str) {
        let title: String = first_text
            .split('\n')
            .next()
            .unwrap_or("")
            .chars()
            .take(48)
            .collect();
        let title = title.trim();
        if title.is_empty() {
            return;
        }
        if let Some(t) = self.data.threads.iter_mut().find(|t| t.id == thread_id) {
            if t.title == "New thread" {
                t.title = title.to_string();
            }
        }
    }

    pub fn new_thread(&mut self, project_id: &str, updated_at: &str) -> SessionThread {
        let n = self.next_seq();
        let created = SessionThread {
            id: format!("demo-t-new{n}"),
            project_id: project_id.to_string(),
            title: "New thread".to_string(),
            updated_at: updated_at.to_string(),
            working: false,
            // A fresh thread has no selection yet; never inherit the
            // metadata of whichever thread was open before it.
            meta: ThreadMeta::default(),
        };
        self.data.histories.insert(created.id.clone(), Vec::new());
        self.loaded_start.insert(created.id.clone(), 0);
        self.data.threads.push(created.clone());
        created
    }
}

impl Default for DemoEngine {
    fn default() -> Self {
        Self::new()
    }
}

/// Authored simulated steps: `(kind, summary, details)`. The
/// keyword choice of which scripted steps a demo reply reveals is
/// the long-standing demo shaping; each step's typed kind is
/// paired with it here at authoring time, never derived later
/// from the rendered message text.
fn demo_tool_step_specs(user_text: &str) -> Vec<(ActivityKind, &'static str, &'static str)> {
    let lower = user_text.to_lowercase();
    if lower.contains("test") || lower.contains("check") {
        vec![
            (
                ActivityKind::Command,
                "Ran the offline checks",
                "$ cargo test --locked\n41 passed, 0 failed",
            ),
            (
                ActivityKind::Read,
                "Read the test notes",
                "notes/gpui-poc.md — anchor and draft sections",
            ),
        ]
    } else if lower.contains("code") || lower.contains("rust") || lower.contains("gpui") {
        vec![
            (
                ActivityKind::Read,
                "Read the relevant files",
                "native/src/poc.rs\nnative/src/poc/state.rs",
            ),
            (
                ActivityKind::Tool,
                "Sketched the change",
                "kept to the shell only; no other module touched",
            ),
        ]
    } else {
        vec![(
            ActivityKind::Read,
            "Looked through the demo notes",
            "matched topics: timeline anchor, sidebar, drafts",
        )]
    }
}

/// Simulated tool steps for a demo reply: `(summary, details)` pairs
/// rendered by the root as `Role::System` messages.
pub fn demo_tool_steps(user_text: &str) -> Vec<(String, String)> {
    demo_tool_step_specs(user_text)
        .into_iter()
        .map(|(_, summary, details)| (summary.to_string(), details.to_string()))
        .collect()
}

/// The same simulated steps with their typed cards attached: the
/// `(summary, details)` text is identical to [`demo_tool_steps`]
/// (the root renders `summary\n details` exactly as before), and
/// each step carries status `Done` — these are completed simulated
/// steps revealed in sequence, with no run/attempt identity.
pub fn demo_tool_steps_typed(user_text: &str) -> Vec<(String, String, Activity)> {
    demo_tool_step_specs(user_text)
        .into_iter()
        .map(|(kind, summary, details)| {
            (
                summary.to_string(),
                details.to_string(),
                Activity {
                    kind,
                    status: ActivityStatus::Done,
                    run_id: None,
                    attempt_id: None,
                    label: summary.to_string(),
                    detail: details.to_string(),
                    truncated: false,
                },
            )
        })
        .collect()
}

/// The full simulated assistant reply for a demo send. Deterministic and
/// keyword-shaped so the demo reads like a real (if scripted) exchange.
pub fn demo_reply_text(user_text: &str) -> String {
    let ask: String = user_text.chars().take(120).collect();
    let ask = ask.trim();
    let lower = user_text.to_lowercase();
    if lower.contains("test") || lower.contains("check") {
        format!(
            "## checks\n\nRan the offline checks for: {ask}\n\n- unit tests pass\n- clippy is clean with warnings denied\n- the smoke path draws real frames through the new root\n\nNothing here touched a server — this reply is simulated locally.",
        )
    } else if lower.contains("code") || lower.contains("rust") || lower.contains("gpui") {
        format!(
            "Here is a sketch for that:\n\n```rust\nfn anchor_after_prepend(\n    scroll: &mut Scroll,\n    added_px: f32,\n) {{\n    // Keep the first visible message where the reader left it.\n    scroll.shift_by(added_px);\n}}\n```\n\nFor “{ask}”, the important part is doing the shift in the same frame as the prepend, before the next paint. Otherwise the reader sees a one-frame jump."
        )
    } else {
        format!(
            "## Plan\n\nFor “{ask}”, I would break it into three small steps:\n\n1. **State first** — drafts, selection, and failures live in one pure shell state.\n2. **View second** — the sidebar and composer render from that state only.\n3. **Verify last** — unit tests for transitions, then a drawn-window smoke pass.\n\n> Small steps keep the demo honest: every figure you see came from the state machine, not from a mock-up."
        )
    }
}

/// Current UTC time as an ISO-8601 `Z` string (demo timestamps only).
pub fn now_iso_utc() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    iso_from_unix(secs)
}

pub fn iso_from_unix(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    // Civil-from-days (Howard Hinnant's algorithm), proleptic Gregorian.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100 + yoe / 400);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    let (hh, mm, ss) = (tod / 3600, (tod % 3600) / 60, tod % 60);
    format!("{year:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_long_thread_supports_older_paging() {
        let mut engine = DemoEngine::new();
        let (page, has_more) = engine.page("demo-t-rail");
        assert_eq!(page.len(), DEMO_PAGE);
        assert!(has_more, "long demo thread must have older pages");
        let total = engine.data.histories["demo-t-rail"].len();
        assert!(total > DEMO_PAGE * 2);
        let (wider, _) = engine.load_older("demo-t-rail");
        assert_eq!(wider.len(), DEMO_PAGE * 2);
        // Paging eventually reaches the start and reports no more.
        let mut last_has_more = true;
        for _ in 0..10 {
            let (_, more) = engine.load_older("demo-t-rail");
            last_has_more = more;
            if !more {
                break;
            }
        }
        assert!(!last_has_more);
        let (full, more) = engine.page("demo-t-rail");
        assert!(!more);
        assert_eq!(full.len(), total);
        assert_eq!(full[0].id, "demo-long-u0");
    }

    #[test]
    fn demo_data_shape_and_tool_messages() {
        let data = demo_data();
        assert_eq!(data.projects.len(), 3);
        assert_eq!(data.threads.len(), 6);
        for t in &data.threads {
            assert!(data.histories.contains_key(&t.id), "history for {}", t.id);
        }
        assert!(data.histories["demo-t-scratch"].is_empty());
        let tools: Vec<&Message> = data.histories["demo-t-rail"]
            .iter()
            .filter(|m| m.role == Role::System)
            .collect();
        assert!(!tools.is_empty());
        for t in tools {
            assert!(
                t.text.contains('\n'),
                "tool message needs summary + details: {t:?}"
            );
        }
        assert!(
            data.threads.iter().any(|t| t.working),
            "one demo thread shows working"
        );
    }

    #[test]
    fn demo_metadata_is_per_thread_with_waiting_and_settled_examples() {
        let data = demo_data();
        let by_id = |id: &str| {
            data.threads
                .iter()
                .find(|t| t.id == id)
                .unwrap_or_else(|| panic!("demo thread {id}"))
        };
        let waiting: Vec<&str> = data
            .threads
            .iter()
            .filter(|t| t.meta.waiting)
            .map(|t| t.id.as_str())
            .collect();
        assert_eq!(waiting, vec!["demo-t-release"]);
        let settled: Vec<&str> = data
            .threads
            .iter()
            .filter(|t| t.meta.settled)
            .map(|t| t.id.as_str())
            .collect();
        assert_eq!(settled, vec!["demo-t-backup"]);

        let rail = by_id("demo-t-rail");
        assert!(
            !rail.meta.waiting && !rail.meta.settled,
            "the latest demo thread stays the default-visible pick"
        );
        assert_eq!(rail.meta.provider.as_deref(), Some("codex"));
        assert_eq!(rail.meta.model.as_deref(), Some("gpt-5-codex"));
        assert_eq!(rail.meta.effort.as_deref(), Some("high"));
        assert_eq!(rail.meta.runtime_mode.as_deref(), Some("approval-required"));
        assert_eq!(rail.meta.branch.as_deref(), Some("kp-gpui-timeline-anchor"));
        assert_eq!(rail.meta.worktree.as_deref(), Some("gpui-timeline-anchor"));

        let release = by_id("demo-t-release");
        assert!(release.working && release.meta.waiting && !release.meta.settled);
        assert_eq!(release.meta.model.as_deref(), Some("multi-turn"));

        let backup = by_id("demo-t-backup");
        assert!(!backup.working && backup.meta.settled && !backup.meta.waiting);

        assert_eq!(by_id("demo-t-scratch").meta, ThreadMeta::default());
        assert_ne!(
            rail.meta,
            by_id("demo-t-density").meta,
            "threads do not share one metadata value"
        );
    }

    #[test]
    fn demo_new_thread_and_retitle() {
        let mut engine = DemoEngine::new();
        let created = engine.new_thread("demo-p-kcode", "2026-12-13T16:00:00Z");
        assert_eq!(created.title, "New thread");
        assert_eq!(
            created.meta,
            ThreadMeta::default(),
            "a new demo thread inherits no other thread's metadata"
        );
        let (page, has_more) = engine.page(&created.id);
        assert!(page.is_empty());
        assert!(!has_more);
        engine.retitle_if_placeholder(&created.id, "A question about resizing\nsecond line");
        let t = engine
            .data
            .threads
            .iter()
            .find(|t| t.id == created.id)
            .expect("created thread");
        assert_eq!(t.title, "A question about resizing");
    }

    #[test]
    fn demo_tool_fixtures_carry_typed_cards_without_changing_text() {
        let data = demo_data();
        let mut tool_count = 0usize;
        for messages in data.histories.values() {
            for m in messages {
                if m.role == Role::System {
                    tool_count += 1;
                    let action = m
                        .action
                        .as_ref()
                        .unwrap_or_else(|| panic!("tool fixture {} needs a typed card", m.id));
                    assert_eq!(action.status, ActivityStatus::Done);
                    assert_eq!(action.run_id, None);
                    assert_eq!(action.attempt_id, None);
                    assert!(!action.truncated);
                    // Legacy text is label + details, byte for byte.
                    assert_eq!(m.text, format!("{}\n{}", action.label, action.detail));
                } else {
                    assert!(
                        m.action.is_none(),
                        "prose message {} must never gain a typed card",
                        m.id
                    );
                }
            }
        }
        assert!(tool_count >= 3, "every demo history tool fixture is typed");
        // Authored kinds at the fixture sites.
        let by_id = |id: &str| {
            data.histories
                .values()
                .flat_map(|msgs| msgs.iter())
                .find(|m| m.id == id)
                .unwrap_or_else(|| panic!("fixture {id}"))
        };
        assert_eq!(
            by_id("demo-long-tool2").action.as_ref().unwrap().kind,
            ActivityKind::Command
        );
        assert_eq!(
            by_id("demo-dtool0").action.as_ref().unwrap().kind,
            ActivityKind::Tool
        );
        assert_eq!(
            by_id("demo-btool0").action.as_ref().unwrap().kind,
            ActivityKind::Tool
        );
    }

    #[test]
    fn demo_tool_steps_typed_matches_legacy_steps_and_kinds() {
        let cases: [(&str, &[ActivityKind]); 3] = [
            (
                "please run the tests",
                &[ActivityKind::Command, ActivityKind::Read],
            ),
            ("show rust code", &[ActivityKind::Read, ActivityKind::Tool]),
            ("hello there", &[ActivityKind::Read]),
        ];
        for (ask, kinds) in cases {
            let typed = demo_tool_steps_typed(ask);
            assert_eq!(
                typed
                    .iter()
                    .map(|(s, d, _)| (s.clone(), d.clone()))
                    .collect::<Vec<_>>(),
                demo_tool_steps(ask),
                "typed steps keep the legacy summary/details text"
            );
            assert_eq!(typed.len(), kinds.len());
            for ((summary, details, action), kind) in typed.iter().zip(kinds.iter()) {
                assert_eq!(&action.kind, kind, "step kind for {ask:?}");
                assert_eq!(action.status, ActivityStatus::Done);
                assert_eq!(&action.label, summary);
                assert_eq!(&action.detail, details);
                assert_eq!(action.run_id, None);
                assert_eq!(action.attempt_id, None);
                assert!(!action.truncated);
            }
        }
    }

    #[test]
    fn reply_text_is_shaped_and_tool_steps_exist() {
        for ask in ["please run the tests", "show rust code", "hello there"] {
            assert!(!demo_tool_steps(ask).is_empty());
            assert!(!demo_reply_text(ask).is_empty());
        }
        assert!(demo_reply_text("show rust code").contains("```rust"));
        assert!(demo_reply_text("run the tests").contains("offline checks"));
    }

    #[test]
    fn iso_conversion_known_values() {
        assert_eq!(iso_from_unix(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_from_unix(86_400), "1970-01-02T00:00:00Z");
        assert_eq!(iso_from_unix(1_700_000_000), "2023-11-14T22:13:20Z");
        assert_eq!(iso_from_unix(1_797_120_000), "2026-12-13T00:00:00Z");
    }
}

//! Pure data model for the spike: projects, threads, messages, and the
//! flattened virtual timeline. No GPUI types here, so the anchoring and
//! prepend logic is unit-testable without a window.

use crate::markdown::{LineKind, flatten_markdown};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    User,
    Assistant,
    System,
}

impl Role {
    pub fn label(self) -> &'static str {
        match self {
            Role::User => "You",
            Role::Assistant => "Assistant",
            Role::System => "System",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActivityKind {
    Reasoning,
    Command,
    Read,
    Search,
    Web,
    Edit,
    Mcp,
    Tool,
    Delegate,
    Plan,
    Todo,
    Approval,
    Question,
    Notice,
    Error,
    Compaction,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActivityStatus {
    Idle,
    Pending,
    Running,
    Waiting,
    Done,
    Failed,
    Cancelled,
    Interrupted,
}

/// Structured form of one non-message turn item. Carries display data
/// only (kind, status, run/attempt ids, label, bounded detail); never
/// a wire payload. `truncated` marks label/detail cut to fit bounds.
#[derive(Clone, PartialEq, Eq)]
pub struct Activity {
    pub kind: ActivityKind,
    pub status: ActivityStatus,
    pub run_id: Option<String>,
    pub attempt_id: Option<String>,
    pub label: String,
    pub detail: String,
    pub truncated: bool,
}

/// Counts-only Debug: label/detail text and run/attempt ids must
/// never reach logs through `{:?}` formatting.
impl std::fmt::Debug for Activity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Activity")
            .field("kind", &self.kind)
            .field("status", &self.status)
            .field("label_chars", &self.label.chars().count())
            .field("detail_chars", &self.detail.chars().count())
            .field("truncated", &self.truncated)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct Message {
    pub id: String,
    pub role: Role,
    pub text: String,
    pub action: Option<std::sync::Arc<Activity>>,
}

impl Message {
    pub fn new(id: impl Into<String>, role: Role, text: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            role,
            text: text.into(),
            action: None,
        }
    }

    pub fn with_action(self, action: Activity) -> Self {
        Self {
            action: Some(std::sync::Arc::new(action)),
            ..self
        }
    }
}

/// Counts-only Debug: message id and text must never reach logs
/// through `{:?}` formatting.
impl std::fmt::Debug for Message {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Message")
            .field("role", &self.role)
            .field("text_chars", &self.text.chars().count())
            .field("has_action", &self.action.is_some())
            .finish()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Project {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ThreadSummary {
    pub id: String,
    pub project_id: String,
    pub title: String,
}

#[derive(Clone, Debug)]
pub struct ThreadData {
    pub summary: ThreadSummary,
    pub messages: Vec<Message>,
}

/// One flattened, fixed-height chat row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LineRow {
    pub kind: LineKind,
    pub text: String,
    pub message_index: usize,
}

/// Flattened timeline for one thread. Rows are rebuilt per message so a
/// streaming append or an older-history prepend touches only the affected
/// segment; `msg_start[i]` is the first row of message `i`.
#[derive(Clone, Debug)]
pub struct Timeline {
    messages: Vec<Message>,
    rows: Vec<LineRow>,
    msg_start: Vec<usize>,
    wrap_chars: usize,
}

impl Timeline {
    pub fn new(messages: Vec<Message>, wrap_chars: usize) -> Self {
        let mut tl = Self {
            messages,
            rows: Vec::new(),
            msg_start: Vec::new(),
            wrap_chars: wrap_chars.max(1),
        };
        tl.rebuild_all();
        tl
    }

    pub fn wrap_chars(&self) -> usize {
        self.wrap_chars
    }

    pub fn row_count(&self) -> usize {
        self.rows.len()
    }

    pub fn message_count(&self) -> usize {
        self.messages.len()
    }

    pub fn messages(&self) -> &[Message] {
        &self.messages
    }

    pub fn row(&self, index: usize) -> Option<&LineRow> {
        self.rows.get(index)
    }

    pub fn row_range(&self, range: std::ops::Range<usize>) -> &[LineRow] {
        let end = range.end.min(self.rows.len());
        let start = range.start.min(end);
        &self.rows[start..end]
    }

    fn rows_for(message_index: usize, msg: &Message, wrap_chars: usize) -> Vec<LineRow> {
        let mut out = vec![LineRow {
            kind: LineKind::Meta,
            text: msg.role.label().to_string(),
            message_index,
        }];
        for flat in flatten_markdown(&msg.text, wrap_chars) {
            out.push(LineRow {
                kind: flat.kind,
                text: flat.text,
                message_index,
            });
        }
        out
    }

    fn rebuild_all(&mut self) {
        self.rows.clear();
        self.msg_start.clear();
        for (i, msg) in self.messages.iter().enumerate() {
            self.msg_start.push(self.rows.len());
            self.rows.extend(Self::rows_for(i, msg, self.wrap_chars));
        }
    }

    /// First row index of message `message_index`, if it exists.
    pub fn message_start_row(&self, message_index: usize) -> Option<usize> {
        self.msg_start.get(message_index).copied()
    }

    /// Row offset of message `message_index` within the flattened rows.
    fn message_row_len(&self, message_index: usize) -> usize {
        let start = self.msg_start.get(message_index).copied().unwrap_or(0);
        let end = self
            .msg_start
            .get(message_index + 1)
            .copied()
            .unwrap_or(self.rows.len());
        end.saturating_sub(start)
    }

    /// `(message_index, offset_within_message)` for a flattened row.
    pub fn anchor_at(&self, row: usize) -> Option<(usize, usize)> {
        if self.messages.is_empty() || self.rows.is_empty() {
            return None;
        }
        let row = row.min(self.rows.len() - 1);
        let msg = self.rows[row].message_index;
        Some((msg, row - self.msg_start[msg]))
    }

    pub fn message_id_at_row(&self, row: usize) -> Option<&str> {
        let (msg, _) = self.anchor_at(row)?;
        Some(self.messages[msg].id.as_str())
    }

    /// Row index for a message id + intra-message offset. This is the
    /// stable anchor form across prepends (message indices shift);
    /// `anchor_at`'s index form is only valid until the next prepend.
    pub fn row_for_message_id(&self, message_id: &str, offset: usize) -> Option<usize> {
        let msg = self.messages.iter().position(|m| m.id == message_id)?;
        self.row_for_anchor((msg, offset))
    }

    /// Row index for a `(message, offset)` anchor after a layout change.
    pub fn row_for_anchor(&self, anchor: (usize, usize)) -> Option<usize> {
        let (msg, offset) = anchor;
        let start = self.message_start_row(msg)?;
        let len = self.message_row_len(msg);
        if len == 0 {
            return Some(start);
        }
        Some(start + offset.min(len - 1))
    }

    /// Prepend older messages. Returns the number of rows added before the
    /// previously-first row, so callers can shift scroll by that many rows.
    pub fn prepend_messages(&mut self, mut older: Vec<Message>) -> usize {
        if older.is_empty() {
            return 0;
        }
        let insert_at = 0usize;
        let mut new_rows: Vec<LineRow> = Vec::new();
        let mut new_starts: Vec<usize> = Vec::with_capacity(older.len());
        for (i, msg) in older.iter().enumerate() {
            new_starts.push(new_rows.len());
            new_rows.extend(Self::rows_for(i, msg, self.wrap_chars));
        }
        let added = new_rows.len();
        // Shift existing rows' message indices and starts by the insert size.
        let shift = older.len();
        for row in &mut self.rows {
            row.message_index += shift;
        }
        for start in &mut self.msg_start {
            *start += added;
        }
        let mut starts = new_starts;
        starts.extend_from_slice(&self.msg_start);
        self.msg_start = starts;
        self.rows.splice(insert_at..insert_at, new_rows);
        self.messages.splice(insert_at..insert_at, older.drain(..));
        added
    }

    pub fn append_message(&mut self, msg: Message) {
        let idx = self.messages.len();
        self.msg_start.push(self.rows.len());
        self.rows.extend(Self::rows_for(idx, &msg, self.wrap_chars));
        self.messages.push(msg);
    }

    /// Append a streaming delta to the last message (creating an assistant
    /// message when the timeline is empty). Only that message's rows are
    /// re-flattened. Returns the new row count.
    pub fn append_stream_delta(&mut self, delta: &str) -> usize {
        if self.messages.is_empty() {
            self.append_message(Message::new("stream-0", Role::Assistant, delta.to_string()));
            return self.rows.len();
        }
        let last = self.messages.len() - 1;
        self.messages[last].text.push_str(delta);
        let start = self.msg_start[last];
        let old_end = start + self.message_row_len(last);
        let new_rows = Self::rows_for(last, &self.messages[last], self.wrap_chars);
        self.rows.splice(start..old_end, new_rows);
        self.rows.len()
    }

    /// Replace the last message text (streaming providers may resend the
    /// full text instead of deltas).
    pub fn set_last_message_text(&mut self, text: &str) {
        if self.messages.is_empty() {
            self.append_message(Message::new("stream-0", Role::Assistant, text.to_string()));
            return;
        }
        let last = self.messages.len() - 1;
        self.messages[last].text = text.to_string();
        let start = self.msg_start[last];
        let old_end = start + self.message_row_len(last);
        let new_rows = Self::rows_for(last, &self.messages[last], self.wrap_chars);
        self.rows.splice(start..old_end, new_rows);
    }

    /// Re-wrap every message to `new_wrap_chars`, preserving the anchor at
    /// `anchor_row`. Returns the anchor's row index after the rewrap.
    pub fn rewrap(&mut self, new_wrap_chars: usize, anchor_row: usize) -> Option<usize> {
        let anchor = self.anchor_at(anchor_row);
        self.wrap_chars = new_wrap_chars.max(1);
        self.rebuild_all();
        match anchor {
            Some(a) => self.row_for_anchor(a),
            None => None,
        }
    }
}

/// Sidebar rows: one uniform-height header per project followed by its threads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SidebarRow {
    ProjectHeader(usize),
    Thread(usize),
}

pub fn build_sidebar_rows(workspace: &Workspace) -> Vec<SidebarRow> {
    let mut rows = Vec::new();
    for (pi, project) in workspace.projects.iter().enumerate() {
        rows.push(SidebarRow::ProjectHeader(pi));
        for (ti, thread) in workspace.threads.iter().enumerate() {
            if thread.summary.project_id == project.id {
                rows.push(SidebarRow::Thread(ti));
            }
        }
    }
    rows
}

#[derive(Clone, Debug, Default)]
pub struct Workspace {
    pub projects: Vec<Project>,
    pub threads: Vec<ThreadData>,
}

const WRAP_SENTENCE: &str = "The quick brown fox jumps over the lazy dog while the \
renderer lays out only the rows that are actually visible in the viewport today. ";

fn synthetic_assistant_text(i: usize) -> String {
    format!(
        "## Finding {i}\n\n{}{}\n\n```rust\nfn step_{i}(rows: usize) -> usize {{\n    rows * 2 + {i}\n}}\n```\n\n- check the anchor\n- measure the frame\n",
        WRAP_SENTENCE,
        WRAP_SENTENCE.chars().take(WRAP_SENTENCE.chars().count() / 2).collect::<String>()
    )
}

/// Deterministic synthetic workspace. One thread in the first project is
/// generated until its flattened timeline reaches at least
/// `long_thread_min_rows` rows at an 80-character wrap (the benchmark uses
/// 10,000). Other projects/threads get short markdown histories.
pub fn synthetic_workspace(long_thread_min_rows: usize) -> (Workspace, usize) {
    let mut projects = Vec::new();
    let mut threads: Vec<ThreadData> = Vec::new();
    for p in 0..12 {
        projects.push(Project {
            id: format!("project-{p}"),
            name: format!("Project {p}"),
        });
    }
    for p in 0..12 {
        for t in 0..10 {
            let n = p * 10 + t;
            threads.push(ThreadData {
                summary: ThreadSummary {
                    id: format!("thread-{n}"),
                    project_id: format!("project-{p}"),
                    title: format!("Synthetic thread {n}"),
                },
                messages: vec![
                    Message::new(
                        format!("m{n}-u0"),
                        Role::User,
                        format!("Please explain synthetic topic {n} with an example."),
                    ),
                    Message::new(
                        format!("m{n}-a0"),
                        Role::Assistant,
                        synthetic_assistant_text(n),
                    ),
                ],
            });
        }
    }

    // The long thread: many user/assistant pairs until the row target is met.
    let mut messages: Vec<Message> = Vec::new();
    let mut rows = 0usize;
    let mut i = 0usize;
    while rows < long_thread_min_rows {
        let user = Message::new(
            format!("long-u{i}"),
            Role::User,
            format!("Question {i}: how does virtualized scrolling stay fast with a very long history?"),
        );
        let assistant = Message::new(
            format!("long-a{i}"),
            Role::Assistant,
            synthetic_assistant_text(i),
        );
        rows += Timeline::new(vec![user.clone()], 80).row_count();
        rows += Timeline::new(vec![assistant.clone()], 80).row_count();
        messages.push(user);
        messages.push(assistant);
        i += 1;
    }
    let long_index = threads.len();
    threads.push(ThreadData {
        summary: ThreadSummary {
            id: "thread-long".to_string(),
            project_id: "project-0".to_string(),
            title: "Long synthetic thread (10k rows)".to_string(),
        },
        messages,
    });

    (Workspace { projects, threads }, long_index)
}

/// Group thread indices by project id, preserving workspace order.
pub fn threads_by_project(workspace: &Workspace) -> BTreeMap<String, Vec<usize>> {
    let mut map: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (i, t) in workspace.threads.iter().enumerate() {
        map.entry(t.summary.project_id.clone())
            .or_default()
            .push(i);
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(id: &str, role: Role, text: &str) -> Message {
        Message::new(id, role, text)
    }

    #[test]
    fn message_action_defaults_none_and_debug_hides_content() {
        let plain = msg("id-plain", Role::User, "plain body");
        assert!(plain.action.is_none());

        let activity = Activity {
            kind: ActivityKind::Command,
            status: ActivityStatus::Running,
            run_id: Some("RUN-MARKER".to_string()),
            attempt_id: Some("ATTEMPT-MARKER".to_string()),
            label: "LABEL-MARKER".to_string(),
            detail: "DETAIL-MARKER".to_string(),
            truncated: true,
        };
        let with = msg("id-with", Role::System, "legacy body").with_action(activity.clone());
        assert_eq!(with.id, "id-with");
        assert_eq!(with.text, "legacy body");
        let attached = with.action.as_ref().expect("action attached");
        assert_eq!(**attached, activity);
        assert!(std::sync::Arc::ptr_eq(
            &with.action.clone().expect("action"),
            attached
        ));

        let message_debug = format!("{with:?}");
        assert!(
            !message_debug.contains("legacy body"),
            "message debug stays counts-only"
        );
        assert!(
            !message_debug.contains("id-with"),
            "message debug hides ids"
        );
        let activity_debug = format!("{:?}", activity);
        assert!(
            activity_debug.contains("Command"),
            "kind shown: {activity_debug}"
        );
        assert!(
            activity_debug.contains("Running"),
            "status shown: {activity_debug}"
        );
        for marker in [
            "LABEL-MARKER",
            "DETAIL-MARKER",
            "RUN-MARKER",
            "ATTEMPT-MARKER",
        ] {
            assert!(
                !activity_debug.contains(marker),
                "activity debug hides content"
            );
            assert!(
                !message_debug.contains(marker),
                "message debug hides content"
            );
        }
    }

    #[test]
    fn timeline_rows_include_meta_per_message() {
        let tl = Timeline::new(
            vec![
                msg("a", Role::User, "hello world"),
                msg("b", Role::Assistant, "one\n\ntwo"),
            ],
            80,
        );
        assert_eq!(tl.row_count(), 5);
        assert_eq!(tl.row(0).unwrap().kind, LineKind::Meta);
        assert_eq!(tl.message_id_at_row(4), Some("b"));
        assert_eq!(tl.anchor_at(4), Some((1, 2)));
    }

    #[test]
    fn prepend_preserves_anchor_message_and_offset() {
        let mut tl = Timeline::new(
            vec![
                msg("a", Role::User, "first"),
                msg("b", Role::Assistant, "second"),
            ],
            80,
        );
        let anchor_id = tl.message_id_at_row(2).unwrap().to_string(); // header of b
        assert_eq!(anchor_id, "b");
        let added = tl.prepend_messages(vec![
            msg("x", Role::User, "older one\n\nolder two"),
            msg("y", Role::Assistant, "older answer"),
        ]);
        assert!(added > 0);
        let new_row = tl.row_for_message_id(&anchor_id, 0).unwrap();
        assert_eq!(tl.message_id_at_row(new_row), Some("b"));
        assert_eq!(new_row, 2 + added);
    }

    #[test]
    fn rewrap_keeps_anchor_on_same_message() {
        let mut tl = Timeline::new(
            vec![
                msg("a", Role::User, "short"),
                msg(
                    "b",
                    Role::Assistant,
                    "one two three four five six seven eight nine ten eleven twelve",
                ),
            ],
            60,
        );
        let before_id = tl.message_id_at_row(3).unwrap().to_string();
        let anchor = tl.anchor_at(3).unwrap();
        let new_row = tl.rewrap(20, 3).unwrap();
        assert_eq!(tl.message_id_at_row(new_row), Some(before_id.as_str()));
        assert_eq!(tl.anchor_at(new_row).map(|a| a.0), Some(anchor.0));
        assert!(tl.row_count() > 4);
    }

    #[test]
    fn streaming_delta_reextends_last_message_only() {
        let mut tl = Timeline::new(vec![msg("a", Role::User, "hi")], 80);
        let before = tl.row_count();
        tl.append_stream_delta("assistant start");
        // Now the last (only) message is the user message with appended text;
        // row count must not drop and ids stay stable.
        assert!(tl.row_count() >= before);
        assert_eq!(tl.messages()[0].id, "a");
        tl.append_message(msg("b", Role::Assistant, "part"));
        tl.append_stream_delta(" continued\n\nnew paragraph");
        assert!(tl.row_count() > before);
        let texts: Vec<&str> = tl
            .row_range(0..tl.row_count())
            .iter()
            .map(|r| r.text.as_str())
            .collect();
        assert!(texts.contains(&"new paragraph"));
    }

    #[test]
    fn synthetic_workspace_reaches_10k_rows() {
        let (ws, long_index) = synthetic_workspace(10_000);
        let tl = Timeline::new(ws.threads[long_index].messages.clone(), 80);
        assert!(
            tl.row_count() >= 10_000,
            "long thread has {} rows",
            tl.row_count()
        );
        let sidebar = build_sidebar_rows(&ws);
        assert_eq!(
            sidebar.len(),
            ws.projects.len() + ws.threads.len(),
            "one header per project plus one row per thread"
        );
    }
}

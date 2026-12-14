//! Non-message turn items as structured [`Activity`] rows.
//!
//! The legacy plain text is preserved: the message text is still the
//! summary first line plus detail lines, for search and older
//! consumers. The same pieces ride `Message.action` (kind, status,
//! run/attempt ids, label, detail) so the view never has to re-parse
//! text. Every string is sanitized (control characters other than
//! newline/tab become U+FFFD; labels flatten whitespace) and capped
//! before allocation: structured tool input/output renders through a
//! bounded writer that stops at its budget instead of serializing
//! the whole value, and credential-shaped fields are withheld.
//! Provider-omitted bodies (`*Omitted`) are never rendered even when
//! a payload still carries them; any cut sets `Activity::truncated`.
//! `deferredWork` bodies are not fetched here: only their withheld
//! item count is summarized, never the cursor that addresses them.

use crate::model::{Activity, ActivityKind, ActivityStatus, Message, Role};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// Hard bounds for one activity row. Per-field caps below keep each
/// line small; these stop a flood of lines (search results, todo
/// steps) from allocating without limit.
const MAX_DETAIL_LINES: usize = 64;
const MAX_DETAIL_CHARS: usize = 8192;
const MAX_STRUCTURED_DEPTH: usize = 24;

/// Run-attempt resolution index learned from projection `attempts`
/// and `nodes` arrays (mirrors `resolveAttemptId` in the web's
/// `threadFeed`): an item's attempt is the attempt whose root node
/// is the item's node ancestry, within the item's own run.
#[derive(Clone, Debug, Default)]
pub(super) struct AttemptIndex {
    /// Root node id -> (attempt id, run id).
    by_root: HashMap<String, (String, String)>,
    /// Node id -> (root node id, parent node id; "" when none).
    nodes: HashMap<String, (String, String)>,
}

impl AttemptIndex {
    /// Replace the maps from one projection's `attempts`/`nodes`
    /// lists. A list whose key is absent (legacy payloads) leaves
    /// the corresponding map untouched.
    pub(super) fn ingest_projection(&mut self, projection: &Value) {
        if let Some(attempts) = projection.get("attempts").and_then(Value::as_array) {
            let mut by_root: HashMap<String, (String, String)> = HashMap::new();
            for attempt in attempts {
                let (Some(id), Some(root)) =
                    (field_str(attempt, "id"), field_str(attempt, "rootNodeId"))
                else {
                    continue;
                };
                let run = field_str(attempt, "runId").unwrap_or("");
                by_root.insert(
                    root.trim().to_string(),
                    (id.trim().to_string(), run.trim().to_string()),
                );
            }
            self.by_root = by_root;
        }
        if let Some(nodes) = projection.get("nodes").and_then(Value::as_array) {
            let mut map: HashMap<String, (String, String)> = HashMap::new();
            for node in nodes {
                let Some(id) = field_str(node, "id") else {
                    continue;
                };
                let root = field_str(node, "rootNodeId").unwrap_or(id);
                let parent = field_str(node, "parentNodeId").unwrap_or("");
                map.insert(
                    id.trim().to_string(),
                    (root.trim().to_string(), parent.trim().to_string()),
                );
            }
            self.nodes = map;
        }
    }

    pub(super) fn clear(&mut self) {
        self.by_root.clear();
        self.nodes.clear();
    }

    /// The attempt id for one turn item, when resolvable: a direct
    /// `attemptId`/`runAttemptId` field, else the node-ancestry
    /// walk over the projection index, in the item's own run.
    pub(super) fn resolve(&self, item: &Value) -> Option<String> {
        if let Some(id) = field_str(item, "attemptId").or_else(|| field_str(item, "runAttemptId")) {
            return Some(id.trim().to_string());
        }
        let run = field_str(item, "runId")?.trim();
        let mut node = field_str(item, "nodeId")?.trim().to_string();
        let mut visited: HashSet<String> = HashSet::new();
        for _ in 0..256 {
            if !visited.insert(node.clone()) {
                return None;
            }
            if let Some((attempt, attempt_run)) = self.by_root.get(&node) {
                if attempt_run.trim() == run {
                    return Some(attempt.clone());
                }
            }
            let (root, parent) = self.nodes.get(&node)?;
            if let Some((attempt, attempt_run)) = self.by_root.get(root) {
                if attempt_run.trim() == run {
                    return Some(attempt.clone());
                }
            }
            if parent.is_empty() {
                return None;
            }
            node = parent.clone();
        }
        None
    }
}

/// Terminal activity status for an authoritative run status.
pub(super) fn terminal_status_for_run(status: &str) -> Option<ActivityStatus> {
    match status {
        "completed" => Some(ActivityStatus::Done),
        "interrupted" => Some(ActivityStatus::Interrupted),
        "failed" => Some(ActivityStatus::Failed),
        "cancelled" => Some(ActivityStatus::Cancelled),
        "rolled_back" => Some(ActivityStatus::Cancelled),
        _ => None,
    }
}

/// Whether an activity status is still live (abandoned when its run
/// ends): running, waiting, or pending.
fn is_live_status(status: ActivityStatus) -> bool {
    matches!(
        status,
        ActivityStatus::Running | ActivityStatus::Waiting | ActivityStatus::Pending
    )
}

/// End one abandoned live activity at `status`. Returns true when the
/// row changed. The text first line loses its live-status suffix so
/// legacy text agrees with the structured status.
fn end_message(message: &mut Message, status: ActivityStatus) -> bool {
    let Some(action) = &message.action else {
        return false;
    };
    if !is_live_status(action.status) {
        return false;
    }
    let mut next = (**action).clone();
    next.status = status;
    next.label = retitle(&next.label, status);
    message.text = retitle(&message.text, status);
    message.action = Some(Arc::new(next));
    true
}

/// End every abandoned live activity of `run_id` at the run's
/// terminal status, in place, and return the changed messages (for
/// `Update` events).
pub(super) fn end_run_activities(
    messages: &mut [Message],
    run_id: &str,
    status: ActivityStatus,
) -> Vec<Message> {
    let run_id = run_id.trim();
    let mut changed = Vec::new();
    for message in messages.iter_mut() {
        let Some(action) = &message.action else {
            continue;
        };
        if action.run_id.as_deref() != Some(run_id) {
            continue;
        }
        if end_message(message, status) {
            changed.push(message.clone());
        }
    }
    changed
}

/// Terminal run statuses keyed by full (trimmed) run id, from one
/// runs array. A later non-terminal entry for the same id supersedes
/// an earlier terminal one.
pub(super) fn terminal_runs(runs: &[Value]) -> HashMap<String, ActivityStatus> {
    let mut map: HashMap<String, ActivityStatus> = HashMap::new();
    for run in runs {
        let Some(id) = field_str(run, "id") else {
            continue;
        };
        let id = id.trim();
        match terminal_status_for_run(run.get("status").and_then(Value::as_str).unwrap_or("")) {
            Some(status) => {
                map.insert(id.to_string(), status);
            }
            None => {
                map.remove(id);
            }
        }
    }
    map
}

/// End every abandoned live activity whose run is terminal in
/// `terminal`, in one pass over the messages (the map is the runs).
/// Snapshot and older-page decodes call this once for all terminal
/// runs, never once per run.
pub(super) fn end_terminal_runs(
    messages: &mut [Message],
    terminal: &HashMap<String, ActivityStatus>,
) {
    if terminal.is_empty() {
        return;
    }
    for message in messages.iter_mut() {
        let Some(action) = &message.action else {
            continue;
        };
        let Some(run_id) = action.run_id.as_deref() else {
            continue;
        };
        let Some(status) = terminal.get(run_id).copied() else {
            continue;
        };
        end_message(message, status);
    }
}

fn retitle(text: &str, status: ActivityStatus) -> String {
    let (first, rest) = match text.find('\n') {
        Some(index) => (&text[..index], &text[index..]),
        None => (text, ""),
    };
    let mut first = first.to_string();
    for suffix in [
        " (running)",
        " (waiting)",
        " (pending)",
        " (preparing)",
        " (queued)",
        " (starting)",
    ] {
        if let Some(stripped) = first.strip_suffix(suffix) {
            first = stripped.to_string();
            break;
        }
    }
    match status {
        ActivityStatus::Failed => first.push_str(" (failed)"),
        ActivityStatus::Cancelled => first.push_str(" (cancelled)"),
        _ => {}
    }
    format!("{first}{rest}")
}

/// A wire string field, borrowed and only when non-blank. No clone:
/// callers clip the slice, so a huge field never allocates in full.
fn field_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
}

/// Sanitize one character for detail text: control characters other
/// than newline/tab become U+FFFD.
fn safe_char(c: char) -> char {
    if c.is_control() && c != '\n' && c != '\t' {
        '�'
    } else {
        c
    }
}

/// Sanitize and clip to at most `max_chars` characters (plus a
/// trailing ellipsis when cut). Stops scanning at the cap, so a
/// huge input costs only the bounded output. Returns the cut flag.
fn clip_flagged(text: &str, max_chars: usize) -> (String, bool) {
    let mut out = String::new();
    let mut iter = text.chars();
    for c in iter.by_ref().take(max_chars) {
        out.push(safe_char(c));
    }
    let truncated = iter.next().is_some();
    if truncated {
        out.push('…');
    }
    (out, truncated)
}

fn clip(text: &str, max_chars: usize) -> String {
    clip_flagged(text, max_chars).0
}

/// Label form of [`clip_flagged`]: all whitespace runs flatten to
/// single spaces, because a label is one line.
fn clip_label(text: &str, max_chars: usize) -> (String, bool) {
    let mut out = String::new();
    let mut iter = text.chars();
    let mut pending_space = false;
    let mut taken = 0usize;
    for c in iter.by_ref() {
        if c.is_whitespace() {
            pending_space = true;
            continue;
        }
        if pending_space && !out.is_empty() {
            out.push(' ');
            taken += 1;
        }
        pending_space = false;
        if taken >= max_chars {
            return (format!("{out}…"), true);
        }
        out.push(if c.is_control() { '�' } else { c });
        taken += 1;
    }
    (out, false)
}

/// First line of `text`, trimmed, clipped, sanitized.
fn first_line_flagged(text: &str, max_chars: usize) -> (String, bool) {
    let line = text.lines().next().unwrap_or("").trim();
    clip_flagged(line, max_chars)
}

/// Bounded detail-line collector: per-line caps are applied by the
/// callers, this enforces the row-wide line/char budget and flags
/// anything dropped.
#[derive(Default)]
struct Details {
    lines: Vec<String>,
    chars: usize,
    truncated: bool,
}

impl Details {
    fn is_full(&self) -> bool {
        self.lines.len() >= MAX_DETAIL_LINES || self.chars >= MAX_DETAIL_CHARS
    }

    fn push_line(&mut self, line: String) {
        if line.is_empty() {
            return;
        }
        if self.is_full() {
            self.truncated = true;
            return;
        }
        let count = line.chars().count();
        if self.chars + count > MAX_DETAIL_CHARS && !self.lines.is_empty() {
            self.truncated = true;
            return;
        }
        self.chars += count;
        self.lines.push(line);
    }

    fn push_field(&mut self, text: Option<&str>, max_chars: usize) {
        let Some(text) = text else {
            return;
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return;
        }
        let (line, cut) = clip_flagged(trimmed, max_chars);
        if cut {
            self.truncated = true;
        }
        self.push_line(line);
    }

    fn text(&self) -> String {
        self.lines.join("\n")
    }
}

/// Summary line for an activity item: its wire title when present,
/// else the per-type fallback, with a live/failed status suffix.
/// Returns the cut flag for the row's `truncated`.
fn activity_summary(item: &Value, fallback: &str) -> (String, bool) {
    let (mut summary, mut truncated) = match field_str(item, "title") {
        Some(t) => clip_label(t.trim(), 200),
        None => (fallback.to_string(), false),
    };
    let status = item.get("status").and_then(Value::as_str).unwrap_or("");
    const SUFFIX_STATUSES: [&str; 8] = [
        "preparing",
        "queued",
        "starting",
        "running",
        "waiting",
        "pending",
        "failed",
        "cancelled",
    ];
    if SUFFIX_STATUSES.contains(&status) && !summary.ends_with(status) {
        summary.push_str(&format!(" ({status})"));
    }
    if summary.chars().count() > 240 {
        let (capped, cut) = clip_label(&summary, 240);
        summary = capped;
        truncated |= cut;
    }
    (summary, truncated)
}

/// Whether an object key names credential-shaped data. The key is
/// scanned as alphanumeric-lowercase stream with a small sliding
/// window (longer than the longest needle), so a huge key, or one
/// with a long prefix before the needle, allocates only the window.
/// Ordinary path keys (`path`, `filePath`, `pathname`) match no
/// needle and stay visible.
fn sensitive_key(key: &str) -> bool {
    const NEEDLES: [&str; 19] = [
        "apikey",
        "password",
        "passwd",
        "passphrase",
        "pass",
        "pwd",
        "secret",
        "token",
        "authorization",
        "auth",
        "credential",
        "privatekey",
        "cookie",
        "bearer",
        "accesskey",
        "sessionkey",
        "session",
        "signature",
        "clientsecret",
    ];
    const KEEP: usize = 16;
    let mut window = String::with_capacity(KEEP + 1);
    for c in key.chars().filter(|c| c.is_ascii_alphanumeric()) {
        for lc in c.to_lowercase() {
            window.push(lc);
            if NEEDLES.iter().any(|needle| window.ends_with(needle)) {
                return true;
            }
            if window.chars().count() > KEEP {
                let first = window.chars().next().map_or(0, char::len_utf8);
                window.drain(..first);
            }
        }
    }
    false
}

/// Contract pairing-code alphabet (`PAIRING_CODE_ALPHABET`):
/// digits 2-9 and letters A-Z except I and O, case-insensitive.
fn is_pairing_alphabet(c: char) -> bool {
    let upper = c.to_ascii_uppercase();
    matches!(upper, '2'..='9') || (upper.is_ascii_uppercase() && upper != 'I' && upper != 'O')
}

fn word_at(chars: &[char], start: usize, word: &str) -> bool {
    chars.len() >= start + word.len()
        && chars[start..start + word.len()]
            .iter()
            .zip(word.chars())
            .all(|(c, w)| c.eq_ignore_ascii_case(&w))
}

/// End index of a permanent pairing code at `start` (which matches
/// `KCP`): the grouped form (separator plus four alphabet characters,
/// eight times), a compact/direct run of at least 20 alphanumerics,
/// or, when the bounded source was cut, a partial code reaching the
/// cut end. `None` when this is not a code.
fn kcp_match_end(chars: &[char], start: usize, source_truncated: bool) -> Option<usize> {
    let mut scan = start + 3;
    let mut groups = 0usize;
    while groups < 8 {
        if scan + 5 <= chars.len()
            && (chars[scan] == '-' || chars[scan].is_whitespace())
            && chars[scan + 1..scan + 5]
                .iter()
                .all(|&c| is_pairing_alphabet(c))
        {
            scan += 5;
            groups += 1;
        } else {
            break;
        }
    }
    if groups == 8 {
        return Some(scan);
    }
    let mut end = start + 3;
    while end < chars.len() && chars[end].is_ascii_alphanumeric() {
        end += 1;
    }
    if end - (start + 3) >= 20 {
        return Some(end);
    }
    if source_truncated && end == chars.len() && end - (start + 3) >= 8 {
        return Some(end);
    }
    if source_truncated && groups >= 2 && scan == chars.len() {
        return Some(scan);
    }
    None
}

/// Bounded tool-string detail with obvious credentials redacted:
/// `Bearer` tokens and permanent `KCP` pairing codes (grouped and
/// compact) become `[redacted]`, everything else is the actual
/// (sanitized) tool text, clipped to `max_chars`. Only a bounded
/// prefix (`max_chars` plus a redaction margin) is ever copied, so
/// a huge string costs only the bounded output. Returns the cut
/// flag for the row's `truncated`.
fn redact_tool_string(text: &str, max_chars: usize) -> (String, bool) {
    let take = max_chars.saturating_add(512);
    let mut source = String::new();
    let mut iter = text.chars();
    for c in iter.by_ref().take(take) {
        source.push(safe_char(c));
    }
    let source_truncated = iter.next().is_some();
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::new();
    let mut index = 0usize;
    while index < chars.len() {
        let boundary = index == 0 || !chars[index - 1].is_ascii_alphanumeric();
        if boundary && word_at(&chars, index, "bearer") {
            let after = index + 6;
            let mut token_start = after;
            while token_start < chars.len() && chars[token_start].is_whitespace() {
                token_start += 1;
            }
            if token_start > after && token_start < chars.len() {
                let mut end = token_start;
                while end < chars.len() && !chars[end].is_whitespace() {
                    end += 1;
                }
                out.extend(&chars[index..index + 6]);
                out.push(' ');
                out.push_str("[redacted]");
                index = end;
                continue;
            }
        }
        if boundary && word_at(&chars, index, "kcp") {
            if let Some(end) = kcp_match_end(&chars, index, source_truncated) {
                out.push_str("[redacted]");
                index = end;
                continue;
            }
        }
        out.push(chars[index]);
        index += 1;
    }
    let (clipped, cut) = clip_flagged(&out, max_chars);
    (clipped, source_truncated || cut)
}

/// Compact JSON-ish writer that stops at a character budget instead
/// of serializing the whole value. Sensitive object values render
/// as `"[withheld]"`; nesting past the depth cap renders `…`.
struct BoundedWriter {
    out: String,
    left: usize,
    truncated: bool,
}

impl BoundedWriter {
    fn new(max_chars: usize) -> Self {
        Self {
            out: String::with_capacity(max_chars.min(4096)),
            left: max_chars,
            truncated: false,
        }
    }

    fn push_char(&mut self, c: char) {
        if self.left == 0 {
            self.truncated = true;
            return;
        }
        self.out.push(c);
        self.left -= 1;
    }

    fn push_str(&mut self, text: &str) {
        for c in text.chars() {
            if self.left == 0 {
                self.truncated = true;
                return;
            }
            self.out.push(c);
            self.left -= 1;
        }
    }

    fn escaped(&mut self, text: &str) {
        for c in text.chars() {
            if self.left == 0 {
                self.truncated = true;
                return;
            }
            match c {
                '"' | '\\' => {
                    self.push_char('\\');
                    self.push_char(c);
                }
                '\n' => self.push_str("\\n"),
                '\r' => self.push_str("\\r"),
                '\t' => self.push_str("\\t"),
                c if c.is_control() => self.push_char('�'),
                c => self.push_char(c),
            }
        }
    }

    fn value(&mut self, value: &Value, depth: usize) {
        if self.left == 0 {
            self.truncated = true;
            return;
        }
        match value {
            Value::Null => self.push_str("null"),
            Value::Bool(b) => self.push_str(if *b { "true" } else { "false" }),
            Value::Number(n) => self.push_str(&n.to_string()),
            Value::String(s) => {
                self.push_char('"');
                if self.left > 0 {
                    let (rendered, cut) = redact_tool_string(s, self.left);
                    if cut {
                        self.truncated = true;
                    }
                    self.escaped(&rendered);
                }
                self.push_char('"');
            }
            Value::Array(items) => {
                if depth >= MAX_STRUCTURED_DEPTH {
                    self.truncated = true;
                    self.push_str("…");
                    return;
                }
                self.push_char('[');
                for (index, entry) in items.iter().enumerate() {
                    if index > 0 {
                        self.push_char(',');
                    }
                    if self.left == 0 {
                        self.truncated = true;
                        break;
                    }
                    self.value(entry, depth + 1);
                }
                self.push_char(']');
            }
            Value::Object(map) => {
                if depth >= MAX_STRUCTURED_DEPTH {
                    self.truncated = true;
                    self.push_str("…");
                    return;
                }
                self.push_char('{');
                for (index, (key, entry)) in map.iter().enumerate() {
                    if index > 0 {
                        self.push_char(',');
                    }
                    if self.left == 0 {
                        self.truncated = true;
                        break;
                    }
                    self.push_char('"');
                    self.escaped(key);
                    self.push_str("\":");
                    if sensitive_key(key) {
                        self.push_str("\"[withheld]\"");
                    } else {
                        self.value(entry, depth + 1);
                    }
                }
                self.push_char('}');
            }
        }
    }
}

/// Bounded rendering of an unknown-valued tool input/output field:
/// top-level strings render as their actual bounded detail (with
/// obvious `Bearer`/`KCP` credentials redacted), structures render
/// compactly without ever materializing the full serialization.
fn render_bounded(value: &Value, max_chars: usize) -> (String, bool) {
    match value {
        Value::String(s) => redact_tool_string(s, max_chars),
        Value::Null => (String::new(), false),
        Value::Bool(b) => (b.to_string(), false),
        Value::Number(n) => clip_flagged(&n.to_string(), max_chars),
        Value::Array(_) | Value::Object(_) => {
            let mut writer = BoundedWriter::new(max_chars);
            writer.value(value, 0);
            (writer.out, writer.truncated)
        }
    }
}

/// Whether bounded command output text describes a failure, per
/// `toolOutputIndicatesFailure`/`commandIndicatesFailure` in the
/// shared web code: a coarse failure hint plus one specific
/// not-found / exit-code pattern. Scans at most the first 32,768
/// characters, ASCII-lowercased into a bounded buffer.
fn tool_output_indicates_failure(output: &str) -> bool {
    let text: String = output
        .chars()
        .take(32_768)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    let hint = [
        "enoent",
        "no such",
        "no files found",
        "not found",
        "commandnotfound",
        "not recognized",
        "cannot find path",
        "cannot be found",
        "exit",
    ]
    .iter()
    .any(|needle| text.contains(needle));
    if !hint {
        return false;
    }
    if [
        "file not found",
        "no files found",
        "enoent",
        "no such file",
        "commandnotfoundexception",
        "command not found",
        "is not recognized as the name of a cmdlet",
        "a parameter cannot be found that matches parameter name",
    ]
    .iter()
    .any(|needle| text.contains(needle))
    {
        return true;
    }
    if text.contains("cannot find path") && text.contains("because it does not exist") {
        return true;
    }
    if text.contains("is not recognized") && text.contains("the term '") {
        return true;
    }
    exit_code_text(&text)
}

/// Whether `text` (already ASCII-lowercased) contains `exit code`
/// followed by a separator and a nonzero number.
fn exit_code_text(text: &str) -> bool {
    for (index, _) in text.match_indices("exit code") {
        let rest = &text[index + "exit code".len()..];
        let mut chars = rest.chars().peekable();
        let mut separated = false;
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
            separated = true;
        }
        if chars.peek() == Some(&':') {
            chars.next();
            separated = true;
        }
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
            separated = true;
        }
        if separated && chars.next().is_some_and(|c| matches!(c, '1'..='9')) {
            return true;
        }
    }
    false
}

/// Whether a completed `command_execution` actually failed, per the
/// web work-log presentation: a reported exit code outranks both
/// the `outputIndicatesFailure` flag and failure text in the output.
fn command_indicates_failure(item: &Value) -> bool {
    if let Some(code) = item.get("exitCode").and_then(Value::as_i64) {
        return code != 0;
    }
    if item.get("outputIndicatesFailure").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if item.get("outputOmitted").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    field_str(item, "output").is_some_and(tool_output_indicates_failure)
}

fn activity_status(item: &Value, wire: &str) -> ActivityStatus {
    match item.get("status").and_then(Value::as_str) {
        Some("idle") => ActivityStatus::Idle,
        Some("pending") => ActivityStatus::Pending,
        Some("running") => ActivityStatus::Running,
        Some("waiting") => ActivityStatus::Waiting,
        Some("completed") => {
            if wire == "command_execution" && command_indicates_failure(item) {
                ActivityStatus::Failed
            } else {
                ActivityStatus::Done
            }
        }
        Some("failed") => ActivityStatus::Failed,
        Some("cancelled") => ActivityStatus::Cancelled,
        Some("interrupted") => ActivityStatus::Interrupted,
        _ => status_fallback(item, wire),
    }
}

/// Status for legacy payloads without a wire `status`: unresolved
/// request cards wait (mirroring the pending-tracker's read), the
/// rest are idle historical rows.
fn status_fallback(item: &Value, wire: &str) -> ActivityStatus {
    let node_bound = item.get("nodeId").is_some_and(|node| !node.is_null());
    let field = |key: &str| item.get(key).and_then(Value::as_str);
    match wire {
        "approval_request" => ActivityStatus::Waiting,
        "user_input_request" => {
            if item
                .get("questionAnswer")
                .is_some_and(|answer| !answer.is_null())
            {
                ActivityStatus::Done
            } else {
                ActivityStatus::Waiting
            }
        }
        "secret_request" => match field("secretStatus") {
            Some("saved") => ActivityStatus::Done,
            Some("declined") | Some("cancelled") => ActivityStatus::Cancelled,
            _ if node_bound => ActivityStatus::Waiting,
            _ => ActivityStatus::Idle,
        },
        "link_request" => match field("linkStatus") {
            Some("linked") => ActivityStatus::Done,
            Some("declined") | Some("cancelled") => ActivityStatus::Cancelled,
            Some("failed") => ActivityStatus::Failed,
            _ if node_bound => ActivityStatus::Waiting,
            _ => ActivityStatus::Idle,
        },
        "feedback_request" => match field("feedbackStatus") {
            Some("sent") => ActivityStatus::Done,
            Some("declined") | Some("cancelled") => ActivityStatus::Cancelled,
            _ => ActivityStatus::Waiting,
        },
        "handoff_request" => match field("handoffStatus") {
            Some("accepted") => ActivityStatus::Done,
            Some("declined") | Some("cancelled") => ActivityStatus::Cancelled,
            _ => ActivityStatus::Waiting,
        },
        "notification" => match item.get("outcome").and_then(Value::as_str).or_else(|| {
            item.get("source")
                .and_then(|s| s.get("outcome"))
                .and_then(Value::as_str)
        }) {
            Some("completed") => ActivityStatus::Done,
            Some("failed") => ActivityStatus::Failed,
            Some("cancelled") => ActivityStatus::Cancelled,
            Some("updated") => ActivityStatus::Running,
            _ => ActivityStatus::Idle,
        },
        _ => ActivityStatus::Idle,
    }
}

/// Normalized tool name: alphanumeric lowercase only, bounded take.
fn normalized_tool_name(item: &Value) -> String {
    field_str(item, "toolName").map_or_else(String::new, |name| {
        name.chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(96)
            .flat_map(|c| c.to_lowercase())
            .collect()
    })
}

/// Kind for a `dynamic_tool` item, following the web's tool
/// classification (`classifyToolActivity` plus KCode thread tools):
/// integration sources and namespaced `server__tool` names are MCP,
/// KCode thread-send and task/subagent tools delegate, file reads
/// read, web search/fetch is web, searches search, shells command.
fn dynamic_tool_kind(item: &Value) -> ActivityKind {
    let name = normalized_tool_name(item);
    let source_kind = item
        .get("toolSource")
        .and_then(|source| source.get("kind"))
        .and_then(Value::as_str);
    let raw_name = field_str(item, "toolName").unwrap_or("");
    let viewed_image = field_str(item, "viewedImagePath").is_some();
    if source_kind == Some("integration") || raw_name.contains("__") {
        return ActivityKind::Mcp;
    }
    if name == "kcodethreadsend" {
        return ActivityKind::Delegate;
    }
    if viewed_image
        || name == "kcodethreadread"
        || name == "read"
        || name == "readfile"
        || name == "viewfile"
        || name == "view"
    {
        return ActivityKind::Read;
    }
    if name.contains("delegate") || name.contains("subagent") || name == "task" || name == "agent" {
        return ActivityKind::Delegate;
    }
    if name.contains("websearch") || name.contains("webfetch") {
        return ActivityKind::Web;
    }
    if name == "grep"
        || name == "rg"
        || name == "find"
        || name == "glob"
        || name.contains("readfile")
        || name.contains("search")
    {
        return ActivityKind::Search;
    }
    if name == "bash"
        || name == "shell"
        || name == "terminal"
        || name.contains("bash")
        || name.contains("shell")
    {
        return ActivityKind::Command;
    }
    if name == "edit"
        || name.contains("editfile")
        || name == "write"
        || name.contains("writefile")
        || name == "applypatch"
        || name.contains("patchfile")
    {
        return ActivityKind::Edit;
    }
    ActivityKind::Tool
}

fn activity_kind(item: &Value, wire: &str) -> ActivityKind {
    match wire {
        "reasoning" => ActivityKind::Reasoning,
        "command_execution" => ActivityKind::Command,
        "file_change" => ActivityKind::Edit,
        "file_search" => ActivityKind::Search,
        "web_search" => ActivityKind::Web,
        "dynamic_tool" => dynamic_tool_kind(item),
        "proposed_plan" => ActivityKind::Plan,
        "todo_list" => ActivityKind::Todo,
        "approval_request" => ActivityKind::Approval,
        "user_input_request" | "secret_request" | "link_request" => ActivityKind::Question,
        "feedback_request" | "handoff_request" => ActivityKind::Approval,
        // Standalone rows, never grouped as tool work: notices stay
        // notices whatever their source or sign-in payload, as do
        // checkpoint/interrupt/handoff/fork/thread-created events.
        // Their meaningful labels and details still ride the row.
        "system_notice"
        | "notification"
        | "checkpoint"
        | "run_interrupt_request"
        | "run_interrupt_result"
        | "handoff"
        | "fork"
        | "thread_created" => ActivityKind::Notice,
        "error" => ActivityKind::Error,
        "compaction" => ActivityKind::Compaction,
        "subagent" => ActivityKind::Delegate,
        _ => ActivityKind::Other,
    }
}

/// First file path named by a dynamic tool's input object, for the
/// read label (`Read <path>`, as the web derives it).
fn tool_input_path(input: Option<&Value>) -> Option<String> {
    let object = input?.as_object()?;
    for key in [
        "path", "filePath", "filepath", "file", "filename", "fileName", "target",
    ] {
        if let Some(path) = object
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            return Some(clip(path.trim(), 300));
        }
    }
    if let Some(paths) = object.get("paths").and_then(Value::as_array) {
        for entry in paths {
            if let Some(path) = entry.as_str().filter(|s| !s.trim().is_empty()) {
                return Some(clip(path.trim(), 300));
            }
        }
    }
    None
}

/// Render one non-message turn item as a `Role::System` row carrying
/// its structured [`Activity`]: first line summary, remaining lines
/// details. Unknown item types yield nothing, matching the wire
/// forward-compatibility rule.
#[allow(clippy::too_many_lines)]
pub(super) fn activity_message(item: &Value, attempts: &AttemptIndex) -> Option<Message> {
    let id = field_str(item, "id")?.trim().to_string();
    let wire = item.get("type").and_then(Value::as_str)?;
    let kind = activity_kind(item, wire);
    let status = activity_status(item, wire);
    let run_id = field_str(item, "runId").map(|s| s.trim().to_string());
    let mut details = Details::default();
    let mut truncated = false;
    let summary = match wire {
        "reasoning" => {
            details.push_field(field_str(item, "text"), 4000);
            let (text, cut) = activity_summary(item, "Reasoning");
            truncated |= cut;
            text
        }
        "proposed_plan" => {
            details.push_field(field_str(item, "markdown"), 4000);
            let (text, cut) = activity_summary(item, "Plan");
            truncated |= cut;
            text
        }
        "todo_list" => {
            details.push_field(field_str(item, "explanation"), 1000);
            if let Some(steps) = item.get("steps").and_then(Value::as_array) {
                for step in steps {
                    if details.is_full() {
                        details.truncated = true;
                        break;
                    }
                    let text = field_str(step, "text").unwrap_or_default();
                    let step_status = field_str(step, "status").unwrap_or_default();
                    let mark = if step_status == "completed" {
                        "x"
                    } else if step_status == "running" {
                        "…"
                    } else {
                        " "
                    };
                    if !text.trim().is_empty() {
                        details.push_line(format!("- [{mark}] {}", clip(text.trim(), 493)));
                    }
                }
            }
            let (text, cut) = activity_summary(item, "Plan checklist");
            truncated |= cut;
            text
        }
        "user_input_request" => {
            if let Some(questions) = item.get("questions").and_then(Value::as_array) {
                for question in questions {
                    if details.is_full() {
                        details.truncated = true;
                        break;
                    }
                    if let Some(text) = field_str(question, "question") {
                        details.push_line(clip(text.trim(), 1000));
                    }
                    if let Some(options) = question.get("options").and_then(Value::as_array) {
                        for option in options {
                            if details.is_full() {
                                details.truncated = true;
                                break;
                            }
                            if let Some(label) = field_str(option, "label") {
                                details.push_line(format!("• {}", clip(label.trim(), 300)));
                            }
                        }
                    }
                }
            }
            if item.get("questionAnswer").is_some_and(|v| !v.is_null()) {
                details.push_line("Answered".to_string());
            }
            let (text, cut) = activity_summary(item, "Question for you");
            truncated |= cut;
            text
        }
        "file_change" => {
            let file_name = field_str(item, "fileName").unwrap_or_default();
            details.push_field(field_str(item, "path"), 1000);
            if let Some(old_path) = field_str(item, "oldPath") {
                details.push_line(format!("from {}", clip(old_path.trim(), 500)));
            }
            if let Some(changes) = item.get("changes").and_then(Value::as_array) {
                for change in changes {
                    if details.is_full() {
                        details.truncated = true;
                        break;
                    }
                    let Some(path) = field_str(change, "path") else {
                        continue;
                    };
                    let mut line = match field_str(change, "operation") {
                        Some(operation) => {
                            format!("{} {}", clip(operation.trim(), 60), clip(path.trim(), 400))
                        }
                        None => clip(path.trim(), 400),
                    };
                    if let Some(old_path) = field_str(change, "oldPath") {
                        line.push_str(&format!(" from {}", clip(old_path.trim(), 300)));
                    }
                    details.push_line(clip(&line, 500));
                }
            }
            let additions = item.get("additions").and_then(Value::as_i64);
            let deletions = item.get("deletions").and_then(Value::as_i64);
            if additions.is_some() || deletions.is_some() {
                details.push_line(format!(
                    "+{} -{}",
                    additions.unwrap_or(0),
                    deletions.unwrap_or(0)
                ));
            }
            if field_str(item, "diffStr").is_some() {
                details.push_field(field_str(item, "diffStr"), 4000);
            } else {
                // No unified diff: bounded before/after fallback.
                if let Some(old) = field_str(item, "oldStr") {
                    let (line, cut) = clip_flagged(old.trim(), 2000);
                    truncated |= cut;
                    details.push_line(format!("Before: {line}"));
                }
                if let Some(new) = field_str(item, "newStr") {
                    let (line, cut) = clip_flagged(new.trim(), 2000);
                    truncated |= cut;
                    details.push_line(format!("After: {line}"));
                }
            }
            let fallback = if file_name.trim().is_empty() {
                "Edited file".to_string()
            } else {
                format!("Edited {}", clip(file_name.trim(), 200))
            };
            let (text, cut) = activity_summary(item, &fallback);
            truncated |= cut;
            text
        }
        "command_execution" => {
            let input = field_str(item, "input").unwrap_or_default();
            details.push_field(Some(input), 4000);
            if item.get("outputOmitted").and_then(Value::as_bool) == Some(true) {
                details.push_line("Output not included in this response.".to_string());
            } else {
                details.push_field(field_str(item, "output"), 4000);
            }
            if let Some(code) = item.get("exitCode").and_then(Value::as_i64) {
                details.push_line(format!("Exit code: {code}"));
            }
            let (first, cut_first) = first_line_flagged(input, 160);
            truncated |= cut_first;
            let fallback = if input.trim().is_empty() {
                "Ran command".to_string()
            } else {
                format!("Ran {first}")
            };
            let (text, cut) = activity_summary(item, &fallback);
            truncated |= cut;
            text
        }
        "file_search" => {
            let pattern = field_str(item, "pattern");
            details.push_field(pattern, 500);
            if let Some(results) = item.get("results").and_then(Value::as_array) {
                for result in results {
                    if details.is_full() {
                        details.truncated = true;
                        break;
                    }
                    let name = field_str(result, "fileName").unwrap_or_default();
                    let line_no = result.get("line").and_then(Value::as_i64);
                    let preview = field_str(result, "preview").unwrap_or_default();
                    let mut row = clip(name.trim(), 200);
                    if let Some(line_no) = line_no {
                        row.push_str(&format!(":{line_no}"));
                    }
                    if !preview.trim().is_empty() {
                        row.push_str(&format!(" {}", clip(preview.trim(), 200)));
                    }
                    if !row.trim().is_empty() {
                        details.push_line(clip(row.trim(), 500));
                    }
                }
            }
            let (text, cut) = activity_summary(item, "Searched files");
            truncated |= cut;
            text
        }
        "web_search" => {
            if let Some(patterns) = item.get("patterns").and_then(Value::as_array) {
                for pattern in patterns {
                    if details.is_full() {
                        details.truncated = true;
                        break;
                    }
                    if let Some(text) = pattern.as_str() {
                        if !text.trim().is_empty() {
                            details.push_line(clip(text.trim(), 500));
                        }
                    }
                }
            }
            if let Some(results) = item.get("results").and_then(Value::as_array) {
                for result in results {
                    if details.is_full() {
                        details.truncated = true;
                        break;
                    }
                    let mut row = clip(field_str(result, "title").unwrap_or_default().trim(), 200);
                    if let Some(url) = field_str(result, "url") {
                        if !row.is_empty() {
                            row.push(' ');
                        }
                        row.push_str(&clip(url.trim(), 300));
                    }
                    if !row.trim().is_empty() {
                        details.push_line(clip(row.trim(), 500));
                    }
                    details.push_field(field_str(result, "snippet"), 500);
                }
            }
            let (text, cut) = activity_summary(item, "Searched the web");
            truncated |= cut;
            text
        }
        "approval_request" => {
            details.push_field(field_str(item, "prompt"), 1000);
            details.push_field(field_str(item, "reason"), 1000);
            details.push_field(field_str(item, "appName"), 200);
            let (text, cut) = activity_summary(item, "Approval requested");
            truncated |= cut;
            text
        }
        "checkpoint" => {
            details.push_field(field_str(item, "checkpointId"), 200);
            if item.get("filesOmitted").and_then(Value::as_bool) == Some(true) {
                details.push_line("Files not included in this response.".to_string());
            } else if let Some(files) = item.get("files").and_then(Value::as_array) {
                details.push_line(format!("Files: {}", files.len()));
                for file in files {
                    if details.is_full() {
                        details.truncated = true;
                        break;
                    }
                    if let Some(path) = field_str(file, "path") {
                        details.push_line(format!("- {}", clip(path.trim(), 497)));
                    }
                }
            }
            if let Some(total) = item.get("filesTotal").and_then(|t| t.get("count")) {
                if let Some(count) = total.as_i64() {
                    details.push_line(format!("Total files: {count}"));
                }
            }
            let (text, cut) = activity_summary(item, "Checkpoint");
            truncated |= cut;
            text
        }
        "run_interrupt_request" => {
            details.push_field(field_str(item, "message"), 1000);
            let (text, cut) = activity_summary(item, "Interrupt requested");
            truncated |= cut;
            text
        }
        "run_interrupt_result" => {
            details.push_field(field_str(item, "message"), 1000);
            let (text, cut) = activity_summary(item, "Run interrupted");
            truncated |= cut;
            text
        }
        "system_notice" => {
            details.push_field(field_str(item, "message"), 4000);
            match item.get("mcpSignIn").filter(|value| !value.is_null()) {
                Some(Value::String(server)) if !server.trim().is_empty() => {
                    details.push_line(format!(
                        "MCP sign-in required: {}",
                        clip(server.trim(), 200)
                    ));
                }
                Some(sign_in) => match field_str(sign_in, "server") {
                    Some(server) => details.push_line(format!(
                        "MCP sign-in required: {}",
                        clip(server.trim(), 200)
                    )),
                    None => details.push_line("Sign-in required.".to_string()),
                },
                None => {}
            }
            let (text, cut) = activity_summary(item, "Notice");
            truncated |= cut;
            text
        }
        "error" => {
            if let Some(failure) = item.get("failure") {
                details.push_field(field_str(failure, "message"), 2000);
                let class = field_str(failure, "class").unwrap_or_default();
                let code = field_str(failure, "code").unwrap_or_default();
                if !class.trim().is_empty() || !code.trim().is_empty() {
                    let line = format!("{} {}", clip(class.trim(), 140), clip(code.trim(), 140));
                    details.push_line(clip(line.trim(), 300));
                }
            }
            let (text, cut) = activity_summary(item, "Error");
            truncated |= cut;
            text
        }
        "compaction" => {
            details.push_field(field_str(item, "summary"), 4000);
            if let Some(before) = item.get("beforeTokenCount").and_then(Value::as_i64) {
                if let Some(after) = item.get("afterTokenCount").and_then(Value::as_i64) {
                    details.push_line(format!("Tokens: {before} -> {after}"));
                }
            }
            let (text, cut) = activity_summary(item, "Compacted context");
            truncated |= cut;
            text
        }
        "handoff" => {
            details.push_field(field_str(item, "strategy"), 200);
            details.push_field(field_str(item, "summary"), 4000);
            let (text, cut) = activity_summary(item, "Handoff");
            truncated |= cut;
            text
        }
        "fork" => {
            if let Some(target) = field_str(item, "targetThreadId") {
                details.push_line(format!("Thread: {}", clip(target.trim(), 200)));
            }
            let (text, cut) = activity_summary(item, "Forked thread");
            truncated |= cut;
            text
        }
        "thread_created" => {
            if let Some(target) = field_str(item, "targetThreadId") {
                details.push_line(format!("Thread: {}", clip(target.trim(), 200)));
            }
            if let Some(model) = field_str(item, "targetModel") {
                details.push_line(format!("Model: {}", clip(model.trim(), 200)));
            }
            let (text, cut) = activity_summary(item, "Created thread");
            truncated |= cut;
            text
        }
        "secret_request" => {
            // Field definitions only; secret values never ride this
            // wire and any stray value-shaped field is ignored.
            details.push_field(field_str(item, "label"), 200);
            details.push_field(field_str(item, "reason"), 1000);
            if let Some(fields) = item.get("fields").and_then(Value::as_array) {
                for field in fields {
                    if details.is_full() {
                        details.truncated = true;
                        break;
                    }
                    let name = field_str(field, "name").unwrap_or_default();
                    let label = field_str(field, "label").unwrap_or_default();
                    let line = match (name.trim().is_empty(), label.trim().is_empty()) {
                        (true, true) => continue,
                        (true, false) => clip(label.trim(), 300),
                        (false, true) => clip(name.trim(), 300),
                        (false, false) => {
                            format!("{} ({})", clip(label.trim(), 200), clip(name.trim(), 200))
                        }
                    };
                    details.push_line(line);
                }
            }
            if let Some(status) = field_str(item, "secretStatus") {
                details.push_line(format!("Status: {}", clip(status.trim(), 100)));
            }
            let (text, cut) = activity_summary(item, "Secret requested");
            truncated |= cut;
            text
        }
        "link_request" => {
            details.push_field(field_str(item, "reason"), 1000);
            details.push_field(field_str(item, "url"), 500);
            details.push_field(field_str(item, "label"), 200);
            let (text, cut) = activity_summary(item, "Link request");
            truncated |= cut;
            text
        }
        "feedback_request" => {
            if let Some(preview) = item.get("preview") {
                details.push_field(field_str(preview, "subject"), 500);
                details.push_field(field_str(preview, "actual"), 2000);
            }
            let (text, cut) = activity_summary(item, "Feedback request");
            truncated |= cut;
            text
        }
        "handoff_request" => {
            details.push_field(field_str(item, "label"), 200);
            details.push_field(field_str(item, "hint"), 500);
            if let Some(status) = field_str(item, "handoffStatus") {
                details.push_line(format!("Status: {}", clip(status.trim(), 100)));
            }
            let (text, cut) = activity_summary(item, "Handoff request");
            truncated |= cut;
            text
        }
        "subagent" => {
            if item.get("promptOmitted").and_then(Value::as_bool) != Some(true) {
                details.push_field(field_str(item, "prompt"), 2000);
            }
            details.push_field(field_str(item, "progress"), 1000);
            if let Some(child) = field_str(item, "childThreadId") {
                details.push_line(format!("Thread: {}", clip(child.trim(), 200)));
            }
            if item.get("resultOmitted").and_then(Value::as_bool) != Some(true) {
                details.push_field(field_str(item, "result"), 4000);
            }
            let (text, cut) = activity_summary(item, "Subagent");
            truncated |= cut;
            text
        }
        "dynamic_tool" => {
            let tool_name = field_str(item, "toolName").unwrap_or_default();
            if !tool_name.trim().is_empty() {
                details.push_line(format!("Tool: {}", clip(tool_name.trim(), 200)));
            }
            if let Some(input) = item.get("input") {
                let (rendered, cut) = render_bounded(input, 2000);
                truncated |= cut;
                let rendered = rendered.trim();
                if !rendered.is_empty() {
                    details.push_line(rendered.to_string());
                }
            }
            if item.get("outputOmitted").and_then(Value::as_bool) == Some(true) {
                details.push_line("Output not included in this response.".to_string());
            } else if let Some(output) = item.get("output") {
                let (rendered, cut) = render_bounded(output, 4000);
                truncated |= cut;
                let rendered = rendered.trim();
                if !rendered.is_empty() {
                    details.push_line(rendered.to_string());
                }
            }
            details.push_field(field_str(item, "viewedImagePath"), 500);
            let fallback = if kind == ActivityKind::Read {
                match tool_input_path(item.get("input")) {
                    Some(path) => format!("Read {path}"),
                    None if tool_name.trim().is_empty() => "Read file".to_string(),
                    None => clip(tool_name.trim(), 200),
                }
            } else if tool_name.trim().is_empty() {
                "Tool call".to_string()
            } else {
                clip(tool_name.trim(), 200)
            };
            let (text, cut) = activity_summary(item, &fallback);
            truncated |= cut;
            text
        }
        "notification" => {
            details.push_field(field_str(item, "detail"), 4000);
            if let Some(child) = item
                .get("source")
                .and_then(|source| field_str(source, "childThreadId"))
            {
                details.push_line(format!("Thread: {}", clip(child.trim(), 200)));
            }
            if item.get("detailTruncated").and_then(Value::as_bool) == Some(true) {
                truncated = true;
            }
            let fallback = field_str(item, "summary").map_or_else(
                || "Notification".to_string(),
                |summary| clip(summary.trim(), 200),
            );
            let (text, cut) = activity_summary(item, &fallback);
            truncated |= cut;
            text
        }
        _ => return None,
    };
    // Wire `deferredWork` (turn-item base fields): earlier items
    // exist behind an opaque cursor this decoder does not fetch.
    // Summarize only the withheld count; never echo the cursor.
    if let Some(deferred) = item.get("deferredWork").filter(|value| value.is_object()) {
        if let Some(count) = deferred
            .get("itemCount")
            .and_then(Value::as_u64)
            .filter(|count| *count > 0)
        {
            details.push_line(if count == 1 {
                "Deferred work withheld: 1 item".to_string()
            } else {
                format!("Deferred work withheld: {count} items")
            });
        }
    }
    let detail = details.text();
    truncated |= details.truncated;
    let mut text = summary.clone();
    if !detail.is_empty() {
        text.push('\n');
        text.push_str(&detail);
    }
    let activity = Activity {
        kind,
        status,
        run_id,
        attempt_id: attempts.resolve(item),
        label: summary,
        detail,
        truncated,
    };
    Some(Message::new(id, Role::System, text).with_action(activity))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn act(value: &Value) -> Message {
        activity_message(value, &AttemptIndex::default()).expect("activity renders")
    }

    fn action(value: &Value) -> Activity {
        act(value).action.expect("action attached").as_ref().clone()
    }

    #[test]
    fn mapping_covers_wire_types_statuses_and_ids() {
        let index_item = json!({
            "id": "c1", "type": "command_execution", "status": "completed",
            "runId": "r1", "nodeId": "n1", "input": "cargo test", "exitCode": 3
        });
        let mut index = AttemptIndex::default();
        index.ingest_projection(&json!({
            "attempts": [{"id": "att-1", "runId": "r1", "rootNodeId": "n-root"}],
            "nodes": [
                {"id": "n1", "rootNodeId": "n-root", "parentNodeId": "n-root"},
                {"id": "n-root", "rootNodeId": "n-root", "parentNodeId": null}
            ]
        }));
        let command = activity_message(&index_item, &index).expect("command renders");
        let activity = command.action.expect("action").as_ref().clone();
        assert_eq!(activity.kind, ActivityKind::Command);
        // Completed with a nonzero exit code is a failure, not Done.
        assert_eq!(activity.status, ActivityStatus::Failed);
        assert_eq!(activity.run_id.as_deref(), Some("r1"));
        assert_eq!(activity.attempt_id.as_deref(), Some("att-1"));
        assert_eq!(activity.label, "Ran cargo test");
        assert!(activity.detail.contains("Exit code: 3"));
        assert!(!activity.truncated);
        // Legacy text is label plus detail lines.
        assert_eq!(
            command.text,
            format!("{}\n{}", activity.label, activity.detail)
        );

        let cases: Vec<(Value, ActivityKind, ActivityStatus)> = vec![
            (
                json!({"id": "x", "type": "reasoning", "status": "running", "text": "hmm"}),
                ActivityKind::Reasoning,
                ActivityStatus::Running,
            ),
            (
                json!({"id": "x", "type": "file_search", "status": "pending"}),
                ActivityKind::Search,
                ActivityStatus::Pending,
            ),
            (
                json!({"id": "x", "type": "web_search", "status": "idle"}),
                ActivityKind::Web,
                ActivityStatus::Idle,
            ),
            (
                json!({"id": "x", "type": "file_change", "status": "failed"}),
                ActivityKind::Edit,
                ActivityStatus::Failed,
            ),
            (
                json!({"id": "x", "type": "proposed_plan", "status": "completed"}),
                ActivityKind::Plan,
                ActivityStatus::Done,
            ),
            (
                json!({"id": "x", "type": "todo_list", "status": "interrupted"}),
                ActivityKind::Todo,
                ActivityStatus::Interrupted,
            ),
            (
                json!({"id": "x", "type": "approval_request", "status": "waiting"}),
                ActivityKind::Approval,
                ActivityStatus::Waiting,
            ),
            (
                json!({"id": "x", "type": "user_input_request"}),
                ActivityKind::Question,
                ActivityStatus::Waiting,
            ),
            (
                json!({"id": "x", "type": "system_notice", "status": "cancelled"}),
                ActivityKind::Notice,
                ActivityStatus::Cancelled,
            ),
            (
                json!({"id": "x", "type": "error", "status": "failed", "failure": {"message": "boom"}}),
                ActivityKind::Error,
                ActivityStatus::Failed,
            ),
            (
                json!({"id": "x", "type": "compaction", "status": "completed"}),
                ActivityKind::Compaction,
                ActivityStatus::Done,
            ),
            (
                json!({"id": "x", "type": "subagent", "status": "running"}),
                ActivityKind::Delegate,
                ActivityStatus::Running,
            ),
            (
                json!({"id": "x", "type": "checkpoint", "status": "completed"}),
                ActivityKind::Notice,
                ActivityStatus::Done,
            ),
        ];
        for (item, kind, status) in cases {
            let activity = action(&item);
            assert_eq!(activity.kind, kind);
            assert_eq!(activity.status, status);
        }
        // Unknown future types still yield no row.
        assert!(activity_message(
            &json!({"id": "u", "type": "future_thing"}),
            &AttemptIndex::default()
        )
        .is_none());
    }

    #[test]
    fn dynamic_tool_classification_and_read_label() {
        let read = action(&json!({
            "id": "r", "type": "dynamic_tool", "status": "running",
            "toolName": "read_file", "input": {"path": "src/main.rs"}
        }));
        assert_eq!(read.kind, ActivityKind::Read);
        assert_eq!(read.label, "Read src/main.rs (running)");
        assert!(read.detail.contains("src/main.rs"));

        let mcp = action(&json!({
            "id": "m", "type": "dynamic_tool", "status": "completed",
            "toolName": "server__lookup", "input": {}
        }));
        assert_eq!(mcp.kind, ActivityKind::Mcp);

        let integration = action(&json!({
            "id": "m", "type": "dynamic_tool", "status": "completed",
            "toolName": "lookup",
            "toolSource": {"key": "crm", "name": "CRM", "kind": "integration"},
            "input": {}
        }));
        assert_eq!(integration.kind, ActivityKind::Mcp);

        let delegate = action(&json!({
            "id": "d", "type": "dynamic_tool", "status": "running",
            "toolName": "kcode_thread_send", "input": {"title": "Child"}
        }));
        assert_eq!(delegate.kind, ActivityKind::Delegate);

        // Notifications stay standalone Notices even for delegated
        // sources; only the `subagent` wire type is Delegate.
        let notice = action(&json!({
            "id": "n", "type": "notification", "status": "completed",
            "summary": "Subagent finished",
            "source": {"kind": "delegated_task", "childThreadId": "child-1"}
        }));
        assert_eq!(notice.kind, ActivityKind::Notice);
        assert_eq!(notice.label, "Subagent finished");
        assert!(notice.detail.contains("child-1"));
        let subagent = action(&json!({
            "id": "s", "type": "subagent", "status": "running", "prompt": "work"
        }));
        assert_eq!(subagent.kind, ActivityKind::Delegate);
    }

    #[test]
    fn file_change_detail_carries_paths_counts_and_diff() {
        let activity = action(&json!({
            "id": "f", "type": "file_change", "status": "completed",
            "fileName": "src/lib.rs", "additions": 12, "deletions": 3,
            "changes": [
                {"operation": "modified", "path": "src/lib.rs", "oldPath": "src/old.rs"},
                {"operation": "created", "path": "src/new.rs"}
            ],
            "diffStr": "@@ -1 +1 @@\n-old\n+new"
        }));
        assert_eq!(activity.kind, ActivityKind::Edit);
        assert_eq!(activity.label, "Edited src/lib.rs");
        assert!(activity
            .detail
            .contains("modified src/lib.rs from src/old.rs"));
        assert!(activity.detail.contains("created src/new.rs"));
        assert!(activity.detail.contains("+12 -3"));
        assert!(activity.detail.contains("+new"));
    }

    #[test]
    fn large_unicode_and_structured_output_stay_bounded() {
        let big_text = "é🎉".repeat(60_000);
        let activity = action(&json!({
            "id": "big", "type": "reasoning", "status": "running", "text": big_text
        }));
        assert!(activity.truncated);
        assert!(
            activity.detail.chars().count() <= MAX_DETAIL_CHARS + 1,
            "{}",
            activity.detail.chars().count()
        );

        let rendered = render_bounded(
            &json!({"arr": (0..5000).map(Value::from).collect::<Vec<_>>()}),
            2000,
        );
        assert!(rendered.1, "bounded writer reports truncation");
        assert!(
            rendered.0.chars().count() <= 2000,
            "{}",
            rendered.0.chars().count()
        );

        let many = action(&json!({
            "id": "s", "type": "file_search", "status": "completed",
            "results": (0..1000).map(|i| json!({"fileName": format!("f{i}.rs")})).collect::<Vec<_>>()
        }));
        assert!(many.truncated);
        assert!(
            many.detail.lines().count() <= MAX_DETAIL_LINES,
            "{}",
            many.detail.lines().count()
        );
    }

    #[test]
    fn secrets_and_omitted_bodies_never_render() {
        let marker = "MARKER-SECRET-VALUE";
        let tool = act(&json!({
            "id": "t", "type": "dynamic_tool", "status": "completed",
            "toolName": "lookup",
            "input": {"path": "src/main.rs", "apiKey": marker, "nested": {"password": marker, "ok": 1}},
            "output": {"accessToken": marker, "summary": "done"}
        }));
        assert!(!tool.text.contains(marker));
        let activity = tool.action.expect("action");
        assert!(activity.detail.contains("[withheld]"));
        assert!(activity.detail.contains("src/main.rs"));

        let secret = act(&json!({
            "id": "s", "type": "secret_request", "status": "waiting", "nodeId": "n1",
            "label": "API key", "reason": "needed",
            "secretStatus": "pending",
            "value": marker, "secret": marker, "secretValue": marker,
            "fields": [{"name": "api_key", "label": "API key", "value": marker}]
        }));
        assert!(!secret.text.contains(marker));
        assert!(secret.text.contains("API key"));

        let command = act(&json!({
            "id": "c", "type": "command_execution", "status": "completed",
            "input": "ls", "output": marker, "outputOmitted": true
        }));
        assert!(!command.text.contains(marker));
        assert!(command.text.contains("Output not included in this response."));

        let subagent = act(&json!({
            "id": "d", "type": "subagent", "status": "running",
            "prompt": marker, "promptOmitted": true, "result": "ok"
        }));
        assert!(!subagent.text.contains(marker));
    }

    #[test]
    fn control_characters_are_sanitized() {
        let message = act(&json!({
            "id": "c", "type": "command_execution", "status": "completed",
            "input": "printf x", "output": "a\u{1}b\u{7}\u{1b}[31mred\u{7f}\nnext\tline"
        }));
        assert!(
            message
                .text
                .chars()
                .all(|c| !c.is_control() || c == '\n' || c == '\t'),
            "{}",
            message.text.escape_debug()
        );
        assert!(message.text.contains('�'));
        assert!(message.text.contains("next\tline"));
    }

    #[test]
    fn end_run_activities_retitles_only_matching_live_rows() {
        let mut messages = vec![
            act(
                &json!({"id": "a", "type": "command_execution", "status": "running", "runId": "r1", "input": "make"}),
            ),
            act(
                &json!({"id": "b", "type": "reasoning", "status": "waiting", "runId": "r2", "text": "hm"}),
            ),
            act(
                &json!({"id": "c", "type": "command_execution", "status": "completed", "runId": "r1", "input": "done", "exitCode": 0}),
            ),
            act(
                &json!({"id": "d", "type": "file_search", "status": "pending", "runId": "r1", "pattern": "x"}),
            ),
        ];
        let changed = end_run_activities(&mut messages, "r1", ActivityStatus::Interrupted);
        assert_eq!(changed.len(), 2, "running and pending rows of r1 end");
        let activity = messages[0].action.as_ref().expect("action");
        assert_eq!(activity.status, ActivityStatus::Interrupted);
        assert_eq!(activity.label, "Ran make");
        assert!(messages[0].text.starts_with("Ran make\n"));
        assert_eq!(
            messages[1].action.as_ref().expect("action").status,
            ActivityStatus::Waiting
        );
        assert_eq!(
            messages[2].action.as_ref().expect("action").status,
            ActivityStatus::Done
        );
        let pending = messages[3].action.as_ref().expect("action");
        assert_eq!(pending.status, ActivityStatus::Interrupted);
        assert_eq!(pending.label, "Searched files");
        assert!(!messages[3].text.contains("(pending)"));
    }

    #[test]
    fn terminal_runs_pass_ends_every_terminal_run_once() {
        let mut messages = vec![
            act(
                &json!({"id": "a", "type": "command_execution", "status": "running", "runId": "r1", "input": "one"}),
            ),
            act(
                &json!({"id": "b", "type": "file_search", "status": "pending", "runId": "r2", "pattern": "x"}),
            ),
            act(
                &json!({"id": "c", "type": "reasoning", "status": "running", "runId": "r3", "text": "hm"}),
            ),
            act(
                &json!({"id": "d", "type": "reasoning", "status": "waiting", "runId": "r4", "text": "hm"}),
            ),
        ];
        let terminal = terminal_runs(
            &json!([
                {"id": "r1", "status": "failed"},
                {"id": "r2", "status": "interrupted"},
                {"id": "r3", "status": "running"},
                {"id": "r4", "status": "cancelled"},
                {"id": "r4", "status": "running"}
            ])
            .as_array()
            .expect("runs array")
            .clone(),
        );
        end_terminal_runs(&mut messages, &terminal);
        let statuses: Vec<ActivityStatus> = messages
            .iter()
            .map(|m| m.action.as_ref().expect("action").status)
            .collect();
        assert_eq!(
            statuses,
            [
                ActivityStatus::Failed,
                ActivityStatus::Interrupted,
                ActivityStatus::Running,
                // A later non-terminal entry supersedes r4's terminal one.
                ActivityStatus::Waiting
            ]
        );
        assert!(messages[0]
            .action
            .as_ref()
            .expect("action")
            .label
            .ends_with(" (failed)"));
    }

    #[test]
    fn completed_command_failure_mapping_follows_exit_code_first() {
        let status = |item: &Value| action(item).status;
        let base = |extra: &str| {
            serde_json::from_str::<Value>(&format!(
                r#"{{"id":"c","type":"command_execution","status":"completed","input":"make"{extra}}}"#
            ))
            .expect("item json")
        };
        assert_eq!(status(&base(r#", "exitCode": 3"#)), ActivityStatus::Failed);
        assert_eq!(status(&base(r#", "exitCode": 0"#)), ActivityStatus::Done);
        // A zero exit code outranks the flag and failure output text.
        assert_eq!(
            status(&base(
                r#", "exitCode": 0, "outputIndicatesFailure": true, "output": "ENOENT no such file""#
            )),
            ActivityStatus::Done
        );
        assert_eq!(
            status(&base(r#", "outputIndicatesFailure": true"#)),
            ActivityStatus::Failed
        );
        assert_eq!(
            status(&base(r#", "output": "sh: missing: command not found""#)),
            ActivityStatus::Failed
        );
        assert_eq!(
            status(&base(r#", "output": "all ok""#)),
            ActivityStatus::Done
        );
        // Only completed commands remap: a running one stays running.
        assert_eq!(
            status(
                &json!({"id": "c", "type": "command_execution", "status": "running", "input": "m", "exitCode": 3})
            ),
            ActivityStatus::Running
        );
    }

    #[test]
    fn standalone_notice_kinds_keep_meaningful_labels() {
        let cases: Vec<(Value, &str)> = vec![
            (
                json!({"id": "n", "type": "system_notice", "status": "completed", "message": "hi", "mcpSignIn": {"server": "crm"}}),
                "Notice",
            ),
            (
                json!({"id": "n", "type": "notification", "status": "completed", "summary": "Cmd done", "source": {"kind": "command"}}),
                "Cmd done",
            ),
            (
                json!({"id": "n", "type": "notification", "status": "completed", "summary": "Bg done", "source": {"kind": "background_task", "work": "subagent", "childThreadId": "child-9"}}),
                "Bg done",
            ),
            (
                json!({"id": "n", "type": "checkpoint", "status": "completed"}),
                "Checkpoint",
            ),
            (
                json!({"id": "n", "type": "run_interrupt_request", "status": "completed"}),
                "Interrupt requested",
            ),
            (
                json!({"id": "n", "type": "run_interrupt_result", "status": "completed"}),
                "Run interrupted",
            ),
            (
                json!({"id": "n", "type": "handoff", "status": "completed"}),
                "Handoff",
            ),
            (
                json!({"id": "n", "type": "fork", "status": "completed"}),
                "Forked thread",
            ),
            (
                json!({"id": "n", "type": "thread_created", "status": "completed"}),
                "Created thread",
            ),
        ];
        for (item, label) in cases {
            let activity = action(&item);
            assert_eq!(activity.kind, ActivityKind::Notice, "{item}");
            assert_eq!(activity.label, label, "{item}");
        }
        let sign_in = action(&json!({
            "id": "n", "type": "system_notice", "status": "completed",
            "message": "index rebuilt", "mcpSignIn": {"server": "crm"}
        }));
        assert!(sign_in.detail.contains("MCP sign-in required: crm"));
        assert!(sign_in.detail.contains("index rebuilt"));
    }

    #[test]
    fn sensitive_keys_cover_long_prefixes_but_not_paths() {
        for key in [
            "auth",
            "authToken",
            "passphrase",
            "pwd",
            "session",
            "sessionId",
            "signature",
            "pass",
            "myPasswordField",
        ] {
            assert!(sensitive_key(key), "{key}");
        }
        let long_key = format!("{}_password", "x".repeat(300));
        assert!(sensitive_key(&long_key), "long prefixed key still caught");
        let long_tail = format!("{}auth", "y".repeat(300));
        assert!(sensitive_key(&long_tail));
        for key in ["path", "filePath", "filepath", "pathname", "paths"] {
            assert!(!sensitive_key(key), "{key} must stay visible");
        }

        let marker = "MARKER-SECRET-VALUE";
        let (rendered, _) = render_bounded(
            &json!({
                "path": "src/ordinary.rs",
                "filePath": "src/other.rs",
                "auth": marker,
                "passphrase": marker,
                "pwd": marker,
                "session": marker,
                "signature": marker,
                "pass": marker,
                long_key.as_str(): marker,
            }),
            4000,
        );
        assert!(!rendered.contains(marker), "{rendered}");
        assert!(rendered.contains("src/ordinary.rs"), "{rendered}");
        assert!(rendered.contains("src/other.rs"), "{rendered}");
        assert!(rendered.contains("[withheld]"), "{rendered}");
    }

    #[test]
    fn string_tool_bodies_show_detail_with_credentials_redacted() {
        let bearer = "Bearer abcdefghij0123456789token";
        let grouped = "KCP-2345-6789-ABCD-EFGH-JKLM-NPQR-STUV-WXYZ";
        let compact = format!("KCP{}", "2".repeat(32));
        let tool = act(&json!({
            "id": "t", "type": "dynamic_tool", "status": "completed",
            "toolName": "lookup",
            "input": format!("do lookup {bearer} code {grouped}"),
            "output": format!("result {compact} finished")
        }));
        assert!(
            tool.text.contains("do lookup Bearer [redacted]"),
            "{}",
            tool.text
        );
        assert!(
            tool.text.contains("result [redacted] finished"),
            "{}",
            tool.text
        );
        for secret in [bearer, grouped, compact.as_str()] {
            assert!(!tool.text.contains(secret), "raw credential leaked");
        }
        // Structured string values redact the same way, keeping the
        // surrounding actual detail.
        let structured = action(&json!({
            "id": "t", "type": "dynamic_tool", "status": "completed",
            "toolName": "lookup",
            "input": {"note": format!("keep {bearer} tail")}
        }));
        assert!(
            structured.detail.contains("keep Bearer [redacted] tail"),
            "{}",
            structured.detail
        );
        assert!(!structured.detail.contains(bearer));
    }

    #[test]
    fn full_run_and_attempt_ids_survive_without_clipping() {
        let long_run = format!("run-{}", "r".repeat(220));
        let long_attempt = format!("att-{}", "a".repeat(220));
        let mut index = AttemptIndex::default();
        index.ingest_projection(&json!({
            "attempts": [{"id": long_attempt.clone(), "runId": long_run.clone(), "rootNodeId": "n-root"}],
            "nodes": [
                {"id": "n1", "rootNodeId": "n-root", "parentNodeId": "n-root"},
                {"id": "n-root", "rootNodeId": "n-root", "parentNodeId": null}
            ]
        }));
        let item = json!({
            "id": "c", "type": "command_execution", "status": "running",
            "runId": long_run.clone(), "nodeId": "n1", "input": "make"
        });
        let activity = activity_message(&item, &index)
            .expect("command renders")
            .action
            .expect("action")
            .as_ref()
            .clone();
        assert_eq!(activity.run_id.as_deref(), Some(long_run.as_str()));
        assert_eq!(activity.attempt_id.as_deref(), Some(long_attempt.as_str()));
    }

    #[test]
    fn file_change_before_after_fallback_and_deferred_count() {
        let activity = action(&json!({
            "id": "f", "type": "file_change", "status": "completed",
            "fileName": "src/lib.rs",
            "oldStr": "let old = 1;",
            "newStr": "let new = 2;",
            "deferredWork": {"cursor": "CURSOR-MARKER", "itemCount": 7, "lastOrdinal": 3}
        }));
        assert!(activity.detail.contains("Before: let old = 1;"));
        assert!(activity.detail.contains("After: let new = 2;"));
        assert!(activity.detail.contains("Deferred work withheld: 7 items"));
        assert!(!activity.detail.contains("CURSOR-MARKER"));
        assert!(!activity.label.contains("CURSOR-MARKER"));

        // A real diff wins over the before/after fallback.
        let diffed = action(&json!({
            "id": "f", "type": "file_change", "status": "completed",
            "fileName": "src/lib.rs", "diffStr": "@@ x @@\n+new",
            "oldStr": "before-marker", "newStr": "after-marker"
        }));
        assert!(diffed.detail.contains("+new"));
        assert!(!diffed.detail.contains("before-marker"));
        assert!(!diffed.detail.contains("after-marker"));
    }

    #[test]
    fn upstream_truncation_flag_is_carried() {
        let activity = action(&json!({
            "id": "n", "type": "notification", "status": "completed",
            "summary": "Big wake", "detail": "partial", "detailTruncated": true,
            "source": {"kind": "system"}
        }));
        assert!(activity.truncated);
        assert_eq!(activity.kind, ActivityKind::Notice);
    }
}

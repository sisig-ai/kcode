//! Pure shell state for the POC root: connection/screen state, per-thread
//! drafts, failed sends, sidebar grouping/sorting, and per-thread message
//! bookkeeping (ids and evidence counts only — message text is owned by
//! the transcript entity, never retained here beyond one event).
//!
//! Everything in this module is GPUI-free so the state transitions the
//! root drives (connect → chat, drafts across switches/disconnect,
//! rejected sends, shell replacement) are unit-testable without a window.

use crate::model::{Message, Project};
use crate::session::catalog::Choice;
use crate::session::{Thread as SessionThread, ThreadMeta};
use crate::tree::{self, Directory, Member, Peer};
use jiff::{tz::TimeZone, Timestamp};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

/// The project id Maestro threads live in (`MAESTRO_PROJECT_ID` in
/// `packages/contracts`). The sidebar always shows a Maestro section
/// for it, settled threads included.
pub const MAESTRO_PROJECT_ID: &str = "maestro";

/// The project id suite coordinator threads live in
/// (`SUITES_PROJECT_ID` in `packages/contracts`). Coordinators
/// render in the Suites section, never in the regular groups.
pub const SUITES_PROJECT_ID: &str = "suites";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Live,
    Demo,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Screen {
    Connect,
    Chat,
}

#[derive(Clone, Debug)]
pub struct FailedSend {
    pub text: String,
    pub reason: String,
    /// The provider/model choice frozen at the original send, so an
    /// explicit retry resends with that choice even if the picker
    /// edits changed afterwards. `None` only for a failure recorded
    /// without a send-time choice (the caller then falls back to the
    /// current controls choice).
    pub choice: Option<Choice>,
}

/// One send whose delivery could not be confirmed. Shown with its
/// original text and reason, but never auto-resubmitted and never
/// offered as a retry (the server may already have accepted it).
#[derive(Clone, Debug)]
pub struct UncertainSend {
    pub text: String,
    pub reason: String,
}

/// One sidebar folder: a project and its threads, latest activity first.
#[derive(Clone, Debug)]
pub struct ProjectGroup {
    pub project: Project,
    pub threads: Vec<SessionThread>,
}

/// Folder sidebar order, mirroring `compareSidebarThreadsByActivity`
/// in the web sidebar (via `resolveThreadActivityTimestamp`):
/// newest sidebar activity first (parsed milliseconds, never raw
/// `updated_at` text), ties by scoped key ascending. Rows whose
/// stamps do not parse at all — synthetic rows with empty or
/// non-ISO stamps — sort after every parseable row, keeping the
/// legacy lexicographic `updated_at` order (then title, then id)
/// among themselves. Computed once per row so sorting never parses
/// inside the comparator.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum ThreadActivityKey {
    Parsed(std::cmp::Reverse<i64>, String),
    Unparsed(std::cmp::Reverse<String>, String, String),
}

pub(super) fn thread_activity_key(thread: &SessionThread) -> ThreadActivityKey {
    match thread.sidebar_activity_ms() {
        Some(ms) => ThreadActivityKey::Parsed(std::cmp::Reverse(ms), thread.id.clone()),
        None => ThreadActivityKey::Unparsed(
            std::cmp::Reverse(thread.updated_at.clone()),
            thread.title.clone(),
            thread.id.clone(),
        ),
    }
}

pub(super) fn sort_threads_by_activity(threads: &mut [SessionThread]) {
    threads.sort_by_cached_key(thread_activity_key);
}

/// Group threads by project, sorted by sidebar activity at both
/// levels (see [`ThreadActivityKey`]). Projects are ordered by their
/// most recent thread activity (empty projects last). Threads
/// naming an unknown project keep a placeholder group so nothing
/// vanishes.
pub fn group_threads(projects: &[Project], threads: &[SessionThread]) -> Vec<ProjectGroup> {
    let mut groups: Vec<ProjectGroup> = projects
        .iter()
        .map(|p| ProjectGroup {
            project: p.clone(),
            threads: Vec::new(),
        })
        .collect();
    for thread in threads {
        match groups
            .iter_mut()
            .find(|g| g.project.id == thread.project_id)
        {
            Some(g) => g.threads.push(thread.clone()),
            None => {
                let name = if thread.project_id.is_empty() {
                    "No project".to_string()
                } else {
                    thread.project_id.clone()
                };
                groups.push(ProjectGroup {
                    project: Project {
                        id: thread.project_id.clone(),
                        name,
                    },
                    threads: vec![thread.clone()],
                });
            }
        }
    }
    for g in &mut groups {
        sort_threads_by_activity(&mut g.threads);
    }
    // One activity parse per group, never per comparison: newest
    // latest-activity first, empty folders last among equals (even
    // beside a folder whose stamps do not parse), then name, then id.
    groups.sort_by_cached_key(|g| {
        (
            std::cmp::Reverse(
                g.threads
                    .iter()
                    .filter_map(|t| t.sidebar_activity_ms())
                    .max(),
            ),
            g.threads.is_empty(),
            g.project.name.clone(),
            g.project.id.clone(),
        )
    });
    groups
}

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// The `YYYY-MM-DD` prefix of `iso`, when its first ten bytes are
/// exactly that shape (ASCII digits and dashes, so on char boundaries).
fn date_prefix(iso: &str) -> Option<&str> {
    let bytes = iso.as_bytes();
    let digits = |slice: &[u8]| slice.iter().all(u8::is_ascii_digit);
    if bytes.len() >= 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && digits(&bytes[0..4])
        && digits(&bytes[5..7])
        && digits(&bytes[8..10])
    {
        iso.get(..10)
    } else {
        None
    }
}

/// `"2026-12-13T14:32:05Z"` → `"Dec 13, 14:32"` in the system local
/// timezone (the macOS zone the app runs in), honoring DST and any
/// ISO offset/fraction in the input. Unparseable input falls back to
/// its date prefix (or the raw string) so a row never looks broken.
pub fn format_ts_label(iso: &str) -> String {
    format_ts_label_in_zone(iso, &TimeZone::system())
}

fn format_ts_label_in_zone(iso: &str, zone: &TimeZone) -> String {
    if let Ok(timestamp) = iso.parse::<Timestamp>() {
        let zoned = timestamp.to_zoned(zone.clone());
        let month = zoned.month();
        if (1..=12).contains(&month) {
            return format!(
                "{} {}, {:02}:{:02}",
                MONTHS[(month - 1) as usize],
                zoned.day(),
                zoned.hour(),
                zoned.minute()
            );
        }
    }
    if let Some(date) = date_prefix(iso) {
        return date.to_string();
    }
    iso.chars().take(16).collect()
}

#[derive(Clone, Debug)]
pub struct ShellState {
    pub screen: Screen,
    pub source: Option<Source>,
    /// Isolation key for drafts/failed sends: the live
    /// `environment_id`, or `"demo"` for the offline demo. Drafts and
    /// failures are stored under `(env_key, thread_id)` so identical
    /// thread ids on two servers (or in Demo) can never cross, while
    /// entries survive disconnect and reappear on reconnecting to the
    /// same environment. `None` only while no connection is active.
    pub env_key: Option<String>,
    pub projects: Vec<Project>,
    pub threads: Vec<SessionThread>,
    pub selected: Option<String>,
    pub collapsed: BTreeSet<String>,
    pub drafts: BTreeMap<(String, String), String>,
    pub failed: BTreeMap<(String, String), FailedSend>,
    /// Choices frozen at send time for in-flight live sends, in
    /// send order per thread (the session dispatches sends
    /// single-flight FIFO, so outcomes land in that order).
    /// Transferred into [`FailedSend`] when that send is rejected;
    /// consumed by its own Sent/Uncertain. Transient: cleared with
    /// the thread bookkeeping.
    pub send_choice: BTreeMap<(String, String), VecDeque<Choice>>,
    /// Uncertain deliveries per (env, thread), env-scoped exactly
    /// like drafts and failed sends so they can never cross servers.
    pub uncertain: BTreeMap<(String, String), UncertainSend>,
    pub has_more: BTreeMap<String, bool>,
    pub loading_thread: bool,
    pub loading_older: bool,
    pub busy: bool,
    pub reconnecting: bool,
    pub error: Option<String>,
    pub local_origin: Option<String>,
    pub saved_origin: Option<String>,
    pub origin: Option<String>,
    pub environment_id: Option<String>,
    pub server_version: Option<String>,
    /// (message id, role label, text char count) of the newest message
    /// known per thread. Text itself is never stored here.
    pub msg_evidence: BTreeMap<String, (String, String, usize)>,
    pub transcript_replaces: u64,
    pub transcript_upserts: u64,
    /// Latest decoded suite/peer directory for the connected
    /// environment, exactly as the session actor sent it. Cleared
    /// with the per-thread bookkeeping on environment change, so a
    /// directory can never describe another server.
    pub directory: Option<Directory>,
    /// A `RefreshDirectory` request is in flight.
    pub directory_loading: bool,
    /// Suites whose member disclosure is collapsed. Parent (suite /
    /// coordinator) rows render regardless; only member rows hide.
    pub collapsed_suites: BTreeSet<String>,
    /// True between the startup `AutoResume` and its resolution
    /// (connected, disconnected, a saved-session answer, or a
    /// visible error): the root shows a progress screen instead of
    /// the connect panel for exactly this window.
    pub auto_resuming: bool,
    /// Synthetic rows for directory threads the shell snapshot has
    /// not named yet (suite coordinators and members), keyed by
    /// scoped thread key. Rebuilt on every shell/directory join, so
    /// arrival order never matters: a local row the shell later
    /// names drops out of this map and the shell row takes over
    /// under the same scoped key.
    extra_threads: BTreeMap<String, SessionThread>,
    msg_ids: BTreeMap<String, BTreeSet<String>>,
    history_received: BTreeSet<String>,
    working_overlay: BTreeMap<String, bool>,
}

impl Default for ShellState {
    fn default() -> Self {
        Self {
            screen: Screen::Connect,
            source: None,
            env_key: None,
            projects: Vec::new(),
            threads: Vec::new(),
            selected: None,
            collapsed: BTreeSet::new(),
            drafts: BTreeMap::new(),
            failed: BTreeMap::new(),
            send_choice: BTreeMap::new(),
            uncertain: BTreeMap::new(),
            has_more: BTreeMap::new(),
            loading_thread: false,
            loading_older: false,
            busy: false,
            reconnecting: false,
            error: None,
            local_origin: None,
            saved_origin: None,
            origin: None,
            environment_id: None,
            server_version: None,
            msg_evidence: BTreeMap::new(),
            transcript_replaces: 0,
            transcript_upserts: 0,
            directory: None,
            directory_loading: false,
            collapsed_suites: BTreeSet::new(),
            auto_resuming: false,
            extra_threads: BTreeMap::new(),
            msg_ids: BTreeMap::new(),
            history_received: BTreeSet::new(),
            working_overlay: BTreeMap::new(),
        }
    }
}

impl ShellState {
    pub fn thread_by_id(&self, id: &str) -> Option<&SessionThread> {
        self.threads
            .iter()
            .find(|t| t.id == id)
            .or_else(|| self.extra_threads.get(id))
    }

    /// Mutable row for `id` across the shell list and the synthetic
    /// directory rows, so metadata/working patches land on whichever
    /// row the sidebar currently renders for the scoped key.
    pub fn thread_mut(&mut self, id: &str) -> Option<&mut SessionThread> {
        if let Some(slot) = self.threads.iter_mut().find(|t| t.id == id) {
            return Some(slot);
        }
        self.extra_threads.get_mut(id)
    }

    /// The connected environment id used as the `tree::scoped`
    /// primary. Empty while no live connection names one.
    pub fn primary_env(&self) -> String {
        self.environment_id
            .clone()
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| self.env_key.clone().unwrap_or_default())
    }

    /// Store the latest directory and re-join it against the current
    /// shell (synthesizing rows for threads the shell has not named).
    pub fn apply_directory(&mut self, directory: Directory) {
        self.directory = Some(directory);
        self.directory_loading = false;
        self.rebuild_extra_threads();
    }

    /// Rebuild synthetic rows from the cached directory. A local
    /// coordinator/member already named by the shell needs no extra
    /// row (the shell row renders under the same scoped key);
    /// everything else — linked members always, local threads until
    /// the shell arrives — gets one row keyed by its scoped key.
    /// Coordinator rows are parents and are synthesized even though
    /// their settled state is unknown.
    fn rebuild_extra_threads(&mut self) {
        let Some(directory) = self.directory.clone() else {
            self.extra_threads.clear();
            return;
        };
        let primary = self.primary_env();
        let in_shell = |id: &str| self.threads.iter().any(|t| t.id == id);
        // Rows under the same scoped key keep what was learned
        // about them (metadata patches, titles, timestamps from
        // either stream); a rebuild must never blank them back to
        // the directory's stored fields on every shell/directory
        // snapshot. Only the settled flag merges upward from the
        // member record.
        let previous = std::mem::take(&mut self.extra_threads);
        let mut extras: BTreeMap<String, SessionThread> = BTreeMap::new();
        for suite in &directory.suites {
            let coordinator = &suite.coordinator_thread_id;
            if !coordinator.is_empty() && !in_shell(coordinator) {
                let key = tree::scoped(&primary, &primary, coordinator);
                let row = previous.get(&key).cloned().unwrap_or(SessionThread {
                    id: key.clone(),
                    project_id: String::new(),
                    title: suite.title.clone(),
                    updated_at: String::new(),
                    working: false,
                    meta: ThreadMeta::default(),
                });
                extras.entry(key).or_insert(row);
            }
            for member in &suite.members {
                let key = tree::scoped(&primary, &member.environment_id, &member.thread_id);
                // A duplicate row for a thread already listed is
                // skipped: the shell row (local) is the one row.
                if member.environment_id == primary && in_shell(&member.thread_id) {
                    continue;
                }
                let row = previous.get(&key).map_or_else(
                    || SessionThread {
                        id: key.clone(),
                        project_id: String::new(),
                        title: member.title.clone(),
                        updated_at: member.added_at.clone(),
                        working: false,
                        meta: ThreadMeta {
                            settled: member.settled,
                            ..ThreadMeta::default()
                        },
                    },
                    |kept| {
                        let mut kept = kept.clone();
                        kept.meta.settled = kept.meta.settled || member.settled;
                        kept
                    },
                );
                extras.entry(key).or_insert(row);
            }
        }
        self.extra_threads = extras;
    }

    /// True when `thread_id` (a local id) is a suite member on this
    /// environment: such threads render nested under their suite,
    /// never duplicated in the projects list.
    pub fn is_local_suite_member(&self, thread_id: &str) -> bool {
        let primary = self.primary_env();
        self.directory.as_ref().is_some_and(|dir| {
            dir.suites.iter().any(|suite| {
                suite
                    .members
                    .iter()
                    .any(|member| member.environment_id == primary && member.thread_id == thread_id)
            })
        })
    }

    pub fn peer_for(&self, environment_id: &str) -> Option<&Peer> {
        self.directory.as_ref().and_then(|dir| {
            dir.peers
                .iter()
                .find(|p| p.environment_id == environment_id)
        })
    }

    /// Why a linked member row is disabled, as a short reason for
    /// the row (never raw peer/server text). `None` — the row
    /// opens — when the member is local or its peer is reachable
    /// or merely `unknown`: names-only peers (the common case when
    /// the status probe is not permitted) open through the linked
    /// subscription, and any scoped error surfaces in the thread
    /// view. Only an explicitly unreachable or expired peer, or a
    /// member whose environment has no peer entry at all, is
    /// disabled.
    pub fn linked_disabled_reason(&self, member: &Member) -> Option<&'static str> {
        if member.environment_id == self.primary_env() {
            return None;
        }
        match self.peer_for(&member.environment_id) {
            None => Some("Not linked"),
            Some(peer) => match peer.status.as_str() {
                "unreachable" => Some("Offline"),
                "expired" => Some("Link expired"),
                _ => None,
            },
        }
    }

    /// True when a shell thread belongs to a dedicated sidebar
    /// section instead of the regular project groups: a local
    /// suite member (nested under its suite), a Maestro thread, or
    /// a suite coordinator (project `suites`).
    pub fn excluded_from_projects(&self, thread: &SessionThread) -> bool {
        thread.project_id == MAESTRO_PROJECT_ID
            || thread.project_id == SUITES_PROJECT_ID
            || self.is_local_suite_member(&thread.id)
    }

    pub fn toggle_suite(&mut self, suite_id: &str) -> bool {
        if self.collapsed_suites.remove(suite_id) {
            true
        } else {
            self.collapsed_suites.insert(suite_id.to_string());
            false
        }
    }

    pub fn suite_expanded(&self, suite_id: &str) -> bool {
        !self.collapsed_suites.contains(suite_id)
    }

    pub fn selected_thread(&self) -> Option<&SessionThread> {
        self.selected
            .as_deref()
            .and_then(|id| self.thread_by_id(id))
    }

    pub fn is_working(&self, thread_id: &str) -> bool {
        if let Some(active) = self.working_overlay.get(thread_id) {
            return *active;
        }
        self.thread_by_id(thread_id).is_some_and(|t| t.working)
    }

    pub fn message_count(&self, thread_id: &str) -> usize {
        self.msg_ids.get(thread_id).map_or(0, BTreeSet::len)
    }

    pub fn has_messages(&self, thread_id: &str) -> bool {
        self.message_count(thread_id) > 0
    }

    pub fn history_seen(&self, thread_id: &str) -> bool {
        self.history_received.contains(thread_id)
    }

    /// Replace the full shell. Returns the newly selected thread id when
    /// the previous selection is gone (or none was selected), so the root
    /// can issue `Select` for it; `None` when the selection still stands.
    ///
    /// The full thread list stays authoritative (settled threads remain
    /// for the Show-settled filter, which another owner renders), but a
    /// default or replacement pick only chooses a row visible by
    /// default: non-settled, or working, or waiting. When every thread
    /// is settled the selection becomes `None` rather than dragging a
    /// hidden settled thread into view. A selection that still exists
    /// — including an explicitly chosen settled thread — is preserved
    /// until the user switches away.
    pub fn apply_shell(
        &mut self,
        projects: Vec<Project>,
        threads: Vec<SessionThread>,
    ) -> Option<String> {
        self.projects = projects;
        self.threads = threads;
        // Join either arrival order: local directory rows the shell
        // now names are dropped from the synthetic map (the shell
        // row renders under the same scoped key), and any directory
        // row still unnamed keeps its synthetic row.
        self.rebuild_extra_threads();
        let still_there = self
            .selected
            .as_deref()
            .is_some_and(|id| self.thread_by_id(id).is_some());
        if still_there {
            return None;
        }
        self.selected = None;
        self.loading_thread = false;
        self.loading_older = false;
        let mut sorted = self.threads.clone();
        sort_threads_by_activity(&mut sorted);
        let picked = sorted
            .iter()
            .find(|t| !t.meta.settled || t.meta.waiting || self.is_working(&t.id))
            .map(|t| t.id.clone());
        if let Some(id) = &picked {
            self.selected = Some(id.clone());
            self.loading_thread = !self.history_seen(id);
        }
        picked
    }

    /// Select a known thread. Returns true when the selection changed.
    pub fn select(&mut self, thread_id: &str) -> bool {
        if self.thread_by_id(thread_id).is_none() {
            return false;
        }
        if self.selected.as_deref() == Some(thread_id) {
            return false;
        }
        self.selected = Some(thread_id.to_string());
        self.loading_thread = !self.history_seen(thread_id);
        self.loading_older = false;
        true
    }

    /// Record a freshly created thread (session `Created`, or demo) and
    /// select it. Unknown threads get a placeholder row until the next
    /// shell snapshot names them properly.
    pub fn note_created(&mut self, thread_id: &str, project_id: &str, updated_at: &str) {
        if self.thread_by_id(thread_id).is_none() {
            self.threads.push(SessionThread {
                id: thread_id.to_string(),
                project_id: project_id.to_string(),
                title: "New thread".to_string(),
                updated_at: updated_at.to_string(),
                working: false,
                meta: ThreadMeta::default(),
            });
        }
        self.selected = Some(thread_id.to_string());
        self.msg_ids
            .entry(thread_id.to_string())
            .or_default()
            .clear();
        self.history_received.insert(thread_id.to_string());
        self.has_more.insert(thread_id.to_string(), false);
        self.loading_thread = false;
        self.loading_older = false;
    }

    pub fn apply_history(&mut self, thread_id: &str, messages: &[Message], has_more: bool) {
        let mut ids = BTreeSet::new();
        for m in messages {
            ids.insert(m.id.clone());
        }
        self.msg_ids.insert(thread_id.to_string(), ids);
        if let Some(last) = messages.last() {
            self.msg_evidence.insert(
                thread_id.to_string(),
                (
                    last.id.clone(),
                    last.role.label().to_string(),
                    last.text.chars().count(),
                ),
            );
        } else {
            self.msg_evidence.remove(thread_id);
        }
        self.has_more.insert(thread_id.to_string(), has_more);
        self.history_received.insert(thread_id.to_string());
        if self.selected.as_deref() == Some(thread_id) {
            self.loading_thread = false;
            self.loading_older = false;
        }
    }

    /// Returns true when the message id was newly seen.
    pub fn apply_update(&mut self, thread_id: &str, message: &Message) -> bool {
        let set = self.msg_ids.entry(thread_id.to_string()).or_default();
        let is_new = set.insert(message.id.clone());
        self.msg_evidence.insert(
            thread_id.to_string(),
            (
                message.id.clone(),
                message.role.label().to_string(),
                message.text.chars().count(),
            ),
        );
        is_new
    }

    pub fn apply_working(&mut self, thread_id: &str, active: bool) {
        self.working_overlay.insert(thread_id.to_string(), active);
        if let Some(t) = self.thread_mut(thread_id) {
            t.working = active;
        }
    }

    fn draft_key(&self, thread_id: &str) -> (String, String) {
        (
            self.env_key.clone().unwrap_or_default(),
            thread_id.to_string(),
        )
    }

    pub fn set_draft(&mut self, thread_id: &str, text: &str) {
        let key = self.draft_key(thread_id);
        if text.is_empty() {
            self.drafts.remove(&key);
        } else {
            self.drafts.insert(key, text.to_string());
        }
    }

    pub fn draft_for(&self, thread_id: &str) -> String {
        self.drafts
            .get(&self.draft_key(thread_id))
            .cloned()
            .unwrap_or_default()
    }

    pub fn failed_for(&self, thread_id: &str) -> Option<&FailedSend> {
        self.failed.get(&self.draft_key(thread_id))
    }

    /// Freeze the choice for a live send being dispatched now. A
    /// definite rejection moves it into the [`FailedSend`] so Retry
    /// resends with the original choice, whatever the pickers say by
    /// then; a Sent (or an environment change) drops it.
    pub fn note_send_choice(&mut self, thread_id: &str, choice: Choice) {
        let key = self.draft_key(thread_id);
        // Append, never overwrite: a send queued behind an earlier
        // in-flight send keeps its own frozen choice at the back of
        // the queue, so the earlier send's outcome cannot inherit it.
        self.send_choice.entry(key).or_default().push_back(choice);
    }

    /// Pop the oldest queued send's frozen choice for `thread_id`.
    /// Outcomes arrive in send order (single-flight FIFO), so the
    /// front of the queue is always the send this outcome is for.
    fn pop_send_choice(&mut self, thread_id: &str) -> Option<Choice> {
        let key = self.draft_key(thread_id);
        let choice = self.send_choice.get_mut(&key)?.pop_front();
        if self.send_choice.get(&key).is_some_and(VecDeque::is_empty) {
            self.send_choice.remove(&key);
        }
        choice
    }

    pub fn uncertain_for(&self, thread_id: &str) -> Option<&UncertainSend> {
        self.uncertain.get(&self.draft_key(thread_id))
    }

    /// Record an uncertain delivery. Never touches the draft or a
    /// recorded failure: the text stays visible in the composer area
    /// with its reason, and nothing resubmits it.
    pub fn apply_uncertain(&mut self, thread_id: &str, text: &str, reason: &str) {
        // This send is resolved (visible, never retried): consume
        // its frozen choice so a later send's outcome cannot
        // inherit it.
        let _ = self.pop_send_choice(thread_id);
        let key = self.draft_key(thread_id);
        // Keep the earliest uncertain record: a later queued send's
        // outcome must not overwrite it (same text refreshes).
        if self.uncertain.get(&key).is_some_and(|u| u.text != text) {
            return;
        }
        self.uncertain.insert(
            key,
            UncertainSend {
                text: text.to_string(),
                reason: reason.to_string(),
            },
        );
    }

    pub fn clear_uncertain(&mut self, thread_id: &str) {
        self.uncertain.remove(&self.draft_key(thread_id));
    }

    /// Record a rejected send. Restores the text as the thread draft when
    /// the current draft is empty (never clobbers newer typing); returns
    /// whether it restored, so the root can push it into the composer.
    pub fn apply_rejected(&mut self, thread_id: &str, text: &str, reason: &str) -> bool {
        let key = self.draft_key(thread_id);
        let choice = self.pop_send_choice(thread_id);
        // Keep an earlier rejection's record and its frozen choice:
        // this outcome belongs to a later queued send, and
        // overwriting would silently lose the earlier lost text.
        // This send's text still returns to an empty draft below.
        let keep_earlier = self.failed.get(&key).is_some_and(|f| f.text != text);
        if !keep_earlier {
            self.failed.insert(
                key,
                FailedSend {
                    text: text.to_string(),
                    reason: reason.to_string(),
                    choice,
                },
            );
        }
        if self.draft_for(thread_id).is_empty() {
            self.set_draft(thread_id, text);
            true
        } else {
            false
        }
    }

    pub fn clear_failed(&mut self, thread_id: &str) {
        let key = self.draft_key(thread_id);
        self.failed.remove(&key);
    }

    /// Remove and return the failed send for `thread_id`, if any. The
    /// caller takes it synchronously before enqueueing a resend, so a
    /// second click or submit finds nothing and cannot mint a second
    /// send while the first is still in flight.
    pub fn take_failed(&mut self, thread_id: &str) -> Option<FailedSend> {
        self.failed.remove(&self.draft_key(thread_id))
    }

    /// Like `take_failed`, but only when the failed text is exactly
    /// `text` — a normal composer resubmit of the rejected words.
    /// Different (newer) text leaves the recorded failure untouched.
    pub fn take_failed_matching(&mut self, thread_id: &str, text: &str) -> Option<FailedSend> {
        if self
            .failed_for(thread_id)
            .is_some_and(|failed| failed.text == text)
        {
            self.take_failed(thread_id)
        } else {
            None
        }
    }

    pub fn apply_sent(&mut self, thread_id: &str) {
        // Consume only this send's (the oldest queued send's) frozen
        // choice. A Sent never clears an earlier rejection's failed
        // record or the draft restored from it: that send is a
        // different, unrelated send, and the retried/resubmitted
        // send that succeeded already took its own record
        // synchronously at send time.
        let _ = self.pop_send_choice(thread_id);
    }

    /// Per-thread bookkeeping tied to one environment's shell. Cleared
    /// when the environment changes so counts/evidence from server A
    /// can never describe server B's identically-named thread. Drafts,
    /// failed sends, and uncertain deliveries are deliberately NOT
    /// cleared here: they are keyed by environment and simply become
    /// unreachable elsewhere. In-flight send choices are transient
    /// and are cleared.
    fn clear_thread_bookkeeping(&mut self) {
        self.send_choice.clear();
        self.msg_ids.clear();
        self.history_received.clear();
        self.has_more.clear();
        self.msg_evidence.clear();
        self.working_overlay.clear();
        self.projects.clear();
        self.threads.clear();
        self.collapsed.clear();
        // The directory and its synthetic rows describe the previous
        // environment only; nothing may render against the next one.
        self.directory = None;
        self.directory_loading = false;
        self.collapsed_suites.clear();
        self.extra_threads.clear();
        self.selected = None;
        self.loading_thread = false;
        self.loading_older = false;
    }

    pub fn toggle_collapsed(&mut self, project_id: &str) -> bool {
        if self.collapsed.remove(project_id) {
            false
        } else {
            self.collapsed.insert(project_id.to_string());
            true
        }
    }

    pub fn note_transcript_replace(&mut self) {
        self.transcript_replaces += 1;
    }

    pub fn note_transcript_upsert(&mut self) {
        self.transcript_upserts += 1;
    }

    pub fn apply_discovered(&mut self, origin: Option<String>) {
        self.local_origin = origin;
    }

    pub fn apply_saved(&mut self, origin: Option<String>) {
        self.saved_origin = origin;
        // A saved-session answer resolves the startup auto-resume:
        // `Some` is followed by `Connected`, `None` lands on the
        // connect panel with discovery already reported.
        self.auto_resuming = false;
    }

    pub fn mark_connecting(&mut self) {
        self.busy = true;
        self.error = None;
        self.reconnecting = false;
    }

    pub fn mark_connected(&mut self, origin: String, environment_id: String, version: String) {
        // Environment identity is the draft-isolation key. A changed
        // environment clears per-thread bookkeeping (drafts/failed are
        // keyed and simply become unreachable, preserved verbatim).
        let new_key = if environment_id.trim().is_empty() {
            origin.clone()
        } else {
            environment_id.clone()
        };
        if self.env_key.as_deref() != Some(new_key.as_str()) {
            self.clear_thread_bookkeeping();
        }
        self.env_key = Some(new_key);
        self.screen = Screen::Chat;
        self.source = Some(Source::Live);
        self.busy = false;
        self.reconnecting = false;
        self.auto_resuming = false;
        self.error = None;
        self.origin = Some(origin);
        self.environment_id = Some(environment_id);
        self.server_version = Some(version);
    }

    pub fn mark_reconnecting(&mut self) {
        self.reconnecting = true;
        self.busy = false;
    }

    /// Back to the connect screen. Drafts and failed sends survive by
    /// design; the next shell snapshot re-picks a selection.
    pub fn mark_disconnected(&mut self) {
        self.screen = Screen::Connect;
        self.source = None;
        // Drafts/failed sends stay keyed by their environment and are
        // reachable again only on reconnecting to that same environment.
        // Everything thread-scoped is dropped so no stale project,
        // thread id, history count, or pending UI can cross into the
        // next environment (or Demo) after this disconnect.
        self.clear_thread_bookkeeping();
        self.env_key = None;
        self.busy = false;
        self.reconnecting = false;
        self.auto_resuming = false;
        self.error = None;
        self.origin = None;
        self.environment_id = None;
        self.server_version = None;
        self.selected = None;
        self.loading_thread = false;
        self.loading_older = false;
    }

    pub fn enter_demo(&mut self) {
        if self.env_key.as_deref() != Some("demo") {
            self.clear_thread_bookkeeping();
        }
        self.env_key = Some("demo".to_string());
        self.screen = Screen::Chat;
        self.source = Some(Source::Demo);
        self.busy = false;
        self.reconnecting = false;
        self.auto_resuming = false;
        self.error = None;
    }

    pub fn mark_error(&mut self, message: String) {
        self.busy = false;
        self.reconnecting = false;
        // A terminal startup failure is shown on the connect panel,
        // never hidden behind the auto-resume progress screen.
        self.auto_resuming = false;
        self.error = Some(message);
    }

    pub fn dismiss_error(&mut self) {
        self.error = None;
    }

    pub fn start_loading_older(&mut self) {
        self.loading_older = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Role;

    fn thread(id: &str, project: &str, title: &str, updated: &str) -> SessionThread {
        thread_with_meta(id, project, title, updated, false, ThreadMeta::default())
    }

    fn thread_with_meta(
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

    fn meta(waiting: bool, settled: bool) -> ThreadMeta {
        ThreadMeta {
            waiting,
            settled,
            ..ThreadMeta::default()
        }
    }

    fn project(id: &str, name: &str) -> Project {
        Project {
            id: id.to_string(),
            name: name.to_string(),
        }
    }

    #[test]
    fn groups_sort_latest_first_at_both_levels() {
        let projects = vec![project("p-old", "Old"), project("p-new", "New")];
        let threads = vec![
            thread("t1", "p-old", "alpha", "2026-12-10T10:00:00Z"),
            thread("t2", "p-old", "beta", "2026-12-12T10:00:00Z"),
            thread("t3", "p-new", "gamma", "2026-12-11T10:00:00Z"),
            thread("t4", "ghost", "orphan", "2026-12-13T10:00:00Z"),
        ];
        let groups = group_threads(&projects, &threads);
        // Ghost project has the latest thread, then p-old (Dec 12), then p-new.
        assert_eq!(groups[0].project.id, "ghost");
        assert_eq!(groups[1].project.id, "p-old");
        assert_eq!(groups[2].project.id, "p-new");
        let old_ids: Vec<&str> = groups[1].threads.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(old_ids, vec!["t2", "t1"], "threads latest first");
    }

    #[test]
    fn folder_order_uses_latest_user_or_run_activity_not_updated_at() {
        let projects = vec![project("p-a", "A"), project("p-b", "B")];
        let stamp_ms = |stamp: &str| {
            stamp
                .parse::<Timestamp>()
                .expect("iso parses")
                .as_millisecond()
        };
        let run_meta = ThreadMeta {
            activity: Some(Box::new(crate::session::ActivityStamps {
                latest_run_completed_at: Some(stamp_ms("2026-12-14T10:00:00Z")),
                ..crate::session::ActivityStamps::default()
            })),
            ..ThreadMeta::default()
        };
        let user_meta = ThreadMeta {
            activity: Some(Box::new(crate::session::ActivityStamps {
                latest_user_message_at: Some(stamp_ms("2026-12-13T11:00:00Z")),
                ..crate::session::ActivityStamps::default()
            })),
            ..ThreadMeta::default()
        };
        let threads = vec![
            thread("a1", "p-a", "plain", "2026-12-13T10:00:00Z"),
            thread_with_meta(
                "a2",
                "p-a",
                "user-newer",
                "2026-12-09T10:00:00Z",
                false,
                user_meta,
            ),
            thread_with_meta(
                "b1",
                "p-b",
                "run-newest",
                "2026-12-10T10:00:00Z",
                false,
                run_meta,
            ),
        ];
        let groups = group_threads(&projects, &threads);
        // Project B's only thread has the newest activity (its run
        // completed Dec 14) even though its raw `updated_at` is the
        // oldest of the three; raw stamps are never rewritten.
        assert_eq!(groups[0].project.id, "p-b");
        assert_eq!(groups[0].threads[0].updated_at, "2026-12-10T10:00:00Z");
        // Within A, the newer user message outranks the newer raw
        // `updated_at`.
        let a_ids: Vec<&str> = groups[1]
            .threads
            .iter()
            .map(|t| t.id.as_str())
            .collect();
        assert_eq!(a_ids, vec!["a2", "a1"]);
        assert_eq!(groups[1].threads[0].updated_at, "2026-12-09T10:00:00Z");
    }

    #[test]
    fn folder_activity_ties_are_scoped_ascending_and_unparseable_stay_last() {
        let projects = vec![project("p1", "P1")];
        let threads = vec![
            // Same instant as t-a, in +08:00 form: lexicographic text
            // order and title order would both put t-b first, but the
            // parsed tie breaks by scoped key ascending only.
            thread("t-b", "p1", "aaa", "2026-12-13T22:32:05+08:00"),
            thread("t-a", "p1", "zzz", "2026-12-13T14:32:05Z"),
            thread("t-old", "p1", "old", "2026-12-01T10:00:00Z"),
            // Truly malformed synthetic stamps: parseable rows win
            // even over "zzz…", and among themselves the legacy
            // lexicographic `updated_at` order holds (title loses).
            thread("t-mal-z", "p1", "z-title", "zzz-synthetic"),
            thread("t-mal-a", "p1", "a-title", "aaa-synthetic"),
        ];
        let groups = group_threads(&projects, &threads);
        let ids: Vec<&str> = groups[0].threads.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, vec!["t-a", "t-b", "t-old", "t-mal-z", "t-mal-a"]);
    }

    #[test]
    fn shell_picks_latest_then_keeps_selection_then_repicks() {
        let mut s = ShellState::default();
        let picked = s.apply_shell(
            vec![project("p1", "P1")],
            vec![
                thread("t1", "p1", "a", "2026-12-10T10:00:00Z"),
                thread("t2", "p1", "b", "2026-12-12T10:00:00Z"),
            ],
        );
        assert_eq!(picked.as_deref(), Some("t2"));
        assert!(s.loading_thread);
        s.apply_history("t2", &[Message::new("m1", Role::User, "hi")], false);
        assert!(!s.loading_thread);
        // Same selection survives a refreshed shell.
        assert_eq!(
            s.apply_shell(
                vec![project("p1", "P1")],
                vec![thread("t2", "p1", "b", "2026-12-12T11:00:00Z")],
            ),
            None
        );
        assert_eq!(s.selected.as_deref(), Some("t2"));
        // Selected thread vanishes: repick the latest remaining.
        let picked = s.apply_shell(
            vec![project("p1", "P1")],
            vec![
                thread("t1", "p1", "a", "2026-12-10T10:00:00Z"),
                thread("t3", "p1", "c", "2026-12-11T10:00:00Z"),
            ],
        );
        assert_eq!(picked.as_deref(), Some("t3"));
    }

    #[test]
    fn drafts_survive_switches_disconnect_and_rejected_sends() {
        let mut s = ShellState::default();
        s.apply_shell(
            vec![project("p1", "P1")],
            vec![
                thread("t1", "p1", "a", "2026-12-10T10:00:00Z"),
                thread("t2", "p1", "b", "2026-12-12T10:00:00Z"),
            ],
        );
        s.set_draft("t1", "draft for one");
        s.set_draft("t2", "draft for two");
        assert!(s.select("t1"));
        assert_eq!(s.draft_for("t1"), "draft for one");
        assert_eq!(s.draft_for("t2"), "draft for two");
        // Rejected send with a non-empty draft: draft kept, failure recorded.
        assert!(!s.apply_rejected("t1", "unsent words", "server busy"));
        assert_eq!(s.draft_for("t1"), "draft for one");
        assert_eq!(
            s.failed_for("t1").map(|f| f.text.as_str()),
            Some("unsent words")
        );
        // Empty draft: rejected text becomes the draft again.
        s.set_draft("t2", "");
        assert!(s.apply_rejected("t2", "try me again", "offline"));
        assert_eq!(s.draft_for("t2"), "try me again");
        s.mark_disconnected();
        assert_eq!(s.screen, Screen::Connect);
        assert_eq!(
            s.draft_for("t1"),
            "draft for one",
            "drafts kept across disconnect"
        );
        assert_eq!(s.draft_for("t2"), "try me again");
    }

    #[test]
    fn history_and_updates_track_counts_evidence_and_more() {
        let mut s = ShellState::default();
        s.apply_shell(
            vec![project("p1", "P1")],
            vec![thread("t1", "p1", "a", "2026-12-10T10:00:00Z")],
        );
        s.apply_history(
            "t1",
            &[
                Message::new("m1", Role::User, "hello"),
                Message::new("m2", Role::Assistant, "answer text"),
            ],
            true,
        );
        assert_eq!(s.message_count("t1"), 2);
        assert!(s.has_more["t1"]);
        assert_eq!(
            s.msg_evidence["t1"],
            ("m2".to_string(), "Assistant".to_string(), 11)
        );
        assert!(s.apply_update("t1", &Message::new("m3", Role::User, "next")));
        assert!(!s.apply_update("t1", &Message::new("m3", Role::User, "next edited")));
        assert_eq!(s.message_count("t1"), 3);
        assert!(!s.select("t1"), "reselecting current is a no-op");
    }

    #[test]
    fn working_overlay_and_collapse_toggle() {
        let mut s = ShellState::default();
        s.apply_shell(
            vec![project("p1", "P1")],
            vec![thread("t1", "p1", "a", "2026-12-10T10:00:00Z")],
        );
        assert!(!s.is_working("t1"));
        s.apply_working("t1", true);
        assert!(s.is_working("t1"));
        s.apply_working("t1", false);
        assert!(!s.is_working("t1"));
        assert!(s.toggle_collapsed("p1"));
        assert!(s.collapsed.contains("p1"));
        assert!(!s.toggle_collapsed("p1"));
        assert!(!s.collapsed.contains("p1"));
    }

    #[test]
    fn ts_label_in_asia_manila_zone() {
        let manila = TimeZone::get("Asia/Manila").expect("Asia/Manila tz");
        // UTC+8 with no DST: the label is the instant shifted by eight
        // hours, fractions dropped rather than rounded.
        assert_eq!(
            format_ts_label_in_zone("2026-12-13T14:32:05Z", &manila),
            "Dec 13, 22:32"
        );
        assert_eq!(
            format_ts_label_in_zone("2026-01-02T03:04:05Z", &manila),
            "Jan 2, 11:04"
        );
        // The same instant with an explicit +08:00 offset, a compact
        // +0800 offset, and a fraction lands on the same label.
        assert_eq!(
            format_ts_label_in_zone("2026-12-13T22:32:05+08:00", &manila),
            "Dec 13, 22:32"
        );
        assert_eq!(
            format_ts_label_in_zone("2026-12-13T22:32:05+0800", &manila),
            "Dec 13, 22:32"
        );
        assert_eq!(
            format_ts_label_in_zone("2026-12-13T22:32:05.987654+08:00", &manila),
            "Dec 13, 22:32"
        );
        // Conversion can cross the date (and year) boundary.
        assert_eq!(
            format_ts_label_in_zone("2026-12-31T20:00:00Z", &manila),
            "Jan 1, 04:00"
        );
    }

    #[test]
    fn ts_label_honors_dst_in_scoped_zone() {
        let new_york = TimeZone::get("America/New_York").expect("America/New_York tz");
        // Spring forward on 2026-03-08: 06:30Z is 01:30 EST and
        // 07:30Z is already 03:30 EDT.
        assert_eq!(
            format_ts_label_in_zone("2026-03-08T06:30:00Z", &new_york),
            "Mar 8, 01:30"
        );
        assert_eq!(
            format_ts_label_in_zone("2026-03-08T07:30:00Z", &new_york),
            "Mar 8, 03:30"
        );
        assert_eq!(
            format_ts_label_in_zone("2026-03-08T03:30:00-04:00", &new_york),
            "Mar 8, 03:30"
        );
        // Fall back on 2026-11-01: the 01:30 wall time occurs twice,
        // once per offset, and both instants label it 01:30.
        assert_eq!(
            format_ts_label_in_zone("2026-11-01T05:30:00Z", &new_york),
            "Nov 1, 01:30"
        );
        assert_eq!(
            format_ts_label_in_zone("2026-11-01T06:30:00Z", &new_york),
            "Nov 1, 01:30"
        );
    }

    #[test]
    fn ts_label_uses_the_system_zone() {
        assert_eq!(
            format_ts_label("2026-12-13T14:32:05.987654Z"),
            format_ts_label_in_zone("2026-12-13T14:32:05.987654Z", &TimeZone::system())
        );
    }

    #[test]
    fn ts_label_falls_back_for_unparseable_input() {
        assert_eq!(format_ts_label("2026-12-13"), "2026-12-13");
        assert_eq!(format_ts_label(""), "");
        assert_eq!(format_ts_label("not-a-date"), "not-a-date");
        // Invalid month/day keep the date prefix so the row is honest.
        assert_eq!(format_ts_label("2026-13-02T03:04:05Z"), "2026-13-02");
        assert_eq!(format_ts_label("2026-02-30T03:04:05Z"), "2026-02-30");
    }

    #[test]
    fn shell_default_pick_is_default_visible() {
        // Latest is settled and hidden by default: pick the older
        // visible thread instead, without dropping the settled row.
        let mut s = ShellState::default();
        let picked = s.apply_shell(
            vec![project("p1", "P1")],
            vec![
                thread_with_meta(
                    "t-settled",
                    "p1",
                    "done",
                    "2026-12-12T10:00:00Z",
                    false,
                    meta(false, true),
                ),
                thread("t-visible", "p1", "open", "2026-12-11T10:00:00Z"),
            ],
        );
        assert_eq!(picked.as_deref(), Some("t-visible"));
        assert_eq!(s.threads.len(), 2, "settled rows stay authoritative");
        assert!(s.thread_by_id("t-settled").is_some());

        // A settled thread that is working or waiting is visible.
        let mut s = ShellState::default();
        let picked = s.apply_shell(
            vec![project("p1", "P1")],
            vec![
                thread_with_meta(
                    "t-working",
                    "p1",
                    "running",
                    "2026-12-12T10:00:00Z",
                    true,
                    meta(false, true),
                ),
                thread("t-visible", "p1", "open", "2026-12-11T10:00:00Z"),
            ],
        );
        assert_eq!(picked.as_deref(), Some("t-working"));

        let mut s = ShellState::default();
        let picked = s.apply_shell(
            vec![project("p1", "P1")],
            vec![
                thread_with_meta(
                    "t-waiting",
                    "p1",
                    "waiting",
                    "2026-12-12T10:00:00Z",
                    false,
                    meta(true, true),
                ),
                thread("t-visible", "p1", "open", "2026-12-11T10:00:00Z"),
            ],
        );
        assert_eq!(picked.as_deref(), Some("t-waiting"));
    }

    #[test]
    fn shell_all_settled_selects_none() {
        let mut s = ShellState::default();
        let picked = s.apply_shell(
            vec![project("p1", "P1")],
            vec![
                thread_with_meta(
                    "t1",
                    "p1",
                    "a",
                    "2026-12-12T10:00:00Z",
                    false,
                    meta(false, true),
                ),
                thread_with_meta(
                    "t2",
                    "p1",
                    "b",
                    "2026-12-11T10:00:00Z",
                    false,
                    meta(false, true),
                ),
            ],
        );
        assert_eq!(picked, None);
        assert_eq!(s.selected, None);
        assert!(!s.loading_thread);
        assert_eq!(s.threads.len(), 2, "settled rows are kept, not filtered");
    }

    #[test]
    fn shell_preserves_explicit_settled_selection_until_switched() {
        let mut s = ShellState::default();
        s.apply_shell(
            vec![project("p1", "P1")],
            vec![
                thread_with_meta(
                    "t-settled",
                    "p1",
                    "done",
                    "2026-12-12T10:00:00Z",
                    false,
                    meta(false, true),
                ),
                thread("t-visible", "p1", "open", "2026-12-11T10:00:00Z"),
            ],
        );
        assert!(s.select("t-settled"), "explicit pick may choose settled");
        // A refresh with a newer visible thread does not yank the
        // user's explicit settled selection away.
        assert_eq!(
            s.apply_shell(
                vec![project("p1", "P1")],
                vec![
                    thread("t-newer", "p1", "newer", "2026-12-13T10:00:00Z"),
                    thread_with_meta(
                        "t-settled",
                        "p1",
                        "done",
                        "2026-12-12T10:00:00Z",
                        false,
                        meta(false, true),
                    ),
                ],
            ),
            None
        );
        assert_eq!(s.selected.as_deref(), Some("t-settled"));
        assert!(s.select("t-newer"), "switching away ends the hold");
        assert_eq!(s.selected.as_deref(), Some("t-newer"));
    }

    #[test]
    fn shell_repick_after_selected_vanishes_skips_settled() {
        let mut s = ShellState::default();
        s.apply_shell(
            vec![project("p1", "P1")],
            vec![thread("t-gone", "p1", "gone", "2026-12-13T10:00:00Z")],
        );
        assert_eq!(s.selected.as_deref(), Some("t-gone"));
        let picked = s.apply_shell(
            vec![project("p1", "P1")],
            vec![
                thread_with_meta(
                    "t-settled",
                    "p1",
                    "done",
                    "2026-12-12T10:00:00Z",
                    false,
                    meta(false, true),
                ),
                thread("t-visible", "p1", "open", "2026-12-11T10:00:00Z"),
            ],
        );
        assert_eq!(picked.as_deref(), Some("t-visible"));

        // When only settled threads remain, the repick is none.
        let mut s = ShellState::default();
        s.apply_shell(
            vec![project("p1", "P1")],
            vec![thread("t-gone", "p1", "gone", "2026-12-13T10:00:00Z")],
        );
        let picked = s.apply_shell(
            vec![project("p1", "P1")],
            vec![thread_with_meta(
                "t-settled",
                "p1",
                "done",
                "2026-12-12T10:00:00Z",
                false,
                meta(false, true),
            )],
        );
        assert_eq!(picked, None);
        assert_eq!(s.selected, None);
        assert!(!s.loading_thread);
        assert_eq!(s.threads.len(), 1);
    }

    #[test]
    fn created_thread_selects_and_clears_loading() {
        let mut s = ShellState::default();
        s.apply_shell(
            vec![project("p1", "P1")],
            vec![thread("t1", "p1", "a", "2026-12-10T10:00:00Z")],
        );
        s.note_created("t-new", "p1", "2026-12-13T15:00:00Z");
        assert_eq!(s.selected.as_deref(), Some("t-new"));
        assert!(!s.loading_thread);
        assert_eq!(s.message_count("t-new"), 0);
        assert_eq!(s.thread_by_id("t-new").unwrap().title, "New thread");
        assert_eq!(
            s.thread_by_id("t-new").unwrap().meta,
            ThreadMeta::default(),
            "a created thread starts with no carried-over metadata"
        );
    }

    #[test]
    fn drafts_and_failed_never_cross_environments() {
        let mut s = ShellState::default();
        // Environment A: draft + definite rejection on thread "t1".
        s.mark_connected(
            "http://127.0.0.1:1111".to_string(),
            "env-a".to_string(),
            "1".to_string(),
        );
        assert!(s.apply_rejected("t1", "failed in A", "busy"));
        s.set_draft("t1", "draft in A");
        s.apply_shell(
            vec![project("pa", "Project A")],
            vec![thread("t1", "pa", "Thread in A", "2026-12-13T10:00:00Z")],
        );
        s.apply_history(
            "t1",
            &[Message::new("ma1", Role::User, "hello from A")],
            true,
        );
        assert_eq!(s.message_count("t1"), 1);
        // Disconnect, then a different server where "t1" also exists:
        // nothing from A may appear — shell, ids, or history counts.
        s.mark_disconnected();
        assert!(s.projects.is_empty() && s.threads.is_empty());
        assert_eq!(s.message_count("t1"), 0);
        assert!(!s.history_seen("t1"));
        s.mark_connected(
            "http://127.0.0.1:2222".to_string(),
            "env-b".to_string(),
            "1".to_string(),
        );
        assert_eq!(s.draft_for("t1"), "", "B must not see A's draft");
        assert!(s.failed_for("t1").is_none(), "B must not see A's failure");
        s.set_draft("t1", "draft in B");
        // Demo is its own environment too.
        s.mark_disconnected();
        s.enter_demo();
        assert_eq!(s.draft_for("t1"), "", "Demo must not see live drafts");
        s.set_draft("t1", "demo draft");
        // Back to A: original entries preserved verbatim.
        s.mark_disconnected();
        s.mark_connected(
            "http://127.0.0.1:1111".to_string(),
            "env-a".to_string(),
            "1".to_string(),
        );
        assert_eq!(s.draft_for("t1"), "draft in A");
        assert_eq!(s.failed_for("t1").map(|f| f.reason.as_str()), Some("busy"));
        // And B is still intact under its own key.
        s.mark_disconnected();
        s.mark_connected(
            "http://127.0.0.1:2222".to_string(),
            "env-b".to_string(),
            "1".to_string(),
        );
        assert_eq!(s.draft_for("t1"), "draft in B");
    }

    #[test]
    fn take_failed_consumes_failure_once_and_keeps_newer_draft() {
        let mut s = ShellState::default();
        s.apply_shell(
            vec![project("p1", "P1")],
            vec![thread("t1", "p1", "a", "2026-12-10T10:00:00Z")],
        );
        assert!(s.apply_rejected("t1", "unsent words", "server busy"));
        // Typing done after the rejection is a newer draft.
        s.set_draft("t1", "newer typing");
        let taken = s
            .take_failed("t1")
            .expect("retry consumes the recorded failure synchronously");
        assert_eq!(taken.text, "unsent words");
        assert_eq!(taken.reason, "server busy");
        assert_eq!(
            s.draft_for("t1"),
            "newer typing",
            "take never touches the draft"
        );
        // A fast second click/submit finds nothing to resend. An
        // ambiguous outcome for the resend records no new rejection,
        // so no retry action reappears for it either.
        assert!(s.take_failed("t1").is_none());
        assert!(s.failed_for("t1").is_none());
    }

    #[test]
    fn take_failed_matching_only_takes_identical_resubmit() {
        let mut s = ShellState::default();
        s.apply_shell(
            vec![project("p1", "P1")],
            vec![thread("t1", "p1", "a", "2026-12-10T10:00:00Z")],
        );
        assert!(s.apply_rejected("t1", "unsent words", "server busy"));
        // Edited text is a different send: the failure stays recorded.
        assert!(s.take_failed_matching("t1", "edited words").is_none());
        assert_eq!(
            s.failed_for("t1").map(|f| f.text.as_str()),
            Some("unsent words")
        );
        // Resubmitting the identical rejected text consumes it once.
        let taken = s
            .take_failed_matching("t1", "unsent words")
            .expect("identical resubmit takes the failure before enqueue");
        assert_eq!(taken.reason, "server busy");
        assert!(s.take_failed_matching("t1", "unsent words").is_none());
        assert!(s.failed_for("t1").is_none());
    }

    #[test]
    fn shell_disappears_without_replacement_clears_selection_keeps_draft() {
        let mut s = ShellState::default();
        s.apply_shell(
            vec![project("p1", "P1")],
            vec![thread("t1", "p1", "a", "2026-12-10T10:00:00Z")],
        );
        assert_eq!(s.selected.as_deref(), Some("t1"));
        // Draft captured under the outgoing selection/env before the
        // shell snapshot replaces it.
        s.set_draft("t1", "keep me");
        let picked = s.apply_shell(vec![project("p1", "P1")], Vec::new());
        assert_eq!(picked, None, "no replacement thread to select");
        assert_eq!(s.selected, None);
        assert_eq!(s.draft_for("t1"), "keep me");
        assert!(!s.loading_thread);
    }

    fn directory_fixture() -> Directory {
        use crate::tree::{Member, Peer, Suite};
        Directory {
            suites: vec![Suite {
                id: "suite-1".to_string(),
                title: "Alpha".to_string(),
                coordinator_thread_id: "coord-1".to_string(),
                members: vec![
                    Member {
                        environment_id: "env-primary".to_string(),
                        thread_id: "t-local".to_string(),
                        title: "Local member".to_string(),
                        settled: false,
                        added_at: "2026-12-10T10:00:00Z".to_string(),
                    },
                    Member {
                        environment_id: "env-b".to_string(),
                        thread_id: "t-remote".to_string(),
                        title: "Remote member".to_string(),
                        settled: true,
                        added_at: "2026-12-11T10:00:00Z".to_string(),
                    },
                ],
            }],
            peers: vec![Peer {
                environment_id: "env-b".to_string(),
                label: "Beta".to_string(),
                status: "reachable".to_string(),
            }],
        }
    }

    fn connected_state() -> ShellState {
        let mut s = ShellState::default();
        s.mark_connected(
            "http://127.0.0.1:1111".to_string(),
            "env-primary".to_string(),
            "1".to_string(),
        );
        s
    }

    #[test]
    fn directory_before_shell_synthesizes_then_shell_takes_over() {
        let mut s = connected_state();
        s.apply_directory(directory_fixture());
        // No shell yet: coordinator, local member and the linked
        // member all render from synthetic rows under scoped keys.
        assert_eq!(s.thread_by_id("coord-1").unwrap().title, "Alpha");
        assert_eq!(s.thread_by_id("t-local").unwrap().title, "Local member");
        let linked_key = tree::scoped("env-primary", "env-b", "t-remote");
        let remote = s.thread_by_id(&linked_key).expect("linked extra row");
        assert_eq!(remote.title, "Remote member");
        assert!(remote.meta.settled);
        assert!(s.select(&linked_key), "linked row is selectable");
        assert!(s.is_local_suite_member("t-local"));
        assert!(!s.is_local_suite_member("coord-1"));
        // The shell arrives naming coordinator + local member with
        // real titles: synthetic local rows drop, linked row stays,
        // and the selection (the linked key) survives the join.
        s.apply_shell(
            vec![project("p1", "P1")],
            vec![
                thread("coord-1", "p1", "Real coordinator", "2026-12-12T10:00:00Z"),
                thread("t-local", "p1", "Real local member", "2026-12-12T11:00:00Z"),
            ],
        );
        assert_eq!(s.thread_by_id("coord-1").unwrap().title, "Real coordinator");
        assert_eq!(
            s.thread_by_id("t-local").unwrap().title,
            "Real local member"
        );
        assert!(s.thread_by_id(&linked_key).is_some());
        assert_eq!(s.selected.as_deref(), Some(linked_key.as_str()));
    }

    #[test]
    fn shell_before_directory_needs_no_duplicate_local_rows() {
        let mut s = connected_state();
        s.apply_shell(
            vec![project("p1", "P1")],
            vec![
                thread("coord-1", "p1", "Real coordinator", "2026-12-12T10:00:00Z"),
                thread("t-local", "p1", "Real local member", "2026-12-12T11:00:00Z"),
            ],
        );
        s.apply_directory(directory_fixture());
        // Shell rows are the single local rows; only the linked
        // member is synthesized.
        assert_eq!(s.thread_by_id("coord-1").unwrap().title, "Real coordinator");
        let linked_key = tree::scoped("env-primary", "env-b", "t-remote");
        assert!(s.thread_by_id(&linked_key).is_some());
        assert!(s.is_local_suite_member("t-local"));
    }

    #[test]
    fn linked_disabled_reasons_follow_peer_status() {
        let mut s = connected_state();
        let member = |env: &str| Member {
            environment_id: env.to_string(),
            thread_id: "t".to_string(),
            title: "T".to_string(),
            settled: false,
            added_at: String::new(),
        };
        // No directory at all: a foreign member is not linked.
        assert_eq!(
            s.linked_disabled_reason(&member("env-x")),
            Some("Not linked")
        );
        // Local members are never disabled by peer state.
        assert_eq!(s.linked_disabled_reason(&member("env-primary")), None);
        let mut dir = directory_fixture();
        s.apply_directory(dir.clone());
        assert_eq!(s.linked_disabled_reason(&member("env-b")), None);
        for (status, reason) in [
            ("unreachable", Some("Offline")),
            ("expired", Some("Link expired")),
            // Names-only peers read `unknown` (and any foreign
            // status decodes there too): those OPEN through the
            // linked subscription, with scoped errors surfacing in
            // the thread view — never disabled by status.
            ("unknown", None),
            ("degraded", None),
            ("reachable", None),
        ] {
            dir.peers[0].status = status.to_string();
            s.apply_directory(dir.clone());
            assert_eq!(
                s.linked_disabled_reason(&member("env-b")),
                reason,
                "status {status}"
            );
        }
        assert_eq!(
            s.linked_disabled_reason(&member("env-gone")),
            Some("Not linked")
        );
    }

    #[test]
    fn directory_clears_on_environment_change_and_disconnect() {
        let mut s = connected_state();
        s.apply_directory(directory_fixture());
        assert!(s.directory.is_some());
        s.mark_connected(
            "http://127.0.0.1:2222".to_string(),
            "env-other".to_string(),
            "1".to_string(),
        );
        assert!(s.directory.is_none(), "foreign directory must not render");
        assert!(s.thread_by_id("coord-1").is_none());
        s.apply_directory(directory_fixture());
        s.mark_disconnected();
        assert!(s.directory.is_none());
        assert!(s.extra_threads.is_empty());
        assert!(s.collapsed_suites.is_empty());
    }

    #[test]
    fn linked_selection_survives_shell_snapshots() {
        // Regression: the root once compared the selection against
        // the local shell list alone, so every shell snapshot
        // treated a linked selection as "disappeared" and blanked
        // its timeline. The join must keep it: the scoped key
        // resolves to its synthetic row after every apply_shell.
        let mut s = connected_state();
        s.apply_directory(directory_fixture());
        let linked_key = tree::scoped("env-primary", "env-b", "t-remote");
        assert!(s.select(&linked_key));
        for _ in 0..2 {
            let picked = s.apply_shell(
                vec![project("p1", "P1")],
                vec![thread("t-local", "p1", "Local", "2026-12-12T10:00:00Z")],
            );
            assert_eq!(picked, None, "linked selection is not repicked");
            assert_eq!(s.selected.as_deref(), Some(linked_key.as_str()));
            assert!(s.thread_by_id(&linked_key).is_some());
        }
    }

    #[test]
    fn rebuild_preserves_learned_row_fields() {
        let mut s = connected_state();
        s.apply_directory(directory_fixture());
        let linked_key = tree::scoped("env-primary", "env-b", "t-remote");
        // Simulate learned state landing on the synthetic row (a
        // Metadata patch and a fresher title/timestamp).
        {
            let row = s.thread_mut(&linked_key).expect("linked extra");
            row.title = "Learned title".to_string();
            row.updated_at = "2026-12-13T09:00:00Z".to_string();
            row.meta.provider = Some("codex".to_string());
            row.meta.waiting = true;
        }
        // A fresh directory (same member, now settled server-side)
        // and a shell snapshot both rebuild: learned fields stay,
        // settled only merges upward.
        let mut dir = directory_fixture();
        dir.suites[0].members[1].title = "Stored title".to_string();
        dir.suites[0].members[1].settled = true;
        s.apply_directory(dir);
        s.apply_shell(vec![project("p1", "P1")], Vec::new());
        let row = s.thread_by_id(&linked_key).expect("linked row preserved");
        assert_eq!(row.title, "Learned title");
        assert_eq!(row.updated_at, "2026-12-13T09:00:00Z");
        assert_eq!(row.meta.provider.as_deref(), Some("codex"));
        assert!(row.meta.waiting);
        assert!(row.meta.settled, "member settled merges upward");
    }

    #[test]
    fn dedicated_section_threads_are_excluded_from_projects() {
        let mut s = connected_state();
        s.apply_directory(directory_fixture());
        let local = thread("t-local", "p1", "Local member", "2026-12-12T10:00:00Z");
        let plain = thread("t-plain", "p1", "Plain", "2026-12-12T10:00:00Z");
        let coord = thread("coord-1", SUITES_PROJECT_ID, "Coord", "2026-12-12T10:00:00Z");
        let maestro = thread("t-maestro", MAESTRO_PROJECT_ID, "Maestro", "2026-12-12T10:00:00Z");
        assert!(s.excluded_from_projects(&local), "suite member nests under its suite");
        assert!(!s.excluded_from_projects(&plain));
        assert!(s.excluded_from_projects(&coord), "coordinator project is dedicated");
        assert!(s.excluded_from_projects(&maestro), "maestro threads use their section");
    }

    #[test]
    fn suite_disclosure_toggles_independently() {
        let mut s = ShellState::default();
        assert!(s.suite_expanded("suite-1"), "suites start expanded");
        assert!(!s.toggle_suite("suite-1"));
        assert!(!s.suite_expanded("suite-1"));
        assert!(s.suite_expanded("suite-2"));
        assert!(s.toggle_suite("suite-1"));
        assert!(s.suite_expanded("suite-1"));
    }

    fn choice(runtime: &str) -> Choice {
        Choice {
            model: Some(serde_json::Value::String("m1".to_string())),
            runtime: Some(runtime.to_string()),
            interaction: None,
        }
    }

    #[test]
    fn frozen_choice_moves_into_failed_send_for_retry() {
        let mut s = ShellState::default();
        s.mark_connected(
            "http://127.0.0.1:1111".to_string(),
            "env-a".to_string(),
            "1".to_string(),
        );
        s.note_send_choice("t1", choice("supervised"));
        assert!(s.apply_rejected("t1", "unsent words", "server busy"));
        assert_eq!(
            s.failed_for("t1").and_then(|f| f.choice.as_ref()),
            Some(&choice("supervised")),
            "rejection freezes the send-time choice"
        );
        // Retry takes the failure (and its choice) exactly once.
        let taken = s.take_failed("t1").expect("failed send recorded");
        assert_eq!(taken.choice, Some(choice("supervised")));
        assert!(s.take_failed("t1").is_none());
        assert!(s.send_choice.is_empty(), "choice moved, not copied");
    }

    #[test]
    fn sent_and_disconnect_drop_the_frozen_choice() {
        let mut s = ShellState::default();
        s.mark_connected(
            "http://127.0.0.1:1111".to_string(),
            "env-a".to_string(),
            "1".to_string(),
        );
        s.note_send_choice("t1", choice("supervised"));
        s.apply_sent("t1");
        assert!(s.send_choice.is_empty(), "Sent drops the frozen choice");
        assert!(s.apply_rejected("t1", "later words", "busy"));
        assert_eq!(
            s.failed_for("t1").and_then(|f| f.choice.as_ref()),
            None,
            "no send-time choice survives a Sent"
        );
        // A choice frozen before a disconnect never crosses into the
        // next environment (transient bookkeeping, unlike drafts).
        s.note_send_choice("t1", choice("supervised"));
        s.mark_disconnected();
        s.mark_connected(
            "http://127.0.0.1:2222".to_string(),
            "env-b".to_string(),
            "1".to_string(),
        );
        assert!(s.apply_rejected("t1", "words in b", "busy"));
        assert_eq!(s.failed_for("t1").and_then(|f| f.choice.as_ref()), None);
    }

    #[test]
    fn uncertain_is_env_scoped_and_never_touches_draft_or_failed() {
        let mut s = ShellState::default();
        s.mark_connected(
            "http://127.0.0.1:1111".to_string(),
            "env-a".to_string(),
            "1".to_string(),
        );
        s.set_draft("t1", "later typing");
        s.apply_uncertain("t1", "maybe delivered", "delivery uncertain");
        let shown = s.uncertain_for("t1").expect("uncertain recorded");
        assert_eq!(shown.text, "maybe delivered");
        assert_eq!(shown.reason, "delivery uncertain");
        assert_eq!(
            s.draft_for("t1"),
            "later typing",
            "uncertainty never replaces the draft"
        );
        assert!(s.failed_for("t1").is_none(), "uncertain is not a retry");
        s.mark_disconnected();
        s.mark_connected(
            "http://127.0.0.1:2222".to_string(),
            "env-b".to_string(),
            "1".to_string(),
        );
        assert!(
            s.uncertain_for("t1").is_none(),
            "B must not see A's uncertain"
        );
        s.mark_disconnected();
        s.mark_connected(
            "http://127.0.0.1:1111".to_string(),
            "env-a".to_string(),
            "1".to_string(),
        );
        assert_eq!(
            s.uncertain_for("t1").map(|u| u.text.as_str()),
            Some("maybe delivered"),
            "same environment sees it again"
        );
        s.clear_uncertain("t1");
        assert!(s.uncertain_for("t1").is_none());
    }

    #[test]
    fn queued_sends_keep_their_frozen_choices_in_send_order() {
        let mut s = connected_state();
        // Two sends queued on one thread before either resolves:
        // the second must not overwrite the first's frozen choice.
        s.note_send_choice("t1", choice("supervised"));
        s.note_send_choice("t1", choice("auto"));
        assert!(s.apply_rejected("t1", "first words", "busy"));
        let failed = s.failed_for("t1").expect("first rejection recorded");
        assert_eq!(failed.text, "first words");
        assert_eq!(
            failed.choice.as_ref(),
            Some(&choice("supervised")),
            "first outcome takes the first send's choice"
        );
        // The queued second send now succeeds (unrelated send): its
        // Sent consumes only its own choice and must not clear the
        // earlier rejection's record or its restored draft.
        s.apply_sent("t1");
        let failed = s
            .failed_for("t1")
            .expect("unrelated Sent keeps the failure");
        assert_eq!(failed.text, "first words");
        assert_eq!(failed.choice.as_ref(), Some(&choice("supervised")));
        assert_eq!(
            s.draft_for("t1"),
            "first words",
            "lost draft survives an unrelated Sent"
        );
        assert!(s.send_choice.is_empty(), "both outcomes consumed a choice");
    }

    #[test]
    fn later_rejection_does_not_overwrite_earlier_rejection() {
        let mut s = connected_state();
        s.note_send_choice("t1", choice("supervised"));
        s.note_send_choice("t1", choice("auto"));
        assert!(s.apply_rejected("t1", "first words", "busy"));
        // The later queued send is also rejected: the earlier
        // rejection's record and frozen choice stay intact, and the
        // restored draft (the earlier text) is not clobbered.
        assert!(!s.apply_rejected("t1", "second words", "busy"));
        let failed = s.failed_for("t1").expect("earlier rejection kept");
        assert_eq!(failed.text, "first words");
        assert_eq!(failed.choice.as_ref(), Some(&choice("supervised")));
        assert_eq!(s.draft_for("t1"), "first words");
    }

    #[test]
    fn uncertain_consumes_its_choice_and_survives_disconnect() {
        let mut s = connected_state();
        s.note_send_choice("t1", choice("supervised"));
        s.note_send_choice("t1", choice("auto"));
        // Applied while still connected, as the root now does in
        // event order before the batch's Disconnected lands.
        s.apply_uncertain("t1", "maybe delivered", "delivery uncertain");
        assert!(s.failed_for("t1").is_none(), "uncertain is never a retry");
        // The next send's rejection inherits only its own choice.
        assert!(s.apply_rejected("t1", "second words", "busy"));
        assert_eq!(
            s.failed_for("t1").and_then(|f| f.choice.as_ref()),
            Some(&choice("auto"))
        );
        // A later queued uncertain must not overwrite the earliest.
        s.apply_uncertain("t1", "later maybe", "delivery uncertain");
        assert_eq!(
            s.uncertain_for("t1").map(|u| u.text.as_str()),
            Some("maybe delivered")
        );
        // Disconnect and reconnect to the same environment: the
        // uncertain text and reason are still there, never resent.
        s.mark_disconnected();
        s.mark_connected(
            "http://127.0.0.1:1111".to_string(),
            "env-primary".to_string(),
            "1".to_string(),
        );
        let shown = s.uncertain_for("t1").expect("uncertain retained");
        assert_eq!(shown.text, "maybe delivered");
        assert_eq!(shown.reason, "delivery uncertain");
    }
}

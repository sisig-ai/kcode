//! Work-log grouping for action messages: contiguous tool/thinking
//! entries fold into one block, mirroring the Electron timeline's
//! work rows (`MessagesTimeline.logic.ts`, `TimelineWorkGroupRows`).
//!
//! The owner of this module (the transcript) feeds it whole message
//! slices on rebuild/prepend and single messages on upsert. It owns
//! the stable fold state, the grouping, and the logical heights;
//! rendering only reads [`Block`]s.
//!
//! Semantics, in brief:
//!
//! - Contiguous groupable actions (reasoning, command, read, search,
//!   web, edit, mcp, tool, other) with the same `(run_id, attempt_id)`
//!   form one group block. A non-action message breaks contiguity, so
//!   a group never spans prose.
//! - Approval, question, notice, error, todo, plan, compaction, and
//!   delegate are always their own single block and break surrounding
//!   groups (the Electron timeline likewise keeps pending approvals,
//!   notices, errors, todos, answered questions, and subagent cards
//!   out of tool groups). Eligibility depends only on kind plus
//!   run/attempt, so a status-only upsert never changes membership.
//! - A lone groupable action is a direct item block: its row is the
//!   action itself and toggles its own detail. A group of two or
//!   more is a `group:<firstItemId>` header; collapsed it shows the
//!   latest active member's label while anything is running
//!   ("live summary"), otherwise compact counts. Opening it exposes
//!   one nested `item:<id>` row per member.
//! - Fold keys are stable: `group:<firstItemId>` / `item:<id>`
//!   survive same-thread rebuilds, prepends, and status changes,
//!   and are cleared only by [`WorkLog::reset`]. Callers reset on a
//!   thread switch. A rebuild that changes a group's leader (a
//!   prepend into the group) migrates the fold to the new key.
//! - Detail text is held bounded in memory and copied into a row
//!   only while that row is expanded. Collapsed rows always carry
//!   an empty `detail`; `truncated` reports that the source detail
//!   was cut (upstream or by the bound). Status upserts rebuild only
//!   the containing block, by reference; a detail-only upsert on a
//!   collapsed block stores the new detail without rebuilding rows
//!   (unless a reasoning preview label reads that detail).
//! - A completed group's header status follows its latest member
//!   (Electron latest-tool precedence), so a later success clears an
//!   earlier failure and a latest failed, cancelled, or interrupted
//!   member stays visible as such. An expanded reasoning row reads
//!   "Thinking" while active and "Thought" otherwise.
//! - Heights are logical points: a header is 26pt; an expanded row
//!   with non-empty detail adds a bounded inspector height (Copy
//!   strip plus 18pt per detail line, capped at the web `max-h-80`
//!   of 320pt) so short detail leaves no blank panel space. A
//!   block's height is the sum of its exposed rows.

use std::collections::{HashMap, HashSet};

use crate::model::{Activity, ActivityKind, ActivityStatus, Message};

/// Logical height of one work-log header row, in points.
pub(crate) const HEADER_HEIGHT_PT: u32 = 26;
/// Height of the inspector Copy strip, in points. The card
/// renderer lays out exactly this strip above the detail body.
pub(crate) const DETAIL_COPY_STRIP_PT: u32 = 24;
/// Detail line height in points (11px mono at web `leading-relaxed`,
/// rendered at a plain 18pt). The card renderer uses the same value.
pub(crate) const DETAIL_LINE_HEIGHT_PT: u32 = 18;
/// Top+bottom padding of a plain inspector body, in points (web
/// `py-1` on the text detail scroller).
const DETAIL_PAD_PT: u32 = 8;
/// Top+bottom padding of a reasoning inspector body, in points
/// (web `p-2` on the bordered reasoning box).
const DETAIL_REASONING_PAD_PT: u32 = 16;
/// Maximum added inspector height, in points: the web structured
/// output cap (`max-h-80`). Longer detail scrolls inside it.
pub(crate) const DETAIL_MAX_HEIGHT_PT: u32 = 320;

/// Bounded inspector height for one expanded row: Copy strip plus
/// body padding plus 18pt per detail line, capped at
/// [`DETAIL_MAX_HEIGHT_PT`]. This is the sole owner of expanded
/// row height; the renderer fills exactly this height. Line count
/// mirrors the renderer's `detail.lines()` walk.
pub(crate) fn expanded_detail_height_pt(detail: &str, kind: ActivityKind) -> u32 {
    let pad = if kind == ActivityKind::Reasoning {
        DETAIL_REASONING_PAD_PT
    } else {
        DETAIL_PAD_PT
    };
    let lines = detail.lines().count().max(1) as u32;
    (DETAIL_COPY_STRIP_PT + pad + lines * DETAIL_LINE_HEIGHT_PT).min(DETAIL_MAX_HEIGHT_PT)
}

/// Bound applied to stored detail text, in characters.
const MAX_DETAIL_CHARS: usize = 8_192;
/// Bound for a detail-derived fallback label, in characters.
const FALLBACK_LABEL_MAX_CHARS: usize = 200;

/// One exposed work-log row: a group header, a single action, or a
/// nested member of an open group.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct WorkRow {
    /// `group:<firstItemId>` for a group header, `item:<id>` else.
    pub key: String,
    /// Display label. Single rows use the action's label; a live
    /// group header reuses its latest active member's label.
    pub label: String,
    pub kind: ActivityKind,
    pub status: ActivityStatus,
    /// Whether this row is currently opened. Always false for rows
    /// without expandable detail.
    pub expanded: bool,
    /// Whether toggling this row can open anything (a group always
    /// can; an item needs non-empty detail).
    pub expandable: bool,
    pub group: bool,
    pub nested: bool,
    /// Detail text, present only while expanded.
    pub detail: String,
    pub truncated: bool,
    /// Logical height in points.
    pub height: u32,
}

/// One rendered block: a single action, a separated kind, or a
/// collapsed/open group.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Block {
    /// Bare leader `Message.id` (the first member's id). Row keys
    /// stay prefixed (`group:<leader>` / `item:<id>`); the block id
    /// does not.
    pub id: String,
    /// Exposed rows only: the header, plus nested rows when open.
    pub rows: Vec<WorkRow>,
    /// Sum of the exposed rows' heights.
    pub height: u32,
}

/// Bounded snapshot of one action message.
#[derive(Clone, Debug)]
struct ItemState {
    id: String,
    kind: ActivityKind,
    status: ActivityStatus,
    run_id: Option<String>,
    attempt_id: Option<String>,
    label: String,
    detail: String,
    truncated: bool,
}

impl ItemState {
    fn from_action(id: &str, activity: &Activity) -> Self {
        let (detail, truncated) = bound_detail(&activity.detail, activity.truncated);
        Self {
            id: id.to_string(),
            kind: activity.kind,
            status: activity.status,
            run_id: activity.run_id.clone(),
            attempt_id: activity.attempt_id.clone(),
            label: activity.label.clone(),
            detail,
            truncated,
        }
    }

    fn expandable(&self) -> bool {
        !self.detail.trim().is_empty()
    }
}

/// Timeline order as seen by the work log. Non-action messages are
/// kept as breaks so later upserts know where prose sits between
/// action runs.
#[derive(Clone, Debug)]
enum Entry {
    Item(String),
    Break(String),
}

impl Entry {
    fn id(&self) -> &str {
        match self {
            Entry::Item(id) | Entry::Break(id) => id,
        }
    }
}

#[derive(Clone, Debug)]
struct BlockState {
    block: Block,
    members: Vec<String>,
}

struct SegmentBuild {
    blocks: Vec<BlockState>,
    expand_groups: Vec<String>,
    expand_items: Vec<String>,
}

/// Grouping and fold state for one thread's action messages.
#[derive(Debug, Default)]
pub(crate) struct WorkLog {
    order: Vec<Entry>,
    items: HashMap<String, ItemState>,
    blocks: Vec<BlockState>,
    leaders: HashMap<String, String>,
    /// Message id -> position in `order`. Positions never move on
    /// upsert (entries convert in place or append), so this map is
    /// only rebuilt by `rebuild`.
    entry_positions: HashMap<String, usize>,
    /// Member (and leader) message id -> index in `blocks`, for
    /// O(1) block lookup during rendering instead of a per-message
    /// scan over every block.
    block_index: HashMap<String, usize>,
    expanded_groups: HashSet<String>,
    expanded_items: HashSet<String>,
}

impl WorkLog {
    /// Clear every block and every fold. Call on a thread switch;
    /// same-thread rebuilds must not call this.
    pub(crate) fn reset(&mut self) {
        *self = Self::default();
    }

    /// Rebuild from a whole message slice (thread open, history
    /// prepend). Folds survive: blocks whose members were in an
    /// open group stay open under their (possibly new) key.
    pub(crate) fn rebuild(&mut self, messages: &[Message]) {
        let inherited = self.expanded_group_members(&self.blocks);

        let mut seen: HashSet<String> = HashSet::new();
        let mut order: Vec<Entry> = Vec::with_capacity(messages.len());
        let mut items: HashMap<String, ItemState> = HashMap::new();
        for message in messages {
            if !seen.insert(message.id.clone()) {
                // Duplicate id: keep the first position, refresh the
                // snapshot when the repeat carries an action.
                if let Some(activity) = &message.action {
                    if items.contains_key(&message.id) {
                        items.insert(
                            message.id.clone(),
                            ItemState::from_action(&message.id, activity),
                        );
                    }
                }
                continue;
            }
            match &message.action {
                Some(activity) => {
                    order.push(Entry::Item(message.id.clone()));
                    items.insert(
                        message.id.clone(),
                        ItemState::from_action(&message.id, activity),
                    );
                }
                None => order.push(Entry::Break(message.id.clone())),
            }
        }

        self.order = order;
        self.entry_positions = self
            .order
            .iter()
            .enumerate()
            .map(|(pos, entry)| (entry.id().to_string(), pos))
            .collect();
        self.items = items;
        self.blocks.clear();
        self.leaders.clear();
        self.block_index.clear();

        let build = self.build_segment(&self.order, &inherited);
        self.apply_fold_migrations(build);
    }

    /// Insert or update one message. A message with no action is a
    /// prose boundary: it breaks contiguity at its position (and a
    /// known action id re-sent without an action leaves its block).
    /// Only the affected block(s) are rebuilt; a status-only (or
    /// label/detail-only) change to a member rebuilds just its block
    /// and leaves membership, keys, and folds untouched.
    pub(crate) fn upsert(&mut self, message: &Message) {
        let existing_pos = self.entry_index(&message.id);

        // Known prose re-sent (streaming tokens): nothing can
        // change, so return without touching any block.
        if message.action.is_none() {
            if let Some(pos) = existing_pos {
                if matches!(self.order.get(pos), Some(Entry::Break(_))) {
                    return;
                }
            }
        }

        // Fast path: same separateness and (for groupable kinds) the
        // same run/attempt, so grouping cannot change. This covers
        // every status-only update. The old snapshot is read by
        // reference (never cloned) and only the containing block is
        // rebuilt; a detail-only change on a collapsed block skips
        // the rebuild entirely and takes effect on the next toggle.
        if let Some(activity) = &message.action {
            if self.items.contains_key(&message.id) {
                let new_item = ItemState::from_action(&message.id, activity);
                let (stable, skip_rebuild) = match self.items.get(&message.id) {
                    Some(old) => (
                        membership_stable(old, &new_item),
                        same_except_detail(old, &new_item)
                            && self.collapsed_detail_only_skip(old, &new_item),
                    ),
                    None => (false, false),
                };
                if stable {
                    self.items.insert(message.id.clone(), new_item);
                    if !skip_rebuild {
                        if let Some(idx) = self.block_index_containing(&message.id) {
                            self.rebuild_block_at(idx);
                        }
                    }
                    return;
                }
            }
        }

        if existing_pos.is_none() && message.action.is_none() {
            // Brand-new prose: record the break, no block changes.
            let pos = self.order.len();
            self.order.push(Entry::Break(message.id.clone()));
            self.entry_positions.insert(message.id.clone(), pos);
            return;
        }

        // General path: capture the affected window of blocks before
        // mutating, then rebuild only that window after.
        let pos_for_window = existing_pos.unwrap_or(self.order.len());
        let containing = match existing_pos {
            Some(_) => self.block_index_containing(&message.id),
            None => None,
        };
        let (start_block, end_block, end_at_end, start_at_begin) =
            self.window_around(containing, pos_for_window);
        let inherited = self.expanded_group_members_in(start_block, end_block);
        let start_entry = if start_at_begin || end_block <= start_block {
            0
        } else {
            self.blocks[start_block]
                .members
                .first()
                .and_then(|first| self.entry_index(first))
                .unwrap_or(0)
        };

        match (&message.action, existing_pos) {
            (Some(activity), Some(pos)) => {
                self.order[pos] = Entry::Item(message.id.clone());
                self.items.insert(
                    message.id.clone(),
                    ItemState::from_action(&message.id, activity),
                );
            }
            (Some(activity), None) => {
                let pos = self.order.len();
                self.order.push(Entry::Item(message.id.clone()));
                self.entry_positions.insert(message.id.clone(), pos);
                self.items.insert(
                    message.id.clone(),
                    ItemState::from_action(&message.id, activity),
                );
            }
            (None, Some(pos)) => {
                self.order[pos] = Entry::Break(message.id.clone());
                self.items.remove(&message.id);
            }
            (None, None) => unreachable!("handled above"),
        }

        let end_entry = if end_at_end || end_block <= start_block {
            self.order.len()
        } else {
            self.blocks[end_block - 1]
                .members
                .last()
                .and_then(|last| self.entry_index(last))
                .map(|p| p + 1)
                .unwrap_or(self.order.len())
        };
        let end_entry = end_entry.max(start_entry).min(self.order.len());

        self.recompute_window(start_block, end_block, start_entry, end_entry, &inherited);
    }

    /// Toggle a group header (`group:<firstItemId>`) or an item row
    /// (`item:<id>`, bare ids also accepted). Returns true when a
    /// known expandable row changed state. Toggling a nested member
    /// of a collapsed group records its fold for when the group
    /// opens.
    pub(crate) fn toggle(&mut self, id: &str) -> bool {
        // Prefixed group key: resolve the leader, toggle its header.
        if let Some(leader) = id.strip_prefix("group:") {
            return match self.block_index_containing(leader) {
                Some(idx)
                    if self.blocks[idx]
                        .block
                        .rows
                        .first()
                        .is_some_and(|r| r.group && r.key == id) =>
                {
                    self.toggle_group_at(idx)
                }
                _ => false,
            };
        }
        // Prefixed item key: toggle that member (single or nested).
        if let Some(item_id) = id.strip_prefix("item:") {
            return match self.block_index_containing(item_id) {
                Some(idx) => self.toggle_item_at(idx, item_id),
                None => false,
            };
        }
        // Bare id: an exact leader/block id toggles the block
        // itself (group header or single item); any other member
        // toggles its nested row.
        match self.block_index_containing(id) {
            Some(idx) if self.blocks[idx].block.id == id => {
                if self.blocks[idx].block.rows.first().is_some_and(|r| r.group) {
                    self.toggle_group_at(idx)
                } else {
                    self.toggle_item_at(idx, id)
                }
            }
            Some(idx) => self.toggle_item_at(idx, id),
            None => false,
        }
    }

    /// Look a block up by its key (`group:<firstItemId>` or
    /// `item:<id>`). As a convenience a bare leader or member
    /// message id also resolves.
    pub(crate) fn block(&self, id: &str) -> Option<&Block> {
        // The block index keys every member id, leaders included,
        // so a bare leader id (exact raw block id) and any member
        // id both resolve in O(1); prefixed keys strip first.
        let stripped = id
            .strip_prefix("group:")
            .or_else(|| id.strip_prefix("item:"))
            .unwrap_or(id);
        let idx = self.block_index_containing(stripped)?;
        self.blocks.get(idx).map(|b| &b.block)
    }

    /// The `Message.id` of the leader of the block containing
    /// `item_id` (the item itself for a single block).
    pub(crate) fn leader(&self, item_id: &str) -> Option<&str> {
        if let Some(leader) = self.leaders.get(item_id) {
            return Some(leader);
        }
        // Prefixed keys resolve too: `item:<id>` names the member,
        // `group:<leader>` names the leader itself.
        let stripped = item_id
            .strip_prefix("group:")
            .or_else(|| item_id.strip_prefix("item:"))?;
        self.leaders.get(stripped).map(String::as_str)
    }

    /// All blocks in timeline order, for renderers that walk the
    /// work log directly instead of resolving per message.
    pub(crate) fn blocks(&self) -> impl Iterator<Item = &Block> {
        self.blocks.iter().map(|state| &state.block)
    }

    fn entry_index(&self, id: &str) -> Option<usize> {
        self.entry_positions.get(id).copied()
    }

    fn block_index_containing(&self, item_id: &str) -> Option<usize> {
        self.block_index.get(item_id).copied()
    }

    /// Whether a detail-only upsert can skip rebuilding its block:
    /// the exposed rows of a collapsed block carry no detail, so the
    /// change is invisible until the row opens. The exceptions are a
    /// single row gaining or losing expandability and a reasoning
    /// preview label (a collapsed single, or the latest active group
    /// member) that is flattened from the detail itself. Reads are
    /// by reference and never clone stored detail.
    fn collapsed_detail_only_skip(&self, old: &ItemState, new: &ItemState) -> bool {
        if old.detail == new.detail {
            return true;
        }
        let Some(idx) = self.block_index_containing(&old.id) else {
            return true;
        };
        let Some(state) = self.blocks.get(idx) else {
            return true;
        };
        let Some(header) = state.block.rows.first() else {
            return true;
        };
        if header.expanded {
            return false;
        }
        if header.group {
            if preview_dependent(old) {
                let latest_active = state
                    .members
                    .iter()
                    .rev()
                    .find(|id| self.items.get(*id).is_some_and(|m| is_active(m.status)));
                if latest_active.is_some_and(|id| id == &old.id) {
                    return false;
                }
            }
            true
        } else {
            old.expandable() == new.expandable() && !preview_dependent(old)
        }
    }

    fn expanded_group_members(&self, blocks: &[BlockState]) -> HashSet<String> {
        blocks
            .iter()
            .filter(|b| b.block.rows.first().is_some_and(|r| r.group && r.expanded))
            .flat_map(|b| b.members.iter().cloned())
            .collect()
    }

    fn expanded_group_members_in(&self, start: usize, end: usize) -> HashSet<String> {
        match self.blocks.get(start..end) {
            Some(slice) => self.expanded_group_members(slice),
            None => HashSet::new(),
        }
    }

    /// Block window `(start, end, end_at_order_end, start_at_begin)`
    /// an upsert at `pos` can affect: the containing block (or the
    /// neighbouring blocks around a break/new entry) plus one block
    /// on each side.
    fn window_around(&self, containing: Option<usize>, pos: usize) -> (usize, usize, bool, bool) {
        if let Some(cb) = containing {
            return (
                cb.saturating_sub(1),
                (cb + 2).min(self.blocks.len()),
                false,
                false,
            );
        }
        if self.blocks.is_empty() {
            return (0, 0, true, true);
        }
        if pos >= self.order.len() {
            // Append past the last entry: only the trailing block
            // can be affected.
            let last = self.blocks.len() - 1;
            return (last, self.blocks.len(), true, false);
        }
        // First block starting after `pos` (blocks are ordered by
        // their first member's entry position).
        let next = self.blocks.partition_point(|b| {
            b.members
                .first()
                .and_then(|m| self.entry_index(m))
                .is_some_and(|p| p <= pos)
        });
        match next {
            0 => (0, 1, false, true),
            n if n >= self.blocks.len() => (self.blocks.len() - 1, self.blocks.len(), true, false),
            n => (n - 1, (n + 1).min(self.blocks.len()), false, false),
        }
    }

    fn recompute_window(
        &mut self,
        start_block: usize,
        end_block: usize,
        start_entry: usize,
        end_entry: usize,
        inherited: &HashSet<String>,
    ) {
        let build = {
            let segment = &self.order[start_entry..end_entry];
            self.build_segment(segment, inherited)
        };
        let old_members: Vec<String> = self
            .blocks
            .get(start_block..end_block)
            .map(|slice| {
                slice
                    .iter()
                    .flat_map(|b| b.members.iter().cloned())
                    .collect()
            })
            .unwrap_or_default();
        for id in &old_members {
            self.leaders.remove(id);
            self.block_index.remove(id);
        }
        for state in &build.blocks {
            if let Some(leader) = state.members.first() {
                for member in &state.members {
                    self.leaders.insert(member.clone(), leader.clone());
                }
            }
        }
        for key in &build.expand_groups {
            self.expanded_groups.insert(key.clone());
        }
        for id in &build.expand_items {
            self.expanded_items.insert(id.clone());
        }
        let new_count = build.blocks.len();
        let _removed: Vec<BlockState> = self
            .blocks
            .splice(start_block..end_block, build.blocks)
            .collect();
        // Re-index the rebuilt window and remap the shifted tail.
        for (offset, state) in self
            .blocks
            .iter()
            .enumerate()
            .skip(start_block)
            .take(new_count)
        {
            for member in &state.members {
                self.block_index.insert(member.clone(), offset);
            }
        }
        for idx in (start_block + new_count)..self.blocks.len() {
            let members = self.blocks[idx].members.clone();
            for member in members {
                self.block_index.insert(member, idx);
            }
        }
    }

    fn apply_fold_migrations(&mut self, build: SegmentBuild) {
        let SegmentBuild {
            blocks,
            expand_groups,
            expand_items,
        } = build;
        for key in expand_groups {
            self.expanded_groups.insert(key);
        }
        for id in expand_items {
            self.expanded_items.insert(id);
        }
        self.blocks = blocks;
        self.block_index.clear();
        for (idx, state) in self.blocks.iter().enumerate() {
            if let Some(leader) = state.members.first() {
                for member in &state.members {
                    self.leaders.insert(member.clone(), leader.clone());
                    self.block_index.insert(member.clone(), idx);
                }
            }
        }
    }

    fn toggle_group_at(&mut self, idx: usize) -> bool {
        // Fold keys stay prefixed (`group:<leader>`) even though
        // `Block.id` is the bare leader.
        let key = match self.blocks.get(idx).and_then(|s| s.block.rows.first()) {
            Some(header) => header.key.clone(),
            None => return false,
        };
        if self.expanded_groups.contains(&key) {
            self.expanded_groups.remove(&key);
        } else {
            self.expanded_groups.insert(key);
        }
        self.rebuild_block_at(idx);
        true
    }

    fn toggle_item_at(&mut self, idx: usize, item_id: &str) -> bool {
        let expandable = match self.items.get(item_id) {
            Some(item) => item.expandable(),
            None => return false,
        };
        if !expandable {
            return false;
        }
        if self.expanded_items.contains(item_id) {
            self.expanded_items.remove(item_id);
        } else {
            self.expanded_items.insert(item_id.to_string());
        }
        self.rebuild_block_at(idx);
        true
    }

    fn rebuild_block_at(&mut self, idx: usize) {
        // Build from member references: cloning each `ItemState`
        // would copy every member's bounded detail on every status
        // upsert. Rows copy detail only for exposed expanded rows.
        let members: Vec<&ItemState> = match self.blocks.get(idx) {
            Some(state) => state
                .members
                .iter()
                .filter_map(|id| self.items.get(id))
                .collect(),
            None => return,
        };
        if members.is_empty() {
            return;
        }
        let inherited: HashSet<String> = HashSet::new();
        let mut sink_groups: Vec<String> = Vec::new();
        let mut sink_items: Vec<String> = Vec::new();
        let new_state = if members.len() == 1 {
            self.single_block(members[0], &inherited, &mut sink_items)
        } else {
            self.group_block(&members, &inherited, &mut sink_groups)
        };
        if let Some(state) = self.blocks.get_mut(idx) {
            state.block = new_state.block;
        }
    }

    fn build_segment(&self, entries: &[Entry], inherited: &HashSet<String>) -> SegmentBuild {
        let mut build = SegmentBuild {
            blocks: Vec::new(),
            expand_groups: Vec::new(),
            expand_items: Vec::new(),
        };
        let mut i = 0;
        while i < entries.len() {
            let Entry::Item(id) = &entries[i] else {
                i += 1;
                continue;
            };
            let Some(first) = self.items.get(id) else {
                i += 1;
                continue;
            };
            if is_separate_kind(first.kind) {
                build
                    .blocks
                    .push(self.single_block(first, inherited, &mut build.expand_items));
                i += 1;
                continue;
            }
            let mut members: Vec<&ItemState> = vec![first];
            let mut j = i + 1;
            while j < entries.len() {
                let Entry::Item(next_id) = &entries[j] else {
                    break;
                };
                let Some(next) = self.items.get(next_id) else {
                    break;
                };
                if is_separate_kind(next.kind)
                    || next.run_id != first.run_id
                    || next.attempt_id != first.attempt_id
                {
                    break;
                }
                members.push(next);
                j += 1;
            }
            if members.len() == 1 {
                build
                    .blocks
                    .push(self.single_block(first, inherited, &mut build.expand_items));
            } else {
                build
                    .blocks
                    .push(self.group_block(&members, inherited, &mut build.expand_groups));
            }
            i = j;
        }
        build
    }

    fn single_block(
        &self,
        item: &ItemState,
        inherited: &HashSet<String>,
        expand_items: &mut Vec<String>,
    ) -> BlockState {
        let was_inherited = inherited.contains(&item.id);
        if was_inherited && !self.expanded_items.contains(&item.id) {
            expand_items.push(item.id.clone());
        }
        let expanded = self.expanded_items.contains(&item.id) || was_inherited;
        let row = item_row(item, expanded, false);
        let height = row.height;
        BlockState {
            block: Block {
                // Bare leader id; the row key carries the prefix.
                id: item.id.clone(),
                rows: vec![row],
                height,
            },
            members: vec![item.id.clone()],
        }
    }

    fn group_block(
        &self,
        members: &[&ItemState],
        inherited: &HashSet<String>,
        expand_groups: &mut Vec<String>,
    ) -> BlockState {
        let leader = members.first().map(|m| m.id.clone()).unwrap_or_default();
        let key = format!("group:{leader}");
        let was_inherited = members.iter().any(|m| inherited.contains(&m.id));
        if was_inherited && !self.expanded_groups.contains(&key) {
            expand_groups.push(key.clone());
        }
        let expanded = self.expanded_groups.contains(&key) || was_inherited;

        let (label, kind, status) = match members.iter().rev().find(|m| is_active(m.status)) {
            Some(active) => (display_label(active), active.kind, active.status),
            None => (
                group_summary(members),
                group_summary_kind(members),
                derived_status(members),
            ),
        };
        let mut rows = vec![WorkRow {
            key: key.clone(),
            label,
            kind,
            status,
            expanded,
            expandable: true,
            group: true,
            nested: false,
            detail: String::new(),
            truncated: false,
            height: HEADER_HEIGHT_PT,
        }];
        if expanded {
            for member in members {
                rows.push(item_row(
                    member,
                    self.expanded_items.contains(&member.id),
                    true,
                ));
            }
        }
        let height = rows.iter().map(|r| r.height).sum();
        BlockState {
            block: Block {
                // Bare leader id; the header row key is
                // `group:<leader>`.
                id: leader,
                rows,
                height,
            },
            members: members.iter().map(|m| m.id.clone()).collect(),
        }
    }
}

fn item_row(item: &ItemState, expanded: bool, nested: bool) -> WorkRow {
    let expandable = item.expandable();
    let expanded = expanded && expandable;
    let detail = if expanded {
        item.detail.clone()
    } else {
        String::new()
    };
    let height = HEADER_HEIGHT_PT
        + if expanded && !detail.is_empty() {
            expanded_detail_height_pt(&detail, item.kind)
        } else {
            0
        };
    WorkRow {
        key: format!("item:{}", item.id),
        // An expanded reasoning row reads Thinking/Thought, like the
        // Electron entry row; collapsed rows keep the label/preview.
        label: if expanded && item.kind == ActivityKind::Reasoning {
            if is_active(item.status) {
                "Thinking".to_string()
            } else {
                "Thought".to_string()
            }
        } else {
            display_label(item)
        },
        kind: item.kind,
        status: item.status,
        expanded,
        expandable,
        group: false,
        nested,
        detail,
        truncated: item.truncated,
        height,
    }
}

/// Kinds that never join a tool group and always break one.
/// Delegate (a subagent card) stays standalone, like Notice.
fn is_separate_kind(kind: ActivityKind) -> bool {
    matches!(
        kind,
        ActivityKind::Approval
            | ActivityKind::Question
            | ActivityKind::Notice
            | ActivityKind::Error
            | ActivityKind::Todo
            | ActivityKind::Plan
            | ActivityKind::Compaction
            | ActivityKind::Delegate
    )
}

fn is_active(status: ActivityStatus) -> bool {
    matches!(
        status,
        ActivityStatus::Running | ActivityStatus::Pending | ActivityStatus::Waiting
    )
}

/// Grouping cannot change when separateness is unchanged and, for
/// groupable kinds, run/attempt are unchanged.
fn membership_stable(old: &ItemState, new: &ItemState) -> bool {
    is_separate_kind(old.kind) == is_separate_kind(new.kind)
        && (is_separate_kind(new.kind)
            || (old.run_id == new.run_id && old.attempt_id == new.attempt_id))
}

/// True when only the detail text may differ.
fn same_except_detail(old: &ItemState, new: &ItemState) -> bool {
    old.id == new.id
        && old.kind == new.kind
        && old.status == new.status
        && old.run_id == new.run_id
        && old.attempt_id == new.attempt_id
        && old.label == new.label
        && old.truncated == new.truncated
}

/// True when the display label is flattened from the detail, so a
/// detail change can move an exposed collapsed label.
fn preview_dependent(item: &ItemState) -> bool {
    item.kind == ActivityKind::Reasoning && item.label.trim().is_empty()
}

fn bound_detail(raw: &str, upstream_truncated: bool) -> (String, bool) {
    let mut chars = raw.chars();
    let bounded: String = chars.by_ref().take(MAX_DETAIL_CHARS).collect();
    if chars.next().is_some() {
        (bounded, true)
    } else {
        (bounded, upstream_truncated)
    }
}

fn display_label(item: &ItemState) -> String {
    if !item.label.trim().is_empty() {
        return item.label.clone();
    }
    if item.kind == ActivityKind::Reasoning {
        let preview = flattened_preview(&item.detail);
        if !preview.is_empty() {
            return preview;
        }
        return if is_active(item.status) {
            "Thinking".to_string()
        } else {
            "Thought".to_string()
        };
    }
    kind_fallback_label(item.kind).to_string()
}

fn flattened_preview(detail: &str) -> String {
    let flattened: String = detail.split_whitespace().collect::<Vec<_>>().join(" ");
    flattened.chars().take(FALLBACK_LABEL_MAX_CHARS).collect()
}

fn kind_fallback_label(kind: ActivityKind) -> &'static str {
    match kind {
        ActivityKind::Reasoning => "Thought",
        ActivityKind::Command => "Command",
        ActivityKind::Read => "Read",
        ActivityKind::Search => "Search",
        ActivityKind::Web => "Web search",
        ActivityKind::Edit => "Edit",
        ActivityKind::Mcp => "Mcp",
        ActivityKind::Tool => "Tool",
        ActivityKind::Delegate => "Delegate",
        ActivityKind::Plan => "Plan",
        ActivityKind::Todo => "Todo",
        ActivityKind::Approval => "Approval",
        ActivityKind::Question => "Question",
        ActivityKind::Notice => "Notice",
        ActivityKind::Error => "Error",
        ActivityKind::Compaction => "Compaction",
        ActivityKind::Other => "Other",
    }
}

/// Completed-group status follows the latest member only, matching
/// the Electron work-toggle row (its failure flag reads the latest
/// tool-like entry, not any failed entry). A latest Done therefore
/// clears an earlier failure, and a latest Failed, Cancelled, or
/// Interrupted member keeps a clear failed/stopped header status.
fn derived_status(members: &[&ItemState]) -> ActivityStatus {
    members
        .last()
        .map(|m| m.status)
        .unwrap_or(ActivityStatus::Idle)
}

fn group_summary_kind(members: &[&ItemState]) -> ActivityKind {
    match members.first() {
        Some(first) if members.iter().all(|m| m.kind == first.kind) => first.kind,
        _ => ActivityKind::Other,
    }
}

fn summary_priority(kind: ActivityKind) -> u32 {
    match kind {
        ActivityKind::Command | ActivityKind::Edit | ActivityKind::Delegate => 0,
        ActivityKind::Other => 2,
        _ => 1,
    }
}

/// Compact counts for a completed group, following the Electron
/// `summarizeToolGroup` shape: the two highest-priority action
/// kinds (shown in timeline order) plus an "other actions" tail.
/// Reasoning steps are excluded unless the group is all reasoning.
fn group_summary(members: &[&ItemState]) -> String {
    if members.iter().all(|m| m.kind == ActivityKind::Reasoning) {
        return if members.len() == 1 {
            "Thought".to_string()
        } else {
            format!("Thought (×{})", members.len())
        };
    }
    let tool_members: Vec<&ItemState> = members
        .iter()
        .copied()
        .filter(|m| m.kind != ActivityKind::Reasoning)
        .collect();

    let mut buckets: Vec<(ActivityKind, usize, usize)> = Vec::new();
    for (index, member) in tool_members.iter().enumerate() {
        match buckets.iter_mut().find(|(kind, _, _)| *kind == member.kind) {
            Some((_, _, count)) => *count += 1,
            None => buckets.push((member.kind, index, 1)),
        }
    }

    let mut ranked: Vec<(ActivityKind, usize, usize)> = buckets;
    ranked.sort_by_key(|(kind, first_index, _)| (summary_priority(*kind), *first_index));
    let mut selected: Vec<(ActivityKind, usize, usize)> = ranked.into_iter().take(2).collect();
    selected.sort_by_key(|(_, first_index, _)| *first_index);

    let mut labels: Vec<String> = selected
        .iter()
        .map(|(kind, _, count)| action_label(*kind, *count))
        .collect();
    let selected_count: usize = selected.iter().map(|(_, _, count)| count).sum();
    let remaining = tool_members.len().saturating_sub(selected_count);
    if remaining > 0 {
        labels.push(if remaining == 1 {
            format!("Performed {remaining} other action")
        } else {
            format!("Performed {remaining} other actions")
        });
    }
    join_clauses(&labels)
}

fn action_label(kind: ActivityKind, count: usize) -> String {
    let plural = |one: &str, many: String| if count == 1 { one.to_string() } else { many };
    match kind {
        ActivityKind::Reasoning => {
            if count == 1 {
                "Thought".to_string()
            } else {
                format!("Thought (×{count})")
            }
        }
        ActivityKind::Read => plural(&format!("Read {count} file"), format!("Read {count} files")),
        ActivityKind::Edit => plural(
            &format!("Changed {count} file"),
            format!("Changed {count} files"),
        ),
        ActivityKind::Command => plural(
            &format!("Ran {count} command"),
            format!("Ran {count} commands"),
        ),
        ActivityKind::Web => plural(
            &format!("Searched the web {count} time"),
            format!("Searched the web {count} times"),
        ),
        ActivityKind::Search => plural(
            &format!("Searched {count} time"),
            format!("Searched {count} times"),
        ),
        ActivityKind::Delegate => plural(
            &format!("Delegated {count} task"),
            format!("Delegated {count} tasks"),
        ),
        ActivityKind::Mcp | ActivityKind::Tool | ActivityKind::Other => {
            plural(&format!("Used {count} tool"), format!("Used {count} tools"))
        }
        other => plural(
            &format!("Used {count} tool"),
            format!("{} {count} times", kind_fallback_label(other)),
        ),
    }
}

fn join_clauses(labels: &[String]) -> String {
    match labels.len() {
        0 => String::new(),
        1 => labels[0].clone(),
        2 => format!("{} and {}", labels[0], lower_first(&labels[1])),
        _ => {
            // The first clause keeps its capital; later ones lower.
            let mut clauses: Vec<String> = labels
                .iter()
                .enumerate()
                .map(|(index, label)| {
                    if index == 0 {
                        label.clone()
                    } else {
                        lower_first(label)
                    }
                })
                .collect();
            let last = clauses.pop().unwrap_or_default();
            format!("{}, and {}", clauses.join(", "), last)
        }
    }
}

fn lower_first(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_lowercase().collect::<String>() + chars.as_str(),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Role;

    const DONE: ActivityStatus = ActivityStatus::Done;

    fn action(
        id: &str,
        kind: ActivityKind,
        status: ActivityStatus,
        run: Option<&str>,
        attempt: Option<&str>,
        label: &str,
        detail: &str,
    ) -> Message {
        Message::new(id, Role::Assistant, "").with_action(Activity {
            kind,
            status,
            run_id: run.map(str::to_string),
            attempt_id: attempt.map(str::to_string),
            label: label.to_string(),
            detail: detail.to_string(),
            truncated: false,
        })
    }

    fn prose(id: &str) -> Message {
        Message::new(id, Role::Assistant, "words")
    }

    fn tool(
        id: &str,
        kind: ActivityKind,
        status: ActivityStatus,
        run: Option<&str>,
        label: &str,
        detail: &str,
    ) -> Message {
        action(id, kind, status, run, None, label, detail)
    }

    fn blocks_of(log: &WorkLog) -> Vec<Block> {
        log.blocks().cloned().collect()
    }

    #[test]
    fn empty_and_prose_only_have_no_blocks() {
        let mut log = WorkLog::default();
        assert_eq!(log.block("item:a"), None);
        assert_eq!(log.leader("a"), None);
        assert!(!log.toggle("item:a"));
        log.rebuild(&[prose("p1"), prose("p2")]);
        assert!(blocks_of(&log).is_empty());
    }

    #[test]
    fn single_tool_is_direct_expandable() {
        let mut log = WorkLog::default();
        log.rebuild(&[tool(
            "a",
            ActivityKind::Read,
            DONE,
            Some("r1"),
            "Read src/main.rs",
            "file contents",
        )]);
        let blocks = blocks_of(&log);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].id, "a");
        assert_eq!(blocks[0].rows[0].key, "item:a");
        assert_eq!(blocks[0].height, HEADER_HEIGHT_PT);
        let row = &blocks[0].rows[0];
        assert_eq!(row.key, "item:a");
        assert_eq!(row.label, "Read src/main.rs");
        assert!(!row.group);
        assert!(!row.nested);
        assert!(row.expandable);
        assert!(!row.expanded);
        assert_eq!(row.detail, "");
        assert_eq!(log.leader("a"), Some("a"));
        assert!(log.block("item:a").is_some());

        assert!(log.toggle("item:a"));
        let row = &log.block("item:a").unwrap().rows[0];
        assert!(row.expanded);
        assert_eq!(row.detail, "file contents");
        // One detail line: strip 24 + pad 8 + line 18, no blank panel.
        assert_eq!(row.height, HEADER_HEIGHT_PT + 24 + 8 + 18);
        assert_eq!(
            log.block("item:a").unwrap().height,
            HEADER_HEIGHT_PT + 24 + 8 + 18
        );

        assert!(log.toggle("item:a"));
        let row = &log.block("item:a").unwrap().rows[0];
        assert!(!row.expanded);
        assert_eq!(row.detail, "");
        assert_eq!(row.height, HEADER_HEIGHT_PT);
        assert!(!log.toggle("item:missing"));
    }

    #[test]
    fn expanded_height_is_bounded_by_detail_lines() {
        // Short detail: no fixed-panel blank space.
        assert_eq!(
            expanded_detail_height_pt("one", ActivityKind::Command),
            24 + 8 + 18
        );
        assert_eq!(
            expanded_detail_height_pt("one\ntwo", ActivityKind::Command),
            24 + 8 + 2 * 18
        );
        // Reasoning box padding is 16, not 8.
        assert_eq!(
            expanded_detail_height_pt("one", ActivityKind::Reasoning),
            24 + 16 + 18
        );
        // Long detail caps at the web max-h-80 instead of growing.
        let long = "line\n".repeat(64);
        assert_eq!(
            expanded_detail_height_pt(&long, ActivityKind::Command),
            DETAIL_MAX_HEIGHT_PT
        );
    }

    #[test]
    fn verbatim_detail_lines_are_not_rewritten() {
        // Generated omission wording is owned by decode; a literal
        // detail line must survive verbatim (including in Copy).
        let mut log = WorkLog::default();
        log.rebuild(&[tool(
            "a",
            ActivityKind::Command,
            DONE,
            Some("r1"),
            "Ran ls",
            "ls\nOutput withheld by provider.\nFiles withheld by provider.\nExit code: 1",
        )]);
        assert!(log.toggle("item:a"));
        let row = &log.block("item:a").unwrap().rows[0];
        assert_eq!(
            row.detail,
            "ls\nOutput withheld by provider.\nFiles withheld by provider.\nExit code: 1"
        );
    }

    #[test]
    fn non_expandable_item_does_not_toggle() {
        let mut log = WorkLog::default();
        log.rebuild(&[tool(
            "a",
            ActivityKind::Tool,
            DONE,
            Some("r1"),
            "Did a thing",
            "  ",
        )]);
        assert!(!log.block("item:a").unwrap().rows[0].expandable);
        assert!(!log.toggle("item:a"));
        assert!(!log.block("item:a").unwrap().rows[0].expanded);
    }

    #[test]
    fn contiguous_same_run_actions_group_with_compact_counts() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool(
                "a",
                ActivityKind::Read,
                DONE,
                Some("r1"),
                "Read one.rs",
                "one",
            ),
            tool(
                "b",
                ActivityKind::Read,
                DONE,
                Some("r1"),
                "Read two.rs",
                "two",
            ),
            tool(
                "c",
                ActivityKind::Command,
                DONE,
                Some("r1"),
                "Ran ls",
                "listing",
            ),
        ]);
        let blocks = blocks_of(&log);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].id, "a");
        assert_eq!(blocks[0].rows[0].key, "group:a");
        assert_eq!(blocks[0].rows.len(), 1);
        assert_eq!(blocks[0].height, HEADER_HEIGHT_PT);
        let header = &blocks[0].rows[0];
        assert!(header.group);
        assert!(!header.nested);
        assert!(header.expandable);
        assert!(!header.expanded);
        assert_eq!(header.detail, "");
        assert_eq!(header.label, "Read 2 files and ran 1 command");
        assert_eq!(header.kind, ActivityKind::Other);
        assert_eq!(header.status, DONE);
        assert_eq!(log.leader("a"), Some("a"));
        assert_eq!(log.leader("b"), Some("a"));
        assert_eq!(log.leader("c"), Some("a"));
        assert!(log.block("group:a").is_some());
        assert!(log.block("a").is_some());
    }

    #[test]
    fn open_group_exposes_nested_rows() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool(
                "a",
                ActivityKind::Read,
                DONE,
                Some("r1"),
                "Read one.rs",
                "one",
            ),
            tool(
                "b",
                ActivityKind::Read,
                DONE,
                Some("r1"),
                "Read two.rs",
                "two",
            ),
            tool(
                "c",
                ActivityKind::Command,
                DONE,
                Some("r1"),
                "Ran ls",
                "listing",
            ),
        ]);
        assert!(log.toggle("group:a"));
        let block = log.block("group:a").unwrap();
        assert_eq!(block.rows.len(), 4);
        assert!(block.rows[0].expanded);
        let keys: Vec<&str> = block.rows[1..].iter().map(|r| r.key.as_str()).collect();
        assert_eq!(keys, vec!["item:a", "item:b", "item:c"]);
        assert!(block.rows[1..].iter().all(|r| r.nested && !r.group));
        assert!(block.rows[1..].iter().all(|r| r.detail.is_empty()));
        assert_eq!(block.height, 4 * HEADER_HEIGHT_PT);

        assert!(log.toggle("item:b"));
        let block = log.block("group:a").unwrap();
        assert!(block.rows[2].expanded);
        assert_eq!(block.rows[2].detail, "two");
        assert_eq!(
            block.height,
            HEADER_HEIGHT_PT
                + HEADER_HEIGHT_PT
                + (HEADER_HEIGHT_PT + 24 + 8 + 18)
                + HEADER_HEIGHT_PT
        );
        // Collapsing the nested row hides the detail again.
        assert!(log.toggle("item:b"));
        assert_eq!(log.block("group:a").unwrap().rows[2].detail, "");
    }

    #[test]
    fn runs_attempts_and_prose_separate_groups() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("a1", ActivityKind::Read, DONE, Some("r1"), "Read a", "a"),
            action(
                "b1",
                ActivityKind::Read,
                DONE,
                Some("r1"),
                Some("att2"),
                "Read b",
                "b",
            ),
            tool("c1", ActivityKind::Read, DONE, Some("r2"), "Read c", "c"),
            prose("p"),
            tool("d1", ActivityKind::Read, DONE, Some("r2"), "Read d", "d"),
            tool("d2", ActivityKind::Read, DONE, Some("r2"), "Read e", "e"),
        ]);
        let blocks = blocks_of(&log);
        let ids: Vec<&str> = blocks.iter().map(|b| b.id.as_str()).collect();
        assert_eq!(ids, vec!["a1", "b1", "c1", "d1"]);
        assert_eq!(log.leader("d2"), Some("d1"));
        assert_eq!(log.leader("c1"), Some("c1"));
    }

    #[test]
    fn separated_kinds_never_group() {
        let r = Some("r1");
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("a", ActivityKind::Read, DONE, r, "Read a", "a"),
            tool("n1", ActivityKind::Notice, DONE, r, "Heads up", "n"),
            tool("b", ActivityKind::Read, DONE, r, "Read b", "b"),
            tool(
                "ap",
                ActivityKind::Approval,
                ActivityStatus::Pending,
                r,
                "Approve?",
                "x",
            ),
            tool(
                "q",
                ActivityKind::Question,
                ActivityStatus::Waiting,
                r,
                "Which?",
                "x",
            ),
            tool(
                "e1",
                ActivityKind::Error,
                ActivityStatus::Failed,
                r,
                "Boom",
                "x",
            ),
            tool("t1", ActivityKind::Todo, DONE, r, "Todo", "x"),
            tool("p1", ActivityKind::Plan, DONE, r, "Plan", "x"),
            tool("cp", ActivityKind::Compaction, DONE, r, "Compacted", "x"),
            tool("c", ActivityKind::Read, DONE, r, "Read c", "c"),
            tool("d", ActivityKind::Read, DONE, r, "Read d", "d"),
        ]);
        let blocks = blocks_of(&log);
        let ids: Vec<&str> = blocks.iter().map(|b| b.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["a", "n1", "b", "ap", "q", "e1", "t1", "p1", "cp", "c"]
        );
        assert_eq!(log.leader("ap"), Some("ap"));
        assert_eq!(log.leader("d"), Some("c"));
        let approval = &blocks[3].rows[0];
        assert_eq!(approval.label, "Approve?");
        assert_eq!(approval.status, ActivityStatus::Pending);
    }

    #[test]
    fn live_summary_shows_latest_active_until_status_changes() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("a", ActivityKind::Read, DONE, Some("r1"), "Read a.rs", "a"),
            tool(
                "b",
                ActivityKind::Command,
                ActivityStatus::Running,
                Some("r1"),
                "Running ls",
                "x",
            ),
            tool(
                "c",
                ActivityKind::Edit,
                ActivityStatus::Running,
                Some("r1"),
                "Editing b.rs",
                "y",
            ),
        ]);
        let header = &log.block("group:a").unwrap().rows[0];
        assert_eq!(header.label, "Editing b.rs");
        assert_eq!(header.kind, ActivityKind::Edit);
        assert_eq!(header.status, ActivityStatus::Running);

        // Status-only upsert: c finishes, b is now the latest active.
        // Membership and the group key must not move.
        log.upsert(&tool(
            "c",
            ActivityKind::Edit,
            DONE,
            Some("r1"),
            "Edited b.rs",
            "diff",
        ));
        let blocks = blocks_of(&log);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].id, "a");
        assert_eq!(blocks[0].rows[0].key, "group:a");
        assert_eq!(blocks[0].rows[0].label, "Running ls");
        assert_eq!(blocks[0].rows[0].status, ActivityStatus::Running);
        assert_eq!(log.leader("c"), Some("a"));

        // Everything done: compact counts take over again.
        log.upsert(&tool(
            "b",
            ActivityKind::Command,
            DONE,
            Some("r1"),
            "Ran ls",
            "listing",
        ));
        let header = &log.block("group:a").unwrap().rows[0];
        assert_eq!(
            header.label,
            "Ran 1 command, changed 1 file, and performed 1 other action"
        );
        assert_eq!(header.status, DONE);
    }

    #[test]
    fn status_only_upsert_preserves_folds_and_other_blocks() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("x", ActivityKind::Tool, DONE, Some("r0"), "Solo", "x"),
            tool("a", ActivityKind::Read, DONE, Some("r1"), "Read a", "a"),
            tool(
                "b",
                ActivityKind::Read,
                ActivityStatus::Running,
                Some("r1"),
                "Reading b",
                "b",
            ),
        ]);
        let solo_before = log.block("item:x").unwrap().clone();
        assert!(log.toggle("group:a"));
        assert!(log.toggle("item:b"));

        log.upsert(&tool(
            "b",
            ActivityKind::Read,
            ActivityStatus::Failed,
            Some("r1"),
            "Read b (failed)",
            "b",
        ));
        assert_eq!(log.block("item:x").unwrap(), &solo_before);
        let block = log.block("group:a").unwrap();
        assert!(block.rows[0].expanded);
        assert_eq!(block.rows[0].status, ActivityStatus::Failed);
        assert!(block.rows[2].expanded);
        assert_eq!(block.rows[2].status, ActivityStatus::Failed);
        assert_eq!(block.rows[2].detail, "b");
    }

    #[test]
    fn compact_summary_priority_and_other_tail() {
        let r = Some("r1");
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("o1", ActivityKind::Other, DONE, r, "Other", ""),
            tool("e1", ActivityKind::Edit, DONE, r, "Edit", ""),
            tool("t1", ActivityKind::Tool, DONE, r, "Tool", ""),
            tool("t2", ActivityKind::Tool, DONE, r, "Tool", ""),
            tool("rd1", ActivityKind::Read, DONE, r, "Read", ""),
            tool("rd2", ActivityKind::Read, DONE, r, "Read", ""),
            tool("rd3", ActivityKind::Read, DONE, r, "Read", ""),
            tool("cmd", ActivityKind::Command, DONE, r, "Run", ""),
        ]);
        let header = &log.block("group:o1").unwrap().rows[0];
        assert_eq!(
            header.label,
            "Changed 1 file, ran 1 command, and performed 6 other actions"
        );
    }

    #[test]
    fn reasoning_single_and_group() {
        let mut log = WorkLog::default();
        log.rebuild(&[tool(
            "th",
            ActivityKind::Reasoning,
            ActivityStatus::Running,
            Some("r1"),
            "Thinking",
            "weighing the options",
        )]);
        let row = &log.block("item:th").unwrap().rows[0];
        assert_eq!(row.label, "Thinking");
        assert!(row.expandable);
        assert!(log.toggle("item:th"));
        assert_eq!(
            log.block("item:th").unwrap().rows[0].detail,
            "weighing the options"
        );

        log.reset();
        log.rebuild(&[
            tool(
                "t1",
                ActivityKind::Reasoning,
                DONE,
                Some("r1"),
                "Thought",
                "first",
            ),
            tool(
                "t2",
                ActivityKind::Reasoning,
                DONE,
                Some("r1"),
                "Thought",
                "second",
            ),
        ]);
        let header = &log.block("group:t1").unwrap().rows[0];
        assert_eq!(header.label, "Thought (×2)");
        assert_eq!(header.kind, ActivityKind::Reasoning);
    }

    #[test]
    fn folds_survive_rebuild_and_prepend_until_reset() {
        let base = vec![
            tool("a", ActivityKind::Read, DONE, Some("r1"), "Read a", "a"),
            tool("b", ActivityKind::Read, DONE, Some("r1"), "Read b", "b"),
        ];
        let mut log = WorkLog::default();
        log.rebuild(&base);
        assert!(log.toggle("group:a"));
        assert!(log.toggle("item:b"));

        // Same-thread rebuild with older history prepended (a
        // different run, so the group leader is unchanged).
        let mut prepended = vec![
            prose("old-p"),
            tool("old", ActivityKind::Tool, DONE, Some("r0"), "Old solo", "o"),
        ];
        prepended.extend(base.iter().cloned());
        log.rebuild(&prepended);
        let block = log.block("group:a").unwrap();
        assert!(block.rows[0].expanded);
        assert!(block.rows[2].expanded);
        assert_eq!(block.rows[2].detail, "b");

        log.reset();
        assert!(blocks_of(&log).is_empty());
        log.rebuild(&base);
        let header = &log.block("group:a").unwrap().rows[0];
        assert!(!header.expanded);
    }

    #[test]
    fn prepend_into_group_migrates_fold_to_new_key() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("b", ActivityKind::Read, DONE, Some("r1"), "Read b", "b"),
            tool("c", ActivityKind::Read, DONE, Some("r1"), "Read c", "c"),
        ]);
        assert!(log.toggle("group:b"));

        log.rebuild(&[
            tool("a", ActivityKind::Read, DONE, Some("r1"), "Read a", "a"),
            tool("b", ActivityKind::Read, DONE, Some("r1"), "Read b", "b"),
            tool("c", ActivityKind::Read, DONE, Some("r1"), "Read c", "c"),
        ]);
        let block = log.block("group:a").unwrap();
        assert!(block.rows[0].expanded);
        assert_eq!(block.rows.len(), 4);
        assert_eq!(log.leader("c"), Some("a"));
    }

    #[test]
    fn upsert_appends_to_trailing_group_only() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("x", ActivityKind::Tool, DONE, Some("r0"), "Solo", "x"),
            tool("a", ActivityKind::Read, DONE, Some("r1"), "Read a", "a"),
            tool("b", ActivityKind::Read, DONE, Some("r1"), "Read b", "b"),
        ]);
        let solo_before = log.block("item:x").unwrap().clone();
        assert!(log.toggle("group:a"));
        log.upsert(&tool(
            "c",
            ActivityKind::Read,
            DONE,
            Some("r1"),
            "Read c",
            "c",
        ));
        assert_eq!(log.block("item:x").unwrap(), &solo_before);
        let block = log.block("group:a").unwrap();
        assert_eq!(block.rows.len(), 4);
        assert_eq!(block.rows[3].key, "item:c");
        assert_eq!(log.leader("c"), Some("a"));
    }

    #[test]
    fn upsert_without_action_splits_group() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("a", ActivityKind::Read, DONE, Some("r1"), "Read a", "a"),
            tool("b", ActivityKind::Read, DONE, Some("r1"), "Read b", "b"),
            tool("c", ActivityKind::Read, DONE, Some("r1"), "Read c", "c"),
        ]);
        assert_eq!(blocks_of(&log).len(), 1);
        log.upsert(&prose("b"));
        let ids: Vec<String> = log.blocks().map(|b| b.id.clone()).collect();
        assert_eq!(ids, vec!["a".to_string(), "c".to_string()]);
        assert_eq!(log.leader("b"), None);
        assert_eq!(log.leader("c"), Some("c"));
    }

    #[test]
    fn upsert_separating_a_member_splits_it_out() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("a", ActivityKind::Read, DONE, Some("r1"), "Read a", "a"),
            tool("b", ActivityKind::Read, DONE, Some("r1"), "Read b", "b"),
        ]);
        log.upsert(&tool(
            "b",
            ActivityKind::Notice,
            DONE,
            Some("r1"),
            "Now a notice",
            "b",
        ));
        let ids: Vec<String> = log.blocks().map(|b| b.id.clone()).collect();
        assert_eq!(ids, vec!["a".to_string(), "b".to_string()]);
    }

    #[test]
    fn detail_is_bounded_and_truncation_flagged() {
        let long = "x".repeat(MAX_DETAIL_CHARS + 10);
        let truncated_msg = tool(
            "a",
            ActivityKind::Command,
            DONE,
            Some("r1"),
            "Ran big",
            &long,
        );
        let mut log = WorkLog::default();
        log.rebuild(std::slice::from_ref(&truncated_msg));
        let row = &log.block("item:a").unwrap().rows[0];
        assert!(row.truncated);
        assert!(row.expandable);
        assert_eq!(row.detail, "");
        assert!(log.toggle("item:a"));
        let row = &log.block("item:a").unwrap().rows[0];
        assert_eq!(row.detail.chars().count(), MAX_DETAIL_CHARS);
        assert!(row.truncated);
        assert_eq!(row.height, HEADER_HEIGHT_PT + 24 + 8 + 18);

        // An upstream-truncated short detail keeps its flag.
        let short = Message::new("s", Role::Assistant, "").with_action(Activity {
            kind: ActivityKind::Tool,
            status: DONE,
            run_id: Some("r1".to_string()),
            attempt_id: None,
            label: "Short".to_string(),
            detail: "part".to_string(),
            truncated: true,
        });
        let mut log2 = WorkLog::default();
        log2.rebuild(&[short]);
        assert!(log2.toggle("item:s"));
        let row = &log2.block("item:s").unwrap().rows[0];
        assert_eq!(row.detail, "part");
        assert!(row.truncated);
    }

    #[test]
    fn group_header_failure_status_wins_when_idle() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("a", ActivityKind::Read, DONE, Some("r1"), "Read a", "a"),
            tool(
                "b",
                ActivityKind::Read,
                ActivityStatus::Failed,
                Some("r1"),
                "Read b",
                "b",
            ),
        ]);
        let header = &log.block("group:a").unwrap().rows[0];
        assert_eq!(header.status, ActivityStatus::Failed);
        assert_eq!(header.kind, ActivityKind::Read);
        assert_eq!(header.label, "Read 2 files");
    }

    #[test]
    fn delegate_standalone_breaks_groups_and_survives_status_upsert() {
        let r = Some("r1");
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("a", ActivityKind::Read, DONE, r, "Read a", "a"),
            tool(
                "d1",
                ActivityKind::Delegate,
                ActivityStatus::Waiting,
                r,
                "Delegated review",
                "child running",
            ),
            tool(
                "d2",
                ActivityKind::Delegate,
                ActivityStatus::Waiting,
                r,
                "Delegated second",
                "child two",
            ),
            tool("b", ActivityKind::Read, DONE, r, "Read b", "b"),
            tool("c", ActivityKind::Read, DONE, r, "Read c", "c"),
        ]);
        let ids: Vec<&str> = log.blocks().map(|b| b.id.as_str()).collect();
        assert_eq!(ids, vec!["a", "d1", "d2", "b"]);
        assert_eq!(log.leader("d1"), Some("d1"));
        assert_eq!(log.leader("d2"), Some("d2"));
        assert_eq!(log.leader("c"), Some("b"));
        let row = &log.block("item:d1").unwrap().rows[0];
        assert_eq!(row.kind, ActivityKind::Delegate);
        assert_eq!(row.status, ActivityStatus::Waiting);
        assert_eq!(row.label, "Delegated review");
        assert!(!row.group);
        assert!(!log.toggle("group:d1"));
        assert!(log.toggle("item:d1"));
        assert_eq!(
            log.block("item:d1").unwrap().rows[0].detail,
            "child running"
        );

        // Status-only upsert: still standalone, same membership.
        log.upsert(&tool(
            "d1",
            ActivityKind::Delegate,
            DONE,
            r,
            "Delegated review done",
            "child done",
        ));
        let ids: Vec<&str> = log.blocks().map(|b| b.id.as_str()).collect();
        assert_eq!(ids, vec!["a", "d1", "d2", "b"]);
        assert_eq!(log.leader("d1"), Some("d1"));
        let row = &log.block("item:d1").unwrap().rows[0];
        assert_eq!(row.status, DONE);
        assert_eq!(row.detail, "child done");
    }

    #[test]
    fn completed_group_status_follows_latest_member() {
        use ActivityStatus::{Cancelled, Failed, Interrupted};
        let cases: &[(&[ActivityStatus], ActivityStatus)] = &[
            (&[Failed, DONE], DONE),
            (&[DONE, Failed], Failed),
            (&[DONE, Cancelled], Cancelled),
            (&[Failed, Interrupted], Interrupted),
            (&[Cancelled, DONE], DONE),
            (&[DONE, DONE], DONE),
        ];
        for (statuses, expected) in cases {
            let messages: Vec<Message> = statuses
                .iter()
                .enumerate()
                .map(|(i, status)| {
                    tool(
                        &format!("m{i}"),
                        ActivityKind::Read,
                        *status,
                        Some("r1"),
                        "Read",
                        "d",
                    )
                })
                .collect();
            let mut log = WorkLog::default();
            log.rebuild(&messages);
            let header = &log.block("group:m0").unwrap().rows[0];
            assert_eq!(header.status, *expected, "statuses: {statuses:?}");
            assert_eq!(header.label, "Read 2 files");
        }
    }

    #[test]
    fn expanded_reasoning_row_reads_thinking_or_thought() {
        let mut log = WorkLog::default();
        log.rebuild(&[tool(
            "th",
            ActivityKind::Reasoning,
            DONE,
            Some("r1"),
            "",
            "weighing  the\n options",
        )]);
        let row = &log.block("item:th").unwrap().rows[0];
        assert_eq!(row.label, "weighing the options");
        assert!(log.toggle("item:th"));
        let row = &log.block("item:th").unwrap().rows[0];
        assert_eq!(row.label, "Thought");
        assert_eq!(row.detail, "weighing  the\n options");
        assert!(log.toggle("item:th"));
        assert_eq!(
            log.block("item:th").unwrap().rows[0].label,
            "weighing the options"
        );

        log.reset();
        log.rebuild(&[tool(
            "th",
            ActivityKind::Reasoning,
            ActivityStatus::Running,
            Some("r1"),
            "",
            "still thinking",
        )]);
        assert!(log.toggle("item:th"));
        assert_eq!(log.block("item:th").unwrap().rows[0].label, "Thinking");

        // Nested reasoning inside an open group follows the same rule.
        log.reset();
        log.rebuild(&[
            tool(
                "t",
                ActivityKind::Reasoning,
                DONE,
                Some("r1"),
                "",
                "first thought preview",
            ),
            tool("a", ActivityKind::Read, DONE, Some("r1"), "Read a", "a"),
        ]);
        assert!(log.toggle("group:t"));
        let block = log.block("group:t").unwrap();
        assert_eq!(block.rows[1].label, "first thought preview");
        assert!(log.toggle("item:t"));
        let row = &log.block("group:t").unwrap().rows[1];
        assert_eq!(row.label, "Thought");
        assert_eq!(row.detail, "first thought preview");
    }

    #[test]
    fn detail_only_upsert_when_collapsed_is_stored_not_shown() {
        let r = Some("r1");
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("a", ActivityKind::Read, DONE, r, "Read a", "one"),
            tool("b", ActivityKind::Read, DONE, r, "Read b", "two"),
        ]);
        let before = log.block("group:a").unwrap().clone();
        log.upsert(&tool(
            "b",
            ActivityKind::Read,
            DONE,
            r,
            "Read b",
            "two updated",
        ));
        assert_eq!(log.block("group:a").unwrap(), &before);
        assert!(log.toggle("group:a"));
        assert!(log.toggle("item:b"));
        assert_eq!(log.block("group:a").unwrap().rows[2].detail, "two updated");

        // An expanded row does take the new detail immediately.
        log.upsert(&tool(
            "b",
            ActivityKind::Read,
            DONE,
            r,
            "Read b",
            "two again",
        ));
        let block = log.block("group:a").unwrap();
        assert!(block.rows[0].expanded);
        assert_eq!(block.rows[2].detail, "two again");
        assert_eq!(block.rows[0].label, "Read 2 files");

        log.reset();
        log.rebuild(&[tool(
            "solo",
            ActivityKind::Tool,
            DONE,
            r,
            "Solo",
            "old detail",
        )]);
        let before = log.block("item:solo").unwrap().clone();
        log.upsert(&tool(
            "solo",
            ActivityKind::Tool,
            DONE,
            r,
            "Solo",
            "new detail",
        ));
        assert_eq!(log.block("item:solo").unwrap(), &before);
        assert!(log.toggle("item:solo"));
        assert_eq!(log.block("item:solo").unwrap().rows[0].detail, "new detail");
    }

    #[test]
    fn detail_only_upsert_still_moves_reasoning_preview_header() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("a", ActivityKind::Read, DONE, Some("r1"), "Read a", "a"),
            tool(
                "t",
                ActivityKind::Reasoning,
                ActivityStatus::Running,
                Some("r1"),
                "",
                "first words here",
            ),
        ]);
        let header = &log.block("group:a").unwrap().rows[0];
        assert_eq!(header.label, "first words here");
        assert_eq!(header.status, ActivityStatus::Running);

        log.upsert(&tool(
            "t",
            ActivityKind::Reasoning,
            ActivityStatus::Running,
            Some("r1"),
            "",
            "second words here",
        ));
        let header = &log.block("group:a").unwrap().rows[0];
        assert_eq!(header.label, "second words here");
        assert_eq!(log.leader("t"), Some("a"));
        assert!(log.toggle("group:a"));
        assert!(log.toggle("item:t"));
        let row = &log.block("group:a").unwrap().rows[2];
        assert_eq!(row.label, "Thinking");
        assert_eq!(row.detail, "second words here");
    }

    #[test]
    fn bare_leader_ids_and_group_key_fallbacks_resolve() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("a", ActivityKind::Read, DONE, Some("r1"), "Read a", "a"),
            tool("b", ActivityKind::Read, DONE, Some("r1"), "Read b", "b"),
        ]);
        // Block.id is the bare leader; the header row key is prefixed.
        let block = log.block("a").unwrap();
        assert_eq!(block.id, "a");
        assert_eq!(block.rows[0].key, "group:a");
        // Member and prefixed lookups land on the same block.
        assert_eq!(log.block("b").unwrap().id, "a");
        assert_eq!(log.block("group:a").unwrap().id, "a");
        assert_eq!(log.block("item:b").unwrap().id, "a");
        // Leader resolution accepts prefixed keys too.
        assert_eq!(log.leader("group:a"), Some("a"));
        assert_eq!(log.leader("item:b"), Some("a"));
        assert_eq!(log.leader("b"), Some("a"));

        // Toggling the bare leader toggles the group header.
        assert!(log.toggle("a"));
        assert!(log.block("a").unwrap().rows[0].expanded);
        assert!(log.toggle("group:a"));
        assert!(!log.block("a").unwrap().rows[0].expanded);
        // A group key for a single block does not toggle it.
        let mut solo = WorkLog::default();
        solo.rebuild(&[tool("s", ActivityKind::Tool, DONE, Some("r1"), "Solo", "x")]);
        assert!(!solo.toggle("group:s"));
        assert!(solo.toggle("s"));
        assert!(solo.block("s").unwrap().rows[0].expanded);
    }

    #[test]
    fn known_prose_upsert_is_a_noop() {
        let mut log = WorkLog::default();
        log.rebuild(&[
            tool("a", ActivityKind::Read, DONE, Some("r1"), "Read a", "a"),
            prose("p"),
            tool("b", ActivityKind::Read, DONE, Some("r1"), "Read b", "b"),
        ]);
        let before = blocks_of(&log);
        assert_eq!(before.len(), 2);
        // Re-sending the known prose message (streaming tokens)
        // must not rebuild or regroup anything.
        log.upsert(&prose("p"));
        log.upsert(&Message::new("p", Role::Assistant, "more words"));
        assert_eq!(blocks_of(&log), before);
        assert_eq!(log.leader("a"), Some("a"));
        assert_eq!(log.leader("b"), Some("b"));
    }
}

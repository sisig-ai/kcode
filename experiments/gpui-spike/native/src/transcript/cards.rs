//! Work-log card rows painted over the native transcript scroll view.
//!
//! [`row`] renders one [`WorkRow`] at its exact [`WorkRow::height`]:
//! a flat 26 pt single-line header (24 pt icon slot, 6 pt gaps, 14 pt
//! secondary label, ellipsis when it overflows) plus, only when the
//! row is expanded with detail, a bounded inspector below it whose
//! height is model-owned (`worklog::expanded_detail_height_pt`).
//! The parent (`super::Transcript`) places only the visible rows
//! at their absolute offsets after the native view, so off-screen
//! rows cost nothing and unaffected rows are never re-laid-out here.
//!
//! Each visible row is a [`WorkCard`] entity holding just its
//! [`WorkRow`] model, the current palette, and a weak handle to
//! the transcript for click routing. The parent embeds it with
//! `Entity::cached` at a definite width/height (see gpui 0.3
//! `view.rs`): the cached subtree is laid out from that style
//! and is typically reused while the row model and palette are
//! unchanged, because the card is then not notified. That is
//! not a no-repaint guarantee: an unchanged row can still
//! repaint when GPUI repaints it after it moves, and a changed
//! row (model or palette) repaints as it refreshes. Fold state
//! stays in the parent's `WorkLog`; the parent keeps at most
//! one card per visible row key.
//!
//! The header blocks the mouse except for scrolling
//! (`.block_mouse_except_scroll()`): clicks toggle the row through
//! [`Transcript::toggle_work`], wheel scrolling passes through to
//! the native `NSScrollView` beneath, and the inspector's own
//! scroll area keeps its wheel events. Running rows are static —
//! a fixed accent dot, no animation, no timer.

mod icons;

use super::worklog::{WorkRow, DETAIL_COPY_STRIP_PT, DETAIL_LINE_HEIGHT_PT};
use super::Transcript;
use crate::model::{ActivityKind, ActivityStatus};
use gpui::{
    div, prelude::*, px, rgb, AnyElement, ClipboardItem, Context, FontWeight, IntoElement,
    MouseButton, ParentElement, Render, Styled, WeakEntity, Window,
};
use kcode_composer::Palette;

/// Header height in logical points; every row starts with it.
const HEADER_H: f32 = 26.;
/// Icon slot width at the start of the header line.
const ICON_SLOT_W: f32 = 24.;
/// Gap between icon slot, label, and trailing marks.
const HEADER_GAP: f32 = 6.;
/// Header label size (Electron `text-sm` secondary label).
const LABEL_SIZE: f32 = 14.;
/// Extra indent for rows nested inside an open group.
const NESTED_INDENT: f32 = 24.;
/// Inspector panel indent from the row start (Electron `ms-7`).
const INSPECTOR_INDENT: f32 = 28.;
/// Copy-strip height inside the inspector; owned by the work-log
/// height model so rendered and logical heights cannot drift.
const COPY_STRIP_H: f32 = DETAIL_COPY_STRIP_PT as f32;
/// Inspector detail text size (web mono `text-2xs`, 11 pt).
const DETAIL_SIZE: f32 = 11.;
/// Reasoning detail text size (plain text, not mono).
const REASONING_SIZE: f32 = 12.;
/// Detail line height; owned by the work-log height model.
const DETAIL_LINE_H: f32 = DETAIL_LINE_HEIGHT_PT as f32;
/// Monospace family for code/tool detail (Electron `font-mono`).
const MONO: &str = "Menlo";

/// One visible work-log row as a GPUI entity, so the parent can
/// embed it with `Entity::cached` (definite width/height style)
/// and reuse its subtree until this card is notified. Holds
/// only the row model, the palette it was rendered with, and a
/// weak transcript handle for click routing; fold state itself
/// lives in the transcript's `WorkLog`.
pub(crate) struct WorkCard {
    row: WorkRow,
    palette: Palette,
    transcript: WeakEntity<Transcript>,
}

impl WorkCard {
    pub(crate) fn new(row: WorkRow, palette: Palette, transcript: WeakEntity<Transcript>) -> Self {
        Self {
            row,
            palette,
            transcript,
        }
    }

    /// Whether this card already shows `row` under `palette`.
    pub(crate) fn matches(&self, row: &WorkRow, palette: Palette) -> bool {
        self.row == *row && self.palette == palette
    }

    /// Adopt a new model/palette, notifying observers only on an
    /// actual change so an unchanged card keeps its cached tree.
    pub(crate) fn set_model(&mut self, row: WorkRow, palette: Palette, cx: &mut Context<Self>) {
        if self.row != row || self.palette != palette {
            self.row = row;
            self.palette = palette;
            cx.notify();
        }
    }
}

impl Render for WorkCard {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        row(&self.row, self.palette, &self.transcript, cx)
    }
}

/// Definite height in points for one row (header minimum applies).
pub(crate) fn row_height_px(row: &WorkRow) -> f32 {
    row.height.max(HEADER_H as u32) as f32
}

/// Render one work-log row at `row.height` points. The parent
/// places the returned element at the row's absolute offset
/// after the native view (or in the fallback column); this
/// function owns only the row's own layout. Clicks route to the
/// transcript through `transcript` (the owning card's handle).
pub fn row(
    row: &WorkRow,
    palette: Palette,
    transcript: &WeakEntity<Transcript>,
    cx: &mut Context<WorkCard>,
) -> AnyElement {
    let total_h = row_height_px(row);
    let show_inspector = row.expanded && !row.detail.trim().is_empty();
    let nested = if row.nested { NESTED_INDENT } else { 0. };

    let mut root = div()
        .w_full()
        .min_w(px(0.))
        .h(px(total_h))
        .flex()
        .flex_col()
        .min_h(px(0.));
    root = root.child(header(row, palette, transcript, cx, nested));
    if show_inspector {
        // The inspector fills exactly the height the work-log
        // model leaves after the 26 pt header.
        debug_assert!(total_h > HEADER_H);
        root = root.child(inspector(row, palette, cx, nested, total_h - HEADER_H));
    }
    root.into_any_element()
}

/// Whether the row is still live (static cue only, never animated).
fn is_live(status: ActivityStatus) -> bool {
    matches!(
        status,
        ActivityStatus::Running | ActivityStatus::Pending | ActivityStatus::Waiting
    )
}

/// Static live cue color: a fixed accent dot while live, none
/// otherwise. Kept as a helper so the running-state cue has a
/// testable contract (PK013 live status must not regress).
fn live_cue_color(row: &WorkRow, palette: Palette) -> Option<u32> {
    if is_live(row.status) {
        Some(palette.indigo)
    } else {
        None
    }
}

/// Tool-like kinds whose web heading is the secondary label
/// (`text-secondary-label`: tool/thinking/error tones, commands,
/// and requests in `TimelineWorkEntryRow`).
fn is_tool_like(kind: ActivityKind) -> bool {
    matches!(
        kind,
        ActivityKind::Reasoning
            | ActivityKind::Command
            | ActivityKind::Read
            | ActivityKind::Search
            | ActivityKind::Web
            | ActivityKind::Edit
            | ActivityKind::Mcp
            | ActivityKind::Tool
            | ActivityKind::Delegate
            | ActivityKind::Approval
            | ActivityKind::Question
            | ActivityKind::Error
    )
}

/// Header label color: errors in the error tone; tool-like rows in
/// the secondary slate at any status (live included, matching the
/// web heading class); the rest in foreground (web
/// `text-foreground/80`, approximated by the full foreground tone).
fn label_color(row: &WorkRow, palette: Palette) -> u32 {
    if row.kind == ActivityKind::Error {
        palette.error_text
    } else if is_tool_like(row.kind) {
        palette.slate
    } else {
        palette.navy
    }
}

/// Icon glyph color: failures and errors in the error tone, the
/// rest in the muted secondary slate (web `text-icon-muted`).
fn icon_color(row: &WorkRow, palette: Palette) -> u32 {
    if row.kind == ActivityKind::Error || row.status == ActivityStatus::Failed {
        palette.error_text
    } else {
        palette.slate
    }
}

/// Short kind name for the inspector strip and empty-label fallback.
fn kind_label(kind: ActivityKind) -> &'static str {
    match kind {
        ActivityKind::Reasoning => "Reasoning",
        ActivityKind::Command => "Command",
        ActivityKind::Read => "Read",
        ActivityKind::Search => "Search",
        ActivityKind::Web => "Web",
        ActivityKind::Edit => "Edit",
        ActivityKind::Mcp => "MCP",
        ActivityKind::Tool => "Tool",
        ActivityKind::Delegate => "Delegate",
        ActivityKind::Plan => "Plan",
        ActivityKind::Todo => "Todo",
        ActivityKind::Approval => "Approval",
        ActivityKind::Question => "Question",
        ActivityKind::Notice => "Notice",
        ActivityKind::Error => "Error",
        ActivityKind::Compaction => "Compaction",
        ActivityKind::Other => "Activity",
    }
}

/// Header label text: the work-log label verbatim (it already
/// carries the live verb and the latest grouped summary), with a
/// thinking/thought or kind fallback only when it is empty.
/// Reasoning rows are the exception: their static label must
/// always say which of the three states it is in — live
/// "Thinking", finished "Thought", or "interrupted" — even when
/// the work-log label is a stale static word or a bare preview,
/// so the three never read as one another.
fn label_text(row: &WorkRow) -> String {
    let label = row.label.trim();
    if row.kind == ActivityKind::Reasoning && row.status == ActivityStatus::Interrupted {
        if label.is_empty() || label == "Thinking" || label == "Thought" {
            return "Thinking interrupted".to_string();
        }
        return format!("{label} (interrupted)");
    }
    if !label.is_empty() {
        if row.kind == ActivityKind::Read {
            return shorten_read_label(label);
        }
        if row.kind == ActivityKind::Reasoning {
            if label == "Thinking" && !is_live(row.status) {
                return "Thought".to_string();
            }
            if label == "Thought" && is_live(row.status) {
                return "Thinking".to_string();
            }
        }
        return label.to_string();
    }
    match row.kind {
        ActivityKind::Reasoning => {
            if is_live(row.status) {
                "Thinking".to_string()
            } else {
                "Thought".to_string()
            }
        }
        kind => kind_label(kind).to_string(),
    }
}

/// Render-only shortening of a read header's path to its last two
/// segments (`Read project/package.json`), preserving any trailing
/// status suffix. The model label stays verbatim (action harness
/// labels unchanged) and the inspector detail keeps the full path.
fn shorten_read_label(label: &str) -> String {
    let Some((verb, rest)) = label.split_once(' ') else {
        return label.to_string();
    };
    let (path, suffix) = match rest.rfind(" (") {
        Some(index) if rest.ends_with(')') => (&rest[..index], &rest[index..]),
        _ => (rest, ""),
    };
    let segments: Vec<&str> = path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments.len() <= 2 {
        return label.to_string();
    }
    let last = segments[segments.len() - 1];
    let parent = segments[segments.len() - 2];
    format!("{verb} {parent}/{last}{suffix}")
}

fn header(
    row: &WorkRow,
    palette: Palette,
    transcript: &WeakEntity<Transcript>,
    cx: &mut Context<WorkCard>,
    nested: f32,
) -> AnyElement {
    // Element ids are scoped by this card entity plus the row
    // key, so state (click, scroll) can never collide across rows
    // or across card instances.
    let uid = format!("{}:{}", cx.entity_id().as_u64(), row.key);
    let expandable = row.expandable;
    let failed = row.status == ActivityStatus::Failed;

    let mut head = div()
        .id(format!("work-head:{uid}"))
        .relative()
        .w_full()
        .h(px(HEADER_H))
        .flex_none()
        .flex()
        .items_center()
        .gap(px(HEADER_GAP))
        .pl(px(nested))
        .block_mouse_except_scroll();

    if expandable {
        head = head.cursor_pointer();
    }

    // Real mouse-down receipt for the smoke proof; never stops
    // propagation, so the click below still toggles.
    let down_key = row.key.clone();
    head = head.on_mouse_down(
        MouseButton::Left,
        cx.listener(move |_this, _ev, _window, _cx| {
            super::proof::down(&down_key);
        }),
    );

    // The real toggle: header clicks route through the weak
    // transcript handle to the transcript entity, which owns the
    // fold state and the native spacer edit. A released
    // transcript (card outliving its parent) makes this a no-op.
    let click_key = row.key.clone();
    let transcript = transcript.clone();
    head = head.on_click(cx.listener(move |_this, _ev, _window, cx| {
        if expandable {
            let _ = transcript.update(cx, |t, cx| t.toggle_work(&click_key, cx));
        }
    }));

    // 24 pt icon slot; the 16 px Tabler mark for the kind is
    // centered in it (see the `icons` submodule).
    head = head.child(
        div()
            .w(px(ICON_SLOT_W))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .child(icons::icon(row.kind, icon_color(row, palette))),
    );

    // Static live cue: a fixed accent dot before a live label.
    // No animation and no timer; reduced-motion Electron parity.
    if let Some(color) = live_cue_color(row, palette) {
        head = head.child(
            div()
                .flex_none()
                .w(px(6.))
                .h(px(6.))
                .rounded_full()
                .bg(rgb(color)),
        );
    }

    // 14 pt secondary label, one line, ellipsis on overflow.
    let mut label_el = div()
        .flex_1()
        .min_w(px(0.))
        .truncate()
        .text_size(px(LABEL_SIZE))
        .line_height(px(20.))
        .text_color(rgb(label_color(row, palette)));
    if row.kind == ActivityKind::Error {
        // Web destructive error headings are medium weight.
        label_el = label_el.font_weight(FontWeight::MEDIUM);
    }
    head = head.child(label_el.child(label_text(row)));

    // Failed rows carry a red X after the label (Electron parity).
    if failed {
        head = head.child(
            div()
                .flex_none()
                .text_size(px(12.))
                .line_height(px(12.))
                .text_color(rgb(palette.error_text))
                .child("✕"),
        );
    }

    // Disclosure chevron only on expandable rows; it swaps glyph
    // instead of rotating, so expanded state costs no transform.
    if expandable {
        head = head.child(
            div()
                .flex_none()
                .w(px(16.))
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(12.))
                .line_height(px(12.))
                .text_color(rgb(palette.slate))
                .child(if row.expanded { "⌄" } else { "›" }),
        );
    }

    // No paint receipt here: this header lives inside a cached
    // card subtree whose prepaint may be reused verbatim, so a
    // canvas here would record stale bounds. The parent wrapper
    // in `transcript.rs` records the header bounds instead; the
    // mouse-down receipt above stays on this header itself.

    head.into_any_element()
}

/// Exit code named by a flattened command detail line, in either
/// the web (`exit 1`) or decode (`Exit code: 1`) spelling.
fn exit_code(line: &str) -> Option<i64> {
    let rest = line
        .strip_prefix("exit ")
        .or_else(|| line.strip_prefix("Exit code: "))?;
    rest.trim().parse().ok()
}

/// Detail line color: edit diff additions/deletions and a nonzero
/// command exit line stand out (web renders only nonzero exits, in
/// the destructive tone); errors in the error tone; everything else
/// in muted foreground, matching the web structured-output and
/// tool-body text (`text-muted-foreground` / secondary label).
fn line_color(line: &str, kind: ActivityKind, palette: Palette) -> u32 {
    if kind == ActivityKind::Edit {
        if line.starts_with('+') && !line.starts_with("+++") {
            return palette.success;
        }
        if line.starts_with('-') && !line.starts_with("---") {
            return palette.error_text;
        }
    }
    if kind == ActivityKind::Command {
        if let Some(code) = exit_code(line) {
            return if code != 0 {
                palette.error_text
            } else {
                palette.slate
            };
        }
    }
    match kind {
        ActivityKind::Error => palette.error_text,
        _ => palette.slate,
    }
}

/// Inspector body: unboxed muted mono under a slim Copy strip,
/// matching the web panel inspector. Reasoning alone keeps the
/// web bordered, tinted, italic box. Total height is the
/// model-owned `inspector_h`; body padding (8pt plain, 16pt in
/// the reasoning box) is part of that contract.
fn inspector(
    row: &WorkRow,
    palette: Palette,
    cx: &mut Context<WorkCard>,
    nested: f32,
    inspector_h: f32,
) -> AnyElement {
    let uid = format!("{}:{}", cx.entity_id().as_u64(), row.key);
    let reasoning = row.kind == ActivityKind::Reasoning;

    let mut panel = div()
        .ml(px(INSPECTOR_INDENT + nested))
        .h(px(inspector_h))
        .flex_none()
        .flex()
        .flex_col()
        .overflow_hidden();

    // Slim Copy strip: kind/truncation note on the left, Copy on
    // the right. Same public label and id as before.
    let copy_detail = row.detail.clone();
    let copy_button = div()
        .id(format!("work-copy:{uid}"))
        .flex_none()
        .h(px(20.))
        .px(px(8.))
        .flex()
        .items_center()
        .justify_center()
        .rounded_md()
        .bg(rgb(palette.hover_bg))
        .border_1()
        .border_color(rgb(palette.border))
        .text_size(px(11.))
        .font_weight(FontWeight::MEDIUM)
        .text_color(rgb(palette.navy))
        .cursor_pointer()
        .on_click(cx.listener(move |_this, _ev, _window, cx| {
            cx.write_to_clipboard(ClipboardItem::new_string(copy_detail.clone()));
        }))
        .child("Copy");

    let strip_left = if row.truncated {
        "… truncated"
    } else {
        kind_label(row.kind)
    };
    panel = panel.child(
        div()
            .w_full()
            .h(px(COPY_STRIP_H))
            .flex_none()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.))
            .px(px(2.))
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.))
                    .truncate()
                    .text_size(px(11.))
                    .line_height(px(14.))
                    .text_color(rgb(palette.slate))
                    .child(strip_left),
            )
            .child(copy_button),
    );

    // Wrapping, scrollable detail. The stateful id retains the
    // scroll offset; no external scroll handle is needed.
    let mut scroll = div()
        .id(format!("work-inspect:{uid}"))
        .flex_1()
        .min_h(px(0.))
        .w_full()
        .overflow_y_scroll()
        .flex()
        .flex_col();
    if !reasoning {
        scroll = scroll.px(px(4.)).py(px(4.)).font_family(MONO);
    }
    let mut body = div().w_full().flex_none().flex().flex_col();
    if reasoning {
        body = body.px(px(8.)).py(px(8.));
    }
    for line in row.detail.lines() {
        // `flex_none`: detail lines keep their natural height
        // inside the scroll area. Shrinking them (the flex
        // default) squeezes each box below its text line height
        // so neighbouring lines paint over one another.
        let size = if reasoning {
            REASONING_SIZE
        } else {
            DETAIL_SIZE
        };
        let mut line_el = div()
            .w_full()
            .flex_none()
            .text_size(px(size))
            .line_height(px(DETAIL_LINE_H))
            .text_color(rgb(line_color(line, row.kind, palette)));
        // Reasoning is italic in the web box; a server-omission
        // notice reads like the web empty-output state: muted italic.
        if reasoning || line.trim_end() == "Output not included in this response." {
            line_el = line_el.italic();
        }
        // An empty detail line still takes its line height.
        let text = if line.is_empty() { " " } else { line };
        body = body.child(line_el.child(text.to_string()));
    }
    if reasoning {
        // Web reasoning box around the lines: border + muted tint.
        body = body
            .rounded_md()
            .border_1()
            .border_color(rgb(palette.border))
            .bg(rgb(palette.mist));
    }
    panel = panel.child(scroll.child(body));

    panel.into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn palette() -> Palette {
        Palette::new(false)
    }

    #[test]
    fn kind_labels_cover_every_kind() {
        for kind in [
            ActivityKind::Reasoning,
            ActivityKind::Command,
            ActivityKind::Read,
            ActivityKind::Search,
            ActivityKind::Web,
            ActivityKind::Edit,
            ActivityKind::Mcp,
            ActivityKind::Tool,
            ActivityKind::Delegate,
            ActivityKind::Plan,
            ActivityKind::Todo,
            ActivityKind::Approval,
            ActivityKind::Question,
            ActivityKind::Notice,
            ActivityKind::Error,
            ActivityKind::Compaction,
            ActivityKind::Other,
        ] {
            assert!(!kind_label(kind).is_empty(), "{kind:?}");
        }
    }

    #[test]
    fn diff_and_exit_lines_are_tinted() {
        let p = palette();
        assert_eq!(
            line_color("+added path.rs", ActivityKind::Edit, p),
            p.success
        );
        assert_eq!(
            line_color("-removed path.rs", ActivityKind::Edit, p),
            p.error_text
        );
        // Diff file headers stay slate, not add/remove tint.
        assert_eq!(
            line_color("+++ b/path.rs", ActivityKind::Edit, p),
            p.slate
        );
        assert_eq!(line_color("exit 3", ActivityKind::Command, p), p.error_text);
        assert_eq!(
            line_color("Exit code: 3", ActivityKind::Command, p),
            p.error_text
        );
        assert_eq!(line_color("exit 0", ActivityKind::Command, p), p.slate);
        assert_eq!(
            line_color("plain output", ActivityKind::Command, p),
            p.slate
        );
        // Reasoning stays muted slate, never diff-tinted.
        assert_eq!(line_color("+thinking", ActivityKind::Reasoning, p), p.slate);
    }

    #[test]
    fn label_fallbacks() {
        let mut row = WorkRow {
            key: "item:r1".to_string(),
            label: String::new(),
            kind: ActivityKind::Reasoning,
            status: ActivityStatus::Running,
            expanded: false,
            expandable: true,
            group: false,
            nested: false,
            detail: String::new(),
            truncated: false,
            height: 26,
        };
        assert_eq!(label_text(&row), "Thinking");
        row.status = ActivityStatus::Done;
        assert_eq!(label_text(&row), "Thought");
        row.label = "  Ran tests  ".to_string();
        assert_eq!(label_text(&row), "Ran tests");
    }

    #[test]
    fn reasoning_static_labels_differentiate_live_done_and_interrupted() {
        let mut row = WorkRow {
            key: "item:r1".to_string(),
            label: String::new(),
            kind: ActivityKind::Reasoning,
            status: ActivityStatus::Running,
            expanded: false,
            expandable: true,
            group: false,
            nested: false,
            detail: String::new(),
            truncated: false,
            height: 26,
        };
        // Live vs finished static labels.
        assert_eq!(label_text(&row), "Thinking");
        row.status = ActivityStatus::Done;
        assert_eq!(label_text(&row), "Thought");
        // Stale static words are re-derived from the status.
        row.label = "Thinking".to_string();
        row.status = ActivityStatus::Running;
        assert_eq!(label_text(&row), "Thinking");
        row.label = "Thought".to_string();
        assert_eq!(label_text(&row), "Thinking");
        row.status = ActivityStatus::Done;
        row.label = "Thinking".to_string();
        assert_eq!(label_text(&row), "Thought");
        // Interrupted never reads as a finished thought.
        row.status = ActivityStatus::Interrupted;
        assert_eq!(label_text(&row), "Thinking interrupted");
        row.label = "Thought".to_string();
        assert_eq!(label_text(&row), "Thinking interrupted");
        row.label = String::new();
        assert_eq!(label_text(&row), "Thinking interrupted");
        // A bare preview keeps its text and gains the marker.
        row.label = "weighing the options".to_string();
        assert_eq!(label_text(&row), "weighing the options (interrupted)");
    }

    #[test]
    fn card_matches_only_same_row_and_palette() {
        // The cache gate: a card is reused (and not notified)
        // only while both its row model and palette are current.
        let row = WorkRow {
            key: "item:r1".to_string(),
            label: "Thinking".to_string(),
            kind: ActivityKind::Reasoning,
            status: ActivityStatus::Running,
            expanded: false,
            expandable: true,
            group: false,
            nested: false,
            detail: String::new(),
            truncated: false,
            height: 26,
        };
        let card = WorkCard::new(row.clone(), palette(), WeakEntity::new_invalid());
        assert!(card.matches(&row, palette()));
        let mut changed = row.clone();
        changed.label = "Thought".to_string();
        assert!(!card.matches(&changed, palette()));
        assert!(!card.matches(&row, Palette::new(true)));
        assert_eq!(row_height_px(&row), HEADER_H);
        let mut tall = row.clone();
        tall.height = 186;
        assert_eq!(row_height_px(&tall), 186.);
    }

    #[test]
    fn live_and_failed_color_rules() {
        let p = palette();
        let mut row = WorkRow {
            key: "item:c1".to_string(),
            label: "cargo test".to_string(),
            kind: ActivityKind::Command,
            status: ActivityStatus::Running,
            expanded: false,
            expandable: true,
            group: false,
            nested: false,
            detail: String::new(),
            truncated: false,
            height: 26,
        };
        assert!(is_live(row.status));
        // Live rows carry the static accent dot cue.
        assert_eq!(live_cue_color(&row, p), Some(p.indigo));
        // Tool-like headings stay secondary-label even while live.
        assert_eq!(label_color(&row, p), p.slate);
        row.status = ActivityStatus::Cancelled;
        assert!(!is_live(row.status));
        assert_eq!(live_cue_color(&row, p), None);
        assert_eq!(label_color(&row, p), p.slate);
        row.status = ActivityStatus::Failed;
        assert_eq!(icon_color(&row, p), p.error_text);
        row.kind = ActivityKind::Error;
        assert_eq!(label_color(&row, p), p.error_text);
        // Non-tool-like rows take foreground; waiting icons stay muted.
        row.kind = ActivityKind::Notice;
        assert_eq!(label_color(&row, p), p.navy);
        row.kind = ActivityKind::Approval;
        row.status = ActivityStatus::Waiting;
        assert_eq!(icon_color(&row, p), p.slate);
    }

    #[test]
    fn read_header_shortens_path_to_last_two_segments() {
        assert_eq!(
            shorten_read_label("Read /var/folders/ab/T/project/package.json"),
            "Read project/package.json"
        );
        assert_eq!(
            shorten_read_label("Read /var/folders/ab/T/project/package.json (running)"),
            "Read project/package.json (running)"
        );
        // Already-short relative paths and non-paths pass through.
        assert_eq!(shorten_read_label("Read src/main.rs"), "Read src/main.rs");
        assert_eq!(shorten_read_label("Read file"), "Read file");
        assert_eq!(shorten_read_label("Read"), "Read");
        // Model label is untouched: shortening is render-only, so a
        // full-path row label still shortens only in `label_text`.
        let mut row = WorkRow {
            key: "item:r1".to_string(),
            label: "Read /a/b/c/d.rs".to_string(),
            kind: ActivityKind::Read,
            status: ActivityStatus::Done,
            expanded: false,
            expandable: true,
            group: false,
            nested: false,
            detail: String::new(),
            truncated: false,
            height: 26,
        };
        assert_eq!(label_text(&row), "Read c/d.rs");
        row.label = "Ran /a/b/c/d.rs".to_string();
        row.kind = ActivityKind::Command;
        assert_eq!(label_text(&row), "Ran /a/b/c/d.rs");
    }
}

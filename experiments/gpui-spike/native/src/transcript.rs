//! The chat transcript as a GPUI entity backed by a real AppKit
//! `NSTextView` in an `NSScrollView` (see `native.rs`), so selection,
//! native copy, TextKit glyph layout (CJK, emoji, bidi, long lines,
//! resize rewrapping), and VoiceOver all behave like native macOS
//! text. The pure markdown → styled-runs conversion lives in
//! `render.rs` and is fully unit-tested without a window.
//!
//! # Shell contract
//!
//! ```ignore
//! let transcript = cx.new(Transcript::new);
//! transcript.update(cx, |t, cx| {
//!     t.replace(&thread_id, messages, cx);
//! });
//! // streaming: call upsert per delta/event; edits batch to one
//! // native range replacement per message per frame.
//! transcript.update(cx, |t, cx| t.upsert(message, cx));
//! if !transcript.read(cx).at_bottom() { /* show Jump to latest */ }
//! transcript.update(cx, |t, cx| t.jump(cx));
//! ```
//!
//! - [`Transcript::replace`] swaps a whole thread's messages. A
//!   different thread opens fully scrolled to the bottom (right
//!   away, then again after layout); the same thread keeps its
//!   scroll anchor when the user has scrolled up (history
//!   prepends included).
//! - [`Transcript::upsert`] inserts or updates one message by id.
//!   Upserts between frames are coalesced: only the latest text per
//!   message is applied, once, as a single attributed-range
//!   replacement — never a full relayout per token.
//! - [`Transcript::at_bottom`] reads the native scroll position
//!   live (distance-to-bottom within [`STICK_EPSILON_PX`]); the
//!   root observes this entity and re-checks it after bounds
//!   changes to drive the Jump-to-latest button.
//! - [`Transcript::bottom_metrics`] returns `(distance from
//!   bottom, max scroll travel)` in points for real-window
//!   tests; it never scrolls.
//! - [`Transcript::jump`] re-attaches to the bottom, including a
//!   post-layout pin for an explicit same-thread re-open.
//!
//! Smart scrolling: while the viewport is within the stick epsilon
//! of the bottom, new content keeps it pinned. Scrolling up detaches
//! and cancels any pending post-layout pin, so nothing snaps the
//! viewport back; appended content no longer moves the viewport,
//! and edits above the viewport restore the exact anchor glyph
//! position. Nothing is
//! copied to the pasteboard and no URL is opened except from the
//! user's own click on a Copy span or a link.
//!
//! Appearance: colors come from `kcode_composer::Palette` for the
//! window appearance, applied on attach and rebuilt live on
//! appearance flips (anchor and selection preserved). The native
//! views pin Aqua/DarkAqua and draw opaque paper surfaces, so stored
//! sRGB run colors never resolve against the wrong appearance.
//! [`Transcript::rendered_matches`] verifies a needle against the
//! string actually stored in the native text view. GFM tables lay
//! out as TextKit table blocks (aligned columns, bordered rows,
//! cells wrap inside their column, inline markup kept); they stay
//! ordinary selectable text, so native copy and resize rewrap come
//! from the text view itself, and scroll anchoring is unchanged.
//! [`Transcript::table_verified`] proves a rendered table against
//! the live attached window (measured cell bounds, wrapping,
//! selection, palette) for shell inspection harnesses.

mod render;

#[cfg(target_os = "macos")]
mod native;

use std::collections::HashSet;

use crate::model::Message;
use gpui::{
    div, prelude::*, px, rgb, Context, IntoElement, ParentElement, Render, ScrollHandle, Styled,
    Window,
};
use kcode_composer::Palette;
use render::{
    decode_action, is_http_url, render_message, CellBg, CellFg, RenderedSegment, RunAction,
    TableCellData,
};

/// Self-contained macOS layout proof for shell harnesses (e.g. a
/// `--poc-smoke` flag) that can invoke it on the AppKit main thread.
///
/// Lays out CJK text, a heading, a long unwrapped code line, an
/// https link, and collapsed/expanded tool rows in a real offscreen
/// `NSTextView` at a fixed nonzero viewport through the transcript's
/// own code paths, then verifies measured height, detach/bottom
/// detection, selection round-trip, glyph-anchor round-trip,
/// prepend-anchor preservation, bottom-metrics purity, manual
/// detachment, streaming while detached and following, a prepend
/// restore that stays detached, and a 3-column GFM table measured
/// in both palettes (cell bounds, wrapping, selection, stored
/// colors, contrast) plus a narrower-resize rewrap. It never
/// displays views, clicks, writes the pasteboard, or opens URLs.
/// On non-macOS platforms it returns `Err` without touching AppKit.
pub fn layout_proof() -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        native::layout_proof()
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("layout_proof requires macOS".to_string())
    }
}

/// Distance from the document bottom (points) within which the
/// viewport still counts as "at bottom" for sticking.
pub(crate) const STICK_EPSILON_PX: f64 = 56.0;

/// UTF-16 length of the blank-line separator between segments.
const SEPARATOR_UTF16: usize = 2;

/// Distance from viewport bottom edge to document end, in points.
/// Zero when the document fits or the bottom is visible.
pub(crate) fn distance_from_bottom(
    origin_y: f64,
    document_height: f64,
    viewport_height: f64,
) -> f64 {
    (document_height - viewport_height - origin_y).max(0.0)
}

pub(crate) fn should_stick(distance_from_bottom: f64) -> bool {
    distance_from_bottom <= STICK_EPSILON_PX
}

/// Maximum scroll travel in points: how far the viewport origin
/// can move from the top to the bottom. Zero when the document
/// fits in the viewport.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn max_scroll_travel(document_height: f64, viewport_height: f64) -> f64 {
    (document_height - viewport_height).max(0.0)
}

/// Decision for one bounds-change report: `(follow_bottom,
/// re-pin to bottom)`. A viewport-size change is a layout pass
/// (first attach, resize, rewrap): while following, the stale
/// origin must not detach the user, so re-pin instead. A pure
/// origin change is a scroll: following tracks the stick
/// epsilon, so a manual scroll up releases.
#[cfg(any(target_os = "macos", test))]
fn bounds_follow(
    follow_bottom: bool,
    viewport_size_changed: bool,
    distance_from_bottom: f64,
) -> (bool, bool) {
    if viewport_size_changed && follow_bottom {
        (true, true)
    } else {
        (should_stick(distance_from_bottom), false)
    }
}

/// Wait for the first queued message, then coalesce everything
/// already queued behind it into the same batch. Parks with no
/// timer while the channel is empty and open; returns `None`
/// once every sender is gone and the queue is drained (the
/// entity-drop path: the listener task is also cancelled when
/// the owning entity drops, and later sends into the dropped
/// receiver simply fail at the native layer).
#[cfg(any(target_os = "macos", test))]
async fn recv_batch<T>(receiver: &mut tokio::sync::mpsc::UnboundedReceiver<T>) -> Option<Vec<T>> {
    let first = receiver.recv().await?;
    let mut batch = vec![first];
    while let Ok(msg) = receiver.try_recv() {
        batch.push(msg);
    }
    Some(batch)
}

/// `(message_id, intra-message UTF-16 offset)` for the segment
/// containing UTF-16 index `index` within the joined document.
/// `segments` is `(message_id, utf16_len)` per segment, in order.
/// An index inside a separator maps to the following segment's
/// offset 0; an index past the end clamps to the last segment's end.
fn anchor_for_utf16(segments: &[(String, usize)], index: usize) -> Option<(String, usize)> {
    let mut start = 0usize;
    for (id, len) in segments {
        if index < start + *len {
            return Some((id.clone(), index - start));
        }
        if index < start + *len + SEPARATOR_UTF16 {
            // Inside the separator after this segment: the content
            // the user sees next belongs to the following segment.
            start += *len + SEPARATOR_UTF16;
            continue;
        }
        start += *len + SEPARATOR_UTF16;
    }
    // Separator or past the end: anchor to the next segment start
    // that is >= index, else the end of the last segment.
    let mut start = 0usize;
    for (id, len) in segments {
        if index <= start {
            return Some((id.clone(), 0));
        }
        start += *len + SEPARATOR_UTF16;
    }
    let (id, len) = segments.last()?;
    Some((id.clone(), *len))
}

/// Joined-document `(loc, len)` ranges for every table cell of
/// every segment, in segment order. `segments` yields each
/// segment's UTF-16 length and its cells' segment-relative ranges.
fn joined_table_ranges<'a>(
    segments: impl Iterator<Item = (usize, &'a [(usize, usize)])>,
) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut base = 0usize;
    for (len, cells) in segments {
        for &(loc, cell_len) in cells {
            ranges.push((base + loc, cell_len));
        }
        base += len + SEPARATOR_UTF16;
    }
    ranges
}

/// Inverse of [`anchor_for_utf16`]: joined-document UTF-16 index for
/// a `(message_id, intra-message offset)` anchor.
fn utf16_for_anchor(segments: &[(String, usize)], id: &str, intra: usize) -> Option<usize> {
    let mut start = 0usize;
    for (seg_id, len) in segments {
        if seg_id == id {
            return Some(start + intra.min(*len));
        }
        start += len + SEPARATOR_UTF16;
    }
    None
}

struct SegState {
    message: Message,
    plain: String,
    codes: Vec<String>,
    utf16_len: usize,
    /// Flattened table cells of this segment, in row-major order.
    cells: Vec<TableCellData>,
}

impl SegState {
    fn from_rendered(message: Message, rendered: &RenderedSegment) -> Self {
        Self {
            utf16_len: rendered.utf16_len(),
            plain: rendered.plain.clone(),
            codes: rendered.codes.clone(),
            cells: rendered
                .tables
                .iter()
                .flat_map(|table| table.rows.iter().flat_map(|row| row.iter().copied()))
                .collect(),
            message,
        }
    }
}

/// The transcript entity. See the module docs for the shell contract.
pub struct Transcript {
    thread_id: Option<String>,
    segments: Vec<SegState>,
    /// Upserts queued since the last frame, latest per message id.
    pending: Vec<Message>,
    /// Tool-row message ids currently expanded.
    expanded_tools: HashSet<String>,
    /// Whether new content keeps the viewport pinned to the
    /// bottom. The native query in [`Self::at_bottom`] is
    /// authoritative for the live position when present; this
    /// intent covers the pre-attach window and is released by a
    /// manual scroll up.
    follow_bottom: bool,
    /// A bottom pin was requested (thread open, `jump`) but its
    /// post-layout application has not run yet.
    pending_bottom: bool,
    /// A deferred post-layout pin callback is already scheduled.
    bottom_scheduled: bool,
    /// Last clip-view viewport size reported by AppKit, so a
    /// layout-driven size change can be told from a manual scroll.
    #[cfg(target_os = "macos")]
    last_viewport: Option<(f64, f64)>,
    fallback_scroll: ScrollHandle,
    #[cfg(target_os = "macos")]
    native: Option<native::NativeTranscript>,
    #[cfg(target_os = "macos")]
    native_view: Option<gpui::NativeView>,
    #[cfg(target_os = "macos")]
    _listener: Option<gpui::Task<()>>,
    /// Palette the native ranges were last built with; a window
    /// appearance flip rebuilds them (anchor/selection preserved).
    #[cfg(target_os = "macos")]
    applied_palette: Option<Palette>,
    #[cfg(target_os = "macos")]
    _appearance_sub: Option<gpui::Subscription>,
}

impl Transcript {
    pub fn new(_cx: &mut Context<Self>) -> Self {
        Self {
            thread_id: None,
            segments: Vec::new(),
            pending: Vec::new(),
            expanded_tools: HashSet::new(),
            follow_bottom: true,
            pending_bottom: true,
            bottom_scheduled: false,
            #[cfg(target_os = "macos")]
            last_viewport: None,
            fallback_scroll: ScrollHandle::new(),
            #[cfg(target_os = "macos")]
            native: None,
            #[cfg(target_os = "macos")]
            native_view: None,
            #[cfg(target_os = "macos")]
            _listener: None,
            #[cfg(target_os = "macos")]
            applied_palette: None,
            #[cfg(target_os = "macos")]
            _appearance_sub: None,
        }
    }

    /// Replace the whole timeline with `messages` for `thread_id`.
    /// A different thread opens fully scrolled to the bottom —
    /// immediately at the current layout, with a post-layout pin
    /// requested so first attach / resize cannot strand it off
    /// the bottom. The same thread preserves its scroll anchor
    /// when the user has scrolled up (this is the history-prepend
    /// path: the actor sends the full page including older
    /// messages at the front).
    pub fn replace(&mut self, thread_id: &str, messages: Vec<Message>, cx: &mut Context<Self>) {
        let same_thread = self.thread_id.as_deref() == Some(thread_id);
        // The live distance decides, not the last processed
        // bounds report: a manual scroll-up whose report is
        // still queued must still preserve the anchor.
        let preserve_anchor = same_thread && !self.at_bottom();
        let anchor = if preserve_anchor {
            self.capture_anchor()
        } else {
            None
        };

        self.pending.clear();
        self.thread_id = Some(thread_id.to_string());
        self.segments = messages
            .into_iter()
            .map(|m| {
                let rendered = self.render_for(&m);
                SegState::from_rendered(m, &rendered)
            })
            .collect();

        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            let rendered: Vec<RenderedSegment> = self
                .segments
                .iter()
                .map(|s| self.render_for(&s.message))
                .collect();
            native.set_all(&rendered);
        }

        if preserve_anchor {
            self.follow_bottom = false;
            self.pending_bottom = false;
            if let Some((id, intra)) = anchor {
                if let Some(index) = self.utf16_for_anchor(&id, intra) {
                    #[cfg(target_os = "macos")]
                    if let Some(native) = &self.native {
                        native.scroll_top_to_utf16(index);
                    }
                }
            }
        } else {
            self.follow_bottom = true;
            self.pending_bottom = true;
            #[cfg(target_os = "macos")]
            if let Some(native) = &self.native {
                native.scroll_to_bottom();
            }
            self.fallback_scroll.scroll_to_bottom();
        }
        cx.notify();
    }

    /// Insert or update one message by id. Calls between frames are
    /// coalesced into a single native range replacement per message;
    /// a message whose rendered text is unchanged costs nothing.
    pub fn upsert(&mut self, message: Message, cx: &mut Context<Self>) {
        if let Some(existing) = self.pending.iter_mut().find(|m| m.id == message.id) {
            *existing = message;
        } else {
            self.pending.push(message);
        }
        cx.notify();
    }

    /// Re-attach to the bottom and scroll there. Also flushes any
    /// pending upserts first so the bottom reflects the latest
    /// text. The scroll applies at the current layout and a
    /// post-layout pin is requested too, so an explicit
    /// same-thread re-open lands fully at the bottom even when
    /// the frame's layout is still settling.
    pub fn jump(&mut self, cx: &mut Context<Self>) {
        self.flush_pending();
        self.follow_bottom = true;
        self.pending_bottom = true;
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            native.scroll_to_bottom();
        }
        self.fallback_scroll.scroll_to_bottom();
        cx.notify();
    }

    /// Whether the viewport is at (or within the stick epsilon of)
    /// the bottom right now. Reads the native scroll position
    /// directly when the native view exists.
    pub fn at_bottom(&self) -> bool {
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            return should_stick(native.distance_from_bottom());
        }
        self.follow_bottom
    }

    /// `(distance from the bottom, maximum scroll travel)` in
    /// points for the live native view, or `None` before attach
    /// (headless tests, non-macOS). Purely a measurement: it
    /// never changes the scroll origin, so real-window tests
    /// can assert a fully-scrolled-to-bottom open.
    pub fn bottom_metrics(&self) -> Option<(f64, f64)> {
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            return Some(native.bottom_metrics());
        }
        None
    }

    /// Click-proof check: `true` only when `thread_id` is the thread
    /// currently applied to this transcript *and* the string actually
    /// stored in the native `NSTextView` contains `needle`. Reads the
    /// live native storage, never the Rust-side segments, so a stale
    /// or never-applied timeline cannot pass. Always `false` without
    /// a native view (non-macOS, pre-attach, headless tests).
    pub fn rendered_matches(&self, thread_id: &str, needle: &str) -> bool {
        #[cfg(target_os = "macos")]
        {
            self.thread_id.as_deref() == Some(thread_id)
                && self
                    .native
                    .as_ref()
                    .is_some_and(|native| native.stored_text_contains(needle))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (thread_id, needle);
            false
        }
    }

    /// Live table proof for shell harnesses: `true` only when this
    /// transcript is attached to a real window with a palette
    /// applied, at least one GFM table is rendered, and every cell
    /// of every table passes measured inspection in the native
    /// text view — positive in-container glyph bounds, pairwise
    /// non-overlap, rows disjoint in column order, columns aligned
    /// across rows, at least one cell wrapping past its first line,
    /// a selection/substring round-trip per cell against the text
    /// this transcript rendered, and stored run/block colors plus
    /// appearance matching the applied palette. Expectations are
    /// derived from the rendered cells themselves; no fixture text
    /// is assumed. Always `false` without an attached native view
    /// (non-macOS, pre-attach, headless tests, offscreen proofs).
    /// The user's selection is restored.
    pub fn table_verified(&self) -> bool {
        #[cfg(target_os = "macos")]
        {
            let Some(native) = &self.native else {
                return false;
            };
            let Some(palette) = self.applied_palette else {
                return false;
            };
            let range_inputs: Vec<(usize, Vec<(usize, usize)>)> = self
                .segments
                .iter()
                .map(|seg| {
                    (
                        seg.utf16_len,
                        seg.cells.iter().map(|c| (c.loc, c.len)).collect(),
                    )
                })
                .collect();
            let ranges = joined_table_ranges(
                range_inputs
                    .iter()
                    .map(|(len, cells)| (*len, cells.as_slice())),
            );
            let mut checks = Vec::new();
            let mut range_iter = ranges.iter();
            for seg in &self.segments {
                for cell in &seg.cells {
                    let Some(range) = range_iter.next().copied() else {
                        return false;
                    };
                    let Some(text) = render::utf16_slice(&seg.plain, cell.loc, cell.len) else {
                        return false;
                    };
                    checks.push(native::TableCellCheck {
                        range,
                        text: text.to_string(),
                        table: cell.table,
                        row: cell.row,
                        column: cell.column,
                        alignment: cell.alignment,
                        fg: match cell.fg {
                            CellFg::Text => palette.navy,
                            CellFg::Link => palette.indigo,
                            CellFg::InlineCode => palette.inline_text,
                        },
                        bg: match cell.bg {
                            CellBg::None => None,
                            CellBg::InlineCode => Some(palette.inline_bg),
                        },
                        block_bg: if cell.header {
                            Some(palette.indigo_tint)
                        } else {
                            None
                        },
                    });
                }
            }
            native.measure_table(&checks, palette, true).is_ok()
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }

    fn render_for(&self, message: &Message) -> RenderedSegment {
        render_message(message, self.expanded_tools.contains(&message.id))
    }

    fn segment_index(&self) -> Vec<(String, usize)> {
        self.segments
            .iter()
            .map(|s| (s.message.id.clone(), s.utf16_len))
            .collect()
    }

    fn seg_start(&self, index: usize) -> usize {
        self.segments[..index]
            .iter()
            .map(|s| s.utf16_len + SEPARATOR_UTF16)
            .sum()
    }

    fn utf16_for_anchor(&self, id: &str, intra: usize) -> Option<usize> {
        utf16_for_anchor(&self.segment_index(), id, intra)
    }

    /// Current top-of-viewport anchor as `(message_id, intra offset)`.
    fn capture_anchor(&self) -> Option<(String, usize)> {
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            let index = native.top_utf16_index();
            return anchor_for_utf16(&self.segment_index(), index);
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = &self.segments;
        }
        None
    }

    fn restore_anchor(&self, anchor: &(String, usize)) {
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            if let Some(index) = self.utf16_for_anchor(&anchor.0, anchor.1) {
                native.scroll_top_to_utf16(index);
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = anchor;
    }

    /// Apply queued upserts: one native range replacement (or
    /// append) per changed message, then one scroll decision.
    /// Called at the top of every render.
    fn flush_pending(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        // Decide sticking BEFORE editing: the pre-edit distance and
        // anchor describe what the user is looking at now.
        let stick = self.at_bottom();
        let anchor = if stick { None } else { self.capture_anchor() };

        let pending = std::mem::take(&mut self.pending);
        for message in pending {
            self.apply_upsert(message);
        }

        if stick {
            self.follow_bottom = true;
            #[cfg(target_os = "macos")]
            if let Some(native) = &self.native {
                native.scroll_to_bottom();
            }
            self.fallback_scroll.scroll_to_bottom();
        } else {
            self.follow_bottom = false;
            self.pending_bottom = false;
            if let Some(anchor) = &anchor {
                self.restore_anchor(anchor);
            }
        }
    }

    fn apply_upsert(&mut self, message: Message) {
        let rendered = self.render_for(&message);
        if let Some(pos) = self
            .segments
            .iter()
            .position(|s| s.message.id == message.id)
        {
            if self.segments[pos].plain == rendered.plain {
                // No visible change (e.g. a repeated delta): update
                // the stored source and skip the native edit.
                self.segments[pos].message = message;
                return;
            }
            let start = self.seg_start(pos);
            let old_len = self.segments[pos].utf16_len;
            #[cfg(target_os = "macos")]
            if let Some(native) = &self.native {
                native.replace_segment(start, old_len, &rendered);
            }
            self.segments[pos] = SegState::from_rendered(message, &rendered);
        } else {
            #[cfg(target_os = "macos")]
            if let Some(native) = &self.native {
                native.append_segment(&rendered);
            }
            self.segments
                .push(SegState::from_rendered(message, &rendered));
        }
    }

    /// Re-render one segment after a tool toggle, preserving the
    /// scroll anchor when detached.
    fn rerender_segment(&mut self, pos: usize) {
        let stick = self.at_bottom();
        let anchor = if stick { None } else { self.capture_anchor() };
        let message = self.segments[pos].message.clone();
        let rendered = self.render_for(&message);
        if self.segments[pos].plain == rendered.plain {
            return;
        }
        let start = self.seg_start(pos);
        let old_len = self.segments[pos].utf16_len;
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            native.replace_segment(start, old_len, &rendered);
        }
        self.segments[pos] = SegState::from_rendered(message, &rendered);
        if let Some(anchor) = &anchor {
            self.restore_anchor(anchor);
        }
    }

    #[cfg(target_os = "macos")]
    fn handle_native_msg(&mut self, msg: native::NativeMsg, cx: &mut Context<Self>) {
        match msg {
            native::NativeMsg::BoundsChanged {
                viewport_width,
                viewport_height,
            } => {
                if let Some(native) = &self.native {
                    let size_changed = self.last_viewport.is_some_and(|(w, h)| {
                        (w - viewport_width).abs() > 0.5 || (h - viewport_height).abs() > 0.5
                    });
                    self.last_viewport = Some((viewport_width, viewport_height));
                    let (follow, repin) = bounds_follow(
                        self.follow_bottom,
                        size_changed,
                        native.distance_from_bottom(),
                    );
                    self.follow_bottom = follow;
                    if repin {
                        // Layout pass while following: the
                        // deferred pin is satisfied now; later
                        // size reports re-pin the same way.
                        self.pending_bottom = false;
                        native.scroll_to_bottom();
                    } else if !follow {
                        // Manual scroll-up releases the pin.
                        self.pending_bottom = false;
                    }
                }
            }
            native::NativeMsg::Action(encoded) => {
                let Some((id, action)) = decode_action(&encoded) else {
                    return;
                };
                match action {
                    RunAction::CopyCode(index) => {
                        // Only reachable from an explicit click on the
                        // Copy span.
                        let code = self
                            .segments
                            .iter()
                            .find(|s| s.message.id == id)
                            .and_then(|s| s.codes.get(index))
                            .cloned();
                        if let (Some(code), Some(native)) = (code, &self.native) {
                            native.copy_to_pasteboard(&code);
                        }
                    }
                    RunAction::ToggleTool => {
                        if self.expanded_tools.contains(&id) {
                            self.expanded_tools.remove(&id);
                        } else {
                            self.expanded_tools.insert(id.clone());
                        }
                        if let Some(pos) = self.segments.iter().position(|s| s.message.id == id) {
                            self.rerender_segment(pos);
                        }
                    }
                }
            }
            native::NativeMsg::Link(url) => {
                // The native layer forwards every clicked link; only
                // validated http(s) URLs open, and only here — i.e.
                // only from an explicit user click.
                if is_http_url(&url) {
                    if let Some(native) = &self.native {
                        native.open_url(&url);
                    }
                }
            }
        }
        cx.notify();
    }

    /// Rebuild every attributed range when the window appearance no
    /// longer matches the applied palette. The native layer preserves
    /// the selection; here the scroll anchor (or bottom stick) is
    /// preserved around the rebuild. No-op when already current.
    #[cfg(target_os = "macos")]
    fn sync_palette(&mut self, window: &Window) {
        let palette = Palette::for_window(window);
        if self.applied_palette == Some(palette) {
            return;
        }
        let Some(native) = &self.native else {
            return;
        };
        let stick = self.at_bottom();
        let anchor = if stick { None } else { self.capture_anchor() };
        let rendered: Vec<RenderedSegment> = self
            .segments
            .iter()
            .map(|s| self.render_for(&s.message))
            .collect();
        native.apply_palette(palette, &rendered);
        if stick {
            self.follow_bottom = true;
            native.scroll_to_bottom();
        } else {
            self.follow_bottom = false;
            self.pending_bottom = false;
            if let Some(anchor) = &anchor {
                self.restore_anchor(anchor);
            }
        }
        self.applied_palette = Some(palette);
    }

    #[cfg(target_os = "macos")]
    fn ensure_native(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.native_view.is_some() {
            self.sync_palette(window);
            return;
        }
        // Headless test apps have no AppKit surface to attach to; the
        // GPUI fallback renders there. Real apps always take this path.
        if cx.is_test() {
            return;
        }
        let (sender, receiver) = tokio::sync::mpsc::unbounded_channel::<native::NativeMsg>();
        // SAFETY: GPUI renders on the main thread, where AppKit
        // objects may be created. GPUI retains the returned views.
        let palette = Palette::for_window(window);
        let native = unsafe { native::NativeTranscript::new(sender, palette) };
        let ptr = native.as_void_ptr();
        // SAFETY: `ptr` is the live scroll view, which is in no view
        // hierarchy yet, and GPUI retains it until the handle drops.
        let view = unsafe { gpui::NativeView::new(ptr, window, cx) };
        let Ok(view) = view else { return };
        self.native_view = Some(view);
        self.native = Some(native);
        self.applied_palette = Some(palette);
        if let Some(native) = &self.native {
            self.last_viewport = Some(native.viewport_size());
        }
        // A timeline built before the first render exists only in
        // Rust state; push it into the fresh native view in one
        // build. Landing at the bottom here (when following) is
        // what makes a pre-attach replacement open at the latest
        // message; the post-layout pin in `render` covers the
        // frame that sizes this view.
        if !self.segments.is_empty() {
            let rendered: Vec<RenderedSegment> = self
                .segments
                .iter()
                .map(|s| self.render_for(&s.message))
                .collect();
            if let Some(native) = &self.native {
                native.set_all(&rendered);
                if self.follow_bottom {
                    native.scroll_to_bottom();
                }
            }
        }
        // Parks on the channel between native messages (no timer):
        // each wake drains one coalesced batch into a single
        // entity update. Dropping this entity drops the task and
        // the receiver; native sends then fail silently into the
        // closed channel. Conversely, dropping the native views
        // frees both senders and the parked recv ends the loop.
        self._listener = Some(cx.spawn(async move |this, cx| {
            let mut receiver = receiver;
            loop {
                let Some(msgs) = recv_batch(&mut receiver).await else {
                    break;
                };
                let updated = this.update(cx, |transcript, cx| {
                    for msg in msgs {
                        transcript.handle_native_msg(msg, cx);
                    }
                });
                if updated.is_err() {
                    break;
                }
            }
        }));
        // Live appearance flips rebuild the native colors immediately,
        // even between frames; render-time sync is the backstop.
        self._appearance_sub = Some(cx.observe_window_appearance(window, |this, window, _cx| {
            this.sync_palette(window);
        }));
    }

    #[cfg(not(target_os = "macos"))]
    fn ensure_native(&mut self, _window: &mut Window, _cx: &mut Context<Self>) {}

    /// Schedule the deferred half of a requested bottom pin:
    /// two frames out (GPUI has sized the native view and
    /// TextKit has relaid out at the final width), pin once more
    /// if still following and the user has not scrolled since.
    fn schedule_pending_bottom(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.pending_bottom || self.bottom_scheduled {
            return;
        }
        self.bottom_scheduled = true;
        #[cfg(target_os = "macos")]
        let origin_at_schedule = self.native.as_ref().map(|native| native.origin_y());
        #[cfg(not(target_os = "macos"))]
        let origin_at_schedule: Option<f64> = None;
        let weak = cx.weak_entity();
        window.on_next_frame(move |window, _cx| {
            let weak_inner = weak.clone();
            window.on_next_frame(move |_window, cx| {
                let _ = weak_inner.update(cx, |this, _cx| {
                    this.apply_pending_bottom(origin_at_schedule);
                });
            });
        });
    }

    fn apply_pending_bottom(&mut self, origin_at_schedule: Option<f64>) {
        self.bottom_scheduled = false;
        if !self.pending_bottom {
            return;
        }
        self.pending_bottom = false;
        if !self.follow_bottom {
            return;
        }
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            // A scroll since scheduling (origin moved, now well
            // away from the bottom) is the user taking over:
            // release instead of snapping back. Layout-driven
            // re-pins land at distance 0 and do not trip this.
            let intervening_scroll = origin_at_schedule.is_some_and(|origin| {
                (native.origin_y() - origin).abs() > 0.5
                    && native.distance_from_bottom() > STICK_EPSILON_PX
            });
            if intervening_scroll {
                self.follow_bottom = false;
                return;
            }
            native.scroll_to_bottom();
        }
        #[cfg(not(target_os = "macos"))]
        let _ = origin_at_schedule;
        self.fallback_scroll.scroll_to_bottom();
    }
}

impl Render for Transcript {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.ensure_native(window, cx);
        self.flush_pending();
        self.schedule_pending_bottom(window, cx);

        #[cfg(target_os = "macos")]
        if let Some(view) = self.native_view.clone() {
            return div()
                .relative()
                .size_full()
                .min_h(px(0.))
                .child(view)
                .into_any_element();
        }

        // Fallback for non-macOS platforms and headless test apps:
        // the same rendered text in a plain scrollable column, on the
        // window appearance's palette surface like the native view.
        let palette = Palette::for_window(window);
        let mut column = div()
            .id("kcode-transcript-fallback")
            .bg(rgb(palette.paper))
            .text_color(rgb(palette.navy))
            .size_full()
            .flex()
            .flex_col()
            .gap(px(10.))
            .p(px(12.))
            .overflow_y_scroll()
            .track_scroll(&self.fallback_scroll);
        for seg in &self.segments {
            column = column.child(div().child(seg.plain.clone()));
        }
        column.into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index_of(ids: &[&str], lens: &[usize]) -> Vec<(String, usize)> {
        ids.iter()
            .zip(lens.iter())
            .map(|(id, len)| ((*id).to_string(), *len))
            .collect()
    }

    #[test]
    fn distance_and_stick_threshold() {
        assert_eq!(distance_from_bottom(0.0, 100.0, 400.0), 0.0);
        assert_eq!(distance_from_bottom(0.0, 400.0, 400.0), 0.0);
        assert_eq!(distance_from_bottom(344.0, 400.0, 400.0), 0.0);
        assert_eq!(distance_from_bottom(300.0, 1000.0, 400.0), 300.0);
        assert!(should_stick(0.0));
        assert!(should_stick(56.0));
        assert!(!should_stick(56.1));
    }

    #[test]
    fn anchor_mapping_across_segments() {
        // Segments joined by 2-unit separators:
        // "aa" [0,2), sep, "bbb" [4,7), sep, "c" [9,10).
        let segs = index_of(&["a", "b", "c"], &[2, 3, 1]);
        assert_eq!(anchor_for_utf16(&segs, 0), Some(("a".into(), 0)));
        assert_eq!(anchor_for_utf16(&segs, 1), Some(("a".into(), 1)));
        assert_eq!(anchor_for_utf16(&segs, 4), Some(("b".into(), 0)));
        assert_eq!(anchor_for_utf16(&segs, 6), Some(("b".into(), 2)));
        assert_eq!(anchor_for_utf16(&segs, 9), Some(("c".into(), 0)));
        // Separator positions belong to the following segment start
        // side; either side is a valid anchor as long as the inverse
        // mapping lands back on the same message after a prepend.
        assert_eq!(utf16_for_anchor(&segs, "b", 2), Some(6));
        assert_eq!(utf16_for_anchor(&segs, "c", 0), Some(9));
        assert_eq!(utf16_for_anchor(&segs, "c", 99), Some(10)); // clamped
        assert_eq!(utf16_for_anchor(&segs, "missing", 0), None);
    }

    #[test]
    fn anchor_survives_prepend_shift() {
        // Before prepend: anchor on message "b" offset 1.
        let before = index_of(&["a", "b"], &[5, 5]);
        let anchor = anchor_for_utf16(&before, 8).expect("anchor");
        assert_eq!(anchor, ("b".to_string(), 1));
        // After prepending a 10-unit message + separator, the same
        // anchor must resolve 12 units later.
        let after = index_of(&["old", "a", "b"], &[10, 5, 5]);
        assert_eq!(utf16_for_anchor(&after, &anchor.0, anchor.1), Some(20));
        // And indexing the shifted position maps back to the anchor.
        assert_eq!(anchor_for_utf16(&after, 20), Some(anchor.clone()));
    }

    #[test]
    fn max_travel_and_distance_math() {
        assert_eq!(max_scroll_travel(1000.0, 400.0), 600.0);
        assert_eq!(max_scroll_travel(400.0, 400.0), 0.0);
        assert_eq!(max_scroll_travel(100.0, 400.0), 0.0);
        // At the top of a 1000pt document in a 400pt viewport,
        // the distance from the bottom equals the full travel.
        assert_eq!(distance_from_bottom(0.0, 1000.0, 400.0), 600.0);
        assert_eq!(distance_from_bottom(600.0, 1000.0, 400.0), 0.0);
    }

    #[test]
    fn bounds_follow_releases_only_on_pure_scroll_up() {
        // Manual scroll up (viewport size unchanged): release.
        assert_eq!(bounds_follow(true, false, 300.0), (false, false));
        // Manual scroll back into the stick epsilon: follow again.
        assert_eq!(bounds_follow(false, false, STICK_EPSILON_PX), (true, false));
        // Layout resize while following: the stale origin must
        // not detach; re-pin to the bottom instead.
        assert_eq!(bounds_follow(true, true, 300.0), (true, true));
        // Layout resize while detached: stay detached, no pin.
        assert_eq!(bounds_follow(false, true, 300.0), (false, false));
        // Pure scroll to the bottom: follow, no forced pin needed.
        assert_eq!(bounds_follow(false, false, 0.0), (true, false));
    }

    #[test]
    fn joined_table_ranges_offset_by_segment() {
        let cells_a = [(2usize, 3usize), (6, 1)];
        let cells_b = [(0usize, 4usize)];
        let ranges = joined_table_ranges(
            [(10usize, cells_a.as_slice()), (5, cells_b.as_slice())].into_iter(),
        );
        // Segment a at base 0; segment b at 10 + separator 2 = 12.
        assert_eq!(ranges, vec![(2, 3), (6, 1), (12, 4)]);
        assert!(joined_table_ranges(std::iter::empty()).is_empty());
        // A segment without cells still advances the base.
        let ranges = joined_table_ranges(
            [(7usize, [].as_slice()), (3, [(1usize, 2usize)].as_slice())].into_iter(),
        );
        assert_eq!(ranges, vec![(10, 2)]);
    }

    #[test]
    fn anchor_past_end_clamps_to_last_segment() {
        let segs = index_of(&["a"], &[3]);
        assert_eq!(anchor_for_utf16(&segs, 999), Some(("a".into(), 3)));
        assert_eq!(anchor_for_utf16(&[], 0), None);
    }

    #[test]
    fn recv_batch_parks_when_idle_coalesces_and_ends_on_close() {
        use std::future::Future;
        use std::task::{Context, Poll, Waker};

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<u32>();
        let mut cx = Context::from_waker(Waker::noop());

        // Open and empty: parks (the idle listener waits, no timer).
        let mut batch = Box::pin(recv_batch(&mut rx));
        assert!(matches!(batch.as_mut().poll(&mut cx), Poll::Pending));

        // Queued messages coalesce into one batch on the next poll.
        tx.send(1).unwrap();
        tx.send(2).unwrap();
        tx.send(3).unwrap();
        match batch.as_mut().poll(&mut cx) {
            Poll::Ready(Some(msgs)) => assert_eq!(msgs, vec![1, 2, 3]),
            other => panic!("expected one coalesced batch, got {other:?}"),
        }
        drop(batch);

        // A later message arrives as its own batch, then closing
        // every sender ends the wait instead of parking forever.
        tx.send(4).unwrap();
        let mut batch = Box::pin(recv_batch(&mut rx));
        match batch.as_mut().poll(&mut cx) {
            Poll::Ready(Some(msgs)) => assert_eq!(msgs, vec![4]),
            other => panic!("expected single-message batch, got {other:?}"),
        }
        drop(batch);
        drop(tx);
        let mut batch = Box::pin(recv_batch(&mut rx));
        assert!(matches!(batch.as_mut().poll(&mut cx), Poll::Ready(None)));
    }
}

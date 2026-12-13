//! Real-window work-log smoke hooks: painted header bounds and
//! mouse-down receipts, recorded only while the
//! `--poc-worklog-smoke` driver has activated this store.
//! Outside that smoke [`record`] and [`down`] are no-ops.
//!
//! This module also carries the small `Transcript` helpers the
//! driver needs (fixture load, work-log reads, native geometry and
//! selection checks). They only read applied state or call the
//! existing transcript/native methods; they never write the
//! general pasteboard.

use super::Transcript;
use crate::model::Message;
use gpui::{Bounds, Context, Pixels};
use std::cell::RefCell;
use std::collections::HashMap;

struct RowRec {
    bounds: Bounds<Pixels>,
    seq: u64,
}

struct Store {
    active: bool,
    seq: u64,
    rows: HashMap<String, RowRec>,
    downs: HashMap<String, u64>,
}

impl Store {
    fn inactive() -> Self {
        Self {
            active: false,
            seq: 0,
            rows: HashMap::new(),
            downs: HashMap::new(),
        }
    }
}

thread_local! {
    static STORE: RefCell<Store> = RefCell::new(Store::inactive());
}

fn with_store<R>(f: impl FnOnce(&mut Store) -> R) -> R {
    STORE.with(|s| f(&mut s.borrow_mut()))
}

/// Arm the store for one smoke run. Any receipts from an earlier
/// activation in this process are discarded.
pub(crate) fn activate() {
    with_store(|s| {
        *s = Store::inactive();
        s.active = true;
    });
}

/// Disarm the store. Later [`record`]/[`down`] calls are no-ops.
pub(crate) fn deactivate() {
    with_store(|s| s.active = false);
}

/// Whether the store is armed.
pub(crate) fn is_active() -> bool {
    with_store(|s| s.active)
}

/// Paint receipt from the clickable header canvas in
/// `super::cards::row`. No-op outside the smoke.
pub(crate) fn record(key: &str, bounds: Bounds<Pixels>) {
    with_store(|s| {
        if !s.active {
            return;
        }
        s.seq += 1;
        let seq = s.seq;
        s.rows.insert(
            key.to_string(),
            RowRec { bounds, seq },
        );
    });
}

/// Mouse-down receipt from the header's real listener in
/// `super::cards::row`. No-op outside the smoke.
pub(crate) fn down(key: &str) {
    with_store(|s| {
        if !s.active {
            return;
        }
        *s.downs.entry(key.to_string()).or_insert(0) += 1;
    });
}

/// Latest painted bounds for `key`, if painted while armed.
pub(crate) fn bounds(key: &str) -> Option<Bounds<Pixels>> {
    with_store(|s| s.rows.get(key).map(|r| r.bounds))
}

/// Paint sequence of the latest receipt for `key` (0 if none).
/// Lets the driver require a receipt painted after a scroll.
pub(crate) fn record_seq(key: &str) -> u64 {
    with_store(|s| s.rows.get(key).map_or(0, |r| r.seq))
}

/// Global paint-receipt sequence (0 when nothing was recorded).
pub(crate) fn seq() -> u64 {
    with_store(|s| s.seq)
}

/// Real mouse-down receipts counted for `key` while armed.
pub(crate) fn down_count(key: &str) -> u64 {
    with_store(|s| s.downs.get(key).copied().unwrap_or(0))
}

impl Transcript {
    /// Load the smoke fixture as a whole thread through the normal
    /// [`Transcript::replace`] path (full build; no work edit is
    /// counted for the load itself).
    pub(crate) fn worklog_fixture(
        &mut self,
        thread_id: &str,
        messages: Vec<Message>,
        cx: &mut Context<Self>,
    ) {
        self.replace(thread_id, messages, cx);
    }

    /// Snapshot of every work block in timeline order.
    pub(crate) fn work_blocks(&self) -> Vec<super::worklog::Block> {
        self.worklog.blocks().cloned().collect()
    }

    /// Snapshot of the block containing `item_id` (bare or
    /// prefixed key), if any.
    pub(crate) fn work_block(&self, item_id: &str) -> Option<super::worklog::Block> {
        self.worklog.block(item_id).cloned()
    }

    /// Snapshot of the exposed row named by `key`, if visible in
    /// its block right now.
    pub(crate) fn work_row(&self, key: &str) -> Option<super::worklog::WorkRow> {
        self.worklog
            .blocks()
            .flat_map(|block| block.rows.iter())
            .find(|row| row.key == key)
            .cloned()
    }

    /// Leader message id of the block containing `item_id`.
    pub(crate) fn work_leader_of(&self, item_id: &str) -> Option<String> {
        self.worklog.leader(item_id).map(str::to_string)
    }

    /// Work-spacer native edits so far (range replacements and
    /// appends only; full builds never count).
    pub(crate) fn work_edit_count(&self) -> u64 {
        self.work_edits
    }

    /// Joined-document UTF-16 start of the leader spacer segment
    /// for the block containing `item_id`.
    pub(crate) fn work_spacer_utf16(&self, item_id: &str) -> Option<usize> {
        let leader = self.worklog.leader(item_id)?;
        let pos = self
            .segments
            .iter()
            .position(|s| s.message.id == leader && s.work_height.is_some())?;
        Some(self.seg_start(pos))
    }

    /// Joined-document UTF-16 `(start, len)` of `needle` inside
    /// the applied segment for `message_id`, measured on the
    /// segment this transcript rendered (never on stored text
    /// the native view has not applied).
    pub(crate) fn prose_utf16_range(
        &self,
        message_id: &str,
        needle: &str,
    ) -> Option<(usize, usize)> {
        let pos = self
            .segments
            .iter()
            .position(|s| s.message.id == message_id)?;
        let seg = &self.segments[pos];
        let byte = seg.plain.find(needle)?;
        let start = self.seg_start(pos) + super::render::utf16_len(&seg.plain[..byte]);
        Some((start, super::render::utf16_len(needle)))
    }

    /// Viewport-relative line-fragment top for a joined UTF-16
    /// index, or `None` before the native view attaches.
    pub(crate) fn proof_line_y(&self, utf16: usize) -> Option<f64> {
        #[cfg(target_os = "macos")]
        {
            self.native.as_ref().map(|native| native.line_y(utf16))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = utf16;
            None
        }
    }

    /// Scroll so the line fragment at `utf16` sits at exact
    /// viewport-relative `y`. No-op before attach.
    pub(crate) fn proof_scroll_line_to(&self, utf16: usize, y: f64) {
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            native.scroll_line_to(utf16, y);
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (utf16, y);
        }
    }

    /// Real native selection round-trip over `(start, len)` in
    /// joined UTF-16 units. The prior selection is restored by
    /// the native layer. `false` before attach or out of range.
    pub(crate) fn proof_selection_roundtrip(&self, start: usize, len: usize) -> bool {
        #[cfg(target_os = "macos")]
        {
            self.native
                .as_ref()
                .is_some_and(|native| native.selection_roundtrip(start, len))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (start, len);
            false
        }
    }

    /// Set the native selection to `(start, len)`, clamped by the
    /// native layer. No-op before attach.
    pub(crate) fn proof_set_selection(&self, start: usize, len: usize) {
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            native.set_selected_range((start, len));
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (start, len);
        }
    }

    /// Current native selection as joined UTF-16 `(start, len)`.
    pub(crate) fn proof_selected_range(&self) -> Option<(usize, usize)> {
        #[cfg(target_os = "macos")]
        {
            self.native.as_ref().map(|native| native.selected_range())
        }
        #[cfg(not(target_os = "macos"))]
        {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::px;

    fn bounds_at(y: f32) -> Bounds<Pixels> {
        Bounds::new(
            gpui::Point::new(px(10.0), px(y)),
            gpui::Size::new(px(80.0), px(26.0)),
        )
    }

    #[test]
    fn receipts_are_noops_outside_the_smoke() {
        deactivate();
        record("item:x", bounds_at(1.0));
        down("item:x");
        assert_eq!(bounds("item:x"), None);
        assert_eq!(down_count("item:x"), 0);
        assert!(!is_active());
    }

    #[test]
    fn receipts_record_only_while_active() {
        activate();
        assert!(is_active());
        let _ = seq();
        record("item:x", bounds_at(2.0));
        record("item:x", bounds_at(3.0));
        down("item:x");
        down("item:x");
        down("item:y");
        assert_eq!(bounds("item:x").map(|b| f32::from(b.origin.y)), Some(3.0));
        assert!(record_seq("item:x") > 0);
        assert_eq!(down_count("item:x"), 2);
        assert_eq!(down_count("item:y"), 1);
        assert_eq!(down_count("item:absent"), 0);
        deactivate();
        record("item:x", bounds_at(9.0));
        down("item:x");
        assert_eq!(bounds("item:x").map(|b| f32::from(b.origin.y)), Some(3.0));
        assert_eq!(down_count("item:x"), 2);
    }
}

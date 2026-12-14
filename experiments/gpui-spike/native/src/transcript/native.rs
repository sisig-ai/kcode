//! AppKit side of the transcript: a read-only, selectable
//! `NSTextView` inside an `NSScrollView`, composited through GPUI's
//! `NativeView` exactly like the composer.
//!
//! TextKit owns glyph layout (CJK, emoji, bidi, long unwrapped lines,
//! resize rewrapping inside the text container), selection, native
//! copy, scrolling, and VoiceOver. This module only:
//!
//! - builds/batches `NSAttributedString` content from
//!   [`RenderedSegment`]s (full build on thread switch, single-range
//!   replacement for a changed message, append for a new one),
//! - reports clicks on action spans (`Copy`, tool toggles) and link
//!   clicks back to Rust through a channel — nothing reaches the
//!   pasteboard or `NSWorkspace` except from those explicit-click
//!   messages,
//! - reports scroll-bounds changes (with the viewport size) so
//!   the entity can tell a manual scroll from a layout resize
//!   and track the bottom pin,
//! - answers scroll queries (distance from bottom, top character,
//!   scroll a character index to the top) for smart scrolling,
//! - pins Aqua/DarkAqua `NSAppearance` on scroll/clip/text views and
//!   paints fixed sRGB palette tokens (opaque paper layers, run
//!   colors, caret, selected-text attributes — never dynamic colors),
//!   rebuilding all ranges on a palette flip without losing the
//!   selection.
//!
//! Clicks are intercepted in an `NSTextView` subclass `mouseDown:`
//! override: the clicked glyph is found with
//! `glyphIndexForPoint:inTextContainer:` and verified against its
//! `boundingRectForGlyphRange:inTextContainer:` bounds, and when
//! that character carries our `kcode.action` attribute the click is
//! consumed and reported; otherwise the event goes to the superclass
//! untouched (selection, drag, link handling). Links never open from
//! the subclass: `textView:clickedOnLink:atIndex:` (and the legacy
//! `textView:clickedOnLink:`) always report handled and forward the
//! URL to Rust, which re-validates it before opening.

use super::render::{
    encode_action, render_message, spacer, CellAlignment, CellBg, CellFg, RenderedSegment, Run,
    Style, TableCellRef,
};
use crate::model::{Message, Role};
use kcode_composer::Palette;
use objc2::{
    class,
    encode::Encoding,
    msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel},
    sel, Encode, RefEncode,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use std::{
    cell::Cell,
    collections::HashMap,
    ffi::{c_char, c_void, CStr},
    ptr::NonNull,
    sync::OnceLock,
};

/// Text-container insets (points). X keeps text off the scroll edge;
/// Y is accounted for in every document-height computation.
pub(crate) const INSET_X: f64 = 16.0;
pub(crate) const INSET_Y: f64 = 10.0;

/// `NSViewWidthSizable`.
const WIDTH_SIZABLE: usize = 2;
/// `NSNoBorder`.
const NO_BORDER: isize = 0;
const SENDER: &CStr = c"sender";
/// Attribute key carrying the encoded run action (see
/// [`super::render::encode_action`]). Plain ASCII key; the value is
/// the encoded action string.
const ACTION_KEY: &str = "kcode.action";

/// Plain-text pasteboard type identifiers (SDK constants:
/// `NSPasteboardTypeString`, the legacy `NSStringPboardType` it
/// replaces, and `UTTypePlainText`), in preference order. A text
/// view only writes types it advertises through
/// `writablePasteboardTypes`, so the copy path tries this set in
/// the order the view advertises them, then any not advertised.
const PLAIN_PBOARD_TYPES: [&str; 3] = [
    "public.utf8-plain-text",
    "NSStringPboardType",
    "public.plain-text",
];

/// Fixed probe string for the private-pasteboard control check.
/// Never document text, so a control failure cannot be confused
/// with (or leak) document content.
const SELECTION_CONTROL_TEXT: &str = "kcode-selection-control";

/// Numeric outcome of one selection-copy attempt. Every field is a
/// fixed code, a boolean, or a length: never document text, never
/// a pasteboard name, never a raw payload. Codes: 0 exact match,
/// 1 no pasteboard, 2 selection set/get mismatch, 3 stored
/// substring unavailable or wrong length, 4 writable types
/// unavailable, 5 no candidate readable, 6 readable but no exact
/// match, 90 empty range, 91 overflow/out-of-bounds range.
#[derive(Clone, Copy, Debug, Default)]
struct SelectionCopyDiag {
    code: u32,
    /// Index into [`PLAIN_PBOARD_TYPES`] of the returned candidate,
    /// or -1 when none produced a readable string.
    candidate: i64,
    /// Bitmask over [`PLAIN_PBOARD_TYPES`] indexes: bit set when
    /// `writeSelectionToPasteboard:types:` returned YES for it.
    wrote_mask: u32,
    back_len: usize,
    want_len: usize,
    exact: bool,
    control_declare: i64,
    control_set: bool,
    control_match: bool,
    control_back_len: usize,
}

impl SelectionCopyDiag {
    /// One numeric, fixed-format line per failed copy. Codes and
    /// lengths only.
    fn log(&self, start: usize, len: usize) {
        eprintln!(
            "selection_copy fail code={} start={} len={} cand={} wrote_mask={} back_len={} want_len={} exact={} ctl_declare={} ctl_set={} ctl_match={} ctl_back_len={}",
            self.code,
            start,
            len,
            self.candidate,
            self.wrote_mask,
            self.back_len,
            self.want_len,
            self.exact as u8,
            self.control_declare,
            self.control_set as u8,
            self.control_match as u8,
            self.control_back_len
        );
    }
}

/// A readable plain-string copy. `diag.exact` records whether it
/// was byte-identical to the stored substring; callers decide
/// which property to assert.
struct SelectionCopy {
    copied: String,
    diag: SelectionCopyDiag,
}

/// Plain-type candidate indexes for one copy attempt: the fixed
/// plain types in the order `writable` (the text view's
/// `writablePasteboardTypes`) advertises them, then any fixed
/// plain type it did not advertise — always including the legacy
/// `NSStringPboardType` (index 1).
fn plain_board_candidates(writable: &[&str]) -> Vec<usize> {
    let mut candidates: Vec<usize> = Vec::new();
    for advertised in writable {
        for (index, fixed) in PLAIN_PBOARD_TYPES.iter().enumerate() {
            if advertised == fixed && !candidates.contains(&index) {
                candidates.push(index);
            }
        }
    }
    for (index, _) in PLAIN_PBOARD_TYPES.iter().enumerate() {
        if !candidates.contains(&index) {
            candidates.push(index);
        }
    }
    candidates
}

/// Whether `copied` is exactly `head_prose`, then a non-empty run
/// of blank whitespace only, then exactly `tail_prose`. Used for a
/// copy crossing a spacer segment: plain-text conversion may
/// normalize the whitespace run (separators plus the spacer's one
/// blank space), so separator bytes are not compared — the prose
/// pieces and the all-whitespace middle are.
fn spacer_crossing_ok(copied: &str, head_prose: &str, tail_prose: &str) -> bool {
    let Some(rest) = copied.strip_prefix(head_prose) else {
        return false;
    };
    let Some(middle) = rest.strip_suffix(tail_prose) else {
        return false;
    };
    !middle.is_empty() && middle.chars().all(|c| c.is_whitespace())
}

/// Local `NSRange` (Foundation's type lives in `objc2-foundation`,
/// which this crate does not depend on). Layout and encoding mirror
/// the upstream definition exactly.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct NSRange {
    location: usize,
    length: usize,
}

// SAFETY: fields are two `NSUInteger`s in declaration order, matching
// `@encode(NSRange)` = `{_NSRange=QQ}` on 64-bit platforms.
unsafe impl Encode for NSRange {
    const ENCODING: Encoding = Encoding::Struct("_NSRange", &[usize::ENCODING, usize::ENCODING]);
}

// SAFETY: mirror of the `Encode` impl above.
unsafe impl RefEncode for NSRange {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
}

/// Opaque `CGColor`. CoreGraphics is not a direct dependency of this
/// crate, and only the pointer encoding matters for message sends:
/// a `CGColorRef` is `^{CGColor=}`, never a bare `^v` (`*const c_void`
/// is rejected by objc2 at runtime for `CGColor`/`colorWithCGColor:`).
#[repr(C)]
#[allow(dead_code)] // only ever handled behind a pointer
struct CGColor {
    _inner: [u8; 0],
}

// SAFETY: mirrors the generated `CGColor` encoding in
// objc2-core-graphics (`cf_objc2_type` named `"CGColor"`).
unsafe impl Encode for CGColor {
    const ENCODING: Encoding = Encoding::Struct("CGColor", &[]);
}

// SAFETY: mirror of the `Encode` impl above.
unsafe impl RefEncode for CGColor {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
}

/// Events from AppKit to the transcript entity. `Action` and `Link`
/// only ever originate from an explicit mouse click.
#[derive(Debug)]
pub(crate) enum NativeMsg {
    /// The clip view bounds changed (user or programmatic scroll,
    /// or a viewport size change from layout/resize). Carries the
    /// viewport size at notification time.
    BoundsChanged {
        viewport_width: f64,
        viewport_height: f64,
    },
    /// A run carrying an action attribute was clicked. The string is
    /// the raw attribute value; the entity decodes it.
    Action(String),
    /// A link was clicked. The entity re-validates the scheme before
    /// opening anything.
    Link(String),
}

/// One table cell to verify in [`NativeTranscript::measure_table`]:
/// where it lives in the joined document, what text the transcript
/// rendered there, and which palette tokens its run and block
/// backgrounds must carry. All derived from the transcript's own
/// rendered cells — never from expected fixture strings.
pub(crate) struct TableCellCheck {
    pub range: (usize, usize),
    pub text: String,
    pub table: usize,
    pub row: usize,
    pub column: usize,
    pub alignment: CellAlignment,
    pub fg: u32,
    pub bg: Option<u32>,
    pub block_bg: Option<u32>,
}

/// The live AppKit objects: the scroll view handed to GPUI plus its
/// document text view and the bounds observer.
pub(crate) struct NativeTranscript {
    scroll: Retained<AnyObject>,
    text_view: Retained<AnyObject>,
    observer: Retained<AnyObject>,
    /// Palette the attributed ranges were last built with. Interior
    /// mutability because every builder takes `&self`.
    palette: Cell<Palette>,
}

impl NativeTranscript {
    /// Build the scroll/text views and wire the sender ivars.
    ///
    /// # Safety
    ///
    /// Must run on the main thread with AppKit available, which holds
    /// inside GPUI rendering on macOS. Callers gate this to real
    /// (non-test) apps.
    pub(crate) unsafe fn new(
        sender: tokio::sync::mpsc::UnboundedSender<NativeMsg>,
        palette: Palette,
    ) -> Self {
        // SAFETY: AppKit classes are used as documented and every
        // pointer passed here is a live object owned by a `Retained`.
        unsafe {
            let frame = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(640.0, 400.0));
            let scroll_alloc: Allocated<AnyObject> = msg_send![class!(NSScrollView), alloc];
            let scroll: Retained<AnyObject> = msg_send![scroll_alloc, initWithFrame: frame];
            let _: () = msg_send![&*scroll, setHasVerticalScroller: true];
            let _: () = msg_send![&*scroll, setHasHorizontalScroller: false];
            let _: () = msg_send![&*scroll, setBorderType: NO_BORDER];

            let content: CGSize = msg_send![&*scroll, contentSize];
            let text_frame = CGRect::new(CGPoint::new(0.0, 0.0), content);
            let view_alloc: Allocated<AnyObject> = msg_send![transcript_text_view_class(), alloc];
            let text_view: Retained<AnyObject> = msg_send![view_alloc, initWithFrame: text_frame];
            // Install the sender before any delegate callback can fire.
            install_sender(&text_view, sender.clone());

            let _: () = msg_send![&*text_view, setEditable: false];
            let _: () = msg_send![&*text_view, setSelectable: true];
            let _: () = msg_send![&*text_view, setAllowsUndo: false];
            let _: () = msg_send![&*text_view, setRichText: true];
            let _: () =
                msg_send![&*text_view, setTextContainerInset: CGSize::new(INSET_X, INSET_Y)];

            let container: *mut AnyObject = msg_send![&*text_view, textContainer];
            if !container.is_null() {
                let _: () = msg_send![container, setWidthTracksTextView: true];
                let _: () = msg_send![container, setLineFragmentPadding: 0.0_f64];
            }
            let _: () = msg_send![&*text_view, setHorizontallyResizable: false];
            let _: () = msg_send![&*text_view, setVerticallyResizable: true];
            let _: () = msg_send![&*text_view, setAutoresizingMask: WIDTH_SIZABLE];

            let _: () = msg_send![&*scroll, setDocumentView: &*text_view];
            // The text view is its own delegate (weak, so no cycle).
            let _: () = msg_send![&*text_view, setDelegate: &*text_view];
            let label = ns_string_from_str("Transcript");
            let _: () = msg_send![&*text_view, setAccessibilityLabel: &*label];

            // Observe clip-view bounds so scroll-ups are reported.
            let clip_view: *mut AnyObject = msg_send![&*scroll, contentView];
            // Pin appearance and opaque paper surfaces before the first
            // draw, so a dark window never shows light colors (or the
            // window showing through a transparent text view).
            apply_view_style(&scroll, clip_view, &text_view, palette);
            let _: () = msg_send![clip_view, setPostsBoundsChangedNotifications: true];
            let obs_alloc: Allocated<AnyObject> = msg_send![bounds_observer_class(), alloc];
            let observer: Retained<AnyObject> = msg_send![obs_alloc, init];
            install_sender(&observer, sender);
            let center: *mut AnyObject = msg_send![class!(NSNotificationCenter), defaultCenter];
            let name = ns_string_from_str("NSViewBoundsDidChangeNotification");
            let _: () = msg_send![center, addObserver: &*observer,
                selector: sel!(boundsChanged:),
                name: &*name,
                object: clip_view];

            Self {
                scroll,
                text_view,
                observer,
                palette: Cell::new(palette),
            }
        }
    }

    /// Pointer for `gpui::NativeView::new`.
    pub(crate) fn as_void_ptr(&self) -> NonNull<c_void> {
        NonNull::from(&*self.scroll).cast()
    }

    /// Switch every surface and attributed range to `palette`: view
    /// appearance/backgrounds/caret/selection first, then a full
    /// rebuild of all ranges from `segments`. The selection range is
    /// preserved (clamped to the rebuilt document); the caller owns
    /// scroll-anchor restoration, which is purely geometric.
    pub(crate) fn apply_palette(&self, palette: Palette, segments: &[RenderedSegment]) {
        let selection = self.selected_range();
        self.palette.set(palette);
        // SAFETY: the views are live for as long as `self` is.
        unsafe {
            let clip_view: *mut AnyObject = msg_send![&*self.scroll, contentView];
            apply_view_style(&self.scroll, clip_view, &self.text_view, palette);
        }
        self.set_all(segments);
        self.set_selected_range(selection);
    }

    /// Current selection as `(location, length)` in UTF-16 units.
    pub(crate) fn selected_range(&self) -> (usize, usize) {
        // SAFETY: the text view is live for as long as `self` is.
        unsafe {
            let range: NSRange = msg_send![&*self.text_view, selectedRange];
            (range.location, range.length)
        }
    }

    /// Restore a selection, clamped to the current document.
    pub(crate) fn set_selected_range(&self, selection: (usize, usize)) {
        // SAFETY: the text view is live for as long as `self` is.
        unsafe {
            let len = self.storage_len();
            let location = selection.0.min(len);
            let length = selection.1.min(len - location);
            let _: () = msg_send![&*self.text_view,
                setSelectedRange: NSRange { location, length }];
        }
    }

    /// Verify `(start, len)` (UTF-16 units) is a real selectable
    /// range of stored text: select it, write the selection to a
    /// private unique-name pasteboard through the text view's own
    /// `writeSelectionToPasteboard:types:`, read the plain string
    /// back and compare it byte-for-byte with the stored substring,
    /// then release the private pasteboard globally. The general
    /// pasteboard is never accessed. The prior selection is restored
    /// on every path. Empty or out-of-bounds ranges return `false`
    /// with the selection untouched.
    ///
    /// The plain types offered are the ones the text view itself
    /// advertises through `writablePasteboardTypes` (plus the fixed
    /// plain set, always including legacy `NSStringPboardType`):
    /// the view writes nothing for a type it does not support, so a
    /// hardcoded type can silently copy nothing. Each candidate
    /// gets a fresh private board. The assertion is never weakened:
    /// only a byte-for-byte readback of the stored substring counts
    /// as success. Every failure logs one numeric diagnostics line
    /// (see [`SelectionCopyDiag`]); when no candidate matches, a
    /// control probe (`declareTypes` + `setString` of a fixed
    /// constant, read back) runs on a private board to separate a
    /// view-copy failure from a pasteboard-mechanism failure. The
    /// control never turns a failed copy into a pass.
    pub(crate) fn selection_roundtrip(&self, start: usize, len: usize) -> bool {
        match self.copy_selection_plain(start, len) {
            Ok(copy) if copy.diag.exact => true,
            Ok(copy) => {
                copy.diag.log(start, len);
                false
            }
            Err(diag) => {
                diag.log(start, len);
                false
            }
        }
    }

    /// Copy `(start, len)` (UTF-16 units) to a private pasteboard
    /// through the text view and read the plain string back.
    ///
    /// Returns the first candidate whose readback is byte-identical
    /// to the stored substring (`diag.exact`), or, when none is,
    /// the first readable readback with `exact` false. `Err` only
    /// when nothing readable came back or the range/selection/
    /// storage checks failed. The prior selection is restored on
    /// every path. Only private unique-name boards are touched.
    fn copy_selection_plain(
        &self,
        start: usize,
        len: usize,
    ) -> Result<SelectionCopy, SelectionCopyDiag> {
        let mut diag = SelectionCopyDiag {
            candidate: -1,
            control_declare: -1,
            ..SelectionCopyDiag::default()
        };
        if len == 0 {
            diag.code = 90;
            return Err(diag);
        }
        let Some(end) = start.checked_add(len) else {
            diag.code = 91;
            return Err(diag);
        };
        if end > self.storage_len() {
            diag.code = 91;
            diag.want_len = len;
            return Err(diag);
        }
        diag.want_len = len;
        let saved = self.selected_range();
        // The closure keeps the selection restore on every exit.
        let result = (|| -> Result<SelectionCopy, SelectionCopyDiag> {
            let mut diag = diag;
            // SAFETY: AppKit calls on the main thread with live
            // views. `pasteboardWithUniqueName`, `declareTypes:`,
            // `setString:forType:`, `arrayWithObject:`,
            // `writablePasteboardTypes`,
            // `writeSelectionToPasteboard:types:`, `stringForType:`,
            // and `releaseGlobally` are the SDK selectors on
            // NSTextView/NSPasteboard (verified against the macOS
            // SDK headers); every board here is private to this
            // process and is released globally before its reference
            // is dropped. The general pasteboard is never accessed.
            unsafe {
                let _: () = msg_send![&*self.text_view,
                    setSelectedRange: NSRange { location: start, length: len }];
                let got: NSRange = msg_send![&*self.text_view, selectedRange];
                if got.location != start || got.length != len {
                    diag.code = 2;
                    diag.back_len = got.length;
                    return Err(diag);
                }
                let storage = self.storage();
                let full_string: *mut AnyObject = msg_send![storage, string];
                if full_string.is_null() {
                    diag.code = 3;
                    return Err(diag);
                }
                let sub: *mut AnyObject = msg_send![full_string,
                    substringWithRange: NSRange { location: start, length: len }];
                if sub.is_null() {
                    diag.code = 3;
                    return Err(diag);
                }
                let sub_len: usize = msg_send![sub, length];
                if sub_len != len {
                    diag.code = 3;
                    diag.back_len = sub_len;
                    return Err(diag);
                }
                let expected_utf8: *const c_char = msg_send![sub, UTF8String];
                if expected_utf8.is_null() {
                    diag.code = 3;
                    return Err(diag);
                }

                // Supported plain types, in the order the text view
                // advertises them (see `plain_board_candidates`).
                let writable_raw: *mut AnyObject =
                    msg_send![&*self.text_view, writablePasteboardTypes];
                if writable_raw.is_null() {
                    diag.code = 4;
                    return Err(diag);
                }
                let writable_count: usize = msg_send![writable_raw, count];
                let mut writable: Vec<String> = Vec::new();
                for i in 0..writable_count {
                    let elem: *mut AnyObject =
                        msg_send![writable_raw, objectAtIndex: i];
                    if elem.is_null() {
                        continue;
                    }
                    let utf8: *const c_char = msg_send![elem, UTF8String];
                    if !utf8.is_null() {
                        writable.push(CStr::from_ptr(utf8).to_string_lossy().into_owned());
                    }
                }
                let writable_refs: Vec<&str> =
                    writable.iter().map(String::as_str).collect();
                let candidates = plain_board_candidates(&writable_refs);

                let mut first_readable: Option<(String, SelectionCopyDiag)> = None;
                let mut any_board = false;
                for &candidate in &candidates {
                    let board_raw: *mut AnyObject =
                        msg_send![class!(NSPasteboard), pasteboardWithUniqueName];
                    let Some(board) = retain_raw(board_raw) else {
                        continue;
                    };
                    any_board = true;
                    let type_ns = ns_string_from_str(PLAIN_PBOARD_TYPES[candidate]);
                    // The singular `type:` variant assumes the type
                    // is already declared on the board, so a fresh
                    // private board would silently receive nothing.
                    // The `types:` variant declares the types first,
                    // then writes.
                    let types_raw: *mut AnyObject =
                        msg_send![class!(NSArray), arrayWithObject: &*type_ns];
                    let Some(types) = retain_raw(types_raw) else {
                        let _: () = msg_send![&*board, releaseGlobally];
                        continue;
                    };
                    let wrote: bool = msg_send![&*self.text_view,
                        writeSelectionToPasteboard: &*board,
                        types: &*types];
                    if wrote {
                        diag.wrote_mask |= 1u32 << candidate;
                    }
                    let mut back: *mut AnyObject =
                        msg_send![&*board, stringForType: &*type_ns];
                    if back.is_null() && candidate != 0 {
                        // The board may hold the plain string under
                        // the utf8 type even when asked for a legacy
                        // or plain-text type.
                        let utf8_ns = ns_string_from_str(PLAIN_PBOARD_TYPES[0]);
                        back = msg_send![&*board, stringForType: &*utf8_ns];
                    }
                    if !back.is_null() {
                        let back_len: usize = msg_send![back, length];
                        let back_utf8: *const c_char = msg_send![back, UTF8String];
                        if !back_utf8.is_null() {
                            let exact = CStr::from_ptr(back_utf8)
                                == CStr::from_ptr(expected_utf8);
                            let copied = CStr::from_ptr(back_utf8)
                                .to_string_lossy()
                                .into_owned();
                            let mut cand_diag = diag;
                            cand_diag.candidate = candidate as i64;
                            cand_diag.back_len = back_len;
                            cand_diag.exact = exact;
                            let _: () = msg_send![&*board, releaseGlobally];
                            if exact {
                                return Ok(SelectionCopy {
                                    copied,
                                    diag: cand_diag,
                                });
                            }
                            if first_readable.is_none() {
                                first_readable = Some((copied, cand_diag));
                            }
                            continue;
                        }
                    }
                    let _: () = msg_send![&*board, releaseGlobally];
                }

                // No exact readback: run the control probe on a
                // fresh private board so the failure separates into
                // "view wrote nothing/wrong" versus "pasteboard
                // mechanism itself failed". Diagnostic only.
                diag.code = if first_readable.is_some() { 6 } else { 5 };
                if any_board {
                    let board_raw: *mut AnyObject =
                        msg_send![class!(NSPasteboard), pasteboardWithUniqueName];
                    if let Some(board) = retain_raw(board_raw) {
                        let utf8_ns = ns_string_from_str(PLAIN_PBOARD_TYPES[0]);
                        let types_raw: *mut AnyObject =
                            msg_send![class!(NSArray), arrayWithObject: &*utf8_ns];
                        if let Some(types) = retain_raw(types_raw) {
                            let declare: isize = msg_send![&*board,
                                declareTypes: &*types,
                                owner: std::ptr::null::<AnyObject>()];
                            diag.control_declare = declare as i64;
                        }
                        let control_ns = ns_string_from_str(SELECTION_CONTROL_TEXT);
                        diag.control_set = msg_send![&*board,
                            setString: &*control_ns,
                            forType: &*utf8_ns];
                        let back: *mut AnyObject =
                            msg_send![&*board, stringForType: &*utf8_ns];
                        if !back.is_null() {
                            diag.control_back_len = msg_send![back, length];
                            let back_utf8: *const c_char =
                                msg_send![back, UTF8String];
                            diag.control_match = !back_utf8.is_null()
                                && CStr::from_ptr(back_utf8).to_bytes()
                                    == SELECTION_CONTROL_TEXT.as_bytes();
                        }
                        let _: () = msg_send![&*board, releaseGlobally];
                    }
                } else {
                    diag.code = 1;
                }
                match first_readable {
                    Some((copied, mut cand_diag)) => {
                        cand_diag.code = 6;
                        cand_diag.wrote_mask = diag.wrote_mask;
                        cand_diag.control_declare = diag.control_declare;
                        cand_diag.control_set = diag.control_set;
                        cand_diag.control_match = diag.control_match;
                        cand_diag.control_back_len = diag.control_back_len;
                        Ok(SelectionCopy {
                            copied,
                            diag: cand_diag,
                        })
                    }
                    None => Err(diag),
                }
            }
        })();
        self.set_selected_range(saved);
        result
    }

    /// Whether the document actually stored in the text view contains
    /// `needle`. Reads `textStorage.string` in place; the needle is
    /// never part of any log or error.
    pub(crate) fn stored_text_contains(&self, needle: &str) -> bool {
        // SAFETY: the text storage is live for as long as `self` is.
        unsafe {
            let storage = self.storage();
            let string: *mut AnyObject = msg_send![storage, string];
            if string.is_null() {
                return false;
            }
            let ns_needle = ns_string_from_str(needle);
            msg_send![string, containsString: &*ns_needle]
        }
    }

    /// Verify captured table cells against the live text view:
    /// every cell's measured glyph bounds are positive, inside the
    /// container, pairwise non-overlapping, ordered within rows and
    /// aligned within columns; at least one cell wraps past one
    /// line; every cell round-trips through the real selection and
    /// its stored substring equals the expected cell text; stored
    /// run colors, cell-block backgrounds, paragraph alignment, and
    /// column counts match `palette` and the check metadata. With
    /// `require_attached` the scroll view must also belong to a
    /// window (the real attached timeline, not an offscreen proof).
    /// The selection is restored on every path. Errors carry static
    /// labels only, never document text.
    pub(crate) fn measure_table(
        &self,
        cells: &[TableCellCheck],
        palette: Palette,
        require_attached: bool,
    ) -> Result<(), String> {
        if cells.is_empty() {
            return Err("table: no cells to measure".to_string());
        }
        // Expected column count per table, derived from the checks.
        let mut columns_per_table: HashMap<usize, usize> = HashMap::new();
        for cell in cells {
            let entry = columns_per_table.entry(cell.table).or_insert(0);
            *entry = (*entry).max(cell.column + 1);
        }
        // SAFETY: the views are live for as long as `self` is; this
        // runs on the main thread like every other AppKit touch.
        unsafe {
            if require_attached {
                let window: *mut AnyObject = msg_send![&*self.scroll, window];
                if window.is_null() {
                    return Err("table: scroll view not attached to a window".to_string());
                }
            }
            let selectable: bool = msg_send![&*self.text_view, isSelectable];
            let editable: bool = msg_send![&*self.text_view, isEditable];
            if !selectable || editable {
                return Err("table: text view is not selectable read-only".to_string());
            }
            let want_appearance = if palette.dark {
                "NSAppearanceNameDarkAqua"
            } else {
                "NSAppearanceNameAqua"
            };
            if effective_appearance_name(&self.text_view) != want_appearance {
                return Err("table: effective appearance mismatch".to_string());
            }
            let paper_color: *mut AnyObject = msg_send![&*self.scroll, backgroundColor];
            if !token_matches(srgb_components(paper_color), palette.paper) {
                return Err("table: paper color mismatch".to_string());
            }
            let storage = self.storage();
            let storage_len = self.storage_len();
            // `substringWithRange:` is not implemented by
            // `NSTextStorage`'s concrete class, so take substrings
            // off the plain `NSString` instead (same read as
            // `stored_text_contains`).
            let full_string: *mut AnyObject = msg_send![storage, string];
            let layout: *mut AnyObject = msg_send![&*self.text_view, layoutManager];
            let container: *mut AnyObject = msg_send![&*self.text_view, textContainer];
            if storage.is_null()
                || full_string.is_null()
                || layout.is_null()
                || container.is_null()
            {
                return Err("table: storage or layout unavailable".to_string());
            }
            let _: () = msg_send![layout, ensureLayoutForTextContainer: container];
            let container_size: CGSize = msg_send![container, size];
            let available_width = if container_size.width > 0.0 {
                container_size.width
            } else {
                let frame: CGRect = msg_send![&*self.text_view, frame];
                (frame.size.width - INSET_X * 2.0).max(0.0)
            };
            if available_width <= 0.0 {
                return Err("table: container has no width".to_string());
            }

            let saved_selection = self.selected_range();
            // Measured `rect` + first-glyph height per cell, in
            // check order. The closure keeps the selection restore
            // on every exit path.
            let mut measured: Vec<(usize, usize, usize, CGRect, f64)> = Vec::new();
            let result: Result<(), String> = (|| {
                for cell in cells {
                    let (loc, len) = cell.range;
                    let end = loc.checked_add(len);
                    if len == 0 || end.is_none_or(|e| e > storage_len) {
                        return Err("table: cell range outside document".to_string());
                    }
                    let glyph_range: NSRange = msg_send![layout,
                        glyphRangeForCharacterRange: NSRange { location: loc, length: len },
                        actualCharacterRange: std::ptr::null_mut::<NSRange>()];
                    let rect: CGRect = msg_send![layout,
                        boundingRectForGlyphRange: glyph_range,
                        inTextContainer: container];
                    if rect.size.width <= 0.5 || rect.size.height <= 0.5 {
                        return Err("table: cell has no measured glyph bounds".to_string());
                    }
                    if rect.origin.x < -0.5
                        || rect.origin.x + rect.size.width > available_width + 1.5
                    {
                        return Err("table: cell bounds outside container".to_string());
                    }
                    let first_range: NSRange = msg_send![layout,
                        glyphRangeForCharacterRange: NSRange { location: loc, length: 1 },
                        actualCharacterRange: std::ptr::null_mut::<NSRange>()];
                    let first_rect: CGRect = msg_send![layout,
                        boundingRectForGlyphRange: first_range,
                        inTextContainer: container];

                    let attrs: *mut AnyObject = msg_send![storage,
                        attributesAtIndex: loc,
                        effectiveRange: std::ptr::null_mut::<NSRange>()];
                    if attrs.is_null() {
                        return Err("table: cell attributes missing".to_string());
                    }
                    let style_key = ns_string_from_str("NSParagraphStyle");
                    let style: *mut AnyObject = msg_send![attrs, objectForKey: &*style_key];
                    if style.is_null() {
                        return Err("table: cell paragraph style missing".to_string());
                    }
                    let alignment: isize = msg_send![style, alignment];
                    let want_alignment: isize = match cell.alignment {
                        CellAlignment::Left => 0,
                        CellAlignment::Right => 1,
                        CellAlignment::Center => 2,
                    };
                    if alignment != want_alignment {
                        return Err("table: cell alignment mismatch".to_string());
                    }
                    let blocks: *mut AnyObject = msg_send![style, textBlocks];
                    if blocks.is_null() {
                        return Err("table: cell text blocks missing".to_string());
                    }
                    let block_count: usize = msg_send![blocks, count];
                    if block_count == 0 {
                        return Err("table: cell has no text block".to_string());
                    }
                    let block: *mut AnyObject = msg_send![blocks, objectAtIndex: 0_usize];
                    if block.is_null() {
                        return Err("table: cell text block missing".to_string());
                    }
                    let table_obj: *mut AnyObject = msg_send![block, table];
                    if table_obj.is_null() {
                        return Err("table: cell block table missing".to_string());
                    }
                    let columns: isize = msg_send![table_obj, numberOfColumns];
                    let want_columns =
                        columns_per_table.get(&cell.table).copied().unwrap_or(0) as isize;
                    if columns != want_columns {
                        return Err("table: column count mismatch".to_string());
                    }
                    let block_bg: *mut AnyObject = msg_send![block, backgroundColor];
                    match cell.block_bg {
                        Some(token) => {
                            if !token_matches(srgb_components(block_bg), token) {
                                return Err("table: header block background mismatch".to_string());
                            }
                        }
                        None => {
                            if !block_bg.is_null() {
                                return Err("table: body cell unexpectedly shaded".to_string());
                            }
                        }
                    }

                    let fg_color = storage_color(self, loc, "NSColor");
                    if !token_matches(srgb_components(fg_color), cell.fg) {
                        return Err("table: cell text color mismatch".to_string());
                    }
                    match cell.bg {
                        Some(token) => {
                            let bg_color = storage_color(self, loc, "NSBackgroundColor");
                            if !token_matches(srgb_components(bg_color), token) {
                                return Err("table: cell run background mismatch".to_string());
                            }
                        }
                        None => {
                            let bg_color = storage_color(self, loc, "NSBackgroundColor");
                            if !bg_color.is_null() {
                                return Err("table: cell run background unexpected".to_string());
                            }
                        }
                    }

                    // Selectable: the real selection round-trips the
                    // cell range and the stored substring is the
                    // cell text the transcript derived from its own
                    // rendered plain text.
                    let _: () = msg_send![&*self.text_view,
                        setSelectedRange: NSRange { location: loc, length: len }];
                    let got: NSRange = msg_send![&*self.text_view, selectedRange];
                    if got.location != loc || got.length != len {
                        return Err("table: selection round-trip failed".to_string());
                    }
                    let sub: *mut AnyObject = msg_send![full_string,
                        substringWithRange: NSRange { location: loc, length: len }];
                    if sub.is_null() {
                        return Err("table: cell substring missing".to_string());
                    }
                    let utf8: *const c_char = msg_send![sub, UTF8String];
                    if utf8.is_null() {
                        return Err("table: cell substring unreadable".to_string());
                    }
                    if CStr::from_ptr(utf8).to_string_lossy() != cell.text {
                        return Err("table: stored cell text mismatch".to_string());
                    }
                    measured.push((
                        cell.table,
                        cell.row,
                        cell.column,
                        rect,
                        first_rect.size.height,
                    ));
                }
                Ok(())
            })();
            self.set_selected_range(saved_selection);
            result?;

            // Wrapping: at least one cell spans beyond its first
            // glyph's line height.
            let any_wrap = measured
                .iter()
                .any(|(_, _, _, rect, first_h)| *first_h > 0.0 && rect.size.height > first_h * 1.4);
            if !any_wrap {
                return Err("table: no cell wraps to a second line".to_string());
            }

            let overlaps = |a: &CGRect, b: &CGRect| -> bool {
                let x_overlap = (a.origin.x + a.size.width).min(b.origin.x + b.size.width)
                    - a.origin.x.max(b.origin.x);
                let y_overlap = (a.origin.y + a.size.height).min(b.origin.y + b.size.height)
                    - a.origin.y.max(b.origin.y);
                x_overlap > 0.5 && y_overlap > 0.5
            };
            for i in 0..measured.len() {
                for j in (i + 1)..measured.len() {
                    let (ta, ra, ca, rect_a, _) = &measured[i];
                    let (tb, rb, cb, rect_b, _) = &measured[j];
                    if ta != tb {
                        continue;
                    }
                    if overlaps(rect_a, rect_b) {
                        return Err("table: cell bounds overlap".to_string());
                    }
                    // Same row: columns disjoint and left-to-right.
                    if ra == rb && ca != cb {
                        let (left, right) = if ca < cb {
                            (rect_a, rect_b)
                        } else {
                            (rect_b, rect_a)
                        };
                        if left.origin.x + left.size.width > right.origin.x + 0.5 {
                            return Err("table: row cells not disjoint in column order".to_string());
                        }
                    }
                    // Same column: x intervals substantially overlap
                    // (aligned) across rows. Short centered cells
                    // sit inside wider ones, so interval overlap of
                    // the narrower cell is the right measure.
                    if ca == cb && ra != rb {
                        let overlap_x = (rect_a.origin.x + rect_a.size.width)
                            .min(rect_b.origin.x + rect_b.size.width)
                            - rect_a.origin.x.max(rect_b.origin.x);
                        let narrower = rect_a.size.width.min(rect_b.size.width);
                        let aligned = (rect_a.origin.x - rect_b.origin.x).abs() <= 2.0
                            || (narrower > 0.0 && overlap_x / narrower >= 0.4);
                        if !aligned {
                            return Err("table: column cells misaligned".to_string());
                        }
                    }
                }
            }
            Ok(())
        }
    }

    fn storage(&self) -> *mut AnyObject {
        // SAFETY: the text view is live for as long as `self` is.
        unsafe { msg_send![&*self.text_view, textStorage] }
    }

    fn storage_len(&self) -> usize {
        // SAFETY: as above.
        unsafe { msg_send![self.storage(), length] }
    }

    /// Replace the whole document with `segments` joined by blank
    /// lines. Used on thread switches and history replacement only.
    /// The current selection is preserved (clamped to the rebuilt
    /// document), matching [`Self::apply_palette`].
    pub(crate) fn set_all(&self, segments: &[RenderedSegment]) {
        let selection = self.selected_range();
        // SAFETY: the text storage is live for as long as `self` is.
        unsafe {
            let storage = self.storage();
            let ms_alloc: Allocated<AnyObject> =
                msg_send![class!(NSMutableAttributedString), alloc];
            let ms: Retained<AnyObject> = msg_send![ms_alloc, init];
            let palette = self.palette.get();
            for (i, seg) in segments.iter().enumerate() {
                let mut ctx = AttrContext::new(seg);
                if i > 0 {
                    let sep = attributed_string(
                        &Run::plain("\n\n", Style::Body),
                        &seg.id,
                        palette,
                        &mut ctx,
                    );
                    let _: () = msg_send![&*ms, appendAttributedString: &*sep];
                }
                for (run_index, run) in seg.runs.iter().enumerate() {
                    ctx.current = run_index;
                    let attr = attributed_string(run, &seg.id, palette, &mut ctx);
                    let _: () = msg_send![&*ms, appendAttributedString: &*attr];
                }
            }
            let _: () = msg_send![storage, beginEditing];
            let len = self.storage_len();
            let _: () = msg_send![storage,
                replaceCharactersInRange: NSRange { location: 0, length: len },
                withAttributedString: &*ms];
            let _: () = msg_send![storage, endEditing];
        }
        self.set_selected_range(selection);
        self.sync_frame_height();
    }

    /// Replace one segment's range with its new rendering. Only the
    /// edited range is invalidated by TextKit; surrounding segments
    /// keep their layout. A selection in the prose outside the range
    /// is preserved exactly (shifted by the length delta when the
    /// edit is above it); a selection inside the range maps onto the
    /// replacement text.
    pub(crate) fn replace_segment(&self, start: usize, old_len: usize, seg: &RenderedSegment) {
        let selection = self.selected_range();
        // SAFETY: the text storage is live for as long as `self` is.
        unsafe {
            let storage = self.storage();
            let ns = ns_string_from_str(&seg.plain);
            let _: () = msg_send![storage, beginEditing];
            let _: () = msg_send![storage,
                replaceCharactersInRange: NSRange { location: start, length: old_len },
                withString: &*ns];
            apply_run_attrs(storage, start, seg, self.palette.get());
            let _: () = msg_send![storage, endEditing];
        }
        self.set_selected_range(map_selection_after_replace(
            selection,
            start,
            old_len,
            seg.utf16_len(),
        ));
        self.sync_frame_height();
    }

    /// Append one segment at the end (with the blank-line separator
    /// when the document is non-empty). The current selection is
    /// preserved verbatim: appending below it never moves it.
    pub(crate) fn append_segment(&self, seg: &RenderedSegment) {
        let selection = self.selected_range();
        // SAFETY: as above.
        unsafe {
            let storage = self.storage();
            let len = self.storage_len();
            let insert = if len == 0 {
                seg.plain.clone()
            } else {
                format!("\n\n{}", seg.plain)
            };
            let base = if len == 0 { 0 } else { len + 2 };
            let ns = ns_string_from_str(&insert);
            let _: () = msg_send![storage, beginEditing];
            let _: () = msg_send![storage,
                replaceCharactersInRange: NSRange { location: len, length: 0 },
                withString: &*ns];
            if len > 0 {
                // Inserted text inherits the attributes of the
                // preceding character. When the previous segment is
                // a spacer, its exact-height paragraph style would
                // otherwise stretch the blank separator paragraph to
                // the spacer height as well; restyle the separator
                // to the plain body attributes used everywhere else.
                let mut ctx = AttrContext::new(seg);
                let sep_dict = ctx.dict_for(
                    &Run::plain("\n\n", Style::Body),
                    &seg.id,
                    self.palette.get(),
                );
                let _: () = msg_send![storage,
                    setAttributes: &*sep_dict,
                    range: NSRange { location: len, length: 2 }];
            }
            apply_run_attrs(storage, base, seg, self.palette.get());
            let _: () = msg_send![storage, endEditing];
        }
        self.set_selected_range(selection);
        self.sync_frame_height();
    }

    /// Force layout and size the text view's frame to the laid-out
    /// content height, so document height is exact before any scroll
    /// computation reads it.
    pub(crate) fn sync_frame_height(&self) {
        // SAFETY: the views are live for as long as `self` is.
        unsafe {
            let layout: *mut AnyObject = msg_send![&*self.text_view, layoutManager];
            let container: *mut AnyObject = msg_send![&*self.text_view, textContainer];
            if layout.is_null() || container.is_null() {
                return;
            }
            let _: () = msg_send![layout, ensureLayoutForTextContainer: container];
            let used: CGRect = msg_send![layout, usedRectForTextContainer: container];
            let frame: CGRect = msg_send![&*self.text_view, frame];
            let height = used.size.height + INSET_Y * 2.0;
            if (frame.size.height - height).abs() > 0.5 && frame.size.width > 0.0 {
                let new_frame = CGRect::new(
                    CGPoint::new(0.0, 0.0),
                    CGSize::new(frame.size.width, height),
                );
                let _: () = msg_send![&*self.text_view, setFrame: new_frame];
            }
        }
    }

    fn clip_view(&self) -> *mut AnyObject {
        // SAFETY: the scroll view is live for as long as `self` is.
        unsafe { msg_send![&*self.scroll, contentView] }
    }

    /// Current scroll origin Y in points (0 = top; the document view
    /// is flipped).
    pub(crate) fn origin_y(&self) -> f64 {
        // SAFETY: as above.
        unsafe {
            let bounds: CGRect = msg_send![self.clip_view(), bounds];
            bounds.origin.y
        }
    }

    fn set_origin_y(&self, y: f64) {
        self.sync_frame_height();
        // SAFETY: as above.
        unsafe {
            let clip = self.clip_view();
            let _: () = msg_send![clip, setBoundsOrigin: CGPoint::new(0.0, y.max(0.0))];
            let _: () = msg_send![&*self.scroll, reflectScrolledClipView: clip];
        }
    }

    /// Total document height in points (laid-out text + insets).
    pub(crate) fn document_height(&self) -> f64 {
        self.sync_frame_height();
        // SAFETY: as above.
        unsafe {
            let frame: CGRect = msg_send![&*self.text_view, frame];
            frame.size.height
        }
    }

    /// Visible height of the clip view in points.
    fn viewport_height(&self) -> f64 {
        // SAFETY: as above.
        unsafe {
            let bounds: CGRect = msg_send![self.clip_view(), bounds];
            bounds.size.height
        }
    }

    /// `(distance from the bottom, maximum scroll travel)` in
    /// points. Measurement only: the scroll origin is never
    /// changed here.
    pub(crate) fn bottom_metrics(&self) -> (f64, f64) {
        let document_height = self.document_height();
        let viewport_height = self.viewport_height();
        let distance =
            super::distance_from_bottom(self.origin_y(), document_height, viewport_height);
        (
            distance,
            super::max_scroll_travel(document_height, viewport_height),
        )
    }

    /// Current clip-view bounds size in points.
    pub(crate) fn viewport_size(&self) -> (f64, f64) {
        // SAFETY: as above.
        unsafe {
            let bounds: CGRect = msg_send![self.clip_view(), bounds];
            (bounds.size.width, bounds.size.height)
        }
    }

    /// Points between the viewport's bottom edge and the document
    /// end; 0 when at (or effectively at) the bottom.
    pub(crate) fn distance_from_bottom(&self) -> f64 {
        self.bottom_metrics().0
    }

    /// Scroll so the document end is visible.
    pub(crate) fn scroll_to_bottom(&self) {
        self.set_origin_y(self.bottom_metrics().1);
    }

    /// UTF-16 character index at the top of the viewport. This is
    /// the scroll anchor: mapping it before an edit and restoring
    /// its glyph position after the edit preserves what the user is
    /// reading across prepends and range replacements above them.
    pub(crate) fn top_utf16_index(&self) -> usize {
        // SAFETY: the views are live for as long as `self` is.
        unsafe {
            if self.storage_len() == 0 {
                return 0;
            }
            let y = self.origin_y() + 2.0;
            let index: usize = msg_send![&*self.text_view,
                characterIndexForInsertionAtPoint: CGPoint::new(INSET_X, y)];
            index
        }
    }

    /// Scroll so the glyph at UTF-16 `index` sits at the viewport
    /// top (clamped to the document bounds).
    pub(crate) fn scroll_top_to_utf16(&self, index: usize) {
        self.sync_frame_height();
        // SAFETY: the views are live for as long as `self` is.
        unsafe {
            let len = self.storage_len();
            if len == 0 {
                self.set_origin_y(0.0);
                return;
            }
            let index = index.min(len - 1);
            let layout: *mut AnyObject = msg_send![&*self.text_view, layoutManager];
            let container: *mut AnyObject = msg_send![&*self.text_view, textContainer];
            if layout.is_null() || container.is_null() {
                return;
            }
            let glyph_range: NSRange = msg_send![layout,
                glyphRangeForCharacterRange: NSRange { location: index, length: 1 },
                actualCharacterRange: std::ptr::null_mut::<NSRange>()];
            let rect: CGRect = msg_send![layout,
                boundingRectForGlyphRange: glyph_range,
                inTextContainer: container];
            let origin: CGPoint = msg_send![&*self.text_view, textContainerOrigin];
            let y = (origin.y + rect.origin.y).max(0.0);
            self.set_origin_y(y);
        }
    }

    /// Document-view Y of the top of the line fragment containing
    /// UTF-16 `utf16` (clamped to the last character), including
    /// `textContainerOrigin`; `None` for an empty document or
    /// unavailable layout. This is the line-fragment top, not the
    /// glyph bounding-rect top `scroll_top_to_utf16` uses.
    fn line_fragment_top_y(&self, utf16: usize) -> Option<f64> {
        // SAFETY: the views are live for as long as `self` is.
        unsafe {
            let len = self.storage_len();
            if len == 0 {
                return None;
            }
            let index = utf16.min(len - 1);
            let layout: *mut AnyObject = msg_send![&*self.text_view, layoutManager];
            let container: *mut AnyObject = msg_send![&*self.text_view, textContainer];
            if layout.is_null() || container.is_null() {
                return None;
            }
            let _: () = msg_send![layout, ensureLayoutForTextContainer: container];
            let glyph_range: NSRange = msg_send![layout,
                glyphRangeForCharacterRange: NSRange { location: index, length: 1 },
                actualCharacterRange: std::ptr::null_mut::<NSRange>()];
            let frag: CGRect = msg_send![layout,
                lineFragmentRectForGlyphAtIndex: glyph_range.location,
                effectiveRange: std::ptr::null_mut::<NSRange>()];
            let origin: CGPoint = msg_send![&*self.text_view, textContainerOrigin];
            Some(origin.y + frag.origin.y)
        }
    }

    /// Exact viewport-relative Y, in points, of the top of the line
    /// fragment containing UTF-16 `utf16`: the fragment top plus
    /// `textContainerOrigin`, minus the clip view's origin. Negative
    /// when the line is scrolled above the viewport. An empty
    /// document reports the top inset line position.
    pub(crate) fn line_y(&self, utf16: usize) -> f64 {
        self.sync_frame_height();
        match self.line_fragment_top_y(utf16) {
            Some(top) => top - self.origin_y(),
            None => INSET_Y - self.origin_y(),
        }
    }

    /// Scroll so the top of the line fragment containing UTF-16
    /// `utf16` sits at viewport-relative Y `y` exactly (fractional
    /// points preserved), clamped to the scrollable range. The
    /// inverse of [`Self::line_y`].
    pub(crate) fn scroll_line_to(&self, utf16: usize, y: f64) {
        self.sync_frame_height();
        let Some(top) = self.line_fragment_top_y(utf16) else {
            self.set_origin_y(0.0);
            return;
        };
        let max_travel =
            super::max_scroll_travel(self.document_height(), self.viewport_height());
        self.set_origin_y((top - y).clamp(0.0, max_travel));
    }

    /// Copy `text` to the general pasteboard. Callers must only
    /// invoke this from an explicit user click.
    pub(crate) fn copy_to_pasteboard(&self, text: &str) {
        // SAFETY: AppKit pasteboard calls on the main thread.
        unsafe {
            let board: *mut AnyObject = msg_send![class!(NSPasteboard), generalPasteboard];
            if board.is_null() {
                return;
            }
            let _: *mut AnyObject = msg_send![board, clearContents];
            let ns = ns_string_from_str(text);
            let pboard_type = ns_string_from_str("public.utf8-plain-text");
            let _: bool = msg_send![board, setString: &*ns, forType: &*pboard_type];
        }
    }

    /// Open `url` in the default browser. Callers must validate with
    /// `super::render::is_http_url` and only call from an explicit
    /// user click.
    pub(crate) fn open_url(&self, url: &str) {
        // SAFETY: AppKit workspace call on the main thread.
        unsafe {
            let alloc: Allocated<AnyObject> = msg_send![class!(NSURL), alloc];
            let ns = ns_string_from_str(url);
            let ns_url: Retained<AnyObject> = msg_send![alloc, initWithString: &*ns];
            let workspace: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
            if workspace.is_null() {
                return;
            }
            let _: bool = msg_send![workspace, openURL: &*ns_url];
        }
    }
}

impl Drop for NativeTranscript {
    fn drop(&mut self) {
        // The notification center holds the observer weakly; remove
        // it before the observer is released. Entity teardown runs
        // on the main thread, like every other AppKit touch here.
        // SAFETY: both objects are live until this drop completes.
        unsafe {
            let center: *mut AnyObject = msg_send![class!(NSNotificationCenter), defaultCenter];
            if !center.is_null() {
                let _: () = msg_send![center, removeObserver: &*self.observer];
            }
        }
    }
}

/// Style every run of `seg` in `storage`, offset by `base` UTF-16
/// units. `setAttributes` replaces all attributes in the range, and
/// runs partition the segment, so the result is exact regardless of
/// what the inserted text inherited during replacement.
///
/// # Safety
///
/// `storage` must be a live `NSTextStorage` on the main thread.
unsafe fn apply_run_attrs(
    storage: *mut AnyObject,
    base: usize,
    seg: &RenderedSegment,
    palette: Palette,
) {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let mut ctx = AttrContext::new(seg);
        for (i, run) in seg.runs.iter().enumerate() {
            let Some((loc, len)) = seg.run_utf16_range(i) else {
                continue;
            };
            if len == 0 {
                continue;
            }
            ctx.current = i;
            let dict = ctx.dict_for(run, &seg.id, palette);
            let _: () = msg_send![storage,
                setAttributes: &*dict,
                range: NSRange { location: base + loc, length: len }];
        }
    }
}

/// Build one `NSAttributedString` for `run`.
///
/// # Safety
///
/// AppKit calls on the main thread.
unsafe fn attributed_string(
    run: &Run,
    message_id: &str,
    palette: Palette,
    ctx: &mut AttrContext,
) -> Retained<AnyObject> {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let alloc: Allocated<AnyObject> = msg_send![class!(NSAttributedString), alloc];
        let ns = ns_string_from_str(&run.text);
        let dict = ctx.dict_for(run, message_id, palette);
        msg_send![alloc, initWithString: &*ns, attributes: &*dict]
    }
}

/// Per-segment attribute-building state: the segment's TextKit
/// tables plus a cache of cell blocks, so every run of one cell
/// shares a single `NSTextTableBlock` in its paragraph style.
///
/// # Safety
///
/// All construction happens on the main thread through
/// [`AttrContext::new`] and [`AttrContext::dict_for`].
struct AttrContext {
    tables: Vec<Retained<AnyObject>>,
    column_counts: Vec<usize>,
    blocks: HashMap<(usize, usize, usize), Retained<AnyObject>>,
    /// Segment is a user message (see
    /// [`RenderedSegment::is_user_message`]): content paragraphs get
    /// the right-aligned 80% bubble block.
    is_user: bool,
    /// First run is the role label (`Style::Meta`): it stays in the
    /// text for selection/copy/accessibility but collapses to zero
    /// height in the label's paper color, mirroring the web's
    /// screen-reader-only author heading.
    has_label: bool,
    /// Index of the first run after the label (or 0 without one);
    /// `usize::MAX` when the segment has no content run.
    first_content: usize,
    /// Index of the run currently being built; loops set it before
    /// each `dict_for` call. `usize::MAX` for segment-join separator
    /// runs, which never carry the bubble.
    current: usize,
    /// Cached bubble text blocks (content padding 12, separator
    /// padding 0), built on first use.
    bubble_block: Option<Retained<AnyObject>>,
    bubble_sep_block: Option<Retained<AnyObject>>,
}

impl AttrContext {
    /// Create one `NSTextTable` per table in `seg` (fixed layout,
    /// collapsed borders, empty cells never hidden).
    ///
    /// # Safety
    ///
    /// AppKit calls on the main thread.
    unsafe fn new(seg: &RenderedSegment) -> Self {
        // SAFETY: the caller upholds the contract above.
        unsafe {
            let mut tables = Vec::new();
            let mut column_counts = Vec::new();
            for table in &seg.tables {
                let ncols = table.alignments.len().max(1);
                column_counts.push(ncols);
                let alloc: Allocated<AnyObject> = msg_send![class!(NSTextTable), alloc];
                let obj: Retained<AnyObject> = msg_send![alloc, init];
                let _: () = msg_send![&*obj, setNumberOfColumns: ncols as isize];
                // Automatic layout: TextKit fits column widths to
                // the container from cell contents, so columns stay
                // aligned and cells rewrap on resize at any width.
                // (The blocks' percentage content widths below are
                // the fixed-layout preference, unused here.)
                let _: () = msg_send![&*obj, setLayoutAlgorithm: 0_isize];
                let _: () = msg_send![&*obj, setCollapsesBorders: true];
                let _: () = msg_send![&*obj, setHidesEmptyCells: false];
                tables.push(obj);
            }
            let has_label = matches!(&seg.runs.first(), Some(run) if run.style == Style::Meta);
            let first_content = if has_label {
                if seg.runs.len() > 1 {
                    1
                } else {
                    usize::MAX
                }
            } else if seg.runs.is_empty() {
                usize::MAX
            } else {
                0
            };
            Self {
                tables,
                column_counts,
                blocks: HashMap::new(),
                is_user: seg.is_user_message(),
                has_label,
                first_content,
                current: usize::MAX,
                bubble_block: None,
                bubble_sep_block: None,
            }
        }
    }

    /// The cached table block for one cell, built on first use with
    /// the palette border, padding, equal percentage width, top
    /// vertical alignment, and (header only) the tint background.
    ///
    /// # Safety
    ///
    /// AppKit calls on the main thread.
    unsafe fn block_for(
        &mut self,
        cellref: &TableCellRef,
        palette: Palette,
    ) -> Option<Retained<AnyObject>> {
        let key = (cellref.table, cellref.row, cellref.column);
        if let Some(block) = self.blocks.get(&key) {
            return Some(block.clone());
        }
        let table = self.tables.get(cellref.table)?.clone();
        let ncols = self
            .column_counts
            .get(cellref.table)
            .copied()
            .unwrap_or(1)
            .max(1);
        // SAFETY: the caller upholds the contract above; `table` is
        // a live `NSTextTable` owned by this context.
        unsafe {
            let alloc: Allocated<AnyObject> = msg_send![class!(NSTextTableBlock), alloc];
            let block: Retained<AnyObject> = msg_send![alloc,
                initWithTable: &*table,
                startingRow: cellref.row as isize,
                rowSpan: 1_isize,
                startingColumn: cellref.column as isize,
                columnSpan: 1_isize];
            let border = srgb_color(palette.border);
            let _: () = msg_send![&*block, setBorderColor: &*border];
            // Border layer (0) 1pt absolute. Padding layer (-1) is
            // uniform in TextKit, so it carries the web's vertical
            // cell padding: header 0.55rem (8.8pt), body 0.45rem
            // (7.2pt); the web's 0.75rem horizontal padding has no
            // TextKit equivalent and stays at the same value.
            let _: () = msg_send![&*block, setWidth: 1.0_f64, type: 0_isize, forLayer: 0_isize];
            let pad = if cellref.header { 8.8 } else { 7.2 };
            let _: () = msg_send![&*block, setWidth: pad, type: 0_isize, forLayer: -1_isize];
            let pct = 100.0 / ncols as f64;
            let _: () = msg_send![&*block, setContentWidth: pct, type: 1_isize];
            let _: () = msg_send![&*block, setVerticalAlignment: 0_isize];
            if cellref.header {
                let bg = srgb_color(palette.indigo_tint);
                let _: () = msg_send![&*block, setBackgroundColor: &*bg];
            }
            self.blocks.insert(key, block.clone());
            Some(block)
        }
    }

    /// The cached user-bubble text block: the web message surface
    /// (`--message-surface`, which `hover_bg` equals in both
    /// appearances) with 12pt padding (`p-3`) for content
    /// paragraphs, or zero padding for the blank separator
    /// paragraphs inside the bubble so the surface stays continuous.
    /// Border width is zero, so stacked blocks show no seam.
    ///
    /// # Safety
    ///
    /// AppKit calls on the main thread.
    unsafe fn bubble_block(
        &mut self,
        palette: Palette,
        separator: bool,
    ) -> Option<Retained<AnyObject>> {
        let cached = if separator {
            &mut self.bubble_sep_block
        } else {
            &mut self.bubble_block
        };
        if let Some(block) = cached {
            return Some(block.clone());
        }
        // SAFETY: the caller upholds the contract above.
        unsafe {
            let alloc: Allocated<AnyObject> = msg_send![class!(NSTextBlock), alloc];
            let block: Retained<AnyObject> = msg_send![alloc, init];
            let bg = srgb_color(palette.hover_bg);
            let _: () = msg_send![&*block, setBackgroundColor: &*bg];
            let _: () = msg_send![&*block, setBorderColor: &*bg];
            let _: () = msg_send![&*block, setWidth: 0.0_f64, type: 0_isize, forLayer: 0_isize];
            let pad = if separator { 0.0 } else { 12.0 };
            let _: () = msg_send![&*block, setWidth: pad, type: 0_isize, forLayer: -1_isize];
            // Right-aligned 80% bubble: a 20% percentage margin on
            // the min-X edge (layer 1 = margin, type 1 = percentage,
            // edge 0 = NSRectEdgeMinX). TextKit re-evaluates the
            // percentage at every layout, so the bubble tracks
            // container resizes — including documents first built
            // before the viewport was sized — unlike a head indent
            // measured once at build time.
            let _: () = msg_send![&*block,
                setWidth: 20.0_f64, type: 1_isize, forLayer: 1_isize, edge: 0_usize];
            let _: () = msg_send![&*block, setVerticalAlignment: 0_isize];
            *cached = Some(block.clone());
            Some(block)
        }
    }

    /// The attribute dictionary for one run: font, color, and (only
    /// when the run carries them) link, underline, strikethrough,
    /// background, paragraph indent or table block, and our action
    /// key.
    ///
    /// # Safety
    ///
    /// AppKit calls on the main thread.
    unsafe fn dict_for(
        &mut self,
        run: &Run,
        message_id: &str,
        palette: Palette,
    ) -> Retained<AnyObject> {
        // SAFETY: the caller upholds the contract above.
        unsafe {
            let alloc: Allocated<AnyObject> = msg_send![class!(NSMutableDictionary), alloc];
            let dict: Retained<AnyObject> = msg_send![alloc, init];

            let set = |key: &str, value: &AnyObject| {
                let ns_key = ns_string_from_str(key);
                let _: () = msg_send![&*dict, setObject: value, forKey: &*ns_key];
            };

            let font = font_for(run);
            set("NSFont", &font);

            let linked = run.link.is_some();
            let is_label = self.has_label && self.current == 0;
            let color = color_for(run, linked, palette, is_label);
            set("NSColor", &color);

            if let Some(bg) = background_for(run, palette) {
                set("NSBackgroundColor", &bg);
            }
            if linked {
                let url = run.link.as_deref().expect("link checked");
                let alloc: Allocated<AnyObject> = msg_send![class!(NSURL), alloc];
                let ns_url_str = ns_string_from_str(url);
                let url_obj: Retained<AnyObject> = msg_send![alloc, initWithString: &*ns_url_str];
                set("NSLink", &url_obj);
                // No underline: the web chat sets `text-decoration:
                // none` on markdown links (color alone carries them).
            }
            if run.strike {
                let strike: Retained<AnyObject> = msg_send![class!(NSNumber), numberWithInt: 1_i32];
                set("NSStrikethroughStyle", &strike);
            }
            if let Some(cellref) = run.table_cell {
                if let Some(block) = self.block_for(&cellref, palette) {
                    let style_alloc: Allocated<AnyObject> =
                        msg_send![class!(NSMutableParagraphStyle), alloc];
                    let style: Retained<AnyObject> = msg_send![style_alloc, init];
                    // macOS NSTextAlignment: Left=0, Right=1, Center=2.
                    let alignment: isize = match cellref.alignment {
                        CellAlignment::Left => 0,
                        CellAlignment::Right => 1,
                        CellAlignment::Center => 2,
                    };
                    let _: () = msg_send![&*style, setAlignment: alignment];
                    // Web table text inherits the prose leading:
                    // 14pt at 1.625 = 22.75pt lines.
                    let _: () = msg_send![&*style, setMinimumLineHeight: 22.75_f64];
                    let _: () = msg_send![&*style, setMaximumLineHeight: 22.75_f64];
                    let arr_alloc: Allocated<AnyObject> = msg_send![class!(NSMutableArray), alloc];
                    let arr: Retained<AnyObject> = msg_send![arr_alloc, init];
                    let _: () = msg_send![&*arr, addObject: &*block];
                    let _: () = msg_send![&*style, setTextBlocks: &*arr];
                    set("NSParagraphStyle", &style);
                }
            } else if let Some(height) = run.spacer_height {
                // Spacer paragraph: clamp the line to exactly the
                // reserved height. Only the spacer run carries this
                // style; separators and adjacent prose paragraphs
                // take their style from their own first character.
                let style_alloc: Allocated<AnyObject> =
                    msg_send![class!(NSMutableParagraphStyle), alloc];
                let style: Retained<AnyObject> = msg_send![style_alloc, init];
                let exact = height as f64;
                let _: () = msg_send![&*style, setMinimumLineHeight: exact];
                let _: () = msg_send![&*style, setMaximumLineHeight: exact];
                set("NSParagraphStyle", &style);
            } else {
                // Ordinary paragraph metrics, mirroring the web chat
                // markdown (root 16px): prose is 14px at 1.625
                // (22.75pt lines), headings at 1.3, code blocks at
                // 13px snug (1.375). Block margins collapse to one
                // 0.65rem (10.4pt) gap, which the blank separator
                // paragraph carries as its own collapsed line
                // height; headings add their extra top margin
                // (1.25rem - 0.65rem = 9.6pt) above it. The label
                // paragraph and the separator right after it both
                // collapse to zero, so the first content line (the
                // web's `> :first-child` margin reset) starts the
                // segment. Only the first character's style lays a
                // paragraph out, so mid-paragraph runs may carry the
                // same metrics harmlessly.
                let is_separator = run.style == Style::Body && run.text == "\n\n";
                let prev_is_label = self.has_label && self.current == 1;
                let mut line_height = match run.style {
                    Style::Heading(1) => 26.0,
                    Style::Heading(2) => 23.4,
                    Style::Heading(3) => 20.8,
                    Style::Heading(_) => 18.2,
                    Style::CodeHeader | Style::CodeCopy => 15.125,
                    Style::CodeBlock => 17.875,
                    _ => 22.75,
                };
                let mut spacing_before = match run.style {
                    Style::Heading(_) if self.current != self.first_content => 9.6,
                    _ => 0.0,
                };
                if is_label {
                    line_height = 0.0;
                }
                if is_separator {
                    line_height = if prev_is_label { 0.0 } else { 10.4 };
                    spacing_before = 0.0;
                }
                // List-item prefix runs carry the hanging indent:
                // wrapped lines align under the item text at
                // (depth + 1) x 1.25rem (20pt), the marker line
                // starts at depth x 20pt. Items after the first
                // also carry the web's 4pt `li + li` spacing.
                let list_prefix = if run.style == Style::List {
                    list_prefix_indent(&run.text)
                } else {
                    None
                };
                if list_prefix.is_some() && self.current != self.first_content {
                    spacing_before = 4.0;
                }
                let (head_indent, first_indent, tail_indent) = match run.style {
                    Style::Quote => (12.8, 12.8, 0.0),
                    Style::CodeHeader | Style::CodeCopy | Style::CodeBlock => {
                        // NSParagraphStyle tailIndent is negative for a
                        // trailing inset, so -14.4 mirrors the 14.4 left
                        // padding on the right.
                        (14.4, 14.4, -14.4)
                    }
                    _ => match list_prefix {
                        Some((first, head)) => (head, first, 0.0),
                        None => (0.0, 0.0, 0.0),
                    },
                };
                // The bubble block's own percentage margin places
                // it at 80%; category indents above stay relative
                // to the block content.
                let in_bubble = self.is_user
                    && !is_label
                    && self.current != usize::MAX;
                let style_alloc: Allocated<AnyObject> =
                    msg_send![class!(NSMutableParagraphStyle), alloc];
                let style: Retained<AnyObject> = msg_send![style_alloc, init];
                let _: () = msg_send![&*style, setMinimumLineHeight: line_height];
                let _: () = msg_send![&*style, setMaximumLineHeight: line_height];
                let _: () = msg_send![&*style, setParagraphSpacingBefore: spacing_before];
                let _: () = msg_send![&*style, setHeadIndent: head_indent];
                let _: () = msg_send![&*style, setFirstLineHeadIndent: first_indent];
                let _: () = msg_send![&*style, setTailIndent: tail_indent];
                if in_bubble {
                    if let Some(block) = self.bubble_block(palette, is_separator) {
                        let arr_alloc: Allocated<AnyObject> =
                            msg_send![class!(NSMutableArray), alloc];
                        let arr: Retained<AnyObject> = msg_send![arr_alloc, init];
                        let _: () = msg_send![&*arr, addObject: &*block];
                        let _: () = msg_send![&*style, setTextBlocks: &*arr];
                    }
                }
                set("NSParagraphStyle", &style);
            }
            if let Some(action) = run.action {
                let encoded = encode_action(message_id, action);
                let ns_value = ns_string_from_str(&encoded);
                set(ACTION_KEY, &ns_value);
            }
            dict
        }
    }
}

/// `(first-line, wrapped-line)` indents for a list-item prefix run
/// (`"• "`, `"N. "`, or a task marker, each preceded by two spaces
/// per nesting depth), or `None` for ordinary list text runs. The
/// web gutter is 1.25rem (20pt) per level: the marker line starts
/// at the depth indent, wrapped lines align under the item text
/// one gutter deeper.
fn list_prefix_indent(text: &str) -> Option<(f64, f64)> {
    let spaces = text.chars().take_while(|c| *c == ' ').count();
    let rest = &text[spaces..];
    let bytes = rest.as_bytes();
    let ordered = !bytes.is_empty()
        && bytes[0].is_ascii_digit()
        && rest[1..].starts_with(". ");
    let marker = rest.starts_with("• ")
        || rest.starts_with("[x] ")
        || rest.starts_with("[ ] ")
        || ordered;
    if !marker {
        return None;
    }
    let depth = (spaces / 2) as f64;
    Some((20.0 * depth, 20.0 * (depth + 1.0)))
}

fn font_size_for(run: &Run) -> f64 {
    // Sizes mirror the web chat markdown at a 16px root: prose
    // `text-sm` 14px, headings 1.25/1.125/1/0.875rem, inline code
    // 0.85em of prose, fenced code 13px (the default code size),
    // code-block header `text-2xs` 11px, tables 0.875rem.
    match run.style {
        Style::Meta | Style::CodeHeader | Style::CodeCopy => 11.0,
        Style::Heading(level) => match level {
            1 => 20.0,
            2 => 18.0,
            3 => 16.0,
            _ => 14.0,
        },
        Style::InlineCode => 11.9,
        Style::CodeBlock => 13.0,
        Style::TableHeader | Style::TableCell => 14.0,
        Style::ToolDetail => 13.0,
        Style::ToolSummary => 14.0,
        _ => 14.0,
    }
}

fn is_mono(run: &Run) -> bool {
    // The web code-block header language label is mono (`text-2xs`
    // in the mono stack); the Copy label stays proportional.
    matches!(
        run.style,
        Style::InlineCode | Style::CodeBlock | Style::CodeHeader | Style::ToolDetail
    )
}

/// # Safety
///
/// AppKit calls on the main thread.
unsafe fn font_for(run: &Run) -> Retained<AnyObject> {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        // Horizontal-rule runs share `Style::Meta` with the role
        // label (the renderer emits exactly `"---"`); they take
        // prose size and regular weight instead of the label's.
        let rule = run.style == Style::Meta && run.text == "---";
        let size = if rule { 14.0 } else { font_size_for(run) };
        let bold = !rule
            && (run.bold
                || matches!(run.style, Style::Heading(_))
                || run.style == Style::Meta
                || run.style == Style::TableHeader
                || run.style == Style::ToolSummary);
        let italic = run.italic;

        if is_mono(run) {
            let name = ns_string_from_str("Menlo");
            let font: *mut AnyObject = msg_send![class!(NSFont), fontWithName: &*name, size: size];
            if let Some(font) = retain_raw(font) {
                return font;
            }
            // Fall through to the system font if Menlo is missing.
        }

        if bold && !italic {
            return msg_send![class!(NSFont), boldSystemFontOfSize: size];
        }
        if bold || italic {
            // Combine traits through the font descriptor. The
            // `NSFont` property is `fontDescriptor` (`descriptor`
            // does not exist on the concrete font class and crashes
            // on macOS 27), and `NSFontDescriptorSymbolicTraits` is
            // a `uint32_t`: italic = 1<<0, bold = 1<<1.
            let base: Retained<AnyObject> = msg_send![class!(NSFont), systemFontOfSize: size];
            let descriptor: *mut AnyObject = msg_send![&*base, fontDescriptor];
            if !descriptor.is_null() {
                let mut traits: u32 = 0;
                if italic {
                    traits |= 1; // NSFontDescriptorTraitItalic
                }
                if bold {
                    traits |= 1 << 1; // NSFontDescriptorTraitBold
                }
                let styled: *mut AnyObject =
                    msg_send![descriptor, fontDescriptorWithSymbolicTraits: traits];
                if !styled.is_null() {
                    let font: *mut AnyObject =
                        msg_send![class!(NSFont), fontWithDescriptor: styled, size: size];
                    if let Some(font) = retain_raw(font) {
                        return font;
                    }
                }
            }
        }
        msg_send![class!(NSFont), systemFontOfSize: size]
    }
}

/// Fixed sRGB color from a `0xRRGGBB` palette token. Never a dynamic
/// (appearance-resolved) color: the token already encodes the
/// appearance, and the views are pinned to the matching
/// `NSAppearance`, so drawing cannot drift from the stored values.
///
/// # Safety
///
/// AppKit calls on the main thread.
unsafe fn srgb_color(rgb: u32) -> Retained<AnyObject> {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let r = ((rgb >> 16) & 0xff) as f64 / 255.0;
        let g = ((rgb >> 8) & 0xff) as f64 / 255.0;
        let b = (rgb & 0xff) as f64 / 255.0;
        msg_send![class!(NSColor), colorWithSRGBRed: r, green: g, blue: b, alpha: 1.0_f64]
    }
}

/// Pin `NSAppearance` (Aqua/DarkAqua) on the scroll view, its clip
/// view, and the text view, then fill every surface with the palette:
/// opaque paper backgrounds (view and layer), navy text color, caret
/// color, and selection attributes.
///
/// # Safety
///
/// The views must be live AppKit objects on the main thread.
unsafe fn apply_view_style(
    scroll: &AnyObject,
    clip_view: *mut AnyObject,
    text_view: &AnyObject,
    palette: Palette,
) {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let appearance_name = if palette.dark {
            "NSAppearanceNameDarkAqua"
        } else {
            "NSAppearanceNameAqua"
        };
        let name = ns_string_from_str(appearance_name);
        let raw_appearance: *mut AnyObject =
            msg_send![class!(NSAppearance), appearanceNamed: &*name];
        if let Some(appearance) = retain_raw(raw_appearance) {
            let _: () = msg_send![scroll, setAppearance: &*appearance];
            if !clip_view.is_null() {
                let clip = &*clip_view;
                let _: () = msg_send![clip, setAppearance: &*appearance];
            }
            let _: () = msg_send![text_view, setAppearance: &*appearance];
        }

        let paper = srgb_color(palette.paper);
        for view in [scroll, text_view] {
            let _: () = msg_send![view, setDrawsBackground: true];
            let _: () = msg_send![view, setBackgroundColor: &*paper];
            let _: () = msg_send![view, setWantsLayer: true];
            let layer: *mut AnyObject = msg_send![view, layer];
            if !layer.is_null() {
                let cg: *const CGColor = msg_send![&*paper, CGColor];
                let _: () = msg_send![layer, setOpaque: true];
                let _: () = msg_send![layer, setBackgroundColor: cg];
            }
            let _: () = msg_send![view, setNeedsDisplay: true];
        }
        if !clip_view.is_null() {
            let clip = &*clip_view;
            let _: () = msg_send![clip, setDrawsBackground: true];
            let _: () = msg_send![clip, setBackgroundColor: &*paper];
        }

        let text_color = srgb_color(palette.navy);
        let _: () = msg_send![text_view, setTextColor: &*text_color];
        let caret = srgb_color(palette.caret);
        let _: () = msg_send![text_view, setInsertionPointColor: &*caret];

        // Selected-text attributes are the public selection-color hook:
        // temporary foreground/background applied only to the selection.
        let sel_bg = srgb_color(palette.selection);
        let sel_fg = srgb_color(palette.selection_text);
        let alloc: Allocated<AnyObject> = msg_send![class!(NSMutableDictionary), alloc];
        let dict: Retained<AnyObject> = msg_send![alloc, init];
        let fg_key = ns_string_from_str("NSColor");
        let _: () = msg_send![&*dict, setObject: &*sel_fg, forKey: &*fg_key];
        let bg_key = ns_string_from_str("NSBackgroundColor");
        let _: () = msg_send![&*dict, setObject: &*sel_bg, forKey: &*bg_key];
        let _: () = msg_send![text_view, setSelectedTextAttributes: &*dict];
    }
}

/// # Safety
///
/// AppKit calls on the main thread.
unsafe fn color_for(
    run: &Run,
    linked: bool,
    palette: Palette,
    is_label: bool,
) -> Retained<AnyObject> {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let rgb = if is_label {
            // The role label stays in the stored text (selection,
            // copy, VoiceOver) but paints in the paper color: the
            // web shows no visible author label (its heading is
            // screen-reader only, `sr-only`).
            palette.paper
        } else if linked {
            palette.indigo
        } else {
            match run.style {
                // Headings and table cells carry the primary text
                // color (AA on paper and on the header block tint
                // in both palettes). A `Meta` run that is not the
                // label is a horizontal rule: understated slate.
                Style::Meta => {
                    if run.text == "---" {
                        palette.slate
                    } else {
                        palette.navy
                    }
                }
                Style::Heading(_)
                | Style::ToolSummary
                | Style::TableHeader
                | Style::TableCell => palette.navy,
                Style::CodeHeader | Style::Quote | Style::ToolDetail => palette.slate,
                Style::CodeCopy => palette.indigo,
                Style::InlineCode => palette.inline_text,
                Style::CodeBlock => palette.code_text,
                _ => palette.navy,
            }
        };
        srgb_color(rgb)
    }
}

/// # Safety
///
/// AppKit calls on the main thread.
unsafe fn background_for(run: &Run, palette: Palette) -> Option<Retained<AnyObject>> {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let rgb = match run.style {
            Style::InlineCode => palette.inline_bg,
            // Header (language + Copy) sits on the block background so
            // the whole fenced block reads as one surface.
            Style::CodeBlock | Style::CodeHeader | Style::CodeCopy => palette.code_bg,
            Style::ToolDetail => palette.mist,
            // Table header shading is the cell block's background
            // (painted over the whole cell incl. padding), never a
            // run background; body cells sit on paper.
            _ => return None,
        };
        Some(srgb_color(rgb))
    }
}

/// Copy of the receiver's sender ivar, if installed.
///
/// # Safety comments
///
/// The ivar holds a leaked `Box<UnboundedSender<NativeMsg>>` installed by
/// [`install_sender`] before the view can receive events, and freed
/// in `dealloc`. Cloning the sender out is sound for the object's
/// lifetime.
fn sender_of(obj: &AnyObject) -> Option<tokio::sync::mpsc::UnboundedSender<NativeMsg>> {
    let ivar = obj.class().instance_variable(SENDER)?;
    // SAFETY: the ivar exists and holds a `*mut c_void` per the class layout.
    let raw = unsafe { *ivar.load::<*mut c_void>(obj) };
    if raw.is_null() {
        return None;
    }
    // SAFETY: see the note above.
    Some(unsafe { &*raw.cast::<tokio::sync::mpsc::UnboundedSender<NativeMsg>>() }.clone())
}

fn send(obj: &AnyObject, msg: NativeMsg) {
    // A failed send means the listener receiver is gone (entity
    // dropped): the message is dropped with it, never queued.
    if let Some(sender) = sender_of(obj) {
        sender.send(msg).ok();
    }
}

fn install_sender(obj: &AnyObject, sender: tokio::sync::mpsc::UnboundedSender<NativeMsg>) {
    if let Some(ivar) = obj.class().instance_variable(SENDER) {
        // SAFETY: the ivar type is `*mut c_void` and holds the boxed
        // sender until `dealloc` frees it.
        unsafe {
            ivar.load_ptr::<*mut c_void>(obj)
                .write(Box::into_raw(Box::new(sender)).cast());
        }
    }
}

extern "C" fn mouse_down(this: &AnyObject, _sel: Sel, event: *mut AnyObject) {
    // SAFETY: AppKit calls this on the main thread with a live event,
    // and `this` is a live `KCodeTranscriptTextView`.
    unsafe {
        let mut handled = false;
        if let Some(action) = action_at_event_point(this, event) {
            send(this, NativeMsg::Action(action));
            handled = true;
        }
        if !handled {
            let _: () = msg_send![super(this, class!(NSTextView)), mouseDown: event];
        }
    }
}

/// The encoded action at the event's point, if any. The window
/// point is converted into the text view's coordinate system, then
/// [`action_at_view_point`] does the glyph hit test.
///
/// # Safety
///
/// `this` must be a live transcript text view and `event` a live
/// mouse event, on the main thread.
unsafe fn action_at_event_point(this: &AnyObject, event: *mut AnyObject) -> Option<String> {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        if event.is_null() {
            return None;
        }
        let window_point: CGPoint = msg_send![event, locationInWindow];
        let point: CGPoint =
            msg_send![this, convertPoint: window_point, fromView: std::ptr::null::<AnyObject>()];
        action_at_view_point(this, point)
    }
}

/// The encoded action whose glyph actually contains `point` (in the
/// text view's own coordinates), if any.
///
/// `characterIndexForInsertionAtPoint:` is not used here: it returns
/// an insertion index, which rounds to the following character in
/// the right half of the last glyph of a run — one past the
/// attributed range — so a click on that half missed the action (or,
/// at the document end, fell off the end entirely). Instead the
/// glyph under the point is found with
/// `glyphIndexForPoint:inTextContainer:`, whose point is in text
/// container coordinates (view point minus `textContainerOrigin`),
/// and the point is then verified against that glyph's
/// `boundingRectForGlyphRange:inTextContainer:` bounds. The bounds
/// check is required because the glyph lookup returns the nearest
/// glyph when the point is over no glyph at all; without it, clicks
/// just past the end of an action span would still trigger it.
///
/// # Safety
///
/// `this` must be a live transcript text view on the main thread.
unsafe fn action_at_view_point(this: &AnyObject, point: CGPoint) -> Option<String> {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let storage: *mut AnyObject = msg_send![this, textStorage];
        if storage.is_null() {
            return None;
        }
        let len: usize = msg_send![storage, length];
        if len == 0 {
            return None;
        }
        let layout: *mut AnyObject = msg_send![this, layoutManager];
        let container: *mut AnyObject = msg_send![this, textContainer];
        if layout.is_null() || container.is_null() {
            return None;
        }
        let _: () = msg_send![layout, ensureLayoutForTextContainer: container];
        let glyph_count: usize = msg_send![layout, numberOfGlyphs];
        if glyph_count == 0 {
            return None;
        }
        let origin: CGPoint = msg_send![this, textContainerOrigin];
        let container_point = CGPoint::new(point.x - origin.x, point.y - origin.y);
        let glyph_index: usize = msg_send![layout,
            glyphIndexForPoint: container_point,
            inTextContainer: container];
        if glyph_index >= glyph_count {
            return None;
        }
        let rect: CGRect = msg_send![layout,
            boundingRectForGlyphRange: NSRange { location: glyph_index, length: 1 },
            inTextContainer: container];
        if rect.size.width <= 0.0 || rect.size.height <= 0.0 {
            return None;
        }
        let inside = container_point.x >= rect.origin.x
            && container_point.x < rect.origin.x + rect.size.width
            && container_point.y >= rect.origin.y
            && container_point.y < rect.origin.y + rect.size.height;
        if !inside {
            return None;
        }
        let index: usize = msg_send![layout, characterIndexForGlyphAtIndex: glyph_index];
        if index >= len {
            return None;
        }
        let attrs: *mut AnyObject = msg_send![storage,
            attributesAtIndex: index,
            effectiveRange: std::ptr::null_mut::<NSRange>()];
        if attrs.is_null() {
            return None;
        }
        let key = ns_string_from_str(ACTION_KEY);
        let value: *mut AnyObject = msg_send![attrs, objectForKey: &*key];
        if value.is_null() {
            return None;
        }
        let utf8: *const c_char = msg_send![value, UTF8String];
        if utf8.is_null() {
            None
        } else {
            Some(CStr::from_ptr(utf8).to_string_lossy().into_owned())
        }
    }
}

/// View-space point inside the glyph(s) for `char_index`, at the
/// given fractions of the glyph bounds. Used by the layout proof to
/// probe hit testing without synthesising real mouse events.
///
/// # Safety
///
/// `this` must be a live transcript text view on the main thread and
/// `char_index` a valid UTF-16 index into its document.
unsafe fn glyph_view_point(
    this: &AnyObject,
    char_index: usize,
    x_fraction: f64,
    y_fraction: f64,
) -> Option<CGPoint> {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let layout: *mut AnyObject = msg_send![this, layoutManager];
        let container: *mut AnyObject = msg_send![this, textContainer];
        if layout.is_null() || container.is_null() {
            return None;
        }
        let _: () = msg_send![layout, ensureLayoutForTextContainer: container];
        let glyph_range: NSRange = msg_send![layout,
            glyphRangeForCharacterRange: NSRange { location: char_index, length: 1 },
            actualCharacterRange: std::ptr::null_mut::<NSRange>()];
        let rect: CGRect = msg_send![layout,
            boundingRectForGlyphRange: glyph_range,
            inTextContainer: container];
        let origin: CGPoint = msg_send![this, textContainerOrigin];
        Some(CGPoint::new(
            origin.x + rect.origin.x + rect.size.width * x_fraction,
            origin.y + rect.origin.y + rect.size.height * y_fraction,
        ))
    }
}

/// Forward a clicked link to Rust and report the click handled, so
/// `NSTextView` never opens the browser itself — the entity
/// re-validates the scheme and only then opens, and only from this
/// explicit click.
///
/// # Safety
///
/// `this` must be a live `KCodeTranscriptTextView` and `link` a live
/// link object (or null), on the main thread.
unsafe fn forward_link_click(this: &AnyObject, link: *mut AnyObject) -> Bool {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        if !link.is_null() {
            let url = link_object_string(link);
            send(this, NativeMsg::Link(url));
        }
        Bool::YES
    }
}

/// Modern delegate (`textView:clickedOnLink:atIndex:`, preferred
/// since macOS 10.7). `atIndex` is an `NSUInteger`, hence `usize`.
extern "C" fn clicked_on_link_at_index(
    this: &AnyObject,
    _sel: Sel,
    _text_view: *mut AnyObject,
    link: *mut AnyObject,
    _char_index: usize,
) -> Bool {
    // SAFETY: AppKit calls this on the main thread matching the
    // selector signature above.
    unsafe { forward_link_click(this, link) }
}

/// Legacy delegate (`textView:clickedOnLink:`, deprecated in favour
/// of the `atIndex:` form; kept so no path lets `NSTextView` open a
/// link itself).
extern "C" fn clicked_on_link(
    this: &AnyObject,
    _sel: Sel,
    _text_view: *mut AnyObject,
    link: *mut AnyObject,
) -> Bool {
    // SAFETY: AppKit calls this on the main thread matching the
    // selector signature above.
    unsafe { forward_link_click(this, link) }
}

/// String form of a link attribute value (NSURL or NSString).
///
/// # Safety
///
/// `link` must be a live `id` responding to `absoluteString` (NSURL)
/// or `UTF8String` (NSString).
unsafe fn link_object_string(link: *mut AnyObject) -> String {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let link_ref = &*link;
        let is_url: bool = msg_send![link_ref, respondsToSelector: sel!(absoluteString)];
        let target: *mut AnyObject = if is_url {
            msg_send![link_ref, absoluteString]
        } else {
            link
        };
        if target.is_null() {
            return String::new();
        }
        let utf8: *const c_char = msg_send![target, UTF8String];
        if utf8.is_null() {
            // Last resort: the object's description.
            let desc: *mut AnyObject = msg_send![target, description];
            if desc.is_null() {
                return String::new();
            }
            let desc_utf8: *const c_char = msg_send![desc, UTF8String];
            if desc_utf8.is_null() {
                String::new()
            } else {
                CStr::from_ptr(desc_utf8).to_string_lossy().into_owned()
            }
        } else {
            CStr::from_ptr(utf8).to_string_lossy().into_owned()
        }
    }
}

extern "C" fn bounds_changed(this: &AnyObject, _sel: Sel, note: *mut AnyObject) {
    // SAFETY: AppKit posts this on the main thread with a live
    // notification whose object is the clip view.
    let (viewport_width, viewport_height) = unsafe { viewport_size_from_note(note) };
    send(
        this,
        NativeMsg::BoundsChanged {
            viewport_width,
            viewport_height,
        },
    );
}

/// Clip-view bounds size from a bounds-change notification
/// (0x0 when the notification or its object is missing).
///
/// # Safety
///
/// `note` must be a live `NSNotification` (or null) on the main
/// thread.
unsafe fn viewport_size_from_note(note: *mut AnyObject) -> (f64, f64) {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        if note.is_null() {
            return (0.0, 0.0);
        }
        let object: *mut AnyObject = msg_send![note, object];
        if object.is_null() {
            return (0.0, 0.0);
        }
        let bounds: CGRect = msg_send![object, bounds];
        (bounds.size.width, bounds.size.height)
    }
}

/// Retain an autoreleased object into a `Retained`.
///
/// # Safety
///
/// `raw` must be a live object pointer or null, on the main thread.
unsafe fn retain_raw(raw: *mut AnyObject) -> Option<Retained<AnyObject>> {
    if raw.is_null() {
        return None;
    }
    // SAFETY: the caller upholds the contract above; `retain`
    // returns a +1 reference suitable for `Retained::from_raw`.
    unsafe {
        let retained: *mut AnyObject = msg_send![raw, retain];
        Retained::from_raw(retained)
    }
}

fn free_sender(this: &AnyObject) {
    if let Some(ivar) = this.class().instance_variable(SENDER) {
        // SAFETY: the ivar exists and holds a `*mut c_void` per the
        // class layout.
        let raw = unsafe { *ivar.load::<*mut c_void>(this) };
        if !raw.is_null() {
            // SAFETY: the ivar holds the box from `install_sender`,
            // and this object is being deallocated exactly once.
            unsafe {
                drop(Box::from_raw(
                    raw.cast::<tokio::sync::mpsc::UnboundedSender<NativeMsg>>(),
                ));
            }
        }
    }
}

extern "C" fn text_view_dealloc(this: &AnyObject, _sel: Sel) {
    free_sender(this);
    // SAFETY: chain to the superclass implementation as AppKit expects.
    unsafe {
        let _: () = msg_send![super(this, class!(NSTextView)), dealloc];
    }
}

extern "C" fn observer_dealloc(this: &AnyObject, _sel: Sel) {
    free_sender(this);
    // SAFETY: chain to the superclass implementation as AppKit expects.
    unsafe {
        let _: () = msg_send![super(this, class!(NSObject)), dealloc];
    }
}

fn transcript_text_view_class() -> &'static AnyClass {
    static CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
    CLASS.get_or_init(|| {
        let mut builder = ClassBuilder::new(c"KCodeTranscriptTextView", class!(NSTextView))
            .expect("the class is only registered here");
        builder.add_ivar::<*mut c_void>(SENDER);
        // SAFETY: each function matches the signature of the selector
        // it is registered under (see the GPUI native_view example
        // and the composer for the pattern).
        unsafe {
            builder.add_method(sel!(mouseDown:), mouse_down as extern "C" fn(_, _, _));
            builder.add_method(
                sel!(textView:clickedOnLink:atIndex:),
                clicked_on_link_at_index as extern "C" fn(_, _, _, _, _) -> Bool,
            );
            builder.add_method(
                sel!(textView:clickedOnLink:),
                clicked_on_link as extern "C" fn(_, _, _, _) -> Bool,
            );
            builder.add_method(sel!(dealloc), text_view_dealloc as extern "C" fn(_, _));
        }
        builder.register()
    })
}

fn bounds_observer_class() -> &'static AnyClass {
    static CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
    CLASS.get_or_init(|| {
        let mut builder = ClassBuilder::new(c"KCodeTranscriptBoundsObserver", class!(NSObject))
            .expect("the class is only registered here");
        builder.add_ivar::<*mut c_void>(SENDER);
        // SAFETY: `bounds_changed` matches `boundsChanged:` and
        // `dealloc` matches the NSObject dealloc signature.
        unsafe {
            builder.add_method(
                sel!(boundsChanged:),
                bounds_changed as extern "C" fn(_, _, _),
            );
            builder.add_method(sel!(dealloc), observer_dealloc as extern "C" fn(_, _));
        }
        builder.register()
    })
}

/// # Safety
///
/// The returned string is a live `NSString` holding `text` as UTF-8.
unsafe fn ns_string_from_str(text: &str) -> Retained<AnyObject> {
    // SAFETY: `initWithBytes:length:encoding:` copies the bytes;
    // length is the byte count, encoding is `NSUTF8StringEncoding`.
    unsafe {
        let allocated: Allocated<AnyObject> = msg_send![class!(NSString), alloc];
        msg_send![
            allocated,
            initWithBytes: text.as_ptr().cast::<c_void>(),
            length: text.len(),
            encoding: 4_usize
        ]
    }
}

/// Read an NSString attribute off the real text storage at a UTF-16
/// index (the link URL via `absoluteString`, or our own action
/// string). Returns `None` when the attribute is absent.
///
/// # Safety
///
/// `native`'s views are live and this runs on the main thread.
unsafe fn storage_attr_string(
    native: &NativeTranscript,
    index: usize,
    key: &str,
) -> Option<String> {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let storage = native.storage();
        let len = native.storage_len();
        if index >= len {
            return None;
        }
        let attrs: *mut AnyObject = msg_send![storage,
            attributesAtIndex: index,
            effectiveRange: std::ptr::null_mut::<NSRange>()];
        if attrs.is_null() {
            return None;
        }
        let ns_key = ns_string_from_str(key);
        let value: *mut AnyObject = msg_send![attrs, objectForKey: &*ns_key];
        if value.is_null() {
            return None;
        }
        let is_url: bool = msg_send![value, respondsToSelector: sel!(absoluteString)];
        let target: *mut AnyObject = if is_url {
            msg_send![value, absoluteString]
        } else {
            value
        };
        if target.is_null() {
            return None;
        }
        let utf8: *const c_char = msg_send![target, UTF8String];
        if utf8.is_null() {
            None
        } else {
            Some(CStr::from_ptr(utf8).to_string_lossy().into_owned())
        }
    }
}

fn drift_ok(expected: usize, got: usize, tolerance: usize) -> bool {
    (expected as i64 - got as i64).abs() <= tolerance as i64
}

/// Map a `(location, length)` selection across replacing
/// `[start, start + old_len)` with `new_len` UTF-16 units. Parts
/// before the range stay put; parts after it shift by the length
/// delta, so prose selected outside the edited range keeps the same
/// characters selected. A selection inside the replaced range maps
/// onto the replacement text (start-anchored at the range start,
/// end-anchored at the range end); a cursor inside collapses to the
/// range start.
fn map_selection_after_replace(
    selection: (usize, usize),
    start: usize,
    old_len: usize,
    new_len: usize,
) -> (usize, usize) {
    let (loc, len) = selection;
    let old_end = start.saturating_add(old_len);
    let map_pos = |pos: usize, end_bias: bool| -> usize {
        if pos <= start {
            pos
        } else if pos >= old_end {
            pos - old_len + new_len
        } else if end_bias {
            start + new_len
        } else {
            start
        }
    };
    if len == 0 {
        return (map_pos(loc, false), 0);
    }
    let new_loc = map_pos(loc, false);
    let new_end = map_pos(loc.saturating_add(len), true).max(new_loc);
    (new_loc, new_end - new_loc)
}

/// Effective `NSAppearance` name of a live view (layout-proof reads).
///
/// # Safety
///
/// `view` must be a live AppKit view on the main thread.
unsafe fn effective_appearance_name(view: &AnyObject) -> String {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let appearance: *mut AnyObject = msg_send![view, effectiveAppearance];
        if appearance.is_null() {
            return String::new();
        }
        let name: *mut AnyObject = msg_send![appearance, name];
        if name.is_null() {
            return String::new();
        }
        let utf8: *const c_char = msg_send![name, UTF8String];
        if utf8.is_null() {
            String::new()
        } else {
            CStr::from_ptr(utf8).to_string_lossy().into_owned()
        }
    }
}

/// sRGB `(r, g, b, a)` components of an `NSColor` (layout-proof reads).
///
/// # Safety
///
/// `color` must be a live `NSColor` (or null) on the main thread.
unsafe fn srgb_components(color: *mut AnyObject) -> Option<(f64, f64, f64, f64)> {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        if color.is_null() {
            return None;
        }
        let space: *mut AnyObject = msg_send![class!(NSColorSpace), sRGBColorSpace];
        if space.is_null() {
            return None;
        }
        let converted: *mut AnyObject = msg_send![color, colorUsingColorSpace: space];
        if converted.is_null() {
            return None;
        }
        let (mut r, mut g, mut b, mut a) = (0.0_f64, 0.0_f64, 0.0_f64, 0.0_f64);
        let _: () = msg_send![converted,
            getRed: &mut r,
            green: &mut g,
            blue: &mut b,
            alpha: &mut a];
        Some((r, g, b, a))
    }
}

/// Whether sRGB components match a `0xRRGGBB` token (tolerant of the
/// CGColor round-trip through a view layer).
fn token_matches(components: Option<(f64, f64, f64, f64)>, token: u32) -> bool {
    let Some((r, g, b, a)) = components else {
        return false;
    };
    let channel = |shift: u32| ((token >> shift) & 0xff) as f64 / 255.0;
    (r - channel(16)).abs() <= 0.01
        && (g - channel(8)).abs() <= 0.01
        && (b - channel(0)).abs() <= 0.01
        && (a - 1.0).abs() <= 0.01
}

/// sRGB components of a view's layer background color, if layer-backed.
///
/// # Safety
///
/// `view` must be a live AppKit view on the main thread.
unsafe fn layer_bg_components(view: &AnyObject) -> Option<(f64, f64, f64, f64)> {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let layer: *mut AnyObject = msg_send![view, layer];
        if layer.is_null() {
            return None;
        }
        let cg: *const CGColor = msg_send![layer, backgroundColor];
        if cg.is_null() {
            return None;
        }
        let color: *mut AnyObject = msg_send![class!(NSColor), colorWithCGColor: cg];
        srgb_components(color)
    }
}

/// Whether a view's layer exists and is marked opaque.
///
/// # Safety
///
/// `view` must be a live AppKit view on the main thread.
unsafe fn layer_is_opaque(view: &AnyObject) -> bool {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let layer: *mut AnyObject = msg_send![view, layer];
        if layer.is_null() {
            return false;
        }
        msg_send![layer, isOpaque]
    }
}

/// `NSColor` attribute `key` stored at a UTF-16 index, if present.
///
/// # Safety
///
/// `native`'s views are live and this runs on the main thread.
unsafe fn storage_color(native: &NativeTranscript, index: usize, key: &str) -> *mut AnyObject {
    // SAFETY: the caller upholds the contract above.
    unsafe {
        let storage = native.storage();
        if index >= native.storage_len() {
            return std::ptr::null_mut();
        }
        let attrs: *mut AnyObject = msg_send![storage,
            attributesAtIndex: index,
            effectiveRange: std::ptr::null_mut::<NSRange>()];
        if attrs.is_null() {
            return std::ptr::null_mut();
        }
        let ns_key = ns_string_from_str(key);
        msg_send![attrs, objectForKey: &*ns_key]
    }
}

/// Self-contained macOS layout proof, exposed to the shell as
/// `crate::transcript::layout_proof` for AppKit-main-thread harnesses
/// (e.g. a `--poc-smoke` flag). Builds a real
/// `NSTextView`/`NSScrollView` at a fixed nonzero viewport (640×400)
/// offscreen and lays out, through the exact code paths the
/// transcript uses:
///
/// - a CJK paragraph (real glyph wrapping),
/// - a heading,
/// - a 400-character unwrapped code line,
/// - an http link (attribute verified in storage; never clicked),
/// - italic and bold-italic runs (stored fonts must carry the
///   requested descriptor traits),
/// - a collapsed then expanded `Role::System` tool row (action
///   attribute verified in storage; never clicked),
/// - a 3-column GFM table with left/center/right alignment, inline
///   markup, and long wrapping cells (measured bounds, palette
///   colors in dark and light, and a narrower-resize rewrap),
/// - spacer segments (one blank space clamped to an exact paragraph
///   height on the set_all, append, and replace paths, with the
///   surrounding separators unpolluted), a fractional
///   `line_y`/`scroll_line_to` anchor round-trip, a prose
///   selection preserved across a range replacement above it, and
///   a copy crossing a spacer (prose on both sides preserved,
///   separated by blank whitespace only).
///
/// It then verifies: measured document height, detach at the top,
/// bottom detection after `scroll_to_bottom`, selection round-trip
/// (`setSelectedRange` → `selectedRange`), a glyph-anchor round-trip
/// inside the CJK run, Copy/tool hit testing at the right half of
/// each span's last glyph (hit) and just past the span (no hit), and
/// prepend-anchor preservation (scroll to a
/// marker glyph, prepend a tall segment, scroll to the same marker
/// at its shifted index, and confirm the top glyph and scroll Y are
/// consistent with only the prepended height added). It also
/// verifies bottom-metrics purity (measuring never scrolls),
/// manual detachment at the top, streaming appends while detached
/// (origin and top glyph unchanged) and while following (the
/// re-pin lands at distance 0), and a prepend restore that stays
/// detached instead of snapping to the bottom. It then flips
/// this transcript between the dark and light palettes — its own
/// views only, never a global appearance — and verifies effective
/// AppKit appearance, opaque paper drawing, stored run colors for
/// body/role/heading/link/inline/fenced code, and that anchor and
/// selection survive each rebuild.
///
/// Nothing is displayed, clicked, or opened: the only pasteboard
/// writes go to private unique-name boards (never the general
/// pasteboard), and no browser launches occur. Returns a one-line
/// summary on success, `Err` with a safe description on the first
/// failed check. Instantiate only on the main thread with AppKit
/// present.
pub fn layout_proof() -> Result<String, String> {
    let cjk = "漢字漢字漢字漢字漢字漢字漢字漢字漢字漢字漢字漢字漢字漢字漢字漢字";
    let long_code = "x".repeat(400);
    // Tall enough to exceed the fixed 400pt viewport by a wide
    // margin, so detach, bottom detection, and mid-document anchor
    // scrolling are genuinely exercised (not clamped at max scroll).
    let tall_paras = (0..6)
        .map(|i| {
            format!("{cjk}段落その{i}です。これは日本語の長い文章で、折り返しを発生させます。")
        })
        .collect::<Vec<_>>()
        .join("\n\n");
    let text = format!(
        "# 見出し Heading\n\n{cjk}これは日本語のテキストです。追加の文章で折り返しを発生させます。\n\n{tall_paras}\n\n```\n{long_code}\n```\n\n```rust\n{long_code}\n```\n\nSee [docs](https://example.com/docs) for details. {cjk}末尾の段落です。\n"
    );
    let message = Message::new("proof-1", Role::Assistant, &text);
    let seg = render_message(&message, false);

    let (sender, _receiver) = tokio::sync::mpsc::unbounded_channel::<NativeMsg>();
    // SAFETY: harnesses call this on the main thread with AppKit
    // present (see the doc comment); the proof never installs its
    // views into a window.
    let native = unsafe { NativeTranscript::new(sender, Palette::new(false)) };
    native.set_all(std::slice::from_ref(&seg));

    let doc_height = native.document_height();
    if doc_height < 160.0 {
        return Err(format!(
            "proof: document height {doc_height:.1} too small for wrapped CJK + long code line at the fixed viewport"
        ));
    }

    // Detached at the top, then bottom detection.
    let initial_distance = native.distance_from_bottom();
    if initial_distance < 10.0 {
        return Err(format!(
            "proof: expected detached start, distance={initial_distance:.1}"
        ));
    }
    native.scroll_to_bottom();
    let bottom_distance = native.distance_from_bottom();
    if bottom_distance > 2.0 {
        return Err(format!(
            "proof: expected at bottom after scroll_to_bottom, distance={bottom_distance:.1}"
        ));
    }

    // UTF-16 index helpers over the rendered plain text.
    let utf16_at = |needle: &str| -> Result<usize, String> {
        seg.plain
            .find(needle)
            .map(|b| super::render::utf16_range_for_byte_range(&seg.plain, b, b).0)
            .ok_or_else(|| format!("proof: {needle:?} missing from plain text"))
    };
    let cjk_utf16_start = utf16_at(cjk)?;
    if cjk_utf16_start == 0 {
        return Err("proof: CJK anchor at 0".to_string());
    }

    // Glyph-anchor round-trip inside the CJK run.
    native.scroll_top_to_utf16(cjk_utf16_start);
    let top = native.top_utf16_index();
    if !drift_ok(cjk_utf16_start, top, 4) {
        return Err(format!(
            "proof: anchor drift (expected near {cjk_utf16_start}, got top {top})"
        ));
    }

    // Selection round-trip on the live text view.
    // SAFETY: main thread, live views.
    let selected_ok = unsafe {
        let wanted = NSRange {
            location: cjk_utf16_start,
            length: 4,
        };
        let _: () = msg_send![&*native.text_view, setSelectedRange: wanted];
        let got: NSRange = msg_send![&*native.text_view, selectedRange];
        got.location == wanted.location && got.length == wanted.length
    };
    if !selected_ok {
        return Err("proof: selection round-trip failed".to_string());
    }

    // Link attribute present in real storage; not clicked, no open.
    let link_run = seg
        .runs
        .iter()
        .position(|r| r.link.as_deref() == Some("https://example.com/docs"))
        .ok_or("proof: https link run missing from render")?;
    let (link_loc, _) = seg.run_utf16_range(link_run).ok_or("proof: link range")?;
    // SAFETY: main thread, live views, index inside the document.
    let stored_link = unsafe { storage_attr_string(&native, link_loc, "NSLink") };
    if stored_link.as_deref() != Some("https://example.com/docs") {
        return Err(format!("proof: stored NSLink mismatch: {stored_link:?}"));
    }

    // Action hit testing without synthesising mouse events, pasteboard
    // writes, or browser opens: a point in the right half of the last
    // glyph of the Copy span must hit its action (an insertion-index
    // lookup rounds that point one past the run and misses), and a
    // point just past the span must not.
    let copy_run = seg
        .runs
        .iter()
        .position(|r| r.style == Style::CodeCopy)
        .ok_or("proof: copy run missing from render")?;
    let (copy_loc, copy_len) = seg.run_utf16_range(copy_run).ok_or("proof: copy range")?;
    let copy_last = copy_loc + copy_len - 1;
    // SAFETY: main thread, live views, index inside the document.
    let copy_point = unsafe { glyph_view_point(&native.text_view, copy_last, 0.75, 0.5) }
        .ok_or("proof: copy glyph point")?;
    // SAFETY: main thread, live views; attribute read only.
    let copy_hit = unsafe { action_at_view_point(&native.text_view, copy_point) };
    if copy_hit.as_deref() != Some("kcode-copy:0:proof-1") {
        return Err(format!("proof: copy right-half hit mismatch: {copy_hit:?}"));
    }
    let past_copy = CGPoint::new(copy_point.x + 40.0, copy_point.y);
    // SAFETY: main thread, live views; attribute read only.
    let past_copy_hit = unsafe { action_at_view_point(&native.text_view, past_copy) };
    if past_copy_hit.is_some() {
        return Err(format!(
            "proof: point past copy span unexpectedly hit: {past_copy_hit:?}"
        ));
    }

    // Italic and bold-italic runs must lay out through the font
    // descriptor trait path (a wrong selector there crashes), and
    // the stored fonts must carry the requested symbolic traits
    // (italic = 1<<0, bold = 1<<1 on NSFontDescriptor).
    let styled_msg = Message::new(
        "proof-font",
        Role::Assistant,
        "Plain *italic words* and ***bold italic words*** end.\n",
    );
    let styled = render_message(&styled_msg, false);
    let italic_run = styled
        .runs
        .iter()
        .position(|r| r.italic && !r.bold)
        .ok_or("proof: italic run missing from render")?;
    let bold_italic_run = styled
        .runs
        .iter()
        .position(|r| r.italic && r.bold)
        .ok_or("proof: bold italic run missing from render")?;
    native.set_all(std::slice::from_ref(&styled));
    let _ = native.document_height();
    // SAFETY: main thread, live views, indexes inside the document.
    let font_traits = |run_index: usize| -> Result<u32, String> {
        unsafe {
            let (loc, _) = styled
                .run_utf16_range(run_index)
                .ok_or("proof: styled run range")?;
            let storage = native.storage();
            let attrs: *mut AnyObject = msg_send![storage,
                attributesAtIndex: loc,
                effectiveRange: std::ptr::null_mut::<NSRange>()];
            if attrs.is_null() {
                return Err("proof: styled attrs null".to_string());
            }
            let key = ns_string_from_str("NSFont");
            let font: *mut AnyObject = msg_send![attrs, objectForKey: &*key];
            if font.is_null() {
                return Err("proof: styled NSFont null".to_string());
            }
            let descriptor: *mut AnyObject = msg_send![&*font, fontDescriptor];
            if descriptor.is_null() {
                return Err("proof: styled fontDescriptor null".to_string());
            }
            Ok(msg_send![descriptor, symbolicTraits])
        }
    };
    let italic_traits = font_traits(italic_run)?;
    let bold_italic_traits = font_traits(bold_italic_run)?;
    if italic_traits & 1 == 0 {
        return Err(format!(
            "proof: italic font lacks italic trait: {italic_traits}"
        ));
    }
    if bold_italic_traits & 3 != 3 {
        return Err(format!(
            "proof: bold italic font lacks bold+italic traits: {bold_italic_traits}"
        ));
    }

    // Tool toggle wiring: collapsed height < expanded height, and
    // the summary glyph carries our encoded action attribute.
    let tool_msg = Message::new(
        "proof-tool",
        Role::System,
        "Ran cargo test\n40 passed\n0 failed\n",
    );
    let collapsed = render_message(&tool_msg, false);
    let expanded = render_message(&tool_msg, true);
    native.set_all(std::slice::from_ref(&collapsed));
    let collapsed_height = native.document_height();
    // SAFETY: index 0 is the toggle glyph; attribute read only.
    let stored_action = unsafe { storage_attr_string(&native, 0, ACTION_KEY) };
    if stored_action.as_deref() != Some("kcode-tool:proof-tool") {
        return Err(format!(
            "proof: toggle action attribute mismatch: {stored_action:?}"
        ));
    }
    // Same hit test as Copy, on the last glyph of the collapsed tool
    // summary (the end of the document here): right half hits,
    // just past the span does not. Attribute reads only; nothing is
    // clicked, copied, or opened.
    let tool_last = collapsed.utf16_len() - 1;
    // SAFETY: main thread, live views, index inside the document.
    let tool_point = unsafe { glyph_view_point(&native.text_view, tool_last, 0.75, 0.5) }
        .ok_or("proof: tool glyph point")?;
    // SAFETY: main thread, live views; attribute read only.
    let tool_hit = unsafe { action_at_view_point(&native.text_view, tool_point) };
    if tool_hit.as_deref() != Some("kcode-tool:proof-tool") {
        return Err(format!("proof: tool right-half hit mismatch: {tool_hit:?}"));
    }
    let past_tool = CGPoint::new(tool_point.x + 40.0, tool_point.y);
    // SAFETY: main thread, live views; attribute read only.
    let past_tool_hit = unsafe { action_at_view_point(&native.text_view, past_tool) };
    if past_tool_hit.is_some() {
        return Err(format!(
            "proof: point past tool span unexpectedly hit: {past_tool_hit:?}"
        ));
    }
    native.set_all(std::slice::from_ref(&expanded));
    let expanded_height = native.document_height();
    if expanded_height <= collapsed_height + 10.0 {
        return Err(format!(
            "proof: expanded tool row not taller (collapsed={collapsed_height:.1} expanded={expanded_height:.1})"
        ));
    }

    // Prepend-anchor preservation with a unique marker glyph.
    // Both segments are tall so the marker sits mid-document,
    // well inside the scrollable range at the fixed viewport.
    let marker = "ANCHOR-MARKER-42";
    let filler = |n: usize, tag: &str| -> String {
        (0..n)
            .map(|i| {
                format!(
                    "Filler paragraph {tag} {i} with enough words to wrap across the available width for sure."
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n")
    };
    let seg_a = render_message(
        &Message::new("proof-a", Role::Assistant, filler(4, "A")),
        false,
    );
    let seg_b = render_message(
        &Message::new(
            "proof-b",
            Role::Assistant,
            format!(
                "{}\n\n{marker} marker paragraph target.\n\n{}",
                filler(6, "B"),
                // Deep trailing content keeps the marker anchor well
                // inside the scrollable range at the fixed viewport.
                filler(30, "C")
            ),
        ),
        false,
    );
    let offset_in_b = seg_b
        .plain
        .find(marker)
        .map(|b| super::render::utf16_range_for_byte_range(&seg_b.plain, b, b).0)
        .ok_or("proof: marker missing in segment B")?;
    native.set_all(&[seg_a.clone(), seg_b.clone()]);
    let height_before = native.document_height();
    let anchor_before = seg_a.utf16_len() + 2 + offset_in_b;
    native.scroll_top_to_utf16(anchor_before);
    let y_before = native.origin_y();
    let top_before = native.top_utf16_index();
    if !drift_ok(anchor_before, top_before, 4) {
        return Err(format!(
            "proof: pre-prepend anchor drift (expected near {anchor_before}, got {top_before})"
        ));
    }

    let seg_pre = render_message(
        &Message::new(
            "proof-pre",
            Role::Assistant,
            format!("# Prepended heading\n\n{}", filler(6, "P")),
        ),
        false,
    );
    native.set_all(&[seg_pre.clone(), seg_a.clone(), seg_b.clone()]);
    let height_after = native.document_height();
    if height_after <= height_before + 40.0 {
        return Err(format!(
            "proof: prepend did not grow document (before={height_before:.1} after={height_after:.1})"
        ));
    }
    let anchor_after = seg_pre.utf16_len() + 2 + seg_a.utf16_len() + 2 + offset_in_b;
    native.scroll_top_to_utf16(anchor_after);
    let y_after = native.origin_y();
    let top_after = native.top_utf16_index();
    if !drift_ok(anchor_after, top_after, 4) {
        return Err(format!(
            "proof: prepend anchor drift (expected near {anchor_after}, got {top_after})"
        ));
    }
    if y_after <= y_before + 20.0 {
        return Err(format!(
            "proof: prepend anchor Y did not advance (before={y_before:.1} after={y_after:.1})"
        ));
    }

    // Bottom metrics and pin/detach behaviour at the native
    // level. The entity decides sticking; here the exact native
    // operations it composes are verified: measuring never
    // scrolls, a manual scroll to the top detaches (distance is
    // the full travel), appending while detached moves neither
    // the origin nor the top glyph, re-pinning after an append
    // lands at distance 0, and a prepend anchor restore lands
    // mid-document — still detached, never snapped to the
    // bottom. Numbers only in errors; no document text.
    native.set_all(&[seg_a.clone(), seg_b.clone()]);
    native.scroll_to_bottom();
    let (pin_distance, pin_travel) = native.bottom_metrics();
    if pin_distance > 2.0 || pin_travel < 100.0 {
        return Err(format!(
            "proof: bottom metrics at pin (distance={pin_distance:.1} travel={pin_travel:.1})"
        ));
    }
    let pin_origin = native.origin_y();
    let (pin_distance2, pin_travel2) = native.bottom_metrics();
    if (pin_distance2 - pin_distance).abs() > 0.5
        || (pin_travel2 - pin_travel).abs() > 0.5
        || (native.origin_y() - pin_origin).abs() > 0.5
    {
        return Err("proof: bottom_metrics changed the scroll position".to_string());
    }

    // Manual detachment: scroll to the very top, as a user would.
    native.set_origin_y(0.0);
    let (top_distance, top_travel) = native.bottom_metrics();
    if top_distance <= super::STICK_EPSILON_PX || (top_distance - top_travel).abs() > 2.0 {
        return Err(format!(
            "proof: manual detach at top (distance={top_distance:.1} travel={top_travel:.1})"
        ));
    }
    let detach_origin = native.origin_y();
    let detach_top = native.top_utf16_index();

    // Streaming append while detached: content grows below the
    // viewport; origin and top glyph must not move.
    let stream_seg = render_message(
        &Message::new("proof-stream", Role::Assistant, filler(6, "S")),
        false,
    );
    native.append_segment(&stream_seg);
    let (stream_detached_distance, stream_detached_travel) = native.bottom_metrics();
    if stream_detached_travel <= top_travel + 20.0
        || (native.origin_y() - detach_origin).abs() > 0.5
        || native.top_utf16_index() != detach_top
        || stream_detached_distance <= super::STICK_EPSILON_PX
    {
        return Err(format!(
            "proof: append while detached moved the viewport (distance={stream_detached_distance:.1} travel={stream_detached_travel:.1})"
        ));
    }

    // Re-pin (the entity's jump/stick path), then stream again:
    // the second append plus re-pin still lands at distance 0.
    native.scroll_to_bottom();
    let (repinned_distance, repinned_travel) = native.bottom_metrics();
    if repinned_distance > 2.0 {
        return Err(format!(
            "proof: re-pin did not reach the bottom (distance={repinned_distance:.1} travel={repinned_travel:.1})"
        ));
    }
    let stream_seg2 = render_message(
        &Message::new("proof-stream-2", Role::Assistant, filler(4, "T")),
        false,
    );
    native.append_segment(&stream_seg2);
    native.scroll_to_bottom();
    let (stream_bottom_distance, stream_bottom_travel) = native.bottom_metrics();
    if stream_bottom_distance > 2.0 || stream_bottom_travel <= repinned_travel + 10.0 {
        return Err(format!(
            "proof: streaming while following lost the bottom (distance={stream_bottom_distance:.1} travel={stream_bottom_travel:.1})"
        ));
    }

    // Prepend while detached: restoring the shifted marker lands
    // mid-document, still detached — it must not snap to the
    // bottom.
    native.set_all(&[seg_pre.clone(), seg_a.clone(), seg_b.clone()]);
    native.scroll_top_to_utf16(anchor_after);
    let (prepend_distance, prepend_travel) = native.bottom_metrics();
    let prepend_top = native.top_utf16_index();
    if prepend_distance <= super::STICK_EPSILON_PX
        || prepend_travel < 100.0
        || !drift_ok(anchor_after, prepend_top, 4)
    {
        return Err(format!(
            "proof: prepend restore not detached at marker (distance={prepend_distance:.1} travel={prepend_travel:.1} top={prepend_top} expected near {anchor_after})"
        ));
    }

    // Live palette flips on this proof transcript alone (no global
    // appearance is touched): dark, then back to light. Only colors
    // change, so glyph positions, the scroll anchor, and the
    // selection must survive each rebuild. Error strings carry static
    // labels only — never document text.
    let palette_text = format!(
        "# Head\n\n{}\n\nBody `inline_code` and [docs](https://example.com/docs) here.\n\n```rust\nlet proof = 1;\n```\n\n{}",
        filler(8, "F"),
        filler(20, "G")
    );
    let palette_seg = render_message(
        &Message::new("proof-palette", Role::Assistant, &palette_text),
        false,
    );
    let run_at = |pred: &dyn Fn(&Run) -> bool| -> Result<(usize, usize), String> {
        let idx = palette_seg
            .runs
            .iter()
            .position(pred)
            .ok_or("proof: palette run missing from render")?;
        palette_seg
            .run_utf16_range(idx)
            .ok_or_else(|| "proof: palette run range".to_string())
    };
    let (meta_loc, _) = run_at(&|r| r.style == Style::Meta)?;
    let (heading_loc, _) = run_at(&|r| r.style == Style::Heading(1))?;
    let (body_loc, _) = run_at(&|r| r.style == Style::Body && r.text.contains("Body"))?;
    let (link_loc2, _) = run_at(&|r| r.link.is_some())?;
    let (inline_loc, inline_len) = run_at(&|r| r.style == Style::InlineCode)?;
    let (code_loc, _) = run_at(&|r| r.style == Style::CodeBlock && r.text.contains("let proof"))?;

    native.set_all(std::slice::from_ref(&palette_seg));
    native.set_selected_range((inline_loc, inline_len));
    native.scroll_top_to_utf16(inline_loc);
    // The insertion-point probe at the scrolled-to glyph can round to
    // the start of that glyph's line, so the actually visible top —
    // not the target index — is the ground truth the flips must
    // reproduce exactly.
    let flip_y = native.origin_y();
    let flip_top = native.top_utf16_index();
    if flip_y <= 0.0 {
        return Err("proof: pre-flip anchor did not scroll".to_string());
    }

    for dark in [true, false] {
        let palette = Palette::new(dark);
        let theme = if dark { "dark" } else { "light" };
        let want_appearance = if dark {
            "NSAppearanceNameDarkAqua"
        } else {
            "NSAppearanceNameAqua"
        };
        native.apply_palette(palette, std::slice::from_ref(&palette_seg));

        // Effective appearance pinned on scroll, clip, and text views.
        // SAFETY: main thread, live views.
        let (scroll_name, clip_name, text_name) = unsafe {
            let clip = native.clip_view();
            let clip_ref: &AnyObject = if clip.is_null() {
                &native.text_view
            } else {
                &*clip
            };
            (
                effective_appearance_name(&native.scroll),
                effective_appearance_name(clip_ref),
                effective_appearance_name(&native.text_view),
            )
        };
        if scroll_name != want_appearance
            || clip_name != want_appearance
            || text_name != want_appearance
        {
            return Err(format!(
                "proof: {theme} effective appearance mismatch (scroll={scroll_name} clip={clip_name} text={text_name})"
            ));
        }

        // Opaque paper drawing: background colors, layer fill, caret,
        // and selection attributes all carry the palette tokens.
        // SAFETY: main thread, live views.
        let drawing_ok = unsafe {
            let clip = native.clip_view();
            let clip_ref: &AnyObject = if clip.is_null() {
                &native.scroll
            } else {
                &*clip
            };
            let scroll_bg: *mut AnyObject = msg_send![&*native.scroll, backgroundColor];
            let clip_bg: *mut AnyObject = msg_send![clip_ref, backgroundColor];
            let text_bg: *mut AnyObject = msg_send![&*native.text_view, backgroundColor];
            let caret_color: *mut AnyObject = msg_send![&*native.text_view, insertionPointColor];
            let sel_attrs: *mut AnyObject = msg_send![&*native.text_view, selectedTextAttributes];
            let (sel_fg, sel_bg) = if sel_attrs.is_null() {
                (std::ptr::null_mut(), std::ptr::null_mut())
            } else {
                let fg_key = ns_string_from_str("NSColor");
                let bg_key = ns_string_from_str("NSBackgroundColor");
                (
                    msg_send![sel_attrs, objectForKey: &*fg_key],
                    msg_send![sel_attrs, objectForKey: &*bg_key],
                )
            };
            let draws_scroll: bool = msg_send![&*native.scroll, drawsBackground];
            let draws_clip: bool = msg_send![clip_ref, drawsBackground];
            let draws_text: bool = msg_send![&*native.text_view, drawsBackground];
            let views = [&*native.scroll, &*native.text_view];
            draws_scroll
                && draws_clip
                && draws_text
                && token_matches(srgb_components(scroll_bg), palette.paper)
                && token_matches(srgb_components(clip_bg), palette.paper)
                && token_matches(srgb_components(text_bg), palette.paper)
                && token_matches(srgb_components(caret_color), palette.caret)
                && token_matches(srgb_components(sel_bg), palette.selection)
                && token_matches(srgb_components(sel_fg), palette.selection_text)
                && views.iter().all(|v| {
                    layer_is_opaque(v) && token_matches(layer_bg_components(v), palette.paper)
                })
        };
        if !drawing_ok {
            return Err(format!("proof: {theme} drawing tokens mismatch"));
        }

        // Stored run colors in the real text storage.
        let run_color = |loc: usize, key: &str, token: u32| {
            // SAFETY: main thread, live views, indexes in the document.
            unsafe { token_matches(srgb_components(storage_color(&native, loc, key)), token) }
        };
        // The role label paints in the paper color (invisible but
        // still stored text, like the web's screen-reader heading).
        let colors_ok = run_color(meta_loc, "NSColor", palette.paper)
            && run_color(heading_loc, "NSColor", palette.navy)
            && run_color(body_loc, "NSColor", palette.navy)
            && run_color(link_loc2, "NSColor", palette.indigo)
            && run_color(inline_loc, "NSColor", palette.inline_text)
            && run_color(inline_loc, "NSBackgroundColor", palette.inline_bg)
            && run_color(code_loc, "NSColor", palette.code_text)
            && run_color(code_loc, "NSBackgroundColor", palette.code_bg);
        if !colors_ok {
            return Err(format!("proof: {theme} stored run colors mismatch"));
        }

        // Selection survives the rebuild verbatim; the caller-side
        // anchor restore (scroll the same glyph back to the top, as
        // the transcript entity does) lands on the same geometry.
        if native.selected_range() != (inline_loc, inline_len) {
            return Err(format!("proof: {theme} flip lost the selection"));
        }
        native.scroll_top_to_utf16(inline_loc);
        let top_after_flip = native.top_utf16_index();
        if top_after_flip != flip_top || native.origin_y() != flip_y {
            return Err(format!(
                "proof: {theme} flip moved the visible top (top {top_after_flip} vs {flip_top}, y {:.1} vs {flip_y:.1})",
                native.origin_y()
            ));
        }
    }

    // The stored native string is what `rendered_matches` checks.
    if !native.stored_text_contains("inline_code") {
        return Err("proof: stored native text missing inline code".to_string());
    }
    if native.stored_text_contains("proof-absent-marker") {
        return Err("proof: stored native text matched an absent marker".to_string());
    }

    // GFM table through the same native paths as a real timeline:
    // measured cell bounds (non-overlap, alignment, wrapping,
    // selectable round-trip), stored colors against both palettes,
    // and a resize narrower that rewraps taller while staying
    // aligned. Offscreen here, so window attachment is not
    // required; `Transcript::table_verified` requires it live.
    // Errors carry static labels and numbers only.
    let long_cell = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango";
    let table_text = format!(
        "| Name | Middle | Right |\n| :--- | :---: | ---: |\n| **bold** `code` [docs](https://example.com/docs) | {long_cell} | {long_cell} |\n| short | {long_cell} | x |\n"
    );
    let table_seg = render_message(
        &Message::new("proof-table", Role::Assistant, &table_text),
        false,
    );
    if table_seg.tables.len() != 1 || table_seg.tables[0].alignments.len() != 3 {
        return Err("proof: table render shape".to_string());
    }
    let build_checks = |palette: Palette| -> Vec<TableCellCheck> {
        let mut checks = Vec::new();
        for row in &table_seg.tables[0].rows {
            for cell in row {
                let text = super::render::utf16_slice(&table_seg.plain, cell.loc, cell.len)
                    .unwrap_or("")
                    .to_string();
                checks.push(TableCellCheck {
                    range: (cell.loc, cell.len),
                    text,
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
        checks
    };
    for dark in [true, false] {
        let palette = Palette::new(dark);
        let theme = if dark { "dark" } else { "light" };
        if super::render::contrast_ratio(palette.navy, palette.paper) < 4.5
            || super::render::contrast_ratio(palette.navy, palette.indigo_tint) < 4.5
        {
            return Err(format!("proof: table {theme} text contrast below AA"));
        }
        native.apply_palette(palette, std::slice::from_ref(&table_seg));
        native
            .measure_table(&build_checks(palette), palette, false)
            .map_err(|e| format!("proof: table {theme}: {e}"))?;
    }
    // Resize narrower: cells rewrap taller and stay aligned.
    let light = Palette::new(false);
    let wide_height = native.document_height();
    // SAFETY: main thread, live views.
    unsafe {
        let frame: CGRect = msg_send![&*native.text_view, frame];
        let narrow = CGRect::new(
            CGPoint::new(0.0, 0.0),
            CGSize::new(400.0, frame.size.height),
        );
        let _: () = msg_send![&*native.text_view, setFrame: narrow];
    }
    native.sync_frame_height();
    let narrow_height = native.document_height();
    if narrow_height <= wide_height + 10.0 {
        return Err(format!(
            "proof: table resize did not rewrap (wide={wide_height:.1} narrow={narrow_height:.1})"
        ));
    }
    native
        .measure_table(&build_checks(light), light, false)
        .map_err(|e| format!("proof: table narrow: {e}"))?;
    // SAFETY: main thread, live views.
    unsafe {
        let frame: CGRect = msg_send![&*native.text_view, frame];
        let restore = CGRect::new(
            CGPoint::new(0.0, 0.0),
            CGSize::new(640.0, frame.size.height),
        );
        let _: () = msg_send![&*native.text_view, setFrame: restore];
    }
    native.set_all(std::slice::from_ref(&table_seg));
    let _ = native.document_height();

    // Spacer segments, fractional line anchors, and selection
    // preservation across range edits. A spacer is one blank space
    // whose paragraph is clamped to exactly its height, reserving
    // the band a GPUI work block is painted over. Heights are
    // measured as line-fragment heights through the layout manager;
    // separator pollution is checked with line-top deltas (the two
    // separator lines around a spacer must stay at body height, so
    // each delta below stays well under twice the spacer height).
    // Errors carry static labels and numbers only.
    let spacer_a = render_message(
        &Message::new("proof-spacer-a", Role::Assistant, filler(10, "SPA")),
        false,
    );
    let spacer_b = render_message(
        &Message::new(
            "proof-spacer-b",
            Role::Assistant,
            format!(
                "{}\n\nSPACER-AFTER-MARKER target paragraph.\n\n{}",
                filler(6, "SPB"),
                filler(24, "SPC")
            ),
        ),
        false,
    );
    let spacer120 = spacer("proof-spacer-120", 120);
    let spacer80 = spacer("proof-spacer-80", 80);
    // Line-fragment height of the line containing UTF-16 `index`.
    let frag_height = |index: usize| -> Result<f64, String> {
        // SAFETY: main thread, live views, index inside the document.
        unsafe {
            let layout: *mut AnyObject = msg_send![&*native.text_view, layoutManager];
            let container: *mut AnyObject = msg_send![&*native.text_view, textContainer];
            if layout.is_null() || container.is_null() {
                return Err("proof: spacer layout unavailable".to_string());
            }
            let _: () = msg_send![layout, ensureLayoutForTextContainer: container];
            let glyph_range: NSRange = msg_send![layout,
                glyphRangeForCharacterRange: NSRange { location: index, length: 1 },
                actualCharacterRange: std::ptr::null_mut::<NSRange>()];
            let frag: CGRect = msg_send![layout,
                lineFragmentRectForGlyphAtIndex: glyph_range.location,
                effectiveRange: std::ptr::null_mut::<NSRange>()];
            Ok(frag.size.height)
        }
    };
    let a_last = spacer_a.utf16_len() - 1;
    let spacer_loc = spacer_a.utf16_len() + 2;
    let b_start = spacer_loc + 3;

    // set_all path: spacer between two prose segments.
    native.set_all(&[spacer_a.clone(), spacer120.clone(), spacer_b.clone()]);
    let _ = native.document_height();
    let spaced_h = frag_height(spacer_loc)?;
    if (spaced_h - 120.0).abs() > 1.0 {
        return Err(format!(
            "proof: spacer height via set_all {spaced_h:.1} != 120"
        ));
    }
    let before_delta = native.line_y(spacer_loc) - native.line_y(a_last);
    if !(before_delta > 0.0 && before_delta < 60.0) {
        return Err(format!(
            "proof: separator before spacer polluted (delta={before_delta:.1})"
        ));
    }
    let after_delta = native.line_y(b_start) - native.line_y(spacer_loc);
    if !(after_delta > 120.0 && after_delta < 180.0) {
        return Err(format!(
            "proof: separator after spacer polluted (delta={after_delta:.1})"
        ));
    }
    let b_h = frag_height(b_start)?;
    if b_h >= 60.0 {
        return Err(format!(
            "proof: prose after spacer took spacer height {b_h:.1}"
        ));
    }

    // Fractional line anchor: scroll_line_to(…, 37.5) puts the line
    // top at exactly 37.5 viewport points and line_y reads it back;
    // the origin delta equals the line-Y delta.
    let marker_byte = spacer_b
        .plain
        .find("SPACER-AFTER-MARKER")
        .ok_or("proof: spacer marker missing from render")?;
    let marker_off =
        super::render::utf16_range_for_byte_range(&spacer_b.plain, marker_byte, marker_byte).0;
    let anchor_idx = b_start + marker_off;
    native.set_origin_y(0.0);
    let anchor_y0 = native.line_y(anchor_idx);
    native.scroll_line_to(anchor_idx, 37.5);
    let anchor_y1 = native.line_y(anchor_idx);
    let anchor_origin = native.origin_y();
    if anchor_y0 <= 37.5 || (anchor_y1 - 37.5).abs() > 0.5 {
        return Err(format!(
            "proof: fractional anchor (before={anchor_y0:.2} after={anchor_y1:.2} target=37.5)"
        ));
    }
    if ((anchor_y0 - anchor_y1) - anchor_origin).abs() > 0.5 {
        return Err(format!(
            "proof: fractional anchor delta (y0={anchor_y0:.2} y1={anchor_y1:.2} origin={anchor_origin:.2})"
        ));
    }

    // Append path, including a spacer at the very end and prose
    // appended after it.
    native.set_all(std::slice::from_ref(&spacer_a));
    native.append_segment(&spacer120);
    let _ = native.document_height();
    let appended_h = frag_height(spacer_loc)?;
    if (appended_h - 120.0).abs() > 1.0 {
        return Err(format!(
            "proof: spacer height via append-at-end {appended_h:.1} != 120"
        ));
    }
    native.append_segment(&spacer_b);
    let _ = native.document_height();
    let appended_after_delta = native.line_y(b_start) - native.line_y(spacer_loc);
    if (frag_height(spacer_loc)? - 120.0).abs() > 1.0
        || !(appended_after_delta > 120.0 && appended_after_delta < 180.0)
    {
        return Err(format!(
            "proof: append after spacer polluted (delta={appended_after_delta:.1})"
        ));
    }

    // Replace path: swap the trailing prose for a shorter spacer,
    // then swap prose back (no leftover exact height).
    native.replace_segment(b_start, spacer_b.utf16_len(), &spacer80);
    let _ = native.document_height();
    let replaced_h = frag_height(b_start)?;
    if (replaced_h - 80.0).abs() > 1.0 {
        return Err(format!(
            "proof: spacer height via replace {replaced_h:.1} != 80"
        ));
    }
    native.replace_segment(b_start, spacer80.utf16_len(), &spacer_b);
    let _ = native.document_height();
    let restored_h = frag_height(b_start)?;
    if restored_h >= 60.0 {
        return Err(format!(
            "proof: prose replacing spacer kept spacer height {restored_h:.1}"
        ));
    }
    if (frag_height(spacer_loc)? - 120.0).abs() > 1.0 {
        return Err("proof: first spacer changed by later replace".to_string());
    }

    // Selection round-trips through a real private pasteboard and
    // the prior selection is restored; prose selection survives a
    // range replacement above it without rerendering the prose.
    let needle = "SPB 3";
    let needle_byte = spacer_b
        .plain
        .find(needle)
        .ok_or("proof: selection needle missing from render")?;
    let needle_off =
        super::render::utf16_range_for_byte_range(&spacer_b.plain, needle_byte, needle_byte).0;
    let needle_len = super::render::utf16_len(needle);
    let needle_loc = b_start + needle_off;
    native.set_selected_range((needle_loc, needle_len));
    if !native.selection_roundtrip(needle_loc, needle_len) {
        return Err("proof: selection round-trip via private pasteboard failed".to_string());
    }
    if native.selected_range() != (needle_loc, needle_len) {
        return Err("proof: selection round-trip did not restore selection".to_string());
    }
    native.set_selected_range((0, 4));
    if !native.selection_roundtrip(needle_loc, needle_len) || native.selected_range() != (0, 4) {
        return Err("proof: selection round-trip restore mismatch".to_string());
    }
    if native.selection_roundtrip(needle_loc, 0)
        || native.selection_roundtrip(needle_loc, usize::MAX)
        || native.selected_range() != (0, 4)
    {
        return Err("proof: selection round-trip rejection changed selection".to_string());
    }
    let spacer_a2 = render_message(
        &Message::new("proof-spacer-a2", Role::Assistant, filler(13, "SPA2")),
        false,
    );
    let delta = spacer_a2.utf16_len() as i64 - spacer_a.utf16_len() as i64;
    native.set_selected_range((needle_loc, needle_len));
    native.replace_segment(0, spacer_a.utf16_len(), &spacer_a2);
    let expected_loc = (needle_loc as i64 + delta) as usize;
    if native.selected_range() != (expected_loc, needle_len) {
        return Err(format!(
            "proof: selection across replace (got {:?} expected loc {expected_loc})",
            native.selected_range()
        ));
    }
    if !native.selection_roundtrip(expected_loc, needle_len) {
        return Err("proof: selection round-trip after replace failed".to_string());
    }

    // Copy crossing the spacer: the last prose of the segment before
    // the spacer and the first prose after it copy as those exact
    // prose pieces separated by blank whitespace only (the blank-line
    // separators and the spacer's one blank space). Plain-text
    // conversion may normalize the whitespace run, so the assertion
    // is prose pieces plus an all-whitespace middle — never the
    // exact separator bytes. The prior selection is restored.
    // Numbers only in errors; no copied text.
    {
        let a2_len = spacer_a2.utf16_len();
        let cross_spacer_loc = a2_len + 2;
        let cross_b_start = cross_spacer_loc + 3;
        let cross_start = a2_len - 4;
        let cross_len = cross_b_start + 6 - cross_start;
        let head_prose =
            super::render::utf16_slice(&spacer_a2.plain, cross_start, 4).unwrap_or("");
        let tail_prose = super::render::utf16_slice(&spacer_b.plain, 0, 6).unwrap_or("");
        let prior_selection = native.selected_range();
        let copy = native.copy_selection_plain(cross_start, cross_len);
        let restored = native.selected_range() == prior_selection;
        match copy {
            Ok(copy)
                if restored && spacer_crossing_ok(&copy.copied, head_prose, tail_prose) => {}

            Ok(copy) => {
                let middle_len = copy
                    .copied
                    .len()
                    .saturating_sub(head_prose.len() + tail_prose.len());
                return Err(format!(
                    "proof: spacer-crossing copy (code={} restored={} copied_utf16={} middle_len={} head_utf16={} tail_utf16={})",
                    copy.diag.code,
                    restored as u8,
                    super::render::utf16_len(&copy.copied),
                    middle_len,
                    super::render::utf16_len(head_prose),
                    super::render::utf16_len(tail_prose)
                ));
            }
            Err(diag) => {
                return Err(format!(
                    "proof: spacer-crossing copy (code={} restored={} back_len={} want_len={} wrote_mask={} ctl_declare={} ctl_set={} ctl_match={})",
                    diag.code,
                    restored as u8,
                    diag.back_len,
                    diag.want_len,
                    diag.wrote_mask,
                    diag.control_declare,
                    diag.control_set as u8,
                    diag.control_match as u8
                ));
            }
        }
    }

    Ok(format!(
        "proof ok: viewport=640x400 doc_height={doc_height:.1} initial_distance={initial_distance:.1} bottom_distance={bottom_distance:.1} cjk_anchor={cjk_utf16_start} top={top} selection=ok link=ok fonts=ok hit=ok toggle_collapsed={collapsed_height:.1} toggle_expanded={expanded_height:.1} prepend_height_delta={:.1} prepend_y_delta={:.1} utf16_len={} palette=ok appearances=ok drawing=ok run_colors=ok anchor_selection=ok bottom_metrics=ok detach=ok stream_detached=ok stream_bottom=ok prepend_detached=ok table=ok table_resize=ok spacer=ok spacer_h={:.1} anchor_frac=ok anchor_y={:.2} selection_replace=ok selection_spacer_copy=ok",
        height_after - height_before,
        y_after - y_before,
        seg.utf16_len(),
        spaced_h,
        anchor_y1
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_mapping_shifts_prose_after_a_replace_above_it() {
        // Replace [0, 50) with 80 units: a selection at 100 keeps
        // the same characters, shifted by the +30 delta.
        assert_eq!(
            map_selection_after_replace((100, 10), 0, 50, 80),
            (130, 10)
        );
        // Shrink above: delta -30.
        assert_eq!(
            map_selection_after_replace((100, 10), 0, 50, 20),
            (70, 10)
        );
        // Selection entirely before the range is untouched.
        assert_eq!(map_selection_after_replace((10, 5), 50, 20, 30), (10, 5));
        // Selection ending exactly at the range start is untouched.
        assert_eq!(map_selection_after_replace((40, 10), 50, 20, 30), (40, 10));
        // Selection starting exactly at the range end shifts by delta.
        assert_eq!(
            map_selection_after_replace((70, 10), 50, 20, 30),
            (80, 10)
        );
    }

    #[test]
    fn selection_mapping_inside_a_replace_maps_onto_the_replacement() {
        // Wholly inside: select the whole replacement text.
        assert_eq!(
            map_selection_after_replace((55, 10), 50, 20, 30),
            (50, 30)
        );
        // Straddling the start: keeps the before-part and extends
        // over the replacement.
        assert_eq!(
            map_selection_after_replace((40, 20), 50, 20, 30),
            (40, 40)
        );
        // Cursor inside collapses to the replacement start.
        assert_eq!(map_selection_after_replace((55, 0), 50, 20, 30), (50, 0));
        // Replacement shrinks to nothing: selection collapses there.
        assert_eq!(map_selection_after_replace((55, 10), 50, 20, 0), (50, 0));
    }

    #[test]
    fn plain_board_candidates_follow_writable_order_and_always_include_legacy() {
        // Advertised order wins; the rest follow in fixed order.
        assert_eq!(
            plain_board_candidates(&["public.rtf", "public.utf8-plain-text"]),
            vec![0, 1, 2]
        );
        assert_eq!(
            plain_board_candidates(&["NSStringPboardType"]),
            vec![1, 0, 2]
        );
        assert_eq!(
            plain_board_candidates(&["public.plain-text", "public.utf8-plain-text"]),
            vec![2, 0, 1]
        );
        // Nothing advertised: the fixed set, legacy included.
        assert_eq!(plain_board_candidates(&[]), vec![0, 1, 2]);
        // Unknown types and repeats are ignored.
        assert_eq!(
            plain_board_candidates(&[
                "public.html",
                "public.utf8-plain-text",
                "public.utf8-plain-text"
            ]),
            vec![0, 1, 2]
        );
    }

    #[test]
    fn spacer_crossing_requires_prose_around_blank_whitespace_only() {
        // Exact stored form: blank-line separators around the
        // spacer's one blank space.
        assert!(spacer_crossing_ok("tail\n\n \n\nhead", "tail", "head"));
        // Whitespace-normalized forms still separate the prose with
        // blank whitespace only.
        assert!(spacer_crossing_ok("tail\n\nhead", "tail", "head"));
        assert!(spacer_crossing_ok("tail \nhead", "tail", "head"));
        // Visible text in the middle is not a spacer crossing.
        assert!(!spacer_crossing_ok("tail\n\nxyz\n\nhead", "tail", "head"));
        // No separator at all merges the prose.
        assert!(!spacer_crossing_ok("tailhead", "tail", "head"));
        // Prose pieces must survive verbatim at both ends.
        assert!(!spacer_crossing_ok("tail\n\n \n\nhed", "tail", "head"));
        assert!(!spacer_crossing_ok("tai\n\n \n\nhead", "tail", "head"));
    }
}

//! AppKit side: a plain-text `NSTextView` inside an `NSScrollView`.
//!
//! AppKit owns everything that makes a macOS text field feel native:
//! selection, copy/paste/cut, undo, dead keys, IME marked text, bidi text,
//! emoji graphemes, spellchecker underline handling, scrolling, and the
//! VoiceOver accessibility tree. This module adds only the composer keys:
//! a `keyDown:` override swallows Return (send) and Escape (cancel) in the
//! cases `crate::text::decide_key` selects, and passes every other key to
//! the superclass untouched.
//!
//! The override and the delegate callbacks report to Rust through a channel
//! stored in an ivar, following the pattern of GPUI's own `native_view`
//! example. The sender box is freed in `dealloc`.

use crate::text::{FONT_SIZE, INSET_X, INSET_Y, MIN_HEIGHT_PX, KeyAction, decide_key};
use crate::theme::Palette;
use futures::channel::mpsc::UnboundedSender;
use objc2::{
    Encode, class, msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyClass, AnyObject, ClassBuilder, Sel},
    sel,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use std::{
    cell::Cell,
    ffi::{CStr, c_char, c_void},
    ptr::NonNull,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
};

/// `NSShiftKeyMask`.
const SHIFT_MASK: usize = 1 << 17;
/// `NSControlKeyMask`.
const CONTROL_MASK: usize = 1 << 18;
/// `NSAlternateKeyMask`.
const OPTION_MASK: usize = 1 << 19;
/// `NSCommandKeyMask`.
const COMMAND_MASK: usize = 1 << 20;
/// `NSUTF8StringEncoding`.
const NS_UTF8_ENCODING: usize = 4;
/// `NSNoBorder`.
const NO_BORDER: isize = 0;
/// `NSViewWidthSizable`.
const WIDTH_SIZABLE: usize = 2;
/// Actual string value of AppKit's `NSForegroundColorAttributeName`.
/// The constant's name is not its value: AppKit exports `"NSColor"`.
/// The self-check verifies this against the exported constant itself.
const FOREGROUND_COLOR_ATTRIBUTE_NAME: &str = "NSColor";
/// Actual string value of AppKit's `NSBackgroundColorAttributeName`.
const BACKGROUND_COLOR_ATTRIBUTE_NAME: &str = "NSBackgroundColor";

/// `NSRange`, defined locally because `objc2-foundation` is not a
/// dependency of this crate. `CFRange` has the same layout but a
/// different `@encode` name and signed fields; `msg_send!` rejects it
/// for `NSRange` arguments and returns.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct NsRange {
    location: usize,
    length: usize,
}

// SAFETY: the encoding names the AppKit `NSRange` struct exactly.
unsafe impl objc2::Encode for NsRange {
    const ENCODING: objc2::Encoding =
        objc2::Encoding::Struct("_NSRange", &[usize::ENCODING, usize::ENCODING]);
}

// SAFETY: see the `Encode` impl above.
unsafe impl objc2::RefEncode for NsRange {
    const ENCODING_REF: objc2::Encoding = objc2::Encoding::Pointer(&Self::ENCODING);
}

/// Opaque `CGColor` (Core Graphics is not a dependency of this crate).
/// Only pointers to it cross the boundary; the layout is never inspected.
/// The encoding must name the struct: `msg_send!` rejects a `c_void`
/// pointer for `CGColor` properties with an encoding mismatch.
#[repr(C)]
struct CgColor {
    _opaque: std::ffi::c_void,
}

// SAFETY: the encoding names the Core Graphics `CGColor` struct exactly.
unsafe impl objc2::Encode for CgColor {
    const ENCODING: objc2::Encoding = objc2::Encoding::Struct("CGColor", &[]);
}

// SAFETY: see the `Encode` impl above.
unsafe impl objc2::RefEncode for CgColor {
    const ENCODING_REF: objc2::Encoding = objc2::Encoding::Pointer(&Self::ENCODING);
}

const SENDER: &CStr = c"sender";
const GENERATION: &CStr = c"generation";
const SEQUENCE: &CStr = c"sequence";
const UNDO_MANAGER_BOX: &CStr = c"undoManagerBox";
const PLACEHOLDER_BOX: &CStr = c"placeholderBox";
const PLACEHOLDER_RGB_BOX: &CStr = c"placeholderRgbBox";

/// Events from the native text view, consumed by `crate::Composer`.
///
/// `Submit` and `Cancel` carry the programmatic generation and a
/// per-view monotonic sequence from the moment of the key press. The
/// consumer drops any event whose generation a later programmatic set
/// superseded (fast thread switch) and any duplicate sequence (Return
/// mashed twice before the first message was consumed), so a queued
/// Return can never send the previous thread's draft or send twice.
#[derive(Debug)]
pub(crate) enum NativeMsg {
    /// Return was pressed. The string is the text at the moment of the
    /// press, not whenever the message is consumed.
    Submit {
        text: String,
        generation: u64,
        sequence: u64,
    },
    Cancel {
        generation: u64,
        sequence: u64,
    },
    /// The text changed. `generation` tags the programmatic generation the
    /// change belongs to: a programmatic set bumps it, so changes queued
    /// before the set are recognized as stale and dropped.
    TextChanged {
        text: String,
        generation: u64,
    },
}

/// A text edit to perform directly on the native text view.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(test), allow(dead_code))] // exercised by the AppKit self-check
pub(crate) enum TextEdit {
    SelectAll,
    DeleteBackward,
    Undo,
    Redo,
}

/// The live AppKit objects behind a composer. The scroll view is the native
/// view handed to GPUI; the text view lives inside it as its document view.
pub(crate) struct NativeText {
    // Declared first: fields drop in declaration order, and the manager
    // must die before the text view. Its registered actions retain the
    // text view as their target, so if the view owned the manager the
    // two would keep each other alive into a dealloc cycle. The text
    // view's ivar holds only a non-owning pointer to this manager.
    undo_manager: Retained<AnyObject>,
    scroll: Retained<AnyObject>,
    text_view: Retained<AnyObject>,
    generation: Arc<AtomicU64>,
    /// Last palette applied; `None` until the first apply in `new`.
    palette: Cell<Option<Palette>>,
}

impl Drop for NativeText {
    /// Clear the undo history while every field is still live.
    ///
    /// Registered actions retain the text view as their target. If the
    /// manager were dropped (by the field glue, or later by an
    /// autorelease-pool drain) after the text view deallocated, its
    /// dealloc would release those targets into dead objects.
    fn drop(&mut self) {
        // SAFETY: `Drop::drop` runs before any field drops, so the
        // manager and the text view are both live here.
        unsafe {
            let manager = Retained::as_ptr(&self.undo_manager).cast_mut();
            if !manager.is_null() {
                let _: () = msg_send![manager, removeAllActions];
            }
            // Clear the view's non-owning pointer before the manager
            // field drops: the view can outlive `NativeText` (GPUI's
            // native view also retains the scroll view), and after this
            // the getter must return nil rather than a dangling pointer.
            if let Some(ivar) = self.text_view.class().instance_variable(UNDO_MANAGER_BOX) {
                ivar.load_ptr::<*mut c_void>(&self.text_view)
                    .write(std::ptr::null_mut());
            }
        }
    }
}

impl NativeText {
    /// Build the scroll view and text view and wire the sender ivar.
    ///
    /// # Safety
    ///
    /// Must run on the main thread with AppKit available, which holds inside
    /// GPUI rendering on macOS. Callers gate this to real (non-test) apps.
    pub(crate) unsafe fn new(
        sender: UnboundedSender<NativeMsg>,
        generation: Arc<AtomicU64>,
        palette: Palette,
    ) -> Self {
        // SAFETY: AppKit classes are used as documented and every pointer
        // passed here is a live object owned by a `Retained` below.
        unsafe {
            let frame = CGRect::new(
                CGPoint::new(0.0, 0.0),
                CGSize::new(320.0, f64::from(MIN_HEIGHT_PX)),
            );
            let scroll_alloc: Allocated<AnyObject> = msg_send![class!(NSScrollView), alloc];
            let scroll: Retained<AnyObject> = msg_send![scroll_alloc, initWithFrame: frame];
            let _: () = msg_send![&*scroll, setHasVerticalScroller: true];
            let _: () = msg_send![&*scroll, setHasHorizontalScroller: false];
            let _: () = msg_send![&*scroll, setBorderType: NO_BORDER];

            let content: CGSize = msg_send![&*scroll, contentSize];
            let text_frame = CGRect::new(CGPoint::new(0.0, 0.0), content);
            let view_alloc: Allocated<AnyObject> = msg_send![composer_text_view_class(), alloc];
            let text_view: Retained<AnyObject> = msg_send![view_alloc, initWithFrame: text_frame];
            // Install the sender before any delegate callback can fire.
            install_sender(&text_view, sender);
            install_generation(&text_view, Arc::clone(&generation));
            install_sequence(&text_view, Arc::new(AtomicU64::new(0)));
            let undo_alloc: Allocated<AnyObject> = msg_send![class!(NSUndoManager), alloc];
            let undo_manager: Retained<AnyObject> = msg_send![undo_alloc, init];
            install_undo_manager(&text_view, &undo_manager);

            let font: Retained<AnyObject> =
                msg_send![class!(NSFont), systemFontOfSize: f64::from(FONT_SIZE)];
            let _: () = msg_send![&*text_view, setFont: &*font];
            let _: () = msg_send![&*text_view, setRichText: false];
            let _: () = msg_send![&*text_view, setAllowsUndo: true];
            let _: () = msg_send![&*text_view, setTextContainerInset: CGSize::new(f64::from(INSET_X), f64::from(INSET_Y))];

            let container: *mut AnyObject = msg_send![&*text_view, textContainer];
            if !container.is_null() {
                let _: () = msg_send![container, setWidthTracksTextView: true];
                let _: () = msg_send![container, setLineFragmentPadding: 0.0_f64];
            }
            let _: () = msg_send![&*text_view, setHorizontallyResizable: false];
            let _: () = msg_send![&*text_view, setVerticallyResizable: true];
            let _: () = msg_send![&*text_view, setAutoresizingMask: WIDTH_SIZABLE];

            let _: () = msg_send![&*scroll, setDocumentView: &*text_view];
            // The text view is its own delegate (weak, so no retain cycle).
            let _: () = msg_send![&*text_view, setDelegate: &*text_view];
            let label = ns_string_from_str("Message");
            let _: () = msg_send![&*text_view, setAccessibilityLabel: &*label];
            let empty = ns_string_from_str("");
            let _: () = msg_send![&*text_view, setString: &*empty];

            let native = Self {
                undo_manager,
                scroll,
                text_view,
                generation,
                palette: Cell::new(None),
            };
            native.apply_palette(palette);
            native
        }
    }

    /// Apply `palette` to every surface and text attribute. No-op when
    /// the same palette is already applied, so callers may invoke this on
    /// every render. Preserves the draft, selection, marked IME text,
    /// focus, and undo history: storage is only recolored (with undo
    /// registration disabled and the marked range skipped), never
    /// replaced, and the generation is untouched.
    pub(crate) fn apply_palette(&self, palette: Palette) {
        if self.palette.get() == Some(palette) {
            return;
        }
        self.palette.set(Some(palette));
        // SAFETY: the views are live for as long as `self` is.
        unsafe {
            apply_palette_to_views(&self.scroll, &self.text_view, palette);
            // The placeholder paints in the palette slate; refresh its
            // color and repaint so a theme flip recolors it.
            install_placeholder_rgb(&self.text_view, palette.slate);
            let _: () = msg_send![&*self.text_view, setNeedsDisplay: true];
        }
    }

    /// Set the paint-only placeholder drawn while the text is empty.
    /// An empty string clears it. The string lives outside the text
    /// storage, so it can never enter the draft; `draw_rect` paints it
    /// at the text container origin in the current palette slate.
    pub(crate) fn set_placeholder(&self, text: &str) {
        // SAFETY: the text view is live for as long as `self` is.
        unsafe {
            install_placeholder(&self.text_view, text.to_string());
            if let Some(palette) = self.palette.get() {
                install_placeholder_rgb(&self.text_view, palette.slate);
            }
            let label = ns_string_from_str(if text.is_empty() { "Message" } else { text });
            let _: () = msg_send![&*self.text_view, setAccessibilityLabel: &*label];
            let _: () = msg_send![&*self.text_view, setNeedsDisplay: true];
        }
    }

    /// The last palette applied, if any.
    #[cfg_attr(not(test), allow(dead_code))] // exercised by the AppKit self-check
    pub(crate) fn current_palette(&self) -> Option<Palette> {
        self.palette.get()
    }

    /// Pointer for `gpui::NativeView::new`.
    pub(crate) fn as_void_ptr(&self) -> NonNull<c_void> {
        NonNull::from(&*self.scroll).cast()
    }

    /// The current text, marked IME text included.
    pub(crate) fn text(&self) -> String {
        // SAFETY: the text view is live for as long as `self` is.
        unsafe { string_of(&self.text_view) }
    }

    /// Replace the text programmatically (draft restore, clear after send).
    ///
    /// The generation is bumped first, so every `textDidChange` still
    /// queued from before the set is stale when the consumer reaches it.
    /// A marked IME composition is unmarked before the storage is replaced:
    /// replacing storage under a live marked range corrupts the IME state.
    /// The undo history is reset, making the programmed text the new
    /// baseline, and the selection is placed at the end (a restored draft
    /// continues typing at the end, like a chat box).
    pub(crate) fn set_text(&self, text: &str) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        // SAFETY: the text view is live for as long as `self` is.
        unsafe {
            let composing: bool = msg_send![&*self.text_view, hasMarkedText];
            if composing {
                let _: () = msg_send![&*self.text_view, unmarkText];
            }
            let ns = ns_string_from_str(text);
            let _: () = msg_send![&*self.text_view, setString: &*ns];
            let undo_manager: *mut AnyObject = msg_send![&*self.text_view, undoManager];
            if !undo_manager.is_null() {
                // `removeAllActions` (no target) clears this composer's
                // whole history. Targeted removal is not enough: text
                // storage edits register against storage-internal
                // targets, so a targeted clear leaves them armed and the
                // next Undo would resurrect the pre-set text. The manager
                // is per-composer (see `undo_manager_method`), so this
                // cannot touch another field's history.
                let _: () = msg_send![undo_manager, removeAllActions];
            }
            let length: usize = msg_send![&*ns, length];
            let range = NsRange {
                location: length,
                length: 0,
            };
            let _: () = msg_send![&*self.text_view, setSelectedRange: range];
        }
    }

    /// Perform one text edit directly on the text view (self-checks only;
    /// real edits arrive as key events through `keyDown:`).
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn perform(&self, edit: TextEdit) {
        // SAFETY: the text view is live for as long as `self` is.
        unsafe {
            let nil: *mut AnyObject = std::ptr::null_mut();
            match edit {
                TextEdit::SelectAll => {
                    let _: () = msg_send![&*self.text_view, selectAll: nil];
                }
                TextEdit::DeleteBackward => {
                    let _: () = msg_send![&*self.text_view, deleteBackward: nil];
                }
                TextEdit::Undo => undo_or_redo(&self.text_view, true),
                TextEdit::Redo => undo_or_redo(&self.text_view, false),
            }
        }
    }

    /// The current selection as `(location, length)` in UTF-16 units, as
    /// AppKit reports it. Self-checks only.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn selected_range(&self) -> (usize, usize) {
        // SAFETY: the text view is live for as long as `self` is.
        unsafe {
            let range: NsRange = msg_send![&*self.text_view, selectedRange];
            (range.location, range.length)
        }
    }

    /// Height the current content needs, in points, or 0 before layout.
    pub(crate) fn used_height(&self) -> f32 {
        // SAFETY: the views are live for as long as `self` is; asking the
        // layout manager for the used rect forces layout if it is stale.
        unsafe {
            let frame: CGRect = msg_send![&*self.text_view, frame];
            if frame.size.width <= 0.0 {
                return 0.0;
            }
            let layout: *mut AnyObject = msg_send![&*self.text_view, layoutManager];
            let container: *mut AnyObject = msg_send![&*self.text_view, textContainer];
            if layout.is_null() || container.is_null() {
                return 0.0;
            }
            let rect: CGRect = msg_send![layout, usedRectForTextContainer: container];
            (rect.size.height + f64::from(INSET_Y) * 2.0) as f32
        }
    }
}

/// sRGB `NSColor` for a `0xRRGGBB` token, created directly in the sRGB
/// color space (no device-RGB step, no later conversion).
///
/// # Safety
///
/// AppKit only; call on the main thread.
unsafe fn ns_color(rgb: u32) -> Retained<AnyObject> {
    // SAFETY: the caller upholds the AppKit contract.
    unsafe {
        let r = f64::from((rgb >> 16) & 0xff) / 255.0;
        let g = f64::from((rgb >> 8) & 0xff) / 255.0;
        let b = f64::from(rgb & 0xff) / 255.0;
        let raw: *mut AnyObject = msg_send![
            class!(NSColor),
            colorWithSRGBRed: r,
            green: g,
            blue: b,
            alpha: 1.0_f64
        ];
        Retained::retain(raw).expect("sRGB NSColor from components")
    }
}

/// Explicit Aqua/DarkAqua appearance for `dark`.
///
/// # Safety
///
/// AppKit only; call on the main thread.
unsafe fn appearance_for(dark: bool) -> Retained<AnyObject> {
    // SAFETY: the caller upholds the AppKit contract.
    unsafe {
        let name = ns_string_from_str(if dark {
            "NSAppearanceNameDarkAqua"
        } else {
            "NSAppearanceNameAqua"
        });
        let raw: *mut AnyObject = msg_send![class!(NSAppearance), appearanceNamed: &*name];
        Retained::retain(raw).expect("NSAppearance for Aqua/DarkAqua")
    }
}

/// Make one view an opaque `paper` surface in the palette appearance:
/// explicit appearance, drawn background, token background color, and an
/// opaque layer with the same color when the view is layer-backed.
///
/// # Safety
///
/// `view` must be a live `NSView` with background drawing (`NSScrollView`,
/// `NSClipView`, or `NSTextView`).
unsafe fn apply_surface(view: &AnyObject, palette: Palette, force_layer: bool) {
    // SAFETY: the caller upholds the view contract.
    unsafe {
        let appearance = appearance_for(palette.dark);
        let _: () = msg_send![view, setAppearance: &*appearance];
        let bg = ns_color(palette.paper);
        let _: () = msg_send![view, setDrawsBackground: true];
        let _: () = msg_send![view, setBackgroundColor: &*bg];
        if force_layer {
            let _: () = msg_send![view, setWantsLayer: true];
        }
        let layer: *mut AnyObject = msg_send![view, layer];
        if !layer.is_null() {
            let _: () = msg_send![layer, setOpaque: true];
            let cg: *const CgColor = msg_send![&*bg, CGColor];
            if !cg.is_null() {
                let _: () = msg_send![layer, setBackgroundColor: cg];
            }
        }
    }
}

/// Sub-ranges of `[start, end)` with `exclude` removed, in order.
fn segments_excluding(start: usize, end: usize, exclude: Option<NsRange>) -> Vec<(usize, usize)> {
    let Some(exclude) = exclude else {
        return vec![(start, end)];
    };
    let ex_end = exclude.location.saturating_add(exclude.length);
    let overlap_start = exclude.location.max(start);
    let overlap_end = ex_end.min(end);
    if overlap_start >= overlap_end {
        return vec![(start, end)];
    }
    let mut out = Vec::new();
    if overlap_start > start {
        out.push((start, overlap_start));
    }
    if overlap_end < end {
        out.push((overlap_end, end));
    }
    out
}

/// Recolor every existing text run to the palette primary text color,
/// preserving all other attributes, the marked range, and undo history.
///
/// # Safety
///
/// `text_view` must be a live `NSTextView`.
unsafe fn recolor_text_storage(text_view: &AnyObject, palette: Palette, exclude: Option<NsRange>) {
    // SAFETY: the caller upholds the text view contract.
    unsafe {
        let storage: *mut AnyObject = msg_send![text_view, textStorage];
        if storage.is_null() {
            return;
        }
        let length: usize = msg_send![storage, length];
        if length == 0 {
            return;
        }
        // Color-only edits must not become undoable steps nor disturb the
        // existing history.
        let manager: *mut AnyObject = msg_send![text_view, undoManager];
        if !manager.is_null() {
            let _: () = msg_send![manager, disableUndoRegistration];
        }
        let fg = ns_color(palette.navy);
        let fg_key = ns_string_from_str(FOREGROUND_COLOR_ATTRIBUTE_NAME);
        let _: () = msg_send![storage, beginEditing];
        let mut index = 0_usize;
        while index < length {
            let mut range = NsRange {
                location: 0,
                length: 0,
            };
            let _: *mut AnyObject =
                msg_send![storage, attributesAtIndex: index, effectiveRange: &mut range];
            if range.length == 0 {
                break;
            }
            let start = range.location.max(index);
            let end = range.location.saturating_add(range.length).min(length);
            if end <= start {
                break;
            }
            for (seg_start, seg_end) in segments_excluding(start, end, exclude) {
                let seg = NsRange {
                    location: seg_start,
                    length: seg_end - seg_start,
                };
                let _: () = msg_send![storage, addAttribute: &*fg_key, value: &*fg, range: seg];
            }
            index = end;
        }
        let _: () = msg_send![storage, endEditing];
        if !manager.is_null() {
            let _: () = msg_send![manager, enableUndoRegistration];
        }
    }
}

/// A mutable copy of `existing` (or a fresh dictionary when nil) with
/// `updates` applied. Existing keys (font, underline) are preserved.
///
/// # Safety
///
/// `existing` must be nil or a live `NSDictionary`.
unsafe fn merged_attributes(
    existing: *mut AnyObject,
    updates: &[(&str, *mut AnyObject)],
) -> Retained<AnyObject> {
    // SAFETY: the caller upholds the dictionary contract.
    unsafe {
        let dict: Retained<AnyObject> = if existing.is_null() {
            let allocated: Allocated<AnyObject> = msg_send![class!(NSMutableDictionary), alloc];
            msg_send![allocated, init]
        } else {
            msg_send![existing, mutableCopy]
        };
        for &(key_name, value) in updates {
            let key = ns_string_from_str(key_name);
            let _: () = msg_send![&*dict, setObject: &*value, forKey: &*key];
        }
        dict
    }
}

/// Apply `palette` to the scroll view, its clip view, and the text view.
///
/// # Safety
///
/// Both views must be live and owned as in `NativeText`.
unsafe fn apply_palette_to_views(scroll: &AnyObject, text_view: &AnyObject, palette: Palette) {
    // SAFETY: the caller upholds the view contract.
    unsafe {
        let selected_before: NsRange = msg_send![text_view, selectedRange];
        let marked: NsRange = msg_send![text_view, markedRange];
        let exclude = if marked.location == usize::MAX {
            None
        } else {
            Some(marked)
        };

        apply_surface(scroll, palette, false);
        let clip: *mut AnyObject = msg_send![scroll, contentView];
        if !clip.is_null() {
            apply_surface(&*clip, palette, true);
        }
        apply_surface(text_view, palette, true);

        let fg = ns_color(palette.navy);
        let _: () = msg_send![text_view, setTextColor: &*fg];
        let caret = ns_color(palette.caret);
        let _: () = msg_send![text_view, setInsertionPointColor: &*caret];

        let typing: *mut AnyObject = msg_send![text_view, typingAttributes];
        let typing = merged_attributes(
            typing,
            &[(
                FOREGROUND_COLOR_ATTRIBUTE_NAME,
                Retained::as_ptr(&fg).cast_mut(),
            )],
        );
        let _: () = msg_send![text_view, setTypingAttributes: &*typing];

        // Marked attributes keep their underline styling; only the
        // foreground becomes the palette token, so a live composition
        // stays visibly composed and reads in the new theme.
        let marked_attrs: *mut AnyObject = msg_send![text_view, markedTextAttributes];
        let marked_attrs = merged_attributes(
            marked_attrs,
            &[(
                FOREGROUND_COLOR_ATTRIBUTE_NAME,
                Retained::as_ptr(&fg).cast_mut(),
            )],
        );
        let _: () = msg_send![text_view, setMarkedTextAttributes: &*marked_attrs];

        let has_selection_attrs: bool =
            msg_send![text_view, respondsToSelector: sel!(setSelectedTextAttributes:)];
        if has_selection_attrs {
            let sel_bg = ns_color(palette.selection);
            let sel_fg = ns_color(palette.selection_text);
            let existing: *mut AnyObject = msg_send![text_view, selectedTextAttributes];
            let merged = merged_attributes(
                existing,
                &[
                    (
                        BACKGROUND_COLOR_ATTRIBUTE_NAME,
                        Retained::as_ptr(&sel_bg).cast_mut(),
                    ),
                    (
                        FOREGROUND_COLOR_ATTRIBUTE_NAME,
                        Retained::as_ptr(&sel_fg).cast_mut(),
                    ),
                ],
            );
            let _: () = msg_send![text_view, setSelectedTextAttributes: &*merged];
        }

        recolor_text_storage(text_view, palette, exclude);

        // Recoloring is length-preserving; restore defensively so a
        // theme swap can never move the user's selection.
        let selected_after: NsRange = msg_send![text_view, selectedRange];
        if selected_after != selected_before {
            let _: () = msg_send![text_view, setSelectedRange: selected_before];
        }
    }
}

/// Point the text view's `undoManager` ivar at a manager owned by
/// `NativeText`. The ivar holds a non-owning pointer: the view must
/// not own the manager, because the manager's registered actions
/// retain the view as their target (an ownership cycle that crashes
/// in `dealloc`). `NativeText` drops the manager first instead.
fn install_undo_manager(obj: &AnyObject, manager: &Retained<AnyObject>) {
    if let Some(ivar) = obj.class().instance_variable(UNDO_MANAGER_BOX) {
        // SAFETY: the ivar type is `*mut c_void`; it stores the manager
        // pointer itself, non-owning (see above).
        unsafe {
            ivar.load_ptr::<*mut c_void>(obj)
                .write(Retained::as_ptr(manager) as *mut c_void);
        }
    }
}

/// `-[KCodeComposerTextView undoManager]`: the composer's own undo
/// manager.
///
/// AppKit's text storage registers its edits (including deletions)
/// against `[textView undoManager]`, so returning a per-composer
/// manager isolates this text view's history from the window's: a
/// programmatic set can clear exactly this composer's edits (storage
/// edits register against storage-internal targets, so targeting the
/// text view is not enough), and Undo/Redo never reach another
/// field's history. Null only before `install_undo_manager` runs
/// during construction, where AppKit tolerates a nil manager.
extern "C" fn undo_manager_method(this: &AnyObject, _sel: Sel) -> *mut AnyObject {
    // SAFETY: `this` is a live `KCodeComposerTextView` whose ivar, once
    // installed, points at a manager owned by `NativeText`. The ivar is
    // cleared in `NativeText::drop` before the manager is released, so
    // the pointer is valid for the view's whole life.
    unsafe {
        let Some(ivar) = this.class().instance_variable(UNDO_MANAGER_BOX) else {
            return std::ptr::null_mut();
        };
        let raw = *ivar.load::<*mut c_void>(this);
        // Borrowed +0 return, matching the getter convention: the
        // owning `NativeText` keeps the strong reference and callers
        // must not release. (Sending `autorelease` here without a
        // matching retain would schedule a release of a reference
        // nobody owns, over-releasing the manager at pool drain.)
        raw.cast::<AnyObject>()
    }
}

/// Undo or redo through the responder's undo manager.
///
/// `NSTextView` does not implement `undo:`/`redo:` itself — messaging it
/// directly raises "method not found" in debug builds and an
/// unrecognized-selector exception in release builds. The manager hangs
/// off `-[NSResponder undoManager]` (the window's manager for a view in
/// a window), and `NSUndoManager` owns `undo`/`redo`.
///
/// # Safety
///
/// `responder` must be a live AppKit responder (`NSTextView` here).
unsafe fn undo_or_redo(responder: &AnyObject, undo: bool) {
    // SAFETY: the caller upholds the responder contract.
    unsafe {
        let manager: *mut AnyObject = msg_send![responder, undoManager];
        if manager.is_null() {
            return;
        }
        if undo {
            let _: () = msg_send![manager, undo];
        } else {
            let _: () = msg_send![manager, redo];
        }
    }
}

/// Copy of the receiver's sender ivar, if installed.
///
/// # Safety comments
///
/// The ivar holds a leaked `Box<UnboundedSender<NativeMsg>>` installed by
/// [`install_sender`] before the view can receive events, and freed in
/// `dealloc`. Cloning the sender out is sound for the object's lifetime.
fn sender_of(obj: &AnyObject) -> Option<UnboundedSender<NativeMsg>> {
    let ivar = obj.class().instance_variable(SENDER)?;
    // SAFETY: the ivar exists and holds a `*mut c_void` per the class layout.
    let raw = unsafe { *ivar.load::<*mut c_void>(obj) };
    if raw.is_null() {
        return None;
    }
    // SAFETY: see the note above.
    Some(unsafe { &*raw.cast::<UnboundedSender<NativeMsg>>() }.clone())
}

fn send(obj: &AnyObject, msg: NativeMsg) {
    if let Some(sender) = sender_of(obj) {
        sender.unbounded_send(msg).ok();
    }
}

fn install_sender(obj: &AnyObject, sender: UnboundedSender<NativeMsg>) {
    if let Some(ivar) = obj.class().instance_variable(SENDER) {
        // SAFETY: the ivar type is `*mut c_void` and holds the boxed sender
        // until `dealloc` frees it.
        unsafe {
            ivar.load_ptr::<*mut c_void>(obj)
                .write(Box::into_raw(Box::new(sender)).cast());
        }
    }
}

/// Copy of the receiver's generation counter, if installed. Same lifetime
/// contract as `sender_of`.
fn generation_of(obj: &AnyObject) -> Option<Arc<AtomicU64>> {
    let ivar = obj.class().instance_variable(GENERATION)?;
    // SAFETY: the ivar exists and holds a `*mut c_void` per the class layout.
    let raw = unsafe { *ivar.load::<*mut c_void>(obj) };
    if raw.is_null() {
        return None;
    }
    // SAFETY: see `sender_of`; cloning the `Arc` out is sound for the
    // object's lifetime.
    Some(unsafe { &*raw.cast::<Arc<AtomicU64>>() }.clone())
}

fn install_generation(obj: &AnyObject, generation: Arc<AtomicU64>) {
    if let Some(ivar) = obj.class().instance_variable(GENERATION) {
        // SAFETY: the ivar type is `*mut c_void` and holds a
        // `Box<Arc<AtomicU64>>` until `dealloc` frees it. (An `Arc`
        // cannot be stored this way directly: `Arc::into_raw` points
        // inside the allocation, and reading it back as `*mut Arc<T>`
        // clones a garbage pointer.)
        unsafe {
            ivar.load_ptr::<*mut c_void>(obj)
                .write(Box::into_raw(Box::new(generation)).cast());
        }
    }
}

/// Copy of the receiver's event sequence counter, if installed. Same
/// lifetime contract as `generation_of`.
fn sequence_of(obj: &AnyObject) -> Option<Arc<AtomicU64>> {
    let ivar = obj.class().instance_variable(SEQUENCE)?;
    // SAFETY: the ivar exists and holds a `*mut c_void` per the class layout.
    let raw = unsafe { *ivar.load::<*mut c_void>(obj) };
    if raw.is_null() {
        return None;
    }
    // SAFETY: see `sender_of`; cloning the `Arc` out is sound for the
    // object's lifetime.
    Some(unsafe { &*raw.cast::<Arc<AtomicU64>>() }.clone())
}

fn install_sequence(obj: &AnyObject, sequence: Arc<AtomicU64>) {
    if let Some(ivar) = obj.class().instance_variable(SEQUENCE) {
        // SAFETY: same boxed-`Arc` storage as `install_generation`.
        unsafe {
            ivar.load_ptr::<*mut c_void>(obj)
                .write(Box::into_raw(Box::new(sequence)).cast());
        }
    }
}

/// Copy of the receiver's placeholder string, if installed. Same
/// lifetime contract as `sender_of`.
fn placeholder_of(obj: &AnyObject) -> Option<String> {
    let ivar = obj.class().instance_variable(PLACEHOLDER_BOX)?;
    // SAFETY: the ivar exists and holds a `*mut c_void` per the class layout.
    let raw = unsafe { *ivar.load::<*mut c_void>(obj) };
    if raw.is_null() {
        return None;
    }
    // SAFETY: see `sender_of`.
    Some(unsafe { &*raw.cast::<String>() }.clone())
}

fn install_placeholder(obj: &AnyObject, text: String) {
    if let Some(ivar) = obj.class().instance_variable(PLACEHOLDER_BOX) {
        // SAFETY: replace any previous box so re-setting cannot leak it.
        unsafe {
            let slot = ivar.load_ptr::<*mut c_void>(obj);
            let old = *slot;
            if !old.is_null() {
                drop(Box::from_raw(old.cast::<String>()));
            }
            slot.write(Box::into_raw(Box::new(text)).cast());
        }
    }
}

/// Placeholder foreground as `0xRRGGBB`, if installed.
fn placeholder_rgb_of(obj: &AnyObject) -> Option<u32> {
    let ivar = obj.class().instance_variable(PLACEHOLDER_RGB_BOX)?;
    // SAFETY: the ivar exists and holds a `*mut c_void` per the class layout.
    let raw = unsafe { *ivar.load::<*mut c_void>(obj) };
    if raw.is_null() {
        return None;
    }
    // SAFETY: see `sender_of`.
    Some(*unsafe { &*raw.cast::<u32>() })
}

fn install_placeholder_rgb(obj: &AnyObject, rgb: u32) {
    if let Some(ivar) = obj.class().instance_variable(PLACEHOLDER_RGB_BOX) {
        // SAFETY: replace any previous box so re-applying cannot leak it.
        unsafe {
            let slot = ivar.load_ptr::<*mut c_void>(obj);
            let old = *slot;
            if !old.is_null() {
                drop(Box::from_raw(old.cast::<u32>()));
            }
            slot.write(Box::into_raw(Box::new(rgb)).cast());
        }
    }
}

/// Paint the opt-in placeholder over the superclass drawing when the
/// text storage is empty. Runs after `super` so the opaque paper
/// background cannot cover it; the string sits outside the storage,
/// so it never enters the draft, edits, or undo. Position is the
/// text container origin: the same inset typed text starts at.
extern "C" fn draw_rect(this: &AnyObject, _sel: Sel, rect: CGRect) {
    // SAFETY: AppKit calls this on the main thread with a live view.
    unsafe {
        let _: () = msg_send![super(this, class!(NSTextView)), drawRect: rect];
        let string: *mut AnyObject = msg_send![this, string];
        if string.is_null() {
            return;
        }
        let length: usize = msg_send![&*string, length];
        if length != 0 {
            return;
        }
        let Some(text) = placeholder_of(this) else {
            return;
        };
        if text.is_empty() {
            return;
        }
        let Some(rgb) = placeholder_rgb_of(this) else {
            return;
        };
        let origin: CGPoint = msg_send![this, textContainerOrigin];
        let font: Retained<AnyObject> =
            msg_send![class!(NSFont), systemFontOfSize: f64::from(FONT_SIZE)];
        let color = ns_color(rgb);
        let font_key = ns_string_from_str("NSFont");
        let fg_key = ns_string_from_str(FOREGROUND_COLOR_ATTRIBUTE_NAME);
        let allocated: Allocated<AnyObject> = msg_send![class!(NSMutableDictionary), alloc];
        let attrs: Retained<AnyObject> = msg_send![allocated, init];
        let _: () = msg_send![&*attrs, setObject: &*font, forKey: &*font_key];
        let _: () = msg_send![&*attrs, setObject: &*color, forKey: &*fg_key];
        let ns_text = ns_string_from_str(&text);
        let alloc_str: Allocated<AnyObject> = msg_send![class!(NSAttributedString), alloc];
        let attr_string: Retained<AnyObject> =
            msg_send![alloc_str, initWithString: &*ns_text, attributes: &*attrs];
        let _: () = msg_send![&*attr_string, drawAtPoint: origin];
    }
}

/// The next submit/cancel sequence for this text view (1-based), and the
/// generation current at the same moment.
fn next_event_stamp(obj: &AnyObject) -> (u64, u64) {
    let sequence = sequence_of(obj)
        .map(|counter| counter.fetch_add(1, Ordering::SeqCst) + 1)
        .unwrap_or(0);
    let generation = generation_of(obj)
        .map(|counter| counter.load(Ordering::SeqCst))
        .unwrap_or(0);
    (generation, sequence)
}

extern "C" fn key_down(this: &AnyObject, _sel: Sel, event: *mut AnyObject) {
    // SAFETY: AppKit calls this on the main thread with a live event, and
    // `this` is a live `KCodeComposerTextView`.
    unsafe {
        let key_code: u16 = msg_send![event, keyCode];
        let modifiers: usize = msg_send![event, modifierFlags];
        let composing: bool = msg_send![this, hasMarkedText];
        let action = decide_key(
            key_code,
            modifiers & SHIFT_MASK != 0,
            composing,
            modifiers & COMMAND_MASK != 0,
            modifiers & CONTROL_MASK != 0,
            modifiers & OPTION_MASK != 0,
        );
        match action {
            // Snapshot and stamp now: the message is consumed later, and
            // the user may type on after this Return in the meantime.
            // Sending the later text would send characters typed after
            // the send; sending at all after a programmatic set (thread
            // switch) would send the previous draft to the wrong thread.
            KeyAction::Submit => {
                let (generation, sequence) = next_event_stamp(this);
                send(
                    this,
                    NativeMsg::Submit {
                        text: string_of(this),
                        generation,
                        sequence,
                    },
                );
            }
            KeyAction::Cancel => {
                let (generation, sequence) = next_event_stamp(this);
                send(
                    this,
                    NativeMsg::Cancel {
                        generation,
                        sequence,
                    },
                );
            }
            KeyAction::PassThrough => {
                let _: () = msg_send![super(this, class!(NSTextView)), keyDown: event];
            }
        }
    }
}

extern "C" fn text_did_change(this: &AnyObject, _sel: Sel, _note: *mut AnyObject) {
    // SAFETY: `this` is a live text view; reading its string is safe.
    let text = unsafe { string_of(this) };
    let generation = generation_of(this)
        .map(|counter| counter.load(Ordering::SeqCst))
        .unwrap_or(0);
    send(this, NativeMsg::TextChanged { text, generation });
}

extern "C" fn dealloc(this: &AnyObject, _sel: Sel) {
    if let Some(ivar) = this.class().instance_variable(SENDER) {
        // SAFETY: the ivar exists and holds a `*mut c_void` per the class layout.
        let raw = unsafe { *ivar.load::<*mut c_void>(this) };
        if !raw.is_null() {
            // SAFETY: the ivar holds the box from `install_sender`, and this
            // object is being deallocated exactly once.
            unsafe {
                drop(Box::from_raw(raw.cast::<UnboundedSender<NativeMsg>>()));
            }
        }
    }
    if let Some(ivar) = this.class().instance_variable(GENERATION) {
        // SAFETY: the ivar exists and holds a `*mut c_void` per the class layout.
        let raw = unsafe { *ivar.load::<*mut c_void>(this) };
        if !raw.is_null() {
            // SAFETY: the ivar holds the box from `install_generation`, and
            // this object is being deallocated exactly once.
            unsafe {
                drop(Box::from_raw(raw.cast::<Arc<AtomicU64>>()));
            }
        }
    }
    if let Some(ivar) = this.class().instance_variable(SEQUENCE) {
        // SAFETY: the ivar exists and holds a `*mut c_void` per the class layout.
        let raw = unsafe { *ivar.load::<*mut c_void>(this) };
        if !raw.is_null() {
            // SAFETY: the ivar holds the box from `install_sequence`, and
            // this object is being deallocated exactly once.
            unsafe {
                drop(Box::from_raw(raw.cast::<Arc<AtomicU64>>()));
            }
        }
    }
    if let Some(ivar) = this.class().instance_variable(PLACEHOLDER_BOX) {
        // SAFETY: the ivar exists and holds a `*mut c_void` per the class layout.
        let raw = unsafe { *ivar.load::<*mut c_void>(this) };
        if !raw.is_null() {
            // SAFETY: the ivar holds the box from `install_placeholder`.
            unsafe {
                drop(Box::from_raw(raw.cast::<String>()));
            }
        }
    }
    if let Some(ivar) = this.class().instance_variable(PLACEHOLDER_RGB_BOX) {
        // SAFETY: the ivar exists and holds a `*mut c_void` per the class layout.
        let raw = unsafe { *ivar.load::<*mut c_void>(this) };
        if !raw.is_null() {
            // SAFETY: the ivar holds the box from `install_placeholder_rgb`.
            unsafe {
                drop(Box::from_raw(raw.cast::<u32>()));
            }
        }
    }
    // The undo manager ivar is non-owning (owned by `NativeText`, which
    // drops it before the text view); there is nothing to free here.
    // SAFETY: chain to the superclass implementation as AppKit expects.
    unsafe {
        let _: () = msg_send![super(this, class!(NSTextView)), dealloc];
    }
}

fn composer_text_view_class() -> &'static AnyClass {
    static CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
    CLASS.get_or_init(|| {
        let mut builder = ClassBuilder::new(c"KCodeComposerTextView", class!(NSTextView))
            .expect("the class is only registered here");
        builder.add_ivar::<*mut c_void>(SENDER);
        builder.add_ivar::<*mut c_void>(GENERATION);
        builder.add_ivar::<*mut c_void>(SEQUENCE);
        builder.add_ivar::<*mut c_void>(UNDO_MANAGER_BOX);
        builder.add_ivar::<*mut c_void>(PLACEHOLDER_BOX);
        builder.add_ivar::<*mut c_void>(PLACEHOLDER_RGB_BOX);
        // SAFETY: each function matches the signature of the selector it is
        // registered under (see the GPUI native_view example for the pattern).
        unsafe {
            builder.add_method(sel!(keyDown:), key_down as extern "C" fn(_, _, _));
            builder.add_method(
                sel!(textDidChange:),
                text_did_change as extern "C" fn(_, _, _),
            );
            builder.add_method(
                sel!(undoManager),
                undo_manager_method as extern "C" fn(_, _) -> *mut AnyObject,
            );
            builder.add_method(sel!(dealloc), dealloc as extern "C" fn(_, _));
            builder.add_method(
                sel!(drawRect:),
                draw_rect as extern "C" fn(_, _, _) -> (),
            );
        }
        builder.register()
    })
}

/// # Safety
///
/// `obj` must be a live object that responds to `string` with an `NSString`.
unsafe fn string_of(obj: &AnyObject) -> String {
    // SAFETY: the caller upholds the contract above; AppKit returns a live
    // string whose UTF-8 view is nul-terminated.
    unsafe {
        let string: *mut AnyObject = msg_send![obj, string];
        if string.is_null() {
            return String::new();
        }
        let utf8: *const c_char = msg_send![string, UTF8String];
        if utf8.is_null() {
            String::new()
        } else {
            CStr::from_ptr(utf8).to_string_lossy().into_owned()
        }
    }
}

/// # Safety
///
/// The returned string is a live `NSString` holding `text` as UTF-8.
unsafe fn ns_string_from_str(text: &str) -> Retained<AnyObject> {
    // SAFETY: `initWithBytes:length:encoding:` copies the bytes; length is
    // the byte count, encoding is `NSUTF8StringEncoding`.
    unsafe {
        let allocated: Allocated<AnyObject> = msg_send![class!(NSString), alloc];
        msg_send![
            allocated,
            initWithBytes: text.as_ptr().cast::<c_void>(),
            length: text.len(),
            encoding: NS_UTF8_ENCODING
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::StreamExt as _;
    use std::task::{Context, Poll};

    // The composer crate does not link AppKit (GPUI's platform layer does
    // that for real apps), so the self-check binary links it explicitly.
    // The two attribute-name constants are the real exported AppKit
    // objects: tests look attributes up through them (and compare the
    // production key strings against their values), never through the
    // production literals, so a wrong production key fails here.
    #[link(name = "AppKit", kind = "framework")]
    unsafe extern "C" {
        static NSForegroundColorAttributeName: *mut AnyObject;
        static NSBackgroundColorAttributeName: *mut AnyObject;
    }

    /// The real `NSForegroundColorAttributeName` object from AppKit.
    ///
    /// # Safety
    ///
    /// The constant is a live `NSString` for the life of the process.
    unsafe fn real_fg_key() -> *mut AnyObject {
        // SAFETY: see above; the symbol is linked from AppKit.
        unsafe { NSForegroundColorAttributeName }
    }

    /// The real `NSBackgroundColorAttributeName` object from AppKit.
    ///
    /// # Safety
    ///
    /// The constant is a live `NSString` for the life of the process.
    unsafe fn real_bg_key() -> *mut AnyObject {
        // SAFETY: see above; the symbol is linked from AppKit.
        unsafe { NSBackgroundColorAttributeName }
    }

    /// String value of a live `NSString` pointer.
    ///
    /// # Safety
    ///
    /// `obj` must be nil or a live `NSString`.
    unsafe fn ns_string_value(obj: *mut AnyObject, what: &str) -> Result<String, String> {
        if obj.is_null() {
            return Err(format!("{what} is nil"));
        }
        // SAFETY: the caller upholds the string contract.
        unsafe {
            let utf8: *const c_char = msg_send![&*obj, UTF8String];
            if utf8.is_null() {
                Err(format!("{what} is not UTF-8"))
            } else {
                Ok(CStr::from_ptr(utf8).to_string_lossy().into_owned())
            }
        }
    }

    /// Environment flag that turns a fresh copy of this test binary into
    /// the standalone self-check process. See `self_check_init`.
    const SELF_CHECK_ENV: &str = "PK009_COMPOSER_SELFCHECK";
    const SELF_CHECK_OK: &str = "PK009_SELFCHECK_OK";

    /// Main-thread entry for the standalone self-check.
    ///
    /// libtest runs test bodies on worker threads, where AppKit window
    /// construction is invalid. A `__mod_init_func` runs on the process
    /// main thread before `main`, so the check itself spawns this binary
    /// as a child with `SELF_CHECK_ENV=1` and an isolated `HOME`; the
    /// child runs the real AppKit check here, prints the verdict, and
    /// exits before the test harness starts. Without the flag this is a
    /// no-op. The check never touches the clipboard: it performs only
    /// selection, delete, undo, and redo on its own text view.
    extern "C" fn self_check_init() {
        if std::env::var_os(SELF_CHECK_ENV).as_deref() != Some(std::ffi::OsStr::new("1")) {
            return;
        }
        let verdict = std::panic::catch_unwind(std::panic::AssertUnwindSafe(run_self_check));
        match verdict {
            Ok(Ok(())) => {
                println!("{SELF_CHECK_OK}");
                std::process::exit(0);
            }
            Ok(Err(reason)) => {
                println!("PK009_SELFCHECK_FAIL self-check error: {reason}");
                std::process::exit(1);
            }
            Err(_) => {
                println!("PK009_SELFCHECK_FAIL self-check panicked");
                std::process::exit(1);
            }
        }
    }

    #[used]
    #[unsafe(link_section = "__DATA,__mod_init_func")]
    static SELF_CHECK_INIT: extern "C" fn() = self_check_init;

    /// Spawn the standalone main-thread self-check in a child copy of
    /// this test binary under a disposable `HOME`, and require its
    /// verdict. Needs a GUI session, so it is ignored by default; run
    /// explicitly with
    /// `cargo test -- --ignored native::tests::native_text_view_self_check`.
    #[test]
    #[ignore = "needs a GUI session; run explicitly (spawns an isolated-HOME child)"]
    fn native_text_view_self_check() {
        use std::io::Write as _;
        let exe = std::env::current_exe().expect("test binary path");
        let home =
            std::env::temp_dir().join(format!("pk009-composer-selfcheck-{}", std::process::id()));
        let tmp = home.join("tmp");
        std::fs::create_dir_all(&tmp).expect("temp home");
        let output = std::process::Command::new(exe)
            .env(SELF_CHECK_ENV, "1")
            .env("HOME", &home)
            .env("TMPDIR", &tmp)
            .output()
            .expect("spawn self-check child");
        let _ = std::fs::remove_dir_all(&home);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        let _ = std::io::stdout().write_all(stdout.as_bytes());
        assert!(
            output.status.success() && stdout.contains(SELF_CHECK_OK),
            "self-check child failed (status {:?}): stdout={stdout} stderr={stderr}",
            output.status
        );
    }

    /// Drain every queued native message without waiting.
    fn drain(
        receiver: &mut futures::channel::mpsc::UnboundedReceiver<NativeMsg>,
    ) -> Vec<NativeMsg> {
        let waker = std::task::Waker::noop();
        let mut cx = Context::from_waker(waker);
        let mut out = Vec::new();
        while let Poll::Ready(Some(msg)) = receiver.poll_next_unpin(&mut cx) {
            out.push(msg);
        }
        out
    }

    /// Fabricate a real `NSEvent` key-down and dispatch it to the text
    /// view's own `keyDown:` — the same in-process synthetic dispatch the
    /// spike benchmark uses, no event tap and no other process involved.
    ///
    /// # Safety
    ///
    /// `text_view` must be a live `KCodeComposerTextView`.
    unsafe fn dispatch_key_down(
        text_view: &AnyObject,
        characters: &str,
        key_code: u16,
        modifiers: usize,
    ) {
        // SAFETY: the caller upholds the text view contract; the event is
        // a real key-down event object owned for this call.
        unsafe {
            let typed = ns_string_from_str(characters);
            let ignoring = ns_string_from_str(characters);
            let nil: *mut AnyObject = std::ptr::null_mut();
            let raw: *mut AnyObject = msg_send![
                class!(NSEvent),
                keyEventWithType: 10usize,
                location: CGPoint::new(0.0, 0.0),
                modifierFlags: modifiers,
                timestamp: 0.0_f64,
                windowNumber: 0isize,
                context: nil,
                characters: &*typed,
                charactersIgnoringModifiers: &*ignoring,
                isARepeat: false,
                keyCode: key_code
            ];
            assert!(!raw.is_null(), "keyEventWithType returned nil");
            let event = Retained::retain(raw).expect("event object");
            let _: () = msg_send![text_view, keyDown: &*event];
        }
    }

    fn ckpt(step: &str) {
        // Only reached inside the self-check child; each line flushes so a
        // crash names the step it died on.
        println!("PK009_CKPT {step}");
    }

    #[test]
    fn segments_exclusion_cases() {
        let excl = |location, length| NsRange { location, length };
        assert_eq!(segments_excluding(0, 10, None), vec![(0, 10)]);
        assert_eq!(
            segments_excluding(0, 10, Some(excl(3, 2))),
            vec![(0, 3), (5, 10)]
        );
        assert_eq!(segments_excluding(0, 10, Some(excl(0, 10))), Vec::new());
        assert_eq!(segments_excluding(5, 10, Some(excl(0, 2))), vec![(5, 10)]);
        assert_eq!(segments_excluding(0, 10, Some(excl(20, 5))), vec![(0, 10)]);
        assert_eq!(segments_excluding(0, 10, Some(excl(0, 4))), vec![(4, 10)]);
        assert_eq!(segments_excluding(0, 10, Some(excl(6, 4))), vec![(0, 6)]);
    }

    /// RGB components of a live `NSColor` pointer, as `0xRRGGBB`.
    ///
    /// # Safety
    ///
    /// `color` must be nil or a live `NSColor`.
    unsafe fn color_rgb_of(color: *mut AnyObject, what: &str) -> Result<u32, String> {
        if color.is_null() {
            return Err(format!("{what} is nil"));
        }
        // SAFETY: the caller upholds the color contract.
        unsafe {
            let (mut r, mut g, mut b, mut a) = (0.0_f64, 0.0_f64, 0.0_f64, 0.0_f64);
            let _: () =
                msg_send![&*color, getRed: &mut r, green: &mut g, blue: &mut b, alpha: &mut a];
            if (a - 1.0).abs() > 0.01 {
                return Err(format!("{what} alpha {a} is not opaque"));
            }
            let byte = |c: f64| (c * 255.0).round().clamp(0.0, 255.0) as u32;
            Ok((byte(r) << 16) | (byte(g) << 8) | byte(b))
        }
    }

    /// # Safety
    ///
    /// `view` must be a live `NSView`.
    unsafe fn appearance_name_of(view: &AnyObject, selector: Sel) -> Result<String, String> {
        // SAFETY: the caller upholds the view contract.
        unsafe {
            let appearance: *mut AnyObject = msg_send![view, performSelector: selector];
            if appearance.is_null() {
                return Err("appearance is nil".to_string());
            }
            let name: *mut AnyObject = msg_send![&*appearance, name];
            if name.is_null() {
                return Err("appearance name is nil".to_string());
            }
            let utf8: *const c_char = msg_send![name, UTF8String];
            if utf8.is_null() {
                return Err("appearance name is not UTF-8".to_string());
            }
            Ok(CStr::from_ptr(utf8).to_string_lossy().into_owned())
        }
    }

    /// Verify one surface is opaque `paper` in the palette appearance.
    ///
    /// # Safety
    ///
    /// `view` must be a live background-drawing `NSView`.
    unsafe fn verify_surface(
        view: &AnyObject,
        palette: Palette,
        what: &str,
        require_layer: bool,
    ) -> Result<(), String> {
        // SAFETY: the caller upholds the view contract.
        unsafe {
            let expected_name = if palette.dark {
                "NSAppearanceNameDarkAqua"
            } else {
                "NSAppearanceNameAqua"
            };
            let name = appearance_name_of(view, sel!(appearance))?;
            if name != expected_name {
                return Err(format!("{what} appearance {name} != {expected_name}"));
            }
            let draws: bool = msg_send![view, drawsBackground];
            if !draws {
                return Err(format!("{what} drawsBackground is false"));
            }
            let bg: *mut AnyObject = msg_send![view, backgroundColor];
            let got = color_rgb_of(bg, &format!("{what} backgroundColor"))?;
            if got != palette.paper {
                return Err(format!(
                    "{what} background {got:06x} != paper {:06x}",
                    palette.paper
                ));
            }
            let layer: *mut AnyObject = msg_send![view, layer];
            if layer.is_null() {
                if require_layer {
                    return Err(format!("{what} has no layer"));
                }
            } else {
                let opaque: bool = msg_send![&*layer, isOpaque];
                if !opaque {
                    return Err(format!("{what} layer is not opaque"));
                }
                let cg: *const CgColor = msg_send![&*layer, backgroundColor];
                if cg.is_null() {
                    return Err(format!("{what} layer backgroundColor is nil"));
                }
                let raw: *mut AnyObject = msg_send![class!(NSColor), colorWithCGColor: cg];
                let layer_rgb = color_rgb_of(raw, &format!("{what} layer color"))?;
                if layer_rgb != palette.paper {
                    return Err(format!(
                        "{what} layer background {layer_rgb:06x} != paper {:06x}",
                        palette.paper
                    ));
                }
            }
            Ok(())
        }
    }

    /// Object stored under `key` in an attributes dictionary, if any.
    ///
    /// # Safety
    ///
    /// `dict` must be nil or a live `NSDictionary`; `key` a live `NSString`.
    unsafe fn attr_object(dict: *mut AnyObject, key: *mut AnyObject) -> *mut AnyObject {
        if dict.is_null() || key.is_null() {
            return std::ptr::null_mut();
        }
        // SAFETY: the caller upholds the dictionary contract.
        unsafe { msg_send![&*dict, objectForKey: &*key] }
    }

    /// Foreground/background attribute color from an attributes dictionary,
    /// looked up through a caller-supplied key object (the self-check
    /// passes the real exported AppKit constants, independently of the
    /// production key strings).
    ///
    /// # Safety
    ///
    /// `dict` must be nil or a live `NSDictionary`; `key` a live `NSString`.
    unsafe fn attr_color(dict: *mut AnyObject, key: *mut AnyObject, what: &str) -> Result<u32, String> {
        if dict.is_null() {
            return Err(format!("{what} is nil"));
        }
        // SAFETY: the caller upholds the dictionary contract.
        unsafe {
            let value = attr_object(dict, key);
            color_rgb_of(value, what)
        }
    }

    /// Raw stored attribute under `key` for the text run at `index` (UTF-16).
    ///
    /// # Safety
    ///
    /// `text_view` must be a live `NSTextView` with text at `index`;
    /// `key` a live `NSString`.
    unsafe fn storage_attr_at(
        text_view: &AnyObject,
        index: usize,
        key: *mut AnyObject,
    ) -> *mut AnyObject {
        // SAFETY: the caller upholds the text view contract.
        unsafe {
            let storage: *mut AnyObject = msg_send![text_view, textStorage];
            if storage.is_null() || key.is_null() {
                return std::ptr::null_mut();
            }
            msg_send![storage, attribute: &*key, atIndex: index, effectiveRange: std::ptr::null_mut::<NsRange>()]
        }
    }

    /// Stored foreground color of the text run at `index` (UTF-16), read
    /// through the real `NSForegroundColorAttributeName` constant.
    ///
    /// # Safety
    ///
    /// `text_view` must be a live `NSTextView` with text at `index`.
    unsafe fn storage_fg_at(text_view: &AnyObject, index: usize) -> Result<u32, String> {
        // SAFETY: the caller upholds the text view contract; the key is
        // AppKit's own exported constant, not a production literal.
        unsafe {
            let value = storage_attr_at(text_view, index, real_fg_key());
            color_rgb_of(value, "storage foreground")
        }
    }

    fn run_self_check() -> Result<(), String> {
        objc2::rc::autoreleasepool(|_| {
            // SAFETY: this process owns every object below and runs on the
            // main thread (see `self_check_init`); AppKit is driven only
            // through those objects. No clipboard access anywhere: copy,
            // cut, and paste are deliberately not exercised.
            unsafe {
                let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
                if app.is_null() {
                    return Err("NSApplication unavailable".to_string());
                }

                let (sender, mut receiver) = futures::channel::mpsc::unbounded::<NativeMsg>();
                let generation = Arc::new(AtomicU64::new(0));
                let native = NativeText::new(sender, Arc::clone(&generation), Palette::new(false));

                ckpt("native-created");
                let window_rect = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(320.0, 120.0));
                let window_alloc: Allocated<AnyObject> = msg_send![class!(NSWindow), alloc];
                let window: Retained<AnyObject> = msg_send![
                    window_alloc,
                    initWithContentRect: window_rect,
                    styleMask: 0usize,
                    backing: 2usize,
                    defer: true
                ];
                let _: () = msg_send![&*window, setContentView: &*native.scroll];
                ckpt("content-view");
                let became_first_responder: bool =
                    msg_send![&*window, makeFirstResponder: &*native.text_view];
                assert!(became_first_responder, "text view refused first responder");
                ckpt("first-responder");

                // Programmatic baseline: text in place, selection at the
                // end, generation bumped exactly once.
                native.set_text("héllo");
                assert_eq!(native.text(), "héllo");
                assert_eq!(native.selected_range(), (5, 0));
                assert_eq!(generation.load(Ordering::SeqCst), 1);
                ckpt("baseline");

                // Selection edits go through AppKit's own actions.
                ckpt("selall");
                native.perform(TextEdit::SelectAll);
                ckpt("selall-done");
                ckpt("selrange-assert");
                assert_eq!(native.selected_range(), (0, 5));
                ckpt("selrange-ok");
                native.perform(TextEdit::DeleteBackward);
                ckpt("delete-done");
                assert_eq!(native.text(), "");

                // Undo and redo are AppKit's (the text view is in a
                // window, so its undo manager lives).
                native.perform(TextEdit::Undo);
                ckpt("undo-done");
                assert_eq!(native.text(), "héllo");
                native.perform(TextEdit::Redo);
                ckpt("redo-done");
                assert_eq!(native.text(), "");

                // A second programmatic set resets the baseline: stale
                // undo history must not resurrect old text.
                native.set_text("draft");
                ckpt("draft-set");
                native.perform(TextEdit::Undo);
                assert_eq!(native.text(), "draft");
                assert_eq!(generation.load(Ordering::SeqCst), 2);
                ckpt("pre-drain");
                let _ = drain(&mut receiver);
                ckpt("edits-done");

                // Synthetic Return key-downs: each queues a Submit stamped
                // with the text at press time, the current generation,
                // and a fresh sequence. The composer consumer drops the
                // duplicate; here we prove the stamps themselves.
                dispatch_key_down(&native.text_view, "\r", 36, 0);
                dispatch_key_down(&native.text_view, "\r", 36, 0);
                let msgs = drain(&mut receiver);
                let submits: Vec<&NativeMsg> = msgs
                    .iter()
                    .filter(|m| matches!(m, NativeMsg::Submit { .. }))
                    .collect();
                assert_eq!(submits.len(), 2, "two Returns, two submits: {msgs:?}");
                assert!(
                    matches!(
                        submits[0],
                        NativeMsg::Submit { text, generation: 2, sequence: 1 }
                            if text == "draft"
                    ),
                    "first submit stamp wrong: {:?}",
                    submits[0]
                );
                assert!(
                    matches!(
                        submits[1],
                        NativeMsg::Submit { text, generation: 2, sequence: 2 }
                            if text == "draft"
                    ),
                    "second submit stamp wrong: {:?}",
                    submits[1]
                );

                // Shift+Return is a newline, not a submit.
                ckpt("returns-done");
                dispatch_key_down(&native.text_view, "\r", 36, SHIFT_MASK);
                assert_eq!(native.text(), "draft\n");
                let msgs = drain(&mut receiver);
                assert!(
                    !msgs.iter().any(|m| matches!(m, NativeMsg::Submit { .. })),
                    "shift+Return must not submit: {msgs:?}"
                );

                // Command+Return passes through and must not submit.
                ckpt("shift-done");
                dispatch_key_down(&native.text_view, "\r", 36, COMMAND_MASK);
                let msgs = drain(&mut receiver);
                assert!(
                    !msgs.iter().any(|m| matches!(m, NativeMsg::Submit { .. })),
                    "cmd+Return must not submit: {msgs:?}"
                );

                // Escape queues a Cancel stamped after the submits.
                ckpt("cmd-return-done");
                dispatch_key_down(&native.text_view, "\u{1b}", 53, 0);
                ckpt("escape-done");
                let msgs = drain(&mut receiver);
                assert!(
                    msgs.iter().any(|m| matches!(
                        m,
                        NativeMsg::Cancel {
                            generation: 2,
                            sequence: 3
                        }
                    )),
                    "cancel stamp wrong: {msgs:?}"
                );

                ckpt("cancel-asserted");

                // Theme proof: both appearances on the live surfaces,
                // with the draft, selection, marked text, focus, and
                // undo history preserved across every swap. Generation
                // only moves on programmatic sets, never on a theme swap.
                ckpt("theme-begins");
                // Attribute keys, verified independently of production:
                // the production key strings must equal the values of
                // the real exported AppKit constants, and the bogus
                // literal (the foreground constant's name, not its
                // value) must differ from the real foreground value.
                let real_fg = real_fg_key();
                let real_bg = real_bg_key();
                let real_fg_value = ns_string_value(real_fg, "NSForegroundColorAttributeName")?;
                let real_bg_value =
                    ns_string_value(real_bg, "NSBackgroundColorAttributeName")?;
                assert_eq!(
                    real_fg_value, FOREGROUND_COLOR_ATTRIBUTE_NAME,
                    "production foreground key is not the real NSForegroundColorAttributeName value"
                );
                assert_eq!(
                    real_bg_value, BACKGROUND_COLOR_ATTRIBUTE_NAME,
                    "production background key is not the real NSBackgroundColorAttributeName value"
                );
                assert_ne!(
                    real_fg_value, "NSForegroundColor",
                    "real foreground key unexpectedly equals the bogus literal"
                );
                // The bogus key, kept only to prove below that nothing
                // is stored under it any more.
                let bogus_fg = ns_string_from_str("NSForegroundColor");
                let light = Palette::new(false);
                let dark = Palette::new(true);
                assert_eq!(native.current_palette(), Some(light));
                let clip: *mut AnyObject = msg_send![&*native.scroll, contentView];
                assert!(!clip.is_null(), "scroll view has no clip view");
                verify_surface(&native.scroll, light, "scroll light", false)?;
                verify_surface(&*clip, light, "clip light", true)?;
                verify_surface(&native.text_view, light, "text light", true)?;
                let knob: *mut AnyObject = msg_send![&*native.scroll, verticalScroller];
                assert!(!knob.is_null(), "scroll knob missing");
                assert_eq!(
                    appearance_name_of(&*knob, sel!(effectiveAppearance))?,
                    "NSAppearanceNameAqua"
                );

                native.set_text("héllo theme");
                let _: () = msg_send![&*native.text_view, setSelectedRange: NsRange { location: 0, length: 5 }];
                let gen_before = generation.load(Ordering::SeqCst);
                native.apply_palette(dark);
                ckpt("theme-dark-applied");
                assert_eq!(native.current_palette(), Some(dark));
                assert_eq!(generation.load(Ordering::SeqCst), gen_before);
                assert_eq!(native.text(), "héllo theme");
                assert_eq!(native.selected_range(), (0, 5));
                let first: *mut AnyObject = msg_send![&*window, firstResponder];
                assert_eq!(
                    first,
                    Retained::as_ptr(&native.text_view).cast_mut(),
                    "focus moved on theme swap"
                );
                verify_surface(&native.scroll, dark, "scroll dark", false)?;
                verify_surface(&*clip, dark, "clip dark", true)?;
                verify_surface(&native.text_view, dark, "text dark", true)?;
                assert_eq!(
                    appearance_name_of(&*knob, sel!(effectiveAppearance))?,
                    "NSAppearanceNameDarkAqua"
                );
                let text_color: *mut AnyObject = msg_send![&*native.text_view, textColor];
                assert_eq!(color_rgb_of(text_color, "dark textColor")?, dark.navy);
                let caret_color: *mut AnyObject =
                    msg_send![&*native.text_view, insertionPointColor];
                assert_eq!(color_rgb_of(caret_color, "dark caret")?, dark.caret);
                let typing_attrs: *mut AnyObject = msg_send![&*native.text_view, typingAttributes];
                assert_eq!(
                    attr_color(typing_attrs, real_fg, "dark typing fg")?,
                    dark.navy
                );
                assert!(
                    attr_object(typing_attrs, Retained::as_ptr(&bogus_fg).cast_mut()).is_null(),
                    "typing attributes still use the bogus foreground key"
                );
                let marked_attrs: *mut AnyObject =
                    msg_send![&*native.text_view, markedTextAttributes];
                assert_eq!(
                    attr_color(marked_attrs, real_fg, "dark marked fg")?,
                    dark.navy
                );
                assert!(
                    attr_object(marked_attrs, Retained::as_ptr(&bogus_fg).cast_mut()).is_null(),
                    "marked attributes still use the bogus foreground key"
                );
                let has_sel_attrs: bool = msg_send![&*native.text_view, respondsToSelector: sel!(setSelectedTextAttributes:)];
                assert!(
                    has_sel_attrs,
                    "NSTextView lacks selectedTextAttributes here"
                );
                let sel_attrs: *mut AnyObject =
                    msg_send![&*native.text_view, selectedTextAttributes];
                assert_eq!(
                    attr_color(sel_attrs, real_bg, "dark selection bg")?,
                    dark.selection
                );
                assert_eq!(
                    attr_color(sel_attrs, real_fg, "dark selection fg")?,
                    dark.selection_text
                );
                assert!(
                    attr_object(sel_attrs, Retained::as_ptr(&bogus_fg).cast_mut()).is_null(),
                    "selection attributes still use the bogus foreground key"
                );
                // The existing draft itself was recolored, not just new typing.
                assert_eq!(storage_fg_at(&native.text_view, 0)?, dark.navy);
                assert_eq!(storage_fg_at(&native.text_view, 10)?, dark.navy);
                assert!(
                    storage_attr_at(
                        &native.text_view,
                        0,
                        Retained::as_ptr(&bogus_fg).cast_mut()
                    )
                    .is_null(),
                    "text storage still uses the bogus foreground key"
                );
                ckpt("theme-dark-verified");

                // A live IME composition survives the swap to light.
                let _: () = msg_send![&*native.text_view, setSelectedRange: NsRange { location: 11, length: 0 }];
                let marked_str = ns_string_from_str("zz");
                let _: () = msg_send![&*native.text_view, setMarkedText: &*marked_str, selectedRange: NsRange { location: 2, length: 0 }];
                let composing: bool = msg_send![&*native.text_view, hasMarkedText];
                assert!(composing, "marked text did not start");
                assert_eq!(native.text(), "héllo themezz");
                let marked_sel = native.selected_range();
                native.apply_palette(light);
                ckpt("theme-light-applied");
                let composing: bool = msg_send![&*native.text_view, hasMarkedText];
                assert!(composing, "marked text lost on theme swap");
                assert_eq!(native.text(), "héllo themezz");
                assert_eq!(native.selected_range(), marked_sel);
                verify_surface(&native.scroll, light, "scroll light2", false)?;
                verify_surface(&*clip, light, "clip light2", true)?;
                verify_surface(&native.text_view, light, "text light2", true)?;
                assert_eq!(storage_fg_at(&native.text_view, 0)?, light.navy);
                let marked_attrs: *mut AnyObject =
                    msg_send![&*native.text_view, markedTextAttributes];
                assert_eq!(
                    attr_color(marked_attrs, real_fg, "light marked fg")?,
                    light.navy
                );
                assert!(
                    attr_object(marked_attrs, Retained::as_ptr(&bogus_fg).cast_mut()).is_null(),
                    "light marked attributes still use the bogus foreground key"
                );
                let _: () = msg_send![&*native.text_view, unmarkText];
                ckpt("theme-light-verified");

                // Undo history survives a swap, and the swap itself is not
                // an undo step: one Undo after a delete restores the text.
                // (Fresh baseline first: AppKit groups the marked-text
                // insertion above into the same undo step as the delete.)
                native.set_text("undo proof");
                let gen_before = generation.load(Ordering::SeqCst);
                let before_delete = native.text();
                native.perform(TextEdit::SelectAll);
                native.perform(TextEdit::DeleteBackward);
                assert_eq!(native.text(), "");
                native.apply_palette(dark);
                native.perform(TextEdit::Undo);
                assert_eq!(native.text(), before_delete);
                assert_eq!(generation.load(Ordering::SeqCst), gen_before);
                verify_surface(&native.text_view, dark, "text dark2", true)?;
                ckpt("theme-done");

                let _: () = msg_send![&*window, orderOut: std::ptr::null_mut::<AnyObject>()];
                ckpt("ordered-out");
                Ok(())
            }
        })
    }
}

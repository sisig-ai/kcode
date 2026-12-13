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

use crate::text::{FONT_SIZE, INSET_X, INSET_Y, KeyAction, decide_key};
use futures::channel::mpsc::UnboundedSender;
use objc2::{
    Encode, class, msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyClass, AnyObject, ClassBuilder, Sel},
    sel,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use std::{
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

const SENDER: &CStr = c"sender";
const GENERATION: &CStr = c"generation";
const SEQUENCE: &CStr = c"sequence";
const UNDO_MANAGER_BOX: &CStr = c"undoManagerBox";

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
    ) -> Self {
        // SAFETY: AppKit classes are used as documented and every pointer
        // passed here is a live object owned by a `Retained` below.
        unsafe {
            let frame = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(320.0, 36.0));
            let scroll_alloc: Allocated<AnyObject> = msg_send![class!(NSScrollView), alloc];
            let scroll: Retained<AnyObject> = msg_send![scroll_alloc, initWithFrame: frame];
            let _: () = msg_send![&*scroll, setHasVerticalScroller: true];
            let _: () = msg_send![&*scroll, setHasHorizontalScroller: false];
            let _: () = msg_send![&*scroll, setBorderType: NO_BORDER];
            let _: () = msg_send![&*scroll, setDrawsBackground: false];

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
            let color: Retained<AnyObject> = msg_send![class!(NSColor), labelColor];
            let _: () = msg_send![&*text_view, setTextColor: &*color];
            let _: () = msg_send![&*text_view, setRichText: false];
            let _: () = msg_send![&*text_view, setAllowsUndo: true];
            let _: () = msg_send![&*text_view, setDrawsBackground: false];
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

            Self {
                undo_manager,
                scroll,
                text_view,
                generation,
            }
        }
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
    #[link(name = "AppKit", kind = "framework")]
    unsafe extern "C" {}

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
                let native = NativeText::new(sender, Arc::clone(&generation));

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
                let _: () = msg_send![&*window, orderOut: std::ptr::null_mut::<AnyObject>()];
                ckpt("ordered-out");
                Ok(())
            }
        })
    }
}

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
    class, msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyClass, AnyObject, ClassBuilder, Sel},
    sel,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use std::{
    ffi::{CStr, c_char, c_void},
    ptr::NonNull,
    sync::OnceLock,
};

/// `NSShiftKeyMask`.
const SHIFT_MASK: usize = 1 << 17;
/// `NSUTF8StringEncoding`.
const NS_UTF8_ENCODING: usize = 4;
/// `NSNoBorder`.
const NO_BORDER: isize = 0;
/// `NSViewWidthSizable`.
const WIDTH_SIZABLE: usize = 2;

const SENDER: &CStr = c"sender";

/// Events from the native text view, consumed by `crate::Composer`.
#[derive(Debug)]
pub(crate) enum NativeMsg {
    Submit,
    Cancel,
    TextChanged(String),
}

/// The live AppKit objects behind a composer. The scroll view is the native
/// view handed to GPUI; the text view lives inside it as its document view.
pub(crate) struct NativeText {
    scroll: Retained<AnyObject>,
    text_view: Retained<AnyObject>,
}

impl NativeText {
    /// Build the scroll view and text view and wire the sender ivar.
    ///
    /// # Safety
    ///
    /// Must run on the main thread with AppKit available, which holds inside
    /// GPUI rendering on macOS. Callers gate this to real (non-test) apps.
    pub(crate) unsafe fn new(sender: UnboundedSender<NativeMsg>) -> Self {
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

            Self { scroll, text_view }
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

    /// Replace the text. AppKit posts `textDidChange` for this too, which
    /// keeps the Rust mirror in sync through the normal path.
    pub(crate) fn set_text(&self, text: &str) {
        // SAFETY: the text view is live for as long as `self` is.
        unsafe {
            let ns = ns_string_from_str(text);
            let _: () = msg_send![&*self.text_view, setString: &*ns];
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

extern "C" fn key_down(this: &AnyObject, _sel: Sel, event: *mut AnyObject) {
    // SAFETY: AppKit calls this on the main thread with a live event, and
    // `this` is a live `KCodeComposerTextView`.
    unsafe {
        let key_code: u16 = msg_send![event, keyCode];
        let modifiers: usize = msg_send![event, modifierFlags];
        let composing: bool = msg_send![this, hasMarkedText];
        match decide_key(key_code, modifiers & SHIFT_MASK != 0, composing) {
            KeyAction::Submit => send(this, NativeMsg::Submit),
            KeyAction::Cancel => send(this, NativeMsg::Cancel),
            KeyAction::PassThrough => {
                let _: () = msg_send![super(this, class!(NSTextView)), keyDown: event];
            }
        }
    }
}

extern "C" fn text_did_change(this: &AnyObject, _sel: Sel, _note: *mut AnyObject) {
    // SAFETY: `this` is a live text view; reading its string is safe.
    let text = unsafe { string_of(this) };
    send(this, NativeMsg::TextChanged(text));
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
        // SAFETY: each function matches the signature of the selector it is
        // registered under (see the GPUI native_view example for the pattern).
        unsafe {
            builder.add_method(sel!(keyDown:), key_down as extern "C" fn(_, _, _));
            builder.add_method(
                sel!(textDidChange:),
                text_did_change as extern "C" fn(_, _, _),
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

//! AppKit text fields embedded in GPUI through `NativeView`, following the
//! sibling composer crate's pattern (`experiments/gpui-spike/composer`).
//!
//! Two field kinds:
//! - a normal `NSTextField` for the server URL, and
//! - an `NSSecureTextField` for the pairing code, so the code is masked by
//!   AppKit itself and never rendered as GPUI text.
//!
//! Each field is a small `NSTextField`/`NSSecureTextField` subclass whose
//! sender ivar reports two things to Rust over a Tokio unbounded channel:
//! text changes (`controlTextDidChange:` as its own delegate) and Enter
//! (`connectSubmit:` action). AppKit keeps editing, IME, paste, undo, and
//! VoiceOver native. The panel mirrors the text for validation and clears
//! the secure field by setting its string value to `""`.
//!
//! On non-macOS platforms there is no native view; [`NativeField`] degrades
//! to a no-op stub and the panel renders a non-editable fallback. The spike
//! targets macOS only.

use tokio::sync::mpsc::UnboundedSender;

/// Events from a native field, consumed by the panel that owns the receiver.
///
/// `Debug` is variant-only: the changed text is raw field contents —
/// a pairing code from the secure field, or a pasted URL that may
/// carry credentials — and must never reach a log line.
pub(crate) enum FieldMsg {
    /// The field text changed (already read out of AppKit).
    Changed(String),
    /// Enter was pressed in the field (its action fired).
    Submit,
}

impl std::fmt::Debug for FieldMsg {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            FieldMsg::Changed(_) => "Changed",
            FieldMsg::Submit => "Submit",
        })
    }
}

/// One native text field plus the GPUI `NativeView` handle showing it.
pub(crate) struct NativeField {
    sender: UnboundedSender<FieldMsg>,
    secure: bool,
    accessibility_label: String,
    placeholder: String,
    #[cfg(target_os = "macos")]
    mac: Option<MacField>,
    /// Palette last pushed to AppKit, so a change re-applies colors and
    /// appearance while an unchanged palette leaves the field untouched.
    #[cfg(target_os = "macos")]
    applied_palette: Option<kcode_composer::Palette>,
    #[cfg(target_os = "macos")]
    view: Option<gpui::NativeView>,
    #[cfg(not(target_os = "macos"))]
    text_mirror: String,
}

impl NativeField {
    pub(crate) fn new(
        sender: UnboundedSender<FieldMsg>,
        secure: bool,
        accessibility_label: &str,
        placeholder: &str,
    ) -> Self {
        Self {
            sender,
            secure,
            accessibility_label: accessibility_label.to_string(),
            placeholder: placeholder.to_string(),
            #[cfg(target_os = "macos")]
            mac: None,
            #[cfg(target_os = "macos")]
            applied_palette: None,
            #[cfg(target_os = "macos")]
            view: None,
            #[cfg(not(target_os = "macos"))]
            text_mirror: String::new(),
        }
    }

    /// Create and attach the AppKit field on first use. Rendering is the
    /// first moment a `Window` exists, exactly as in the composer. Returns
    /// true when the native view was created by this call. Headless test
    /// apps have no AppKit surface, so creation is skipped there and the
    /// panel renders its fallback.
    #[allow(unused_variables)]
    pub(crate) fn ensure(
        &mut self,
        window: &mut gpui::Window,
        cx: &mut gpui::App,
        palette: kcode_composer::Palette,
        mirror: &str,
        fallback_focus: &gpui::FocusHandle,
    ) -> bool {
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
        #[cfg(target_os = "macos")]
        {
            if cx.is_test() {
                return false;
            }
            if self.mac.is_some() {
                if self.applied_palette != Some(palette) {
                    if let Some(mac) = &self.mac {
                        mac.apply_palette(palette);
                    }
                    self.applied_palette = Some(palette);
                }
                return false;
            }
            // SAFETY: GPUI renders on the main thread, where AppKit objects
            // may be created. The composer's listener task consumes the
            // channel on the same executor that owns this call.
            let mac = unsafe {
                MacField::new(
                    self.secure,
                    &self.accessibility_label,
                    &self.placeholder,
                    self.sender.clone(),
                )
            };
            // Push the current palette before the field attaches, so its
            // appearance and colors match the GPUI panel from the first
            // frame; later palette changes re-apply above.
            mac.apply_palette(palette);
            self.applied_palette = Some(palette);
            let ptr = mac.as_void_ptr();
            // SAFETY: `ptr` is the live field, which is in no view hierarchy
            // yet, and GPUI retains it until the handle drops.
            let Ok(view) = (unsafe { gpui::NativeView::new(ptr, window, cx) }) else {
                return false;
            };
            // A value set before the first render exists only in the mirror.
            if !mirror.is_empty() {
                mac.set_text(mirror);
            }
            self.view = Some(view);
            self.mac = Some(mac);
            // If the host focused the fallback handle before we existed,
            // move focus to the native view it represents.
            if fallback_focus.is_focused(window) {
                if let Some(handle) = self.focus_handle(cx) {
                    window.focus(&handle, cx);
                }
            }
            true
        }
    }

    /// The attached native view, if it has been created.
    pub(crate) fn view(&self) -> Option<gpui::NativeView> {
        #[cfg(target_os = "macos")]
        {
            self.view.clone()
        }
        #[cfg(not(target_os = "macos"))]
        {
            None
        }
    }

    pub(crate) fn focus_handle(&self, cx: &gpui::App) -> Option<gpui::FocusHandle> {
        #[cfg(target_os = "macos")]
        {
            self.view
                .as_ref()
                .map(|view| gpui::Focusable::focus_handle(view, cx))
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = cx;
            None
        }
    }

    /// Live field text when the native field exists, else the panel mirror.
    pub(crate) fn current_text(&self, mirror: &str) -> String {
        #[cfg(target_os = "macos")]
        {
            match &self.mac {
                Some(mac) => mac.text(),
                None => mirror.to_string(),
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = mirror;
            self.text_mirror.clone()
        }
    }

    /// Replace the field text. On the secure field this is also how the
    /// code is cleared; AppKit posts a change notification, which the panel
    /// mirror absorbs harmlessly.
    pub(crate) fn set_text(&self, text: &str) {
        #[cfg(target_os = "macos")]
        if let Some(mac) = &self.mac {
            mac.set_text(text);
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = text;
        }
    }
}

#[cfg(target_os = "macos")]
struct MacField {
    field: objc2::rc::Retained<objc2::runtime::AnyObject>,
}

#[cfg(target_os = "macos")]
impl MacField {
    /// Build the field and wire the sender ivar before it can report.
    ///
    /// # Safety
    ///
    /// Must run on the main thread with AppKit available, which holds inside
    /// GPUI rendering on macOS.
    unsafe fn new(
        secure: bool,
        accessibility_label: &str,
        placeholder: &str,
        sender: UnboundedSender<FieldMsg>,
    ) -> Self {
        use objc2::{
            class, msg_send,
            rc::{Allocated, Retained},
            runtime::AnyObject,
            sel,
        };
        // SAFETY: AppKit classes are used as documented and every pointer
        // passed here is a live object owned by a `Retained` below.
        unsafe {
            let frame = objc2_core_foundation::CGRect::new(
                objc2_core_foundation::CGPoint::new(0.0, 0.0),
                objc2_core_foundation::CGSize::new(320.0, 28.0),
            );
            let field_class = field_class(secure);
            let alloc: Allocated<AnyObject> = msg_send![field_class, alloc];
            let field: Retained<AnyObject> = msg_send![alloc, initWithFrame: frame];
            // Install the sender before any delegate callback can fire.
            install_sender(&field, sender);

            let font: Retained<AnyObject> = msg_send![class!(NSFont), systemFontOfSize: 14.0_f64];
            let _: () = msg_send![&*field, setFont: &*font];
            let _: () = msg_send![&*field, setEditable: true];
            let _: () = msg_send![&*field, setSelectable: true];
            let _: () = msg_send![&*field, setBordered: true];
            let _: () = msg_send![&*field, setMaximumNumberOfLines: 1_isize];
            let label = ns_string(accessibility_label);
            let _: () = msg_send![&*field, setAccessibilityLabel: &*label];
            let hint = ns_string(placeholder);
            let _: () = msg_send![&*field, setPlaceholderString: &*hint];
            // The field is its own delegate for text-change reporting, and
            // its own target for the Enter action.
            let _: () = msg_send![&*field, setDelegate: &*field];
            let _: () = msg_send![&*field, setTarget: &*field];
            let _: () = msg_send![&*field, setAction: sel!(connectSubmit:)];
            let empty = ns_string("");
            let _: () = msg_send![&*field, setStringValue: &*empty];

            Self { field }
        }
    }

    fn as_void_ptr(&self) -> std::ptr::NonNull<std::ffi::c_void> {
        std::ptr::NonNull::from(&*self.field).cast()
    }

    /// Match the field to the GPUI palette: Aqua or DarkAqua appearance
    /// (so the bordered chrome and secure dots follow the window), the
    /// paper background, and navy text, all as sRGB colors. The secure
    /// subclass and its masking are untouched.
    fn apply_palette(&self, palette: kcode_composer::Palette) {
        use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};
        // SAFETY: the field is live for as long as `self` is; the
        // appearance names are the built-in `NSAppearanceNameAqua` /
        // `NSAppearanceNameDarkAqua` values, guarded against a nil
        // return, and every color passed in outlives the call.
        unsafe {
            let name = ns_string(if palette.dark {
                "NSAppearanceNameDarkAqua"
            } else {
                "NSAppearanceNameAqua"
            });
            let raw: *mut AnyObject = msg_send![class!(NSAppearance), appearanceNamed: &*name];
            if let Some(appearance) = Retained::<AnyObject>::retain(raw) {
                let _: () = msg_send![&*self.field, setAppearance: &*appearance];
            }
            let background = srgb_color(palette.paper);
            let _: () = msg_send![&*self.field, setBackgroundColor: &*background];
            let _: () = msg_send![&*self.field, setDrawsBackground: true];
            let foreground = srgb_color(palette.navy);
            let _: () = msg_send![&*self.field, setTextColor: &*foreground];
        }
    }

    fn text(&self) -> String {
        // SAFETY: the field is live for as long as `self` is.
        unsafe { string_value_of(&self.field) }
    }

    fn set_text(&self, text: &str) {
        use objc2::msg_send;
        // SAFETY: the field is live for as long as `self` is, and `ns` is a
        // live NSString for the duration of the call.
        unsafe {
            let ns = ns_string(text);
            let _: () = msg_send![&*self.field, setStringValue: &*ns];
        }
    }
}

/// An sRGB `NSColor` from a `0xrrggbb` value.
///
/// # Safety
///
/// Must run on the main thread with AppKit available, which holds inside
/// GPUI rendering on macOS.
#[cfg(target_os = "macos")]
unsafe fn srgb_color(rgb: u32) -> objc2::rc::Retained<objc2::runtime::AnyObject> {
    use objc2::{class, msg_send};
    let red = ((rgb >> 16) & 0xff) as f64 / 255.0;
    let green = ((rgb >> 8) & 0xff) as f64 / 255.0;
    let blue = (rgb & 0xff) as f64 / 255.0;
    // SAFETY: `colorWithSRGBRed:green:blue:alpha:` is the documented AppKit
    // factory for a color in the sRGB color space.
    unsafe {
        msg_send![
            class!(NSColor),
            colorWithSRGBRed: red,
            green: green,
            blue: blue,
            alpha: 1.0_f64
        ]
    }
}

#[cfg(target_os = "macos")]
const SENDER: &std::ffi::CStr = c"sender";

#[cfg(target_os = "macos")]
fn sender_of(obj: &objc2::runtime::AnyObject) -> Option<UnboundedSender<FieldMsg>> {
    use std::ffi::c_void;
    let ivar = obj.class().instance_variable(SENDER)?;
    // SAFETY: the ivar exists and holds a `*mut c_void` per the class layout.
    let raw = unsafe { *ivar.load::<*mut c_void>(obj) };
    if raw.is_null() {
        return None;
    }
    // SAFETY: see [`install_sender`]; cloning the sender out is sound for
    // the object's lifetime.
    Some(unsafe { &*raw.cast::<UnboundedSender<FieldMsg>>() }.clone())
}

#[cfg(target_os = "macos")]
fn send(obj: &objc2::runtime::AnyObject, msg: FieldMsg) {
    if let Some(sender) = sender_of(obj) {
        let _ = sender.send(msg);
    }
}

#[cfg(target_os = "macos")]
fn install_sender(obj: &objc2::runtime::AnyObject, sender: UnboundedSender<FieldMsg>) {
    use std::ffi::c_void;
    if let Some(ivar) = obj.class().instance_variable(SENDER) {
        // SAFETY: the ivar type is `*mut c_void` and holds the boxed sender
        // until `dealloc` frees it.
        unsafe {
            ivar.load_ptr::<*mut c_void>(obj)
                .write(Box::into_raw(Box::new(sender)).cast());
        }
    }
}

#[cfg(target_os = "macos")]
fn free_sender(obj: &objc2::runtime::AnyObject) {
    use std::ffi::c_void;
    if let Some(ivar) = obj.class().instance_variable(SENDER) {
        // SAFETY: the ivar holds the box from `install_sender`, and this
        // object is being deallocated exactly once.
        let raw = unsafe { *ivar.load::<*mut c_void>(obj) };
        if !raw.is_null() {
            unsafe {
                drop(Box::from_raw(raw.cast::<UnboundedSender<FieldMsg>>()));
            }
        }
    }
}

#[cfg(target_os = "macos")]
extern "C" fn control_text_did_change(
    this: &objc2::runtime::AnyObject,
    _sel: objc2::runtime::Sel,
    _note: *mut objc2::runtime::AnyObject,
) {
    // SAFETY: AppKit calls this on the main thread; reading the field's
    // string value never exposes it beyond this process.
    let text = unsafe { string_value_of(this) };
    send(this, FieldMsg::Changed(text));
}

#[cfg(target_os = "macos")]
extern "C" fn connect_submit(
    this: &objc2::runtime::AnyObject,
    _sel: objc2::runtime::Sel,
    _sender: *mut objc2::runtime::AnyObject,
) {
    send(this, FieldMsg::Submit);
}

#[cfg(target_os = "macos")]
extern "C" fn dealloc_text_field(this: &objc2::runtime::AnyObject, _sel: objc2::runtime::Sel) {
    free_sender(this);
    // SAFETY: chain to the superclass implementation as AppKit expects.
    unsafe {
        let _: () = objc2::msg_send![super(this, objc2::class!(NSTextField)), dealloc];
    }
}

#[cfg(target_os = "macos")]
extern "C" fn dealloc_secure_field(this: &objc2::runtime::AnyObject, _sel: objc2::runtime::Sel) {
    free_sender(this);
    // SAFETY: chain to the superclass implementation as AppKit expects.
    unsafe {
        let _: () = objc2::msg_send![super(this, objc2::class!(NSSecureTextField)), dealloc];
    }
}

#[cfg(target_os = "macos")]
fn field_class(secure: bool) -> &'static objc2::runtime::AnyClass {
    use objc2::{
        class,
        runtime::{AnyClass, ClassBuilder},
        sel,
    };
    use std::sync::OnceLock;
    static TEXT_CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
    static SECURE_CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
    let cell = if secure { &SECURE_CLASS } else { &TEXT_CLASS };
    cell.get_or_init(|| {
        let (name, superclass, dealloc) = if secure {
            (
                c"KCodeConnectSecureTextField",
                class!(NSSecureTextField),
                dealloc_secure_field as extern "C" fn(_, _),
            )
        } else {
            (
                c"KCodeConnectTextField",
                class!(NSTextField),
                dealloc_text_field as extern "C" fn(_, _),
            )
        };
        let mut builder =
            ClassBuilder::new(name, superclass).expect("the class is only registered here");
        builder.add_ivar::<*mut std::ffi::c_void>(SENDER);
        // SAFETY: each function matches the signature of the selector it is
        // registered under (see the composer's pattern).
        unsafe {
            builder.add_method(
                sel!(controlTextDidChange:),
                control_text_did_change as extern "C" fn(_, _, _),
            );
            builder.add_method(
                sel!(connectSubmit:),
                connect_submit as extern "C" fn(_, _, _),
            );
            builder.add_method(sel!(dealloc), dealloc);
        }
        builder.register()
    })
}

/// # Safety
///
/// `obj` must be a live object that responds to `stringValue` with an
/// `NSString`.
#[cfg(target_os = "macos")]
unsafe fn string_value_of(obj: &objc2::runtime::AnyObject) -> String {
    use objc2::msg_send;
    use std::ffi::{c_char, CStr};
    // SAFETY: the caller upholds the contract above; AppKit returns a live
    // string whose UTF-8 view is nul-terminated.
    unsafe {
        let string: *mut objc2::runtime::AnyObject = msg_send![obj, stringValue];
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
#[cfg(target_os = "macos")]
unsafe fn ns_string(text: &str) -> objc2::rc::Retained<objc2::runtime::AnyObject> {
    use objc2::{class, msg_send, rc::Allocated};
    use std::ffi::c_void;
    // SAFETY: `initWithBytes:length:encoding:` copies the bytes; length is
    // the byte count, encoding is `NSUTF8StringEncoding` (4).
    unsafe {
        let allocated: Allocated<objc2::runtime::AnyObject> = msg_send![class!(NSString), alloc];
        msg_send![
            allocated,
            initWithBytes: text.as_ptr().cast::<c_void>(),
            length: text.len(),
            encoding: 4_usize
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::FieldMsg;

    #[test]
    fn field_msg_debug_is_variant_only() {
        // The changed text may be a pairing code or a pasted URL with
        // credentials; Debug shows the variant name and nothing else.
        let changed = format!("{:?}", FieldMsg::Changed("topsecret-marker".into()));
        assert_eq!(changed, "Changed");
        assert!(!changed.contains("topsecret-marker"));
        let url = format!(
            "{:?}",
            FieldMsg::Changed("https://user:p4ss@evil.example/#frag".into())
        );
        assert_eq!(url, "Changed");
        assert!(!url.contains("p4ss"));
        assert_eq!(format!("{:?}", FieldMsg::Submit), "Submit");
    }
}

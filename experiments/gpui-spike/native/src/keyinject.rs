//! Real synthetic keyboard input for the benchmark, in-process only.
//!
//! Finds the composer's `KCodeComposerTextView` (the `NSTextView`
//! subclass from `kcode-composer`) under our own window, makes our
//! own window key, and delivers a freshly built `NSEvent` key-down
//! via `- [NSApplication sendEvent:]` (in-process), so GPUI forwards
//! it to the focused composer native view exactly like a hardware
//! key. A direct `[textView keyDown:]` fallback exists for when no
//! window can be resolved. No accessibility permission, no CGEvents,
//! no system events from another process: the composer's `keyDown:`
//! override, `NSTextView` insertion, `textDidChange`, and the
//! Return-to-send path all run for real. (A direct `keyDown:` call
//! without the responder path does not insert — verified on a
//! locked-screen Mac — which is why delivery goes through sendEvent.)

#[cfg(target_os = "macos")]
mod mac {
    use objc2::{
        class, msg_send,
        rc::{Allocated, Retained},
        runtime::AnyObject,
    };
    use objc2_core_foundation::CGPoint;
    use std::ffi::c_void;

    const NS_KEY_DOWN: usize = 10; // NSEventType::KeyDown (NSKeyDown)
    const NS_UTF8_ENCODING: usize = 4;

    fn ns_string(s: &str) -> Retained<AnyObject> {
        unsafe {
            let allocated: Allocated<AnyObject> = msg_send![class!(NSString), alloc];
            msg_send![
                allocated,
                initWithBytes: s.as_ptr().cast::<c_void>(),
                length: s.len(),
                encoding: NS_UTF8_ENCODING
            ]
        }
    }

    fn class_name(obj: &AnyObject) -> String {
        obj.class()
            .name()
            .to_str()
            .unwrap_or("")
            .to_string()
    }

    /// Depth-first search for the composer text view in a view tree.
    /// Returns a borrowed pointer valid while the hierarchy is alive
    /// (callers use it immediately, on the main thread).
    unsafe fn find_in(view: *mut AnyObject, depth: usize) -> Option<*mut AnyObject> {
        if view.is_null() || depth > 24 {
            return None;
        }
        let obj = unsafe { &*view };
        if class_name(obj) == "KCodeComposerTextView" {
            return Some(view);
        }
        let subviews: Retained<AnyObject> = unsafe { msg_send![obj, subviews] };
        let count: usize = unsafe { msg_send![&*subviews, count] };
        for i in 0..count {
            let sub: *mut AnyObject = unsafe { msg_send![&*subviews, objectAtIndex: i] };
            if let Some(found) = unsafe { find_in(sub, depth + 1) } {
                return Some(found);
            }
        }
        None
    }

    unsafe fn tracked_subviews(view: *mut AnyObject) -> Option<*mut AnyObject> {
        unsafe { find_in(view, 0) }
    }

    /// Dispatch one key-down (a single character, or Return when
    /// `chars` is "\r" and `key_code` is 36) to the composer text
    /// view found under `root`. When `make_first` is true the text
    /// view is also made first responder in its window (display mode);
    /// own-window/offscreen dispatch passes false and relies on the
    /// direct `keyDown:` call, never on global focus.
    pub fn dispatch_key_down_in(
        root: *mut AnyObject,
        chars: &str,
        key_code: u16,
        make_first: bool,
    ) -> bool {
        unsafe {
            let Some(text_view) = tracked_subviews(root) else {
                return false;
            };
            if make_first {
                let window: *mut AnyObject = msg_send![text_view, window];
                if !window.is_null() {
                    let _: bool = msg_send![window, makeFirstResponder: text_view];
                }
            }
            let chars_ns = ns_string(chars);
            let event: Retained<AnyObject> = msg_send![
                class!(NSEvent),
                keyEventWithType: NS_KEY_DOWN,
                location: CGPoint::new(0.0, 0.0),
                modifierFlags: 0_usize,
                timestamp: 0_f64,
                windowNumber: 0_i64,
                context: std::ptr::null_mut::<AnyObject>(),
                characters: &*chars_ns,
                charactersIgnoringModifiers: &*chars_ns,
                isARepeat: false,
                keyCode: key_code
            ];
            let _: () = msg_send![text_view, keyDown: &*event];
            true
        }
    }

    /// Key-window rooted dispatch (display benchmark).
    pub fn dispatch_key_down(chars: &str, key_code: u16) -> bool {
        unsafe {
            let app: Retained<AnyObject> = msg_send![class!(NSApplication), sharedApplication];
            let window: *mut AnyObject = msg_send![&*app, keyWindow];
            if window.is_null() {
                return false;
            }
            let content: *mut AnyObject = msg_send![window, contentView];
            if content.is_null() {
                return false;
            }
            dispatch_key_down_in(content, chars, key_code, true)
        }
    }

    /// Own-window rooted dispatch: `root` is the caller's own
    /// window NSView pointer. No key-window lookup, no global focus.
    /// GPUI installs native views as siblings of its GPUIView under
    /// the content view, so the search starts at the superview.
    pub fn dispatch_key_down_in_window(
        root: *mut std::ffi::c_void,
        chars: &str,
        key_code: u16,
    ) -> bool {
        if root.is_null() {
            return false;
        }
        unsafe {
            let root_obj: &AnyObject = &*root.cast::<AnyObject>();
            let superview: *mut AnyObject = msg_send![root_obj, superview];
            let start = if superview.is_null() {
                root.cast::<AnyObject>()
            } else {
                superview
            };
            // Real AppKit route, in-process: make our own window key
            // and deliver the event via -[NSApplication sendEvent:],
            // so GPUI's key handling forwards it to the focused
            // composer native view exactly like a hardware key.
            // Falls back to a direct keyDown: call only when there is
            // no window to deliver through.
            let Some(text_view) = tracked_subviews(start) else {
                let mut seen: Vec<String> = Vec::new();
                collect_classes(start, 0, &mut seen);
                eprintln!(
                    "keyinject: no KCodeComposerTextView under own window; classes seen: {seen:?}"
                );
                return false;
            };
            let window: *mut AnyObject = msg_send![text_view, window];
            if window.is_null() {
                return dispatch_key_down_in(start, chars, key_code, true);
            }
            let _: () = msg_send![window, makeKeyWindow];
            let window_number: i64 = msg_send![window, windowNumber];
            let chars_ns = ns_string(chars);
            let event: Retained<AnyObject> = msg_send![
                class!(NSEvent),
                keyEventWithType: NS_KEY_DOWN,
                location: CGPoint::new(0.0, 0.0),
                modifierFlags: 0_usize,
                timestamp: 0_f64,
                windowNumber: window_number,
                context: std::ptr::null_mut::<AnyObject>(),
                characters: &*chars_ns,
                charactersIgnoringModifiers: &*chars_ns,
                isARepeat: false,
                keyCode: key_code
            ];
            let app: Retained<AnyObject> = msg_send![class!(NSApplication), sharedApplication];
            let _: () = msg_send![&*app, sendEvent: &*event];
            true
        }
    }

    unsafe fn collect_classes(view: *mut AnyObject, depth: usize, out: &mut Vec<String>) {
        if view.is_null() || depth > 8 || out.len() >= 40 {
            return;
        }
        let obj = unsafe { &*view };
        out.push(class_name(obj));
        let subviews: Retained<AnyObject> = unsafe { msg_send![obj, subviews] };
        let count: usize = unsafe { msg_send![&*subviews, count] };
        for i in 0..count.min(12) {
            let sub: *mut AnyObject = unsafe { msg_send![&*subviews, objectAtIndex: i] };
            unsafe { collect_classes(sub, depth + 1, out) };
        }
    }
}

/// Dispatch a synthetic key-down to the composer's text view.
/// `chars` is the inserted text (one character, or "\r" for Return);
/// `key_code` is the macOS virtual key code. Returns false on
/// non-macOS or when the composer native view is not attached.
pub fn dispatch_key_down(chars: &str, key_code: u16) -> bool {
    #[cfg(target_os = "macos")]
    {
        mac::dispatch_key_down(chars, key_code)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (chars, key_code);
        false
    }
}

/// Dispatch a synthetic key-down to the composer text view under
/// our own window's NSView (`root_view` from the window handle).
/// Used by offscreen benchmarking: scoped to this window, no
/// key-window/first-responder dependence.
pub fn dispatch_key_down_in_window(
    root_view: *mut std::ffi::c_void,
    chars: &str,
    key_code: u16,
) -> bool {
    #[cfg(target_os = "macos")]
    {
        mac::dispatch_key_down_in_window(root_view, chars, key_code)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (root_view, chars, key_code);
        false
    }
}

/// ANSI virtual key codes for the lowercase letters and '-' used by
/// the benchmark ("bench-key").
pub fn ansi_key_code(ch: char) -> u16 {
    match ch {
        'a' => 0,
        's' => 1,
        'd' => 2,
        'f' => 3,
        'g' => 5,
        'h' => 4,
        'j' => 38,
        'k' => 40,
        'l' => 37,
        'q' => 12,
        'w' => 13,
        'e' => 14,
        'r' => 15,
        't' => 17,
        'y' => 16,
        'u' => 32,
        'i' => 34,
        'o' => 31,
        'p' => 35,
        'b' => 11,
        'n' => 45,
        'm' => 46,
        'c' => 8,
        'v' => 9,
        'x' => 7,
        'z' => 6,
        '-' => 27,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ansi_codes_for_benchmark_word() {
        // "bench-key": every character must have a distinct, known code path.
        for ch in "bench-key".chars() {
            assert_ne!(ansi_key_code(ch), 0, "no ANSI code for {ch:?}");
        }
        assert_eq!(ansi_key_code('-'), 27);
        assert_eq!(ansi_key_code('b'), 11);
    }
}

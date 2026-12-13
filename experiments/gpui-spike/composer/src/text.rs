//! Pure composer logic: key decisions, text cleaning, and sizing.
//!
//! Everything here is free of AppKit and GPUI types so the rules that decide
//! "does Enter send?" can be unit tested without a window.

/// Font size, in points, of the native text view.
pub(crate) const FONT_SIZE: f32 = 15.0;
/// Horizontal text-container inset of the native text view, in points.
/// The GPUI placeholder uses the same value so it lines up with typed text.
pub(crate) const INSET_X: f32 = 10.0;
/// Vertical text-container inset of the native text view, in points.
pub(crate) const INSET_Y: f32 = 7.0;

/// Smallest height the composer draws, in pixels: one line of text.
pub(crate) const MIN_HEIGHT_PX: f32 = 36.0;
/// Largest height the composer draws, in pixels. Past this the native text
/// view scrolls instead of the composer growing.
pub(crate) const MAX_HEIGHT_PX: f32 = 140.0;

// macOS virtual key codes (kVK_Return, kVK_ANSI_KeypadEnter, kVK_Escape).
const KEY_RETURN: u16 = 36;
const KEY_KEYPAD_ENTER: u16 = 76;
const KEY_ESCAPE: u16 = 53;

/// What the native text view should do with a key press.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum KeyAction {
    /// Send the current text. The key is swallowed: AppKit never sees it.
    Submit,
    /// Emit a cancel. The key is swallowed: AppKit never sees it.
    Cancel,
    /// Let AppKit handle the key normally.
    PassThrough,
}

/// Decide what a key press means in the composer.
///
/// Rules:
/// - Return or keypad Enter sends, unless Shift is held (newline) or an IME
///   composition is marked (the key confirms the composition instead).
/// - Escape cancels, unless a composition is marked: the first Escape then
///   cancels the composition itself, which is the macOS convention.
/// - Everything else passes through to AppKit. That covers typing, dead
///   keys, marked-text edits, and Return with Command or Control held.
pub(crate) fn decide_key(key_code: u16, shift: bool, composing: bool) -> KeyAction {
    match key_code {
        KEY_RETURN | KEY_KEYPAD_ENTER => {
            if composing || shift {
                KeyAction::PassThrough
            } else {
                KeyAction::Submit
            }
        }
        KEY_ESCAPE => {
            if composing {
                KeyAction::PassThrough
            } else {
                KeyAction::Cancel
            }
        }
        _ => KeyAction::PassThrough,
    }
}

/// Normalize composer text for sending and display mirroring.
///
/// CRLF and lone CR become LF, and NUL bytes are dropped: the native side
/// passes text through C strings in places, and a NUL can only arrive from a
/// hostile paste.
pub(crate) fn clean_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\0' => {}
            '\r' => {
                out.push('\n');
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// True when the text has anything worth sending.
pub(crate) fn should_send(text: &str) -> bool {
    text.chars().any(|c| !c.is_whitespace())
}

/// The payload for a send, or `None` when there is nothing to send.
///
/// The payload is the cleaned text exactly as typed, leading and trailing
/// whitespace included. Only an all-whitespace draft sends nothing.
pub(crate) fn send_payload(text: &str) -> Option<String> {
    should_send(text).then(|| clean_text(text))
}

/// Clamp a measured content height to the composer's height range.
///
/// Non-finite or non-positive measurements (before the first layout, for
/// example) fall back to the minimum.
pub(crate) fn clamp_height(measured: f32) -> f32 {
    if measured.is_finite() && measured > 0.0 {
        measured.clamp(MIN_HEIGHT_PX, MAX_HEIGHT_PX)
    } else {
        MIN_HEIGHT_PX
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enter_sends() {
        assert_eq!(decide_key(36, false, false), KeyAction::Submit);
        assert_eq!(decide_key(76, false, false), KeyAction::Submit);
    }

    #[test]
    fn shift_enter_is_a_newline() {
        assert_eq!(decide_key(36, true, false), KeyAction::PassThrough);
        assert_eq!(decide_key(76, true, false), KeyAction::PassThrough);
    }

    #[test]
    fn enter_confirms_a_marked_composition_instead_of_sending() {
        assert_eq!(decide_key(36, false, true), KeyAction::PassThrough);
        assert_eq!(decide_key(76, false, true), KeyAction::PassThrough);
        assert_eq!(decide_key(36, true, true), KeyAction::PassThrough);
    }

    #[test]
    fn escape_cancels_unless_composing() {
        assert_eq!(decide_key(53, false, false), KeyAction::Cancel);
        assert_eq!(decide_key(53, true, false), KeyAction::Cancel);
        assert_eq!(decide_key(53, false, true), KeyAction::PassThrough);
    }

    #[test]
    fn other_keys_pass_through() {
        for key_code in [0, 8, 49, 51, 123, 124, 125, 126] {
            assert_eq!(decide_key(key_code, false, false), KeyAction::PassThrough);
            assert_eq!(decide_key(key_code, true, true), KeyAction::PassThrough);
        }
    }

    #[test]
    fn clean_text_normalizes_newlines_and_drops_nul() {
        assert_eq!(clean_text("a\r\nb\rc\nd"), "a\nb\nc\nd");
        assert_eq!(clean_text("a\0b"), "ab");
        assert_eq!(clean_text(""), "");
        assert_eq!(clean_text("\r"), "\n");
        assert_eq!(clean_text("\r\n"), "\n");
        assert_eq!(clean_text("日本語\r\n🙂"), "日本語\n🙂");
    }

    #[test]
    fn should_send_rejects_blank_drafts() {
        assert!(!should_send(""));
        assert!(!should_send("   "));
        assert!(!should_send("\n\t \r\n"));
        assert!(should_send(" x "));
        assert!(should_send("\n🙂\n"));
        assert!(should_send("日本語"));
    }

    #[test]
    fn send_payload_keeps_text_as_typed() {
        assert_eq!(send_payload("  hi  "), Some("  hi  ".to_string()));
        assert_eq!(send_payload("a\r\nb"), Some("a\nb".to_string()));
        assert_eq!(send_payload("  \n "), None);
        assert_eq!(send_payload(""), None);
    }

    #[test]
    fn clamp_height_bounds_the_growth() {
        assert_eq!(clamp_height(0.0), MIN_HEIGHT_PX);
        assert_eq!(clamp_height(-5.0), MIN_HEIGHT_PX);
        assert_eq!(clamp_height(f32::NAN), MIN_HEIGHT_PX);
        assert_eq!(clamp_height(f32::INFINITY), MIN_HEIGHT_PX);
        assert_eq!(clamp_height(20.0), MIN_HEIGHT_PX);
        assert_eq!(clamp_height(80.0), 80.0);
        assert_eq!(clamp_height(10_000.0), MAX_HEIGHT_PX);
    }
}

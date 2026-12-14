//! Pure composer logic: key decisions, text cleaning, and sizing.
//!
//! Everything here is free of AppKit and GPUI types so the rules that decide
//! "does Enter send?" can be unit tested without a window.

/// Font size, in points, of the native text view. Matches the web
/// composer's measured 14px editor text.
pub(crate) const FONT_SIZE: f32 = 14.0;
/// Horizontal text-container inset of the native text view, in points.
/// The GPUI placeholder uses the same value so it lines up with typed text.
pub(crate) const INSET_X: f32 = 10.0;
/// Vertical text-container inset of the native text view, in points.
pub(crate) const INSET_Y: f32 = 7.0;

/// Smallest height the composer draws, in pixels: the idle height of
/// the web editor (measured editor height 53.5 in styles-dark.json).
pub(crate) const MIN_HEIGHT_PX: f32 = 53.5;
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
/// - Return or keypad Enter sends, unless Shift is held (newline), an IME
///   composition is marked (the key confirms the composition instead), or
///   Command, Control, or Option is held (AppKit and the host keep those).
/// - Escape cancels, unless a composition is marked: the first Escape then
///   cancels the composition itself, which is the macOS convention. Escape
///   with Command, Control, or Option held also passes through.
/// - Everything else passes through to AppKit. That covers typing, dead
///   keys (a dead key only pends a marked accent, it never submits), and
///   marked-text edits.
pub(crate) fn decide_key(
    key_code: u16,
    shift: bool,
    composing: bool,
    command: bool,
    control: bool,
    option: bool,
) -> KeyAction {
    let modified = command || control || option;
    match key_code {
        KEY_RETURN | KEY_KEYPAD_ENTER => {
            if composing || shift || modified {
                KeyAction::PassThrough
            } else {
                KeyAction::Submit
            }
        }
        KEY_ESCAPE => {
            if composing || modified {
                KeyAction::PassThrough
            } else {
                KeyAction::Cancel
            }
        }
        _ => KeyAction::PassThrough,
    }
}

/// What to do with the live text after a Return snapshot was taken.
///
/// The snapshot is taken in `keyDown:`; the send is consumed later on the
/// GPUI thread. The user may have typed on in between, and only the exact
/// post-return state may be cleared.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SubmitOutcome {
    /// The text is still exactly the snapshot: clear it.
    Clear,
    /// The snapshot is a prefix of the live text (the user typed on after
    /// Return): replace the draft with this suffix.
    KeepSuffix(String),
    /// The text diverged from the snapshot (or the snapshot was empty):
    /// leave the live text alone.
    LeaveUnchanged,
}

/// True when a native submit/cancel event must be dropped instead of acted
/// on. Two independent staleness checks:
///
/// - Generation: a programmatic set (draft restore on a thread switch, or
///   the clear after an earlier send) bumped the generation after this
///   event was queued. Acting on it would send the previous draft into
///   whatever thread is current now.
/// - Sequence: the event sequence is monotonic per text view, so an event
///   at or below the last handled sequence is a duplicate (Return or
///   Escape mashed twice before the first message was consumed).
pub(crate) fn is_stale_event(
    event_generation: u64,
    current_generation: u64,
    sequence: u64,
    last_sequence: u64,
) -> bool {
    event_generation < current_generation || sequence <= last_sequence
}

/// Reconcile the live text with a submit snapshot. Both sides are cleaned
/// (line endings normalized) before comparing.
pub(crate) fn after_submit(current: &str, snapshot: &str) -> SubmitOutcome {
    let current = clean_text(current);
    let snapshot = clean_text(snapshot);
    if snapshot.is_empty() {
        return SubmitOutcome::LeaveUnchanged;
    }
    if current == snapshot {
        SubmitOutcome::Clear
    } else if let Some(rest) = current.strip_prefix(&snapshot) {
        SubmitOutcome::KeepSuffix(rest.to_string())
    } else {
        SubmitOutcome::LeaveUnchanged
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
        assert_eq!(
            decide_key(36, false, false, false, false, false),
            KeyAction::Submit
        );
        assert_eq!(
            decide_key(76, false, false, false, false, false),
            KeyAction::Submit
        );
    }

    #[test]
    fn shift_enter_is_a_newline() {
        assert_eq!(
            decide_key(36, true, false, false, false, false),
            KeyAction::PassThrough
        );
        assert_eq!(
            decide_key(76, true, false, false, false, false),
            KeyAction::PassThrough
        );
    }

    #[test]
    fn enter_confirms_a_marked_composition_instead_of_sending() {
        assert_eq!(
            decide_key(36, false, true, false, false, false),
            KeyAction::PassThrough
        );
        assert_eq!(
            decide_key(76, false, true, false, false, false),
            KeyAction::PassThrough
        );
        assert_eq!(
            decide_key(36, true, true, false, false, false),
            KeyAction::PassThrough
        );
    }

    #[test]
    fn modified_enter_and_escape_pass_through() {
        // Command, Control, and Option Return are not sends.
        for args in [
            (false, false, true, false, false),
            (false, false, false, true, false),
            (false, false, false, false, true),
            (true, false, true, false, false),
        ] {
            assert_eq!(
                decide_key(36, args.0, args.1, args.2, args.3, args.4),
                KeyAction::PassThrough
            );
            assert_eq!(
                decide_key(76, args.0, args.1, args.2, args.3, args.4),
                KeyAction::PassThrough
            );
        }
        // Modified Escape belongs to the system or the host, not the composer.
        assert_eq!(
            decide_key(53, false, false, true, false, false),
            KeyAction::PassThrough
        );
        assert_eq!(
            decide_key(53, false, false, false, true, false),
            KeyAction::PassThrough
        );
    }

    #[test]
    fn escape_cancels_unless_composing() {
        assert_eq!(
            decide_key(53, false, false, false, false, false),
            KeyAction::Cancel
        );
        assert_eq!(
            decide_key(53, true, false, false, false, false),
            KeyAction::Cancel
        );
        assert_eq!(
            decide_key(53, false, true, false, false, false),
            KeyAction::PassThrough
        );
    }

    #[test]
    fn other_keys_pass_through() {
        for key_code in [0, 8, 49, 51, 123, 124, 125, 126] {
            assert_eq!(
                decide_key(key_code, false, false, false, false, false),
                KeyAction::PassThrough
            );
            assert_eq!(
                decide_key(key_code, true, true, false, false, false),
                KeyAction::PassThrough
            );
        }
    }

    #[test]
    fn stale_events_are_generation_or_sequence_superseded() {
        // Fresh event: current generation, next sequence.
        assert!(!is_stale_event(3, 3, 1, 0));
        assert!(!is_stale_event(3, 3, 5, 4));
        // Programmatic set since the event was queued (thread switch):
        // drop even with a fresh-looking sequence.
        assert!(is_stale_event(2, 3, 9, 0));
        // Duplicate delivery (Return mashed twice): same sequence as the
        // last handled one, or an older one arriving late.
        assert!(is_stale_event(3, 3, 4, 4));
        assert!(is_stale_event(3, 3, 3, 4));
        // Sequence zero is never fresh (native sequences start at 1).
        assert!(is_stale_event(0, 0, 0, 0));
    }

    #[test]
    fn after_submit_clears_only_the_exact_snapshot() {
        assert_eq!(after_submit("hi", "hi"), SubmitOutcome::Clear);
        assert_eq!(after_submit("a\r\nb", "a\nb"), SubmitOutcome::Clear);
        // Typed on after Return: keep only the post-return suffix.
        assert_eq!(
            after_submit("hi!", "hi"),
            SubmitOutcome::KeepSuffix("!".to_string())
        );
        assert_eq!(
            after_submit("hi\nmore", "hi"),
            SubmitOutcome::KeepSuffix("\nmore".to_string())
        );
        // Diverged (deleted or edited the snapshot): never touch the draft.
        assert_eq!(after_submit("h!", "hi"), SubmitOutcome::LeaveUnchanged);
        assert_eq!(after_submit("bye", "hi"), SubmitOutcome::LeaveUnchanged);
        assert_eq!(after_submit("", "hi"), SubmitOutcome::LeaveUnchanged);
        assert_eq!(after_submit("hi", ""), SubmitOutcome::LeaveUnchanged);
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
        // Web parity pins: idle height is the measured 53.5pt editor and
        // the text size is the web editor's 14px.
        assert_eq!(clamp_height(20.0), 53.5);
        assert_eq!(clamp_height(53.5), 53.5);
        assert_eq!(FONT_SIZE, 14.0);
        assert_eq!(clamp_height(80.0), 80.0);
        assert_eq!(clamp_height(10_000.0), MAX_HEIGHT_PX);
    }
}

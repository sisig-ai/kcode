//! A multiline macOS chat composer as a GPUI view.
//!
//! [`Composer`] is backed by a real AppKit `NSTextView` composited through
//! GPUI's `NativeView`, so editing behaves exactly like native macOS text:
//! selection, copy/paste/cut, undo/redo, dead keys, CJK IME marked text,
//! right-to-left text, emoji grapheme clusters, spellchecking, and
//! VoiceOver all come from AppKit. The only keys the composer intercepts
//! are Return and Escape:
//!
//! | Key            | Effect                                       |
//! |----------------|----------------------------------------------|
//! | Return         | Send the text, then clear it                 |
//! | Shift+Return   | Insert a newline                             |
//! | Escape         | Emit [`ComposerEvent::Cancel`]               |
//! | Return in IME  | Confirm the composition (AppKit handles it)  |
//! | Escape in IME  | Cancel the composition (AppKit handles it)   |
//!
//! A send with an all-whitespace draft emits nothing and keeps the text.
//! A cancel keeps the text; clear it with [`Composer::clear`] if the host
//! wants Escape to discard the draft.
//!
//! # Usage
//!
//! ```ignore
//! use gpui::{Context, Focusable as _, Window};
//! use kcode_composer::{Composer, ComposerEvent};
//!
//! struct Host {
//!     composer: gpui::Entity<Composer>,
//!     _subscription: gpui::Subscription,
//! }
//!
//! impl Host {
//!     fn new(cx: &mut Context<Self>) -> Self {
//!         let composer = cx.new(|cx| Composer::new(cx));
//!         let subscription = cx.subscribe(
//!             &composer,
//!             |_, _, event: &ComposerEvent, _| match event {
//!                 ComposerEvent::Send(text) => { /* deliver `text` */ }
//!                 ComposerEvent::Cancel => { /* close, blur, ... */ }
//!             },
//!         );
//!         Self { composer, _subscription: subscription }
//!     }
//!
//!     fn focus_composer(&self, window: &mut Window, cx: &mut gpui::App) {
//!         window.focus(
//!             &self.composer.read(cx).focus_handle(cx),
//!             cx,
//!         );
//!     }
//! }
//! ```
//!
//! No key bindings are needed for the composer itself: AppKit receives keys
//! first while the composer is focused, and keys it does not use (such as
//! the host's command palette) still reach GPUI bindings. The composer
//! paints the current [`Palette`] paper surface (light or dark, from the
//! window appearance) and draws no border; wrap it in a styled container
//! for the border and corner radius. Its height grows with the content
//! between one line and six lines, then the native text view scrolls.
//!
//! On non-macOS platforms, and before the native view can attach, the
//! composer renders a plain read-only fallback showing the mirrored text.

mod text;
pub mod theme;

#[cfg(target_os = "macos")]
mod native;

use gpui::{
    App, Context, EventEmitter, FocusHandle, Focusable, Hsla, IntoElement, NativeView, Pixels,
    Render, Task, Window, div, hsla, prelude::*, px, rgb,
};

pub use theme::Palette;

#[cfg(target_os = "macos")]
use futures::StreamExt as _;

use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};

use text::{
    FONT_SIZE, INSET_X, INSET_Y, MIN_HEIGHT_PX, SubmitOutcome, after_submit, clamp_height,
    clean_text, is_stale_event, send_payload,
};

#[cfg(target_os = "macos")]
use native::{NativeMsg, NativeText};

/// Placeholder shown while the draft is empty.
const PLACEHOLDER: &str = "Message";

/// A `0xRRGGBB` palette color as translucent GPUI HSLA (for the placeholder).
fn soft_color(rgb_value: u32, alpha: f32) -> Hsla {
    let r = ((rgb_value >> 16) & 0xff) as f32 / 255.0;
    let g = ((rgb_value >> 8) & 0xff) as f32 / 255.0;
    let b = (rgb_value & 0xff) as f32 / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let lightness = (max + min) / 2.0;
    if (max - min).abs() < f32::EPSILON {
        return hsla(0.0, 0.0, lightness, alpha);
    }
    let delta = max - min;
    let saturation = if lightness > 0.5 {
        delta / (2.0 - max - min)
    } else {
        delta / (max + min)
    };
    let hue = if max == r {
        (((g - b) / delta) % 6.0 + 6.0) % 6.0
    } else if max == g {
        (b - r) / delta + 2.0
    } else {
        (r - g) / delta + 4.0
    };
    hsla(hue / 6.0, saturation, lightness, alpha)
}

/// Events emitted by [`Composer`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ComposerEvent {
    /// Return was pressed with a non-blank draft. The string is the draft
    /// exactly as typed, with line endings normalized to `\n`. The composer
    /// has already cleared itself.
    Send(String),
    /// Escape was pressed outside an IME composition. The draft is kept.
    Cancel,
}

/// A multiline chat composer. See the [crate documentation](crate) for the
/// key behavior and usage.
pub struct Composer {
    /// Focus handle used until the native view exists, then replaced by the
    /// native view's own handle (see `Focusable`).
    fallback_focus: FocusHandle,
    native_view: Option<NativeView>,
    #[cfg(target_os = "macos")]
    native: Option<NativeText>,
    /// Mirror of the native text, line endings normalized. Drives the
    /// placeholder and [`Composer::text`].
    text: String,
    /// Programmatic generation, shared with the native text view. Every
    /// programmatic set bumps it; native change callbacks queued before
    /// the bump are stale and dropped instead of overwriting the mirror.
    #[allow(dead_code)] // read on macOS only; the mirror is enough elsewhere
    generation: Arc<AtomicU64>,
    /// Last handled native submit/cancel sequences, for dropping
    /// duplicates (Return or Escape mashed twice before the first
    /// message was consumed).
    #[allow(dead_code)] // read on macOS only; the mirror is enough elsewhere
    last_submit_sequence: u64,
    #[allow(dead_code)]
    last_cancel_sequence: u64,
    height: Pixels,
    _listener: Option<Task<()>>,
}

impl Composer {
    /// Create a composer. The native view attaches itself on first render,
    /// which is the first moment a `Window` is available.
    pub fn new(cx: &mut Context<Self>) -> Self {
        Self {
            fallback_focus: cx.focus_handle(),
            native_view: None,
            #[cfg(target_os = "macos")]
            native: None,
            text: String::new(),
            generation: Arc::new(AtomicU64::new(0)),
            last_submit_sequence: 0,
            last_cancel_sequence: 0,
            height: px(MIN_HEIGHT_PX),
            _listener: None,
        }
    }

    /// The current draft text (normalized line endings, marked IME text
    /// included while composing).
    pub fn text(&self) -> &str {
        &self.text
    }

    /// A synchronous snapshot of the draft (normalized line endings).
    ///
    /// Unlike [`Composer::text`], which borrows the mirror, this reads the
    /// native text view directly, so it includes keystrokes whose change
    /// callbacks are still queued. Marked IME text is included while
    /// composing; restoring such a snapshot with [`Composer::set_text`]
    /// keeps the characters but not the live composition. Prefer this
    /// when saving a draft on a thread switch.
    pub fn draft(&self) -> String {
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            return clean_text(&native.text());
        }
        self.text.clone()
    }

    /// Replace the draft. Line endings are normalized to `\n`.
    ///
    /// This is programmatic: the native text view unmarks any IME
    /// composition, places the selection at the end, and resets its undo
    /// history, so the new text is the baseline. Change callbacks queued
    /// before the set are dropped as stale.
    pub fn set_text(&mut self, text: &str, cx: &mut Context<Self>) {
        self.apply_programmatic(&clean_text(text));
        cx.notify();
    }

    /// Clear the draft, as after a send.
    pub fn clear(&mut self, cx: &mut Context<Self>) {
        self.clear_internal();
        cx.notify();
    }

    /// Programmatic set shared by `set_text`, `clear`, and the
    /// post-submit reconcile. The native side bumps the generation, which
    /// invalidates callbacks queued before this call.
    fn apply_programmatic(&mut self, text: &str) {
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            native.set_text(text);
        }
        self.text = text.to_string();
        self.sync_height();
    }

    fn clear_internal(&mut self) {
        self.apply_programmatic("");
        self.text.clear();
        self.height = px(MIN_HEIGHT_PX);
    }

    #[cfg(target_os = "macos")]
    fn current_text(&self) -> String {
        if let Some(native) = &self.native {
            return native.text();
        }
        self.text.clone()
    }

    /// Re-measure the native content height. Runs on every render, which is
    /// what makes the composer track width changes (window resizes) as well
    /// as text changes; the clamp keeps the height stable.
    fn sync_height(&mut self) {
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            let measured = native.used_height();
            if measured > 0.0 {
                self.height = px(clamp_height(measured));
            }
        }
    }

    #[cfg(target_os = "macos")]
    fn handle_native_msg(&mut self, msg: NativeMsg, cx: &mut Context<Self>) {
        match msg {
            NativeMsg::TextChanged { text, generation } => {
                // A programmatic set happened after this change was
                // queued: the mirror already holds the set text, and this
                // older snapshot must not overwrite it.
                if generation < self.generation.load(Ordering::SeqCst) {
                    return;
                }
                self.text = clean_text(&text);
                self.sync_height();
            }
            NativeMsg::Submit {
                text: snapshot,
                generation,
                sequence,
            } => {
                // Dropped when a programmatic set superseded this Return
                // (the draft was restored for another thread meanwhile)
                // or when it duplicates an already-handled Return.
                if is_stale_event(
                    generation,
                    self.generation.load(Ordering::SeqCst),
                    sequence,
                    self.last_submit_sequence,
                ) {
                    return;
                }
                self.last_submit_sequence = sequence;
                if let Some(payload) = send_payload(&snapshot) {
                    // Reconcile against the live text first: the user may
                    // have typed on after Return, or a programmatic set
                    // may have replaced the draft. Only the exact
                    // snapshot is cleared. Then emit, so a Send handler
                    // that restores the draft (`set_text` on failure)
                    // is not clobbered by the clear.
                    match after_submit(&self.current_text(), &snapshot) {
                        SubmitOutcome::Clear => self.clear_internal(),
                        SubmitOutcome::KeepSuffix(rest) => {
                            self.apply_programmatic(&rest);
                        }
                        SubmitOutcome::LeaveUnchanged => {}
                    }
                    cx.emit(ComposerEvent::Send(payload));
                }
            }
            NativeMsg::Cancel {
                generation,
                sequence,
            } => {
                if is_stale_event(
                    generation,
                    self.generation.load(Ordering::SeqCst),
                    sequence,
                    self.last_cancel_sequence,
                ) {
                    return;
                }
                self.last_cancel_sequence = sequence;
                cx.emit(ComposerEvent::Cancel);
            }
        }
        cx.notify();
    }

    fn ensure_native(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        #[cfg(not(target_os = "macos"))]
        {
            let _ = window;
            let _ = cx;
        }
        #[cfg(target_os = "macos")]
        {
            if self.native_view.is_some() {
                return;
            }
            // Headless test apps have no AppKit surface to attach to; the
            // fallback renders there. Real apps always take the long path.
            if cx.is_test() {
                return;
            }
            let (sender, mut receiver) = futures::channel::mpsc::unbounded();
            // SAFETY: GPUI renders on the main thread, where AppKit objects
            // may be created. The returned views are handed to GPUI below.
            let native = unsafe {
                NativeText::new(
                    sender,
                    Arc::clone(&self.generation),
                    Palette::for_window(window),
                )
            };
            let ptr = native.as_void_ptr();
            // SAFETY: `ptr` is the live scroll view, which is in no view
            // hierarchy yet, and GPUI retains it until the handle drops.
            let view = unsafe { NativeView::new(ptr, window, cx) };
            let Ok(view) = view else {
                return;
            };
            self.native_view = Some(view);
            self.native = Some(native);
            // A draft set before the first render exists only in the mirror.
            if !self.text.is_empty() {
                let pending = self.text.clone();
                if let Some(native) = &self.native {
                    native.set_text(&pending);
                }
            }
            // If the host focused the fallback handle before we existed,
            // move focus to the native view it represents.
            if self.fallback_focus.is_focused(window)
                && let Some(view) = &self.native_view
            {
                let handle = view.focus_handle(cx);
                window.focus(&handle, cx);
            }
            self._listener = Some(cx.spawn(async move |this, cx| {
                while let Some(msg) = receiver.next().await {
                    let updated = this.update(cx, |this, cx| {
                        this.handle_native_msg(msg, cx);
                    });
                    if updated.is_err() {
                        break;
                    }
                }
            }));
        }
    }
}

impl EventEmitter<ComposerEvent> for Composer {}

impl Focusable for Composer {
    fn focus_handle(&self, cx: &App) -> FocusHandle {
        match &self.native_view {
            Some(view) => view.focus_handle(cx),
            None => self.fallback_focus.clone(),
        }
    }
}

impl Render for Composer {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.ensure_native(window, cx);
        // A host may focus the fallback handle it read before the native
        // view attached; that handle tracks nothing once the native view
        // exists, so hand the focus over on the next render.
        if self.native_view.is_some()
            && self.fallback_focus.is_focused(window)
            && let Some(view) = &self.native_view
        {
            let handle = view.focus_handle(cx);
            window.focus(&handle, cx);
        }
        self.sync_height();

        // Derive from the window on every render: an appearance flip
        // re-renders, and the native side swaps themes only on a change.
        let palette = Palette::for_window(window);
        #[cfg(target_os = "macos")]
        if let Some(native) = &self.native {
            native.apply_palette(palette);
        }

        let mut root = div()
            .relative()
            .w_full()
            .h(self.height)
            .overflow_hidden()
            .bg(rgb(palette.paper));

        if self.text.is_empty() {
            root = root.child(
                div()
                    .absolute()
                    .inset_0()
                    .pl(px(INSET_X))
                    .pt(px(INSET_Y))
                    .text_size(px(FONT_SIZE))
                    .text_color(soft_color(palette.slate, 0.7))
                    .child(PLACEHOLDER),
            );
        }

        if let Some(view) = self.native_view.clone() {
            root.child(view)
        } else {
            let shown = if self.text.is_empty() {
                PLACEHOLDER.to_string()
            } else {
                self.text.clone()
            };
            root.child(
                div()
                    .id("kcode-composer-fallback")
                    .size_full()
                    .track_focus(&self.fallback_focus)
                    .pl(px(INSET_X))
                    .pt(px(INSET_Y))
                    .text_size(px(FONT_SIZE))
                    .text_color(rgb(palette.navy))
                    .on_click(cx.listener(|this, _, window, cx| {
                        let handle = this.fallback_focus.clone();
                        window.focus(&handle, cx);
                    }))
                    .child(shown),
            )
        }
    }
}

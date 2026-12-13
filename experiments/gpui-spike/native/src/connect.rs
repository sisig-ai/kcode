//! The GPUI connect panel: the first screen of the POC app.
//!
//! [`ConnectPanel`] is a GPUI entity that fills the window. It owns no
//! session logic: the shell feeds it state through
//! [`ConnectPanel::set_state`] and acts on the [`Intent`] events it emits.
//! Pure validation and state transitions live in `model`; the AppKit text
//! fields (normal URL field, secure pairing-code field) live in
//! `native_field` and are embedded as GPUI `NativeView`s, following the
//! sibling composer crate's pattern.
//!
//! Security rules enforced here:
//! - Nothing connects silently. Creating the panel emits nothing; `Demo`
//!   requires an explicit click (or Enter while it is the chosen mode).
//! - The pairing code exists only in the secure AppKit field, a transient
//!   mirror for validation, and the emitted intent. It is cleared on
//!   submit and on every mode switch, is never Debug-formatted, defaulted,
//!   logged, or persisted by this module.
//! - Inputs are validated before an intent is emitted; a failed submit
//!   keeps focus handling in the panel and shows per-field errors.
//! - Plain HTTP policy: loopback stays quiet (traffic never leaves the
//!   Mac), LAN/tailnet HTTP shows a warning, and public-host HTTP is
//!   blocked with an explanation — encryption is never silently dropped.
//!   Local detection is public-descriptor discovery only; it never pairs.

mod model;
mod native_field;

use gpui::{
    div, prelude::*, px, rgb, AnyElement, App, Context, EventEmitter, FocusHandle, Focusable,
    FontWeight, InteractiveElement, IntoElement, KeyDownEvent, ParentElement, Render, ScrollHandle,
    Styled, Task, Window,
};
use native_field::{FieldMsg, NativeField};
use tokio::sync::mpsc::unbounded_channel;

pub use model::Intent;
use model::{
    ConnectModel, FieldKind, Mode, PlainHttpWarning, PAIRING_CODE_GUIDANCE_LOCAL,
    PAIRING_CODE_GUIDANCE_REMOTE, PLAIN_HTTP_WARNING, PUBLIC_HTTP_BODY, PUBLIC_HTTP_HEADING,
};

// Shell palette (brief section "GPUI integration").
const PAGE_BG: u32 = 0xf5f6f8;
const CARD_BG: u32 = 0xffffff;
const INK: u32 = 0x202831;
const SLATE: u32 = 0x637083;
const ACCENT: u32 = 0x4055c8;
const ACCENT_HOVER: u32 = 0x354aa8;
const ACCENT_TINT: u32 = 0xeef0fc;
const BORDER: u32 = 0xdfe3ea;
const LIVE_BADGE_BG: u32 = 0xe4e8fa;
const DEMO_BADGE_BG: u32 = 0xf6ead0;
const DEMO_BADGE_TEXT: u32 = 0x7d5f14;
const DEMO_BUTTON_BG: u32 = 0x202831;
const OK_GREEN: u32 = 0x1f9d55;
const WARN_AMBER: u32 = 0xb97b12;
const WARN_BG: u32 = 0xfff6e0;
const WARN_BORDER: u32 = 0xeed9a3;
const WARN_TEXT: u32 = 0x6d5310;
const ERROR_BG: u32 = 0xfdecec;
const ERROR_BORDER: u32 = 0xf2c1c1;
const ERROR_TEXT: u32 = 0x92261f;
const DISABLED_BG: u32 = 0xb9c4de;

#[derive(Clone, Copy, PartialEq, Eq)]
enum ButtonAction {
    Resume,
    Primary,
    RetryDiscover,
    TryAgain,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ButtonKind {
    Accent,
    Demo,
    Outline,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BadgeKind {
    Live,
    Demo,
    Saved,
}

/// Focus to apply on the next render pass. `Panel` focuses the panel
/// itself through its `Focusable` handle (in demo mode that lands on
/// the primary button, since demo has no text field).
#[derive(Clone, Copy, PartialEq, Eq)]
enum PendingFocus {
    Field(FieldKind),
    Panel,
}

/// The connect panel entity. See the module docs for the contract.
pub struct ConnectPanel {
    model: ConnectModel,
    url_field: NativeField,
    code_field: NativeField,
    url_fallback_focus: FocusHandle,
    code_fallback_focus: FocusHandle,
    choice_focus: [FocusHandle; 3],
    resume_focus: FocusHandle,
    primary_focus: FocusHandle,
    retry_focus: FocusHandle,
    try_again_focus: FocusHandle,
    scroll: ScrollHandle,
    /// Focus to apply on the next render pass (the field may not exist as a
    /// native view yet). Cleared once the focus call succeeds.
    pending_focus: Option<PendingFocus>,
    _listeners: [Task<()>; 2],
}

impl ConnectPanel {
    pub fn new(cx: &mut Context<Self>) -> Self {
        let (url_tx, mut url_rx) = unbounded_channel::<FieldMsg>();
        let (code_tx, mut code_rx) = unbounded_channel::<FieldMsg>();
        let url_field = NativeField::new(url_tx, false, "Server URL", "https://…");
        let code_field = NativeField::new(code_tx, true, "Pairing code", "Pairing code");

        let url_task = cx.spawn(async move |this, cx| {
            while let Some(msg) = url_rx.recv().await {
                if this
                    .update(cx, |this, cx| this.on_url_msg(msg, cx))
                    .is_err()
                {
                    break;
                }
            }
        });
        let code_task = cx.spawn(async move |this, cx| {
            while let Some(msg) = code_rx.recv().await {
                if this
                    .update(cx, |this, cx| this.on_code_msg(msg, cx))
                    .is_err()
                {
                    break;
                }
            }
        });

        Self {
            model: ConnectModel::new(),
            url_field,
            code_field,
            url_fallback_focus: cx.focus_handle(),
            code_fallback_focus: cx.focus_handle(),
            choice_focus: [cx.focus_handle(), cx.focus_handle(), cx.focus_handle()],
            resume_focus: cx.focus_handle(),
            primary_focus: cx.focus_handle(),
            retry_focus: cx.focus_handle(),
            try_again_focus: cx.focus_handle(),
            scroll: ScrollHandle::new(),
            // Land in the pairing-code field once it attaches; emits nothing.
            pending_focus: Some(PendingFocus::Field(FieldKind::Code)),
            _listeners: [url_task, code_task],
        }
    }

    /// Replace the shell-reported state. Typed text, the chosen mode, and
    /// focus are preserved; only a fresh error supersedes field errors.
    pub fn set_state(
        &mut self,
        local: Option<String>,
        saved: Option<String>,
        busy: bool,
        error: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.model.set_state(local, saved, busy, error);
        cx.notify();
    }

    /// Move focus to the first field the current mode needs: the
    /// pairing-code field in local mode, the URL field in remote
    /// mode, or the panel itself in demo mode. The shell calls this
    /// when returning to the Connect screen. Only pending focus is
    /// set (applied on the next render, once the field exists as a
    /// native view); typed text and the secure-field mirror are
    /// untouched, and nothing is emitted.
    pub fn focus_first_field(&mut self, cx: &mut Context<Self>) {
        self.pending_focus = Some(match self.model.mode {
            Mode::Local => PendingFocus::Field(FieldKind::Code),
            Mode::Remote => PendingFocus::Field(FieldKind::Url),
            Mode::Demo => PendingFocus::Panel,
        });
        cx.notify();
    }

    fn on_url_msg(&mut self, msg: FieldMsg, cx: &mut Context<Self>) {
        match msg {
            FieldMsg::Changed(text) => self.model.set_url_text(&text),
            FieldMsg::Submit => {
                self.pending_focus = Some(PendingFocus::Field(self.model.url_enter_focus()));
            }
        }
        cx.notify();
    }

    fn on_code_msg(&mut self, msg: FieldMsg, cx: &mut Context<Self>) {
        match msg {
            FieldMsg::Changed(text) => self.model.set_code_text(&text),
            FieldMsg::Submit => self.submit_current(cx),
        }
    }

    /// Read the live native texts back into the mirror, validate through the
    /// model, and emit only on success. The secure field is cleared before
    /// the intent is emitted.
    fn submit_current(&mut self, cx: &mut Context<Self>) {
        if self.model.busy {
            return;
        }
        let url_now = self.url_field.current_text(&self.model.url_text.clone());
        let code_now = self.code_field.current_text(&self.model.code_text.clone());
        self.model.set_url_text(&url_now);
        self.model.set_code_text(&code_now);
        match self.model.submit() {
            Some(intent) => {
                self.code_field.set_text("");
                cx.emit(intent);
            }
            None => {
                self.pending_focus = Some(PendingFocus::Field(self.model.first_invalid_field()));
            }
        }
        cx.notify();
    }

    fn select_mode(&mut self, mode: Mode, cx: &mut Context<Self>) {
        self.model.select(mode);
        // The model mirror is cleared by `select`; clear AppKit's copy too.
        self.code_field.set_text("");
        self.pending_focus = match mode {
            Mode::Local => Some(PendingFocus::Field(FieldKind::Code)),
            Mode::Remote => Some(PendingFocus::Field(FieldKind::Url)),
            Mode::Demo => None,
        };
        cx.notify();
    }

    fn activate(&mut self, action: ButtonAction, window: &mut Window, cx: &mut Context<Self>) {
        match action {
            ButtonAction::Resume => {
                if let Some(intent) = self.model.resume() {
                    self.code_field.set_text("");
                    cx.emit(intent);
                }
            }
            ButtonAction::Primary => self.submit_current(cx),
            ButtonAction::RetryDiscover => {
                if let Some(intent) = self.model.discover() {
                    cx.emit(intent);
                }
            }
            ButtonAction::TryAgain => match self.model.retry() {
                Some(intent) => {
                    cx.emit(intent);
                    self.pending_focus = Some(PendingFocus::Field(FieldKind::Code));
                }
                None => {
                    self.pending_focus =
                        Some(PendingFocus::Field(self.model.first_invalid_field()));
                }
            },
        }
        self.try_apply_pending_focus(window, cx);
        cx.notify();
    }

    fn ensure_visible_fields(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match self.model.mode {
            Mode::Local => {
                let mirror = self.model.code_text.clone();
                self.code_field
                    .ensure(window, cx, &mirror, &self.code_fallback_focus);
            }
            Mode::Remote => {
                let url_mirror = self.model.url_text.clone();
                self.url_field
                    .ensure(window, cx, &url_mirror, &self.url_fallback_focus);
                let code_mirror = self.model.code_text.clone();
                self.code_field
                    .ensure(window, cx, &code_mirror, &self.code_fallback_focus);
            }
            Mode::Demo => {}
        }
    }

    fn try_apply_pending_focus(&mut self, window: &mut Window, cx: &mut App) {
        let Some(kind) = self.pending_focus else {
            return;
        };
        let handle = match kind {
            PendingFocus::Field(FieldKind::Url) => self.url_field.focus_handle(cx),
            PendingFocus::Field(FieldKind::Code) => self.code_field.focus_handle(cx),
            PendingFocus::Panel => Some(self.focus_handle(cx)),
        };
        if let Some(handle) = handle {
            window.focus(&handle, cx);
            self.pending_focus = None;
        }
    }

    fn badge(&self, text: &str, kind: BadgeKind) -> AnyElement {
        let (bg, fg) = match kind {
            BadgeKind::Live => (rgb(LIVE_BADGE_BG), rgb(ACCENT)),
            BadgeKind::Demo => (rgb(DEMO_BADGE_BG), rgb(DEMO_BADGE_TEXT)),
            BadgeKind::Saved => (rgb(LIVE_BADGE_BG), rgb(ACCENT)),
        };
        div()
            .flex_none()
            .rounded_full()
            .bg(bg)
            .px(px(8.))
            .py(px(2.))
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::BOLD)
                    .text_color(fg)
                    .child(text.to_string()),
            )
            .into_any_element()
    }

    fn button(
        &self,
        cx: &mut Context<Self>,
        id: &'static str,
        label: &str,
        kind: ButtonKind,
        enabled: bool,
        action: ButtonAction,
    ) -> AnyElement {
        let focus = match action {
            ButtonAction::Resume => &self.resume_focus,
            ButtonAction::Primary => &self.primary_focus,
            ButtonAction::RetryDiscover => &self.retry_focus,
            ButtonAction::TryAgain => &self.try_again_focus,
        };
        let (bg, hover_bg, fg) = if !enabled {
            (rgb(DISABLED_BG), rgb(DISABLED_BG), rgb(CARD_BG))
        } else {
            match kind {
                ButtonKind::Accent => (rgb(ACCENT), rgb(ACCENT_HOVER), rgb(CARD_BG)),
                ButtonKind::Demo => (rgb(DEMO_BUTTON_BG), rgb(0x36445a), rgb(CARD_BG)),
                ButtonKind::Outline => (rgb(CARD_BG), rgb(PAGE_BG), rgb(INK)),
            }
        };
        div()
            .id(id)
            .flex_none()
            .rounded_lg()
            .bg(bg)
            .when(kind == ButtonKind::Outline, |d| {
                d.border_1().border_color(rgb(BORDER))
            })
            .px(px(16.))
            .py(px(9.))
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .track_focus(focus)
            .focus(|s| s.border_1().border_color(rgb(ACCENT)))
            .when(enabled, |d| d.hover(move |s| s.bg(hover_bg)))
            .on_click(cx.listener(move |this, _ev, window, cx| {
                this.activate(action, window, cx);
            }))
            .on_key_down(cx.listener(move |this, ev: &KeyDownEvent, window, cx| {
                if ev.keystroke.key == "enter" || ev.keystroke.key == "space" {
                    this.activate(action, window, cx);
                }
            }))
            .child(
                div()
                    .text_sm()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(fg)
                    .child(label.to_string()),
            )
            .into_any_element()
    }

    fn choice_card(&self, cx: &mut Context<Self>, mode: Mode, index: usize) -> AnyElement {
        let (title, badge_text, badge_kind, description) = match mode {
            Mode::Local => (
                "Local server",
                "LIVE",
                BadgeKind::Live,
                "A KCode server running on this Mac.",
            ),
            Mode::Remote => (
                "Remote server",
                "LIVE",
                BadgeKind::Live,
                "Connect by the server's address, on your network or tailnet.",
            ),
            Mode::Demo => (
                "Demo",
                "DEMO",
                BadgeKind::Demo,
                "Try KCode with sample data. No server involved.",
            ),
        };
        let selected = self.model.mode == mode;
        let card_bg = if selected {
            rgb(ACCENT_TINT)
        } else {
            rgb(CARD_BG)
        };
        let hover_bg = if selected {
            rgb(0xe2e7fa)
        } else {
            rgb(PAGE_BG)
        };
        let dot_border = if selected { rgb(ACCENT) } else { rgb(SLATE) };

        let mut radio = div()
            .flex_none()
            .w(px(18.))
            .h(px(18.))
            .mt(px(2.))
            .rounded_full()
            .border_1()
            .border_color(dot_border)
            .flex()
            .items_center()
            .justify_center();
        if selected {
            radio = radio.child(div().w(px(8.)).h(px(8.)).rounded_full().bg(rgb(ACCENT)));
        }

        div()
            .id(("connect-choice", index))
            .w_full()
            .rounded_lg()
            .bg(card_bg)
            .when(selected, |d| d.border_2().border_color(rgb(ACCENT)))
            .when(!selected, |d| d.border_1().border_color(rgb(BORDER)))
            .px(px(16.))
            .py(px(11.))
            .flex()
            .flex_row()
            .gap(px(12.))
            .cursor_pointer()
            .track_focus(&self.choice_focus[index])
            .focus(|s| s.border_1().border_color(rgb(ACCENT)))
            .hover(move |s| s.bg(hover_bg))
            .on_click(cx.listener(move |this, _ev, _window, cx| {
                this.select_mode(mode, cx);
            }))
            .on_key_down(cx.listener(move |this, ev: &KeyDownEvent, _window, cx| {
                if ev.keystroke.key == "enter" || ev.keystroke.key == "space" {
                    this.select_mode(mode, cx);
                }
            }))
            .child(radio)
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.))
                    .flex()
                    .flex_col()
                    .gap(px(3.))
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                div()
                                    .text_base()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(INK))
                                    .child(title.to_string()),
                            )
                            .child(self.badge(badge_text, badge_kind)),
                    )
                    .child(
                        div()
                            .text_sm()
                            .text_color(rgb(SLATE))
                            .child(description.to_string()),
                    ),
            )
            .into_any_element()
    }

    fn field_element(&self, cx: &mut Context<Self>, kind: FieldKind) -> AnyElement {
        let (field, fallback_focus, fallback_id) = match kind {
            FieldKind::Url => (
                &self.url_field,
                &self.url_fallback_focus,
                "connect-url-fallback",
            ),
            FieldKind::Code => (
                &self.code_field,
                &self.code_fallback_focus,
                "connect-code-fallback",
            ),
        };
        let mut wrap = div().relative().w_full().h(px(30.));
        if let Some(view) = field.view() {
            wrap = wrap.child(view);
        } else {
            // Headless/test or non-macOS fallback: not editable, and a
            // secure value is never shown in GPUI text.
            let shown = match kind {
                FieldKind::Url => {
                    if self.model.url_text.is_empty() {
                        "https://…".to_string()
                    } else {
                        self.model.url_text.clone()
                    }
                }
                FieldKind::Code => {
                    if self.model.code_text.is_empty() {
                        "Pairing code".to_string()
                    } else {
                        "••••••••".to_string()
                    }
                }
            };
            let handle = fallback_focus.clone();
            wrap = wrap.child(
                div()
                    .id(fallback_id)
                    .size_full()
                    .rounded_md()
                    .bg(rgb(CARD_BG))
                    .border_1()
                    .border_color(rgb(BORDER))
                    .px(px(10.))
                    .flex()
                    .items_center()
                    .text_sm()
                    .text_color(rgb(SLATE))
                    .track_focus(fallback_focus)
                    .on_click(cx.listener(move |_this, _ev, window, cx| {
                        window.focus(&handle, cx);
                    }))
                    .child(div().truncate().child(shown)),
            );
        }
        wrap.into_any_element()
    }

    fn field_group(
        &self,
        cx: &mut Context<Self>,
        kind: FieldKind,
        label: &str,
        helper: &str,
        error: Option<&str>,
    ) -> AnyElement {
        let mut group = div()
            .flex()
            .flex_col()
            .gap(px(6.))
            .child(
                div()
                    .text_sm()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(INK))
                    .child(label.to_string()),
            )
            .child(
                div()
                    .text_xs()
                    .text_color(rgb(SLATE))
                    .child(helper.to_string()),
            )
            .child(self.field_element(cx, kind));
        if let Some(error) = error {
            group = group.child(
                div()
                    .text_xs()
                    .text_color(rgb(ERROR_TEXT))
                    .child(error.to_string()),
            );
        }
        group.into_any_element()
    }

    fn local_detail(&self, cx: &mut Context<Self>) -> AnyElement {
        let detected = self.model.local_origin.is_some();
        let (dot_color, title, subtitle) = match &self.model.local_origin {
            Some(origin) => (
                rgb(OK_GREEN),
                "Local server detected — not connected yet".to_string(),
                origin.clone(),
            ),
            None => (
                rgb(WARN_AMBER),
                "No local server detected".to_string(),
                "Start KCode on this Mac, then retry detection.".to_string(),
            ),
        };
        let mono = detected;
        let mut subtitle_el = div().text_xs().text_color(rgb(SLATE));
        if mono {
            subtitle_el = subtitle_el.font_family("Menlo");
        }
        let primary_label = if self.model.busy {
            "Connecting…"
        } else {
            "Connect to local server"
        };
        div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(
                div()
                    .rounded_lg()
                    .bg(rgb(PAGE_BG))
                    .border_1()
                    .border_color(rgb(BORDER))
                    .px(px(14.))
                    .py(px(12.))
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(12.))
                    .child(
                        div()
                            .flex_none()
                            .w(px(9.))
                            .h(px(9.))
                            .rounded_full()
                            .bg(dot_color),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.))
                            .flex()
                            .flex_col()
                            .gap(px(2.))
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(INK))
                                    .child(title),
                            )
                            .child(subtitle_el.child(div().truncate().child(subtitle))),
                    )
                    .child(self.button(
                        cx,
                        "connect-retry",
                        "Retry",
                        ButtonKind::Outline,
                        !self.model.busy,
                        ButtonAction::RetryDiscover,
                    )),
            )
            .child(self.field_group(
                cx,
                FieldKind::Code,
                "Pairing code",
                PAIRING_CODE_GUIDANCE_LOCAL,
                self.model.code_error.as_deref(),
            ))
            .child(div().flex().flex_row().justify_end().child(self.button(
                cx,
                "connect-primary",
                primary_label,
                ButtonKind::Accent,
                self.model.can_connect_local(),
                ButtonAction::Primary,
            )))
            .into_any_element()
    }

    fn remote_detail(&self, cx: &mut Context<Self>) -> AnyElement {
        let primary_label = if self.model.busy {
            "Connecting…"
        } else {
            "Connect to remote server"
        };
        let mut detail = div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(self.field_group(
                cx,
                FieldKind::Url,
                "Server URL",
                "The address of the KCode server, for example https://my-mac.local:3210 or your tailnet name. Paste the full address including https:// or http://.",
                self.model.url_error.as_deref(),
            ));
        if let Some(warning) = self.model.plain_http_warning() {
            let (heading, body) = match warning {
                PlainHttpWarning::LanOrTailnet => {
                    ("Plain HTTP — not encrypted", PLAIN_HTTP_WARNING)
                }
                PlainHttpWarning::PublicBlocked => (PUBLIC_HTTP_HEADING, PUBLIC_HTTP_BODY),
            };
            detail = detail.child(
                div()
                    .rounded_lg()
                    .bg(rgb(WARN_BG))
                    .border_1()
                    .border_color(rgb(WARN_BORDER))
                    .px(px(14.))
                    .py(px(10.))
                    .flex()
                    .flex_col()
                    .gap(px(3.))
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(WARN_TEXT))
                            .child(heading.to_string()),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(WARN_TEXT))
                            .child(body.to_string()),
                    ),
            );
        }
        detail = detail
            .child(self.field_group(
                cx,
                FieldKind::Code,
                "Pairing code",
                PAIRING_CODE_GUIDANCE_REMOTE,
                self.model.code_error.as_deref(),
            ))
            .child(div().flex().flex_row().justify_end().child(self.button(
                cx,
                "connect-primary",
                primary_label,
                ButtonKind::Accent,
                self.model.can_connect_remote(),
                ButtonAction::Primary,
            )));
        detail.into_any_element()
    }

    fn demo_detail(&self, cx: &mut Context<Self>) -> AnyElement {
        let label = if self.model.busy {
            "Starting…"
        } else {
            "Start demo"
        };
        div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(
                div()
                    .rounded_lg()
                    .bg(rgb(DEMO_BADGE_BG))
                    .border_1()
                    .border_color(rgb(WARN_BORDER))
                    .px(px(14.))
                    .py(px(12.))
                    .flex()
                    .flex_col()
                    .gap(px(3.))
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(INK))
                                    .child("Demo mode — sample data only"),
                            )
                            .child(self.badge("DEMO", BadgeKind::Demo)),
                    )
                    .child(
                        div()
                            .text_sm()
                            .text_color(rgb(SLATE))
                            .child(
                                "Everything here is synthetic data kept inside this app. No server is contacted, nothing is paired, and no real projects or messages are touched. Choose Local or Remote above to connect for real.",
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_row()
                    .justify_end()
                    .child(self.button(
                        cx,
                        "connect-primary",
                        label,
                        ButtonKind::Demo,
                        !self.model.busy,
                        ButtonAction::Primary,
                    )),
            )
            .into_any_element()
    }

    fn saved_card(&self, cx: &mut Context<Self>, origin: &str) -> AnyElement {
        let label = if self.model.busy {
            "Please wait…"
        } else {
            "Resume"
        };
        div()
            .rounded_lg()
            .bg(rgb(PAGE_BG))
            .border_1()
            .border_color(rgb(BORDER))
            .px(px(16.))
            .py(px(13.))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(12.))
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.))
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(
                        div()
                            .flex()
                            .flex_row()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(INK))
                                    .child("Saved server"),
                            )
                            .child(self.badge("LIVE", BadgeKind::Saved)),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(SLATE))
                            .child("Resume your last live connection. No pairing code needed."),
                    )
                    .child(
                        div()
                            .text_xs()
                            .font_family("Menlo")
                            .text_color(rgb(INK))
                            .child(div().truncate().child(origin.to_string())),
                    ),
            )
            .child(self.button(
                cx,
                "connect-resume",
                label,
                ButtonKind::Accent,
                self.model.can_resume(),
                ButtonAction::Resume,
            ))
            .into_any_element()
    }

    fn error_banner(&self, cx: &mut Context<Self>, error: &str) -> AnyElement {
        div()
            .rounded_lg()
            .bg(rgb(ERROR_BG))
            .border_1()
            .border_color(rgb(ERROR_BORDER))
            .px(px(14.))
            .py(px(11.))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(12.))
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.))
                    .text_sm()
                    .text_color(rgb(ERROR_TEXT))
                    .child(error.to_string()),
            )
            .child(self.button(
                cx,
                "connect-try-again",
                "Try again",
                ButtonKind::Outline,
                !self.model.busy,
                ButtonAction::TryAgain,
            ))
            .into_any_element()
    }
}

impl EventEmitter<Intent> for ConnectPanel {}

impl Focusable for ConnectPanel {
    fn focus_handle(&self, cx: &App) -> FocusHandle {
        // The shell focuses the panel once at startup; land in the first
        // field the current choice needs, or on the demo button in demo mode.
        match self.model.mode {
            Mode::Demo => self.primary_focus.clone(),
            Mode::Local => self
                .code_field
                .focus_handle(cx)
                .unwrap_or_else(|| self.code_fallback_focus.clone()),
            Mode::Remote => self
                .url_field
                .focus_handle(cx)
                .or_else(|| self.code_field.focus_handle(cx))
                .unwrap_or_else(|| self.url_fallback_focus.clone()),
        }
    }
}

impl Render for ConnectPanel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.ensure_visible_fields(window, cx);
        self.try_apply_pending_focus(window, cx);

        let detail = match self.model.mode {
            Mode::Local => self.local_detail(cx),
            Mode::Remote => self.remote_detail(cx),
            Mode::Demo => self.demo_detail(cx),
        };

        let mut card = div()
            .w(px(560.))
            .rounded_xl()
            .bg(rgb(CARD_BG))
            .border_1()
            .border_color(rgb(BORDER))
            .p(px(22.))
            .flex()
            .flex_col()
            .gap(px(14.))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(
                        div()
                            .text_xl()
                            .font_weight(FontWeight::BOLD)
                            .text_color(rgb(INK))
                            .child("Connect to KCode"),
                    )
                    .child(
                        div()
                            .text_sm()
                            .text_color(rgb(SLATE))
                            .child(
                                "Discovery only checks whether a server answers. Nothing pairs or connects until you confirm below.",
                            ),
                    ),
            );
        if let Some(origin) = self.model.saved_origin.clone() {
            card = card.child(self.saved_card(cx, &origin));
        }
        if let Some(error) = self.model.shell_error.clone() {
            card = card.child(self.error_banner(cx, &error));
        }
        card = card
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(SLATE))
                    .child("CONNECTION"),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(10.))
                    .child(self.choice_card(cx, Mode::Local, 0))
                    .child(self.choice_card(cx, Mode::Remote, 1))
                    .child(self.choice_card(cx, Mode::Demo, 2)),
            )
            .child(detail);

        div()
            .id("connect-root")
            .size_full()
            .bg(rgb(PAGE_BG))
            .overflow_y_scroll()
            .track_scroll(&self.scroll)
            .child(
                div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .items_center()
                    .px(px(20.))
                    .py(px(20.))
                    .child(card),
            )
    }
}

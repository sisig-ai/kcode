//! Directory sidebar sections for the POC root: the dedicated Suites
//! section (coordinator rows that open their thread, disclosure
//! toggles, nested members with compact peer labels and disabled
//! reasons) and the always-present Maestro folder (its own nested
//! threads, never settled-filtered).
//!
//! Row rendering follows Electron's compact folder variant
//! (`SidebarThreadRow`): 28px lines on a 32px pitch, 22px per
//! nesting depth, one ellipsized 14px title, a 14px provider mark
//! at 60% opacity, and status dots (red failed, amber waiting)
//! before the title. Working titles sweep through
//! `shimmer::title`; the static blue working dot is Electron's
//! reduced-motion cue and its closed-folder aggregate, so open
//! rows carry no dot.
//!
//! Rendering lives here as `PocRoot` inherent methods; all state
//! (the cached raw `Directory`, the shell join, synthetic rows) is
//! owned by `state::ShellState`. Click-smoke/tree-smoke row hooks
//! mirror `thread_row_at`: in smoke modes each row paints a canvas
//! that records its bounds under its scoped key (coordinators and
//! members), `__expand__<suite id>` (disclosure toggles), or its
//! thread id (Maestro and project rows, via `thread_row_at`), and
//! mouse-down listeners record the same id. Disabled linked rows
//! additionally record `clicks::record_disabled` with their short
//! reason.

use super::state::{thread_order, MAESTRO_PROJECT_ID};
use super::{button_base, clicks, PocRoot};
use crate::tree::{self, Member, Suite};
use gpui::{
    div, prelude::*, px, rgb, Context, FontWeight, InteractiveElement, MouseButton, ParentElement,
    Styled,
};
use kcode_composer::Palette;

/// Fold key for the Suites section itself, stored inside the
/// persisted projects fold set under a NUL prefix (outside the
/// legitimate project id space), so one file carries project,
/// nested-thread, and section folds.
pub(super) const SUITES_SECTION_KEY: &str = "\u{0}suites-section";

/// Electron's default sidebar colors (`index.css`: sidebar surface
/// #f7f7f5/#202020, ink #37352f/#e6e6e4, muted #73726e/#9b9b9b,
/// hover #efefed/#2c2c2c, selected #e9e9e7/#313131, border
/// #e9e9e7/#2a2a2a, working sweep muted #787774/#9b9b9b). The
/// shared composer `Palette` keeps its PK-009 values for the rest
/// of the shell; the sidebar alone uses these.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct SideColors {
    pub(super) surface: u32,
    pub(super) ink: u32,
    pub(super) muted: u32,
    pub(super) hover: u32,
    pub(super) selected: u32,
    pub(super) border: u32,
    pub(super) sweep_muted: u32,
    /// Tailwind v4 blue-500 (`bg-info`, both modes): the working dot.
    pub(super) blue: u32,
    /// `bg-error` for a failed row/folder dot: Tailwind v4 red-500,
    /// mixed 90% toward white in dark (`index.css` dark `--error`).
    pub(super) red: u32,
    /// `bg-warning`: Tailwind v4 amber-500 (both modes).
    pub(super) amber: u32,
}

impl SideColors {
    pub(super) fn new(dark: bool) -> Self {
        if dark {
            Self {
                surface: 0x202020,
                ink: 0xe6e6e4,
                muted: 0x9b9b9b,
                hover: 0x2c2c2c,
                selected: 0x313131,
                border: 0x2a2a2a,
                sweep_muted: 0x9b9b9b,
                blue: 0x2b7fff,
                red: 0xfb414a,
                amber: 0xfe9a00,
            }
        } else {
            Self {
                surface: 0xf7f7f5,
                ink: 0x37352f,
                muted: 0x73726e,
                hover: 0xefefed,
                selected: 0xe9e9e7,
                border: 0xe9e9e7,
                sweep_muted: 0x787774,
                blue: 0x2b7fff,
                red: 0xfb2c36,
                amber: 0xfe9a00,
            }
        }
    }
}

/// Blend `fg` over `bg` at `alpha` (1 = `fg`), for Electron's
/// percentage-opacity text steps (secondary label at 70%, ink at
/// 75%) which GPUI colors cannot express directly.
pub(super) fn mix(fg: u32, bg: u32, alpha: f32) -> u32 {
    let t = alpha.clamp(0.0, 1.0);
    let channel = |shift: u32| -> u32 {
        let a = ((fg >> shift) & 0xff) as f32;
        let b = ((bg >> shift) & 0xff) as f32;
        (a * t + b * (1.0 - t)).round() as u32
    };
    (channel(16) << 16) | (channel(8) << 8) | channel(0)
}

/// A 14px outlined folder glyph drawn from two bordered boxes (the
/// tab peeking above the body), stroke-colored like Electron's
/// folder icon. No asset, no emoji.
pub(super) fn folder_glyph(color: u32, surface: u32) -> gpui::Div {
    div()
        .relative()
        .flex_none()
        .w(px(14.))
        .h(px(13.))
        .child(
            div()
                .absolute()
                .top(px(0.))
                .left(px(0.))
                .w(px(6.))
                .h(px(4.))
                .rounded_md()
                .border_1()
                .border_color(rgb(color))
                .bg(rgb(surface)),
        )
        .child(
            div()
                .absolute()
                .top(px(3.))
                .left(px(0.))
                .w(px(14.))
                .h(px(10.))
                .rounded_md()
                .border_1()
                .border_color(rgb(color))
                .bg(rgb(surface)),
        )
}

/// The nesting elbow Electron draws before a nested row's provider
/// mark (CornerDownRight, 14px, icon-muted): a small top-and-left
/// bordered box.
pub(super) fn nested_marker(color: u32) -> gpui::Div {
    div().relative().flex_none().w(px(14.)).h(px(14.)).child(
        div()
            .absolute()
            .top(px(1.))
            .left(px(1.))
            .w(px(8.))
            .h(px(8.))
            .border_l_1()
            .border_t_1()
            .border_color(rgb(color)),
    )
}

/// A suite's 14px mark: a bordered tile carrying the suite title's
/// first letter, standing in for Electron's SuiteMark glyph.
fn suite_mark(title: &str, color: u32) -> gpui::Div {
    let initial = title
        .chars()
        .find(|c| c.is_alphanumeric())
        .map(|c| c.to_uppercase().collect::<String>())
        .unwrap_or_else(|| "?".to_string());
    div()
        .flex_none()
        .w(px(14.))
        .h(px(14.))
        .flex()
        .items_center()
        .justify_center()
        .rounded_md()
        .border_1()
        .border_color(rgb(color))
        .child(div().text_xs().text_color(rgb(color)).child(initial))
}

/// Stable GPUI element id for a suite member row: suite id plus
/// the member's environment and thread ids as a JSON tuple (the
/// same encoding as a linked scoped key, so the id is stable,
/// includes env+thread, and never collides across colon pairs),
/// never a row index.
fn member_element_id(suite_id: &str, member: &Member) -> String {
    let pair = serde_json::to_string(&(member.environment_id.as_str(), member.thread_id.as_str()))
        .unwrap_or_else(|_| format!("{}:{}", member.environment_id, member.thread_id));
    format!("poc-suite-member:{suite_id}:{pair}")
}

impl PocRoot {
    /// True when `key` is a linked-environment scoped key (its
    /// environment is not the connected primary).
    pub(super) fn key_is_linked(&self, key: &str) -> bool {
        tree::linked(key).is_some_and(|(env, _)| env != self.state.primary_env())
    }

    pub(super) fn selected_is_linked(&self) -> bool {
        self.state
            .selected
            .as_deref()
            .is_some_and(|key| self.key_is_linked(key))
    }

    /// Paint-only row-bounds hook for the click/tree smokes. Only
    /// active in smoke modes (`record_rows`); the canvas records the
    /// row's bounds under `id` every frame, plus a disabled receipt
    /// when `disabled_reason` is set.
    pub(super) fn with_row_canvas<E: ParentElement>(
        &self,
        element: E,
        id: &str,
        title: &str,
        disabled_reason: Option<&str>,
    ) -> E {
        if !self.record_rows {
            return element;
        }
        let id = id.to_string();
        let title = title.to_string();
        let reason = disabled_reason.map(str::to_string);
        element.child(
            gpui::canvas(
                move |bounds, _window, _cx| {
                    clicks::record_row(&id, &title, bounds);
                    if let Some(reason) = &reason {
                        clicks::record_disabled(&id, reason);
                    }
                },
                |_bounds, _state, _window, _cx| {},
            )
            .absolute()
            .inset_0(),
        )
    }

    /// The compact trailing Retry for a row whose thread failed to
    /// load: reselecting the thread resubscribes its timeline (the
    /// same action as the center error banner's Retry). The click
    /// never also selects through the row beneath it.
    pub(super) fn row_retry_button(
        &self,
        thread_id: &str,
        colors: SideColors,
        cx: &mut Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        let retry_id = thread_id.to_string();
        div()
            .id(format!("poc-thread-retry:{thread_id}"))
            .flex_none()
            .flex()
            .items_center()
            .h(px(20.))
            .px(px(6.))
            .rounded_md()
            .text_xs()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(colors.red))
            .cursor_pointer()
            .hover(|s| s.bg(rgb(colors.selected)))
            .on_click(cx.listener(move |this, _ev, _window, cx| {
                cx.stop_propagation();
                this.retry_thread_action(&retry_id, cx);
            }))
            .child("Retry")
    }

    fn refresh_directory_action(&mut self, cx: &mut Context<Self>) {
        if self.state.source == Some(super::state::Source::Live) {
            self.state.directory_loading = true;
            self.session.send(crate::session::Command::RefreshDirectory);
        }
        cx.notify();
    }

    /// Members to render for one suite: settled leaves filtered
    /// unless Show settled is on (or the member is selected,
    /// working, waiting, or explicitly offline/unlinked), ordered
    /// newest activity first by shell timestamp, falling back to
    /// the member's `added_at`.
    fn ordered_visible_members(&self, suite: &Suite) -> Vec<Member> {
        let primary = self.state.primary_env();
        let mut rows: Vec<(String, String, Member)> = Vec::new();
        for member in &suite.members {
            let key = tree::scoped(&primary, &member.environment_id, &member.thread_id);
            let thread = self.state.thread_by_id(&key);
            let settled = thread.map_or(member.settled, |t| t.meta.settled);
            let selected = self.state.selected.as_deref() == Some(key.as_str());
            // Only settled leaves hide: parents are never in this
            // list, and a settled member that is waiting, working,
            // selected, or explicitly offline/unlinked (its peer
            // carries a disabled reason) always stays listed.
            let waiting = thread.is_some_and(|t| t.meta.waiting);
            let offline = self.state.linked_disabled_reason(member).is_some();
            if settled
                && !self.show_settled
                && !selected
                && !waiting
                && !offline
                && !thread.is_some_and(|t| t.sidebar_working())
            {
                continue;
            }
            let activity = thread
                .and_then(|t| (!t.updated_at.is_empty()).then(|| t.updated_at.clone()))
                .unwrap_or_else(|| member.added_at.clone());
            rows.push((activity, key, member.clone()));
        }
        rows.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| b.2.added_at.cmp(&a.2.added_at))
                .then_with(|| a.1.cmp(&b.1))
        });
        rows.into_iter().map(|(_, _, member)| member).collect()
    }

    fn member_row(
        &mut self,
        suite: &Suite,
        member: &Member,
        palette: Palette,
        cx: &mut Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        let colors = SideColors::new(palette.dark);
        let primary = self.state.primary_env();
        let key = tree::scoped(&primary, &member.environment_id, &member.thread_id);
        let thread = self.state.thread_by_id(&key).cloned();
        let title = thread
            .as_ref()
            .map_or_else(|| member.title.clone(), |t| t.title.clone());
        let linked_env = tree::linked(&key)
            .filter(|(env, _)| env != &primary)
            .map(|(env, _)| env);
        let reason = self
            .state
            .linked_disabled_reason(member)
            .filter(|_| linked_env.is_some());
        let selected = self.state.selected.as_deref() == Some(key.as_str());
        let working = thread.as_ref().is_some_and(|t| t.sidebar_working());
        let settled = thread.as_ref().map_or(member.settled, |t| t.meta.settled);
        let waiting = thread.as_ref().is_some_and(|t| t.meta.waiting);
        let failed = thread.as_ref().is_some_and(|t| t.meta.failed);
        let provider_id = thread
            .as_ref()
            .and_then(|t| t.meta.driver.clone().or_else(|| t.meta.provider.clone()))
            .filter(|p| !p.trim().is_empty());
        let has_error = reason.is_none() && self.thread_errors.contains_key(&key);
        // Settled leaves recede to the secondary label at 70%;
        // the row's hover restores the ink (the static title
        // inherits the row color). Disabled rows sit at the
        // muted label.
        let receding = settled && !selected && reason.is_none();
        let title_color = if reason.is_some() {
            colors.muted
        } else if receding {
            mix(colors.muted, colors.surface, 0.7)
        } else {
            colors.ink
        };
        let click_key = key.clone();
        let mouse_key = key.clone();
        // Stable GPUI identity from suite id + member environment
        // + member thread id (the components of the scoped key
        // the click hooks record), so reordering or settled-filter
        // changes never rebind row state. Suite members sit 8px
        // from the row edge with no nesting elbow (Electron's
        // suite-member row).
        let mut row = div()
            .id(member_element_id(&suite.id, member))
            .relative()
            .flex_none()
            .h(px(28.))
            .ml(px(22.))
            .px(px(8.))
            .flex()
            .items_center()
            .gap(px(6.))
            .rounded_md()
            .text_sm()
            .text_color(rgb(title_color))
            .font_weight(if receding {
                FontWeight::NORMAL
            } else {
                FontWeight::MEDIUM
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, _window, _cx| {
                    if this.record_rows {
                        clicks::record_mouse_down(&mouse_key);
                    }
                }),
            );
        if reason.is_some() {
            // Disabled: no cursor, no open. The reason and the
            // compact peer label trail the title instead.
        } else {
            row = row
                .cursor_pointer()
                .on_click(cx.listener(move |this, _ev, window, cx| {
                    this.select_thread_by_id(&click_key, window, cx);
                }));
            row = if selected {
                let mut row = row.bg(rgb(colors.selected)).font_weight(FontWeight::MEDIUM);
                if !palette.dark {
                    row =
                        row.border_1()
                            .border_color(rgb(mix(colors.border, colors.selected, 0.7)));
                }
                row
            } else if receding {
                row.hover(|s| s.bg(rgb(colors.hover)).text_color(rgb(colors.ink)))
            } else {
                row.hover(|s| s.bg(rgb(colors.hover)))
            };
        }
        if let Some(provider_id) = &provider_id {
            // marks::icon carries its own 60% opacity; do not dim twice.
            row = row.child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .child(super::marks::icon(provider_id, palette.dark)),
            );
        }
        if failed {
            row = row.child(
                div()
                    .flex_none()
                    .w(px(6.))
                    .h(px(6.))
                    .rounded_full()
                    .bg(rgb(colors.red)),
            );
        } else if waiting && reason.is_none() {
            row = row.child(
                div()
                    .flex_none()
                    .w(px(6.))
                    .h(px(6.))
                    .rounded_full()
                    .bg(rgb(colors.amber)),
            );
        }
        // The title keeps at least 48px beside the trailing cues;
        // the wrapper floors it while the shimmer element itself
        // ellipsizes inside.
        row = row.child(
            div()
                .flex()
                .flex_1()
                .min_w(px(48.))
                .child(super::shimmer::title(
                    title.clone(),
                    colors.ink,
                    colors.sweep_muted,
                    working && reason.is_none(),
                    &self.shimmer,
                    cx,
                )),
        );
        if let Some(env) = &linked_env {
            let label = self.state.peer_for(env).map_or_else(
                || "Remote".to_string(),
                |peer| {
                    if peer.label.trim().is_empty() {
                        "Remote".to_string()
                    } else {
                        peer.label.clone()
                    }
                },
            );
            // Clamp the peer label tighter when a reason or an
            // error/retry also trails the title, so the title's
            // 48px floor always fits the 256px sidebar.
            let env_max = if reason.is_some() || has_error {
                56.
            } else {
                104.
            };
            row = row.child(
                div()
                    .flex_none()
                    .max_w(px(env_max))
                    .min_w(px(0.))
                    .truncate()
                    .text_xs()
                    .text_color(rgb(colors.muted))
                    .child(label),
            );
        }
        if has_error {
            row = row
                .child(
                    div()
                        .flex_none()
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(colors.red))
                        .child("Error"),
                )
                .child(self.row_retry_button(&key, colors, cx));
        }
        if let Some(reason) = reason {
            row = row.child(
                div()
                    .flex_none()
                    .min_w(px(0.))
                    .max_w(px(96.))
                    .truncate()
                    .text_xs()
                    .text_color(rgb(colors.muted))
                    .child(reason.to_string()),
            );
        }
        self.with_row_canvas(row, &key, &title, reason)
    }

    fn suite_block(
        &mut self,
        suite: &Suite,
        palette: Palette,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let colors = SideColors::new(palette.dark);
        let expanded = self.state.suite_expanded(&suite.id);
        let chevron = if expanded { "▾" } else { "▸" };
        let expand_record_id = format!("__expand__{}", suite.id);
        let toggle_record = expand_record_id.clone();
        let toggle_suite = suite.id.clone();
        let toggle = div()
            .id(format!("poc-suite-toggle:{}", suite.id))
            .relative()
            .flex_none()
            .w(px(20.))
            .h(px(28.))
            .flex()
            .items_center()
            .justify_center()
            .rounded_md()
            .cursor_pointer()
            .hover(|s| s.bg(rgb(colors.hover)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, _window, _cx| {
                    if this.record_rows {
                        clicks::record_mouse_down(&toggle_record);
                    }
                }),
            )
            .on_click(cx.listener(move |this, _ev, _window, cx| {
                cx.stop_propagation();
                this.state.toggle_suite(&toggle_suite);
                this.save_folds();
                cx.notify();
            }))
            .child(
                div()
                    .text_sm()
                    .text_color(rgb(colors.muted))
                    .child(chevron.to_string()),
            );
        let toggle = self.with_row_canvas(toggle, &expand_record_id, &suite.title, None);

        // Coordinator row (the parent): always rendered, never
        // settled-filtered, and opens the coordinator thread. The
        // disclosure toggle above is separate from opening it.
        let primary = self.state.primary_env();
        let coord_key = tree::scoped(&primary, &primary, &suite.coordinator_thread_id);
        let coord_thread = self.state.thread_by_id(&coord_key).cloned();
        let coord_title = coord_thread
            .as_ref()
            .map_or_else(|| suite.title.clone(), |t| t.title.clone());
        let coord_enabled = !suite.coordinator_thread_id.is_empty();
        let coord_selected = self.state.selected.as_deref() == Some(coord_key.as_str());
        let coord_working = coord_thread.as_ref().is_some_and(|t| t.sidebar_working());
        let coord_click = coord_key.clone();
        let coord_mouse = coord_key.clone();
        let mut coord = div()
            .id(format!(
                "poc-suite-coordinator:{}:{}",
                suite.id, suite.coordinator_thread_id
            ))
            .relative()
            .flex_1()
            .min_w(px(0.))
            .h(px(28.))
            .flex()
            .items_center()
            .gap(px(8.))
            .px(px(4.))
            .rounded_md()
            .text_sm()
            .font_weight(FontWeight::MEDIUM)
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, _window, _cx| {
                    if this.record_rows {
                        clicks::record_mouse_down(&coord_mouse);
                    }
                }),
            );
        if coord_enabled {
            coord = coord
                .cursor_pointer()
                .text_color(rgb(colors.ink))
                .on_click(cx.listener(move |this, _ev, window, cx| {
                    this.select_thread_by_id(&coord_click, window, cx);
                }));
            coord = if coord_selected {
                let mut coord = coord.bg(rgb(colors.selected));
                if !palette.dark {
                    coord = coord.border_1().border_color(rgb(mix(
                        colors.border,
                        colors.selected,
                        0.7,
                    )));
                }
                coord
            } else {
                coord.hover(|s| s.bg(rgb(colors.hover)))
            };
        } else {
            coord = coord.text_color(rgb(colors.muted));
        }
        coord = coord
            .child(suite_mark(&suite.title, colors.muted))
            .child(super::shimmer::title(
                coord_title.clone(),
                colors.ink,
                colors.sweep_muted,
                coord_working,
                &self.shimmer,
                cx,
            ));
        let coord = if coord_enabled {
            self.with_row_canvas(coord, &coord_key, &coord_title, None)
        } else {
            coord
        };

        // A collapsed suite holding the open thread highlights its
        // header row, like Electron's SuiteRow active state, so
        // the selection stays findable while members are hidden.
        let contains_selected = !expanded
            && self.state.selected.as_deref().is_some_and(|selected| {
                suite.members.iter().any(|member| {
                    tree::scoped(&primary, &member.environment_id, &member.thread_id) == selected
                })
            });
        let mut suite_header = div()
            .flex_none()
            .flex()
            .items_center()
            .gap_1()
            .h(px(32.))
            .px(px(4.))
            .rounded_md()
            .child(toggle)
            .child(coord);
        if contains_selected {
            suite_header = suite_header.bg(rgb(colors.selected));
            if !palette.dark {
                suite_header = suite_header.border_1().border_color(rgb(mix(
                    colors.border,
                    colors.selected,
                    0.7,
                )));
            }
        }
        let mut block = div().flex().flex_col().gap_1().child(suite_header);
        if expanded {
            let members = self.ordered_visible_members(suite);
            if suite.members.is_empty() {
                block = block.child(
                    div()
                        .ml(px(22.))
                        .px(px(8.))
                        .py(px(2.))
                        .text_xs()
                        .text_color(rgb(colors.muted))
                        .child("No threads yet"),
                );
            } else if members.is_empty() {
                block = block.child(
                    div()
                        .ml(px(22.))
                        .px(px(8.))
                        .py(px(2.))
                        .text_xs()
                        .text_color(rgb(colors.muted))
                        .child("No active threads"),
                );
            } else {
                for member in &members {
                    block = block.child(self.member_row(suite, member, palette, cx));
                }
            }
        }
        block
    }

    pub(super) fn render_suites_section(
        &mut self,
        palette: Palette,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let colors = SideColors::new(palette.dark);
        let section_collapsed = self.state.collapsed.contains(SUITES_SECTION_KEY);
        let chevron = if section_collapsed { "▸" } else { "▾" };
        let mut section = div().flex().flex_col().gap_1().pb(px(8.)).pt(px(12.));
        // Section label (12px medium, inset): the chevron and label
        // toggle the whole section; the fold persists per server.
        let header_toggle = div()
            .id("poc-suites-section-toggle")
            .flex_1()
            .min_w(px(0.))
            .flex()
            .items_center()
            .gap_1()
            .h(px(28.))
            .cursor_pointer()
            .on_click(cx.listener(|this, _ev, _window, cx| {
                this.state.toggle_collapsed(SUITES_SECTION_KEY);
                this.save_folds();
                cx.notify();
            }))
            .child(
                div()
                    .flex_none()
                    .w(px(20.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(colors.muted))
                            .child(chevron.to_string()),
                    ),
            )
            .child(
                div()
                    .min_w(px(0.))
                    .truncate()
                    .text_xs()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(colors.muted))
                    .child("Suites"),
            );
        let mut header = div()
            .flex_none()
            .flex()
            .items_center()
            .gap_1()
            .h(px(28.))
            .px(px(4.))
            .child(header_toggle);
        if self.state.directory_loading {
            header = header.child(
                div()
                    .flex_none()
                    .text_xs()
                    .text_color(rgb(colors.muted))
                    .child("Loading…"),
            );
        } else {
            header = header.child(
                button_base(if self.state.directory.is_none() {
                    "poc-suites-retry"
                } else {
                    "poc-suites-refresh"
                })
                .flex_none()
                .h(px(22.))
                .text_xs()
                .font_weight(FontWeight::MEDIUM)
                .text_color(rgb(colors.muted))
                .hover(|s| s.bg(rgb(colors.selected)).text_color(rgb(colors.ink)))
                .on_click(cx.listener(|this, _ev, _window, cx| {
                    cx.stop_propagation();
                    this.refresh_directory_action(cx);
                }))
                .child(if self.state.directory.is_none() {
                    "Retry"
                } else {
                    "Refresh"
                }),
            );
        }
        let header = self.with_row_canvas(header, "__suites-section__", "Suites", None);
        section = section.child(header);
        match self.state.directory.clone() {
            None => {
                section = section.child(
                    div()
                        .px(px(12.))
                        .py(px(2.))
                        .text_xs()
                        .text_color(rgb(colors.muted))
                        .child("Suites unavailable."),
                );
            }
            Some(directory) => {
                if !section_collapsed {
                    if directory.suites.is_empty() {
                        section = section.child(
                            div()
                                .px(px(12.))
                                .py(px(2.))
                                .text_xs()
                                .text_color(rgb(colors.muted))
                                .child("No suites yet."),
                        );
                    }
                    for suite in &directory.suites {
                        section = section.child(self.suite_block(suite, palette, cx));
                    }
                }
            }
        }
        section
    }

    /// The Maestro section: a dedicated folder visible right after
    /// Suites, holding every real thread in the `maestro` project
    /// through the same nesting rows as the project folders.
    /// Maestro threads are never settled-filtered, and the folder
    /// fold persists per server like any project fold.
    pub(super) fn render_maestro_section(
        &mut self,
        palette: Palette,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let colors = SideColors::new(palette.dark);
        let threads: Vec<crate::session::Thread> = self
            .state
            .threads
            .iter()
            .filter(|t| t.project_id == MAESTRO_PROJECT_ID)
            .cloned()
            .collect();
        let mut threads = threads;
        threads.sort_by(thread_order);
        let collapsed = self.state.collapsed.contains(MAESTRO_PROJECT_ID);
        let chevron = if collapsed { "▸" } else { "▾" };
        // Closed-folder aggregate dot: the most urgent hidden
        // state (attention, then failed, then working).
        let dot_color = if threads.iter().any(|t| t.meta.waiting) {
            Some(colors.amber)
        } else if threads.iter().any(|t| t.meta.failed) {
            Some(colors.red)
        } else if threads.iter().any(|t| t.sidebar_working()) {
            Some(colors.blue)
        } else {
            None
        };
        let count = threads.len();
        let mut header = div()
            .id(format!("poc-folder:{MAESTRO_PROJECT_ID}"))
            .relative()
            .flex_none()
            .flex()
            .items_center()
            .h(px(32.))
            .px(px(4.))
            .rounded_md()
            .cursor_pointer()
            .hover(|s| s.bg(rgb(colors.hover)))
            .on_click(cx.listener(|this, _ev, _window, cx| {
                cx.stop_propagation();
                this.state.toggle_collapsed(MAESTRO_PROJECT_ID);
                this.save_folds();
                cx.notify();
            }))
            .child(
                div()
                    .flex_none()
                    .w(px(20.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        div()
                            .text_sm()
                            .text_color(rgb(colors.muted))
                            .child(chevron.to_string()),
                    ),
            )
            .child(folder_glyph(colors.muted, colors.surface))
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.))
                    .truncate()
                    .text_sm()
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(colors.ink))
                    .child("Maestro"),
            );
        if collapsed {
            if let Some(dot) = dot_color {
                header = header.child(
                    div()
                        .flex_none()
                        .w(px(6.))
                        .h(px(6.))
                        .rounded_full()
                        .bg(rgb(dot)),
                );
            }
            if count > 0 {
                header = header.child(
                    div()
                        .flex_none()
                        .text_xs()
                        .text_color(rgb(colors.muted))
                        .child(count.to_string()),
                );
            }
        }
        let header = self.with_row_canvas(
            header,
            &format!("__folder__{MAESTRO_PROJECT_ID}"),
            "Maestro",
            None,
        );
        let mut section = div()
            .flex()
            .flex_col()
            .gap_1()
            .pb(px(8.))
            .pt(px(12.))
            .child(header);
        if collapsed {
            return section;
        }
        if threads.is_empty() {
            section = section.child(
                div()
                    .px(px(12.))
                    .py(px(2.))
                    .text_xs()
                    .text_color(rgb(colors.muted))
                    .child("No Maestro threads"),
            );
        } else {
            let rows = super::nesting::rows(
                &threads,
                &self.state.collapsed,
                true,
                self.state.selected.as_deref(),
            );
            let selected = self.state.selected.clone();
            for row in &rows {
                let is_selected = selected.as_deref() == Some(row.thread.id.as_str());
                section = section.child(self.thread_row_at(row, is_selected, palette, cx));
            }
        }
        section
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(env: &str, thread: &str) -> Member {
        Member {
            environment_id: env.to_string(),
            thread_id: thread.to_string(),
            title: "T".to_string(),
            settled: false,
            added_at: String::new(),
        }
    }

    #[test]
    fn member_element_id_is_stable_and_carries_env_and_thread() {
        let remote = member("env-b", "thread:with:colons");
        let id = member_element_id("suite-1", &remote);
        assert_eq!(
            id,
            "poc-suite-member:suite-1:[\"env-b\",\"thread:with:colons\"]"
        );
        // Same thread id on another environment is a different row.
        assert_ne!(
            id,
            member_element_id("suite-1", &member("env-c", "thread:with:colons"))
        );
        // Same member in another suite is a different row too.
        assert_ne!(id, member_element_id("suite-2", &remote));
        // Colon pairs that would collide under any split scheme
        // (env "a:b" + thread "c" vs env "a" + thread "b:c") stay
        // distinct as opaque id strings.
        assert_ne!(
            member_element_id("s", &member("a:b", "c")),
            member_element_id("s", &member("a", "b:c"))
        );
    }

    #[test]
    fn side_colors_match_electron_sidebar_defaults() {
        let light = SideColors::new(false);
        assert_eq!(light.surface, 0xf7f7f5);
        assert_eq!(light.ink, 0x37352f);
        assert_eq!(light.muted, 0x73726e);
        assert_eq!(light.hover, 0xefefed);
        assert_eq!(light.selected, 0xe9e9e7);
        assert_eq!(light.border, 0xe9e9e7);
        assert_eq!(light.sweep_muted, 0x787774);
        // Tailwind v4 500 shades (`index.css` --info/--warning/--error).
        assert_eq!(light.blue, 0x2b7fff);
        assert_eq!(light.red, 0xfb2c36);
        assert_eq!(light.amber, 0xfe9a00);
        let dark = SideColors::new(true);
        assert_eq!(dark.surface, 0x202020);
        assert_eq!(dark.ink, 0xe6e6e4);
        assert_eq!(dark.muted, 0x9b9b9b);
        assert_eq!(dark.hover, 0x2c2c2c);
        assert_eq!(dark.selected, 0x313131);
        assert_eq!(dark.border, 0x2a2a2a);
        assert_eq!(dark.sweep_muted, 0x9b9b9b);
        // Blue/amber keep their 500 shades in dark; red is the dark
        // --error (red-500 mixed 90% toward white).
        assert_eq!(dark.blue, 0x2b7fff);
        assert_eq!(dark.red, 0xfb414a);
        assert_eq!(dark.amber, 0xfe9a00);
    }

    #[test]
    fn mix_blends_between_endpoints() {
        assert_eq!(mix(0x37352f, 0xf7f7f5, 1.0), 0x37352f);
        assert_eq!(mix(0x37352f, 0xf7f7f5, 0.0), 0xf7f7f5);
        assert_eq!(mix(0x000000, 0xffffff, 0.5), 0x808080);
        // Out-of-range alphas clamp instead of wrapping channels.
        assert_eq!(mix(0x112233, 0xffffff, 2.0), 0x112233);
        assert_eq!(mix(0x112233, 0xffffff, -1.0), 0xffffff);
    }

    #[test]
    fn suites_section_key_is_namespaced_outside_project_ids() {
        assert!(SUITES_SECTION_KEY.starts_with('\u{0}'));
        assert_ne!(SUITES_SECTION_KEY, MAESTRO_PROJECT_ID);
    }
}

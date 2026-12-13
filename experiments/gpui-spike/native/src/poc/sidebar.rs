//! Directory sidebar sections for the POC root: the dedicated Suites
//! section (coordinator rows that open their thread, disclosure
//! toggles, nested members with remote badges and disabled reasons)
//! and the always-present Maestro section.
//!
//! Rendering lives here as `PocRoot` inherent methods; all state
//! (the cached raw `Directory`, the shell join, synthetic rows) is
//! owned by `state::ShellState`. Click-smoke/tree-smoke row hooks
//! mirror `thread_row`: in smoke modes each row paints a canvas
//! that records its bounds under its scoped key (coordinators and
//! members), `__expand__<suite id>` (disclosure toggles), or its
//! thread id (Maestro rows, via `thread_row`), and mouse-down
//! listeners record the same id. Disabled linked rows additionally
//! record `clicks::record_disabled` with their short reason.

use super::state::{thread_order, MAESTRO_PROJECT_ID};
use super::{button_base, clicks, PocRoot};
use crate::tree::{self, Member, Suite};
use gpui::{
    div, prelude::*, px, rgb, Context, FontWeight, InteractiveElement, MouseButton, ParentElement,
    Styled,
};
use kcode_composer::Palette;

/// The exact read-only notice shown for linked threads. The state
/// owner and the composer block share this one string.
pub(super) const LINKED_READONLY_NOTICE: &str =
    "Read-only in Iteration 2a (linked sends coming in 2b)";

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
                && !self.state.is_working(&key)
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
        let primary = self.state.primary_env();
        let key = tree::scoped(&primary, &member.environment_id, &member.thread_id);
        let title = self
            .state
            .thread_by_id(&key)
            .map_or_else(|| member.title.clone(), |t| t.title.clone());
        let linked_env = tree::linked(&key)
            .filter(|(env, _)| env != &primary)
            .map(|(env, _)| env);
        let reason = self
            .state
            .linked_disabled_reason(member)
            .filter(|_| linked_env.is_some());
        let selected = self.state.selected.as_deref() == Some(key.as_str());
        let click_key = key.clone();
        let mouse_key = key.clone();
        // Stable GPUI identity from suite id + member environment
        // + member thread id (the components of the scoped key
        // the click hooks record), so reordering or settled-filter
        // changes never rebind row state.
        let mut row = div()
            .id(member_element_id(&suite.id, member))
            .relative()
            .flex_none()
            .h(px(30.))
            .ml(px(20.))
            .px(px(6.))
            .flex()
            .items_center()
            .gap_2()
            .rounded_md()
            .text_sm()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, _window, _cx| {
                    if this.record_rows {
                        clicks::record_mouse_down(&mouse_key);
                    }
                }),
            );
        if reason.is_some() {
            row = row.text_color(rgb(palette.slate));
        } else {
            row = row
                .cursor_pointer()
                .text_color(rgb(palette.navy))
                .on_click(cx.listener(move |this, _ev, window, cx| {
                    this.select_thread_by_id(&click_key, window, cx);
                }));
            row = if selected {
                row.bg(rgb(palette.indigo_tint))
                    .font_weight(FontWeight::SEMIBOLD)
            } else {
                row.hover(|s| s.bg(rgb(palette.hover_bg)))
            };
        }
        row = row.child(div().flex_1().min_w(px(0.)).truncate().child(title.clone()));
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
            row = row.child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .max_w(px(104.))
                    .h(px(18.))
                    .px(px(6.))
                    .rounded_full()
                    .bg(rgb(palette.indigo_tint))
                    .border_1()
                    .border_color(rgb(palette.indigo))
                    .child(
                        div()
                            .min_w(px(0.))
                            .truncate()
                            .text_xs()
                            .text_color(rgb(palette.indigo))
                            .child(label),
                    ),
            );
        }
        if let Some(reason) = reason {
            row = row.child(
                div()
                    .flex_none()
                    .text_xs()
                    .text_color(rgb(palette.slate))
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
        let expanded = self.state.suite_expanded(&suite.id);
        let chevron = if expanded { "▾" } else { "▸" };
        let expand_record_id = format!("__expand__{}", suite.id);
        let toggle_record = expand_record_id.clone();
        let toggle_suite = suite.id.clone();
        let toggle = div()
            .id(format!("poc-suite-toggle:{}", suite.id))
            .relative()
            .flex_none()
            .w(px(22.))
            .h(px(26.))
            .flex()
            .items_center()
            .justify_center()
            .rounded_md()
            .cursor_pointer()
            .hover(|s| s.bg(rgb(palette.hover_bg)))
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
                cx.notify();
            }))
            .child(
                div()
                    .text_xs()
                    .text_color(rgb(palette.slate))
                    .child(chevron.to_string()),
            );
        let toggle = self.with_row_canvas(toggle, &expand_record_id, &suite.title, None);

        // Coordinator row (the parent): always rendered, never
        // settled-filtered, and opens the coordinator thread.
        let primary = self.state.primary_env();
        let coord_key = tree::scoped(&primary, &primary, &suite.coordinator_thread_id);
        let coord_title = self
            .state
            .thread_by_id(&coord_key)
            .map_or_else(|| suite.title.clone(), |t| t.title.clone());
        let coord_enabled = !suite.coordinator_thread_id.is_empty();
        let coord_selected = self.state.selected.as_deref() == Some(coord_key.as_str());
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
            .h(px(26.))
            .flex()
            .items_center()
            .px(px(4.))
            .rounded_md()
            .text_sm()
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
                .text_color(rgb(palette.navy))
                .on_click(cx.listener(move |this, _ev, window, cx| {
                    this.select_thread_by_id(&coord_click, window, cx);
                }));
            coord = if coord_selected {
                coord
                    .bg(rgb(palette.indigo_tint))
                    .font_weight(FontWeight::SEMIBOLD)
            } else {
                coord.hover(|s| s.bg(rgb(palette.hover_bg)))
            };
        } else {
            coord = coord.text_color(rgb(palette.slate));
        }
        coord = coord.child(
            div()
                .flex_1()
                .min_w(px(0.))
                .truncate()
                .child(coord_title.clone()),
        );
        let coord = if coord_enabled {
            self.with_row_canvas(coord, &coord_key, &coord_title, None)
        } else {
            coord
        };

        let mut block = div().flex().flex_col().gap_1().child(
            div()
                .flex_none()
                .flex()
                .items_center()
                .gap_1()
                .h(px(28.))
                .px(px(2.))
                .child(toggle)
                .child(coord),
        );
        if expanded {
            let members = self.ordered_visible_members(suite);
            if suite.members.is_empty() {
                block = block.child(
                    div()
                        .ml(px(20.))
                        .px(px(6.))
                        .py(px(2.))
                        .text_xs()
                        .text_color(rgb(palette.slate))
                        .child("No threads yet"),
                );
            } else if members.is_empty() {
                block = block.child(
                    div()
                        .ml(px(20.))
                        .px(px(6.))
                        .py(px(2.))
                        .text_xs()
                        .text_color(rgb(palette.slate))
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
        let mut section = div()
            .flex()
            .flex_col()
            .gap_1()
            .pb(px(8.))
            .border_b_1()
            .border_color(rgb(palette.border));
        let header_label = if self.state.directory_loading {
            "Loading suites…"
        } else {
            "SUITES"
        };
        let mut header = div()
            .flex_none()
            .flex()
            .items_center()
            .justify_between()
            .px(px(6.))
            .h(px(26.))
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(palette.slate))
                    .child(header_label.to_string()),
            );
        header = header.child(
            button_base(if self.state.directory.is_none() {
                "poc-suites-retry"
            } else {
                "poc-suites-refresh"
            })
            .h(px(22.))
            .text_xs()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgb(palette.indigo))
            .hover(|s| s.bg(rgb(palette.indigo_tint)))
            .on_click(cx.listener(|this, _ev, _window, cx| {
                this.refresh_directory_action(cx);
            }))
            .child(if self.state.directory.is_none() {
                "Retry"
            } else {
                "Refresh"
            }),
        );
        section = section.child(header);
        match self.state.directory.clone() {
            None => {
                section = section.child(
                    div()
                        .px(px(6.))
                        .py(px(2.))
                        .text_xs()
                        .text_color(rgb(palette.slate))
                        .child("Suites unavailable."),
                );
            }
            Some(directory) => {
                if directory.suites.is_empty() {
                    section = section.child(
                        div()
                            .px(px(6.))
                            .py(px(2.))
                            .text_xs()
                            .text_color(rgb(palette.slate))
                            .child("No suites yet."),
                    );
                }
                for suite in &directory.suites {
                    section = section.child(self.suite_block(suite, palette, cx));
                }
            }
        }
        section
    }

    /// The Maestro section: every real thread in the `maestro`
    /// project, settled ones included, with a disabled empty state
    /// when the project has none yet.
    pub(super) fn render_maestro_section(
        &mut self,
        palette: Palette,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let mut threads: Vec<crate::session::Thread> = self
            .state
            .threads
            .iter()
            .filter(|t| t.project_id == MAESTRO_PROJECT_ID)
            .cloned()
            .collect();
        threads.sort_by(thread_order);
        let selected = self.state.selected.clone();
        let mut section = div()
            .flex()
            .flex_col()
            .gap_1()
            .pb(px(8.))
            .border_b_1()
            .border_color(rgb(palette.border))
            .child(
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px(px(6.))
                    .h(px(26.))
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(palette.slate))
                            .child("MAESTRO"),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(palette.slate))
                            .child(threads.len().to_string()),
                    ),
            );
        if threads.is_empty() {
            section = section.child(
                div()
                    .px(px(6.))
                    .py(px(2.))
                    .text_sm()
                    .text_color(rgb(palette.slate))
                    .child("No Maestro threads"),
            );
        } else {
            for thread in &threads {
                let is_selected = selected.as_deref() == Some(thread.id.as_str());
                section = section.child(self.thread_row(thread, is_selected, palette, cx));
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
}

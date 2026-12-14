//! PK-012 controls for the POC root: pending approval / user-input
//! requests plus provider/model/effort/runtime/interaction pickers and
//! the new-thread confirmation sheet.
//!
//! Integration (for the poc.rs owner and the harness):
//!
//! - `poc.rs` registers `mod controls` + `mod actions`, stores
//!   `controls: controls::Controls::default()` and `actions_smoke`, and
//!   resets `controls` to `Default::default()` at server change /
//!   disconnect. The session drain forwards `Event::Catalog` to
//!   [`PocRoot::controls_catalog`], `Event::Requests` to
//!   [`PocRoot::controls_requests`], `Event::Response` to
//!   [`PocRoot::controls_response`], and `Event::Policy` to
//!   [`PocRoot::controls_policy`]. `render_pending_rows` renders the
//!   selected thread's request cards as the sticky trailing rows of
//!   the timeline area (immediately after the scrollable transcript,
//!   before the composer); `render_controls` renders only the
//!   pickers and the new-thread sheet above the composer (also with
//!   no selection, for the new sheet). A request card renders in
//!   exactly one of those two places — never both — and only for
//!   its exact scoped key, so a card can never appear on the wrong
//!   thread.
//! - Sends go through `controls_choice(key)`: poc.rs replaces the live
//!   `Command::Send` with `Command::SendWith { choice }` and new-thread
//!   creation with `controls_new(project)`; the sheet's confirm calls
//!   poc.rs's `confirm_new(project_id, controls_choice(""), cx)`, which
//!   sends `Command::CreateWith`. Respond sends `Command::Respond`
//!   directly from here.
//! - `Event::Uncertain` has no controls method in the contract: poc.rs
//!   surfaces it (visible, no retry affordance) outside this module.
//! - Every key is the exact `tree::scoped` key (local plain, linked
//!   NUL tuple); `""` is the primary project/new context. State is
//!   strictly per key and per request id. Linked keys are fully
//!   interactive here (approvals, user input, pickers): the session
//!   actor routes catalog/respond/send for the scoped key over its
//!   verified direct client, so controls never special-case them.
//!   Secret pending requests must already be excluded by the session
//!   requests decoder, whose `Request` shape carries no kind to
//!   re-check against.
//! - Probes (real clicks only, gated by `actions_smoke`): `approve`,
//!   `deny`, `answer-{question}-{option}`, `submit-input`, `provider`,
//!   `model`, `effort`, `runtime`, `interaction`, `{kind}-{index}` for
//!   open-menu options, `create`, `dismiss-new`. Bounds are recorded
//!   from a paint canvas and presses from a real `on_mouse_down`
//!   listener, mirroring `clicks.rs`.
//! - Menus expand inline in the layout flow (no absolute overlay), so
//!   options stay clickable at the painted center; the open-menu
//!   rows and the questions region are height-bounded scroll areas
//!   (176px / 128px) so very large catalogs or multi-question cards
//!   cannot push the composer offscreen at 820×560 (the submit row
//!   sits outside the questions scroll, inside the card). The
//!   pending strip itself is also height-bounded (256px scroll), so
//!   the transcript above keeps a usable viewport. A fixture-size
//!   card (devReplay provider, bench-stream model, one question)
//!   fits the strip bound outright, submit row included; taller
//!   content (long detail text, several cards) scrolls inside the
//!   strip, and its submit row is then reached by strip-scrolling,
//!   not visible at the top. The strip's one scroll handle is
//!   reset to the top whenever the shown scoped key or request
//!   ids change, so a new prompt never opens mid-scroll;
//!   re-renders of the same strip keep the offset, so long prompts
//!   stay scrollable without snapping back. Empty/offline catalogs
//!   render the current (or thread metadata) values as disabled
//!   labels instead of menus.
//! - Free text uses one dedicated `kcode_composer::Composer` per
//!   (key, request, question). Its Return re-stores the draft instead
//!   of submitting; `submit-input` sends the whole answer.
//! - The new-thread sheet takes keyboard focus on click (Enter
//!   confirms, Escape dismisses); `controls_new` has no `Window`, so
//!   poc.rs cannot focus it at open time through this contract. The
//!   sheet remembers the selection at open time: changing the
//!   selected conversation makes it stale, and the next render (or a
//!   confirm racing the change) drops it instead of creating in the
//!   sheet's project under a different conversation.
//! - Harness hooks for actions.rs (read-only, never mutate state):
//!   `action_index(kind, wire_value)` → 0-based option index in the
//!   active picker's list (sheet key `""` while open, else selected
//!   thread); `action_pending()` → `Some(("approval" | "input", busy))`
//!   for the rendered request, else `None`.
//!
//! UI sequence the harness drives (window steps):
//!
//! 1. Linked thread selected: identical cards and pickers as local
//!    (the scoped linked key is the state key; the actor routes the
//!    catalog and commands over the verified peer client).
//! 2. Local thread, approval request: title+detail card above the
//!    composer with `approve` / `deny`. First click marks pending
//!    synchronously (`action_pending` busy=true, label "Sending…");
//!    `Event::Response` error re-enables (retry), success removes.
//! 3. Local thread, question request: per-question prompt, option
//!    chips `answer-{q}-{o}` showing labels and submitting values
//!    (single-select replaces, multi-select toggles; picking an
//!    option clears the question's custom draft and vice versa),
//!    a dedicated free-text Composer per question only where the
//!    wire allows custom answers (seeded from `initialAnswer`),
//!    then `submit-input` (disabled until every question's
//!    `required`/`minSelections` rules are met; edits freeze while
//!    the submit is pending).
//!    Another client resolving sends `Event::Responses` without it
//!    (pruned) or `Event::Response(None)` (removed).
//! 4. `+New` in a project: `controls_new` opens the sheet (project
//!    context line, pickers for `""`, `dismiss-new` Cancel, `create`
//!    confirm, Enter/Escape once clicked). Confirm calls poc.rs
//!    `confirm_new(project, controls_choice(""), cx)` with the
//!    sheet's own project id. The displayed provider/model default
//!    to the first picker-ready provider and its first model, and an
//!    untouched sheet still sends that displayed ready selection
//!    explicitly, so what was shown is what gets created. Runtime
//!    options follow the displayed provider (managed-policy ceiling
//!    and provider-supported modes via
//!    `catalog::allowed_runtime_modes`); an untouched runtime sends
//!    no mode edit, so the server/project default applies.
//! 5. Multi-turn on the created thread: session emits its catalog on
//!    select; picking interaction `plan` / an allowed runtime sets
//!    only that edit, so the next `SendWith` carries just it
//!    (next-turn rule). A thread with a runtime but without
//!    handoff support is locked to its exact runtime instance
//!    (Electron `getStartedThreadModelChangeBlockReason`): only
//!    that instance's models/efforts stay selectable. A merely
//!    started thread (no runtime) keeps the driver-level lock
//!    (`deriveLockedProvider`): same-driver instances stay
//!    selectable, other drivers need a handoff-capable thread.
//!    With no catalog (unavailable or demo)
//!    every picker is a read-only current label and no stale
//!    model/mode edit is ever dispatched.

use super::actions;
use super::state::Source;
use super::PocRoot;
use crate::session::catalog::{self, Catalog, Choice, Model, Provider};
use crate::session::requests::{Answer, Question, Request};
use crate::session::Command;
use gpui::{
    div, prelude::*, px, rgb, Context, Entity, FocusHandle, FontWeight, InteractiveElement,
    KeyDownEvent, MouseButton, ParentElement, Role, ScrollHandle, StatefulInteractiveElement,
    Styled, Subscription,
};
use kcode_composer::{Composer, ComposerEvent, Palette};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// Label shown when no runtime is current or picked. A new
/// thread's server default is `approval-required` — never label
/// `full-access` (the widest mode) as the default.
const DEFAULT_RUNTIME: &str = "approval-required";
const DEFAULT_INTERACTION: &str = "default";
/// Height bound for an open picker's rows: fixture menus
/// (devReplay, bench-stream, runtime modes) fit outright; very
/// large catalogs scroll inside this instead of growing the page.
/// The web popup caps at 23rem with 28px rows; the inline bound
/// stays smaller so the composer stays reachable at 820×560.
const MENU_MAX_H: f32 = 176.;
/// Menu bound while the pending strip is visible: both together
/// stay inside the 560px-high window (the strip shrinks too, below);
/// the menu still scrolls within this bound.
const MENU_MAX_H_WITH_PENDING: f32 = 80.;
/// Height bound for a request card's questions region. The submit
/// row sits outside the scroll so submission stays reachable.
const QUESTIONS_MAX_H: f32 = 128.;
/// Height bound for the sticky pending strip in the timeline area.
/// A fixture-size card (title, detail, questions region, submit
/// row) fits outright; anything taller (long detail, several
/// cards) scrolls inside the strip instead of squeezing the
/// transcript viewport away at 820×560.
const PENDING_MAX_H: f32 = 256.;
/// Pending-strip bound while a picker menu is open: both shrink
/// together so strip + menu fit the 560px-high window; the strip
/// still scrolls within this bound.
const PENDING_MAX_H_WITH_MENU: f32 = 112.;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum MenuKind {
    Provider,
    Model,
    Effort,
    Runtime,
    Interaction,
}

impl MenuKind {
    fn probe(self) -> &'static str {
        match self {
            MenuKind::Provider => "provider",
            MenuKind::Model => "model",
            MenuKind::Effort => "effort",
            MenuKind::Runtime => "runtime",
            MenuKind::Interaction => "interaction",
        }
    }
}

/// Everything one ghost picker trigger needs, so
/// [`PocRoot::ghost_trigger`] stays a two-argument call.
struct GhostTrigger {
    id: String,
    prefix: &'static str,
    value: String,
    suffix: &'static str,
    chevron: bool,
    open: bool,
    enabled: bool,
    max_value_w: f32,
    palette: Palette,
}

/// Electron's provider locks: with a runtime, only the exact
/// runtime instance passes (`InstanceOnly` carrying that
/// instance); without one, a started thread without handoff
/// support may only switch among instances of its current
/// driver (`deriveLockedProvider`). `InstanceOnly` is also the
/// fallback when the current provider has no known driver
/// (missing catalog entry, empty driver): only the current
/// instance itself passes.
#[derive(Clone, Debug, PartialEq, Eq)]
enum ProviderLock {
    Driver(String),
    InstanceOnly(String),
}

fn lock_allows(lock: &Option<ProviderLock>, candidate: &Provider) -> bool {
    match lock {
        None => true,
        Some(ProviderLock::Driver(driver)) => candidate.driver == *driver,
        Some(ProviderLock::InstanceOnly(instance)) => candidate.id == *instance,
    }
}

/// One scoped key's catalog snapshot plus the user's picker edits.
/// Picks are `None` until touched, so an untouched key produces an
/// all-`None` `Choice` (the server current/default applies).
#[derive(Clone, Default)]
struct KeyCatalog {
    catalog: Option<Catalog>,
    current: Option<Value>,
    seen: bool,
    provider: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    runtime: Option<String>,
    interaction: Option<String>,
    open: Option<MenuKind>,
}

#[derive(Clone)]
struct NewSheet {
    project_id: String,
    /// Selection when the sheet opened. Any later change makes the
    /// sheet stale: it is dropped rather than confirmed under a
    /// different conversation (which could name the wrong project).
    selected_at_open: Option<String>,
}

/// All controls state. `Default` is the poc.rs disconnect reset.
#[derive(Default)]
pub struct Controls {
    catalogs: BTreeMap<String, KeyCatalog>,
    /// Per-key `(started, handoff, runtime_instance)` policy
    /// from [`PocRoot::controls_policy`]: a runtime locks its
    /// exact instance, a merely started thread locks its
    /// provider driver (Electron `deriveLockedProvider`;
    /// same-driver instances stay selectable, other drivers are
    /// handoff-only), and handoff support lifts both locks.
    policies: BTreeMap<String, (bool, bool, Option<String>)>,
    requests: BTreeMap<String, Vec<Request>>,
    selections: BTreeMap<(String, String), BTreeMap<String, Vec<String>>>,
    free_texts: BTreeMap<(String, String), BTreeMap<String, String>>,
    pending_submit: BTreeSet<(String, String)>,
    response_errors: BTreeMap<(String, String), String>,
    answer_composers: BTreeMap<(String, String, String), Entity<Composer>>,
    answer_subs: Vec<((String, String, String), Subscription)>,
    menu_scrolls: BTreeMap<(String, MenuKind), ScrollHandle>,
    request_scrolls: BTreeMap<(String, String), ScrollHandle>,
    /// Scroll position of the sticky pending strip (timeline area).
    /// One handle serves every scoped key and request, so
    /// `pending_shown` records what the strip last showed and
    /// `sync_pending_scroll` resets this handle to the top when
    /// that identity changes.
    pending_scroll: ScrollHandle,
    /// `(scoped key, request ids in render order)` last shown in
    /// the pending strip, or `None` when the strip was empty or
    /// unselected. A change against this value (navigation to
    /// another thread, a new or resolved request) resets
    /// `pending_scroll`; an unchanged value preserves it.
    pending_shown: Option<(String, Vec<String>)>,
    new_sheet: Option<NewSheet>,
    sheet_focus: Option<FocusHandle>,
}

// -- Current-selection extraction -------------------------------------------
//
// `Event::Catalog.current` is the session owner's selection value (the
// same shape `catalog::choose` builds). The readers below accept the
// common key spellings and one level of nesting (`modelSelection`,
// `selection`, `model`, `current`) so display/choice derivation does
// not depend on one exact spelling.

fn value_str(value: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(text) = value.get(*key).and_then(Value::as_str) {
            let text = text.trim();
            if !text.is_empty() {
                return Some(text.to_string());
            }
        }
    }
    for nested in ["modelSelection", "selection", "model", "current"] {
        if let Some(inner) = value.get(nested) {
            if let Some(text) = value_str_shallow(inner, keys) {
                return Some(text);
            }
        }
    }
    None
}

fn value_str_shallow(value: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(text) = value.get(*key).and_then(Value::as_str) {
            let text = text.trim();
            if !text.is_empty() {
                return Some(text.to_string());
            }
        }
    }
    None
}

fn current_provider(value: &Value) -> Option<String> {
    value_str(
        value,
        &[
            "instanceId",
            "providerInstanceId",
            "providerId",
            "provider",
            "driverKind",
            "driver",
        ],
    )
}

fn current_model(value: &Value) -> Option<String> {
    value_str(value, &["model", "modelId", "modelSlug"])
}

fn current_effort(value: &Value) -> Option<String> {
    // Descriptor ids carrying the reasoning effort (`choose` writes
    // the model's own descriptor id, e.g. `reasoningEffort`).
    const EFFORT_IDS: [&str; 7] = [
        "reasoningEffort",
        "effort",
        "reasoning",
        "variant",
        "reasoning_effort",
        "thinking_level",
        "thought_level",
    ];
    let is_effort_id = |id: &str| EFFORT_IDS.contains(&id) || id.to_lowercase().contains("effort");
    let clean = |text: &str| {
        let text = text.trim();
        (!text.is_empty()).then(|| text.to_string())
    };
    let mut holders: Vec<&Value> = vec![value];
    for nested in ["modelSelection", "selection", "model", "current"] {
        if let Some(inner) = value.get(nested) {
            holders.push(inner);
        }
    }
    for holder in holders {
        if let Some(effort) =
            value_str_shallow(holder, &["effort", "promptEffort", "reasoningEffort"])
        {
            return Some(effort);
        }
        match holder.get("options") {
            Some(Value::Array(options)) => {
                for option in options {
                    let id = option.get("id").and_then(Value::as_str).unwrap_or_default();
                    if is_effort_id(id) {
                        if let Some(text) =
                            option.get("value").and_then(Value::as_str).and_then(clean)
                        {
                            return Some(text);
                        }
                    }
                }
            }
            Some(Value::Object(map)) => {
                for (id, entry) in map {
                    if is_effort_id(id) {
                        if let Some(text) = entry.as_str().and_then(clean) {
                            return Some(text);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    None
}

fn current_runtime(value: &Value) -> Option<String> {
    value_str(value, &["runtimeMode", "runtime"])
}

fn current_interaction(value: &Value) -> Option<String> {
    value_str(value, &["interactionMode", "interaction"])
}

fn provider_of<'a>(catalog: &'a Catalog, id: &str) -> Option<&'a Provider> {
    catalog.providers.iter().find(|p| p.id == id)
}

fn model_of<'a>(provider: &'a Provider, id: &str) -> Option<&'a Model> {
    provider.models.iter().find(|m| m.id == id)
}

impl KeyCatalog {
    fn cur_provider(&self) -> Option<String> {
        self.current.as_ref().and_then(current_provider)
    }

    fn cur_model(&self) -> Option<String> {
        self.current.as_ref().and_then(current_model)
    }

    fn cur_effort(&self) -> Option<String> {
        self.current.as_ref().and_then(current_effort)
    }

    fn cur_runtime(&self) -> Option<String> {
        self.current.as_ref().and_then(current_runtime)
    }

    fn cur_interaction(&self) -> Option<String> {
        self.current.as_ref().and_then(current_interaction)
    }

    fn display_provider_id(&self) -> Option<String> {
        if let Some(provider) = &self.provider {
            return Some(provider.clone());
        }
        if let Some(provider) = self.cur_provider() {
            return Some(provider);
        }
        // Untouched default (new sheet): the first picker-ready
        // provider, never a setup-required instance. The new-sheet
        // choice sends this displayed selection explicitly, so the
        // fallback must be a provider the user could pick.
        self.catalog
            .as_ref()
            .and_then(|c| c.providers.iter().find(|p| p.picker_ready))
            .map(|p| p.id.clone())
    }

    fn display_provider(&self) -> Option<&Provider> {
        let catalog = self.catalog.as_ref()?;
        let id = self.display_provider_id()?;
        provider_of(catalog, &id)
    }

    fn display_model_id(&self) -> Option<String> {
        if let Some(model) = &self.model {
            return Some(model.clone());
        }
        if self.cur_provider() == self.display_provider_id() {
            if let Some(model) = self.cur_model() {
                return Some(model);
            }
        }
        self.display_provider()
            .and_then(|p| p.models.first())
            .map(|m| m.id.clone())
    }

    fn display_model(&self) -> Option<&Model> {
        let provider = self.display_provider()?;
        let id = self.display_model_id()?;
        model_of(provider, &id)
    }

    fn set_provider(&mut self, provider: String) {
        self.provider = Some(provider);
        self.model = None;
        self.effort = None;
    }

    fn set_model(&mut self, model: String) {
        self.model = Some(model);
        self.effort = None;
    }

    fn provider_label(&self, fallback: Option<&str>) -> String {
        if let Some(catalog) = &self.catalog {
            if let Some(id) = self.display_provider_id() {
                if let Some(provider) = provider_of(catalog, &id) {
                    return provider.label.clone();
                }
            }
        }
        self.cur_provider()
            .or_else(|| fallback.map(str::to_string))
            .unwrap_or_else(|| {
                if self.seen {
                    "Unavailable".to_string()
                } else {
                    "Loading…".to_string()
                }
            })
    }

    fn model_label(&self, fallback: Option<&str>) -> String {
        if let Some(model) = self.display_model() {
            return model.label.clone();
        }
        self.cur_model()
            .or_else(|| fallback.map(str::to_string))
            .unwrap_or_else(|| {
                if self.seen {
                    "Unavailable".to_string()
                } else {
                    "Loading…".to_string()
                }
            })
    }

    fn effort_label(&self, fallback: Option<&str>) -> String {
        self.effort
            .clone()
            .or_else(|| self.cur_effort())
            .or_else(|| fallback.map(str::to_string))
            .unwrap_or_else(|| "Default".to_string())
    }

    /// Runtime modes the displayed provider may run in: its
    /// supported modes under the managed-policy ceiling
    /// (`catalog::allowed_runtime_modes`). Empty without a catalog
    /// or a displayed provider — the read-only fallback state, in
    /// which no mode is offered and none is dispatched.
    fn allowed_runtime(&self) -> Vec<String> {
        self.display_provider()
            .map_or_else(Vec::new, catalog::allowed_runtime_modes)
    }

    /// Mode label. With a catalog, the picked/current/fallback value
    /// stands only when it is an allowed mode; anything else (a
    /// newer server mode, or a mode this provider/policy no longer
    /// allows) reads `Unavailable`, never the raw string. Without a
    /// catalog (unavailable or demo) the label is read-only: the
    /// current/fallback value as-is, else the safe default. Picks
    /// never survive catalog loss (see `apply_catalog`), so a pick
    /// seen here is by construction an allowed one.
    fn mode_label(
        picked: &Option<String>,
        current: Option<String>,
        fallback: Option<&str>,
        allowed: &[String],
        catalog_present: bool,
        default: &str,
    ) -> String {
        let known = |value: &str| allowed.iter().any(|m| m == value);
        if let Some(picked) = picked {
            return if known(picked) {
                picked.clone()
            } else {
                "Unavailable".to_string()
            };
        }
        let value = current.or_else(|| fallback.map(str::to_string));
        if !catalog_present {
            return value.unwrap_or_else(|| default.to_string());
        }
        match value {
            Some(value) => {
                if known(&value) {
                    value
                } else {
                    "Unavailable".to_string()
                }
            }
            None => {
                if known(default) {
                    default.to_string()
                } else {
                    allowed.first().cloned().unwrap_or_else(|| "—".to_string())
                }
            }
        }
    }

    fn runtime_label(&self, fallback: Option<&str>) -> String {
        Self::mode_label(
            &self.runtime,
            self.cur_runtime(),
            fallback,
            &self.allowed_runtime(),
            self.catalog.is_some(),
            DEFAULT_RUNTIME,
        )
    }

    fn interaction_label(&self, fallback: Option<&str>) -> String {
        let allowed = if self.catalog.is_some() {
            catalog::interaction_modes()
        } else {
            Vec::new()
        };
        Self::mode_label(
            &self.interaction,
            self.cur_interaction(),
            fallback,
            &allowed,
            self.catalog.is_some(),
            DEFAULT_INTERACTION,
        )
    }

    fn model_options(&self) -> Vec<(String, String)> {
        self.display_provider().map_or_else(Vec::new, |p| {
            p.models
                .iter()
                .map(|m| (m.id.clone(), m.label.clone()))
                .collect()
        })
    }

    fn effort_options(&self) -> Vec<String> {
        self.display_model()
            .map_or_else(Vec::new, |m| m.efforts.clone())
    }
}

impl Controls {
    /// Store one catalog event for `key`, reconciling stored picks:
    /// picks equal to the new current become no-edits, and picks the
    /// new catalog no longer contains are dropped.
    fn apply_catalog(&mut self, key: &str, next_catalog: Option<Catalog>, current: Option<Value>) {
        // Precompute the policy driver lock from the incoming
        // catalog/current before borrowing the entry mutably.
        let policy_lock = next_catalog
            .as_ref()
            .and_then(|catalog| self.driver_lock(key, current.as_ref(), None, catalog));
        let kc = self.catalogs.entry(key.to_string()).or_default();
        kc.catalog = next_catalog;
        kc.current = current;
        kc.seen = true;
        let cat = kc.catalog.clone();
        // Picks now equal to current are no longer edits.
        let provider_now_current = kc
            .provider
            .as_ref()
            .is_some_and(|p| kc.cur_provider().as_deref() == Some(p.as_str()));
        if provider_now_current {
            kc.provider = None;
        }
        let model_now_current = kc
            .model
            .as_ref()
            .is_some_and(|m| kc.cur_model().as_deref() == Some(m.as_str()));
        if model_now_current && kc.provider.is_none() {
            kc.model = None;
        }
        let effort_now_current = kc
            .effort
            .as_ref()
            .is_some_and(|e| kc.cur_effort().as_deref() == Some(e.as_str()));
        if effort_now_current && kc.model.is_none() {
            kc.effort = None;
        }
        if kc
            .runtime
            .as_ref()
            .is_some_and(|r| kc.cur_runtime().as_deref() == Some(r.as_str()))
        {
            kc.runtime = None;
        }
        if kc
            .interaction
            .as_ref()
            .is_some_and(|i| kc.cur_interaction().as_deref() == Some(i.as_str()))
        {
            kc.interaction = None;
        }
        // Validate picks against the catalog.
        match &cat {
            Some(catalog) => {
                let bad_provider = kc.provider.as_ref().is_some_and(|p| {
                    provider_of(catalog, p).is_none_or(|found| !found.picker_ready)
                });
                if bad_provider {
                    kc.provider = None;
                    kc.model = None;
                    kc.effort = None;
                }
                // Provider lock from stored policy alone (message
                // history is the caller's evidence, applied again in
                // choice/options/pick guard): a pick outside the
                // locked runtime instance — or, with no runtime,
                // outside the locked driver — on a started,
                // handoff-less thread is stale on arrival.
                if kc.provider.is_some() && policy_lock.is_some() {
                    let bad_driver = kc
                        .provider
                        .as_ref()
                        .and_then(|p| provider_of(catalog, p))
                        .is_some_and(|found| !lock_allows(&policy_lock, found));
                    if bad_driver {
                        kc.provider = None;
                        kc.model = None;
                        kc.effort = None;
                    }
                }
                let bad_model = kc.model.as_ref().is_some_and(|m| {
                    kc.display_provider_id()
                        .and_then(|pid| provider_of(catalog, &pid))
                        .is_none_or(|p| model_of(p, m).is_none())
                });
                if bad_model {
                    kc.model = None;
                    kc.effort = None;
                }
                let bad_effort = kc.effort.as_ref().is_some_and(|e| {
                    kc.display_model()
                        .is_none_or(|model| !model.efforts.iter().any(|x| x.as_str() == e.as_str()))
                });
                if bad_effort {
                    kc.effort = None;
                }
                // Mode picks follow the displayed provider: a runtime
                // the provider (or the managed ceiling) no longer
                // allows is dropped, never dispatched later.
                let allowed = kc.allowed_runtime();
                if kc
                    .runtime
                    .as_ref()
                    .is_some_and(|r| !allowed.contains(r))
                {
                    kc.runtime = None;
                }
                if kc
                    .interaction
                    .as_ref()
                    .is_some_and(|i| !catalog::interaction_modes().contains(i))
                {
                    kc.interaction = None;
                }
            }
            None => {
                // Unavailable catalog: nothing may be dispatched from
                // picks made against a catalog that is gone — no
                // model-bound edits and no stale mode edits. Labels
                // fall back to the read-only current values.
                kc.provider = None;
                kc.model = None;
                kc.effort = None;
                kc.runtime = None;
                kc.interaction = None;
            }
        }
    }

    /// Store the `(started, handoff, runtime_instance)` policy
    /// for `key`.
    fn apply_policy(
        &mut self,
        key: &str,
        started: bool,
        handoff: bool,
        runtime_instance: Option<String>,
    ) {
        self.policies
            .insert(key.to_string(), (started, handoff, runtime_instance));
    }

    /// Provider lock for `key`, mirroring the actor gate: the
    /// stored `(started, handoff, runtime_instance)` policy
    /// wins. Handoff-capable threads are unlocked. With a
    /// runtime instance, only that exact instance passes
    /// (Electron `getStartedThreadModelChangeBlockReason`:
    /// same-driver instances included in the block). Started
    /// without a runtime, only the current driver passes
    /// (`deriveLockedProvider`), anchored on the current
    /// provider's driver; an unknown/empty driver degrades to
    /// instance-only on the current instance. Without a policy,
    /// fall back to `catalog::provider_locked` over
    /// `has_messages` (pass `Some(has_messages)`; `None`
    /// consults the policy alone, for catalog-time
    /// reconciliation where message history is not this type's
    /// evidence), which is driver-level only: no runtime
    /// evidence is known yet.
    fn driver_lock(
        &self,
        key: &str,
        current: Option<&Value>,
        has_messages: Option<bool>,
        catalog: &Catalog,
    ) -> Option<ProviderLock> {
        match self.policies.get(key) {
            Some((_, true, _)) => return None,
            Some((_, _, Some(anchor))) => {
                return Some(ProviderLock::InstanceOnly(anchor.clone()));
            }
            Some((started, false, None)) => {
                if !started {
                    return None;
                }
            }
            None => {
                if !has_messages
                    .is_some_and(|messages| catalog::provider_locked(current, messages))
                {
                    return None;
                }
            }
        }
        let current_id = current.and_then(current_provider)?;
        match provider_of(catalog, &current_id) {
            Some(provider) if !provider.driver.is_empty() => {
                Some(ProviderLock::Driver(provider.driver.clone()))
            }
            _ => Some(ProviderLock::InstanceOnly(current_id)),
        }
    }

    /// Providers the picker may offer for `key`: picker-ready
    /// instances only (setup-required instances are never
    /// selectable, though an existing thread may still display
    /// one), narrowed to the locked driver while a driver lock is
    /// active. This one list drives the open menu, the pick guard,
    /// the choice, and `action_index`, so they cannot drift.
    fn provider_options_for(&self, key: &str, has_messages: bool) -> Vec<(String, String)> {
        let Some(kc) = self.catalogs.get(key) else {
            return Vec::new();
        };
        let Some(catalog) = &kc.catalog else {
            return Vec::new();
        };
        let lock = self.driver_lock(key, kc.current.as_ref(), Some(has_messages), catalog);
        catalog
            .providers
            .iter()
            .filter(|p| p.picker_ready && lock_allows(&lock, p))
            .map(|p| (p.id.clone(), p.label.clone()))
            .collect()
    }

    /// Runtime modes offered for `key`: the displayed provider's
    /// allowed modes, or empty whenever no catalog/provider is
    /// available (read-only label fallback, nothing dispatched).
    fn runtime_options_for(&self, key: &str) -> Vec<String> {
        self.catalogs
            .get(key)
            .map_or_else(Vec::new, KeyCatalog::allowed_runtime)
    }

    /// The edit-only choice for `key`. Without a catalog nothing is
    /// emitted at all: no stale model or mode edit may dispatch
    /// after the catalog became unavailable (or in demo, where no
    /// catalog ever lands). With one, only touched fields that
    /// differ from current are emitted, modes must be allowed for
    /// the effective provider, and a driver-locked provider keeps
    /// the current driver even if a stale pick names another. The
    /// new-thread key (`""`) is the exception: the displayed ready
    /// provider+model are sent explicitly even when untouched (and
    /// untouched modes stay server defaults), so creation carries
    /// exactly the provider/model the sheet showed.
    fn choice_for(&self, key: &str, has_messages: bool) -> Choice {
        let mut choice = Choice::default();
        let Some(kc) = self.catalogs.get(key) else {
            return choice;
        };
        let Some(catalog) = &kc.catalog else {
            return choice;
        };
        let explicit_new = key.is_empty();
        let allowed = kc.allowed_runtime();
        if let Some(runtime) = &kc.runtime {
            if allowed.contains(runtime)
                && (explicit_new || kc.cur_runtime().as_deref() != Some(runtime.as_str()))
            {
                choice.runtime = Some(runtime.clone());
            }
        }
        if let Some(interaction) = &kc.interaction {
            if catalog::interaction_modes().contains(interaction)
                && (explicit_new || kc.cur_interaction().as_deref() != Some(interaction.as_str()))
            {
                choice.interaction = Some(interaction.clone());
            }
        }
        // Effective provider: the displayed one when the provider
        // lock allows it (and it is picker-ready, unless it
        // already is the current provider of an existing thread);
        // otherwise the current provider, when the lock allows
        // it too (a runtime anchor diverged from the pending
        // selection leaves no effective provider, as at the
        // actor gate).
        let lock = if explicit_new {
            None
        } else {
            self.driver_lock(key, kc.current.as_ref(), Some(has_messages), catalog)
        };
        let cur_provider_id = kc.cur_provider();
        let display_entry = kc.display_provider();
        let (provider_id, entry) = match display_entry {
            Some(found)
                if lock_allows(&lock, found)
                    && (found.picker_ready
                        || cur_provider_id.as_deref() == Some(found.id.as_str())) =>
            {
                (found.id.clone(), Some(found))
            }
            _ => match cur_provider_id
                .as_ref()
                .and_then(|id| provider_of(catalog, id))
            {
                Some(found) if lock_allows(&lock, found) => (found.id.clone(), Some(found)),
                _ => (String::new(), None),
            },
        };
        let Some(entry) = entry else {
            return choice;
        };
        let model_id = kc
            .model
            .clone()
            .filter(|model| model_of(entry, model).is_some())
            .or_else(|| {
                (cur_provider_id.as_deref() == Some(provider_id.as_str()))
                    .then(|| kc.cur_model())
                    .flatten()
                    .filter(|model| model_of(entry, model).is_some())
            })
            .or_else(|| entry.models.first().map(|model| model.id.clone()));
        let Some(model_id) = model_id else {
            return choice;
        };
        let untouched_new = explicit_new
            && kc.provider.is_none()
            && kc.model.is_none()
            && kc.effort.is_none();
        let effort_id = if untouched_new {
            None
        } else {
            kc.effort.clone().or_else(|| {
                (kc.cur_model().as_deref() == Some(model_id.as_str()))
                    .then(|| kc.cur_effort())
                    .flatten()
                    .or_else(|| {
                        model_of(entry, &model_id)
                            .and_then(|model| model.efforts.first())
                            .cloned()
                    })
            })
        };
        let touched = kc.provider.is_some() || kc.model.is_some() || kc.effort.is_some();
        let cur_model_id = kc.cur_model();
        let differs = cur_provider_id.as_deref() != Some(provider_id.as_str())
            || cur_model_id.as_deref() != Some(model_id.as_str())
            || (cur_model_id.as_deref() == Some(model_id.as_str())
                && kc.cur_effort() != effort_id);
        if explicit_new || (touched && differs) {
            if let Ok(value) = catalog::choose(
                catalog,
                kc.current.as_ref(),
                &provider_id,
                &model_id,
                effort_id.as_deref(),
            ) {
                if explicit_new || kc.current.as_ref() != Some(&value) {
                    choice.model = Some(value);
                }
            }
        }
        choice
    }

    /// Replace the request list for `key`, pruning state for requests
    /// that vanished. Returns (key, request, question) triples that
    /// still need a dedicated answer composer.
    fn apply_requests(
        &mut self,
        key: &str,
        requests: Vec<Request>,
    ) -> Vec<(String, String, String)> {
        let ids: BTreeSet<String> = requests.iter().map(|r| r.id.clone()).collect();
        self.selections
            .retain(|(k, req), _| k != key || ids.contains(req));
        self.free_texts
            .retain(|(k, req), _| k != key || ids.contains(req));
        self.pending_submit
            .retain(|(k, req)| k != key || ids.contains(req));
        self.response_errors
            .retain(|(k, req), _| k != key || ids.contains(req));
        self.answer_composers
            .retain(|(k, req, _), _| k != key || ids.contains(req));
        self.answer_subs
            .retain(|((k, req, _), _)| k != key || ids.contains(req));
        self.request_scrolls
            .retain(|(k, req), _| k != key || ids.contains(req));
        let mut missing = Vec::new();
        for request in &requests {
            for question in &request.questions {
                let triple = (key.to_string(), request.id.clone(), question.id.clone());
                if !self.answer_composers.contains_key(&triple) {
                    missing.push(triple);
                }
            }
        }
        // Seed each question's initialAnswer as its custom draft,
        // once: only where custom answers are allowed and no draft
        // exists yet (the web client's `seedUserInputDraftAnswers`).
        for request in &requests {
            for question in &request.questions {
                if !question.allow_custom_answer {
                    continue;
                }
                let Some(initial) = &question.initial_answer else {
                    continue;
                };
                if initial.is_empty() {
                    continue;
                }
                self.free_texts
                    .entry((key.to_string(), request.id.clone()))
                    .or_default()
                    .entry(question.id.clone())
                    .or_insert_with(|| initial.clone());
            }
        }
        self.requests.insert(key.to_string(), requests);
        missing
    }

    fn prune_request(&mut self, key: &str, request_id: &str) {
        if let Some(list) = self.requests.get_mut(key) {
            list.retain(|r| r.id != request_id);
        }
        self.selections
            .remove(&(key.to_string(), request_id.to_string()));
        self.free_texts
            .remove(&(key.to_string(), request_id.to_string()));
        self.pending_submit
            .remove(&(key.to_string(), request_id.to_string()));
        self.response_errors
            .remove(&(key.to_string(), request_id.to_string()));
        self.answer_composers
            .retain(|(k, req, _), _| !(k == key && req == request_id));
        self.answer_subs
            .retain(|((k, req, _), _)| !(k == key && req == request_id));
        self.request_scrolls
            .remove(&(key.to_string(), request_id.to_string()));
    }

    /// Success (or already resolved) removes the request and all its
    /// state; an error re-enables retry with answers kept.
    fn apply_response(&mut self, key: &str, request_id: &str, error: Option<String>) {
        match error {
            None => self.prune_request(key, request_id),
            Some(error) => {
                self.pending_submit
                    .remove(&(key.to_string(), request_id.to_string()));
                self.response_errors
                    .insert((key.to_string(), request_id.to_string()), error);
            }
        }
    }

    /// Mark a submit in flight. Returns false when one is already in
    /// flight, so a rapid second click can never send twice.
    fn try_mark_pending(&mut self, key: &str, request_id: &str) -> bool {
        self.pending_submit
            .insert((key.to_string(), request_id.to_string()))
    }

    fn is_pending(&self, key: &str, request_id: &str) -> bool {
        self.pending_submit
            .contains(&(key.to_string(), request_id.to_string()))
    }

    fn toggle_option(&mut self, key: &str, request_id: &str, question: &Question, option: &str) {
        if self.is_pending(key, request_id) {
            return;
        }
        {
            let entry = self
                .selections
                .entry((key.to_string(), request_id.to_string()))
                .or_default()
                .entry(question.id.clone())
                .or_default();
            if question.multiple {
                if let Some(pos) = entry.iter().position(|o| o == option) {
                    entry.remove(pos);
                } else {
                    entry.push(option.to_string());
                }
            } else if entry.len() == 1 && entry[0] == option {
                entry.clear();
            } else {
                *entry = vec![option.to_string()];
            }
        }
        // Option and custom answers are mutually exclusive:
        // picking an option drops the question's free text.
        if let Some(texts) = self
            .free_texts
            .get_mut(&(key.to_string(), request_id.to_string()))
        {
            texts.remove(&question.id);
        }
    }

    /// The stored question `question_id` of one request, if known.
    fn question_of(&self, key: &str, request_id: &str, question_id: &str) -> Option<Question> {
        self.requests
            .get(key)?
            .iter()
            .find(|r| r.id == request_id)?
            .questions
            .iter()
            .find(|q| q.id == question_id)
            .cloned()
    }

    /// Store one question's free-text draft. No-op while the request
    /// is pending submit or the question forbids custom answers.
    /// Non-blank custom text clears the question's option picks
    /// (mutual exclusivity, the web client's draft rule).
    fn set_free_text(
        &mut self,
        key: &str,
        request_id: &str,
        question: &Question,
        text: &str,
    ) {
        if self.is_pending(key, request_id) || !question.allow_custom_answer {
            return;
        }
        let map_key = (key.to_string(), request_id.to_string());
        self.free_texts
            .entry(map_key.clone())
            .or_default()
            .insert(question.id.clone(), text.to_string());
        if !text.trim().is_empty() {
            if let Some(selected) = self.selections.get_mut(&map_key) {
                selected.remove(&question.id);
            }
        }
    }

    fn is_selected(&self, key: &str, request_id: &str, question_id: &str, option: &str) -> bool {
        self.selections
            .get(&(key.to_string(), request_id.to_string()))
            .and_then(|m| m.get(question_id))
            .is_some_and(|v| v.iter().any(|o| o == option))
    }

    /// Build the `Input` answer, or `None` while any question still
    /// needs one (see `requests::validate_question_answer` for the
    /// wire rules this mirrors). Per question: a non-blank custom
    /// draft is the whole answer (mutually exclusive with option
    /// picks, and never allowed where `allowCustomAnswer` is false
    /// or a required minimum of checked options applies); otherwise
    /// the selected options' submitted values in question-option
    /// order. An unanswered optional question is skipped (no entry
    /// for single-select, an empty list for multi-select).
    fn input_answer(&self, key: &str, request_id: &str) -> Option<Answer> {
        let request = self
            .requests
            .get(key)?
            .iter()
            .find(|r| r.id == request_id)?;
        let map_key = (key.to_string(), request_id.to_string());
        let mut map = BTreeMap::new();
        for question in &request.questions {
            let custom = if question.allow_custom_answer {
                self.free_texts
                    .get(&map_key)
                    .and_then(|m| m.get(&question.id))
                    .filter(|text| !text.trim().is_empty())
            } else {
                None
            };
            if let Some(text) = custom {
                if question.selections_required() {
                    return None;
                }
                map.insert(question.id.clone(), vec![text.clone()]);
                continue;
            }
            let mut values: Vec<String> = Vec::new();
            if let Some(selected) =
                self.selections.get(&map_key).and_then(|m| m.get(&question.id))
            {
                for option in &question.options {
                    if selected.iter().any(|s| s == &option.value)
                        && !values.contains(&option.value)
                    {
                        values.push(option.value.clone());
                    }
                }
            }
            if values.is_empty() {
                if question.multiple {
                    if question.required == Some(true) {
                        return None;
                    }
                    map.insert(question.id.clone(), values);
                    continue;
                }
                if question.required == Some(false) {
                    continue;
                }
                return None;
            }
            if question.multiple && values.len() < question.effective_min_selections() {
                return None;
            }
            map.insert(question.id.clone(), values);
        }
        Some(Answer::Input(map))
    }

    /// 0-based index of `value` by wire value in `kind`'s current
    /// option list for `key` (provider/model ids, effort/runtime/
    /// interaction strings). The lists are the same ones the open
    /// menu renders, the pick guard validates against, and the
    /// choice emits from: provider options are driver-lock-filtered
    /// picker-ready instances, runtime options are the displayed
    /// provider's allowed modes, and interaction options exist only
    /// with a catalog. Kind aliases accepted: providerId /
    /// instanceId, modelId, runtimeMode, interactionMode.
    fn action_index(
        &self,
        key: &str,
        has_messages: bool,
        kind: &str,
        value: &str,
    ) -> Option<usize> {
        let kc = self.catalogs.get(key)?;
        let hit = |values: &[String]| values.iter().position(|v| v == value);
        match kind {
            "provider" | "providerId" | "instanceId" => Some(
                self.provider_options_for(key, has_messages)
                    .iter()
                    .map(|(id, _)| id.clone())
                    .collect::<Vec<_>>(),
            )
            .and_then(|values| hit(&values)),
            "model" | "modelId" => Some(
                kc.model_options()
                    .iter()
                    .map(|(id, _)| id.clone())
                    .collect::<Vec<_>>(),
            )
            .and_then(|values| hit(&values)),
            "effort" => hit(&kc.effort_options()),
            "runtime" | "runtimeMode" => hit(&self.runtime_options_for(key)),
            "interaction" | "interactionMode" => {
                if kc.catalog.is_some() {
                    hit(&catalog::interaction_modes())
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    /// Open the new-thread sheet for `project_id`, remembering the
    /// selection it was opened from so a later conversation change
    /// can retire it (see `sheet_stale_for`).
    fn open_sheet(&mut self, project_id: String, selected_at_open: Option<String>) {
        self.new_sheet = Some(NewSheet {
            project_id,
            selected_at_open,
        });
    }

    /// True when a sheet is open but the selected conversation is no
    /// longer the one it was opened from. A stale sheet must never
    /// be confirmed: its project/pickers belong to the earlier
    /// context, and confirming would create in the wrong project
    /// under the conversation now on screen.
    fn sheet_stale_for(&self, selected: Option<&str>) -> bool {
        let Some(sheet) = &self.new_sheet else {
            return false;
        };
        sheet.selected_at_open.as_deref() != selected
    }

    /// True when any request is stored for exactly `key`. The
    /// sticky pending strip renders only for the selected key, so
    /// this is also the strip-visibility predicate poc.rs uses to
    /// preserve the bottom pin when the strip appears or clears.
    fn pending_visible(&self, key: &str) -> bool {
        self.requests
            .get(key)
            .is_some_and(|list| !list.is_empty())
    }

    /// `("approval" | "input", busy)` for the first request stored
    /// for `key`, else `None`.
    fn pending_kind(&self, key: &str) -> Option<(&'static str, bool)> {
        let request = self.requests.get(key)?.first()?;
        let kind = if request.questions.is_empty() {
            "approval"
        } else {
            "input"
        };
        Some((kind, self.is_pending(key, &request.id)))
    }

    /// Point the shared pending-strip scroll at what is about to
    /// be shown: `Some((key, ids))` for a rendered strip, `None`
    /// for an empty or unselected one. When the identity differs
    /// from the strip last shown, reset the scroll to the top so
    /// the new prompt opens at its start instead of inheriting
    /// the previous thread's or request's scrolled-down offset.
    /// Re-rendering the same strip (option picks, draft edits)
    /// keeps the offset, so a long prompt stays scrollable.
    fn sync_pending_scroll(&mut self, shown: Option<(&str, &[String])>) {
        let shown = shown.map(|(key, ids)| (key.to_string(), ids.to_vec()));
        if self.pending_shown != shown {
            self.pending_scroll
                .set_offset(gpui::Point::new(px(0.), px(0.)));
            self.pending_shown = shown;
        }
    }

    fn reset_picks(&mut self, key: &str) {
        if let Some(kc) = self.catalogs.get_mut(key) {
            kc.provider = None;
            kc.model = None;
            kc.effort = None;
            kc.runtime = None;
            kc.interaction = None;
            kc.open = None;
        }
    }
}

impl PocRoot {
    /// Session `Event::Catalog` sink: store the catalog/current for
    /// `thread_id` (exact scoped key; `""` for primary project/new).
    pub(super) fn controls_catalog(
        &mut self,
        thread_id: String,
        catalog: Option<Catalog>,
        current: Option<Value>,
        cx: &mut Context<Self>,
    ) {
        self.controls.apply_catalog(&thread_id, catalog, current);
        cx.notify();
    }

    /// Session `Event::Requests` sink: replace the list for
    /// `thread_id` and create dedicated answer composers for new
    /// questions. Linked keys are interactive like local ones (the
    /// actor routes the respond over the verified peer client).
    pub(super) fn controls_requests(
        &mut self,
        thread_id: String,
        requests: Vec<Request>,
        cx: &mut Context<Self>,
    ) {
        let missing = self.controls.apply_requests(&thread_id, requests);
        for (key, request_id, question_id) in missing {
            let entity = cx.new(Composer::new);
            // Show a seeded initialAnswer draft in its composer.
            let seed = self
                .controls
                .free_texts
                .get(&(key.clone(), request_id.clone()))
                .and_then(|texts| texts.get(&question_id))
                .cloned()
                .filter(|text| !text.is_empty());
            if let Some(seed) = seed {
                entity.update(cx, |composer, cx| composer.set_text(&seed, cx));
            }
            let sub_key = key.clone();
            let sub_request = request_id.clone();
            let sub_question = question_id.clone();
            let subscription = cx.subscribe(
                &entity,
                move |root: &mut Self,
                      entity: Entity<Composer>,
                      event: &ComposerEvent,
                      cx: &mut Context<Self>| {
                    if let ComposerEvent::Send(text) = event {
                        // Edits are frozen while the answer is in
                        // flight, and custom text is never stored
                        // where the question forbids it; either way
                        // the cleared composer gets its draft back.
                        let question = root.controls.question_of(
                            &sub_key,
                            &sub_request,
                            &sub_question,
                        );
                        match &question {
                            Some(question)
                                if !root.controls.is_pending(&sub_key, &sub_request) =>
                            {
                                root.controls.set_free_text(
                                    &sub_key,
                                    &sub_request,
                                    question,
                                    text,
                                );
                            }
                            _ => {}
                        }
                        // Return cleared the composer; restore the
                        // draft so typing continues (submit-input
                        // is the send path for the whole answer).
                        let text = text.clone();
                        entity.update(cx, |composer, cx| composer.set_text(&text, cx));
                    }
                },
            );
            self.controls.answer_subs.push((
                (key.clone(), request_id.clone(), question_id.clone()),
                subscription,
            ));
            self.controls
                .answer_composers
                .insert((key, request_id, question_id), entity);
        }
        cx.notify();
    }

    /// Session `Event::Response` sink: success removes the request;
    /// an error keeps it retryable with answers intact.
    pub(super) fn controls_response(
        &mut self,
        thread_id: String,
        request_id: String,
        error: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.controls.apply_response(&thread_id, &request_id, error);
        cx.notify();
    }

    /// The edit-only choice poc.rs sends with the next send/create
    /// for `key` (`""` = primary project/new).
    pub(super) fn controls_choice(&self, key: &str) -> Choice {
        let has_messages = !key.is_empty() && self.state.has_messages(key);
        self.controls.choice_for(key, has_messages)
    }

    /// Store the `(started, handoff, runtime_instance)`
    /// provider-switch policy for `thread_id` (exact scoped
    /// key). While a policy is present it replaces the
    /// `has_messages` fallback everywhere: without handoff
    /// support, a runtime locks its exact instance (only that
    /// instance remains selectable) and a merely started thread
    /// locks its current provider driver (Electron
    /// `deriveLockedProvider`), so only same-driver instances
    /// remain selectable there.
    pub(super) fn controls_policy(
        &mut self,
        thread_id: String,
        started: bool,
        handoff: bool,
        runtime_instance: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.controls
            .apply_policy(&thread_id, started, handoff, runtime_instance);
        cx.notify();
    }

    /// Open the new-thread sheet for `project_id` and request the
    /// primary catalog for its pickers.
    pub(super) fn controls_new(&mut self, project_id: String, cx: &mut Context<Self>) {
        self.controls.reset_picks("");
        self.controls
            .open_sheet(project_id, self.state.selected.clone());
        self.controls.sheet_focus = Some(cx.focus_handle());
        if self.state.source == Some(Source::Live) {
            self.session.send(Command::Catalog(String::new()));
        }
        cx.notify();
    }

    /// Drop the sheet and every trace of it (controls state plus the
    /// poc.rs mirror project) without dispatching anything.
    fn controls_drop_sheet(&mut self) {
        self.controls.new_sheet = None;
        self.controls.sheet_focus = None;
        self.controls.reset_picks("");
        // poc.rs mirrors the sheet project for its own render path;
        // dismiss (Cancel button, Escape, or a stale sheet after a
        // conversation change) must clear it too, or a stale sheet
        // reopens for the wrong project.
        self.new_sheet_project = None;
    }

    /// Retire the sheet when the selected conversation changed since
    /// it opened. Called at render so the stale sheet (and its
    /// project caption/entry) disappears instead of hovering over
    /// the new conversation with pickers for another context.
    fn controls_drop_stale_sheet(&mut self) {
        let selected = self.state.selected.as_deref();
        if self.controls.sheet_stale_for(selected) {
            self.controls_drop_sheet();
        }
    }

    fn controls_confirm_new(&mut self, cx: &mut Context<Self>) {
        // A confirm racing a conversation change must not create in
        // the sheet's project under the new selection.
        if self.controls.sheet_stale_for(self.state.selected.as_deref()) {
            self.controls_drop_sheet();
            cx.notify();
            return;
        }
        let Some(sheet) = self.controls.new_sheet.take() else {
            return;
        };
        self.controls.sheet_focus = None;
        let choice = self.controls_choice("");
        self.controls.reset_picks("");
        self.confirm_new(sheet.project_id, choice, cx);
        cx.notify();
    }

    fn controls_dismiss_new(&mut self, cx: &mut Context<Self>) {
        self.controls_drop_sheet();
        cx.notify();
    }

    fn controls_submit(
        &mut self,
        key: &str,
        request_id: &str,
        answer: Answer,
        cx: &mut Context<Self>,
    ) {
        // Disabled immediately on first submit, before enqueue:
        // rapid repeat clicks find the pending mark and no-op.
        if !self.controls.try_mark_pending(key, request_id) {
            return;
        }
        self.session.send(Command::Respond {
            thread_id: key.to_string(),
            request_id: request_id.to_string(),
            answer,
        });
        cx.notify();
    }

    fn controls_toggle_option(
        &mut self,
        key: &str,
        request_id: &str,
        question: &Question,
        option: &str,
        cx: &mut Context<Self>,
    ) {
        let pending = self.controls.is_pending(key, request_id);
        self.controls
            .toggle_option(key, request_id, question, option);
        if !pending {
            // Picking an option clears the question's custom draft
            // everywhere, composer included (mutual exclusivity).
            let triple = (key.to_string(), request_id.to_string(), question.id.clone());
            if let Some(entity) = self.controls.answer_composers.get(&triple).cloned() {
                entity.update(cx, |composer, cx| composer.set_text("", cx));
            }
        }
        cx.notify();
    }

    /// Fold live dedicated-composer drafts into the stored free texts
    /// so completeness checks and the built answer see typed text.
    fn controls_sync_answer_drafts(&mut self, key: &str, request_id: &str, cx: &mut Context<Self>) {
        // Frozen while a submit is in flight: late keystrokes must
        // not rewrite the answer already sent.
        if self.controls.is_pending(key, request_id) {
            return;
        }
        let entities: Vec<(String, Entity<Composer>)> = self
            .controls
            .answer_composers
            .iter()
            .filter(|((k, r, _), _)| k == key && r == request_id)
            .map(|((_, _, q), entity)| (q.clone(), entity.clone()))
            .collect();
        for (question_id, entity) in entities {
            let draft = entity.read(cx).draft();
            let Some(question) =
                self.controls.question_of(key, request_id, &question_id)
            else {
                continue;
            };
            self.controls.set_free_text(key, request_id, &question, &draft);
        }
    }

    fn controls_submit_input(&mut self, key: &str, request_id: &str, cx: &mut Context<Self>) {
        self.controls_sync_answer_drafts(key, request_id, cx);
        let Some(answer) = self.controls.input_answer(key, request_id) else {
            return;
        };
        self.controls_submit(key, request_id, answer, cx);
    }

    /// A picker is enabled only when it has options to offer. With
    /// no catalog (unavailable, still loading, or demo) every menu
    /// is disabled and the row shows read-only current labels; the
    /// open-menu rows, the pick guard, the choice, and
    /// `action_index` all read the same option lists.
    fn controls_menu_enabled(&self, key: &str, kind: MenuKind) -> bool {
        let Some(kc) = self.controls.catalogs.get(key) else {
            return false;
        };
        match kind {
            MenuKind::Provider => {
                let has_messages = !key.is_empty() && self.state.has_messages(key);
                !self.controls.provider_options_for(key, has_messages).is_empty()
            }
            MenuKind::Model => !kc.model_options().is_empty(),
            MenuKind::Effort => !kc.effort_options().is_empty(),
            MenuKind::Runtime => !self.controls.runtime_options_for(key).is_empty(),
            MenuKind::Interaction => {
                kc.catalog.is_some() && !catalog::interaction_modes().is_empty()
            }
        }
    }

    fn controls_toggle_menu(&mut self, key: &str, kind: MenuKind, cx: &mut Context<Self>) {
        if !self.controls_menu_enabled(key, kind) {
            return;
        }
        if let Some(kc) = self.controls.catalogs.get_mut(key) {
            kc.open = if kc.open == Some(kind) {
                None
            } else {
                Some(kind)
            };
        } else if matches!(kind, MenuKind::Runtime | MenuKind::Interaction) {
            let kc = self.controls.catalogs.entry(key.to_string()).or_default();
            kc.open = Some(kind);
        }
        cx.notify();
    }

    fn controls_pick(&mut self, key: &str, kind: MenuKind, value: String, cx: &mut Context<Self>) {
        // Re-validate against the option list as it stands now: a
        // chip rendered before a catalog refresh, a driver lock, or
        // a provider switch can be stale by click time, and stale
        // picks are refused here instead of stored for dispatch.
        // The lists are the same ones the menu rendered and
        // `action_index` indexes (probes keep their chip ids).
        let has_messages = !key.is_empty() && self.state.has_messages(key);
        let offered = match kind {
            MenuKind::Provider => self
                .controls
                .provider_options_for(key, has_messages)
                .iter()
                .any(|(id, _)| id == &value),
            MenuKind::Model => self
                .controls
                .catalogs
                .get(key)
                .is_some_and(|kc| kc.model_options().iter().any(|(id, _)| id == &value)),
            MenuKind::Effort => self
                .controls
                .catalogs
                .get(key)
                .is_some_and(|kc| kc.effort_options().iter().any(|e| e == &value)),
            MenuKind::Runtime => self
                .controls
                .runtime_options_for(key)
                .iter()
                .any(|m| m == &value),
            MenuKind::Interaction => {
                self.controls
                    .catalogs
                    .get(key)
                    .is_some_and(|kc| kc.catalog.is_some())
                    && catalog::interaction_modes().contains(&value)
            }
        };
        if !offered {
            return;
        }
        let kc = self.controls.catalogs.entry(key.to_string()).or_default();
        match kind {
            MenuKind::Provider => kc.set_provider(value),
            MenuKind::Model => kc.set_model(value),
            MenuKind::Effort => kc.effort = Some(value),
            MenuKind::Runtime => kc.runtime = Some(value),
            MenuKind::Interaction => kc.interaction = Some(value),
        }
        kc.open = None;
        cx.notify();
    }

    fn menu_scroll_handle(&mut self, key: &str, kind: MenuKind) -> ScrollHandle {
        self.controls
            .menu_scrolls
            .entry((key.to_string(), kind))
            .or_default()
            .clone()
    }

    fn request_scroll_handle(&mut self, key: &str, request_id: &str) -> ScrollHandle {
        self.controls
            .request_scrolls
            .entry((key.to_string(), request_id.to_string()))
            .or_default()
            .clone()
    }

    // -- Probes -------------------------------------------------------------

    /// Wrap a control with its harness probe: paint-canvas bounds
    /// recorded through `actions::record` and a real mouse-down
    /// receipt through `actions::down`, only under `actions_smoke`.
    fn with_probe(
        &self,
        element: gpui::Stateful<gpui::Div>,
        id: &str,
        cx: &mut Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        if !self.actions_smoke {
            return element;
        }
        let down_id = id.to_string();
        let mut element = element.on_mouse_down(
            MouseButton::Left,
            cx.listener(move |_this, _ev, _window, _cx| {
                actions::down(&down_id);
            }),
        );
        let bounds_id = id.to_string();
        element = element.child(
            gpui::canvas(
                move |bounds, _window, _cx| {
                    actions::record(&bounds_id, bounds);
                },
                |_bounds, _state, _window, _cx| {},
            )
            .absolute()
            .inset_0(),
        );
        element
    }

    fn pill(
        &self,
        id: String,
        label: String,
        selected: bool,
        disabled: bool,
        palette: Palette,
    ) -> gpui::Stateful<gpui::Div> {
        let mut pill = div()
            .id(id)
            .flex()
            .items_center()
            .justify_center()
            .h(px(28.))
            .px(px(10.))
            .rounded_md()
            .text_sm();
        if disabled {
            pill = pill
                .bg(rgb(palette.hover_bg))
                .text_color(rgb(palette.slate));
        } else if selected {
            pill = pill
                .bg(rgb(palette.indigo_tint))
                .border_1()
                .border_color(rgb(palette.indigo))
                .text_color(rgb(palette.indigo))
                .font_weight(FontWeight::SEMIBOLD)
                .cursor_pointer()
                .hover(|s| s.bg(rgb(palette.hover_bg)));
        } else {
            pill = pill
                .border_1()
                .border_color(rgb(palette.border))
                .text_color(rgb(palette.navy))
                .cursor_pointer()
                .hover(|s| s.bg(rgb(palette.hover_bg)));
        }
        pill.child(label)
    }

    /// Web `--popover` on the shared palette: white in light
    /// (`paper`), the raised charcoal layer in dark (`mist`,
    /// #232b37 against the web's #252525).
    fn popover_bg(palette: Palette) -> u32 {
        if palette.dark {
            palette.mist
        } else {
            palette.paper
        }
    }

    /// Picker trigger as a web `ComposerControl` (size xs at
    /// desktop width): 24px tall, transparent with no border,
    /// 8px horizontal padding, radius 8px. Only the value is
    /// painted (foreground `navy`, medium), as on the web where
    /// the trigger shows the model name alone; the kind prefix
    /// stays in the accessible label (and the tooltip below), so
    /// "Provider: <value>" meaning survives without the width.
    /// Hover and the open state fill with `--accent`
    /// (`hover_bg`); the chevron is small and muted. Disabled
    /// matches the web's `opacity-64` and never hovers. Long
    /// values truncate at `max_value_w` (web caps the compact
    /// model trigger at `max-w-42`, 168px) and carry the full
    /// "Kind: <value>" tooltip. The trigger may shrink
    /// (`flex_initial`, zero minimum) so the nowrap row stays on
    /// one line at lane width and truncates instead of wrapping
    /// at narrower widths.
    fn ghost_trigger(&self, trigger_spec: GhostTrigger) -> gpui::Stateful<gpui::Div> {
        let GhostTrigger {
            id,
            prefix,
            value,
            suffix,
            chevron,
            open,
            enabled,
            max_value_w,
            palette,
        } = trigger_spec;
        let accessible = if suffix.is_empty() {
            format!("{prefix}: {value}")
        } else {
            format!("{prefix}: {value} {suffix}")
        };
        // Rough 12px-medium advance estimate: past the cap the
        // painted value truncates, so offer the full text.
        let show_tooltip = value.chars().count() as f32 * 7. > max_value_w;
        let mut trigger = div()
            .id(id)
            .flex()
            .items_center()
            .gap(px(4.))
            .h(px(24.))
            .px(px(8.))
            .rounded_md()
            .text_xs()
            .min_w(px(0.))
            .flex_initial();
        if enabled {
            trigger = trigger
                .text_color(rgb(palette.navy))
                .font_weight(FontWeight::MEDIUM)
                .cursor_pointer()
                .hover(|s| s.bg(rgb(palette.hover_bg)));
            if open {
                trigger = trigger.bg(rgb(palette.hover_bg));
            }
        } else {
            trigger = trigger
                .text_color(rgb(palette.slate))
                .opacity(0.64);
        }
        trigger = trigger
            .aria_label(accessible.clone())
            .child(
                div()
                    .min_w(px(0.))
                    .flex_shrink_1()
                    .max_w(px(max_value_w))
                    .truncate()
                    .child(value),
            );
        if enabled {
            trigger = trigger.role(Role::Button);
        }
        if show_tooltip {
            let bg = Self::popover_bg(palette);
            let border = palette.border;
            let fg = palette.navy;
            trigger = trigger.tooltip(move |_window, cx| {
                let text = accessible.clone();
                cx.new(move |_cx| super::MetaTooltip { text, bg, border, fg })
                    .into()
            });
        }
        if !suffix.is_empty() {
            trigger = trigger.child(
                div()
                    .flex_none()
                    .text_color(rgb(palette.slate))
                    .child(suffix.to_string()),
            );
        }
        if chevron {
            trigger = trigger.child(
                div()
                    .flex_none()
                    .text_xs()
                    .text_color(rgb(palette.slate))
                    .child(if open { "▴" } else { "▾" }),
            );
        }
        trigger
    }

    /// One expanded-picker option as a web combobox row:
    /// 28px tall (`min-h-7` at `sm`), 8px padding, label left
    /// truncated, a muted check at the right on the effective
    /// value. Selected fills with `--accent` (`hover_bg`, the
    /// web's `data-selected`/`data-highlighted` fill); hover
    /// fills the same way.
    fn menu_row(
        &self,
        id: String,
        label: String,
        selected: bool,
        palette: Palette,
    ) -> gpui::Stateful<gpui::Div> {
        let mut row = div()
            .id(id)
            .flex()
            .items_center()
            .gap(px(8.))
            .h(px(28.))
            .px(px(8.))
            .w_full()
            .rounded_md()
            .text_sm()
            .text_color(rgb(palette.navy))
            .cursor_pointer()
            .hover(|s| s.bg(rgb(palette.hover_bg)));
        if selected {
            row = row.bg(rgb(palette.hover_bg));
        }
        row = row.child(
            div()
                .flex_1()
                .min_w(px(0.))
                .truncate()
                .child(label),
        );
        if selected {
            row = row.child(
                div()
                    .flex_none()
                    .text_sm()
                    .text_color(rgb(palette.slate))
                    .child("✓"),
            );
        }
        row
    }

    // -- Render ---------------------------------------------------------------

    pub(super) fn render_controls(
        &mut self,
        palette: Palette,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        // A sheet opened for an earlier conversation must not
        // survive into the new one: drop it (and the poc.rs project
        // caption mirror) before anything renders.
        self.controls_drop_stale_sheet();
        let selected = self.state.selected.clone();
        // Composer area only: the new-thread sheet or the selected
        // thread's pickers. Pending request cards live in the
        // timeline's sticky trailing strip (`render_pending_rows`),
        // rendered exactly once per frame there — never here too.
        // poc.rs renders this inside the composer area (already
        // px16 + gap2), so no horizontal padding here: rows align
        // with the composer box edges.
        let mut column = div().flex().flex_col().gap(px(8.)).w_full();
        let mut any = false;
        if let Some(sheet) = self.controls.new_sheet.clone() {
            column = column.child(self.render_new_sheet(&sheet, palette, cx));
            any = true;
        } else if let Some(key) = &selected {
            column = column.child(self.render_pickers(key, palette, cx));
            any = true;
        }
        if any {
            column
        } else {
            div()
        }
    }

    /// True when the selected thread (exact scoped key, linked
    /// included) has a pending request to show in the sticky strip.
    pub(super) fn controls_pending_visible(&self) -> bool {
        self.state
            .selected
            .as_deref()
            .is_some_and(|key| self.controls.pending_visible(key))
    }

    /// The sticky trailing pending rows for the timeline area:
    /// poc.rs places this immediately after the scrollable
    /// transcript and before the composer. Renders only the
    /// selected thread's requests (exact scoped key; linked keys
    /// included — the actor routes their responds over the verified
    /// peer client, so controls treat every key alike), using the
    /// same cards, chips, dedicated answer composers, pending
    /// fields, busy/dedup marks, and probes as before. Empty (a
    /// zero-height div) when nothing is pending for the selection,
    /// and never a card for another thread: other keys' requests
    /// stay stored per key until their thread is selected.
    pub(super) fn render_pending_rows(
        &mut self,
        palette: Palette,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        // Same stale-sheet retirement `render_controls` performs,
        // so a sheet from an earlier conversation never shows for
        // even one frame beside this strip (`render_controls`
        // re-checks idempotently later in the frame).
        self.controls_drop_stale_sheet();
        let Some(key) = self.state.selected.clone() else {
            self.controls.sync_pending_scroll(None);
            return div();
        };
        let requests = self.controls.requests.get(&key).cloned().unwrap_or_default();
        if requests.is_empty() {
            self.controls.sync_pending_scroll(None);
            return div();
        }
        // One shared scroll handle for every key/request: reset
        // it to the top when the strip's scoped key or request
        // ids differ from what it last showed (navigation, a new
        // or resolved request), and leave it alone for re-renders
        // of the same strip.
        let ids: Vec<String> = requests.iter().map(|r| r.id.clone()).collect();
        self.controls.sync_pending_scroll(Some((&key, &ids)));
        // Fold typed answer drafts in before completeness checks
        // (the same sync the composer-area render used to do).
        for request in &requests {
            self.controls_sync_answer_drafts(&key, &request.id, cx);
        }
        let mut column = div().flex().flex_col().gap(px(8.)).w_full();
        for request in &requests {
            column = column.child(self.render_request_card(&key, request, palette, cx));
        }
        // Strip and open menu shrink together: at 820×560 both must
        // fit the window, so each keeps its own scroll inside the
        // smaller bound instead of pushing the composer offscreen.
        let menu_open = self
            .controls
            .catalogs
            .get(&key)
            .is_some_and(|kc| kc.open.is_some());
        div()
            .flex_none()
            .w_full()
            .px(px(16.))
            .py(px(8.))
            .border_t_1()
            .border_color(rgb(palette.border))
            .bg(rgb(palette.paper))
            .child(
                div()
                    .id("poc-pending-rows")
                    .w_full()
                    .max_h(px(if menu_open {
                        PENDING_MAX_H_WITH_MENU
                    } else {
                        PENDING_MAX_H
                    }))
                    .overflow_y_scroll()
                    .track_scroll(&self.controls.pending_scroll)
                    .child(column),
            )
    }

    fn render_request_card(
        &mut self,
        key: &str,
        request: &Request,
        palette: Palette,
        cx: &mut Context<Self>,
    ) -> gpui::Div {
        let pending = self.controls.is_pending(key, &request.id);
        let mut card = div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .w_full()
            .p(px(12.))
            .rounded_lg()
            .border_1()
            .border_color(rgb(palette.indigo))
            .bg(rgb(palette.mist))
            .child(
                div()
                    .text_sm()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(palette.navy))
                    .child(request.title.clone()),
            );
        if !request.detail.trim().is_empty() {
            card = card.child(
                div()
                    .text_sm()
                    .text_color(rgb(palette.slate))
                    .child(request.detail.clone()),
            );
        }
        if request.questions.is_empty() {
            // Approval request.
            let approve_key = key.to_string();
            let approve_req = request.id.clone();
            let approve = self
                .pill(
                    "approve".to_string(),
                    if pending {
                        "Sending…".to_string()
                    } else {
                        "Approve".to_string()
                    },
                    false,
                    pending,
                    palette,
                )
                .text_color(if pending {
                    rgb(palette.slate)
                } else {
                    rgb(palette.on_button)
                });
            let approve = if pending {
                approve.bg(rgb(palette.hover_bg))
            } else {
                approve
                    .bg(rgb(palette.button))
                    .font_weight(FontWeight::SEMIBOLD)
                    .on_click(cx.listener(move |this, _ev, _window, cx| {
                        this.controls_submit(&approve_key, &approve_req, Answer::Approve, cx);
                    }))
            };
            let deny_key = key.to_string();
            let deny_req = request.id.clone();
            let deny = self
                .pill(
                    "deny".to_string(),
                    "Deny".to_string(),
                    false,
                    pending,
                    palette,
                )
                .border_color(rgb(palette.error_border))
                .text_color(rgb(palette.error_text));
            let deny = if pending {
                deny
            } else {
                deny.on_click(cx.listener(move |this, _ev, _window, cx| {
                    this.controls_submit(&deny_key, &deny_req, Answer::Deny, cx);
                }))
            };
            card = card.child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(self.with_probe(approve, "approve", cx))
                    .child(self.with_probe(deny, "deny", cx)),
            );
        } else {
            // Questions live in a height-bounded scroll region; the
            // submit row stays outside it, inside the card, so
            // scrolling the questions never moves it. A
            // fixture-size card fits the strip bound outright; a
            // taller card's submit row is reached by scrolling
            // the strip.
            let scroll_handle = self.request_scroll_handle(key, &request.id);
            let mut questions = div().flex().flex_col().gap(px(8.)).w_full();
            for (q_idx, question) in request.questions.iter().enumerate() {
                questions = questions.child(
                    div()
                        .text_sm()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(palette.navy))
                        .child(question.prompt.clone()),
                );
                let mut options = div().flex().flex_wrap().items_center().gap_2();
                for (o_idx, option) in question.options.iter().enumerate() {
                    let probe = format!("answer-{q_idx}-{o_idx}");
                    // Chips show the option label; toggling submits
                    // the option value.
                    let selected = self.controls.is_selected(
                        key,
                        &request.id,
                        &question.id,
                        &option.value,
                    );
                    let label = if selected {
                        format!("✓ {}", option.label)
                    } else {
                        option.label.clone()
                    };
                    let opt_key = key.to_string();
                    let opt_req = request.id.clone();
                    let opt_question = question.clone();
                    let opt_value = option.value.clone();
                    let chip = self.pill(probe.clone(), label, selected, pending, palette);
                    let chip = if pending {
                        chip
                    } else {
                        chip.on_click(cx.listener(move |this, _ev, _window, cx| {
                            this.controls_toggle_option(
                                &opt_key,
                                &opt_req,
                                &opt_question,
                                &opt_value,
                                cx,
                            );
                        }))
                    };
                    options = options.child(self.with_probe(chip, &probe, cx));
                }
                questions = questions.child(options);
                // Typed free text for this question, only where the
                // wire allows a custom answer.
                if question.allow_custom_answer {
                    let composer = self
                        .controls
                        .answer_composers
                        .get(&(key.to_string(), request.id.clone(), question.id.clone()))
                        .cloned();
                    let answer_label =
                        if question.required == Some(true)
                            || (!question.multiple && question.required.is_none())
                        {
                            "Your answer"
                        } else {
                            "Your answer (optional)"
                        };
                    let mut block = div().flex().flex_col().gap_1().child(
                        div()
                            .text_xs()
                            .text_color(rgb(palette.slate))
                            .child(answer_label),
                    );
                    block = match composer {
                        Some(entity) => block.child(
                            div()
                                .w_full()
                                .px(px(8.))
                                .py(px(4.))
                                .rounded_md()
                                .border_1()
                                .border_color(rgb(palette.border))
                                .bg(rgb(palette.paper))
                                .child(entity),
                        ),
                        None => block.child(
                            div()
                                .text_xs()
                                .text_color(rgb(palette.slate))
                                .child("Answer text unavailable."),
                        ),
                    };
                    questions = questions.child(block);
                }
            }
            card = card.child(
                div()
                    .id(format!("poc-controls-questions:{}", request.id))
                    .w_full()
                    .max_h(px(QUESTIONS_MAX_H))
                    .overflow_y_scroll()
                    .track_scroll(&scroll_handle)
                    .child(questions),
            );
            let complete = self.controls.input_answer(key, &request.id).is_some();
            let disabled = pending || !complete;
            let submit_key = key.to_string();
            let submit_req = request.id.clone();
            let submit = self.pill(
                "submit-input".to_string(),
                if pending {
                    "Sending…".to_string()
                } else {
                    "Submit answer".to_string()
                },
                false,
                disabled,
                palette,
            );
            let submit = if disabled {
                submit
            } else {
                submit
                    .bg(rgb(palette.button))
                    .text_color(rgb(palette.on_button))
                    .font_weight(FontWeight::SEMIBOLD)
                    .on_click(cx.listener(move |this, _ev, _window, cx| {
                        this.controls_submit_input(&submit_key, &submit_req, cx);
                    }))
            };
            card = card.child(div().flex().items_center().child(self.with_probe(
                submit,
                "submit-input",
                cx,
            )));
        }
        if let Some(error) = self
            .controls
            .response_errors
            .get(&(key.to_string(), request.id.clone()))
        {
            card = card.child(
                div()
                    .text_xs()
                    .text_color(rgb(palette.error_text))
                    .child(error.clone()),
            );
        }
        card
    }

    fn render_new_sheet(
        &mut self,
        sheet: &NewSheet,
        palette: Palette,
        cx: &mut Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        let project_name = self
            .state
            .projects
            .iter()
            .find(|p| p.id == sheet.project_id)
            .map(|p| p.name.clone())
            .unwrap_or_else(|| sheet.project_id.clone());
        let mut card = div()
            .id("poc-new-sheet")
            .flex()
            .flex_col()
            .gap(px(8.))
            .w_full()
            .p(px(12.))
            .rounded_lg()
            .border_1()
            .border_color(rgb(palette.indigo))
            .bg(rgb(palette.mist));
        if let Some(handle) = self.controls.sheet_focus.clone() {
            card = card.track_focus(&handle);
        }
        // Clicking anywhere in the sheet focuses it for Enter/Escape.
        let focus_handle = self.controls.sheet_focus.clone();
        card = card
            .on_click(cx.listener(move |_this, _ev, window, cx| {
                if let Some(handle) = &focus_handle {
                    window.focus(handle, cx);
                }
            }))
            .on_key_down(cx.listener(|this, ev: &KeyDownEvent, _window, cx| {
                if ev.keystroke.key == "enter" {
                    this.controls_confirm_new(cx);
                } else if ev.keystroke.key == "escape" {
                    this.controls_dismiss_new(cx);
                }
            }))
            .child(
                div()
                    .text_sm()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(palette.navy))
                    .child("New thread"),
            )
            .child(
                div()
                    .text_xs()
                    .text_color(rgb(palette.slate))
                    .child(format!(
                        "In {project_name}. Provider, model and modes apply to the first message."
                    )),
            )
            .child(self.render_pickers("", palette, cx));
        let dismiss = self
            .pill(
                "dismiss-new".to_string(),
                "Cancel".to_string(),
                false,
                false,
                palette,
            )
            .border_1()
            .border_color(rgb(palette.border))
            .on_click(cx.listener(|this, _ev, _window, cx| {
                cx.stop_propagation();
                this.controls_dismiss_new(cx);
            }));
        let create = self
            .pill(
                "create".to_string(),
                "Create thread".to_string(),
                false,
                false,
                palette,
            )
            .bg(rgb(palette.button))
            .text_color(rgb(palette.on_button))
            .font_weight(FontWeight::SEMIBOLD)
            .on_click(cx.listener(|this, _ev, _window, cx| {
                cx.stop_propagation();
                this.controls_confirm_new(cx);
            }));
        card.child(
            div()
                .flex()
                .items_center()
                .justify_end()
                .gap_2()
                .child(self.with_probe(dismiss, "dismiss-new", cx))
                .child(self.with_probe(create, "create", cx)),
        )
    }

    /// Picker row for `key` (`""` = new-thread context). Labels fall
    /// back to the named thread's shell metadata when the catalog
    /// carries no current value (e.g. Demo or offline).
    fn render_pickers(&mut self, key: &str, palette: Palette, cx: &mut Context<Self>) -> gpui::Div {
        let kc = self.controls.catalogs.get(key).cloned().unwrap_or_default();
        let meta = if key.is_empty() {
            None
        } else {
            self.state.thread_by_id(key).map(|t| {
                (
                    t.meta.provider.clone(),
                    t.meta.model.clone(),
                    t.meta.effort.clone(),
                    t.meta.runtime_mode.clone(),
                    t.meta.interaction_mode.clone(),
                )
            })
        };
        let clean = |v: &Option<String>| {
            v.as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };
        let (m_provider, m_model, m_effort, m_runtime, m_interaction) = match &meta {
            Some((a, b, c, d, e)) => (clean(a), clean(b), clean(c), clean(d), clean(e)),
            None => (None, None, None, None, None),
        };
        let has_messages = !key.is_empty() && self.state.has_messages(key);
        let driver_locked = kc.catalog.as_ref().is_some_and(|catalog| {
            self.controls
                .driver_lock(key, kc.current.as_ref(), Some(has_messages), catalog)
                .is_some()
        });
        // One nowrap line: at the 736px lane (minus composer
        // padding and Send) the value-only chips fit outright;
        // below it they shrink and truncate instead of wrapping.
        let mut row = div().flex().items_center().gap(px(4.)).w_full().min_w(px(0.));
        for kind in [
            MenuKind::Provider,
            MenuKind::Model,
            MenuKind::Effort,
            MenuKind::Runtime,
            MenuKind::Interaction,
        ] {
            let enabled = self.controls_menu_enabled(key, kind);
            let open = kc.open == Some(kind);
            // (kind prefix, real selected value, muted suffix,
            // value truncation bound). The prefix is not painted;
            // `ghost_trigger` carries it in the accessible label
            // ("Provider: …", "Model: …") and any long-value
            // tooltip. Caps fit the five value-only chips on one
            // line at lane width beside Send (model at the web
            // compact trigger's `max-w-42`); the shrinkable row
            // absorbs anything still longer.
            let (prefix, value, suffix, max_value_w): (&'static str, String, &'static str, f32) =
                match kind {
                    MenuKind::Provider => (
                        "Provider",
                        kc.provider_label(m_provider.as_deref()),
                        if driver_locked { "· locked" } else { "" },
                        144.,
                    ),
                    MenuKind::Model => (
                        "Model",
                        kc.model_label(m_model.as_deref()),
                        "",
                        168.,
                    ),
                    MenuKind::Effort => (
                        "Effort",
                        kc.effort_label(m_effort.as_deref()),
                        "",
                        96.,
                    ),
                    MenuKind::Runtime => (
                        "Runtime",
                        kc.runtime_label(m_runtime.as_deref()),
                        "",
                        120.,
                    ),
                    MenuKind::Interaction => (
                        "Interaction",
                        kc.interaction_label(m_interaction.as_deref()),
                        "",
                        112.,
                    ),
                };
            let key_clone = key.to_string();
            let selector = self
                .ghost_trigger(GhostTrigger {
                    id: kind.probe().to_string(),
                    prefix,
                    value,
                    suffix,
                    chevron: enabled,
                    open,
                    enabled,
                    max_value_w,
                    palette,
                })
                .on_click(cx.listener(move |this, _ev, _window, cx| {
                    this.controls_toggle_menu(&key_clone, kind, cx);
                }));
            row = row.child(self.with_probe(selector, kind.probe(), cx));
        }
        let mut column = div().flex().flex_col().gap(px(6.)).w_full();
        // Open menu first, above the trigger row (like the web
        // popups, which open upward from the composer footer):
        // inline in flow (never clipped, options stay
        // clickable at their painted center), styled as the web
        // popover: a rounded, bordered `--popover` surface capped
        // at the web picker's `max-w-90` (360px) with a muted
        // kind heading and vertical 28px rows. The selected row
        // is the effective displayed value (pick, else current,
        // else metadata), marked with a check — an untouched
        // picker still shows what is in effect.
        if let Some(kind) = kc.open {
            let base = kind.probe();
            let (heading, options): (&'static str, Vec<(String, String, bool)>) = match kind {
                MenuKind::Provider => {
                    let effective = kc.display_provider_id();
                    (
                        "Provider",
                        self.controls
                            .provider_options_for(key, has_messages)
                            .iter()
                            .map(|(id, label)| {
                                (id.clone(), label.clone(), effective.as_ref() == Some(id))
                            })
                            .collect(),
                    )
                }
                MenuKind::Model => {
                    let effective = kc.display_model_id();
                    (
                        "Model",
                        kc.model_options()
                            .iter()
                            .map(|(id, label)| {
                                (id.clone(), label.clone(), effective.as_ref() == Some(id))
                            })
                            .collect(),
                    )
                }
                MenuKind::Effort => {
                    let effective = kc.effort_label(m_effort.as_deref());
                    (
                        "Effort",
                        kc.effort_options()
                            .iter()
                            .map(|e| (e.clone(), e.clone(), &effective == e))
                            .collect(),
                    )
                }
                MenuKind::Runtime => {
                    let effective = kc.runtime_label(m_runtime.as_deref());
                    (
                        "Runtime",
                        self.controls
                            .runtime_options_for(key)
                            .iter()
                            .map(|m| (m.clone(), m.clone(), &effective == m))
                            .collect(),
                    )
                }
                MenuKind::Interaction => {
                    let effective = kc.interaction_label(m_interaction.as_deref());
                    (
                        "Interaction",
                        catalog::interaction_modes()
                            .iter()
                            .map(|m| (m.clone(), m.clone(), &effective == m))
                            .collect(),
                    )
                }
            };
            // Height-bounded scroll region inside the surface:
            // fixture menus fit outright; huge catalogs scroll
            // here instead of pushing the composer offscreen. The
            // bound shrinks while the pending strip is visible
            // (that strip shrinks too) so both fit 820×560.
            let scroll_handle = self.menu_scroll_handle(key, kind);
            let menu_max_h = if self.controls.pending_visible(key) {
                MENU_MAX_H_WITH_PENDING
            } else {
                MENU_MAX_H
            };
            let mut rows = div()
                .id(format!("poc-controls-menu-{base}"))
                .flex()
                .flex_col()
                .gap(px(1.))
                .w_full()
                .max_h(px(menu_max_h))
                .overflow_y_scroll()
                .track_scroll(&scroll_handle);
            for (i, (value, label, selected)) in options.iter().enumerate() {
                let probe = format!("{base}-{i}");
                let pick_key = key.to_string();
                let pick_value = value.clone();
                let option = self
                    .menu_row(probe.clone(), label.clone(), *selected, palette)
                    .on_click(cx.listener(move |this, _ev, _window, cx| {
                        this.controls_pick(&pick_key, kind, pick_value.clone(), cx);
                    }));
                rows = rows.child(self.with_probe(option, &probe, cx));
            }
            column = column.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .w_full()
                    .max_w(px(360.))
                    .p(px(4.))
                    .rounded_lg()
                    .border_1()
                    .border_color(rgb(palette.border))
                    .bg(rgb(Self::popover_bg(palette)))
                    .child(
                        div()
                            .px(px(8.))
                            .py(px(2.))
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(rgb(palette.slate))
                            .child(heading),
                    )
                    .child(rows),
            );
        }
        column.child(row)
    }

    /// Harness hook for actions.rs: 0-based index of `value` (by wire
    /// value) in the active picker's option list, or `None`. The
    /// active picker is the new-thread sheet's (`""`) while the sheet
    /// is open, else the selected thread's. Read-only.
    pub(super) fn action_index(&self, kind: &str, value: &str) -> Option<usize> {
        let key = if self.controls.new_sheet.is_some() {
            String::new()
        } else {
            self.state.selected.clone()?
        };
        let has_messages = !key.is_empty() && self.state.has_messages(&key);
        self.controls.action_index(&key, has_messages, kind, value)
    }

    /// Harness hook for actions.rs: `Some(("approval" | "input", busy))`
    /// for the request currently rendered for the selected thread,
    /// else `None`. Read-only.
    pub(super) fn action_pending(&self) -> Option<(&'static str, bool)> {
        let key = self.state.selected.as_ref()?;
        self.controls.pending_kind(key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::requests::QuestionOption;
    use serde_json::json;

    fn catalog() -> Catalog {
        Catalog {
            providers: vec![
                Provider {
                    id: "p1".to_string(),
                    label: "Provider One".to_string(),
                    models: vec![
                        Model {
                            id: "m1".to_string(),
                            label: "Model One".to_string(),
                            efforts: vec!["low".to_string(), "high".to_string()],
                            ..Model::default()
                        },
                        Model {
                            id: "m2".to_string(),
                            label: "Model Two".to_string(),
                            efforts: Vec::new(),
                            ..Model::default()
                        },
                    ],
                    driver: "driver-a".to_string(),
                    picker_ready: true,
                    supported_runtime_modes: Vec::new(),
                    max_runtime_mode: None,
                },
                Provider {
                    id: "p2".to_string(),
                    label: "Provider Two".to_string(),
                    models: vec![Model {
                        id: "m3".to_string(),
                        label: "Model Three".to_string(),
                        efforts: vec!["auto".to_string()],
                        ..Model::default()
                    }],
                    driver: "driver-b".to_string(),
                    picker_ready: true,
                    supported_runtime_modes: Vec::new(),
                    max_runtime_mode: None,
                },
            ],
        }
    }

    /// A second instance of p1's driver, for driver-lock tests.
    fn same_driver_provider() -> Provider {
        Provider {
            id: "p1b".to_string(),
            label: "Provider One B".to_string(),
            models: vec![Model {
                id: "m4".to_string(),
                label: "Model Four".to_string(),
                efforts: Vec::new(),
                ..Model::default()
            }],
            driver: "driver-a".to_string(),
            picker_ready: true,
            supported_runtime_modes: Vec::new(),
            max_runtime_mode: None,
        }
    }

    fn current() -> Value {
        catalog::choose(&catalog(), None, "p1", "m1", Some("low")).expect("valid choose")
    }

    fn kc(controls: &Controls, key: &str) -> KeyCatalog {
        controls.catalogs.get(key).cloned().unwrap_or_default()
    }

    #[test]
    fn untouched_choice_is_default_and_scoped_per_key() {
        let mut controls = Controls::default();
        controls.apply_catalog("t1", Some(catalog()), Some(current()));
        assert_eq!(controls.choice_for("t1", false), Choice::default());
        assert_eq!(controls.choice_for("other", false), Choice::default());
        controls.catalogs.get_mut("t1").expect("kc").runtime = Some("auto".to_string());
        assert_eq!(controls.choice_for("other", false), Choice::default());
        assert_eq!(
            controls.choice_for("t1", false).runtime.as_deref(),
            Some("auto")
        );
    }

    #[test]
    fn model_pick_emits_choose_result() {
        let mut controls = Controls::default();
        let cat = catalog();
        controls.apply_catalog("t1", Some(cat.clone()), Some(current()));
        controls
            .catalogs
            .get_mut("t1")
            .expect("kc")
            .set_model("m2".to_string());
        let choice = controls.choice_for("t1", false);
        let expected =
            catalog::choose(&cat, Some(&current()), "p1", "m2", None).expect("valid choose");
        assert_eq!(choice.model, Some(expected));
    }

    #[test]
    fn provider_pick_cascades_and_locked_provider_cannot_switch() {
        let mut controls = Controls::default();
        controls.apply_catalog("t1", Some(catalog()), Some(current()));
        {
            let key = controls.catalogs.get_mut("t1").expect("kc");
            key.set_model("m1".to_string());
            key.effort = Some("high".to_string());
            key.set_provider("p2".to_string());
            assert!(key.model.is_none(), "provider pick resets model pick");
            assert!(key.effort.is_none(), "provider pick resets effort pick");
        }
        // Locked (has messages): p2 pick is ignored in the choice and
        // the fallback model is invalid for p1, so nothing emits.
        let locked_choice = controls.choice_for("t1", true);
        assert_eq!(locked_choice.model, None, "locked provider never switches");
        // Unlocked: the same pick emits the p2 selection.
        assert!(controls.choice_for("t1", false).model.is_some());
    }

    #[test]
    fn catalog_refresh_clears_picks_equal_to_current() {
        let mut controls = Controls::default();
        controls.apply_catalog("t1", Some(catalog()), Some(current()));
        controls.catalogs.get_mut("t1").expect("kc").runtime = Some("auto".to_string());
        // Refresh whose current already carries that runtime.
        let mut refreshed = current();
        if let Some(obj) = refreshed.as_object_mut() {
            obj.insert("runtimeMode".to_string(), json!("auto"));
        }
        controls.apply_catalog("t1", Some(catalog()), Some(refreshed));
        assert_eq!(controls.choice_for("t1", false).runtime, None);
        assert!(kc(&controls, "t1").runtime.is_none());
    }

    #[test]
    fn runtime_and_interaction_emit_only_when_different() {
        let mut controls = Controls::default();
        let mut cur = current();
        if let Some(obj) = cur.as_object_mut() {
            obj.insert("runtimeMode".to_string(), json!("auto"));
            obj.insert("interactionMode".to_string(), json!("plan"));
        }
        controls.apply_catalog("t1", Some(catalog()), Some(cur));
        {
            let key = controls.catalogs.get_mut("t1").expect("kc");
            key.runtime = Some("auto".to_string());
            key.interaction = Some("default".to_string());
        }
        let choice = controls.choice_for("t1", false);
        assert_eq!(choice.runtime, None, "same-as-current runtime is no edit");
        assert_eq!(choice.interaction.as_deref(), Some("default"));
    }

    #[test]
    fn unavailable_catalog_emits_no_stale_edits_and_clears_picks() {
        let mut controls = Controls::default();
        controls.apply_catalog("t1", Some(catalog()), Some(current()));
        {
            let key = controls.catalogs.get_mut("t1").expect("kc");
            key.set_model("m2".to_string());
            key.runtime = Some("auto".to_string());
            key.interaction = Some("plan".to_string());
        }
        // Catalog loss clears every pick made against it: nothing
        // stale may dispatch afterwards, modes included.
        controls.apply_catalog("t1", None, None);
        let cleared = kc(&controls, "t1");
        assert!(cleared.provider.is_none());
        assert!(cleared.model.is_none());
        assert!(cleared.runtime.is_none());
        assert!(cleared.interaction.is_none());
        assert_eq!(controls.choice_for("t1", false), Choice::default());
        assert!(controls.runtime_options_for("t1").is_empty());
        assert_eq!(cleared.provider_label(None), "Unavailable");
        // Read-only fallback label: the safe default, no menu.
        assert_eq!(cleared.runtime_label(None), "approval-required");
        // Even a directly-set stale pick cannot dispatch without a
        // catalog (defense in depth at the choice boundary).
        controls.catalogs.get_mut("t1").expect("kc").runtime = Some("auto".to_string());
        assert_eq!(controls.choice_for("t1", false), Choice::default());
    }

    fn approval() -> Request {
        Request {
            id: "req-1".to_string(),
            title: "Run command".to_string(),
            detail: "cargo test".to_string(),
            questions: Vec::new(),
        }
    }

    fn qoption(value: &str) -> QuestionOption {
        QuestionOption { label: value.to_string(), value: value.to_string() }
    }

    fn input_request() -> Request {
        Request {
            id: "req-2".to_string(),
            title: "Questions".to_string(),
            detail: String::new(),
            questions: vec![
                Question {
                    id: "scope".to_string(),
                    prompt: "Scope?".to_string(),
                    options: vec![qoption("a"), qoption("b")],
                    multiple: false,
                    required: None,
                    min_selections: None,
                    allow_custom_answer: true,
                    initial_answer: None,
                },
                Question {
                    id: "extras".to_string(),
                    prompt: "Extras?".to_string(),
                    options: vec![qoption("x"), qoption("y")],
                    multiple: true,
                    required: None,
                    min_selections: None,
                    allow_custom_answer: true,
                    initial_answer: None,
                },
            ],
        }
    }

    #[test]
    fn toggle_single_replaces_multi_accumulates() {
        let mut controls = Controls::default();
        let request = input_request();
        let _ = controls.apply_requests("t1", vec![request.clone()]);
        let q0 = &request.questions[0];
        let q1 = &request.questions[1];
        controls.toggle_option("t1", "req-2", q0, "a");
        controls.toggle_option("t1", "req-2", q0, "b");
        assert!(controls.is_selected("t1", "req-2", "scope", "b"));
        assert!(!controls.is_selected("t1", "req-2", "scope", "a"));
        controls.toggle_option("t1", "req-2", q1, "y");
        controls.toggle_option("t1", "req-2", q1, "x");
        assert!(controls.is_selected("t1", "req-2", "extras", "x"));
        assert!(controls.is_selected("t1", "req-2", "extras", "y"));
        // Per-key isolation.
        assert!(!controls.is_selected("t2", "req-2", "extras", "x"));
    }

    #[test]
    fn input_answer_requires_all_questions_and_orders_values() {
        let mut controls = Controls::default();
        let request = input_request();
        let _ = controls.apply_requests("t1", vec![request.clone()]);
        assert!(
            controls.input_answer("t1", "req-2").is_none(),
            "unanswered questions block submit"
        );
        controls.toggle_option("t1", "req-2", &request.questions[0], "b");
        controls.toggle_option("t1", "req-2", &request.questions[1], "y");
        controls.toggle_option("t1", "req-2", &request.questions[1], "x");
        controls
            .free_texts
            .entry(("t1".to_string(), "req-2".to_string()))
            .or_default()
            .insert("extras".to_string(), "note".to_string());
        let Some(Answer::Input(map)) = controls.input_answer("t1", "req-2") else {
            panic!("complete answer");
        };
        assert_eq!(map["scope"], vec!["b".to_string()]);
        assert_eq!(
            map["extras"],
            vec!["note".to_string()],
            "custom text replaces option picks (mutually exclusive)"
        );
        // Single-select free text replaces the option pick.
        controls
            .free_texts
            .entry(("t1".to_string(), "req-2".to_string()))
            .or_default()
            .insert("scope".to_string(), "custom scope".to_string());
        let Some(Answer::Input(map)) = controls.input_answer("t1", "req-2") else {
            panic!("complete answer");
        };
        assert_eq!(map["scope"], vec!["custom scope".to_string()]);
    }

    #[test]
    fn custom_and_option_are_mutually_exclusive_and_frozen_when_pending() {
        let mut controls = Controls::default();
        let request = input_request();
        let _ = controls.apply_requests("t1", vec![request.clone()]);
        let question = &request.questions[0];
        // Custom text clears option picks.
        controls.toggle_option("t1", "req-2", question, "a");
        controls.set_free_text("t1", "req-2", question, "custom");
        assert!(!controls.is_selected("t1", "req-2", "scope", "a"));
        // Picking an option clears custom text.
        controls.toggle_option("t1", "req-2", question, "b");
        assert!(controls.is_selected("t1", "req-2", "scope", "b"));
        assert!(
            controls
                .free_texts
                .get(&("t1".to_string(), "req-2".to_string()))
                .and_then(|m| m.get("scope"))
                .is_none(),
            "option pick drops the custom draft"
        );
        // While pending submit, neither edit lands.
        assert!(controls.try_mark_pending("t1", "req-2"));
        controls.toggle_option("t1", "req-2", question, "a");
        assert!(controls.is_selected("t1", "req-2", "scope", "b"));
        assert!(!controls.is_selected("t1", "req-2", "scope", "a"));
        controls.set_free_text("t1", "req-2", question, "late");
        assert!(
            controls
                .free_texts
                .get(&("t1".to_string(), "req-2".to_string()))
                .and_then(|m| m.get("scope"))
                .is_none(),
            "free text frozen while pending"
        );
    }

    #[test]
    fn input_answer_enforces_required_min_and_custom_rules() {
        // Optional single-select may be skipped; absent-required
        // multi-select may answer empty.
        let mut controls = Controls::default();
        let mut request = input_request();
        request.questions[0].required = Some(false);
        let _ = controls.apply_requests("t1", vec![request.clone()]);
        let Some(Answer::Input(map)) = controls.input_answer("t1", "req-2") else {
            panic!("optional questions complete unanswered");
        };
        assert!(!map.contains_key("scope"), "skipped optional single-select");
        assert_eq!(map["extras"], Vec::<String>::new());

        // Required multi-select minimum: partial blocks, minimum
        // passes, custom text cannot substitute.
        let mut controls = Controls::default();
        let mut request = input_request();
        request.questions[1].required = Some(true);
        request.questions[1].min_selections = Some(2);
        let _ = controls.apply_requests("t1", vec![request.clone()]);
        controls.toggle_option("t1", "req-2", &request.questions[0], "a");
        controls.toggle_option("t1", "req-2", &request.questions[1], "x");
        assert!(controls.input_answer("t1", "req-2").is_none(), "below minimum blocks");
        controls.set_free_text("t1", "req-2", &request.questions[1], "note");
        assert!(
            controls.input_answer("t1", "req-2").is_none(),
            "custom text cannot satisfy a required minimum"
        );
        controls.toggle_option("t1", "req-2", &request.questions[1], "y");
        assert!(controls.input_answer("t1", "req-2").is_none(), "one checked still blocks");
        controls.toggle_option("t1", "req-2", &request.questions[1], "x");
        assert!(controls.input_answer("t1", "req-2").is_some(), "minimum met completes");

        // allowCustomAnswer=false: free text is never stored.
        let mut controls = Controls::default();
        let mut request = input_request();
        request.questions[0].allow_custom_answer = false;
        let _ = controls.apply_requests("t1", vec![request.clone()]);
        controls.set_free_text("t1", "req-2", &request.questions[0], "custom");
        assert!(controls.input_answer("t1", "req-2").is_none());
        controls.toggle_option("t1", "req-2", &request.questions[0], "a");
        let Some(Answer::Input(map)) = controls.input_answer("t1", "req-2") else {
            panic!("option answer completes");
        };
        assert_eq!(map["scope"], vec!["a".to_string()]);
    }

    #[test]
    fn initial_answer_seeds_custom_draft_once() {
        let mut controls = Controls::default();
        let mut request = input_request();
        request.questions[0].initial_answer = Some("seeded".to_string());
        request.questions[1].initial_answer = Some("ignored".to_string());
        request.questions[1].allow_custom_answer = false;
        let _ = controls.apply_requests("t1", vec![request.clone()]);
        let texts = &controls.free_texts[&("t1".to_string(), "req-2".to_string())];
        assert_eq!(texts["scope"], "seeded");
        assert!(!texts.contains_key("extras"), "no seed where custom is forbidden");
        let Some(Answer::Input(map)) = controls.input_answer("t1", "req-2") else {
            panic!("seeded draft completes the single-select");
        };
        assert_eq!(map["scope"], vec!["seeded".to_string()]);
        // A later re-apply never reseeds over the user's draft.
        controls
            .free_texts
            .get_mut(&("t1".to_string(), "req-2".to_string()))
            .expect("texts")
            .insert("scope".to_string(), "typed".to_string());
        let _ = controls.apply_requests("t1", vec![request]);
        assert_eq!(
            controls.free_texts[&("t1".to_string(), "req-2".to_string())]["scope"],
            "typed"
        );
    }

    #[test]
    fn submit_once_guard_and_response_retry_semantics() {
        let mut controls = Controls::default();
        let _ = controls.apply_requests("t1", vec![approval()]);
        assert!(controls.try_mark_pending("t1", "req-1"));
        assert!(
            !controls.try_mark_pending("t1", "req-1"),
            "rapid resubmit blocked"
        );
        // Error: pending cleared (retry allowed), request kept.
        controls.apply_response("t1", "req-1", Some("try again".to_string()));
        assert!(!controls.is_pending("t1", "req-1"));
        assert_eq!(
            controls.requests["t1"].len(),
            1,
            "errored request stays for retry"
        );
        assert!(controls.try_mark_pending("t1", "req-1"), "retry can resend");
        // Success: request and all its state removed.
        controls.apply_response("t1", "req-1", None);
        assert!(controls.requests["t1"].is_empty());
        assert!(!controls.is_pending("t1", "req-1"));
    }

    #[test]
    fn requests_replace_prunes_stale_request_state() {
        let mut controls = Controls::default();
        let _ = controls.apply_requests("t1", vec![approval(), input_request()]);
        assert!(controls.try_mark_pending("t1", "req-1"));
        let _ = controls.apply_requests("t1", vec![input_request()]);
        assert!(
            !controls.is_pending("t1", "req-1"),
            "vanished request pruned"
        );
        assert_eq!(controls.requests["t1"].len(), 1);
        // Other keys untouched.
        let _ = controls.apply_requests("t2", vec![approval()]);
        let _ = controls.apply_requests("t1", Vec::new());
        assert_eq!(controls.requests["t2"].len(), 1);
    }

    #[test]
    fn current_extraction_accepts_common_spellings() {
        let value = json!({
            "modelSelection": {
                "instanceId": "p9",
                "model": "m9",
                "options": [{"id": "effort", "value": "high"}],
                "runtimeMode": "auto",
                "interactionMode": "plan"
            }
        });
        assert_eq!(current_provider(&value).as_deref(), Some("p9"));
        assert_eq!(current_model(&value).as_deref(), Some("m9"));
        assert_eq!(current_effort(&value).as_deref(), Some("high"));
        assert_eq!(current_runtime(&value).as_deref(), Some("auto"));
        assert_eq!(current_interaction(&value).as_deref(), Some("plan"));
        let flat = json!({"providerId": "p1", "modelId": "m1", "effort": "low"});
        assert_eq!(current_provider(&flat).as_deref(), Some("p1"));
        assert_eq!(current_effort(&flat).as_deref(), Some("low"));
    }

    #[test]
    fn action_index_maps_wire_values_to_menu_positions() {
        let mut controls = Controls::default();
        controls.apply_catalog("t1", Some(catalog()), Some(current()));
        assert_eq!(controls.action_index("t1", false, "provider", "p2"), Some(1));
        assert_eq!(controls.action_index("t1", false, "providerId", "p1"), Some(0));
        assert_eq!(controls.action_index("t1", false, "model", "m2"), Some(1));
        assert_eq!(controls.action_index("t1", false, "effort", "high"), Some(1));
        // Runtime positions come from the displayed provider's
        // allowed modes — the same list the menu renders, the pick
        // guard validates, and the choice emits from.
        let allowed = controls.runtime_options_for("t1");
        assert!(!allowed.is_empty(), "default provider allows modes");
        let last = allowed.last().expect("non-empty").clone();
        assert_eq!(
            controls.action_index("t1", false, "runtime", &last),
            Some(allowed.len() - 1)
        );
        assert_eq!(controls.action_index("t1", false, "runtime", "nope"), None);
        let interaction_pos = catalog::interaction_modes()
            .iter()
            .position(|m| m == "plan")
            .expect("plan is an interaction mode");
        assert_eq!(
            controls.action_index("t1", false, "interactionMode", "plan"),
            Some(interaction_pos)
        );
        assert_eq!(controls.action_index("t1", false, "provider", "nope"), None);
        assert_eq!(controls.action_index("t1", false, "bogus", "p1"), None);
        assert_eq!(controls.action_index("other", false, "provider", "p1"), None);
        // Model options follow the displayed provider pick.
        controls
            .catalogs
            .get_mut("t1")
            .expect("kc")
            .set_provider("p2".to_string());
        assert_eq!(controls.action_index("t1", false, "model", "m3"), Some(0));
        assert_eq!(controls.action_index("t1", false, "model", "m1"), None);
    }

    #[test]
    fn policy_lock_overrides_has_messages_fallback() {
        let mut controls = Controls::default();
        controls.apply_catalog("t1", Some(catalog()), Some(current()));
        controls
            .catalogs
            .get_mut("t1")
            .expect("kc")
            .set_provider("p2".to_string());
        // No policy: has_messages=true locks (fallback), false does not.
        assert!(controls.choice_for("t1", true).model.is_none());
        assert!(controls.choice_for("t1", false).model.is_some());
        // Policy started without handoff locks even with no messages.
        controls.apply_policy("t1", true, false, None);
        assert!(controls.choice_for("t1", false).model.is_none());
        // Handoff support unlocks even with messages.
        controls.apply_policy("t1", true, true, None);
        assert!(controls.choice_for("t1", true).model.is_some());
        // Not started never locks.
        controls.apply_policy("t1", false, false, None);
        assert!(controls.choice_for("t1", true).model.is_some());
    }

    #[test]
    fn setup_required_providers_are_never_offered_or_picked() {
        let mut cat = catalog();
        cat.providers[1].picker_ready = false;
        let mut controls = Controls::default();
        controls.apply_catalog("t1", Some(cat.clone()), Some(current()));
        assert_eq!(
            controls.provider_options_for("t1", false).len(),
            1,
            "only picker-ready providers are offered"
        );
        assert_eq!(controls.action_index("t1", false, "provider", "p2"), None);
        // A stale pick of the setup-required provider is dropped on
        // the next catalog application.
        controls
            .catalogs
            .get_mut("t1")
            .expect("kc")
            .set_provider("p2".to_string());
        controls.apply_catalog("t1", Some(cat), Some(current()));
        assert!(kc(&controls, "t1").provider.is_none());
    }

    #[test]
    fn new_thread_explicit_picks_emit_even_when_equal_to_fallback() {
        let mut controls = Controls::default();
        let mut cur = current();
        if let Some(obj) = cur.as_object_mut() {
            obj.insert("runtimeMode".to_string(), json!("approval-required"));
        }
        controls.apply_catalog("", Some(catalog()), Some(cur.clone()));
        {
            let key = controls.catalogs.get_mut("").expect("kc");
            // Re-picking exactly the fallback values on the sheet.
            key.runtime = Some("approval-required".to_string());
            key.set_model("m1".to_string());
            key.effort = Some("low".to_string());
        }
        let choice = controls.choice_for("", false);
        assert_eq!(
            choice.runtime.as_deref(),
            Some("approval-required"),
            "explicit creation choice emits even when equal to fallback"
        );
        assert_eq!(
            choice.model,
            Some(catalog::choose(&catalog(), Some(&cur), "p1", "m1", Some("low")).expect("choose"))
        );
        // The same picks on an existing thread are no-edits.
        controls.apply_catalog("t1", Some(catalog()), Some(cur.clone()));
        {
            let key = controls.catalogs.get_mut("t1").expect("kc");
            key.runtime = Some("approval-required".to_string());
            key.set_model("m1".to_string());
            key.effort = Some("low".to_string());
        }
        let existing = controls.choice_for("t1", false);
        assert_eq!(existing.runtime, None);
        assert_eq!(existing.model, None);
    }

    #[test]
    fn touched_mode_cannot_bleed_across_keys_sends_or_reload() {
        let mut controls = Controls::default();
        controls.apply_catalog("t1", Some(catalog()), Some(current()));
        controls.apply_catalog("t2", Some(catalog()), Some(current()));
        controls.catalogs.get_mut("t1").expect("kc").runtime =
            Some("approval-required".to_string());
        assert_eq!(
            controls.choice_for("t1", false).runtime.as_deref(),
            Some("approval-required")
        );
        assert_eq!(
            controls.choice_for("t2", false).runtime,
            None,
            "a pick on one key never appears in another key's choice"
        );
        // The send applied it: the reload current now carries the
        // mode, so the pick becomes a no-edit and is cleared.
        let mut applied = current();
        if let Some(obj) = applied.as_object_mut() {
            obj.insert("runtimeMode".to_string(), json!("approval-required"));
        }
        controls.apply_catalog("t1", Some(catalog()), Some(applied));
        assert!(
            kc(&controls, "t1").runtime.is_none(),
            "reload clears applied pick"
        );
        assert_eq!(controls.choice_for("t1", false).runtime, None);
    }

    #[test]
    fn unknown_modes_label_unavailable_and_default_is_approval_required() {
        let mut controls = Controls::default();
        controls.apply_catalog("t1", Some(catalog()), None);
        assert_eq!(
            kc(&controls, "t1").runtime_label(None),
            "approval-required",
            "new-thread default label is the safe mode, never full-access"
        );
        let mut cur = current();
        if let Some(obj) = cur.as_object_mut() {
            obj.insert("runtimeMode".to_string(), json!("some-future-mode"));
            obj.insert("interactionMode".to_string(), json!("some-future-mode"));
        }
        controls.apply_catalog("t1", Some(catalog()), Some(cur));
        let key = kc(&controls, "t1");
        assert_eq!(key.runtime_label(None), "Unavailable");
        assert_eq!(key.interaction_label(None), "Unavailable");
    }

    #[test]
    fn pending_kind_reports_rendered_request_and_busy() {
        let mut controls = Controls::default();
        assert_eq!(controls.pending_kind("t1"), None);
        let _ = controls.apply_requests("t1", vec![approval()]);
        assert_eq!(controls.pending_kind("t1"), Some(("approval", false)));
        assert!(controls.try_mark_pending("t1", "req-1"));
        assert_eq!(controls.pending_kind("t1"), Some(("approval", true)));
        let _ = controls.apply_requests("t2", vec![input_request()]);
        assert_eq!(controls.pending_kind("t2"), Some(("input", false)));
        assert_eq!(controls.pending_kind("t3"), None);
    }

    #[test]
    fn pending_visible_is_scoped_to_the_exact_key() {
        // The sticky strip renders only for the selected key: a
        // request stored for another (or linked) thread must never
        // make this thread's strip appear, and clearing one key
        // leaves the others untouched.
        let mut controls = Controls::default();
        assert!(!controls.pending_visible("t1"));
        let _ = controls.apply_requests("t1", vec![approval()]);
        let _ = controls.apply_requests("linked\u{0}t1", vec![input_request()]);
        assert!(controls.pending_visible("t1"));
        assert!(controls.pending_visible("linked\u{0}t1"));
        assert!(!controls.pending_visible("t2"));
        assert!(!controls.pending_visible(""));
        controls.apply_response("t1", "req-1", None);
        assert!(!controls.pending_visible("t1"), "resolved card clears");
        assert!(
            controls.pending_visible("linked\u{0}t1"),
            "clearing one key never clears another"
        );
        let _ = controls.apply_requests("linked\u{0}t1", Vec::new());
        assert!(!controls.pending_visible("linked\u{0}t1"));
    }

    #[test]
    fn pending_scroll_resets_when_shown_key_or_requests_change() {
        // The strip's one scroll handle is shared across scoped
        // keys and requests: a scrolled-down offset must not hide
        // the start of the next thread's (or next) prompt, while
        // re-renders of the same strip keep the user's scroll.
        let mut controls = Controls::default();
        let _ = controls.apply_requests("t1", vec![approval()]);
        let _ = controls.apply_requests("t2", vec![input_request()]);
        let top = gpui::Point::new(px(0.), px(0.));
        let scrolled = gpui::Point::new(px(0.), px(-120.));
        let t1_ids = vec!["req-1".to_string()];
        let t2_ids = vec!["req-2".to_string()];

        controls.sync_pending_scroll(Some(("t1", &t1_ids)));
        assert_eq!(controls.pending_scroll.offset(), top);
        // User scrolls the long prompt, then a re-render of the
        // same strip (pick/draft edit) keeps that offset.
        controls.pending_scroll.set_offset(scrolled);
        controls.sync_pending_scroll(Some(("t1", &t1_ids)));
        assert_eq!(
            controls.pending_scroll.offset(),
            scrolled,
            "same strip keeps its scroll"
        );
        // Navigation to another scoped key resets to the top.
        controls.sync_pending_scroll(Some(("t2", &t2_ids)));
        assert_eq!(
            controls.pending_scroll.offset(),
            top,
            "new scoped key opens at the top"
        );
        // A request change under the same key also resets.
        controls.pending_scroll.set_offset(scrolled);
        let t2_ids_two = vec!["req-2".to_string(), "req-1".to_string()];
        controls.sync_pending_scroll(Some(("t2", &t2_ids_two)));
        assert_eq!(
            controls.pending_scroll.offset(),
            top,
            "changed request list opens at the top"
        );
        // Clearing the strip (empty/unselected) forgets the shown
        // identity, so returning to the same prompt starts at the
        // top instead of the old offset.
        controls.pending_scroll.set_offset(scrolled);
        controls.sync_pending_scroll(None);
        assert_eq!(controls.pending_scroll.offset(), top);
        controls.pending_scroll.set_offset(scrolled);
        controls.sync_pending_scroll(Some(("t2", &t2_ids_two)));
        assert_eq!(controls.pending_scroll.offset(), top);
    }

    #[test]
    fn started_without_handoff_locks_runtime_instance_then_driver() {
        let mut cat = catalog();
        cat.providers.push(same_driver_provider());
        let mut controls = Controls::default();
        controls.apply_catalog("t1", Some(cat.clone()), Some(current()));
        // A question edit in progress: lock-driven pick drops must
        // never touch it.
        let request = input_request();
        let _ = controls.apply_requests("t1", vec![request.clone()]);
        controls.toggle_option("t1", "req-2", &request.questions[0], "a");
        // Runtime evidence: only the exact runtime instance p1 is
        // offered or emittable — same-driver p1b included in the
        // block — while its own model edits stay allowed.
        controls.apply_policy("t1", true, false, Some("p1".to_string()));
        let offered: Vec<String> = controls
            .provider_options_for("t1", false)
            .iter()
            .map(|(id, _)| id.clone())
            .collect();
        assert_eq!(offered, vec!["p1".to_string()]);
        assert_eq!(controls.action_index("t1", false, "provider", "p1"), Some(0));
        assert_eq!(controls.action_index("t1", false, "provider", "p1b"), None);
        assert_eq!(controls.action_index("t1", false, "provider", "p2"), None);
        controls
            .catalogs
            .get_mut("t1")
            .expect("kc")
            .set_provider("p1b".to_string());
        assert!(controls.choice_for("t1", false).model.is_none());
        {
            let key = controls.catalogs.get_mut("t1").expect("kc");
            key.set_provider("p1".to_string());
            key.set_model("m2".to_string());
        }
        let expected =
            catalog::choose(&cat, Some(&current()), "p1", "m2", None).expect("valid choose");
        assert_eq!(controls.choice_for("t1", false).model, Some(expected));
        // A stale cross-instance pick is dropped on catalog
        // refresh; the question edit survives it untouched.
        controls
            .catalogs
            .get_mut("t1")
            .expect("kc")
            .set_provider("p1b".to_string());
        controls.apply_catalog("t1", Some(cat.clone()), Some(current()));
        assert!(kc(&controls, "t1").provider.is_none());
        assert!(controls.is_selected("t1", "req-2", "scope", "a"));
        // No runtime evidence: the driver lock alone applies, so
        // same-driver p1b is offered and emittable again while
        // cross-driver p2 stays blocked.
        controls.apply_policy("t1", true, false, None);
        let offered: Vec<String> = controls
            .provider_options_for("t1", false)
            .iter()
            .map(|(id, _)| id.clone())
            .collect();
        assert_eq!(offered, vec!["p1".to_string(), "p1b".to_string()]);
        assert_eq!(controls.action_index("t1", false, "provider", "p1b"), Some(1));
        assert_eq!(controls.action_index("t1", false, "provider", "p2"), None);
        controls
            .catalogs
            .get_mut("t1")
            .expect("kc")
            .set_provider("p1b".to_string());
        let expected =
            catalog::choose(&cat, Some(&current()), "p1b", "m4", None).expect("valid choose");
        assert_eq!(controls.choice_for("t1", false).model, Some(expected));
        // A stale cross-driver pick is dropped on catalog refresh.
        controls
            .catalogs
            .get_mut("t1")
            .expect("kc")
            .set_provider("p2".to_string());
        controls.apply_catalog("t1", Some(cat), Some(current()));
        assert!(kc(&controls, "t1").provider.is_none());
        assert!(controls.is_selected("t1", "req-2", "scope", "a"));
        // Handoff support lifts both locks entirely, runtime
        // evidence included.
        controls.apply_policy("t1", true, true, Some("p1".to_string()));
        controls
            .catalogs
            .get_mut("t1")
            .expect("kc")
            .set_provider("p2".to_string());
        assert!(controls.choice_for("t1", true).model.is_some());
    }

    #[test]
    fn new_sheet_untouched_sends_displayed_ready_provider_and_model() {
        let mut controls = Controls::default();
        let cat = catalog();
        controls.apply_catalog("", Some(cat.clone()), None);
        // Displayed defaults: first picker-ready provider, its
        // first model — and creation sends exactly that, untouched.
        let key = kc(&controls, "");
        assert_eq!(key.display_provider_id().as_deref(), Some("p1"));
        assert_eq!(key.display_model_id().as_deref(), Some("m1"));
        let choice = controls.choice_for("", false);
        assert_eq!(
            choice.model,
            Some(catalog::choose(&cat, None, "p1", "m1", None).expect("valid choose")),
            "untouched sheet explicitly sends the displayed selection"
        );
        assert_eq!(choice.runtime, None, "untouched modes stay server defaults");
        // When the first provider is setup-required, the displayed
        // (and sent) default is the first ready one instead.
        let mut cat2 = catalog();
        cat2.providers[0].picker_ready = false;
        let mut controls2 = Controls::default();
        controls2.apply_catalog("", Some(cat2.clone()), None);
        assert_eq!(kc(&controls2, "").display_provider_id().as_deref(), Some("p2"));
        assert_eq!(
            controls2.choice_for("", false).model,
            Some(catalog::choose(&cat2, None, "p2", "m3", None).expect("valid choose"))
        );
        // No ready provider at all: nothing explicit is sent.
        let mut cat3 = catalog();
        cat3.providers.iter_mut().for_each(|p| p.picker_ready = false);
        let mut controls3 = Controls::default();
        controls3.apply_catalog("", Some(cat3), None);
        assert_eq!(controls3.choice_for("", false), Choice::default());
    }

    #[test]
    fn disallowed_runtime_pick_never_dispatches() {
        let mut controls = Controls::default();
        controls.apply_catalog("t1", Some(catalog()), Some(current()));
        let allowed = controls.runtime_options_for("t1");
        assert!(!allowed.is_empty());
        // A mode outside the displayed provider's allowed set is
        // refused at the choice boundary even if stored.
        controls.catalogs.get_mut("t1").expect("kc").runtime =
            Some("not-a-mode".to_string());
        assert_eq!(controls.choice_for("t1", false).runtime, None);
        assert_eq!(controls.action_index("t1", false, "runtime", "not-a-mode"), None);
        assert_eq!(kc(&controls, "t1").runtime_label(None), "Unavailable");
        // Catalog refresh drops it from storage too.
        controls.apply_catalog("t1", Some(catalog()), Some(current()));
        assert!(kc(&controls, "t1").runtime.is_none());
    }

    #[test]
    fn provider_supported_and_ceiling_modes_bound_the_picker() {
        // The displayed provider supports only approval-required and
        // the managed ceiling is auto-accept-edits: the picker, the
        // guard list, action_index, and the choice all see exactly
        // that intersection.
        let mut cat = catalog();
        cat.providers[0].supported_runtime_modes =
            vec!["approval-required".to_string(), "auto".to_string()];
        cat.providers[0].max_runtime_mode = Some("auto-accept-edits".to_string());
        let mut controls = Controls::default();
        controls.apply_catalog("t1", Some(cat), Some(current()));
        assert_eq!(
            controls.runtime_options_for("t1"),
            vec!["approval-required".to_string()]
        );
        assert_eq!(controls.action_index("t1", false, "runtime", "auto"), None);
        controls.catalogs.get_mut("t1").expect("kc").runtime =
            Some("auto".to_string());
        assert_eq!(controls.choice_for("t1", false).runtime, None);
        assert_eq!(kc(&controls, "t1").runtime_label(None), "Unavailable");
    }

    #[test]
    fn sheet_goes_stale_when_conversation_changes() {
        let mut controls = Controls::default();
        assert!(!controls.sheet_stale_for(Some("t1")), "no sheet, never stale");
        controls.open_sheet("proj-a".to_string(), Some("t1".to_string()));
        assert!(!controls.sheet_stale_for(Some("t1")));
        assert!(controls.sheet_stale_for(Some("t2")), "conversation changed");
        assert!(controls.sheet_stale_for(None), "selection cleared");
        // A sheet opened with no selection is stale once one appears.
        let mut controls2 = Controls::default();
        controls2.open_sheet("proj-a".to_string(), None);
        assert!(!controls2.sheet_stale_for(None));
        assert!(controls2.sheet_stale_for(Some("t9")));
    }
}

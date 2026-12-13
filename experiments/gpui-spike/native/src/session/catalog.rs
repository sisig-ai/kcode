//! Provider/model catalog and validated model selection for one
//! connected environment.
//!
//! The live catalog source is the unary `server.getConfig` RPC
//! (`WsServerGetConfigRpc` -> `ServerConfig.providers`, the same
//! `ServerProvider` snapshots the web client's config stream carries;
//! see `packages/contracts/src/server.ts` and `apps/server/src/ws.ts`).
//! [`fetch`] calls it on the session's own already-validated client,
//! bounded by [`CATALOG_CALL_TIMEOUT`], and decodes only the fields a
//! picker needs: instance id, display label, model slugs/names, and
//! each model's reasoning-effort choices. Auth fields, endpoints, and
//! provider config are never read into the catalog, and failures map
//! to one fixed safe message — raw server errors never surface.
//!
//! Selection rules mirror the web client:
//!
//! - Providers the user turned off (`enabled: false`) are not offered
//!   (`isProviderInstancePickerVisible` in `providerInstances.ts`);
//!   the remaining picker-ready computation is kept as metadata.
//! - A model slug resolves by exact slug, then case-insensitive name,
//!   then case-insensitive alias, then the per-driver slug alias map
//!   (`resolveSelectableModel` in `packages/shared/src/model.ts`).
//! - Effort choices come from the model's option descriptors, never a
//!   hardcoded list: the `reasoning`-role select descriptor first,
//!   then the known reasoning ids in `REASONING_EFFORT_OPTION_IDS`
//!   order (`threadExecution.ts`). Compact snapshots that carry
//!   `optionProfileId` resolve through the top-level
//!   `modelCapabilityProfiles` table (`expandProviderModelCapabilities`).
//! - Re-picking the current provider+model keeps its other options;
//!   any other pick starts without options, then applies the chosen
//!   effort (`pickModelSelection` in `packages/shared/src/model.ts`).
//! - Hidden models in settings preferences are dropped (custom models
//!   are rebuilt from settings, as in `getAppModelOptionsForInstance`).
//! - Runtime modes a provider may run in are its
//!   `supportedRuntimeModes` (absent or empty means every contract
//!   mode, `resolveCompatibleRuntimeMode` in `runtimeModeConfig.ts`),
//!   narrowed by the managed-policy ceiling
//!   `managedPolicy.limits.maxRuntimeMode` (modes ranked above the
//!   ceiling are denied, `isRuntimeModeAbove` in `providerPolicy.ts`);
//!   [`allowed_runtime_modes`] applies both filters in contract
//!   order. The ceiling is top-level config, so decode copies it
//!   onto each provider.
//!
//! Mid-thread provider locking follows `deriveLockedProvider` /
//! `threadHasStarted` (ChatView.logic.ts / chatThreadActions.ts): a
//! thread that has started locks its provider. Electron locks at the
//! driver level (other instances of the same driver stay selectable,
//! and a handoff-capable thread is exempt); [`provider_locked`] takes
//! no catalog or runtime, so it collapses the rule to "started and the
//! current selection names an instance". Callers that need the exact
//! driver-level rule must compare drivers themselves.
//!
//! Thread mode commands are the orchestration commands
//! `thread.runtime-mode.set` / `thread.interaction-mode.set` built by
//! `setThreadRuntimeMode` / `setThreadInteractionMode` in
//! `packages/client-runtime/src/operations/commands.ts`, with the
//! command id frozen into each payload at build time.
//!
//! Limitations: workspace-snapshot models (per-cwd catalogs) and
//! model-order preferences are not applied — machine models only, in
//! server order. Prompt-injected effort values (for example Claude
//! ultrathink) are not offered as effort choices. A manually built
//! catalog without descriptor metadata falls back to the canonical
//! `reasoningEffort` option id.

use std::time::Duration;

use serde_json::{json, Map, Value};

/// Unary tag returning the connected environment's `ServerConfig`.
const GET_CONFIG_TAG: &str = "server.getConfig";
/// Bound on the catalog call, matching the dispatch timeout in
/// `commands`: long enough for a config load, short enough that a
/// hung server cannot stall the picker forever.
const CATALOG_CALL_TIMEOUT: Duration = Duration::from_secs(15);
/// The one message a failed catalog fetch ever surfaces.
const CATALOG_LOAD_FAILED: &str = "model catalog could not be loaded";

const PROVIDER_REQUIRED: &str = "provider is required";
const UNKNOWN_PROVIDER: &str = "unknown provider";
const MODEL_REQUIRED: &str = "model is required";
const UNKNOWN_MODEL: &str = "unknown model";
const UNKNOWN_EFFORT: &str = "unknown effort";
const EFFORT_UNSUPPORTED: &str = "model does not offer effort options";
const THREAD_REQUIRED: &str = "thread is required";
const UNKNOWN_RUNTIME_MODE: &str = "unknown runtime mode";
const UNKNOWN_INTERACTION_MODE: &str = "unknown interaction mode";

/// Runtime modes from `providerPolicy.ts` (`RuntimeMode`), in contract
/// order from safest to widest.
const RUNTIME_MODES: [&str; 4] = [
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
];
/// Interaction modes from `providerPolicy.ts` (`ProviderInteractionMode`).
const INTERACTION_MODES: [&str; 2] = ["default", "plan"];

/// Select-descriptor ids that carry the reasoning effort, in the
/// client-runtime's resolution order (`REASONING_EFFORT_OPTION_IDS`).
/// A descriptor with `role: "reasoning"` outranks every id here.
const REASONING_EFFORT_OPTION_IDS: [&str; 7] = [
    "reasoningEffort",
    "effort",
    "reasoning",
    "variant",
    "reasoning_effort",
    "thinking_level",
    "thought_level",
];
/// Option id written for a chosen effort when a manually built catalog
/// carries no descriptor metadata.
const DEFAULT_EFFORT_OPTION_ID: &str = "reasoningEffort";
/// Custom-model slugs longer than this are dropped, matching the web
/// client's `MAX_CUSTOM_MODEL_LENGTH`.
const MAX_CUSTOM_MODEL_LENGTH: usize = 256;

/// The providers offered by one connected environment, in server order.
#[derive(Clone, Debug, Default)]
pub struct Catalog {
    pub providers: Vec<Provider>,
}

/// One provider instance. `id` is the instance id a model selection
/// routes to, never the driver kind.
#[derive(Clone, Debug, Default)]
pub struct Provider {
    pub id: String,
    pub label: String,
    pub models: Vec<Model>,
    /// Driver kind from the snapshot (`""` when the wire omitted it).
    pub(crate) driver: String,
    /// Electron's picker-ready rule (`isProviderInstancePickerReady`):
    /// ready, warning with usable sub-providers, retained models, or a
    /// signed-in warning. Metadata only; [`choose`] validates against
    /// catalog membership, so a not-ready provider stays choosable
    /// here and the UI owns any setup affordance.
    #[allow(dead_code)]
    pub(crate) picker_ready: bool,
    /// Wire `supportedRuntimeModes`, trimmed strings in wire order.
    /// Empty (absent, `[]`, or a manually built provider) means the
    /// provider supports every contract runtime mode; unknown
    /// entries never match a contract mode (see
    /// [`allowed_runtime_modes`]).
    pub(crate) supported_runtime_modes: Vec<String>,
    /// Managed-policy ceiling copied at decode from the top-level
    /// `managedPolicy.limits.maxRuntimeMode` of the same `ServerConfig`;
    /// `None` (absent, invalid, or a manually built provider) means
    /// no ceiling. Only a known contract mode is ever stored.
    pub(crate) max_runtime_mode: Option<String>,
}

/// One model offered by a provider. `id` is the slug a model selection
/// carries; `efforts` holds the reasoning descriptor's choice ids in
/// descriptor order (empty when the model offers no effort control).
#[derive(Clone, Debug, Default)]
pub struct Model {
    pub id: String,
    pub label: String,
    pub efforts: Vec<String>,
    /// The reasoning descriptor's option id, written into a selection
    /// when an effort is picked (`""` on manually built models).
    pub(crate) effort_option_id: String,
    /// Wire aliases for slug resolution.
    pub(crate) aliases: Vec<String>,
    /// Sub-provider grouping name from the snapshot (`""` when none).
    #[allow(dead_code)]
    pub(crate) sub_provider: String,
}

// Equality covers only the picker-visible fields above; internal
// metadata (driver, aliases, descriptor ids) never makes two catalogs
// of the same offerings unequal.
impl PartialEq for Catalog {
    fn eq(&self, other: &Self) -> bool {
        self.providers == other.providers
    }
}

impl PartialEq for Provider {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id && self.label == other.label && self.models == other.models
    }
}

impl PartialEq for Model {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id && self.label == other.label && self.efforts == other.efforts
    }
}

/// A picker's pending choice: the validated model selection (as built
/// by [`choose`]) plus the runtime/interaction modes to persist on a
/// thread with [`modes`]. `None` modes mean "leave unchanged".
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Choice {
    pub model: Option<Value>,
    pub runtime: Option<String>,
    pub interaction: Option<String>,
}

/// Fetch the connected environment's provider/model catalog with one
/// bounded `server.getConfig` call on `client` (the session's own
/// validated client). A reply naming a different environment than the
/// client's descriptor is refused. Every failure — timeout, refusal,
/// malformed reply — maps to [`CATALOG_LOAD_FAILED`]; no server body,
/// credential, or transport detail reaches the error.
pub async fn fetch(client: &kcode_rpc::Client) -> Result<Catalog, String> {
    let value = tokio::time::timeout(CATALOG_CALL_TIMEOUT, client.call(GET_CONFIG_TAG, json!({})))
        .await
        .map_err(|_| CATALOG_LOAD_FAILED.to_string())?
        .map_err(|_| CATALOG_LOAD_FAILED.to_string())?;
    if let Some(environment) = value
        .pointer("/environment/environmentId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if environment != client.descriptor().environment_id {
            return Err(CATALOG_LOAD_FAILED.to_string());
        }
    }
    decode_catalog(&value)
}

/// Validate a provider/model/effort pick against `catalog` and build
/// the wire model selection `{instanceId, model, options?}`. The
/// model slug resolves by exact slug, name, alias, then the driver
/// slug-alias map (see the module docs); an effort must be one of the
/// model's catalog efforts. Re-picking the current provider+model
/// preserves its other options (a new effort replaces the old effort
/// entry); any other pick starts bare, then applies the effort.
/// Options render in the canonical `[{id, value}]` array form and are
/// omitted when empty. Errors are fixed strings, echoing no input.
pub fn choose(
    catalog: &Catalog,
    current: Option<&Value>,
    provider: &str,
    model: &str,
    effort: Option<&str>,
) -> Result<Value, String> {
    let provider_id = provider.trim();
    if provider_id.is_empty() {
        return Err(PROVIDER_REQUIRED.to_string());
    }
    let Some(provider_entry) = catalog.providers.iter().find(|p| p.id == provider_id) else {
        return Err(UNKNOWN_PROVIDER.to_string());
    };
    let wanted = model.trim();
    if wanted.is_empty() {
        return Err(MODEL_REQUIRED.to_string());
    }
    let Some(picked) = resolve_model(provider_entry, wanted) else {
        return Err(UNKNOWN_MODEL.to_string());
    };

    let effort = match effort {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(UNKNOWN_EFFORT.to_string());
            }
            if picked.efforts.is_empty() {
                return Err(EFFORT_UNSUPPORTED.to_string());
            }
            match picked
                .efforts
                .iter()
                .find(|candidate| candidate.as_str() == trimmed)
                .or_else(|| {
                    picked
                        .efforts
                        .iter()
                        .find(|candidate| candidate.eq_ignore_ascii_case(trimmed))
                }) {
                Some(canonical) => Some(canonical.clone()),
                None => return Err(UNKNOWN_EFFORT.to_string()),
            }
        }
    };

    let same_model = current.is_some_and(|selection| {
        current_instance(selection).as_deref() == Some(provider_entry.id.as_str())
            && selection
                .get("model")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|m| !m.is_empty())
                .is_some_and(|current_model| {
                    current_model == picked.id.as_str()
                        || resolve_model(provider_entry, current_model)
                            .is_some_and(|resolved| resolved.id == picked.id)
                })
    });
    let mut entries: Vec<(String, Value)> = if same_model {
        current
            .and_then(|selection| selection.get("options"))
            .map(normalize_options)
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    if let Some(effort) = effort {
        let descriptor_id = if picked.effort_option_id.trim().is_empty() {
            DEFAULT_EFFORT_OPTION_ID.to_string()
        } else {
            picked.effort_option_id.clone()
        };
        entries.retain(|(id, _)| !REASONING_EFFORT_OPTION_IDS.contains(&id.as_str()));
        entries.push((descriptor_id, Value::String(effort)));
    }

    let mut selection = Map::new();
    selection.insert(
        "instanceId".to_string(),
        Value::String(provider_entry.id.clone()),
    );
    selection.insert("model".to_string(), Value::String(picked.id.clone()));
    if !entries.is_empty() {
        selection.insert(
            "options".to_string(),
            Value::Array(
                entries
                    .into_iter()
                    .map(|(id, value)| json!({ "id": id, "value": value }))
                    .collect(),
            ),
        );
    }
    Ok(Value::Object(selection))
}

/// Build the frozen orchestration commands that persist a choice's
/// changed modes on `thread`: `thread.runtime-mode.set` for a present
/// `choice.runtime`, then `thread.interaction-mode.set` for a present
/// `choice.interaction`. Absent modes emit nothing; the model field is
/// not persisted here (the caller sends the [`choose`] selection).
/// Each commandId is generated once, at build time. Unknown modes or
/// an empty thread id are errors.
pub fn modes(thread: &str, choice: &Choice) -> Result<Vec<Value>, String> {
    let thread_id = thread.trim();
    if thread_id.is_empty() {
        return Err(THREAD_REQUIRED.to_string());
    }
    let mut commands = Vec::new();
    if let Some(runtime) = &choice.runtime {
        let runtime = runtime.trim();
        if !RUNTIME_MODES.contains(&runtime) {
            return Err(UNKNOWN_RUNTIME_MODE.to_string());
        }
        commands.push(json!({
            "type": "thread.runtime-mode.set",
            "commandId": new_id(),
            "threadId": thread_id,
            "runtimeMode": runtime,
        }));
    }
    if let Some(interaction) = &choice.interaction {
        let interaction = interaction.trim();
        if !INTERACTION_MODES.contains(&interaction) {
            return Err(UNKNOWN_INTERACTION_MODE.to_string());
        }
        commands.push(json!({
            "type": "thread.interaction-mode.set",
            "commandId": new_id(),
            "threadId": thread_id,
            "interactionMode": interaction,
        }));
    }
    Ok(commands)
}

/// True when the provider of `current` is locked against switching:
/// the thread has messages (Electron's started test also counts a
/// latest run or a live runtime, which `has_messages` must fold in)
/// and the current selection names a provider instance. See the
/// module docs for the driver-level rule this collapses.
pub fn provider_locked(current: Option<&Value>, has_messages: bool) -> bool {
    has_messages && current.and_then(current_instance).is_some()
}

/// Runtime modes a thread may run in, safest first (contract order).
pub fn runtime_modes() -> Vec<String> {
    RUNTIME_MODES.iter().map(|mode| mode.to_string()).collect()
}

/// Runtime modes `provider` may run in, safest first (contract
/// order): [`runtime_modes`] filtered to the provider's
/// `supportedRuntimeModes` (absent or empty = every mode, as in
/// `resolveCompatibleRuntimeMode`), then narrowed to modes not
/// ranked above the managed-policy ceiling
/// `managedPolicy.limits.maxRuntimeMode` (`isRuntimeModeAbove`).
/// Unknown supported entries match nothing; an unknown or absent
/// ceiling imposes no cap.
pub fn allowed_runtime_modes(provider: &Provider) -> Vec<String> {
    let ceiling_rank = provider
        .max_runtime_mode
        .as_deref()
        .map(str::trim)
        .and_then(|mode| RUNTIME_MODES.iter().position(|known| *known == mode));
    RUNTIME_MODES
        .iter()
        .enumerate()
        .filter(|(rank, mode)| {
            (provider.supported_runtime_modes.is_empty()
                || provider
                    .supported_runtime_modes
                    .iter()
                    .any(|supported| supported.trim() == **mode))
                && ceiling_rank.is_none_or(|ceiling| *rank <= ceiling)
        })
        .map(|(_, mode)| mode.to_string())
        .collect()
}

/// Interaction modes a thread may run in (contract order).
pub fn interaction_modes() -> Vec<String> {
    INTERACTION_MODES
        .iter()
        .map(|mode| mode.to_string())
        .collect()
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Trimmed non-empty string field of a wire object.
fn str_field(raw: &Value, key: &str) -> Option<String> {
    raw.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Provider instance named by a model selection: the canonical
/// `instanceId`, falling back to the legacy `provider`/`providerId`
/// spellings (the same fallback the contracts decode applies).
fn current_instance(selection: &Value) -> Option<String> {
    ["instanceId", "provider", "providerId"]
        .iter()
        .find_map(|key| str_field(selection, key))
}

/// Decode a `ServerConfig` reply (or a bare providers array) into a
/// [`Catalog`]. Only cloned picker fields survive; every other wire
/// key — auth, endpoints, provider config, usage limits — is dropped.
fn decode_catalog(value: &Value) -> Result<Catalog, String> {
    let root = catalog_root(value);
    let raw_providers = if let Some(list) = root.as_array() {
        list
    } else if let Some(list) = root.get("providers").and_then(Value::as_array) {
        list
    } else {
        return Err(CATALOG_LOAD_FAILED.to_string());
    };
    let profiles = root
        .get("modelCapabilityProfiles")
        .and_then(Value::as_object)
        .or_else(|| {
            value
                .get("modelCapabilityProfiles")
                .and_then(Value::as_object)
        });
    let settings = root.get("settings");
    // Top-level managed-policy ceiling (`ServerConfig.managedPolicy`),
    // copied onto each provider: [`allowed_runtime_modes`] takes only
    // a provider. Root first, then the outer envelope (the same
    // fallback `modelCapabilityProfiles` uses); only a known contract
    // mode counts.
    let max_runtime_mode = root
        .pointer("/managedPolicy/limits/maxRuntimeMode")
        .or_else(|| value.pointer("/managedPolicy/limits/maxRuntimeMode"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|mode| RUNTIME_MODES.contains(mode))
        .map(str::to_string);
    let mut providers = Vec::new();
    for raw in raw_providers {
        if let Some(provider) =
            decode_provider(raw, profiles, settings, max_runtime_mode.as_deref())
        {
            if !providers.iter().any(|p: &Provider| p.id == provider.id) {
                providers.push(provider);
            }
        }
    }
    Ok(Catalog { providers })
}

/// The object carrying `providers`: the value itself, or its `config`
/// member (stream snapshot envelopes nest the config one level down).
fn catalog_root(value: &Value) -> &Value {
    if value.is_array() || value.get("providers").is_some() {
        return value;
    }
    value
        .get("config")
        .filter(|c| c.is_object())
        .unwrap_or(value)
}

fn decode_provider(
    raw: &Value,
    profiles: Option<&Map<String, Value>>,
    settings: Option<&Value>,
    max_runtime_mode: Option<&str>,
) -> Option<Provider> {
    let id = str_field(raw, "instanceId")?;
    // Turned-off instances are not offered by the picker.
    if raw.get("enabled").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    let driver = str_field(raw, "driver").unwrap_or_default();
    let label = provider_label(raw, &id, &driver);
    let hidden = hidden_models(settings, &id);
    let mut models: Vec<Model> = Vec::new();
    if let Some(raw_models) = raw.get("models").and_then(Value::as_array) {
        for raw_model in raw_models {
            if let Some(model) = decode_model(raw_model, profiles, &hidden) {
                if !models.iter().any(|m: &Model| m.id == model.id) {
                    models.push(model);
                }
            }
        }
    }
    // Custom models are rebuilt from settings because snapshots can
    // lag removals; entries already on the wire keep their row.
    for model in custom_models(settings, &id, profiles) {
        if !models.iter().any(|m: &Model| m.id == model.id) {
            models.push(model);
        }
    }
    let picker_ready = is_picker_ready(raw);
    let supported_runtime_modes = raw
        .get("supportedRuntimeModes")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|mode| mode.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Some(Provider {
        id,
        label,
        models,
        driver,
        picker_ready,
        supported_runtime_modes,
        max_runtime_mode: max_runtime_mode.map(str::to_string),
    })
}

fn decode_model(
    raw: &Value,
    profiles: Option<&Map<String, Value>>,
    hidden: &[String],
) -> Option<Model> {
    let slug = str_field(raw, "slug")?;
    let is_custom = raw.get("isCustom").and_then(Value::as_bool) == Some(true);
    if !is_custom && hidden.iter().any(|h| h == &slug) {
        return None;
    }
    let label = str_field(raw, "name")
        .or_else(|| str_field(raw, "shortName"))
        .unwrap_or_else(|| slug.clone());
    let (efforts, effort_option_id) = effort_choices(raw.get("capabilities"), profiles);
    let aliases = raw
        .get("aliases")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|a| a.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Some(Model {
        id: slug,
        label,
        efforts,
        effort_option_id,
        aliases,
        sub_provider: str_field(raw, "subProvider").unwrap_or_default(),
    })
}

/// Settings-rebuilt custom models for one instance: string slugs or
/// `{slug, name, capabilities}` entries under
/// `providerInstances[<id>].config.customModels`. Nothing else in the
/// instance config is read.
fn custom_models(
    settings: Option<&Value>,
    instance_id: &str,
    profiles: Option<&Map<String, Value>>,
) -> Vec<Model> {
    let Some(entries) = settings
        .and_then(|s| s.get("providerInstances"))
        .and_then(|instances| instances.get(instance_id))
        .and_then(|instance| instance.get("config"))
        .and_then(|config| config.get("customModels"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut models = Vec::new();
    for entry in entries {
        let (slug_raw, name_raw, capabilities) = match entry {
            Value::String(slug) => (Some(slug.as_str()), None, None),
            object => (
                object.get("slug").and_then(Value::as_str),
                object.get("name").and_then(Value::as_str),
                object.get("capabilities"),
            ),
        };
        let Some(slug) = slug_raw
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.chars().count() <= MAX_CUSTOM_MODEL_LENGTH)
        else {
            continue;
        };
        if models.iter().any(|m: &Model| m.id == slug) {
            continue;
        }
        let (efforts, effort_option_id) = effort_choices(capabilities, profiles);
        models.push(Model {
            id: slug.to_string(),
            label: name_raw
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| slug.to_string()),
            efforts,
            effort_option_id,
            aliases: Vec::new(),
            sub_provider: String::new(),
        });
    }
    models
}

/// Slugs the user hid for one instance in settings preferences.
fn hidden_models(settings: Option<&Value>, instance_id: &str) -> Vec<String> {
    settings
        .and_then(|s| s.get("providerModelPreferences"))
        .and_then(|prefs| prefs.get(instance_id))
        .and_then(|pref| pref.get("hiddenModels"))
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|h| h.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// Electron's picker-ready rule over one snapshot (see the module
/// docs). `models`/`subProviders` are read from the raw snapshot.
fn is_picker_ready(raw: &Value) -> bool {
    if raw.get("enabled").and_then(Value::as_bool) == Some(false) {
        return false;
    }
    if str_field(raw, "availability").as_deref() == Some("unavailable") {
        return false;
    }
    let status = str_field(raw, "status").unwrap_or_default();
    if status == "ready" {
        return true;
    }
    let models = raw.get("models").and_then(Value::as_array);
    let model_count = models.map_or(0, Vec::len);
    if status == "warning" {
        let usable: Vec<String> = raw
            .get("subProviders")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter(|sub| str_field(sub, "unavailableReason").is_none())
                    .filter_map(|sub| str_field(sub, "name"))
                    .collect()
            })
            .unwrap_or_default();
        if !usable.is_empty() {
            let any_usable = models.is_some_and(|list| {
                list.iter().any(|model| {
                    str_field(model, "subProvider").is_some_and(|name| usable.contains(&name))
                })
            });
            if any_usable {
                return true;
            }
        }
        if raw.get("subProviders").is_some_and(Value::is_array) {
            return false;
        }
    }
    if !raw.get("subProviders").is_some_and(|s| s.is_array())
        && raw.get("modelsRetained").and_then(Value::as_bool) == Some(true)
    {
        return true;
    }
    // A signed-in warning with models is offered (late catalog).
    status == "warning"
        && raw.get("installed").and_then(Value::as_bool) == Some(true)
        && raw.pointer("/auth/status").and_then(Value::as_str) == Some("authenticated")
        && model_count > 0
}

/// The reasoning descriptor's choice ids and descriptor id for one
/// model's capabilities, resolving a compact `optionProfileId`
/// through the snapshot's profile table when present.
fn effort_choices(
    capabilities: Option<&Value>,
    profiles: Option<&Map<String, Value>>,
) -> (Vec<String>, String) {
    let descriptors = capabilities
        .and_then(|caps| caps.get("optionDescriptors"))
        .and_then(Value::as_array)
        .or_else(|| {
            capabilities
                .and_then(|caps| caps.get("optionProfileId"))
                .and_then(Value::as_str)
                .and_then(|id| profiles.and_then(|table| table.get(id)))
                .and_then(Value::as_array)
        });
    let Some(descriptors) = descriptors else {
        return (Vec::new(), String::new());
    };
    let is_select = |d: &Value| {
        d.get("type").and_then(Value::as_str) == Some("select")
            || (d.get("type").is_none() && d.get("options").is_some_and(Value::is_array))
    };
    let mut ordered: Vec<&Value> = descriptors
        .iter()
        .filter(|d| is_select(d) && d.get("role").and_then(Value::as_str) == Some("reasoning"))
        .collect();
    for wanted in REASONING_EFFORT_OPTION_IDS {
        if let Some(d) = descriptors.iter().find(|d| {
            is_select(d)
                && d.get("id").and_then(Value::as_str) == Some(wanted)
                && d.get("role").and_then(Value::as_str) != Some("reasoning")
        }) {
            ordered.push(d);
        }
    }
    for descriptor in ordered {
        let Some(options) = descriptor.get("options").and_then(Value::as_array) else {
            continue;
        };
        let mut efforts: Vec<String> = Vec::new();
        for option in options {
            if let Some(choice) = str_field(option, "id") {
                if !efforts.contains(&choice) {
                    efforts.push(choice);
                }
            }
        }
        if !efforts.is_empty() {
            let id = descriptor
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or_default();
            return (efforts, id.trim().to_string());
        }
    }
    (Vec::new(), String::new())
}

/// Resolve a wanted model against one provider's entries: exact slug,
/// case-insensitive name, case-insensitive alias, then the driver
/// slug-alias map (`resolveSelectableModel`).
fn resolve_model<'a>(provider: &'a Provider, wanted: &str) -> Option<&'a Model> {
    if let Some(model) = provider.models.iter().find(|m| m.id == wanted) {
        return Some(model);
    }
    let lowered = wanted.to_lowercase();
    if let Some(model) = provider
        .models
        .iter()
        .find(|m| m.label.to_lowercase() == lowered)
    {
        return Some(model);
    }
    if let Some(model) = provider.models.iter().find(|m| {
        m.aliases
            .iter()
            .any(|alias| alias.to_lowercase() == lowered)
    }) {
        return Some(model);
    }
    let normalized = slug_alias(&provider.driver, wanted)?;
    provider.models.iter().find(|m| m.id == normalized)
}

/// Per-driver slug aliases (`MODEL_SLUG_ALIASES_BY_PROVIDER`); only
/// drivers with a nonempty map resolve here.
fn slug_alias(driver: &str, slug: &str) -> Option<&'static str> {
    let aliases: &[(&str, &str)] = match driver {
        "codex" => &[
            ("gpt-5-codex", "gpt-5.4"),
            ("5.4", "gpt-5.4"),
            ("5.3", "gpt-5.3-codex"),
            ("gpt-5.3", "gpt-5.3-codex"),
            ("5.3-spark", "gpt-5.3-codex-spark"),
            ("gpt-5.3-spark", "gpt-5.3-codex-spark"),
        ],
        "cursor" => &[
            ("composer", "composer-2"),
            ("composer-1.5", "composer-1.5"),
            ("composer-1", "composer-1.5"),
            ("opus-4.6-thinking", "claude-opus-4-6"),
            ("sonnet-4.6-thinking", "claude-sonnet-4-6"),
            ("sonnet-4.6", "claude-sonnet-4-6"),
            ("opus-4.5-thinking", "claude-opus-4-5"),
            ("opus-4.5", "claude-opus-4-5"),
        ],
        _ => return None,
    };
    aliases
        .iter()
        .find(|(alias, _)| *alias == slug)
        .map(|(_, resolved)| *resolved)
}

/// Normalize a selection's options to canonical `(id, value)` entries
/// in first-seen order. Accepts the canonical `[{id, value}]` array
/// and the legacy `{id: value}` object; entries with a blank id or a
/// non-string/bool value drop, and later duplicates lose.
fn normalize_options(options: &Value) -> Vec<(String, Value)> {
    let mut entries: Vec<(String, Value)> = Vec::new();
    let mut push = |id: &str, value: &Value| {
        let id = id.trim();
        if id.is_empty() || entries.iter().any(|(seen, _)| seen == id) {
            return;
        }
        let value = match value {
            Value::String(s) if s.trim().is_empty() => return,
            Value::String(_) | Value::Bool(_) => value.clone(),
            _ => return,
        };
        entries.push((id.to_string(), value));
    };
    match options {
        Value::Array(list) => {
            for entry in list {
                if let (Some(id), Some(value)) =
                    (entry.get("id").and_then(Value::as_str), entry.get("value"))
                {
                    push(id, value);
                }
            }
        }
        Value::Object(map) => {
            for (id, value) in map {
                push(id, value);
            }
        }
        _ => {}
    }
    entries
}

/// Display label mirroring `resolveProviderInstanceDisplayName`: a
/// snapshot name that differs from the driver label wins, a
/// non-default instance is humanized from its id, else the driver
/// label (or its humanized form) stands.
fn provider_label(raw: &Value, instance_id: &str, driver: &str) -> String {
    let display = str_field(raw, "displayName");
    let kind_label = driver_label(driver);
    if let Some(name) = &display {
        if kind_label.as_deref() != Some(name.as_str()) {
            return name.clone();
        }
    }
    if !driver.is_empty() && instance_id != driver {
        let humanized = humanize_slug(instance_id);
        if !humanized.is_empty() {
            return humanized;
        }
    }
    display
        .or(kind_label)
        .unwrap_or_else(|| instance_id.to_string())
}

fn driver_label(driver: &str) -> Option<String> {
    if driver.is_empty() {
        return None;
    }
    let known = match driver {
        "antigravity" => "Antigravity",
        "codex" => "Codex",
        "claudeAgent" => "Claude",
        "cursor" => "Grok Build",
        "grok" => "Grok Build (legacy ACP)",
        "fx" => "fx",
        "kiro" => "Kiro",
        "muse" => "Muse Code",
        "acpRegistry" => "ACP Registry",
        "pi" => "Pi",
        "opencode" => "OpenCode",
        _ => return Some(humanize_slug(driver)).filter(|s| !s.is_empty()),
    };
    Some(known.to_string())
}

/// `codex_personal` -> `Codex Personal`, `claudeWork` -> `Claude Work`.
fn humanize_slug(slug: &str) -> String {
    let mut words: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut previous_lowercase = false;
    for ch in slug.chars() {
        if ch == '_' || ch == '-' || ch.is_whitespace() {
            if !current.is_empty() {
                words.push(std::mem::take(&mut current));
            }
            previous_lowercase = false;
            continue;
        }
        if ch.is_uppercase() && previous_lowercase && !current.is_empty() {
            words.push(std::mem::take(&mut current));
        }
        previous_lowercase = ch.is_lowercase();
        current.push(ch);
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
        .iter()
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider_json(instance: &str, driver: &str, models: Value) -> Value {
        json!({
            "instanceId": instance,
            "driver": driver,
            "enabled": true,
            "installed": true,
            "status": "ready",
            "auth": { "status": "authenticated" },
            "models": models,
        })
    }

    fn config(providers: Value) -> Value {
        json!({ "providers": providers })
    }

    fn effort_descriptor(id: &str, choices: &[&str]) -> Value {
        json!({
            "id": id,
            "label": "Effort",
            "type": "select",
            "options": choices
                .iter()
                .map(|choice| json!({ "id": choice, "label": choice }))
                .collect::<Vec<_>>(),
        })
    }

    fn decoded(value: &Value) -> Catalog {
        decode_catalog(value).expect("catalog decodes")
    }

    fn catalog_with(provider_id: &str, driver: &str, models: Vec<Model>) -> Catalog {
        Catalog {
            providers: vec![Provider {
                id: provider_id.to_string(),
                label: provider_id.to_string(),
                models,
                driver: driver.to_string(),
                picker_ready: true,
                supported_runtime_modes: Vec::new(),
                max_runtime_mode: None,
            }],
        }
    }

    fn model(id: &str, efforts: &[&str], effort_option_id: &str) -> Model {
        Model {
            id: id.to_string(),
            label: id.to_string(),
            efforts: efforts.iter().map(|e| e.to_string()).collect(),
            effort_option_id: effort_option_id.to_string(),
            aliases: Vec::new(),
            sub_provider: String::new(),
        }
    }

    #[test]
    fn real_codex_shape_yields_reasoning_efforts() {
        let catalog = decoded(&config(json!([provider_json(
            "codex",
            "codex",
            json!([{
                "slug": "gpt-5.4",
                "name": "GPT-5.4",
                "isCustom": false,
                "capabilities": {
                    "optionDescriptors": [
                        effort_descriptor("reasoningEffort", &["low", "medium", "high"]),
                        { "id": "fastMode", "label": "Fast", "type": "boolean" },
                        { "id": "serviceTier", "label": "Tier", "type": "select",
                          "options": [{ "id": "default", "label": "Default" }] },
                    ],
                },
            }]),
        )])));
        let provider = &catalog.providers[0];
        assert_eq!(provider.id, "codex");
        assert_eq!(provider.label, "Codex");
        assert_eq!(provider.driver, "codex");
        assert!(provider.picker_ready);
        assert_eq!(provider.models[0].id, "gpt-5.4");
        assert_eq!(provider.models[0].label, "GPT-5.4");
        assert_eq!(provider.models[0].efforts, ["low", "medium", "high"]);
        assert_eq!(provider.models[0].effort_option_id, "reasoningEffort");
    }

    #[test]
    fn claude_shape_uses_effort_descriptor_id() {
        let catalog = decoded(&config(json!([provider_json(
            "claudeAgent",
            "claudeAgent",
            json!([{
                "slug": "claude-opus-5-5",
                "name": "Claude Opus 5.5",
                "isCustom": false,
                "capabilities": {
                    "optionDescriptors": [
                        effort_descriptor("effort", &["low", "medium", "high", "max"]),
                    ],
                },
            }]),
        )])));
        let model = &catalog.providers[0].models[0];
        assert_eq!(catalog.providers[0].label, "Claude");
        assert_eq!(model.effort_option_id, "effort");
        assert_eq!(model.efforts, ["low", "medium", "high", "max"]);
    }

    #[test]
    fn reasoning_role_descriptor_wins_over_known_ids() {
        let catalog = decoded(&config(json!([provider_json(
            "agent-x",
            "acpRegistry",
            json!([{
                "slug": "m1",
                "name": "M1",
                "isCustom": false,
                "capabilities": {
                    "optionDescriptors": [
                        effort_descriptor("variant", &["default", "fast"]),
                        { "id": "thought_level", "label": "Thought", "type": "select",
                          "role": "reasoning",
                          "options": [
                            { "id": "low", "label": "Low" },
                            { "id": "xhigh", "label": "Extra high" },
                          ] },
                    ],
                },
            }]),
        )])));
        let model = &catalog.providers[0].models[0];
        assert_eq!(model.efforts, ["low", "xhigh"]);
        assert_eq!(model.effort_option_id, "thought_level");
    }

    #[test]
    fn compact_profile_ids_resolve_through_the_table() {
        let catalog = decoded(&json!({
            "providers": [provider_json("codex", "codex", json!([{
                "slug": "gpt-5.4",
                "name": "GPT-5.4",
                "isCustom": false,
                "capabilities": { "optionProfileId": "p0" },
            }]))],
            "modelCapabilityProfiles": {
                "p0": [effort_descriptor("reasoningEffort", &["medium", "high"])],
            },
        }));
        let model = &catalog.providers[0].models[0];
        assert_eq!(model.efforts, ["medium", "high"]);
        assert_eq!(model.effort_option_id, "reasoningEffort");
    }

    #[test]
    fn devreplay_shape_lists_scenarios_without_efforts() {
        let catalog = decoded(&config(json!([{
            "instanceId": "devReplay",
            "driver": "acpRegistry",
            "displayName": "Replay (dev)",
            "enabled": true,
            "installed": true,
            "status": "ready",
            "auth": { "status": "authenticated" },
            "models": [
                { "slug": "showcase", "name": "showcase", "isCustom": false,
                  "capabilities": null },
                { "slug": "bench-stream", "name": "bench-stream", "isCustom": false,
                  "capabilities": {} },
            ],
        }])));
        let provider = &catalog.providers[0];
        assert_eq!(provider.label, "Replay (dev)");
        assert_eq!(
            provider
                .models
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            ["showcase", "bench-stream"]
        );
        assert!(provider.models.iter().all(|m| m.efforts.is_empty()));
        let picked = choose(&catalog, None, "devReplay", "bench-stream", None)
            .expect("bench-stream is selectable");
        assert_eq!(
            picked,
            json!({ "instanceId": "devReplay", "model": "bench-stream" })
        );
        // An effort the replay models do not offer is refused.
        assert!(choose(&catalog, None, "devReplay", "bench-stream", Some("high")).is_err());
    }

    #[test]
    fn disabled_providers_duplicate_and_blank_models_drop() {
        let mut off = provider_json("codex", "codex", json!([]));
        off["enabled"] = json!(false);
        let catalog = decoded(&config(json!([
            off,
            provider_json(
                "pi",
                "pi",
                json!([
                    { "slug": "m1", "name": "One", "isCustom": false, "capabilities": {} },
                    { "slug": "m1", "name": "Duplicate", "isCustom": false, "capabilities": {} },
                    { "slug": "  ", "name": "Blank", "isCustom": false, "capabilities": {} },
                    { "name": "No slug", "isCustom": false, "capabilities": {} },
                ])
            ),
        ])));
        assert_eq!(catalog.providers.len(), 1);
        assert_eq!(catalog.providers[0].id, "pi");
        assert_eq!(catalog.providers[0].models.len(), 1);
        assert_eq!(catalog.providers[0].models[0].label, "One");
    }

    #[test]
    fn hidden_models_drop_but_custom_models_rebuild_from_settings() {
        let catalog = decoded(&json!({
            "providers": [provider_json("codex", "codex", json!([
                { "slug": "shown", "name": "Shown", "isCustom": false, "capabilities": {} },
                { "slug": "hidden-one", "name": "Hidden", "isCustom": false,
                  "capabilities": {} },
                { "slug": "custom-kept", "name": "Custom kept", "isCustom": true,
                  "capabilities": {} },
            ]))],
            "settings": {
                "providerModelPreferences": {
                    "codex": { "hiddenModels": ["hidden-one", "custom-kept"] },
                },
                "providerInstances": {
                    "codex": { "config": { "customModels": [
                        "added-string",
                        { "slug": "added-object", "name": "Added object" },
                        { "slug": "shown", "name": "Duplicate ignored" },
                    ] } },
                },
            },
        }));
        let slugs: Vec<&str> = catalog.providers[0]
            .models
            .iter()
            .map(|m| m.id.as_str())
            .collect();
        assert_eq!(
            slugs,
            ["shown", "custom-kept", "added-string", "added-object"]
        );
        assert_eq!(catalog.providers[0].models[2].label, "added-string");
        assert_eq!(catalog.providers[0].models[3].label, "Added object");
    }

    #[test]
    fn catalog_never_carries_secrets() {
        let catalog = decoded(&json!({
            "providers": [{
                "instanceId": "codex",
                "driver": "codex",
                "enabled": true,
                "installed": true,
                "status": "ready",
                "auth": {
                    "status": "authenticated",
                    "email": "person@example.com",
                    "type": "oauth-token-value",
                },
                "runtimePaths": {
                    "homePath": "/home/person/.codex",
                    "shadowHomePath": null,
                },
                "apiKey": "sk-live-secret-value",
                "models": [{
                    "slug": "gpt-5.4",
                    "name": "GPT-5.4",
                    "isCustom": false,
                    "capabilities": { "optionDescriptors": [
                        effort_descriptor("reasoningEffort", &["high"]),
                    ] },
                }],
            }],
            "settings": {
                "providerInstances": {
                    "codex": { "config": {
                        "apiKey": "sk-settings-secret-value",
                        "customModels": ["mine"],
                    } },
                },
            },
        }));
        let rendered = format!("{catalog:?}");
        for secret in [
            "person@example.com",
            "oauth-token-value",
            "sk-live-secret-value",
            "sk-settings-secret-value",
            "/home/person",
        ] {
            assert!(!rendered.contains(secret), "catalog leaked {secret}");
        }
        // The custom model still rebuilds; only the secret stays out.
        assert_eq!(catalog.providers[0].models[1].id, "mine");
    }

    #[test]
    fn non_default_instance_label_humanizes_the_instance_id() {
        let catalog = decoded(&config(json!([
            provider_json("codex_personal", "codex", json!([])),
            provider_json("claudeWork", "claudeAgent", json!([])),
        ])));
        assert_eq!(catalog.providers[0].label, "Codex Personal");
        assert_eq!(catalog.providers[1].label, "Claude Work");
    }

    #[test]
    fn choose_rejects_unknown_provider_model_and_effort() {
        let catalog = catalog_with(
            "codex",
            "codex",
            vec![model("gpt-5.4", &["low", "high"], "reasoningEffort")],
        );
        assert_eq!(
            choose(&catalog, None, "  ", "gpt-5.4", None),
            Err(PROVIDER_REQUIRED.to_string())
        );
        assert_eq!(
            choose(&catalog, None, "nope", "gpt-5.4", None),
            Err(UNKNOWN_PROVIDER.to_string())
        );
        assert_eq!(
            choose(&catalog, None, "codex", " ", None),
            Err(MODEL_REQUIRED.to_string())
        );
        assert_eq!(
            choose(&catalog, None, "codex", "gpt-9", None),
            Err(UNKNOWN_MODEL.to_string())
        );
        assert_eq!(
            choose(&catalog, None, "codex", "gpt-5.4", Some("max")),
            Err(UNKNOWN_EFFORT.to_string())
        );
        assert_eq!(
            choose(&catalog, None, "codex", "gpt-5.4", Some(" ")),
            Err(UNKNOWN_EFFORT.to_string())
        );
    }

    #[test]
    fn choose_writes_canonical_selection_with_effort() {
        let catalog = catalog_with(
            "claudeAgent",
            "claudeAgent",
            vec![model("opus", &["low", "high"], "effort")],
        );
        let picked =
            choose(&catalog, None, " claudeAgent ", " opus ", Some("high")).expect("valid pick");
        assert_eq!(
            picked,
            json!({
                "instanceId": "claudeAgent",
                "model": "opus",
                "options": [{ "id": "effort", "value": "high" }],
            })
        );
        // No effort pick: the options key is omitted entirely.
        let bare = choose(&catalog, None, "claudeAgent", "opus", None).expect("valid pick");
        assert_eq!(
            bare,
            json!({ "instanceId": "claudeAgent", "model": "opus" })
        );
    }

    #[test]
    fn choose_same_model_preserves_other_options_and_swaps_effort() {
        let catalog = catalog_with(
            "claudeAgent",
            "claudeAgent",
            vec![model("opus", &["low", "high"], "effort")],
        );
        let current = json!({
            "instanceId": "claudeAgent",
            "model": "opus",
            "options": [
                { "id": "fastMode", "value": true },
                { "id": "effort", "value": "low" },
            ],
        });
        let picked = choose(
            &catalog,
            Some(&current),
            "claudeAgent",
            "opus",
            Some("high"),
        )
        .expect("valid pick");
        assert_eq!(
            picked["options"],
            json!([
                { "id": "fastMode", "value": true },
                { "id": "effort", "value": "high" },
            ])
        );
        // No new effort: the recorded effort survives untouched.
        let kept =
            choose(&catalog, Some(&current), "claudeAgent", "opus", None).expect("valid pick");
        assert_eq!(kept["options"], current["options"]);
    }

    #[test]
    fn choose_same_model_preserves_legacy_object_options() {
        let catalog = catalog_with(
            "codex",
            "codex",
            vec![model("gpt-5.4", &["low", "high"], "reasoningEffort")],
        );
        let current = json!({
            "provider": "codex",
            "model": "gpt-5.4",
            "options": { "effort": "low", "fastMode": true },
        });
        let picked =
            choose(&catalog, Some(&current), "codex", "gpt-5.4", None).expect("valid pick");
        assert_eq!(picked["instanceId"], "codex");
        assert_eq!(
            picked["options"],
            json!([
                { "id": "effort", "value": "low" },
                { "id": "fastMode", "value": true },
            ])
        );
    }

    #[test]
    fn choose_other_model_starts_without_options() {
        let catalog = catalog_with(
            "codex",
            "codex",
            vec![
                model("gpt-5.4", &["low", "high"], "reasoningEffort"),
                model("gpt-5.3-codex", &["low", "high"], "reasoningEffort"),
            ],
        );
        let current = json!({
            "instanceId": "codex",
            "model": "gpt-5.4",
            "options": [{ "id": "fastMode", "value": true }],
        });
        let bare =
            choose(&catalog, Some(&current), "codex", "gpt-5.3-codex", None).expect("valid pick");
        assert_eq!(
            bare,
            json!({ "instanceId": "codex", "model": "gpt-5.3-codex" })
        );
        let with_effort = choose(
            &catalog,
            Some(&current),
            "codex",
            "gpt-5.3-codex",
            Some("low"),
        )
        .expect("valid pick");
        assert_eq!(
            with_effort["options"],
            json!([{ "id": "reasoningEffort", "value": "low" }])
        );
    }

    #[test]
    fn choose_resolves_name_alias_and_driver_slug_alias() {
        let mut aliased = model("gpt-5.4", &[], "");
        aliased.label = "GPT Five Four".to_string();
        aliased.aliases = vec!["gpt-5-codex".to_string()];
        let catalog = catalog_with("codex", "codex", vec![aliased]);
        // Exact slug, case-insensitive label, case-insensitive alias,
        // then the codex slug-alias map ("5.4" -> "gpt-5.4").
        for wanted in ["gpt-5.4", "gpt five four", "GPT-5-Codex", "5.4"] {
            let picked = choose(&catalog, None, "codex", wanted, None).expect("resolves");
            assert_eq!(picked["model"], "gpt-5.4", "wanted {wanted}");
        }
    }

    #[test]
    fn choose_manual_catalog_defaults_effort_option_id() {
        let catalog = Catalog {
            providers: vec![Provider {
                id: "codex".to_string(),
                label: "Codex".to_string(),
                models: vec![Model {
                    id: "gpt-5.4".to_string(),
                    label: "GPT-5.4".to_string(),
                    efforts: vec!["high".to_string()],
                    ..Model::default()
                }],
                ..Provider::default()
            }],
        };
        let picked = choose(&catalog, None, "codex", "gpt-5.4", Some("HIGH"))
            .expect("case-insensitive effort canonicalizes");
        assert_eq!(
            picked["options"],
            json!([{ "id": "reasoningEffort", "value": "high" }])
        );
    }

    #[test]
    fn efforts_are_never_hardcoded() {
        // A provider invented after this code was written offers a
        // bespoke effort ladder; only the descriptors may name it.
        let catalog = decoded(&config(json!([provider_json(
            "newdriver",
            "newdriver",
            json!([{
                "slug": "mx-1",
                "name": "MX-1",
                "isCustom": false,
                "capabilities": { "optionDescriptors": [
                    { "id": "thinking_level", "label": "Thinking", "type": "select",
                      "options": [
                        { "id": "swift", "label": "Swift" },
                        { "id": "deep", "label": "Deep" },
                      ] },
                ] },
            }]),
        )])));
        let picked_model = &catalog.providers[0].models[0];
        assert_eq!(picked_model.efforts, ["swift", "deep"]);
        let picked = choose(&catalog, None, "newdriver", "mx-1", Some("deep"))
            .expect("dynamic effort validates");
        assert_eq!(
            picked["options"],
            json!([{ "id": "thinking_level", "value": "deep" }])
        );
        assert!(choose(&catalog, None, "newdriver", "mx-1", Some("high")).is_err());
    }

    #[test]
    fn picker_ready_mirrors_the_electron_rule() {
        let ready = |raw: Value| {
            decode_provider(&raw, None, None, None)
                .expect("provider")
                .picker_ready
        };
        let base = |status: &str| {
            json!({
                "instanceId": "fx", "driver": "fx", "enabled": true,
                "installed": true, "status": status,
                "auth": { "status": "authenticated" },
                "models": [{ "slug": "default", "name": "Default", "isCustom": false,
                             "capabilities": {} }],
            })
        };
        assert!(ready(base("ready")));
        assert!(ready(base("warning")));
        let mut warning_unnamed = base("warning");
        warning_unnamed["auth"] = json!({ "status": "unknown" });
        assert!(!ready(warning_unnamed));
        let mut failed_retained = base("error");
        failed_retained["modelsRetained"] = json!(true);
        assert!(ready(failed_retained));
        assert!(!ready(base("error")));
        let mut fx = base("warning");
        fx["subProviders"] = json!([
            { "name": "Gateway" },
            { "name": "Codex", "unavailableReason": "Signed out" },
        ]);
        fx["models"] = json!([
            { "slug": "openai/gpt-5.5", "name": "GPT", "isCustom": false,
              "subProvider": "Gateway", "capabilities": {} },
        ]);
        assert!(ready(fx.clone()));
        fx["models"] = json!([
            { "slug": "gpt-5.5", "name": "GPT", "isCustom": false,
              "subProvider": "Codex", "capabilities": {} },
        ]);
        assert!(!ready(fx));
    }

    #[test]
    fn modes_build_frozen_commands_for_present_modes_only() {
        let choice = Choice {
            model: Some(json!({ "instanceId": "codex", "model": "gpt-5.4" })),
            runtime: Some("auto".to_string()),
            interaction: Some("plan".to_string()),
        };
        let commands = modes(" thread-1 ", &choice).expect("commands build");
        assert_eq!(commands.len(), 2);
        assert_eq!(commands[0]["type"], "thread.runtime-mode.set");
        assert_eq!(commands[0]["threadId"], "thread-1");
        assert_eq!(commands[0]["runtimeMode"], "auto");
        assert_eq!(commands[1]["type"], "thread.interaction-mode.set");
        assert_eq!(commands[1]["threadId"], "thread-1");
        assert_eq!(commands[1]["interactionMode"], "plan");
        for command in &commands {
            let id = command["commandId"].as_str().expect("commandId");
            assert_eq!(id.len(), 36, "{id}");
            assert_eq!(id.as_bytes()[14], b'4', "uuid version: {id}");
        }
        assert_ne!(commands[0]["commandId"], commands[1]["commandId"]);

        let empty = modes("thread-1", &Choice::default()).expect("no modes, no commands");
        assert!(empty.is_empty());
        let runtime_only = modes(
            "thread-1",
            &Choice {
                runtime: Some("full-access".to_string()),
                ..Choice::default()
            },
        )
        .expect("runtime only");
        assert_eq!(runtime_only.len(), 1);
        assert_eq!(runtime_only[0]["runtimeMode"], "full-access");
    }

    #[test]
    fn modes_reject_unknown_values_and_blank_thread() {
        assert_eq!(
            modes("  ", &Choice::default()),
            Err(THREAD_REQUIRED.to_string())
        );
        assert_eq!(
            modes(
                "t-1",
                &Choice {
                    runtime: Some("yolo".to_string()),
                    ..Choice::default()
                },
            ),
            Err(UNKNOWN_RUNTIME_MODE.to_string())
        );
        assert_eq!(
            modes(
                "t-1",
                &Choice {
                    interaction: Some("chat".to_string()),
                    ..Choice::default()
                },
            ),
            Err(UNKNOWN_INTERACTION_MODE.to_string())
        );
    }

    #[test]
    fn provider_locked_needs_messages_and_a_named_instance() {
        let current = json!({ "instanceId": "codex", "model": "gpt-5.4" });
        assert!(provider_locked(Some(&current), true));
        assert!(!provider_locked(Some(&current), false));
        assert!(!provider_locked(None, true));
        assert!(!provider_locked(None, false));
        let legacy = json!({ "provider": "codex", "model": "gpt-5.4" });
        assert!(provider_locked(Some(&legacy), true));
        let unnamed = json!({ "model": "gpt-5.4" });
        assert!(!provider_locked(Some(&unnamed), true));
        let blank = json!({ "instanceId": "  ", "model": "gpt-5.4" });
        assert!(!provider_locked(Some(&blank), true));
    }

    #[test]
    fn mode_lists_match_the_contracts() {
        assert_eq!(
            runtime_modes(),
            [
                "approval-required",
                "auto-accept-edits",
                "auto",
                "full-access"
            ]
        );
        assert_eq!(interaction_modes(), ["default", "plan"]);
        assert_eq!(CATALOG_CALL_TIMEOUT, Duration::from_secs(15));
    }

    #[test]
    fn allowed_runtime_modes_filter_supported_then_ceiling() {
        let base = catalog_with("codex", "codex", Vec::new()).providers[0].clone();
        // Absent/empty supported modes and no ceiling: every mode.
        assert_eq!(allowed_runtime_modes(&base), runtime_modes());
        assert_eq!(allowed_runtime_modes(&Provider::default()), runtime_modes());

        let mut provider = base.clone();
        // Contract order wins over wire order; unknowns and
        // duplicates in the supported list match nothing extra.
        provider.supported_runtime_modes = vec![
            "auto".to_string(),
            "bogus".to_string(),
            "approval-required".to_string(),
            "auto".to_string(),
        ];
        assert_eq!(
            allowed_runtime_modes(&provider),
            ["approval-required", "auto"]
        );

        // The ceiling alone drops every mode ranked above it.
        provider.supported_runtime_modes = Vec::new();
        provider.max_runtime_mode = Some("auto-accept-edits".to_string());
        assert_eq!(
            allowed_runtime_modes(&provider),
            ["approval-required", "auto-accept-edits"]
        );

        // Both filters compose.
        provider.supported_runtime_modes = vec![
            "full-access".to_string(),
            "auto".to_string(),
            "approval-required".to_string(),
        ];
        provider.max_runtime_mode = Some("auto".to_string());
        assert_eq!(
            allowed_runtime_modes(&provider),
            ["approval-required", "auto"]
        );

        // An unknown ceiling is no ceiling.
        provider.max_runtime_mode = Some("yolo".to_string());
        assert_eq!(
            allowed_runtime_modes(&provider),
            ["approval-required", "auto", "full-access"]
        );
    }

    #[test]
    fn decode_populates_supported_modes_and_managed_ceiling() {
        let mut raw = provider_json("codex", "codex", json!([]));
        raw["supportedRuntimeModes"] =
            json!(["full-access", "approval-required", "auto"]);
        let catalog = decoded(&json!({
            "providers": [raw],
            "managedPolicy": {
                "organization": "Acme",
                "limits": { "maxRuntimeMode": "auto-accept-edits" },
            },
        }));
        let provider = &catalog.providers[0];
        assert_eq!(
            provider.supported_runtime_modes,
            ["full-access", "approval-required", "auto"]
        );
        assert_eq!(
            provider.max_runtime_mode.as_deref(),
            Some("auto-accept-edits")
        );
        // Supported {full-access, approval-required, auto} capped at
        // auto-accept-edits leaves only approval-required.
        assert_eq!(allowed_runtime_modes(provider), ["approval-required"]);

        // An unknown ceiling string is dropped at decode, so the
        // supported list alone (in contract order) applies.
        let catalog = decoded(&json!({
            "providers": [json!({
                "instanceId": "pi",
                "driver": "pi",
                "enabled": true,
                "status": "ready",
                "supportedRuntimeModes": ["full-access", "auto"],
                "models": [],
            })],
            "managedPolicy": { "limits": { "maxRuntimeMode": "widest" } },
        }));
        let provider = &catalog.providers[0];
        assert_eq!(provider.max_runtime_mode, None);
        assert_eq!(allowed_runtime_modes(provider), ["auto", "full-access"]);

        // Neither field on the wire: empty/None, so every mode.
        let catalog = decoded(&config(json!([provider_json("pi", "pi", json!([]))])));
        let provider = &catalog.providers[0];
        assert!(provider.supported_runtime_modes.is_empty());
        assert_eq!(provider.max_runtime_mode, None);
        assert_eq!(allowed_runtime_modes(provider), runtime_modes());
    }

    #[test]
    fn malformed_config_is_a_fixed_failure() {
        assert_eq!(
            decode_catalog(&json!({ "nope": true })),
            Err(CATALOG_LOAD_FAILED.to_string())
        );
        assert_eq!(
            decode_catalog(&json!({ "providers": "nope" })),
            Err(CATALOG_LOAD_FAILED.to_string())
        );
        // A bare providers array (stream envelope variants) decodes too.
        let catalog = decoded(&json!([provider_json("pi", "pi", json!([]))]));
        assert_eq!(catalog.providers[0].id, "pi");
    }
}

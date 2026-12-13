//! Direct peer clients for linked environments: ask the connected
//! (primary) server for a one-time client pairing to a linked
//! environment, reach that environment directly at one of the
//! addresses the link knows, and cache the resulting direct session.
//!
//! This mirrors the web flow in
//! `apps/web/src/state/linkedThreadView.ts` (`useConnectLinkedEnvironment`)
//! over `packages/client-runtime/src/linkedThread.ts`
//! (`connectLinkedEnvironment`) and the server handler at
//! `apps/server/src/ws.ts` (`peerLinks.pairClient` ->
//! `PeerClientPairing.request`):
//!
//! - The primary is asked only for `{ environmentId }`
//!   (`peerLinks.pairClient`, contract `PeerLinkClientPairingInput`).
//!   The credential it returns carries this client's scopes on the
//!   primary, capped server-side to the standard client scopes and
//!   minted by the linked environment; this module sends no scopes of
//!   its own and never widens them (`PeerLinkClientPairingRequest`).
//! - An `unsupported` answer (link below full access, old linked
//!   version, refused, or the primary could not reach the peer to
//!   mint) is rejected visibly with a fixed message. There is no
//!   manual-pairing prefill channel in this API and no credential is
//!   spent.
//! - For a `credential` answer, every listed URL is resolved through
//!   `kcode_rpc::poc::remote` (descriptor fetch, no guessing, no TLS
//!   downgrade). Probes run in bounded windows in the linking
//!   environment's order, as on the web, and are taken in that order.
//!   Only an endpoint whose descriptor environment id matches the
//!   requested environment exactly is used; an address answering as
//!   another environment is skipped, never trusted.
//! - The one-time credential is exchanged exactly once, via
//!   `poc::pair` on that exact endpoint, and is never saved (no
//!   `poc::save`/`pair_remember`) and never logged. If the exchange
//!   fails, this call fails; a later explicit `client` call asks the
//!   primary for a fresh credential.
//! - On any failure the primary itself is never returned as a
//!   fallback: the result is `Err` with a short fixed message. Raw
//!   server error text and bodies never reach the returned string.
//! - No write relay: linked threads here are read through the
//!   returned direct client by the session layer; this module only
//!   ever calls `peerLinks.pairClient` on the primary.
//!
//! # Cache and invalidation contract
//!
//! [`Peers`] is cloneable and shares one cache across clones. A
//! cached client is returned only while it was minted for the same
//! primary environment id and origin this call was given, while
//! no invalidation has happened since, and after a bounded
//! `server.probe` on that cached peer client has answered. The
//! probe runs before the caller dispatches anything, so a peer
//! that is already offline refuses pre-dispatch (the draft stays
//! restorable) instead of stranding a write as ambiguous. A
//! failed probe evicts the stale entry and returns a fixed
//! peer-unreachable error with the cache left empty, so a later
//! call pairs fresh exactly once. The shared cached client is
//! deliberately not reconnected or closed on a failed probe:
//! other in-flight dispatch may be using the same client, and a
//! reconnect would drop it. The probe goes only to the cached
//! peer, never to the primary.
//! Concurrent calls for one
//! environment are single-flight: one thread holds the per-environment
//! lock across the whole ask/probe/pair exchange, so duplicate
//! callers wait and then take the cached result instead of spending
//! further credentials. Different environments proceed in parallel.
//!
//! The session owner must call [`Peers::invalidate`] for an
//! environment whenever the cached session may no longer be trusted:
//! the link is removed or expires on the primary, a call on the
//! returned client fails with an authorization or identity error,
//! the primary switches, disconnects, or reconnects under a freshly
//! minted session, or the peer's identity otherwise changes.
//! `invalidate` drops the cached client when it can and bumps a
//! generation counter: a connection flight already in progress
//! discards its result (closing the just-paired client) instead of
//! caching or handing it out, and flights that had not started
//! yet are turned away with the changed message. A cached direct
//! peer session intentionally keeps working while the primary is
//! briefly offline; it ends only by invalidation, by the caller
//! closing it, or by the peer ending it.

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use jiff::Timestamp;
use kcode_rpc::poc::{self, Endpoint};
use kcode_rpc::Client;
use serde_json::Value;

/// Unary tag asking the primary for a client pairing to a linked
/// environment (`peerLinks.pairClient` in `packages/contracts`).
pub(super) const TAG_PAIR_CLIENT: &str = "peerLinks.pairClient";

/// Bound on the `peerLinks.pairClient` call itself. The server races
/// the link's addresses (each probe bounded at 3s loopback / 10s
/// otherwise, `PeerLinks.probeTimeout`) and then bounds its own call
/// to the peer the same way, so 25s covers both legs with headroom
/// without letting a hung primary stall the caller forever.
const PAIR_CALL_TIMEOUT: Duration = Duration::from_secs(25);

/// Bound on the single `poc::pair` exchange: descriptor fetch,
/// token exchange, and socket connect are sequential 10s-bounded
/// steps inside the transport, so 30s covers one full pass.
const PAIR_EXCHANGE_TIMEOUT: Duration = Duration::from_secs(30);

/// Bound on simultaneous descriptor fetches while validating the
/// listed pairing URLs. Windows are taken in listed order (see
/// [`select_endpoint`]), so this caps concurrency without changing
/// which exact endpoint wins.
const MAX_ENDPOINT_PROBES: usize = 4;

/// Unary tag checking a cached peer answers before dispatch
/// (`server.probe` in `packages/contracts`: payload `{}`,
/// success `{ serverTime? }`, the server answers the current
/// time; read scope only, no server-side effect).
pub(super) const TAG_SERVER_PROBE: &str = "server.probe";

/// Bound on one `server.probe` of a cached peer. The handler is
/// a clock read, so this matches the session layer's other peer
/// call bound (see `directory`) instead of letting a stale
/// socket stall dispatch until the transport keepalive drops it.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

const MSG_EMPTY_ENVIRONMENT: &str = "no linked environment was named";
const MSG_PRIMARY_UNNAMED: &str = "the connected server did not name itself";
const MSG_SELF: &str = "that environment is the one already connected";
const MSG_INVALID_RESPONSE: &str = "the connected server sent an invalid pairing response";
const MSG_WRONG_ENVIRONMENT: &str =
    "that address answered as a different server; link the right machine again";
const MSG_UNREACHABLE: &str = "that machine could not be reached; check it is awake and try again";
const MSG_BAD_ROUTE: &str =
    "that machine's linked address cannot be used directly; pair there with a code";
const MSG_EXPIRED_CREDENTIAL: &str = "the pairing expired before it was used; try again";
const MSG_PAIR_CALL_TIMEOUT: &str =
    "timed out getting a pairing from the connected server; try again";
const MSG_PAIR_TIMEOUT: &str = "timed out connecting to that machine; try again";
const MSG_PRIMARY_LOST: &str =
    "connection to the connected server was lost; reconnect and try again";
const MSG_PAIR_REQUEST_REFUSED: &str =
    "the connected server refused the pairing request; check its access settings and try again";
const MSG_CHANGED: &str = "the linked environment changed while connecting; try again";
const MSG_PAIRING_REFUSED: &str =
    "that machine refused the pairing; ask again from the connected server";
const MSG_PAIR_FAILED: &str = "could not connect to that machine; try again";
const MSG_UNSUPPORTED_GENERIC: &str =
    "that machine cannot pair this client through this link; pair there with a code";
const MSG_LINK_DISABLED: &str =
    "linked environments is off on the connected server; turn it on there";
const MSG_LINK_GONE: &str =
    "the connected server is no longer linked to that machine; link it again there";
const MSG_LINK_EXPIRED: &str =
    "the link to that machine expired; link it again on the connected server";
const MSG_LINK_INCOMPATIBLE: &str =
    "the connected server or that machine needs an update for this link";
const MSG_LINK_STORAGE: &str = "the connected server could not read its link; try again";

/// One validated `peerLinks.pairClient` answer. The credential is
/// held only between the ask and the single exchange; `Debug` is
/// redacted so an accidental format cannot leak it.
#[derive(PartialEq)]
enum Pairing {
    Credential {
        credential: String,
        urls: Vec<String>,
    },
    Unsupported {
        reason: String,
    },
}

impl fmt::Debug for Pairing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Pairing::Credential {
                credential: _,
                urls,
            } => f
                .debug_struct("Pairing::Credential")
                .field("credential", &"<redacted>")
                .field("urls", urls)
                .finish(),
            Pairing::Unsupported { reason } => f
                .debug_struct("Pairing::Unsupported")
                .field("reason", reason)
                .finish(),
        }
    }
}

/// Fixed message for an `unsupported` pairing answer, by the
/// contract's reason (`link_access` / `version` / `refused` /
/// `unreachable`). Unknown reasons get the generic wording.
fn unsupported_message(reason: &str) -> &'static str {
    match reason {
        "link_access" => "this link cannot pair this client; pair on that machine with a code",
        "version" => "that machine needs an update before it can pair this client",
        "refused" => "that machine refused to pair this client; pair there with a code",
        "unreachable" => MSG_UNREACHABLE,
        _ => MSG_UNSUPPORTED_GENERIC,
    }
}

/// The `reason` of a `PeerLinkError` RPC failure, read only to pick
/// a fixed message; the server's message text is never reused.
fn rpc_failure_reason(error: &kcode_rpc::Error) -> Option<String> {
    let kcode_rpc::Error::Rpc { causes, .. } = error else {
        return None;
    };
    causes.iter().find_map(|cause| {
        if cause.get("_tag").and_then(Value::as_str) != Some("Fail") {
            return None;
        }
        cause
            .get("error")
            .and_then(|e| e.get("reason"))
            .and_then(Value::as_str)
            .map(str::to_string)
    })
}

/// Map a failed `peerLinks.pairClient` call to a short fixed
/// message. Transport loss, refusal, and the typed link reasons
/// (`PeerLinkError`) each get their own actionable wording; raw
/// server bodies are dropped.
fn pair_call_error_message(error: &kcode_rpc::Error) -> &'static str {
    use kcode_rpc::Error;
    match error {
        Error::Disconnected | Error::Transport(_) => MSG_PRIMARY_LOST,
        Error::Unauthorized { .. } | Error::Forbidden { .. } => MSG_PAIR_REQUEST_REFUSED,
        Error::Rpc { .. } => match rpc_failure_reason(error).as_deref() {
            Some("disabled") => MSG_LINK_DISABLED,
            Some("unknown_link") => MSG_LINK_GONE,
            Some("expired") => MSG_LINK_EXPIRED,
            Some("unreachable") => MSG_UNREACHABLE,
            Some("incompatible") => MSG_LINK_INCOMPATIBLE,
            Some("self") => MSG_SELF,
            Some("storage") => MSG_LINK_STORAGE,
            _ => MSG_PAIRING_REFUSED,
        },
        _ => MSG_PAIRING_REFUSED,
    }
}

/// One bounded `server.probe {}` on `client` itself. Contract
/// payload is the empty struct and any successful answer proves
/// the endpoint answered this liveness call, so the body is not
/// inspected. `server.probe` is read-only, and the caller holds
/// the client back until this passes, so timing out here leaves
/// no dispatch write in flight: the abandoned probe at most
/// draws a late clock answer on a call the client has dropped.
/// Every failure (timeout included) is alike to the caller: the
/// cached entry is evicted and the call refuses with the fixed
/// peer-unreachable message; a later call re-pairs and classifies
/// any real pairing failure then. Raw server error text and
/// bodies never surface.
async fn probe_client(client: &Client) -> Result<(), ()> {
    tokio::time::timeout(
        PROBE_TIMEOUT,
        client.call(TAG_SERVER_PROBE, serde_json::json!({})),
    )
    .await
    .map_err(|_| ())?
    .map_err(|_| ())?;
    Ok(())
}

/// Map a failed `poc::pair` exchange (whose strings are already
/// sanitized by the transport) to a short fixed message.
fn pair_exchange_error_message(error: &str) -> &'static str {
    match poc::classify_error(error) {
        poc::ErrorKind::CredentialsRejected | poc::ErrorKind::Forbidden => MSG_PAIRING_REFUSED,
        poc::ErrorKind::EnvironmentMismatch => MSG_WRONG_ENVIRONMENT,
        poc::ErrorKind::IncompatibleProtocol | poc::ErrorKind::UpgradeRequired => {
            MSG_LINK_INCOMPATIBLE
        }
        poc::ErrorKind::Transient => MSG_UNREACHABLE,
        poc::ErrorKind::InvalidAddress => MSG_BAD_ROUTE,
        _ => MSG_PAIR_FAILED,
    }
}

fn trimmed_nonempty(value: &Value) -> Option<String> {
    let text = value.as_str()?.trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// Validate one raw `PeerLinkClientPairingResult` value against the
/// requested environment and the primary's own identity. The
/// returned environment must match `requested` exactly and differ
/// from `primary_env`; credential answers additionally require a
/// non-blank credential, at least one non-blank URL, and an
/// `expiresAt` still in the future at `now`. Anything else is the
/// fixed invalid-response message, except an expired credential and
/// a wrong-environment answer, which get their own fixed messages.
fn validate_pairing(
    value: &Value,
    requested: &str,
    primary_env: &str,
    now: Timestamp,
) -> Result<Pairing, String> {
    let invalid = || MSG_INVALID_RESPONSE.to_string();
    let environment_id = value
        .get("environmentId")
        .and_then(trimmed_nonempty)
        .ok_or_else(invalid)?;
    if environment_id != requested {
        return Err(MSG_WRONG_ENVIRONMENT.to_string());
    }
    if environment_id == primary_env {
        return Err(MSG_SELF.to_string());
    }
    // Both union members carry the target's label (contract); its
    // absence means this is not a well-formed pairing answer.
    value
        .get("label")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    match value.get("type").and_then(Value::as_str) {
        Some("unsupported") => {
            let reason = value
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            Ok(Pairing::Unsupported { reason })
        }
        Some("credential") => {
            let credential = value
                .get("credential")
                .and_then(|field| field.as_str())
                .map(str::trim)
                .filter(|text| {
                    !text.is_empty() && !text.chars().any(|c| c.is_whitespace() || c.is_control())
                })
                .ok_or_else(invalid)?
                .to_string();
            let expires_at: Timestamp = value
                .get("expiresAt")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?
                .trim()
                .parse()
                .map_err(|_| invalid())?;
            if expires_at <= now {
                return Err(MSG_EXPIRED_CREDENTIAL.to_string());
            }
            let urls_value = value
                .get("urls")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?;
            if urls_value.is_empty() {
                return Err(invalid());
            }
            let mut urls = Vec::with_capacity(urls_value.len());
            for url in urls_value {
                urls.push(trimmed_nonempty(url).ok_or_else(invalid)?);
            }
            Ok(Pairing::Credential { credential, urls })
        }
        _ => Err(invalid()),
    }
}

/// Whether a cached entry may be handed out for this call: minted
/// in the current generation, for the same primary environment and
/// origin, and answering as the requested environment.
#[allow(clippy::too_many_arguments)]
fn cache_matches(
    cached_generation: u64,
    generation: u64,
    cached_primary_env: &str,
    cached_primary_origin: &str,
    cached_env: &str,
    primary_env: &str,
    primary_origin: &str,
    environment: &str,
) -> bool {
    cached_generation == generation
        && cached_primary_env == primary_env
        && cached_primary_origin == primary_origin
        && cached_env == environment
}

struct Cached {
    client: Client,
    primary_env: String,
    primary_origin: String,
    generation: u64,
}

/// Per-environment single-flight state. The tokio lock is held
/// across one whole connect flight (ask, probes, pair), so
/// concurrent callers for the same environment take turns and later
/// ones reuse the cache instead of spending more credentials. The
/// generation is bumped by the synchronous `invalidate`, which
/// cannot await the lock: a flight that finishes after an
/// invalidation discards its result instead of caching it.
struct EnvState {
    lock: tokio::sync::Mutex<Option<Cached>>,
    generation: AtomicU64,
}

#[derive(Default)]
struct Inner {
    envs: Mutex<HashMap<String, Arc<EnvState>>>,
}

/// Cache of direct peer clients, one per linked environment for the
/// connected primary. Cloneable; clones share the cache. See the
/// module docs for the invalidation contract the session owner
/// follows.
#[derive(Clone, Default)]
pub(super) struct Peers {
    inner: Arc<Inner>,
}

impl Peers {
    fn env_state(&self, environment: &str) -> Arc<EnvState> {
        let mut envs = self
            .inner
            .envs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        envs.entry(environment.to_string())
            .or_insert_with(|| {
                Arc::new(EnvState {
                    lock: tokio::sync::Mutex::new(None),
                    generation: AtomicU64::new(0),
                })
            })
            .clone()
    }

    fn lookup_env_state(&self, environment: &str) -> Option<Arc<EnvState>> {
        let envs = self
            .inner
            .envs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        envs.get(environment).cloned()
    }

    /// The direct client for `environment`, pairing it through
    /// `primary` on first use (or after invalidation) and serving
    /// the cached session afterwards. Concurrent calls for the same
    /// environment share one flight. On any failure the error is a
    /// short fixed message and the primary is never substituted.
    pub(super) async fn client(
        &self,
        primary: &Client,
        environment: &str,
    ) -> Result<Client, String> {
        let environment = environment.trim();
        if environment.is_empty() {
            return Err(MSG_EMPTY_ENVIRONMENT.to_string());
        }
        let primary_env = primary.descriptor().environment_id.trim().to_string();
        if primary_env.is_empty() {
            return Err(MSG_PRIMARY_UNNAMED.to_string());
        }
        if environment == primary_env {
            return Err(MSG_SELF.to_string());
        }
        let primary_origin = primary.origin().to_string();
        let state = self.env_state(environment);
        let generation_at_start = state.generation.load(Ordering::SeqCst);
        let mut slot = state.lock.lock().await;
        if let Some(cached) = slot.as_ref() {
            if cache_matches(
                cached.generation,
                state.generation.load(Ordering::SeqCst),
                &cached.primary_env,
                &cached.primary_origin,
                cached.client.descriptor().environment_id.as_str(),
                &primary_env,
                &primary_origin,
                environment,
            ) {
                // A matching entry is not handed out on trust:
                // probe the cached peer itself (never the
                // primary) so a caller dispatching a write learns
                // pre-dispatch that the peer is gone, while its
                // draft is still restorable.
                let cached_client = cached.client.clone();
                let probe_result = probe_client(&cached_client).await;
                if state.generation.load(Ordering::SeqCst) != generation_at_start {
                    *slot = None;
                    return Err(MSG_CHANGED.to_string());
                }
                if probe_result.is_ok() {
                    return Ok(cached_client);
                }
                // Failed probe: evict the stale entry and refuse
                // this call pre-dispatch with the fixed
                // peer-unreachable message. The shared client is
                // deliberately not reconnected or closed here:
                // clones of it may carry simultaneous in-flight
                // dispatch, and a reconnect would drop that work.
                // Eviction leaves the slot empty, so a later call
                // pairs afresh exactly once instead of reusing
                // this session.
                *slot = None;
                return Err(MSG_UNREACHABLE.to_string());
            }
        }
        // Anything cached that did not match is stale for this call
        // (older generation, another primary, another environment).
        *slot = None;
        if state.generation.load(Ordering::SeqCst) != generation_at_start {
            return Err(MSG_CHANGED.to_string());
        }
        let result = connect(primary, environment, &primary_env).await;
        if state.generation.load(Ordering::SeqCst) != generation_at_start {
            if let Ok(client) = &result {
                let _ = client.close().await;
            }
            return Err(MSG_CHANGED.to_string());
        }
        if let Ok(client) = &result {
            *slot = Some(Cached {
                client: client.clone(),
                primary_env: primary_env.clone(),
                primary_origin,
                generation: generation_at_start,
            });
        }
        result
    }

    /// Drop the cached client for `environment` and refuse any
    /// session minted by a flight that started before this call.
    /// Synchronous and non-blocking: when a connect flight holds the
    /// per-environment lock, the generation bump alone guarantees
    /// its result is discarded on completion. Unknown environments
    /// are a no-op and create no state.
    pub(super) fn invalidate(&self, environment: &str) {
        let environment = environment.trim();
        if environment.is_empty() {
            return;
        }
        let Some(state) = self.lookup_env_state(environment) else {
            return;
        };
        state.generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut slot) = state.lock.try_lock() {
            *slot = None;
        };
    }
}

/// Probe `urls` in listed order, at most [`MAX_ENDPOINT_PROBES`]
/// at a time, and return the first endpoint answering as
/// `environment` exactly, plus whether any probed address answered
/// as a different environment. Windows run one after another in
/// listed order and answers are taken in listed order, so priority
/// matches probing everything at once; later windows are never
/// probed once an exact answer wins, and the winning window's
/// remaining probes are aborted. Failed probes do not count as
/// reached.
async fn select_endpoint<Fut, F>(
    urls: &[String],
    environment: &str,
    mut probe: F,
) -> (Option<Endpoint>, bool)
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<Endpoint, String>> + Send + 'static,
{
    let mut saw_wrong_environment = false;
    for window in urls.chunks(MAX_ENDPOINT_PROBES) {
        let mut probes: Vec<Option<tokio::task::JoinHandle<Result<Endpoint, String>>>> =
            Vec::with_capacity(window.len());
        for url in window {
            probes.push(Some(tokio::spawn(probe(url.clone()))));
        }
        for probe_handle in probes.iter_mut() {
            let Some(handle) = probe_handle.take() else {
                continue;
            };
            match handle.await {
                Ok(Ok(found)) if found.environment_id == environment => {
                    for probe_handle in probes.iter_mut() {
                        if let Some(handle) = probe_handle.take() {
                            handle.abort();
                        }
                    }
                    return (Some(found), saw_wrong_environment);
                }
                Ok(Ok(_found)) => saw_wrong_environment = true,
                Ok(Err(_)) | Err(_) => {}
            }
        }
    }
    (None, saw_wrong_environment)
}

/// One full pairing flight: ask the primary once, probe the listed
/// addresses through `poc::remote`, take the first endpoint that
/// answers as `environment` exactly, and exchange the credential
/// there exactly once with `poc::pair`. Never saves the credential
/// or the session, and never falls back to the primary.
async fn connect(primary: &Client, environment: &str, primary_env: &str) -> Result<Client, String> {
    let answer = tokio::time::timeout(
        PAIR_CALL_TIMEOUT,
        primary.call(
            TAG_PAIR_CLIENT,
            serde_json::json!({ "environmentId": environment }),
        ),
    )
    .await
    .map_err(|_| MSG_PAIR_CALL_TIMEOUT.to_string())?
    .map_err(|error| pair_call_error_message(&error).to_string())?;
    let (credential, urls) =
        match validate_pairing(&answer, environment, primary_env, Timestamp::now())? {
            Pairing::Credential { credential, urls } => (credential, urls),
            Pairing::Unsupported { reason } => return Err(unsupported_message(&reason).to_string()),
        };

    // Probe the listed addresses in bounded windows (each remote()
    // fetch is already timeout-bounded) and take the first exact
    // answer in the linking environment's order. Addresses
    // answering as a different environment do not count as reached.
    let (endpoint, saw_wrong_environment) =
        select_endpoint(&urls, environment, |url| async move { poc::remote(&url).await }).await;
    let Some(endpoint) = endpoint else {
        return Err(if saw_wrong_environment {
            MSG_WRONG_ENVIRONMENT.to_string()
        } else {
            MSG_UNREACHABLE.to_string()
        });
    };

    // Exactly one exchange of the one-time credential, on the
    // descriptor-exact endpoint. `poc::pair` re-checks the
    // descriptor before exchanging; the timeout only abandons the
    // attempt, it never retries it inside this call.
    let client = tokio::time::timeout(PAIR_EXCHANGE_TIMEOUT, poc::pair(&endpoint, &credential))
        .await
        .map_err(|_| MSG_PAIR_TIMEOUT.to_string())?
        .map_err(|error| pair_exchange_error_message(&error).to_string())?;
    if client.descriptor().environment_id != environment {
        let _ = client.close().await;
        return Err(MSG_WRONG_ENVIRONMENT.to_string());
    }
    Ok(client)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: &str = "2026-12-13T12:00:00Z";
    const LATER: &str = "2026-12-13T12:03:00Z";
    const SECRET: &str = "ONE-TIME-CREDENTIAL";

    fn now() -> Timestamp {
        NOW.parse().expect("fixed timestamp")
    }

    fn credential_answer() -> Value {
        json!({
            "type": "credential",
            "environmentId": "env-peer",
            "label": "Peer",
            "urls": ["https://peer.example:43117", "http://192.168.1.20:43117"],
            "credential": SECRET,
            "expiresAt": LATER,
        })
    }

    fn assert_no_secret(message: &str) {
        assert!(
            !message.contains(SECRET),
            "error must not leak the credential: {message}"
        );
    }

    #[test]
    fn credential_answer_validates() {
        let pairing = validate_pairing(&credential_answer(), "env-peer", "env-primary", now())
            .expect("valid credential answer");
        match pairing {
            Pairing::Credential { credential, urls } => {
                assert_eq!(credential, SECRET);
                assert_eq!(
                    urls,
                    ["https://peer.example:43117", "http://192.168.1.20:43117"]
                );
            }
            other => panic!("expected credential, got {other:?}"),
        }
    }

    #[test]
    fn wrong_environment_answer_is_rejected_without_the_credential() {
        let mut answer = credential_answer();
        answer["environmentId"] = json!("env-other");
        let error = validate_pairing(&answer, "env-peer", "env-primary", now())
            .expect_err("wrong environment must be rejected");
        assert_eq!(error, MSG_WRONG_ENVIRONMENT);
        assert_no_secret(&error);
    }

    #[test]
    fn answer_naming_the_primary_itself_is_rejected() {
        let mut answer = credential_answer();
        answer["environmentId"] = json!("env-primary");
        let error = validate_pairing(&answer, "env-primary", "env-primary", now())
            .expect_err("self pairing must be rejected");
        assert_eq!(error, MSG_SELF);
        assert_no_secret(&error);
    }

    #[test]
    fn unsupported_answers_carry_their_reason_to_a_fixed_message() {
        for (reason, expected) in [
            (
                "link_access",
                "this link cannot pair this client; pair on that machine with a code",
            ),
            (
                "version",
                "that machine needs an update before it can pair this client",
            ),
            (
                "refused",
                "that machine refused to pair this client; pair there with a code",
            ),
            ("unreachable", MSG_UNREACHABLE),
            ("something-new", MSG_UNSUPPORTED_GENERIC),
        ] {
            let answer = json!({
                "type": "unsupported",
                "environmentId": "env-peer",
                "label": "Peer",
                "urls": ["https://peer.example:43117"],
                "reason": reason,
            });
            let pairing = validate_pairing(&answer, "env-peer", "env-primary", now())
                .expect("unsupported answer validates");
            match pairing {
                Pairing::Unsupported { reason: got } => {
                    assert_eq!(got, reason);
                    assert_eq!(unsupported_message(&got), expected);
                }
                other => panic!("expected unsupported, got {other:?}"),
            }
        }
    }

    #[test]
    fn unsupported_for_the_wrong_environment_is_still_rejected_as_wrong() {
        let answer = json!({
            "type": "unsupported",
            "environmentId": "env-other",
            "label": "Other",
            "urls": [],
            "reason": "link_access",
        });
        let error = validate_pairing(&answer, "env-peer", "env-primary", now())
            .expect_err("wrong environment must win over the reason");
        assert_eq!(error, MSG_WRONG_ENVIRONMENT);
    }

    #[test]
    fn expired_credential_is_rejected_before_any_exchange() {
        let mut answer = credential_answer();
        answer["expiresAt"] = json!(NOW);
        let error = validate_pairing(&answer, "env-peer", "env-primary", now())
            .expect_err("credential expiring at now must be rejected");
        assert_eq!(error, MSG_EXPIRED_CREDENTIAL);
        assert_no_secret(&error);
    }

    #[test]
    fn malformed_credential_answers_are_rejected() {
        let cases: Vec<Value> = vec![
            // Empty and whitespace-bearing credentials.
            json!({ "credential": "  " }),
            json!({ "credential": "a b" }),
            // Missing or past-format expiry.
            json!({ "expiresAt": "not-a-time" }),
            json!({ "expiresAt": 123 }),
            // No URLs, a blank URL, a non-string URL.
            json!({ "urls": [] }),
            json!({ "urls": [" "] }),
            json!({ "urls": [42] }),
            json!({ "urls": "https://peer.example:43117" }),
        ];
        for patch in cases {
            let mut answer = credential_answer();
            answer
                .as_object_mut()
                .expect("object answer")
                .extend(patch.as_object().expect("object patch").clone());
            let error = validate_pairing(&answer, "env-peer", "env-primary", now())
                .expect_err("malformed answer must be rejected");
            assert_eq!(error, MSG_INVALID_RESPONSE);
            assert_no_secret(&error);
        }
        // Missing credential and unknown answer type.
        let mut answer = credential_answer();
        answer.as_object_mut().expect("object").remove("credential");
        assert_eq!(
            validate_pairing(&answer, "env-peer", "env-primary", now()),
            Err(MSG_INVALID_RESPONSE.to_string())
        );
        let mut answer = credential_answer();
        answer["type"] = json!("mystery");
        assert_eq!(
            validate_pairing(&answer, "env-peer", "env-primary", now()),
            Err(MSG_INVALID_RESPONSE.to_string())
        );
        // Missing label breaks the contract's common target shape.
        let mut answer = credential_answer();
        answer.as_object_mut().expect("object").remove("label");
        assert_eq!(
            validate_pairing(&answer, "env-peer", "env-primary", now()),
            Err(MSG_INVALID_RESPONSE.to_string())
        );
        // Blank environment id.
        let mut answer = credential_answer();
        answer["environmentId"] = json!(" ");
        assert_eq!(
            validate_pairing(&answer, "env-peer", "env-primary", now()),
            Err(MSG_INVALID_RESPONSE.to_string())
        );
    }

    #[test]
    fn pair_debug_redacts_the_credential() {
        let pairing = validate_pairing(&credential_answer(), "env-peer", "env-primary", now())
            .expect("valid credential answer");
        let rendered = format!("{pairing:?}");
        assert!(!rendered.contains(SECRET), "debug leaked the credential");
    }

    #[test]
    fn pair_call_errors_map_to_fixed_messages_without_server_text() {
        let rpc = |reason: &str| kcode_rpc::Error::Rpc {
            request_id: 7,
            causes: vec![json!({
                "_tag": "Fail",
                "error": {
                    "_tag": "PeerLinkError",
                    "reason": reason,
                    "message": "raw server detail that must not surface",
                },
            })],
        };
        for (reason, expected) in [
            ("disabled", MSG_LINK_DISABLED),
            ("unknown_link", MSG_LINK_GONE),
            ("expired", MSG_LINK_EXPIRED),
            ("unreachable", MSG_UNREACHABLE),
            ("incompatible", MSG_LINK_INCOMPATIBLE),
            ("self", MSG_SELF),
            ("storage", MSG_LINK_STORAGE),
            ("pairing_rejected", MSG_PAIRING_REFUSED),
        ] {
            let message = pair_call_error_message(&rpc(reason));
            assert_eq!(message, expected, "reason {reason}");
            assert!(!message.contains("raw server detail"));
        }
        assert_eq!(
            pair_call_error_message(&kcode_rpc::Error::Disconnected),
            MSG_PRIMARY_LOST
        );
        assert_eq!(
            pair_call_error_message(&kcode_rpc::Error::Transport("raw transport".into())),
            MSG_PRIMARY_LOST
        );
        assert_eq!(
            pair_call_error_message(&kcode_rpc::Error::Forbidden {
                status: 403,
                body: "raw body".into(),
            }),
            MSG_PAIR_REQUEST_REFUSED
        );
        assert_eq!(
            pair_call_error_message(&kcode_rpc::Error::Unauthorized {
                status: 401,
                body: "raw body".into(),
            }),
            MSG_PAIR_REQUEST_REFUSED
        );
    }

    #[test]
    fn pair_exchange_errors_map_by_transport_classification() {
        assert_eq!(
            pair_exchange_error_message("server rejected the credentials"),
            MSG_PAIRING_REFUSED
        );
        assert_eq!(
            pair_exchange_error_message("server identity does not match the saved server"),
            MSG_WRONG_ENVIRONMENT
        );
        assert_eq!(
            pair_exchange_error_message("server protocol is not supported by this app"),
            MSG_LINK_INCOMPATIBLE
        );
        assert_eq!(
            pair_exchange_error_message("could not reach the server"),
            MSG_UNREACHABLE
        );
        assert_eq!(
            pair_exchange_error_message("server address is not valid"),
            MSG_BAD_ROUTE
        );
        assert_eq!(
            pair_exchange_error_message("saved session could not be stored"),
            MSG_PAIR_FAILED
        );
    }

    #[test]
    fn endpoint_selection_takes_first_exact_in_listed_order() {
        // The first window holds a failure, a wrong-environment
        // answer, and two exact answers: the earlier-listed exact
        // must win, and the next window must never be probed.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("runtime");
        let called = Arc::new(Mutex::new(Vec::<String>::new()));
        let probe_called = Arc::clone(&called);
        let probe = move |url: String| {
            let called = Arc::clone(&probe_called);
            async move {
                called
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push(url.clone());
                let environment_id = match url.as_str() {
                    "https://exact-a.example" | "https://exact-b.example" => "env-peer",
                    "https://wrong.example" => "env-other",
                    _ => return Err("no answer".to_string()),
                };
                Ok(Endpoint {
                    origin: url,
                    environment_id: environment_id.to_string(),
                    server_version: "1".to_string(),
                    local: false,
                })
            }
        };
        let urls: Vec<String> = [
            "https://fail.example",
            "https://wrong.example",
            "https://exact-a.example",
            "https://exact-b.example",
            "https://exact-c.example",
        ]
        .iter()
        .map(|url| url.to_string())
        .collect();
        let (endpoint, saw_wrong) = runtime.block_on(select_endpoint(&urls, "env-peer", probe));
        let endpoint = endpoint.expect("an exact endpoint");
        assert_eq!(endpoint.origin, "https://exact-a.example");
        assert!(saw_wrong, "wrong-environment answers are still noted");
        let called = called.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        assert!(
            !called.iter().any(|url| url == "https://exact-c.example"),
            "later windows must not be probed once an exact answer wins: {called:?}"
        );
    }

    #[test]
    fn cache_match_requires_generation_primary_and_environment() {
        let matches = |generation: u64, primary_env: &str, origin: &str, env: &str| {
            cache_matches(
                3,
                generation,
                "env-primary",
                "https://primary.example:43117",
                "env-peer",
                primary_env,
                origin,
                env,
            )
        };
        assert!(matches(
            3,
            "env-primary",
            "https://primary.example:43117",
            "env-peer"
        ));
        assert!(!matches(
            4,
            "env-primary",
            "https://primary.example:43117",
            "env-peer"
        ));
        assert!(!matches(
            3,
            "env-other-primary",
            "https://primary.example:43117",
            "env-peer"
        ));
        assert!(!matches(
            3,
            "env-primary",
            "https://elsewhere.example:43117",
            "env-peer"
        ));
        assert!(!matches(
            3,
            "env-primary",
            "https://primary.example:43117",
            "env-other"
        ));
    }

    #[test]
    fn invalidate_bumps_generation_and_creates_no_state_for_unknown_envs() {
        let peers = Peers::default();
        peers.invalidate("env-unknown");
        {
            let envs = peers
                .inner
                .envs
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            assert!(envs.is_empty(), "unknown-env invalidate created state");
        }
        let state = peers.env_state("env-peer");
        assert_eq!(state.generation.load(Ordering::SeqCst), 0);
        peers.invalidate("env-peer");
        assert_eq!(state.generation.load(Ordering::SeqCst), 1);
        peers.invalidate("  env-peer  ");
        assert_eq!(state.generation.load(Ordering::SeqCst), 2);
        peers.invalidate("");
        assert_eq!(state.generation.load(Ordering::SeqCst), 2);
        // Other environments are untouched.
        peers.invalidate("env-other");
        assert_eq!(state.generation.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn clones_share_one_cache_state() {
        let peers = Peers::default();
        let clone = peers.clone();
        let first = peers.env_state("env-peer");
        let second = clone.env_state("env-peer");
        assert!(Arc::ptr_eq(&first, &second));
        clone.invalidate("env-peer");
        assert_eq!(first.generation.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn timeouts_stay_bounded_above_the_server_probe_bounds() {
        // The server's ask path bounds each peer probe at 10s
        // (non-loopback) twice (resolve race, then the pairing
        // call); the client bound must cover both legs.
        assert!(PAIR_CALL_TIMEOUT > Duration::from_secs(20));
        assert!(PAIR_EXCHANGE_TIMEOUT >= Duration::from_secs(30));
        assert_eq!(TAG_PAIR_CLIENT, "peerLinks.pairClient");
        // The cached-peer probe is one clock read on the peer
        // itself, bounded well under the pairing flights.
        assert_eq!(TAG_SERVER_PROBE, "server.probe");
        assert_eq!(PROBE_TIMEOUT, Duration::from_secs(5));
        // Endpoint validation stays small-bounded (see select_endpoint).
        assert_eq!(MAX_ENDPOINT_PROBES, 4);
    }
}

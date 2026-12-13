//! Live contract test for the KCode orchestration RPC client (PK-008).
//!
//! Run against a dev server by the lead, e.g.:
//! `node service/run.ts exec rpc/target/debug/rpc-contract-test`
//!
//! Env: `SPIKE_ORIGIN`, `SPIKE_ENVIRONMENT_ID`, `SPIKE_GRANT` (required);
//! `SPIKE_GRANT_B` (second session for the HTTP oracle and revoke),
//! `SPIKE_CWD`, `SPIKE_THREAD_ID`, `SPIKE_PROJECT_ID` (precreated thread),
//! `SPIKE_REVOKE` (executable invoked with the session id to revoke),
//! `SPIKE_SEED` (disconnect RNG seed, default fixed).
//!
//! Secrets (grants, tokens) are never printed. Session ids are consumed by
//! the revoke step only and never printed.

use std::collections::HashSet;
use std::time::Duration;

use kcode_rpc::{Client, Error, Subscription};
use serde_json::{json, Value};
use tokio::process::Command;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

type BResult<T> = Result<T, String>;

const DISCONNECT_ROUNDS: usize = 100;

fn err<T>(msg: impl Into<String>) -> BResult<T> {
    Err(msg.into())
}

struct Rng(u64);

impl Rng {
    fn next_u64(&mut self) -> u64 {
        // splitmix64: deterministic across runs for a fixed seed.
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next_u64() % n
    }

    fn hex_id(&mut self, prefix: &str) -> String {
        format!("{prefix}-{:016x}{:016x}", self.next_u64(), self.next_u64())
    }
}

fn env_required(name: &str) -> BResult<String> {
    match std::env::var(name) {
        Ok(v) if !v.trim().is_empty() => Ok(v),
        _ => err(format!("missing env {name}")),
    }
}

fn env_optional(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

async fn with_timeout<T, F: std::future::Future<Output = T>>(
    secs: u64,
    fut: F,
    label: &str,
) -> BResult<T> {
    tokio::time::timeout(Duration::from_secs(secs), fut)
        .await
        .map_err(|_| format!("{label}: timed out after {secs}s"))
}

fn kind_of(item: &Value) -> &str {
    item.get("kind").and_then(Value::as_str).unwrap_or("")
}

fn seq_of(item: &Value) -> Option<u64> {
    item.get("sequence")
        .and_then(Value::as_u64)
        .or_else(|| item.get("snapshotSequence").and_then(Value::as_u64))
        .or_else(|| {
            item.get("snapshot")
                .and_then(|s| s.get("snapshotSequence"))
                .and_then(Value::as_u64)
        })
}

/// Drain a subscription until its `synchronized` marker (the server's
/// caught-up point), collecting every item.
async fn drain_until_synchronized(
    sub: &mut Subscription,
    timeout_secs: u64,
    label: &str,
) -> BResult<Vec<Value>> {
    let mut items = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return err(format!("{label}: no synchronized marker within {timeout_secs}s"));
        }
        let item = tokio::time::timeout(remaining, sub.next())
            .await
            .map_err(|_| format!("{label}: timed out waiting for next item"))?
            .map_err(|e| format!("{label}: stream error: {e}"))?;
        let done = kind_of(&item) == "synchronized";
        items.push(item);
        if done {
            return Ok(items);
        }
    }
}

async fn http_get_json(
    http: &reqwest::Client,
    origin: &str,
    token: &str,
    path: &str,
    protocol_header: bool,
) -> BResult<Value> {
    let mut request = http
        .get(format!("{origin}{path}"))
        .header("authorization", format!("Bearer {token}"));
    if protocol_header {
        request = request.header("x-kcode-orchestration-protocol", "2");
    }
    let response = request
        .send()
        .await
        .map_err(|e| format!("GET {path}: {e}"))?;
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    if status != 200 {
        return err(format!("GET {path}: http {status}: {}", truncate(&body)));
    }
    serde_json::from_str(&body).map_err(|e| format!("GET {path}: decode: {e}"))
}

async fn http_post_json(
    http: &reqwest::Client,
    origin: &str,
    token: &str,
    path: &str,
    payload: Value,
) -> BResult<(u16, Value)> {
    let response = http
        .post(format!("{origin}{path}"))
        .header("authorization", format!("Bearer {token}"))
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("POST {path}: {e}"))?;
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    let value: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    Ok((status, value))
}

fn truncate(text: &str) -> String {
    text.chars().take(300).collect()
}

fn differing_keys(a: &Value, b: &Value) -> Vec<String> {
    let mut keys = Vec::new();
    if let (Value::Object(am), Value::Object(bm)) = (a, b) {
        for (k, v) in am {
            if bm.get(k) != Some(v) {
                keys.push(k.clone());
            }
        }
        for k in bm.keys() {
            if !am.contains_key(k) {
                keys.push(k.clone());
            }
        }
    }
    keys
}

struct Ctx {
    origin: String,
    environment_id: String,
    thread_id: String,
    project_id: Option<String>,
    cwd: Option<String>,
    client_a: Client,
    client_b: Option<Client>,
    oracle_token: String,
    http: reqwest::Client,
    rng: Rng,
}

fn projection_title(projection: &Value) -> Option<String> {
    projection
        .pointer("/thread/title")
        .and_then(Value::as_str)
        .map(str::to_string)
}

/// Drain a live subscription until it goes quiet (no synchronized marker is
/// emitted on the live tail after the initial one).
async fn drain_until_quiet(
    sub: &mut Subscription,
    idle: Duration,
    max: Duration,
    label: &str,
) -> BResult<Vec<Value>> {
    let mut items = Vec::new();
    let deadline = tokio::time::Instant::now() + max;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return err(format!("{label}: still streaming after {max:?}"));
        }
        match tokio::time::timeout(idle.min(remaining), sub.next()).await {
            Ok(Ok(item)) => items.push(item),
            Ok(Err(e)) => return err(format!("{label}: stream error: {e}")),
            Err(_) => return Ok(items),
        }
    }
}

/// Poll `getThreadProjection` until no run is active and two consecutive
/// reads are identical. Used at quiescence points (after a canceled turn)
/// where the next step asserts full projection equality.
async fn wait_no_active_run(
    client: &Client,
    thread_id: &str,
    timeout_secs: u64,
    label: &str,
) -> BResult<Value> {
    const ACTIVE: [&str; 5] = ["preparing", "queued", "starting", "running", "waiting"];
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);
    let mut stable_projection: Option<Value> = None;
    loop {
        let projection = with_timeout(
            10,
            client.call(
                "orchestration.getThreadProjection",
                json!({ "threadId": thread_id }),
            ),
            label,
        )
        .await?
        .map_err(|e| format!("{label}: projection poll: {e}"))?;
        let active = projection
            .get("runs")
            .and_then(Value::as_array)
            .is_some_and(|runs| {
                runs.iter().any(|run| {
                    ACTIVE.contains(&run.get("status").and_then(Value::as_str).unwrap_or(""))
                })
            });
        if active {
            stable_projection = None;
        } else if stable_projection.as_ref() == Some(&projection) {
            return Ok(projection);
        } else {
            stable_projection = Some(projection);
        }
        if tokio::time::Instant::now() >= deadline {
            return err(format!(
                "{label}: run still active or projection still changing after {timeout_secs}s"
            ));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// Require at least one application Ping/Pong round trip on the current
/// socket before the first forced disconnect. The client library pings
/// every 5s per connection, so this holds one socket open until the tick
/// fires instead of accepting the historical `pings=0` non-proof.
async fn require_ping_pong(client: &Client) -> BResult<()> {
    let baseline = client.stats();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let stats = client.stats();
        let pings = stats.pings_sent.saturating_sub(baseline.pings_sent);
        let pongs = stats.pongs_received.saturating_sub(baseline.pongs_received);
        if pings >= 1 && pongs >= 1 {
            println!("PASS live Ping/Pong before first disconnect: pingsDelta={pings} pongsDelta={pongs}");
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return err(format!(
                "Ping/Pong: no live round trip within 20s (pingsDelta={pings} pongsDelta={pongs})"
            ));
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

struct HeldUpdate {
    seq: u64,
    title: String,
    projection: Value,
    snapshot_replaced: bool,
}

/// Thread-payload events that replace `thread` with the full
/// `OrchestrationV2AppThread` payload and bump the projection's top-level
/// `updatedAt` to `event.occurredAt`. This is the `thread.metadata-updated`
/// group in the app reducer (`orchestrationV2Projection.ts`) and its server
/// mirror (`ProjectionStore.applyToProjection`); the payload carries every
/// thread field change (title, thread `updatedAt`, `titleRenamed`, ...),
/// and the top-level bump is the only other change.
const THREAD_BUMP_EVENTS: [&str; 18] = [
    "thread.created",
    "thread.archived",
    "thread.unarchived",
    "thread.deleted",
    "thread.settled",
    "thread.unsettled",
    "thread.snoozed",
    "thread.unsnoozed",
    "thread.auto-settle-set",
    "thread.pinned",
    "thread.unpinned",
    "thread.pin-reordered",
    "thread.metadata-updated",
    "thread.runtime-mode-updated",
    "thread.interaction-mode-updated",
    "thread.model-selection-updated",
    "thread.provider-switched",
    "thread.guest-share-updated",
];

/// Thread-payload events whose top-level `updatedAt` becomes the payload
/// thread's own `updatedAt` (app reducer reorder/PR-sync group).
const THREAD_PAYLOAD_UPDATED_AT_EVENTS: [&str; 3] = [
    "thread.active-reordered",
    "thread.pull-request-synced",
    "thread.issue-synced",
];

/// Thread-payload events that replace `thread` without bumping the
/// projection's top-level `updatedAt` (app reducer no-bump group).
const THREAD_NO_BUMP_EVENTS: [&str; 5] = [
    "thread.visited",
    "thread.tags-updated",
    "thread.tool-overrides-updated",
    "thread.advisor-updated",
    "thread.marked-unread",
];

fn set_projection_key(projection: &mut Value, key: &str, value: Value, label: &str) -> BResult<()> {
    match projection {
        Value::Object(map) => {
            map.insert(key.to_string(), value);
            Ok(())
        }
        _ => err(format!("{label}: held projection is not an object")),
    }
}

fn require_payload_thread_id(
    payload: &Value,
    held_thread_id: &str,
    event_type: &str,
    label: &str,
) -> BResult<()> {
    match payload.get("id").and_then(Value::as_str) {
        Some(id) if id == held_thread_id => Ok(()),
        other => err(format!(
            "{label}: {event_type} payload thread id {other:?} != held {held_thread_id:?}"
        )),
    }
}

/// Fold one resume drain (items up to `synchronized`) into the held
/// projection. There is no `None` projection outcome: the event path folds
/// each replayed event into a clone of the held projection, so the result
/// can be compared to the HTTP oracle in full on every round.
///
/// Event path: event sequences must be contiguous from `held_seq + 1`.
/// Thread-payload events fold exactly as the app reducer folds them
/// (see the `THREAD_*_EVENTS` groups above, plus `thread.visit-recorded`).
/// `unknown-event` items advance the cursor only, per the contracts'
/// forward-compatibility rule. Any other event type is a failure: this
/// fold covers the stable title-round state only, and silently skipping a
/// projection-changing event would fake the oracle comparison. When
/// `expected_title` is given, exactly one `thread.metadata-updated` event
/// must carry that title, at exactly `expected_seq`.
///
/// Snapshot path (the only alternative): exactly one snapshot item, first,
/// with `snapshotSequence` covering the held sequence (and the expected
/// event sequence when given). Anything else is a failure.
fn fold_resume(
    items: &[Value],
    held_seq: u64,
    held_projection: &Value,
    expected_title: Option<(&str, u64)>,
    label: &str,
) -> BResult<HeldUpdate> {
    let held_thread_id = held_projection
        .pointer("/thread/id")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{label}: held projection without thread id"))?
        .to_string();
    let snapshots: Vec<&Value> = items.iter().filter(|i| kind_of(i) == "snapshot").collect();
    if !snapshots.is_empty() {
        if snapshots.len() != 1 {
            return err(format!("{label}: {} snapshot items in one resume", snapshots.len()));
        }
        if kind_of(&items[0]) != "snapshot" {
            return err(format!("{label}: snapshot item is not first in resume"));
        }
        let snapshot = snapshots[0];
        let snapshot_seq = snapshot
            .get("snapshotSequence")
            .and_then(Value::as_u64)
            .ok_or_else(|| format!("{label}: snapshot without snapshotSequence"))?;
        if snapshot_seq < held_seq {
            return err(format!(
                "{label}: snapshot sequence {snapshot_seq} behind held {held_seq}"
            ));
        }
        if let Some((_, expected_seq)) = expected_title
            && snapshot_seq < expected_seq {
                return err(format!(
                    "{label}: snapshot sequence {snapshot_seq} does not cover expected {expected_seq}"
                ));
            }
        let projection = snapshot
            .get("projection")
            .cloned()
            .ok_or_else(|| format!("{label}: snapshot without projection"))?;
        if projection.pointer("/thread/id").and_then(Value::as_str) != Some(held_thread_id.as_str()) {
            return err(format!("{label}: snapshot projection for a different thread"));
        }
        let title = projection_title(&projection)
            .ok_or_else(|| format!("{label}: snapshot projection without thread title"))?;
        if let Some((expected, _)) = expected_title
            && title != expected {
                return err(format!(
                    "{label}: snapshot replacement title {title:?} != expected {expected:?}"
                ));
            }
        return Ok(HeldUpdate {
            seq: snapshot_seq,
            title,
            projection,
            snapshot_replaced: true,
        });
    }

    let mut projection = held_projection.clone();
    let mut seq = held_seq;
    let mut title_events = 0usize;
    let mut title_event_seq: Option<u64> = None;
    for item in items {
        let kind = kind_of(item);
        if kind == "synchronized" {
            continue;
        }
        if kind != "event" && kind != "unknown-event" {
            continue;
        }
        let event_seq = seq_of(item)
            .ok_or_else(|| format!("{label}: event without sequence"))?;
        if event_seq != seq + 1 {
            return err(format!(
                "{label}: non-contiguous replay: expected {}, got {event_seq}",
                seq + 1
            ));
        }
        seq = event_seq;
        if kind == "unknown-event" {
            // Contracts: skip unknown event types while advancing the
            // resume cursor; the projection does not change.
            continue;
        }
        let event = item
            .get("event")
            .ok_or_else(|| format!("{label}: event item at {event_seq} without event"))?;
        let event_type = event
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("{label}: event at {event_seq} without type"))?;
        if event.get("threadId").and_then(Value::as_str) != Some(held_thread_id.as_str()) {
            return err(format!(
                "{label}: event {event_type:?} at {event_seq} is for a different thread"
            ));
        }
        if THREAD_BUMP_EVENTS.contains(&event_type) {
            let payload = event
                .get("payload")
                .ok_or_else(|| format!("{label}: {event_type} at {event_seq} without payload"))?;
            require_payload_thread_id(payload, &held_thread_id, event_type, label)?;
            let occurred_at = event
                .get("occurredAt")
                .cloned()
                .ok_or_else(|| format!("{label}: {event_type} at {event_seq} without occurredAt"))?;
            set_projection_key(&mut projection, "thread", payload.clone(), label)?;
            set_projection_key(&mut projection, "updatedAt", occurred_at, label)?;
            if event_type == "thread.metadata-updated" {
                let folded_title = payload
                    .get("title")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        format!("{label}: thread.metadata-updated at {event_seq} without payload title")
                    })?;
                if let Some((expected, _)) = expected_title
                    && folded_title == expected {
                        title_events += 1;
                        title_event_seq = Some(event_seq);
                    }
            }
        } else if THREAD_PAYLOAD_UPDATED_AT_EVENTS.contains(&event_type) {
            let payload = event
                .get("payload")
                .ok_or_else(|| format!("{label}: {event_type} at {event_seq} without payload"))?;
            require_payload_thread_id(payload, &held_thread_id, event_type, label)?;
            let payload_updated_at = payload
                .get("updatedAt")
                .cloned()
                .ok_or_else(|| format!("{label}: {event_type} at {event_seq} without payload updatedAt"))?;
            set_projection_key(&mut projection, "thread", payload.clone(), label)?;
            set_projection_key(&mut projection, "updatedAt", payload_updated_at, label)?;
        } else if THREAD_NO_BUMP_EVENTS.contains(&event_type) {
            let payload = event
                .get("payload")
                .ok_or_else(|| format!("{label}: {event_type} at {event_seq} without payload"))?;
            require_payload_thread_id(payload, &held_thread_id, event_type, label)?;
            set_projection_key(&mut projection, "thread", payload.clone(), label)?;
        } else if event_type == "thread.visit-recorded" {
            // applyOrchestrationV2ThreadVisit: copy visit fields onto the
            // held thread, no top-level bump.
            let payload = event
                .get("payload")
                .ok_or_else(|| format!("{label}: {event_type} at {event_seq} without payload"))?;
            let last_visited_at = payload
                .get("lastVisitedAt")
                .cloned()
                .ok_or_else(|| format!("{label}: {event_type} at {event_seq} without lastVisitedAt"))?;
            let thread = projection
                .pointer_mut("/thread")
                .ok_or_else(|| format!("{label}: held projection without thread"))?;
            match thread {
                Value::Object(map) => {
                    map.insert("lastVisitedAt".to_string(), last_visited_at);
                    if let Some(opens) = payload.get("opens").cloned() {
                        map.insert("opens".to_string(), opens);
                    }
                }
                _ => return err(format!("{label}: held thread is not an object")),
            }
        } else {
            return err(format!(
                "{label}: unexpected event type {event_type:?} at sequence {event_seq} in held fold; \
                 the held projection covers thread-payload events only, so the comparison would be faked"
            ));
        }
    }
    let title = projection_title(&projection)
        .ok_or_else(|| format!("{label}: folded projection without thread title"))?;
    if let Some((expected, expected_seq)) = expected_title {
        if title_events != 1 {
            return err(format!(
                "{label}: expected exactly 1 title event for {expected:?}, found {title_events}"
            ));
        }
        if title_event_seq != Some(expected_seq) {
            return err(format!(
                "{label}: title event sequence {:?} != dispatch sequence {expected_seq}",
                title_event_seq
            ));
        }
        if title != expected {
            return err(format!(
                "{label}: folded title {title:?} != expected {expected:?}"
            ));
        }
    }
    Ok(HeldUpdate {
        seq,
        title,
        projection,
        snapshot_replaced: false,
    })
}

/// HTTP oracle: full thread snapshot over plain HTTP with grant B's session
/// (independent of the WS client under test). Falls back to A's token when
/// no grant B was supplied.
async fn oracle_full(ctx: &Ctx) -> BResult<Value> {
    http_get_json(
        &ctx.http,
        &ctx.origin,
        &ctx.oracle_token,
        &format!("/api/orchestration/threads/{}", ctx.thread_id),
        true,
    )
    .await
}

struct ReplayCounts {
    user_items: usize,
    user_messages: usize,
    runs: usize,
    text_matches: bool,
}

fn replay_counts(projection: &Value, message_id: &str, text: &str) -> ReplayCounts {
    let user_items: Vec<&Value> = projection
        .get("turnItems")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| {
                    item.get("type").and_then(Value::as_str) == Some("user_message")
                        && item.get("messageId").and_then(Value::as_str) == Some(message_id)
                })
                .collect()
        })
        .unwrap_or_default();
    let user_messages: Vec<&Value> = projection
        .get("messages")
        .and_then(Value::as_array)
        .map(|messages| {
            messages
                .iter()
                .filter(|message| {
                    message.get("id").and_then(Value::as_str) == Some(message_id)
                        && message.get("role").and_then(Value::as_str) == Some("user")
                })
                .collect()
        })
        .unwrap_or_default();
    let runs: Vec<&Value> = projection
        .get("runs")
        .and_then(Value::as_array)
        .map(|runs| {
            runs.iter()
                .filter(|run| {
                    run.get("userMessageId").and_then(Value::as_str) == Some(message_id)
                })
                .collect()
        })
        .unwrap_or_default();
    let text_matches = user_messages
        .iter()
        .any(|m| m.get("text").and_then(Value::as_str) == Some(text))
        || user_items
            .iter()
            .any(|i| i.get("text").and_then(Value::as_str) == Some(text));
    ReplayCounts {
        user_items: user_items.len(),
        user_messages: user_messages.len(),
        runs: runs.len(),
        text_matches,
    }
}

/// Verify the held state (built from snapshots and replayed events only)
/// against the independent HTTP oracle. The held projection is always a
/// real value (snapshot, or snapshot plus folded replay events) and must
/// equal the oracle projection in full; there is no skip path. Retries
/// briefly while reads race a just-committed mutation; at quiescence all
/// must match.
async fn assert_held_matches_oracle(
    ctx: &Ctx,
    held_projection: &Value,
    held_seq: u64,
    held_title: &str,
    label: &str,
) -> BResult<()> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let oracle = oracle_full(ctx).await?;
        let oracle_seq = oracle
            .get("snapshotSequence")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let oracle_projection = oracle.get("projection").cloned().unwrap_or(Value::Null);
        let oracle_title = projection_title(&oracle_projection);
        let projection_ok = held_projection == &oracle_projection;
        if oracle_seq == held_seq
            && oracle_title.as_deref() == Some(held_title)
            && projection_ok
        {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            let mut detail = format!(
                "held/oracle mismatch at {label}: oracleSeq={oracle_seq} heldSeq={held_seq} oracleTitle={oracle_title:?} heldTitle={held_title:?} projectionEqual={projection_ok}"
            );
            if !projection_ok {
                detail.push_str(&format!(
                    " differing keys: {:?} heldUpdatedAt={:?} oracleUpdatedAt={:?}",
                    differing_keys(held_projection, &oracle_projection),
                    held_projection.get("updatedAt"),
                    oracle_projection.get("updatedAt")
                ));
                if let (Some(held_thread), Some(oracle_thread)) = (
                    held_projection.get("thread"),
                    oracle_projection.get("thread"),
                ) {
                    detail.push_str(&format!(
                        " differing thread keys: {:?}",
                        differing_keys(held_thread, oracle_thread)
                    ));
                }
            }
            return err(detail);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

async fn dispatch(
    client: &Client,
    command: Value,
    timeout_secs: u64,
) -> BResult<u64> {
    let result = with_timeout(
        timeout_secs,
        client.call("orchestration.dispatchCommand", command),
        "dispatchCommand",
    )
    .await
    .map_err(|e| format!("dispatchCommand: {e}"))?
    .map_err(|e| match &e {
        Error::Rpc { causes, .. } => {
            format!("dispatchCommand rpc failure (failTag={:?}): {causes:?}", e.fail_tag())
        }
        other => format!("dispatchCommand: {other}"),
    })?;
    result
        .get("sequence")
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("dispatchCommand result without sequence: {result}"))
}

async fn session_id_for(http: &reqwest::Client, origin: &str, token: &str) -> BResult<String> {
    let state = http_get_json(http, origin, token, "/api/auth/session", false).await?;
    state
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "session state without sessionId".to_string())
}

async fn check_old_protocol_refused(origin: &str, token: &str) -> BResult<()> {
    let port = origin.rsplit(':').next().unwrap_or_default();
    for query in ["orchestrationProtocol=1&frameParts=1", "frameParts=1"] {
        let url = format!("ws://127.0.0.1:{port}/ws?{query}");
        let mut request = url
            .as_str()
            .into_client_request()
            .map_err(|e| format!("old-protocol probe request: {e}"))?;
        let header: tokio_tungstenite::tungstenite::http::HeaderValue = format!("Bearer {token}")
            .parse()
            .map_err(|e| format!("authorization header: {e}"))?;
        request.headers_mut().insert("authorization", header);
        match tokio_tungstenite::connect_async(request).await {
            Ok(_) => return err(format!("old protocol accepted for query {query}")),
            Err(tokio_tungstenite::tungstenite::Error::Http(resp)) => {
                let status = resp.status().as_u16();
                if status != 426 {
                    return err(format!("old protocol: expected 426, got {status} for {query}"));
                }
            }
            Err(other) => return err(format!("old protocol probe: {other}")),
        }
    }
    Ok(())
}

async fn run() -> BResult<()> {
    let origin_in = env_required("SPIKE_ORIGIN")?;
    let environment_id = env_required("SPIKE_ENVIRONMENT_ID")?;
    let grant = env_required("SPIKE_GRANT")?;
    let thread_id = env_required("SPIKE_THREAD_ID")?;
    let seed: u64 = env_optional("SPIKE_SEED")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0x5eed_2026_1213);
    let mut rng = Rng(seed);
    let marker = format!("{:016x}", rng.next_u64());

    let client_a = with_timeout(
        20,
        Client::pair(&origin_in, &environment_id, &grant),
        "pair A",
    )
    .await?
    .map_err(|e| format!("pair A: {e}"))?;
    let origin = client_a.origin().to_string();
    println!(
        "PASS pair: protocol={} serverVersion={}",
        client_a.descriptor().orchestration_protocol_version,
        client_a.descriptor().server_version.as_deref().unwrap_or("?")
    );

    let client_b = match env_optional("SPIKE_GRANT_B") {
        Some(grant_b) => Some(
            with_timeout(
                20,
                Client::pair(&origin_in, &environment_id, &grant_b),
                "pair B",
            )
            .await?
            .map_err(|e| format!("pair B: {e}"))?,
        ),
        None => None,
    };
    let oracle_token = client_b
        .as_ref()
        .map(|c| c.token().to_string())
        .unwrap_or_else(|| client_a.token().to_string());
    println!(
        "PASS pair B: {}",
        if client_b.is_some() { "independent session" } else { "reusing A token (no SPIKE_GRANT_B)" }
    );

    let http = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("http client: {e}"))?;
    let mut ctx = Ctx {
        origin: origin.clone(),
        environment_id: environment_id.clone(),
        thread_id: thread_id.clone(),
        project_id: env_optional("SPIKE_PROJECT_ID"),
        cwd: env_optional("SPIKE_CWD"),
        client_a,
        client_b,
        oracle_token,
        http,
        rng,
    };

    // 1. Real probe, plus a failure-cause probe (invalid command shape).
    let probe = with_timeout(10, ctx.client_a.call("server.probe", json!({})), "probe")
        .await?
        .map_err(|e| format!("probe: {e}"))?;
    println!("PASS probe: {}", probe.get("serverTime").and_then(Value::as_str).unwrap_or("(no serverTime)"));

    let failure = ctx
        .client_a
        .call(
            "orchestration.dispatchCommand",
            json!({ "type": "thread.pin", "threadId": ctx.thread_id }),
        )
        .await;
    match &failure {
        Err(Error::Rpc { causes, .. }) => {
            println!(
                "PASS failure causes: {} cause(s), firstFailTag={:?}",
                causes.len(),
                failure.as_ref().unwrap_err().fail_tag()
            );
        }
        Ok(value) => return err(format!("invalid command accepted: {value}")),
        Err(other) => return err(format!("invalid command: expected Rpc failure, got {other}")),
    }

    // 2. Shell synchronized.
    let mut shell_sub = with_timeout(
        10,
        ctx.client_a.subscribe(
            "orchestration.subscribeShell",
            json!({ "requestCompletionMarker": true }),
        ),
        "subscribeShell",
    )
    .await?
    .map_err(|e| format!("subscribeShell: {e}"))?;
    let shell_items = drain_until_synchronized(&mut shell_sub, 20, "shell").await?;
    let shell_snapshot = shell_items.iter().find(|i| kind_of(i) == "snapshot");
    let shell_seq = shell_snapshot.and_then(seq_of).unwrap_or(0);
    if let (Some(project_id), Some(cwd), Some(snapshot)) = (
        ctx.project_id.as_deref(),
        ctx.cwd.as_deref(),
        shell_snapshot,
    )
        && let Some(root) = snapshot
            .pointer("/snapshot/projects")
            .and_then(Value::as_array)
            .and_then(|projects| {
                projects
                    .iter()
                    .find(|p| p.get("id").and_then(Value::as_str) == Some(project_id))
                    .and_then(|p| p.get("workspaceRoot"))
                    .and_then(Value::as_str)
            })
            && root != cwd {
                println!("NOTE shell project workspaceRoot {root} != SPIKE_CWD {cwd}");
            }
    shell_sub.interrupt().await.map_err(|e| format!("shell interrupt: {e}"))?;
    println!("PASS shell synchronized: {} item(s), snapshotSequence={shell_seq}", shell_items.len());

    // 3. Thread synchronized (initial snapshot).
    let mut thread_sub = with_timeout(
        10,
        ctx.client_a.subscribe(
            "orchestration.subscribeThread",
            json!({ "threadId": ctx.thread_id, "requestCompletionMarker": true }),
        ),
        "subscribeThread",
    )
    .await?
    .map_err(|e| format!("subscribeThread: {e}"))?;
    let initial_items = drain_until_synchronized(&mut thread_sub, 20, "thread initial").await?;
    let initial_snapshot = initial_items
        .iter()
        .find(|i| kind_of(i) == "snapshot")
        .ok_or("initial thread subscription without snapshot")?;
    let mut held_projection: Value = initial_snapshot
        .get("projection")
        .cloned()
        .ok_or("initial snapshot without projection")?;
    let mut held_seq: u64 = initial_snapshot
        .get("snapshotSequence")
        .and_then(Value::as_u64)
        .ok_or("initial snapshot without snapshotSequence")?;
    let mut held_title: String =
        projection_title(&held_projection).ok_or("initial projection without thread title")?;
    println!("PASS thread synchronized: {} item(s), heldSeq={held_seq}", initial_items.len());

    assert_held_matches_oracle(&ctx, &held_projection, held_seq, &held_title, "initial sync")
        .await?;
    println!("PASS held state matches HTTP oracle after initial sync");

    // 4. One Replay turn start: a >48KiB message so the following thread
    // snapshot frame must arrive in parts. The precreated thread's model
    // selection points at the dev Replay provider; when its model is a
    // replay scenario, select the minutes-long bench-stream scenario so the
    // turn is still running when the interrupt lands.
    let pre_projection = with_timeout(
        10,
        ctx.client_a
            .call("orchestration.getThreadProjection", json!({ "threadId": ctx.thread_id })),
        "pre-dispatch projection",
    )
    .await?
    .map_err(|e| format!("pre-dispatch projection: {e}"))?;
    const REPLAY_SCENARIOS: [&str; 8] = [
        "showcase",
        "todo-list",
        "approval",
        "question",
        "multi-turn",
        "command-output",
        "bench-heavy",
        "bench-stream",
    ];
    let mut model_selection: Option<Value> = None;
    if let Some(selection) = pre_projection.pointer("/thread/modelSelection") {
        let model = selection.get("model").and_then(Value::as_str).unwrap_or("");
        if REPLAY_SCENARIOS.contains(&model) && model != "bench-stream" {
            let mut overridden = selection.clone();
            overridden["model"] = json!("bench-stream");
            model_selection = Some(overridden);
            println!("PASS replay model override: bench-stream (thread model was {model})");
        }
    }
    let big_text = format!("{} {}", "x".repeat(56 * 1024), marker);
    let big_command_id = ctx.rng.hex_id("spike-cmd");
    let big_message_id = ctx.rng.hex_id("spike-msg");
    let mut big_payload = json!({
        "type": "message.dispatch",
        "commandId": big_command_id,
        "createdBy": "user",
        "creationSource": "web",
        "threadId": ctx.thread_id,
        "messageId": big_message_id,
        "text": big_text,
        "attachments": [],
        "dispatchMode": { "type": "start_immediately" },
    });
    if let Some(selection) = model_selection {
        big_payload["modelSelection"] = selection;
    }
    let dispatch_seq = dispatch(&ctx.client_a, big_payload, 30).await?;
    println!("PASS replay turn dispatched: sequence={dispatch_seq}");

    // 5. Split >48KiB live: fresh thread snapshot must reassemble parts.
    let parts_before = ctx.client_a.stats().split_parts_received;
    let reassembled_before = ctx.client_a.stats().frames_reassembled;
    let mut big_sub = with_timeout(
        10,
        ctx.client_a.subscribe(
            "orchestration.subscribeThread",
            json!({ "threadId": ctx.thread_id, "requestCompletionMarker": true }),
        ),
        "subscribeThread big",
    )
    .await?
    .map_err(|e| format!("subscribeThread big: {e}"))?;
    let big_items = drain_until_synchronized(&mut big_sub, 30, "thread big snapshot").await?;
    let stats = ctx.client_a.stats();
    let parts_delta = stats.split_parts_received - parts_before;
    let reassembled_delta = stats.frames_reassembled - reassembled_before;
    let snapshot_contains_marker = big_items
        .iter()
        .any(|i| kind_of(i) == "snapshot" && i.to_string().contains(&marker));
    if parts_delta < 2 || reassembled_delta < 1 || !snapshot_contains_marker {
        return err(format!(
            "split frame check failed: partsDelta={parts_delta} reassembledDelta={reassembled_delta} markerInSnapshot={snapshot_contains_marker}"
        ));
    }
    println!("PASS split >48KiB live: parts={parts_delta} reassembled={reassembled_delta}");
    // The big snapshot replaces held state wholesale.
    let big_snapshot = big_items
        .iter()
        .find(|i| kind_of(i) == "snapshot")
        .ok_or("big thread subscription without snapshot")?;
    held_projection = big_snapshot
        .get("projection")
        .cloned()
        .ok_or("big snapshot without projection")?;
    held_seq = big_snapshot
        .get("snapshotSequence")
        .and_then(Value::as_u64)
        .ok_or("big snapshot without snapshotSequence")?;
    if projection_title(&held_projection).is_none() {
        return err("big projection without thread title".to_string());
    }
    if held_seq < dispatch_seq {
        return err(format!(
            "big snapshot sequence {held_seq} behind dispatch sequence {dispatch_seq}"
        ));
    }
    big_sub.interrupt().await.map_err(|e| format!("big interrupt: {e}"))?;

    // 6. Interrupt the turn. Poll the projection for an active run and
    // interrupt it. A refused interrupt, or no active run at all, fails the
    // test: nothing is claimed without the server applying the command.
    let poll_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let interrupt_seq = loop {
        let projection = ctx
            .client_a
            .call("orchestration.getThreadProjection", json!({ "threadId": ctx.thread_id }))
            .await
            .map_err(|e| format!("projection poll: {e}"))?;
        let active_run = projection
            .get("runs")
            .and_then(Value::as_array)
            .and_then(|runs| {
                runs.iter().rev().find(|run| {
                    matches!(
                        run.get("status").and_then(Value::as_str),
                        Some("preparing" | "starting" | "running" | "waiting")
                    )
                })
            })
            .and_then(|run| run.get("id"))
            .and_then(Value::as_str)
            .map(str::to_string);
        if let Some(run_id) = active_run {
            let interrupt_command_id = ctx.rng.hex_id("spike-cmd");
            let seq = dispatch(
                &ctx.client_a,
                json!({
                    "type": "run.interrupt",
                    "commandId": interrupt_command_id,
                    "threadId": ctx.thread_id,
                    "runId": run_id,
                }),
                15,
            )
            .await?;
            break seq;
        }
        if tokio::time::Instant::now() >= poll_deadline {
            return err("interrupt: no active run observed within 10s of dispatch");
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    println!("PASS interrupt: run.interrupt applied at sequence={interrupt_seq}");

    // Drain the still-open initial thread subscription (live tail), pausing
    // mid-stream to exercise ack backpressure: while this consumer does not
    // read, the client reader keeps accepting chunks into its bounded queue
    // and acking; the unacked-chunk gap must stay inside the server's
    // 8-chunk window. Sequences must stay duplicate-free and in order.
    let pause_deadline = tokio::time::Instant::now() + Duration::from_millis(300);
    let mut max_unacked_chunks: u64 = 0;
    while tokio::time::Instant::now() < pause_deadline {
        let stats = ctx.client_a.stats();
        max_unacked_chunks =
            max_unacked_chunks.max(stats.chunks_received.saturating_sub(stats.acks_sent));
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    if max_unacked_chunks > 8 {
        return err(format!(
            "bounded ack window exceeded during pause: maxUnackedChunks={max_unacked_chunks} > 8"
        ));
    }
    println!("PASS bounded ack window during pause: maxUnackedChunks={max_unacked_chunks}");
    let pause_items = drain_until_quiet(
        &mut thread_sub,
        Duration::from_secs(2),
        Duration::from_secs(30),
        "held thread subscription",
    )
    .await?;
    let mut pause_seqs: Vec<u64> = Vec::new();
    for item in &pause_items {
        if kind_of(item) == "event"
            && let Some(s) = seq_of(item) {
                pause_seqs.push(s);
            }
    }
    for pair in pause_seqs.windows(2) {
        if pair[1] <= pair[0] {
            return err(format!("held subscription sequences not strictly increasing: {pause_seqs:?}"));
        }
    }
    let unique: HashSet<u64> = pause_seqs.iter().copied().collect();
    if unique.len() != pause_seqs.len() {
        return err("held subscription delivered duplicate sequences");
    }
    thread_sub.interrupt().await.map_err(|e| format!("held interrupt: {e}"))?;
    println!("PASS held subscription with pause: {} event(s), no duplicates in order", pause_seqs.len());

    // Wait for the canceled turn to settle (no active run, stable
    // projection), then take one fresh WS snapshot (no afterSequence) as
    // the held projection. Live-tail events are not folded into the held
    // state: during a Replay turn they include run/message/turn-item
    // events this fold does not cover, so folding them (or clearing the
    // projection) would fake the comparison. The fresh snapshot is the
    // authoritative starting point for the title rounds below.
    wait_no_active_run(&ctx.client_a, &ctx.thread_id, 60, "after interrupt").await?;
    println!("PASS canceled turn settled: no active run, stable projection");
    let mut settle_sub = ctx
        .client_a
        .subscribe(
            "orchestration.subscribeThread",
            json!({
                "threadId": ctx.thread_id,
                "requestCompletionMarker": true,
            }),
        )
        .await
        .map_err(|e| format!("settle snapshot subscribe: {e}"))?;
    let settle_items = drain_until_synchronized(&mut settle_sub, 30, "settle snapshot").await?;
    let settle_snapshot = settle_items
        .iter()
        .find(|i| kind_of(i) == "snapshot")
        .ok_or("fresh settle subscription without snapshot")?;
    held_projection = settle_snapshot
        .get("projection")
        .cloned()
        .ok_or("settle snapshot without projection")?;
    held_seq = settle_snapshot
        .get("snapshotSequence")
        .and_then(Value::as_u64)
        .ok_or("settle snapshot without snapshotSequence")?;
    held_title =
        projection_title(&held_projection).ok_or("settle projection without thread title")?;
    if held_seq < interrupt_seq {
        return err(format!(
            "settle snapshot sequence {held_seq} behind interrupt sequence {interrupt_seq}"
        ));
    }
    settle_sub
        .interrupt()
        .await
        .map_err(|e| format!("settle snapshot interrupt: {e}"))?;
    println!("PASS fresh WS snapshot after settle: heldSeq={held_seq}");

    assert_held_matches_oracle(
        &ctx,
        &held_projection,
        held_seq,
        &held_title,
        "after canceled turn settled",
    )
    .await?;
    println!("PASS held state matches HTTP oracle after canceled turn settled");

    // Require a live Ping/Pong on this socket before the first disconnect.
    // Each round below reconnects within milliseconds, which resets the
    // per-connection 5s ping timer; without this hold the historical
    // result was pings=0 and keepalive was never proven.
    require_ping_pong(&ctx.client_a).await?;

    // 7. 100 seeded randomized disconnects during mutations. Each round:
    // dispatch a title mutation, force-drop the socket at a seeded delay,
    // reconnect on the saved session, re-dispatch the same commandId (must
    // dedup to the same sequence), resume the held thread projection from
    // afterSequence, fold the replayed title event into the held
    // projection, and require full projection equality with the HTTP
    // oracle.
    let mut final_sequences: HashSet<u64> = HashSet::new();
    let mut completed_first_responses: usize = 0;
    for round in 0..DISCONNECT_ROUNDS {
        let title = format!("spike-{round:03}-{marker}");
        let command = json!({
            "type": "thread.metadata.update",
            "commandId": ctx.rng.hex_id("spike-cmd"),
            "threadId": ctx.thread_id,
            "title": title,
        });
        let delay_ms = ctx.rng.below(25);
        let client = ctx.client_a.clone();
        let command_for_task = command.clone();
        let first = tokio::spawn(async move {
            client.call("orchestration.dispatchCommand", command_for_task).await
        });
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        ctx.client_a
            .force_disconnect()
            .await
            .map_err(|e| format!("round {round}: force disconnect: {e}"))?;
        let first_outcome = first.await.map_err(|e| format!("round {round}: task: {e}"))?;
        with_timeout(20, ctx.client_a.reconnect(), "reconnect")
            .await?
            .map_err(|e| format!("round {round}: reconnect: {e}"))?;

        // Re-dispatch the identical command: when the first attempt landed,
        // the server must answer with the same sequence (dedup), never a
        // second application.
        let retry_seq = dispatch(&ctx.client_a, command.clone(), 20)
            .await
            .map_err(|e| format!("round {round}: retry dispatch: {e}"))?;
        if let Ok(first_value) = &first_outcome
            && let Some(first_seq) = first_value.get("sequence").and_then(Value::as_u64)
        {
            completed_first_responses += 1;
            if first_seq != retry_seq {
                return err(format!(
                    "round {round}: duplicate application: first sequence {first_seq}, retry sequence {retry_seq}"
                ));
            }
        }
        if !final_sequences.insert(retry_seq) {
            return err(format!("round {round}: sequence {retry_seq} shared by two commands"));
        }

        // Resume the held projection from the last held sequence and fold
        // the replay into held state. The fold rejects a missing or
        // duplicated title event unless the server answered with an exact
        // snapshot replacement covering the dispatch sequence.
        let mut resume_sub = ctx
            .client_a
            .subscribe(
                "orchestration.subscribeThread",
                json!({
                    "threadId": ctx.thread_id,
                    "afterSequence": held_seq,
                    "requestCompletionMarker": true,
                }),
            )
            .await
            .map_err(|e| format!("round {round}: resume subscribe: {e}"))?;
        let resumed = drain_until_synchronized(&mut resume_sub, 20, "resume").await?;
        let fold = fold_resume(
            &resumed,
            held_seq,
            &held_projection,
            Some((&title, retry_seq)),
            &format!("round {round}"),
        )?;
        held_seq = fold.seq;
        held_title = fold.title;
        held_projection = fold.projection;
        resume_sub
            .interrupt()
            .await
            .map_err(|e| format!("round {round}: resume interrupt: {e}"))?;

        assert_held_matches_oracle(
            &ctx,
            &held_projection,
            held_seq,
            &held_title,
            &format!("round {round}"),
        )
        .await?;
        if round % 25 == 24 {
            println!("PASS disconnect rounds {}/{DISCONNECT_ROUNDS} (heldSeq={held_seq}, completedFirstResponses={completed_first_responses})", round + 1);
        }
    }
    println!("PASS {DISCONNECT_ROUNDS} seeded disconnects: zero duplicate applications, {} distinct sequences, completedFirstResponses={completed_first_responses}", final_sequences.len());

    // Resume at the head: replay must be contiguous events only (or empty),
    // never a snapshot replacement, and the folded state must still match
    // the HTTP oracle.
    let mut head_sub = ctx
        .client_a
        .subscribe(
            "orchestration.subscribeThread",
            json!({
                "threadId": ctx.thread_id,
                "afterSequence": held_seq,
                "requestCompletionMarker": true,
            }),
        )
        .await
        .map_err(|e| format!("head resume: {e}"))?;
    let head_items = drain_until_synchronized(&mut head_sub, 15, "head resume").await?;
    let fold = fold_resume(&head_items, held_seq, &held_projection, None, "head resume")?;
    if fold.snapshot_replaced {
        return err("head resume unexpectedly answered with a snapshot replacement");
    }
    held_seq = fold.seq;
    held_title = fold.title;
    held_projection = fold.projection;
    head_sub.interrupt().await.map_err(|e| format!("head interrupt: {e}"))?;
    assert_held_matches_oracle(&ctx, &held_projection, held_seq, &held_title, "head resume").await?;
    println!("PASS resume held projection at head from afterSequence={held_seq}");

    // 7b. One real Replay message.dispatch across an ambiguous socket loss:
    // submit, force-drop the socket at a seeded delay (the client cannot
    // know whether the first attempt landed), reconnect, and retry the
    // identical payload with the same commandId/messageId. The server must
    // dedup: afterwards the authoritative HTTP snapshot must show exactly
    // one user message, one user turn item, and one run for this dispatch,
    // never a second application. Only the Replay provider is used; a
    // non-Replay thread model selection refuses the dispatch.
    let replay_pre = with_timeout(
        10,
        ctx.client_a
            .call("orchestration.getThreadProjection", json!({ "threadId": ctx.thread_id })),
        "replay dispatch pre-projection",
    )
    .await?
    .map_err(|e| format!("replay dispatch pre-projection: {e}"))?;
    let replay_selection = replay_pre
        .pointer("/thread/modelSelection")
        .cloned()
        .ok_or("replay dispatch: projection without thread modelSelection")?;
    let replay_model = replay_selection
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if !REPLAY_SCENARIOS.contains(&replay_model.as_str()) {
        return err(format!(
            "replay dispatch: refusing non-Replay thread model {replay_model:?}"
        ));
    }
    let mut replay_payload_selection = replay_selection;
    replay_payload_selection["model"] = json!("bench-stream");
    let replay_text = format!("spike-replay-dispatch-{marker}");
    let replay_command_id = ctx.rng.hex_id("spike-cmd");
    let replay_message_id = ctx.rng.hex_id("spike-msg");
    let replay_payload = json!({
        "type": "message.dispatch",
        "commandId": replay_command_id,
        "createdBy": "user",
        "creationSource": "web",
        "threadId": ctx.thread_id,
        "messageId": replay_message_id,
        "text": replay_text,
        "attachments": [],
        "dispatchMode": { "type": "start_immediately" },
        "modelSelection": replay_payload_selection,
    });
    let replay_delay_ms = ctx.rng.below(25);
    let replay_client = ctx.client_a.clone();
    let replay_payload_for_task = replay_payload.clone();
    let replay_first = tokio::spawn(async move {
        replay_client
            .call("orchestration.dispatchCommand", replay_payload_for_task)
            .await
    });
    tokio::time::sleep(Duration::from_millis(replay_delay_ms)).await;
    ctx.client_a
        .force_disconnect()
        .await
        .map_err(|e| format!("replay dispatch: force disconnect: {e}"))?;
    let replay_first_outcome = replay_first
        .await
        .map_err(|e| format!("replay dispatch: task: {e}"))?;
    with_timeout(20, ctx.client_a.reconnect(), "replay dispatch reconnect")
        .await?
        .map_err(|e| format!("replay dispatch: reconnect: {e}"))?;
    // Identical retry: same commandId, same messageId, same payload bytes.
    let replay_retry_seq = dispatch(&ctx.client_a, replay_payload.clone(), 20)
        .await
        .map_err(|e| format!("replay dispatch: retry: {e}"))?;
    let replay_first_landed = replay_first_outcome.is_ok();
    if let Ok(first_value) = &replay_first_outcome
        && let Some(first_seq) = first_value.get("sequence").and_then(Value::as_u64)
            && first_seq != replay_retry_seq {
                return err(format!(
                    "replay dispatch: duplicate application: first sequence {first_seq}, retry sequence {replay_retry_seq}"
                ));
            }
    println!(
        "PASS replay dispatch retry: firstLanded={replay_first_landed} sequence={replay_retry_seq}"
    );

    // Authoritative snapshot (HTTP oracle, independent session): exactly
    // one matching user message, user turn item, and run. A count above
    // one at any read is a duplicate application and fails immediately.
    let replay_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    let (replay_run_id, replay_run_status) = loop {
        let oracle = oracle_full(&ctx).await?;
        let oracle_seq = oracle
            .get("snapshotSequence")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let projection = oracle.get("projection").cloned().unwrap_or(Value::Null);
        let counts = replay_counts(&projection, &replay_message_id, &replay_text);
        if counts.user_items > 1 || counts.user_messages > 1 || counts.runs > 1 {
            return err(format!(
                "replay dispatch: duplicate application in authoritative snapshot: userItems={} messages={} runs={}",
                counts.user_items, counts.user_messages, counts.runs
            ));
        }
        if oracle_seq >= replay_retry_seq
            && counts.user_items == 1
            && counts.user_messages == 1
            && counts.runs == 1
            && counts.text_matches
        {
            let run = projection
                .get("runs")
                .and_then(Value::as_array)
                .and_then(|runs| {
                    runs.iter().find(|run| {
                        run.get("userMessageId").and_then(Value::as_str)
                            == Some(replay_message_id.as_str())
                    })
                })
                .ok_or("replay dispatch: run missing despite count")?;
            let run_model = run
                .pointer("/modelSelection/model")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !REPLAY_SCENARIOS.contains(&run_model) {
                return err(format!(
                    "replay dispatch: run model {run_model:?} is not a Replay scenario"
                ));
            }
            let run_id = run
                .get("id")
                .and_then(Value::as_str)
                .ok_or("replay dispatch: run without id")?
                .to_string();
            let run_status = run
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            break (run_id, run_status);
        }
        if tokio::time::Instant::now() >= replay_deadline {
            return err(format!(
                "replay dispatch: authoritative snapshot not converged: oracleSeq={oracle_seq} retrySeq={replay_retry_seq} userItems={} messages={} runs={} textMatches={}",
                counts.user_items, counts.user_messages, counts.runs, counts.text_matches
            ));
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    println!("PASS replay dispatch applied exactly once: userItems=1 messages=1 runs=1 runStatus={replay_run_status}");

    // Deterministic positive dedup proof: the ambiguous retry above may
    // land on either attempt (firstLanded=false is not dedup evidence).
    // Now that the independent HTTP oracle has confirmed this dispatch
    // applied exactly once, reconnect again and transmit the identical
    // commandId, messageId, and payload. The server must return the
    // original sequence, and a fresh independent HTTP read after the
    // retry must still show exactly one user message, turn item, and run.
    ctx.client_a
        .force_disconnect()
        .await
        .map_err(|e| format!("replay dispatch dedup proof: force disconnect: {e}"))?;
    with_timeout(20, ctx.client_a.reconnect(), "replay dispatch dedup-proof reconnect")
        .await?
        .map_err(|e| format!("replay dispatch dedup proof: reconnect: {e}"))?;
    let replay_dedup_seq = dispatch(&ctx.client_a, replay_payload.clone(), 20)
        .await
        .map_err(|e| format!("replay dispatch dedup proof: {e}"))?;
    if replay_dedup_seq != replay_retry_seq {
        return err(format!(
            "replay dispatch dedup proof: expected original sequence {replay_retry_seq}, got {replay_dedup_seq}"
        ));
    }
    let dedup_oracle = oracle_full(&ctx).await?;
    let dedup_oracle_seq = dedup_oracle
        .get("snapshotSequence")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let dedup_projection = dedup_oracle.get("projection").cloned().unwrap_or(Value::Null);
    let dedup_counts = replay_counts(&dedup_projection, &replay_message_id, &replay_text);
    if dedup_oracle_seq < replay_retry_seq
        || dedup_counts.user_items != 1
        || dedup_counts.user_messages != 1
        || dedup_counts.runs != 1
        || !dedup_counts.text_matches
    {
        return err(format!(
            "replay dispatch dedup proof: fresh HTTP state after retry diverged: oracleSeq={dedup_oracle_seq} originalSeq={replay_retry_seq} userItems={} messages={} runs={} textMatches={}",
            dedup_counts.user_items, dedup_counts.user_messages, dedup_counts.runs, dedup_counts.text_matches
        ));
    }
    println!("PASS replay dispatch deterministic dedup: firstLanded={replay_first_landed} originalSequence={replay_retry_seq} dedupSequence={replay_dedup_seq} oracleSeq={dedup_oracle_seq} userItems=1 messages=1 runs=1 textMatches=true");

    // Clean up the bench-stream run so no minutes-long Replay turn is left
    // running on the dev server, then wait for settle.
    if matches!(
        replay_run_status.as_str(),
        "preparing" | "queued" | "starting" | "running" | "waiting"
    ) {
        let cleanup_seq = dispatch(
            &ctx.client_a,
            json!({
                "type": "run.interrupt",
                "commandId": ctx.rng.hex_id("spike-cmd"),
                "threadId": ctx.thread_id,
                "runId": replay_run_id,
            }),
            15,
        )
        .await
        .map_err(|e| format!("replay dispatch cleanup interrupt: {e}"))?;
        println!("PASS replay dispatch cleanup interrupt: sequence={cleanup_seq}");
    }
    wait_no_active_run(&ctx.client_a, &ctx.thread_id, 60, "after replay dispatch").await?;
    println!("PASS replay dispatch run settled");

    // Ack accounting at quiescence: every received chunk was acked.
    let ack_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let stats = ctx.client_a.stats();
        if stats.acks_sent == stats.chunks_received && stats.chunks_received > 0 {
            println!("PASS ack accounting: chunks={} acks={} pings={} pongs={}", stats.chunks_received, stats.acks_sent, stats.pings_sent, stats.pongs_received);
            break;
        }
        if tokio::time::Instant::now() >= ack_deadline {
            return err(format!(
                "ack accounting mismatch: chunks={} acks={}",
                stats.chunks_received, stats.acks_sent
            ));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // 8. Old protocol refusal (before revoke, while the token is live).
    check_old_protocol_refused(&origin, ctx.client_a.token()).await?;
    println!("PASS old orchestration protocol refused with 426");

    // 9. Typed 403: a session may not revoke itself.
    if let Some(client_b) = &ctx.client_b {
        let token_b = client_b.token().to_string();
        let own_id = session_id_for(&ctx.http, &origin, &token_b).await?;
        let (status, _) = http_post_json(
            &ctx.http,
            &origin,
            &token_b,
            "/api/auth/clients/revoke",
            json!({ "sessionId": own_id }),
        )
        .await?;
        if status != 403 {
            return err(format!("self-revoke: expected 403, got {status}"));
        }
        println!("PASS typed 403 on self-revoke");
    } else {
        println!("NOTE typed 403 probe skipped (no SPIKE_GRANT_B)");
    }

    // 10. Revoke A's session, then prove the saved token is dead (401)
    // through the typed client error.
    let token_a = ctx.client_a.token().to_string();
    let session_a = session_id_for(&ctx.http, &origin, &token_a).await?;
    match env_optional("SPIKE_REVOKE") {
        Some(executable) => {
            let status = Command::new(&executable)
                .arg(&session_a)
                .status()
                .await
                .map_err(|e| format!("SPIKE_REVOKE exec: {e}"))?;
            if !status.success() {
                return err(format!("SPIKE_REVOKE exited with {status}"));
            }
            println!("PASS revoke via SPIKE_REVOKE executable");
        }
        None => {
            if let Some(client_b) = &ctx.client_b {
                let token_b = client_b.token().to_string();
                let (status, body) = http_post_json(
                    &ctx.http,
                    &origin,
                    &token_b,
                    "/api/auth/clients/revoke",
                    json!({ "sessionId": session_a }),
                )
                .await?;
                if status != 200 || body.get("revoked").and_then(Value::as_bool) != Some(true) {
                    return err(format!("revoke A: http {status}: {}", truncate(&body.to_string())));
                }
                println!("PASS revoke A session via grant B");
            } else {
                return err("revoke: need SPIKE_REVOKE or SPIKE_GRANT_B");
            }
        }
    }

    let _ = ctx.client_a.close().await;
    let resume_error = with_timeout(
        15,
        Client::resume(&origin, &ctx.environment_id, &token_a),
        "resume revoked",
    )
    .await?;
    match resume_error {
        Err(Error::Unauthorized { .. }) => {
            println!("PASS revoked token refused with typed 401");
        }
        Err(other) => return err(format!("revoked resume: expected Unauthorized, got {other}")),
        Ok(_) => return err("revoked token resumed successfully"),
    }

    println!("PASS rpc-contract-test complete");
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    match run().await {
        Ok(()) => std::process::exit(0),
        Err(message) => {
            eprintln!("FAIL: {message}");
            std::process::exit(1);
        }
    }
}

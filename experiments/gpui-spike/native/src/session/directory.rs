//! Directory fetch helpers for the session actor: the suites stream
//! tag, the peer-names/peer-list calls behind `Event::Directory`,
//! and the pure merge of their two peer sources.
//!
//! Suites arrive on the `suites.subscribe` stream; decoding lives in
//! `crate::tree::decode_suites`. Peers are unary calls:
//! `peerLinks.names` always answers with the stored link names (no
//! status), while `peerLinks.list` also probes each link for a
//! reachable/unreachable/expired status but needs the higher
//! manage-access scope. The fetch runs both concurrently: when
//! `list` is not permitted (or times out, or fails), the names with
//! `unknown` status are the fallback, and only when both fail does
//! the fetch report no peers at all. An initial fetch reports the
//! names as soon as they land and the probed merge when `list`
//! lands, so the first directory never waits on the probe (see
//! `fetch_peer_names`/`fetch_peer_list`). Peer addresses and other
//! summary fields are never read into the model (see
//! `crate::tree::decode_peers`).

use std::time::Duration;

use serde_json::{json, Value};

use crate::tree::{self, Peer};

/// Streaming tag for the suites directory (`suites.subscribe`).
pub(super) const TAG_SUITES_SUBSCRIBE: &str = "suites.subscribe";
/// Unary tag listing stored peer names (`peerLinks.names`).
pub(super) const TAG_PEER_NAMES: &str = "peerLinks.names";
/// Unary tag listing peers with probed status (`peerLinks.list`).
pub(super) const TAG_PEER_LIST: &str = "peerLinks.list";
/// Streaming tag for one linked environment's thread
/// (`peerLinks.subscribeThread`).
pub(super) const TAG_PEER_SUBSCRIBE_THREAD: &str = "peerLinks.subscribeThread";

/// Bound on each peer call. The server's list probe itself waits at
/// most about 3s per peer (concurrently), so 5s leaves headroom for
/// the round trip without letting an accessory directory call stall
/// the actor behind a hung server.
const PEER_CALL_TIMEOUT: Duration = Duration::from_secs(5);

/// Decode one suites stream value. `None` keeps the actor's previous
/// suites: a malformed snapshot is an accessory failure, never a
/// reason to clear the directory or drop the connection.
pub(super) fn decode_suites_value(value: &Value) -> Option<Vec<tree::Suite>> {
    tree::decode_suites(value).ok()
}

fn known_status(status: &str) -> bool {
    matches!(status, "reachable" | "unreachable" | "expired")
}

/// Merge the `peerLinks.names` and `peerLinks.list` decodes into the
/// peer list the actor publishes. `list` is authoritative for status
/// when it answered: a peer both sources name keeps its probed
/// status and (when the summary carries one) label; a peer only
/// `names` knows keeps `unknown` status. Order follows `names`
/// first, then list-only peers in list order; duplicates keep their
/// first occurrence. `None` only when both sources failed to answer.
pub(super) fn merge_peer_sources(
    names: Option<Vec<Peer>>,
    listed: Option<Vec<Peer>>,
) -> Option<Vec<Peer>> {
    let (Some(names), Some(listed)) = (&names, &listed) else {
        return names.or(listed);
    };
    let mut merged: Vec<Peer> = Vec::new();
    for peer in names {
        if merged.iter().any(|p| p.environment_id == peer.environment_id) {
            continue;
        }
        let mut peer = peer.clone();
        if let Some(summary) = listed.iter().find(|p| p.environment_id == peer.environment_id) {
            if known_status(&summary.status) {
                peer.status.clone_from(&summary.status);
            }
            if !summary.label.is_empty() {
                peer.label.clone_from(&summary.label);
            }
        }
        merged.push(peer);
    }
    for peer in listed {
        if !merged.iter().any(|p| p.environment_id == peer.environment_id) {
            merged.push(peer.clone());
        }
    }
    Some(merged)
}

/// One bounded peer call decoded through `tree::decode_peers`. Any
/// failure — timeout, refusal, or malformed payload — is `None` so
/// the other source (or the actor's cached peers) stands.
async fn call_peers(client: &kcode_rpc::Client, tag: &str) -> Option<Vec<Peer>> {
    let value = tokio::time::timeout(PEER_CALL_TIMEOUT, client.call(tag, json!({})))
        .await
        .ok()?
        .ok()?;
    tree::decode_peers(&value).ok()
}

/// The `peerLinks.names` source alone: stored unexpired link names
/// with `unknown` status, answered from the server's stored rows
/// with no peer probe (the read scope every thread reader holds).
pub(super) async fn fetch_peer_names(client: &kcode_rpc::Client) -> Option<Vec<Peer>> {
    call_peers(client, TAG_PEER_NAMES).await
}

/// The `peerLinks.list` source alone: probed statuses, answered
/// only for the higher manage-access scope. The server probes each
/// link concurrently under a 3s listing bound, so an offline peer
/// resolves as `unreachable` inside [`PEER_CALL_TIMEOUT`].
pub(super) async fn fetch_peer_list(client: &kcode_rpc::Client) -> Option<Vec<Peer>> {
    call_peers(client, TAG_PEER_LIST).await
}

/// Fetch the current peers from both unary sources concurrently and
/// merge them (see [`merge_peer_sources`]). Runs in a spawned task in
/// the actor, so a slow or refused `list` never blocks connection
/// events: the outcome arrives on the directory channel and becomes
/// one `Directory` event.
pub(super) async fn fetch_peers(client: &kcode_rpc::Client) -> Option<Vec<Peer>> {
    let (names, listed) = tokio::join!(
        fetch_peer_names(client),
        fetch_peer_list(client),
    );
    merge_peer_sources(names, listed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn call_timeout_bounds_the_server_list_probe() {
        // `PeerLinks.statusOf` bounds each listing probe at 3s
        // (concurrently per peer) and resolves offline peers inside
        // that bound, so the client timeout must stay above it for
        // probed statuses to arrive instead of timing out locally.
        assert!(PEER_CALL_TIMEOUT > Duration::from_secs(3));
    }

    fn peer(env: &str, label: &str, status: &str) -> Peer {
        Peer {
            environment_id: env.to_string(),
            label: label.to_string(),
            status: status.to_string(),
        }
    }

    #[test]
    fn list_status_wins_over_names_in_names_order() {
        let merged = merge_peer_sources(
            Some(vec![
                peer("env-a", "Alpha", "unknown"),
                peer("env-b", "Beta", "unknown"),
            ]),
            Some(vec![
                peer("env-b", "Beta summary", "reachable"),
                peer("env-a", "Alpha summary", "expired"),
            ]),
        )
        .expect("both sources answered");
        assert_eq!(
            merged,
            vec![
                peer("env-a", "Alpha summary", "expired"),
                peer("env-b", "Beta summary", "reachable"),
            ]
        );
    }

    #[test]
    fn list_only_peers_append_after_named_peers() {
        let merged = merge_peer_sources(
            Some(vec![peer("env-a", "Alpha", "unknown")]),
            Some(vec![
                peer("env-a", "Alpha", "unreachable"),
                peer("env-c", "Gamma", "reachable"),
            ]),
        )
        .expect("both sources answered");
        assert_eq!(
            merged,
            vec![
                peer("env-a", "Alpha", "unreachable"),
                peer("env-c", "Gamma", "reachable"),
            ]
        );
    }

    #[test]
    fn unknown_list_status_never_overwrites_a_known_one() {
        // Defensive: `decode_peers` maps absent/foreign statuses to
        // `unknown`; a later known status still wins.
        let merged = merge_peer_sources(
            Some(vec![peer("env-a", "Alpha", "reachable")]),
            Some(vec![peer("env-a", "", "unknown")]),
        )
        .expect("both sources answered");
        assert_eq!(merged, vec![peer("env-a", "Alpha", "reachable")]);
    }

    #[test]
    fn either_source_alone_is_the_fallback() {
        let names = vec![peer("env-a", "Alpha", "unknown")];
        assert_eq!(
            merge_peer_sources(Some(names.clone()), None),
            Some(names),
            "list not permitted: names with unknown status stand"
        );
        let listed = vec![peer("env-a", "Alpha", "reachable")];
        assert_eq!(
            merge_peer_sources(None, Some(listed.clone())),
            Some(listed),
            "names failed: probed summaries stand"
        );
        assert_eq!(merge_peer_sources(None, None), None);
    }

    #[test]
    fn duplicate_peers_keep_their_first_occurrence() {
        let merged = merge_peer_sources(
            Some(vec![
                peer("env-a", "Alpha", "unknown"),
                peer("env-a", "Alpha again", "unreachable"),
            ]),
            Some(vec![
                peer("env-a", "Alpha summary", "reachable"),
                peer("env-a", "Alpha summary again", "expired"),
            ]),
        )
        .expect("both sources answered");
        assert_eq!(merged, vec![peer("env-a", "Alpha summary", "reachable")]);
    }

    #[test]
    fn suites_values_decode_or_keep_previous() {
        let value = json!({
            "suites": [{
                "id": "suite-1",
                "title": "Alpha",
                "coordinatorThreadId": "coord-1",
                "archivedAt": null,
                "members": [],
            }],
        });
        let suites = decode_suites_value(&value).expect("valid snapshot");
        assert_eq!(suites.len(), 1);
        assert_eq!(suites[0].id, "suite-1");
        assert!(decode_suites_value(&json!({"suites": "nope"})).is_none());
        assert!(decode_suites_value(&Value::Null).is_none());
    }
}

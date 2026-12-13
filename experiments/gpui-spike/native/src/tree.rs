//! Suite/peer directory model: the decoded content behind
//! `session::Event::Directory`, plus the scoped thread keys the
//! session actor carries in its `thread_id` fields.
//!
//! Wire shapes follow `packages/contracts/src/suite.ts`
//! (`SuitesSnapshot` / `Suite` / `SuiteThread`),
//! `packages/contracts/src/peerLink.ts` (`PeerLinkSummary` /
//! `PeerLinkName`), and member ordering in
//! `packages/client-runtime/src/state/suites.ts`.
//!
//! Decoding is tolerant extraction of the stored fields only, in the
//! spike's existing style: extra wire fields are ignored (never
//! stored, so peer `urls` and suite prose such as `goal` cannot leak
//! through `Debug`), suite order follows `listScopedSuites` (title
//! case-insensitive, then `createdAt`, read off the wire before the
//! field is dropped), member order is preserved as sent, and members on
//! offline or unknown linked environments stay listed. A stored
//! field that is absent or has the wrong JSON type is malformed and
//! fails the whole decode with a fixed string that never echoes the
//! input.

use serde_json::Value;

/// Decoded directory: active suites plus known peer environments.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Directory {
    pub suites: Vec<Suite>,
    pub peers: Vec<Peer>,
}

/// One active suite. Archived suites are dropped by
/// [`decode_suites`], mirroring `visibleSuites` without archived.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Suite {
    pub id: String,
    pub title: String,
    pub coordinator_thread_id: String,
    pub members: Vec<Member>,
}

/// One thread belonging to a suite, on the primary or a linked
/// environment. `settled` is false when the wire omits it: the
/// contract sends `settled` only when true, and a member this client
/// cannot read yet (offline linked environment, older server) is
/// listed unsettled, keeping its place by `added_at`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Member {
    pub environment_id: String,
    pub thread_id: String,
    pub title: String,
    pub settled: bool,
    pub added_at: String,
}

/// One linked peer environment. `status` is `reachable`,
/// `unreachable`, or `expired` from `peerLinks.list`, and `unknown`
/// when the status is absent (the read-only `peerLinks.names`
/// fallback carries no status) or not one of those literals (a newer
/// server status must never read as reachable).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Peer {
    pub environment_id: String,
    pub label: String,
    pub status: String,
}

/// Reserved prefix marking a linked-environment scoped key. Server
/// thread ids are trimmed non-empty strings, so a leading NUL is
/// outside the legitimate local id space and can be reserved.
const LINKED_PREFIX: char = '\u{0}';

const SUITE_DIRECTORY_MALFORMED: &str = "suite directory data is malformed";
const SUITE_ENTRY_MALFORMED: &str = "suite entry data is malformed";
const SUITE_MEMBER_MALFORMED: &str = "suite member data is malformed";
const PEER_DIRECTORY_MALFORMED: &str = "peer directory data is malformed";
const PEER_ENTRY_MALFORMED: &str = "peer entry data is malformed";

const STATUS_UNKNOWN: &str = "unknown";

fn encode_linked(env: &str, id: &str) -> String {
    // Serializing two strings cannot fail in practice; the fallback
    // still yields a reserved key that `linked` rejects rather than
    // a spoofable local id.
    let tuple = serde_json::to_string(&(env, id)).unwrap_or_else(|_| "[]".to_string());
    let mut key = String::with_capacity(tuple.len() + 1);
    key.push(LINKED_PREFIX);
    key.push_str(&tuple);
    key
}

/// Scope a thread id to its environment for the session actor's
/// `thread_id` fields.
///
/// For the primary (connected) environment the local id is returned
/// unchanged, because the outer UI state is already scoped to the
/// connected environment. Any other environment gets a reserved
/// NUL-prefixed JSON tuple string (`\0["env","id"]`), so ids that
/// collide across environments stay distinct and parsing never
/// splits on colons.
///
/// One exception keeps the reserved namespace spoof-proof: a
/// primary-environment id that itself starts with NUL is encoded as
/// a linked key for the primary environment instead of being
/// returned raw, so it can never be reinterpreted as a link to an
/// attacker-chosen environment. Such an id is outside the server's
/// legitimate id space, so no real local id changes.
pub fn scoped(primary: &str, env: &str, id: &str) -> String {
    if env == primary {
        if id.starts_with(LINKED_PREFIX) {
            encode_linked(primary, id)
        } else {
            id.to_string()
        }
    } else {
        encode_linked(env, id)
    }
}

/// Decode a linked-environment scoped key produced by [`scoped`]
/// back to `(environment_id, thread_id)`.
///
/// Returns `None` for every local id and for anything malformed:
/// keys without the NUL prefix (including web-style `env:thread`
/// colon keys, which are never split here), non-canonical JSON
/// (extra whitespace, `\u` escapes, trailing characters), JSON that
/// is not exactly a two-string array, and empty environment or
/// thread ids.
pub fn linked(key: &str) -> Option<(String, String)> {
    let rest = key.strip_prefix(LINKED_PREFIX)?;
    let parsed: Vec<Value> = serde_json::from_str(rest).ok()?;
    let [env, id] = parsed.as_slice() else {
        return None;
    };
    let env = env.as_str()?;
    let id = id.as_str()?;
    if env.trim().is_empty() || id.trim().is_empty() {
        return None;
    }
    // Canonical form only: the remainder must be byte-for-byte what
    // `scoped` produces for this pair. Equivalent-but-different JSON
    // (spacing, escapes) is a spoofed or foreign key, not ours.
    let canonical = serde_json::to_string(&(env, id)).ok()?;
    if canonical != rest {
        return None;
    }
    Some((env.to_string(), id.to_string()))
}

/// The row array inside a directory payload: a bare array, an object
/// holding the array under `key` (`suites` / `links`, per the
/// `peerLinks.list` and `peerLinks.names` responses), or such an
/// object wrapped once under `snapshot`.
fn rows<'a>(value: &'a Value, key: &str, malformed: &str) -> Result<&'a [Value], String> {
    if let Some(list) = value.as_array() {
        return Ok(list);
    }
    let object = value.as_object().ok_or_else(|| malformed.to_string())?;
    if let Some(found) = object.get(key) {
        return found
            .as_array()
            .map(Vec::as_slice)
            .ok_or_else(|| malformed.to_string());
    }
    if let Some(snapshot) = object.get("snapshot").and_then(Value::as_object) {
        if let Some(found) = snapshot.get(key) {
            return found
                .as_array()
                .map(Vec::as_slice)
                .ok_or_else(|| malformed.to_string());
        }
    }
    Err(malformed.to_string())
}

fn required_string(row: &Value, key: &str, malformed: &str) -> Result<String, String> {
    row.get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| malformed.to_string())
}

/// An id field: a string with non-whitespace content, matching the
/// contracts' trimmed-non-empty id brands.
fn required_id(row: &Value, key: &str, malformed: &str) -> Result<String, String> {
    let id = required_string(row, key, malformed)?;
    if id.trim().is_empty() {
        Err(malformed.to_string())
    } else {
        Ok(id)
    }
}

/// Decode a `SuitesSnapshot` value (`{ "suites": [...] }`) into the
/// active suites only: a suite whose `archivedAt` is a string is
/// archived and dropped before its other fields are read, mirroring
/// `visibleSuites`. An absent `archivedAt` (older server) counts as
/// active. Members are kept as sent, including members on offline
/// or unknown linked environments; their `settled` defaults to
/// false when the wire omits it. Suites come back sorted by title
/// case-insensitive, then wire `createdAt` ascending, mirroring
/// `listScopedSuites`; `createdAt` is sort-only input here and is
/// never stored on [`Suite`].
pub fn decode_suites(value: &serde_json::Value) -> Result<Vec<Suite>, String> {
    // (lowercased title, wire `createdAt`, suite): the sort keys ride
    // beside the suite and are dropped with the tuple after sorting.
    let mut keyed: Vec<(String, String, Suite)> = Vec::new();
    for row in rows(value, "suites", SUITE_DIRECTORY_MALFORMED)? {
        if row.as_object().is_none() {
            return Err(SUITE_ENTRY_MALFORMED.to_string());
        }
        match row.get("archivedAt") {
            None | Some(Value::Null) => {}
            Some(Value::String(_)) => continue,
            Some(_) => return Err(SUITE_ENTRY_MALFORMED.to_string()),
        }
        let member_rows = row
            .get("members")
            .and_then(Value::as_array)
            .ok_or_else(|| SUITE_ENTRY_MALFORMED.to_string())?;
        let mut members = Vec::new();
        for member in member_rows {
            if member.as_object().is_none() {
                return Err(SUITE_MEMBER_MALFORMED.to_string());
            }
            let settled = match member.get("settled") {
                None => false,
                Some(Value::Bool(settled)) => *settled,
                Some(_) => return Err(SUITE_MEMBER_MALFORMED.to_string()),
            };
            members.push(Member {
                environment_id: required_id(member, "environmentId", SUITE_MEMBER_MALFORMED)?,
                thread_id: required_id(member, "threadId", SUITE_MEMBER_MALFORMED)?,
                title: required_string(member, "title", SUITE_MEMBER_MALFORMED)?,
                settled,
                added_at: required_string(member, "addedAt", SUITE_MEMBER_MALFORMED)?,
            });
        }
        let suite = Suite {
            id: required_id(row, "id", SUITE_ENTRY_MALFORMED)?,
            title: required_string(row, "title", SUITE_ENTRY_MALFORMED)?,
            coordinator_thread_id: required_id(row, "coordinatorThreadId", SUITE_ENTRY_MALFORMED)?,
            members,
        };
        let created_at = row
            .get("createdAt")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        keyed.push((suite.title.to_lowercase(), created_at, suite));
    }
    // Stable: suites equal on both keys keep their wire order.
    keyed.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    Ok(keyed.into_iter().map(|(_, _, suite)| suite).collect())
}

/// Decode a peer links value (`{ "links": [...] }`) into peers.
/// Accepts both `peerLinks.list` rows (`PeerLinkSummary`, with a
/// `status`) and `peerLinks.names` rows (`PeerLinkName`, no status):
/// names rows and unrecognized status strings read as `unknown`.
/// Peer addresses (`urls`) and other summary fields are never
/// stored.
pub fn decode_peers(value: &serde_json::Value) -> Result<Vec<Peer>, String> {
    let mut peers = Vec::new();
    for row in rows(value, "links", PEER_DIRECTORY_MALFORMED)? {
        if row.as_object().is_none() {
            return Err(PEER_ENTRY_MALFORMED.to_string());
        }
        let status = match row.get("status") {
            None => STATUS_UNKNOWN.to_string(),
            Some(Value::String(status))
                if matches!(status.as_str(), "reachable" | "unreachable" | "expired") =>
            {
                status.clone()
            }
            Some(Value::String(_)) => STATUS_UNKNOWN.to_string(),
            Some(_) => return Err(PEER_ENTRY_MALFORMED.to_string()),
        };
        peers.push(Peer {
            environment_id: required_id(row, "environmentId", PEER_ENTRY_MALFORMED)?,
            label: required_string(row, "label", PEER_ENTRY_MALFORMED)?,
            status,
        });
    }
    Ok(peers)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PRIMARY: &str = "env-primary";

    fn member_json(env: &str, thread: &str) -> Value {
        json!({
            "environmentId": env,
            "threadId": thread,
            "title": "thread title",
            "source": "launched",
            "addedAt": "2026-01-01T00:00:00.000Z",
        })
    }

    fn suite_json(id: &str) -> Value {
        json!({
            "id": id,
            "title": "Suite title",
            "coordinatorThreadId": "coord-1",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "archivedAt": null,
            "members": [member_json(PRIMARY, "thread-1")],
        })
    }

    #[test]
    fn primary_ids_are_unchanged_and_not_linked() {
        assert_eq!(scoped(PRIMARY, PRIMARY, "thread-1"), "thread-1");
        assert_eq!(linked(&scoped(PRIMARY, PRIMARY, "thread-1")), None);
        assert_eq!(linked("thread-1"), None);
    }

    #[test]
    fn linked_ids_round_trip_and_stay_distinct() {
        let local = scoped(PRIMARY, PRIMARY, "thread-1");
        let linked_a = scoped(PRIMARY, "env-a", "thread-1");
        let linked_b = scoped(PRIMARY, "env-b", "thread-1");
        assert_ne!(local, linked_a);
        assert_ne!(linked_a, linked_b);
        assert!(linked_a.starts_with(LINKED_PREFIX));
        assert_eq!(
            linked(&linked_a),
            Some(("env-a".to_string(), "thread-1".to_string()))
        );
        assert_eq!(
            linked(&linked_b),
            Some(("env-b".to_string(), "thread-1".to_string()))
        );
        // A manually written canonical key decodes the same way.
        assert_eq!(
            linked("\0[\"env-a\",\"thread-1\"]"),
            Some(("env-a".to_string(), "thread-1".to_string()))
        );
    }

    #[test]
    fn colons_never_create_collisions_or_get_split() {
        // Pairs that collide under any split-on-colon scheme.
        let left = scoped(PRIMARY, "a:b", "c");
        let right = scoped(PRIMARY, "a", "b:c");
        assert_ne!(left, right);
        assert_eq!(linked(&left), Some(("a:b".to_string(), "c".to_string())));
        assert_eq!(linked(&right), Some(("a".to_string(), "b:c".to_string())));
        assert_ne!(scoped(PRIMARY, "env:1", "t"), scoped(PRIMARY, "env", "1:t"));
        // The web `env:thread` key shape is a plain local id here.
        let web_key = scoped(PRIMARY, PRIMARY, "env-b:thread-1");
        assert_eq!(web_key, "env-b:thread-1");
        assert_eq!(linked(&web_key), None);
        assert_eq!(linked("env-b:thread-1"), None);
    }

    #[test]
    fn json_escaping_prevents_collision_spoofs() {
        let cases: [(&str, &str, &str, &str); 4] = [
            ("env\"a", "t", "env", "a\"t"),
            ("env\\x", "t", "env", "\\xt"),
            ("env\nline", "t\ttab", "env", "line"),
            ("env-☃", "线程-1", "env-x", "线程-1"),
        ];
        for (env, id, other_env, other_id) in cases {
            let key = scoped(PRIMARY, env, id);
            assert_eq!(
                linked(&key),
                Some((env.to_string(), id.to_string())),
                "round trip for {env:?}"
            );
            assert_ne!(key, scoped(PRIMARY, other_env, other_id));
        }
        // A NUL inside (not leading) a linked id round-trips through
        // its JSON escape and is not a prefix marker.
        let key = scoped(PRIMARY, "env-a", "a\0b");
        assert_eq!(
            linked(&key),
            Some(("env-a".to_string(), "a\0b".to_string()))
        );
        // A local id with an interior NUL stays a plain local id.
        assert_eq!(scoped(PRIMARY, PRIMARY, "a\0b"), "a\0b");
        assert_eq!(linked("a\0b"), None);
    }

    #[test]
    fn spoofed_local_ids_cannot_reach_another_environment() {
        // A hostile primary-environment thread id shaped exactly like
        // a linked key for another environment.
        let spoof = "\0[\"evil-env\",\"thread-1\"]";
        let key = scoped(PRIMARY, PRIMARY, spoof);
        assert_ne!(key, spoof);
        match linked(&key) {
            Some((env, id)) => {
                assert_eq!(env, PRIMARY);
                assert_ne!(env, "evil-env");
                assert_eq!(id, spoof);
            }
            None => panic!("escaped spoof must remain a primary-environment key"),
        }
        // Non-canonical spoofs are escaped the same way.
        let sloppy = "\0[ \"evil-env\" , \"thread-1\" ]";
        let key = scoped(PRIMARY, PRIMARY, sloppy);
        assert_eq!(
            linked(&key),
            Some((PRIMARY.to_string(), sloppy.to_string()))
        );
    }

    #[test]
    fn linked_rejects_malformed_and_noncanonical_keys() {
        let rejected = [
            "",
            "thread-1",
            "env-b:thread-1",
            "[\"env-b\",\"thread-1\"]",
            "\0",
            "\0[]",
            "\0[\"env-b\"]",
            "\0[\"env-b\",\"thread-1\",\"extra\"]",
            "\0{\"environmentId\":\"env-b\",\"threadId\":\"thread-1\"}",
            "\0[1,2]",
            "\0[null,null]",
            "\0[\"env-b\",null]",
            "\0[\"\",\"thread-1\"]",
            "\0[\"env-b\",\"\"]",
            "\0[\"  \",\"thread-1\"]",
            "\0[\"env-b\",\"  \"]",
            "\0[\"env-b\",\"thread-1\"]junk",
            "\0[\"env-b\",\"thread-1\"] ",
            "\0 [\"env-b\",\"thread-1\"]",
            "\0[\"env-b\", \"thread-1\"]",
            "\0[\"\\u0065nv-b\",\"thread-1\"]",
            "\0\0[\"env-b\",\"thread-1\"]",
            "\0not-json",
            "\0[\"env-b\",\"thread-1\"",
        ];
        for key in rejected {
            assert_eq!(linked(key), None, "must reject {key:?}");
        }
        // Empty parts have no valid linked encoding.
        assert_eq!(linked(&scoped(PRIMARY, "env-b", "")), None);
        assert_eq!(linked(&scoped(PRIMARY, "", "thread-1")), None);
    }

    #[test]
    fn defaults_are_empty() {
        assert_eq!(
            Directory::default(),
            Directory {
                suites: Vec::new(),
                peers: Vec::new(),
            }
        );
        assert_eq!(Suite::default().members, Vec::new());
        assert!(!Member::default().settled);
        assert_eq!(Peer::default().status, "");
    }

    #[test]
    fn decodes_active_suite_with_offline_member() {
        let value = json!({
            "suites": [{
                "id": "suite-1",
                "title": "Alpha",
                "slug": "alpha",
                "goal": "sentinel-goal-must-not-be-stored",
                "color": "blue",
                "coordinatorThreadId": "coord-1",
                "createdAt": "2026-01-01T00:00:00.000Z",
                "archivedAt": null,
                "members": [
                    {
                        "environmentId": PRIMARY,
                        "threadId": "thread-local",
                        "title": "Local thread",
                        "source": "launched",
                        "addedAt": "2026-01-02T00:00:00.000Z",
                        "settled": true,
                    },
                    {
                        "environmentId": "env-offline",
                        "threadId": "thread-remote",
                        "title": "Remote thread",
                        "source": "adopted",
                        "addedAt": "2026-01-03T00:00:00.000Z",
                    },
                ],
                "artifacts": [],
                "memoryCount": 3,
            }],
        });
        let suites = decode_suites(&value).expect("valid snapshot");
        assert_eq!(
            suites,
            vec![Suite {
                id: "suite-1".to_string(),
                title: "Alpha".to_string(),
                coordinator_thread_id: "coord-1".to_string(),
                members: vec![
                    Member {
                        environment_id: PRIMARY.to_string(),
                        thread_id: "thread-local".to_string(),
                        title: "Local thread".to_string(),
                        settled: true,
                        added_at: "2026-01-02T00:00:00.000Z".to_string(),
                    },
                    Member {
                        environment_id: "env-offline".to_string(),
                        thread_id: "thread-remote".to_string(),
                        title: "Remote thread".to_string(),
                        // Absent on the wire (offline member): unsettled,
                        // still listed with its addedAt.
                        settled: false,
                        added_at: "2026-01-03T00:00:00.000Z".to_string(),
                    },
                ],
            }]
        );
        assert!(!format!("{suites:?}").contains("sentinel-goal"));
        // The offline member's scoped key still routes by its own
        // environment once a Directory exists.
        let key = scoped(PRIMARY, "env-offline", "thread-remote");
        assert_eq!(
            linked(&key),
            Some(("env-offline".to_string(), "thread-remote".to_string()))
        );
    }

    #[test]
    fn archived_suites_are_excluded_before_other_fields_are_read() {
        let mut archived = suite_json("suite-old");
        archived["archivedAt"] = json!("2026-02-01T00:00:00.000Z");
        // Even a structurally broken archived entry is dropped, not
        // an error: it is not part of the active directory.
        let broken_archived = json!({
            "id": "suite-broken",
            "archivedAt": "2026-02-01T00:00:00.000Z",
        });
        let mut legacy = suite_json("suite-legacy");
        legacy.as_object_mut().expect("object").remove("archivedAt");
        let value =
            json!({ "suites": [archived, broken_archived, legacy, suite_json("suite-new")] });
        let suites = decode_suites(&value).expect("archived entries skipped");
        let ids: Vec<&str> = suites.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["suite-legacy", "suite-new"]);
    }

    #[test]
    fn suite_decode_accepts_bare_array_and_snapshot_wrapper() {
        let bare = json!([suite_json("suite-1"), suite_json("suite-2")]);
        let suites = decode_suites(&bare).expect("bare array");
        assert_eq!(suites.len(), 2);
        let wrapped = json!({ "snapshot": { "suites": [suite_json("suite-1")] } });
        assert_eq!(decode_suites(&wrapped).expect("wrapped").len(), 1);
        assert_eq!(decode_suites(&json!({ "suites": [] })), Ok(vec![]));
    }

    #[test]
    fn suite_decode_rejects_malformed_top_level_without_echoing_input() {
        let sentinel = "sentinel-secret-value";
        for value in [
            Value::Null,
            json!(sentinel),
            json!(42),
            json!(true),
            json!({}),
            json!({ "suites": {} }),
            json!({ "suites": sentinel }),
            json!({ "wrong": [] }),
            json!({ "snapshot": { "wrong": [] } }),
            json!({ "snapshot": sentinel }),
        ] {
            let err = decode_suites(&value).expect_err("malformed top level");
            assert_eq!(err, SUITE_DIRECTORY_MALFORMED);
            assert!(!err.contains(sentinel));
        }
    }

    #[test]
    fn suite_decode_rejects_malformed_entries_and_members() {
        let without = |key: &str| {
            let mut suite = suite_json("suite-1");
            suite.as_object_mut().expect("object").remove(key);
            json!({ "suites": [suite] })
        };
        let mut cases: Vec<Value> = vec![
            json!({ "suites": ["not-an-object"] }),
            without("id"),
            without("title"),
            without("coordinatorThreadId"),
            without("members"),
        ];
        for key in ["id", "title", "coordinatorThreadId"] {
            let mut suite = suite_json("suite-1");
            suite[key] = json!(7);
            cases.push(json!({ "suites": [suite] }));
        }
        for key in ["id", "coordinatorThreadId"] {
            for bad in ["", "   "] {
                let mut suite = suite_json("suite-1");
                suite[key] = json!(bad);
                cases.push(json!({ "suites": [suite] }));
            }
        }
        let mut members_not_array = suite_json("suite-1");
        members_not_array["members"] = json!({});
        cases.push(json!({ "suites": [members_not_array] }));
        let mut bad_archived = suite_json("suite-1");
        bad_archived["archivedAt"] = json!(7);
        cases.push(json!({ "suites": [bad_archived] }));

        let member_cases: Vec<Value> = vec![
            json!("not-an-object"),
            {
                let mut m = member_json(PRIMARY, "t");
                m.as_object_mut().expect("object").remove("environmentId");
                m
            },
            {
                let mut m = member_json(PRIMARY, "t");
                m.as_object_mut().expect("object").remove("threadId");
                m
            },
            {
                let mut m = member_json(PRIMARY, "t");
                m.as_object_mut().expect("object").remove("title");
                m
            },
            {
                let mut m = member_json(PRIMARY, "t");
                m.as_object_mut().expect("object").remove("addedAt");
                m
            },
            member_json("", "t"),
            {
                let mut m = member_json(PRIMARY, "t");
                m["threadId"] = json!(9);
                m
            },
            {
                let mut m = member_json(PRIMARY, "t");
                m["settled"] = json!("yes");
                m
            },
            {
                let mut m = member_json(PRIMARY, "t");
                m["settled"] = Value::Null;
                m
            },
        ];
        for member in member_cases {
            let mut suite = suite_json("suite-1");
            suite["members"] = json!([member]);
            cases.push(json!({ "suites": [suite] }));
        }

        for value in cases {
            let err = decode_suites(&value).expect_err("malformed entry or member");
            assert!(
                err == SUITE_ENTRY_MALFORMED || err == SUITE_MEMBER_MALFORMED,
                "unexpected error {err:?} for {value}"
            );
        }
    }

    #[test]
    fn suite_decode_preserves_order_duplicates_and_shared_thread_ids() {
        let mut first = suite_json("suite-1");
        first["members"] = json!([
            member_json("env-a", "shared-thread"),
            member_json("env-b", "shared-thread"),
            member_json("env-a", "shared-thread"),
        ]);
        let value = json!({ "suites": [first, suite_json("suite-1")] });
        let suites = decode_suites(&value).expect("valid snapshot");
        assert_eq!(suites.len(), 2);
        assert_eq!(suites[0].members.len(), 3);
        // Same thread id on three environments scopes distinctly.
        let keys: Vec<String> = suites[0]
            .members
            .iter()
            .map(|m| scoped(PRIMARY, &m.environment_id, &m.thread_id))
            .collect();
        assert_ne!(keys[0], keys[1]);
        assert_eq!(keys[0], keys[2]);
    }

    #[test]
    fn suites_sort_by_title_case_insensitive_then_created_at() {
        let titled = |id: &str, title: &str, created_at: &str| {
            let mut suite = suite_json(id);
            suite["title"] = json!(title);
            suite["createdAt"] = json!(created_at);
            suite
        };
        // Wire order is deliberately scrambled: case-insensitive
        // title first (the two "alpha" spellings tie), then the
        // wire `createdAt` ascending breaks the tie.
        let value = json!({
            "suites": [
                titled("suite-beta", "beta", "2026-01-01T00:00:00.000Z"),
                titled("suite-alpha-late", "Alpha", "2026-03-01T00:00:00.000Z"),
                titled("suite-alpha-early", "alpha", "2026-02-01T00:00:00.000Z"),
                titled("suite-gamma", "Gamma", "2026-01-15T00:00:00.000Z"),
            ]
        });
        let suites = decode_suites(&value).expect("valid snapshot");
        let ids: Vec<&str> = suites.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                "suite-alpha-early",
                "suite-alpha-late",
                "suite-beta",
                "suite-gamma"
            ]
        );
        // `createdAt` was sort-only input: equal-keyorder suites keep
        // exactly the stored fields, with no stamp anywhere.
        assert!(!format!("{suites:?}").contains("2026-03-01"));
        assert_eq!(
            suites[0],
            Suite {
                id: "suite-alpha-early".to_string(),
                title: "alpha".to_string(),
                coordinator_thread_id: "coord-1".to_string(),
                members: vec![Member {
                    environment_id: PRIMARY.to_string(),
                    thread_id: "thread-1".to_string(),
                    title: "thread title".to_string(),
                    settled: false,
                    added_at: "2026-01-01T00:00:00.000Z".to_string(),
                }],
            }
        );
    }

    #[test]
    fn decodes_peer_summaries_and_names_fallback() {
        let value = json!({
            "links": [
                {
                    "environmentId": "env-a",
                    "label": "Alpha",
                    "urls": ["https://sentinel-token-must-not-be-stored.example"],
                    "access": "full-access",
                    "linkedAt": "2026-01-01T00:00:00.000Z",
                    "expiresAt": "2027-01-01T00:00:00.000Z",
                    "lastReachedAt": null,
                    "lastError": null,
                    "status": "reachable",
                },
                {
                    "environmentId": "env-b",
                    "label": "Beta",
                    "status": "unreachable",
                },
                {
                    "environmentId": "env-c",
                    "label": "Gamma",
                    "status": "expired",
                },
                {
                    "environmentId": "env-d",
                    "label": "Delta",
                    // peerLinks.names shape: no status at all.
                },
                {
                    "environmentId": "env-e",
                    "label": "Epsilon",
                    // A newer server status must not read as any known one.
                    "status": "degraded",
                },
            ],
        });
        let peers = decode_peers(&value).expect("valid links");
        assert_eq!(
            peers,
            vec![
                Peer {
                    environment_id: "env-a".to_string(),
                    label: "Alpha".to_string(),
                    status: "reachable".to_string(),
                },
                Peer {
                    environment_id: "env-b".to_string(),
                    label: "Beta".to_string(),
                    status: "unreachable".to_string(),
                },
                Peer {
                    environment_id: "env-c".to_string(),
                    label: "Gamma".to_string(),
                    status: "expired".to_string(),
                },
                Peer {
                    environment_id: "env-d".to_string(),
                    label: "Delta".to_string(),
                    status: "unknown".to_string(),
                },
                Peer {
                    environment_id: "env-e".to_string(),
                    label: "Epsilon".to_string(),
                    status: "unknown".to_string(),
                },
            ]
        );
        assert!(!format!("{peers:?}").contains("sentinel-token"));
    }

    #[test]
    fn peer_decode_accepts_bare_array_and_snapshot_wrapper() {
        let row = json!({ "environmentId": "env-a", "label": "Alpha" });
        assert_eq!(decode_peers(&json!([row.clone()])).expect("bare").len(), 1);
        let wrapped = json!({ "snapshot": { "links": [row] } });
        let peers = decode_peers(&wrapped).expect("wrapped");
        assert_eq!(peers[0].status, "unknown");
        assert_eq!(decode_peers(&json!({ "links": [] })), Ok(vec![]));
    }

    #[test]
    fn peer_decode_rejects_malformed_input_without_echoing_it() {
        let sentinel = "sentinel-secret-value";
        for value in [
            Value::Null,
            json!(sentinel),
            json!(42),
            json!({}),
            json!({ "links": {} }),
            json!({ "links": sentinel }),
            json!({ "wrong": [] }),
        ] {
            let err = decode_peers(&value).expect_err("malformed top level");
            assert_eq!(err, PEER_DIRECTORY_MALFORMED);
            assert!(!err.contains(sentinel));
        }

        let mut cases: Vec<Value> = vec![
            json!({ "links": ["not-an-object"] }),
            json!({ "links": [{ "label": "No env" }] }),
            json!({ "links": [{ "environmentId": "env-a" }] }),
            json!({ "links": [{ "environmentId": "", "label": "Empty" }] }),
            json!({ "links": [{ "environmentId": "  ", "label": "Blank" }] }),
            json!({ "links": [{ "environmentId": 7, "label": "Number" }] }),
            json!({ "links": [{ "environmentId": "env-a", "label": 7 }] }),
            json!({
                "links": [{
                    "environmentId": "env-a",
                    "label": "Alpha",
                    "status": 7,
                    "urls": [sentinel],
                }]
            }),
            json!({
                "links": [{
                    "environmentId": "env-a",
                    "label": "Alpha",
                    "status": null,
                }]
            }),
        ];
        for value in cases.drain(..) {
            let err = decode_peers(&value).expect_err("malformed peer entry");
            assert_eq!(err, PEER_ENTRY_MALFORMED);
            assert!(!err.contains(sentinel), "error must not echo input");
        }
    }
}

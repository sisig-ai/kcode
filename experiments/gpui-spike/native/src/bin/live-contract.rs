//! Bounded live contract proof for the GPUI spike's `LiveHandle` path.
//!
//! This binary drives the exact app path — [`LiveHandle`] spawn, shell and
//! thread subscriptions, `LiveCommand::Send` / `LiveCommand::Cancel` —
//! against a fresh harness server, and asserts, in order:
//!
//! 1. a visible snapshot: shell projects/threads and thread messages are
//!    observed over the live subscriptions;
//! 2. the thread is a Replay thread (`modelSelection.instanceId` is
//!    `devReplay` and its model is a known Replay scenario) — anything
//!    else refuses the send, with no fallback;
//! 3. one dispatched test message is observed in the thread timeline
//!    exactly once, with every prior message still held;
//! 4. the resulting run is on `devReplay`/`bench-stream`, and cancelling
//!    it through `LiveHandle` is accepted by the server: the thread
//!    stream then reports that run `interrupted`/`cancelled`, not merely
//!    queued locally.
//!
//! Opt-in only: the binary refuses to pair unless explicitly invoked
//! with `--live-contract` (or `SPIKE_LIVE_CONTRACT=1`) AND the fresh
//! harness env `SPIKE_ORIGIN`, `SPIKE_ENVIRONMENT_ID`, `SPIKE_GRANT`,
//! `SPIKE_THREAD_ID` is present — the sanitized `exec` environment drops
//! parent vars, so argv is the trigger that survives the harness, and
//! the harness-set vars prove a fresh disposable server. It launches no
//! server and never touches `~/.kcode/userdata`. Grants/tokens and
//! message texts are never printed; diagnostics are ids, statuses, and
//! counts only. Every wait is deadline-bounded.
//!
//! Run via the lead, e.g.:
//! `node service/run.ts exec experiments/gpui-spike/native/target/debug/live-contract --live-contract`

use std::collections::HashMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use kcode_gpui_spike::live::{
    LiveCommand, LiveConfig, LiveEvent, LiveHandle, decode_shell_value, decode_thread_value,
    model_selection_in_value,
};
use kcode_gpui_spike::model::{Message, Role};
use serde_json::Value;

const PHASE_TIMEOUT: Duration = Duration::from_secs(30);
/// Replay scenario names, mirroring the rpc contract test's gate.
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
const NONTERMINAL: [&str; 5] = ["preparing", "queued", "starting", "running", "waiting"];
const TERMINAL: [&str; 2] = ["interrupted", "cancelled"];

#[derive(Default)]
struct RunObs {
    status: String,
    selection: Option<(String, String)>,
}

#[derive(Default)]
struct Observed {
    shell_seen: bool,
    prior_messages: Option<Vec<Message>>,
    live_messages: Vec<Message>,
    selection: Option<(String, String)>,
    active_run: Option<String>,
    runs: HashMap<String, RunObs>,
    statuses: Vec<String>,
    failures: Vec<String>,
}

fn selection_of(value: &Value) -> Option<(String, String)> {
    let instance = value.get("instanceId")?.as_str()?.to_string();
    let model = value.get("model")?.as_str()?.to_string();
    (!instance.is_empty() && !model.is_empty()).then_some((instance, model))
}

impl Observed {
    fn observe_run(&mut self, run: &Value) {
        let (Some(id), Some(status)) = (
            run.get("id").and_then(Value::as_str),
            run.get("status").and_then(Value::as_str),
        ) else {
            return;
        };
        let obs = self.runs.entry(id.to_string()).or_default();
        obs.status = status.to_string();
        if let Some(sel) = run.get("modelSelection").and_then(selection_of) {
            obs.selection = Some(sel);
        }
        if NONTERMINAL.contains(&status) {
            self.active_run = Some(id.to_string());
        } else if self.active_run.as_deref() == Some(id) {
            self.active_run = None;
        }
    }

    fn apply(&mut self, event: LiveEvent) {
        match event {
            LiveEvent::Status(s) => self.statuses.push(s),
            LiveEvent::Failed(s) => {
                if self.failures.len() < 8 {
                    self.failures.push(s.chars().take(160).collect());
                }
            }
            LiveEvent::Shell(value) => {
                let decode = decode_shell_value(&value);
                if !decode.projects.is_empty() && !decode.threads.is_empty() {
                    self.shell_seen = true;
                }
            }
            LiveEvent::Thread(_thread_id, value) => {
                let messages = decode_thread_value(&value);
                if !messages.is_empty() {
                    if self.prior_messages.is_none() {
                        self.prior_messages = Some(messages.clone());
                    }
                    // View semantics: each decoded result replaces the
                    // timeline; the actor sends full merged lists.
                    self.live_messages = messages;
                }
                if let Some(sel) = model_selection_in_value(&value).and_then(|v| selection_of(&v)) {
                    self.selection = Some(sel);
                }
                if let Some(runs) = value
                    .pointer("/projection/runs")
                    .and_then(Value::as_array)
                    .cloned()
                {
                    for run in &runs {
                        self.observe_run(run);
                    }
                }
                if value.pointer("/event/type").and_then(Value::as_str) == Some("run.updated") {
                    if let Some(payload) = value.pointer("/event/payload").cloned() {
                        self.observe_run(&payload);
                    }
                }
            }
        }
    }
}

/// Drain the handle queue into `obs` until `done` holds or the deadline
/// passes. Bounded local polling of the event queue; never the server.
fn pump_until(
    handle: &LiveHandle,
    obs: &mut Observed,
    timeout: Duration,
    done: impl Fn(&Observed) -> bool,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        for event in handle.drain_events() {
            obs.apply(event);
        }
        if done(obs) {
            return true;
        }
        if Instant::now() >= deadline {
            return done(obs);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn fail(phase: &str, detail: &str, obs: &Observed) -> i32 {
    println!("FAIL live-contract {phase}: {detail}");
    println!(
        "live-contract diagnostics: shellSeen={} priorMessages={} liveMessages={} activeRun={:?} failures={}",
        obs.shell_seen,
        obs.prior_messages.as_ref().map_or(0, Vec::len),
        obs.live_messages.len(),
        obs.active_run,
        obs.failures.len(),
    );
    for failure in &obs.failures {
        println!("live-contract failure-event: {failure}");
    }
    for status in obs.statuses.iter().rev().take(3) {
        println!("live-contract status-event: {status}");
    }
    2
}

fn holds_prior(obs: &Observed, prior: &[Message]) -> bool {
    prior
        .iter()
        .all(|p| obs.live_messages.iter().any(|m| m.id == p.id))
}

fn run() -> i32 {
    let opted_in = std::env::args().any(|a| a == "--live-contract")
        || std::env::var("SPIKE_LIVE_CONTRACT").ok().as_deref() == Some("1");
    if !opted_in {
        println!("FAIL live-contract: refusing to pair without --live-contract opt-in");
        return 2;
    }
    let Some(mut config) = LiveConfig::from_env() else {
        println!("FAIL live-contract: missing SPIKE_ORIGIN/SPIKE_ENVIRONMENT_ID/SPIKE_GRANT");
        return 2;
    };
    let Some(thread_id) = config.initial_thread_id.clone() else {
        println!("FAIL live-contract: missing SPIKE_THREAD_ID");
        return 2;
    };
    // Dispatch through the app path with the model overridden to the
    // long-running Replay scenario, so the run is still active to cancel.
    config.dispatch_model_override = Some("bench-stream".to_string());
    let handle = LiveHandle::spawn(config);
    let mut obs = Observed::default();

    // Phase 1: visible snapshot over shell + thread subscriptions.
    if !pump_until(&handle, &mut obs, PHASE_TIMEOUT, |o| {
        o.shell_seen && o.prior_messages.as_ref().is_some_and(|m| !m.is_empty())
    }) {
        return fail("snapshot", "no visible shell/thread snapshot within 30s", &obs);
    }
    let prior = obs.prior_messages.clone().expect("snapshot messages");
    println!(
        "PASS live-contract snapshot: thread={thread_id} priorMessages={}",
        prior.len()
    );

    // Replay-only gate: refuse before any send on any other provider.
    let Some((instance, model)) = obs.selection.clone() else {
        return fail("replay-gate", "thread snapshot named no modelSelection", &obs);
    };
    if instance != "devReplay" || !REPLAY_SCENARIOS.contains(&model.as_str()) {
        return fail(
            "replay-gate",
            &format!("refusing non-Replay thread selection instance={instance} model={model}"),
            &obs,
        );
    }
    if obs.active_run.is_some() {
        return fail("replay-gate", "thread already has an active run", &obs);
    }
    println!("PASS live-contract replay gate: instance={instance} model={model}");

    // Phase 2: dispatch one test message through LiveHandle and observe
    // it (exactly once) while prior messages are held.
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let text = format!("live-contract-{}-{nanos}", std::process::id());
    handle.send(LiveCommand::Send {
        thread_id: thread_id.clone(),
        text: text.clone(),
    });
    let dispatched = pump_until(&handle, &mut obs, PHASE_TIMEOUT, |o| {
        o.live_messages
            .iter()
            .filter(|m| m.role == Role::User && m.text == text)
            .count()
            == 1
            && holds_prior(o, &prior)
            && o.active_run.is_some()
    });
    if !dispatched {
        return fail(
            "dispatch",
            "test message not observed exactly once with priors held within 30s",
            &obs,
        );
    }
    let Some(run_id) = obs.active_run.clone() else {
        return fail("dispatch", "no active run observed after dispatch", &obs);
    };
    println!("PASS live-contract dispatch observed: run={run_id}");

    // The run must be the bench-stream Replay run before any cancel.
    let run_selection = obs.runs.get(&run_id).and_then(|r| r.selection.clone());
    let on_bench_stream = run_selection
        .as_ref()
        .is_some_and(|(i, m)| i == "devReplay" && m == "bench-stream");
    if !on_bench_stream {
        // Cleanup: stop the run this proof started, then report failure.
        handle.send(LiveCommand::Cancel {
            thread_id: thread_id.clone(),
            run_id: Some(run_id.clone()),
        });
        let _ = pump_until(&handle, &mut obs, Duration::from_secs(10), |o| {
            o.runs
                .get(&run_id)
                .is_some_and(|r| TERMINAL.contains(&r.status.as_str()))
        });
        return fail(
            "run-selection",
            &format!("run selection is not devReplay/bench-stream: {run_selection:?}"),
            &obs,
        );
    }
    println!("PASS live-contract run selection: devReplay/bench-stream");

    // Phase 3: cancel through LiveHandle; acceptance is the server
    // reporting this run interrupted/cancelled on the thread stream.
    handle.send(LiveCommand::Cancel {
        thread_id,
        run_id: Some(run_id.clone()),
    });
    if !pump_until(&handle, &mut obs, PHASE_TIMEOUT, |o| {
        o.runs
            .get(&run_id)
            .is_some_and(|r| TERMINAL.contains(&r.status.as_str()))
    }) {
        return fail(
            "cancel",
            "run not reported interrupted/cancelled within 30s of cancel",
            &obs,
        );
    }
    if !holds_prior(&obs, &prior) {
        return fail("hold", "prior messages lost during dispatch/cancel", &obs);
    }
    let final_status = obs
        .runs
        .get(&run_id)
        .map(|r| r.status.as_str())
        .unwrap_or("?");
    println!(
        "PASS live-contract cancel accepted: run={run_id} status={final_status} priorMessagesHeld={} liveMessages={}",
        prior.len(),
        obs.live_messages.len()
    );
    println!("PASS live-contract complete");
    0
}

fn main() {
    std::process::exit(run());
}

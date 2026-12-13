//! Session actor: owns the RPC client, subscriptions, reconnects, and
//! the pending-send queue. GPUI sends [`Command`]s and drains [`Event`]s;
//! wire decoding lives in `decode`, command payloads in `commands`.
//!
//! The actor starts idle and never connects on its own: pairing and
//! resume happen only on explicit commands. While connected it
//! auto-reconnects after a server restart (same environment only) and
//! resubscribes the shell and the selected thread. Sends dispatch from
//! spawned tasks so a `ForceReconnect` can preempt an in-flight socket;
//! ambiguous sends keep their identical payload and replay after
//! reconnect, while definite refusals return the text via
//! [`Event::Rejected`]. Raw server errors never reach events.

mod commands;
mod decode;

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kcode_rpc::poc::{self, Endpoint, Saved};
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::live::{TAG_SUBSCRIBE_SHELL, TAG_SUBSCRIBE_THREAD};
use crate::model::{Message, Project};

/// One thread row in the shell. `updated_at` is ISO UTC text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Thread {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub updated_at: String,
    pub working: bool,
}

#[derive(Clone)]
pub enum Command {
    Discover,
    ConnectLocal(String),
    ConnectRemote { url: String, code: String },
    Resume,
    Select(String),
    NewThread(String),
    Send { thread_id: String, text: String },
    Cancel(String),
    Older(String),
    Retry,
    Disconnect,
    ForceReconnect,
}

#[derive(Clone)]
pub enum Event {
    Discovered(Option<String>),
    Saved(Option<String>),
    Connecting,
    Connected {
        origin: String,
        environment_id: String,
        server_version: String,
    },
    Reconnecting,
    Disconnected,
    Error(String),
    Shell {
        projects: Vec<Project>,
        threads: Vec<Thread>,
    },
    Created(String),
    History {
        thread_id: String,
        messages: Vec<Message>,
        has_more: bool,
    },
    Update {
        thread_id: String,
        message: Message,
    },
    Working { thread_id: String, active: bool },
    Sent(String),
    Rejected {
        thread_id: String,
        text: String,
        reason: String,
    },
}

/// Variant-only Debug: pairing codes, raw URLs, and message text in
/// the fields must never reach logs through `{:?}` formatting.
impl std::fmt::Debug for Command {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Command::Discover => "Discover",
            Command::ConnectLocal(_) => "ConnectLocal",
            Command::ConnectRemote { .. } => "ConnectRemote",
            Command::Resume => "Resume",
            Command::Select(_) => "Select",
            Command::NewThread(_) => "NewThread",
            Command::Send { .. } => "Send",
            Command::Cancel(_) => "Cancel",
            Command::Older(_) => "Older",
            Command::Retry => "Retry",
            Command::Disconnect => "Disconnect",
            Command::ForceReconnect => "ForceReconnect",
        })
    }
}

/// Variant-only Debug: message text and error strings in the fields
/// must never reach logs through `{:?}` formatting.
impl std::fmt::Debug for Event {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Event::Discovered(_) => "Discovered",
            Event::Saved(_) => "Saved",
            Event::Connecting => "Connecting",
            Event::Connected { .. } => "Connected",
            Event::Reconnecting => "Reconnecting",
            Event::Disconnected => "Disconnected",
            Event::Error(_) => "Error",
            Event::Shell { .. } => "Shell",
            Event::Created(_) => "Created",
            Event::History { .. } => "History",
            Event::Update { .. } => "Update",
            Event::Working { .. } => "Working",
            Event::Sent(_) => "Sent",
            Event::Rejected { .. } => "Rejected",
        })
    }
}

const MAX_QUEUED_EVENTS: usize = 1024;
const INITIAL_BACKOFF: Duration = Duration::from_millis(500);
const MAX_BACKOFF: Duration = Duration::from_secs(5);

/// Handle to the actor. Send commands in, drain events out. Dropping
/// the handle stops the actor and closes the socket only; saved
/// credentials are forgotten solely on [`Command::Disconnect`].
pub struct Session {
    tx: mpsc::UnboundedSender<Command>,
    events: Arc<Mutex<VecDeque<Event>>>,
    _runtime: tokio::runtime::Runtime,
}

impl Session {
    pub fn new(home: PathBuf) -> Self {
        let events: Arc<Mutex<VecDeque<Event>>> = Arc::new(Mutex::new(VecDeque::new()));
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("tokio runtime for session actor");
        let (tx, cmd_rx) = mpsc::unbounded_channel::<Command>();
        let (dispatch_tx, dispatch_rx) = mpsc::unbounded_channel::<DispatchOutcome>();
        let queue = events.clone();
        runtime.spawn(async move {
            let actor = Actor {
                home,
                cmd_rx,
                events: queue,
                dispatch_tx,
                dispatch_rx,
                client: None,
                endpoint: None,
                shell_sub: None,
                thread_sub: None,
                thread_sub_id: String::new(),
                state: decode::State::default(),
                selected: None,
                shell_threads: Vec::new(),
                want_connected: false,
                down: false,
                reconnect_due: None,
                backoff: INITIAL_BACKOFF,
                env_mismatch_warned: false,
                queue: VecDeque::new(),
                inflight: Vec::new(),
                next_seq: 0,
            };
            actor.run().await;
        });
        Self {
            tx,
            events,
            _runtime: runtime,
        }
    }

    pub fn send(&self, command: Command) {
        let _ = self.tx.send(command);
    }

    pub fn drain(&self) -> Vec<Event> {
        let mut queue = self
            .events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queue.drain(..).collect()
    }
}

/// Map a client error to a safe UI description. Raw server bodies and
/// transport details never appear (mirrors the poc transport strings).
fn safe_error(error: &kcode_rpc::Error) -> String {
    use kcode_rpc::Error;
    match error {
        Error::InvalidOrigin(_) => "server address is not valid".to_string(),
        Error::EnvironmentMismatch { .. } => {
            "server identity does not match the saved server".to_string()
        }
        Error::IncompatibleProtocol { .. } => {
            "server protocol is not supported by this app".to_string()
        }
        Error::Unauthorized { .. } => "server rejected the credentials".to_string(),
        Error::Forbidden { .. } => "server forbade the request".to_string(),
        Error::UpgradeRequired { .. } => "server protocol is out of date".to_string(),
        Error::Http { status, .. } => format!("server returned HTTP {status}"),
        Error::UnsupportedTokenType(_) => "server issued an unsupported credential".to_string(),
        Error::Protocol(_) => "server sent an invalid response".to_string(),
        Error::Transport(_) => "could not reach the server".to_string(),
        Error::Disconnected => "connection closed".to_string(),
        Error::SubscriptionEnded => "stream ended".to_string(),
        Error::Rpc { .. } => "server reported an error".to_string(),
        Error::Defect { .. } => "server reported an internal error".to_string(),
    }
}

/// Transport-class failures are ambiguous: the server may or may not
/// have applied the command, so the identical payload replays after
/// reconnect and the server dedups by command/message id.
fn ambiguous(error: &kcode_rpc::Error) -> bool {
    matches!(
        error,
        kcode_rpc::Error::Disconnected
            | kcode_rpc::Error::Transport(_)
            | kcode_rpc::Error::SubscriptionEnded
    )
}

fn is_dev_replay(model: &Value) -> bool {
    ["instanceId", "providerId"]
        .iter()
        .any(|key| model.get(*key).and_then(Value::as_str) == Some("devReplay"))
}

fn replay_opt_in() -> bool {
    std::env::var("SPIKE_POC_REPLAY").ok().as_deref() == Some("1")
}

#[derive(Clone)]
enum PendingKind {
    Send { thread_id: String, text: String },
    Create { thread_id: String },
}

#[derive(Clone)]
struct Pending {
    kind: PendingKind,
    payload: Value,
}

struct InFlight {
    seq: u64,
    pending: Pending,
}

struct DispatchOutcome {
    seq: u64,
    result: Result<(), kcode_rpc::Error>,
}

async fn next_value(sub: &mut Option<kcode_rpc::Subscription>) -> kcode_rpc::Result<Value> {
    match sub {
        Some(s) => s.next().await,
        None => std::future::pending().await,
    }
}

async fn wait_until(due: Option<tokio::time::Instant>) {
    match due {
        Some(instant) => tokio::time::sleep_until(instant).await,
        None => std::future::pending().await,
    }
}

struct Actor {
    home: PathBuf,
    cmd_rx: mpsc::UnboundedReceiver<Command>,
    events: Arc<Mutex<VecDeque<Event>>>,
    dispatch_tx: mpsc::UnboundedSender<DispatchOutcome>,
    dispatch_rx: mpsc::UnboundedReceiver<DispatchOutcome>,
    client: Option<kcode_rpc::Client>,
    endpoint: Option<Endpoint>,
    shell_sub: Option<kcode_rpc::Subscription>,
    thread_sub: Option<kcode_rpc::Subscription>,
    thread_sub_id: String,
    state: decode::State,
    selected: Option<String>,
    shell_threads: Vec<Thread>,
    want_connected: bool,
    down: bool,
    reconnect_due: Option<tokio::time::Instant>,
    backoff: Duration,
    env_mismatch_warned: bool,
    queue: VecDeque<Pending>,
    inflight: Vec<InFlight>,
    next_seq: u64,
}

impl Actor {
    fn emit(&self, event: Event) {
        let mut queue = self
            .events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if queue.len() >= MAX_QUEUED_EVENTS {
            queue.pop_front();
        }
        queue.push_back(event);
    }

    fn emit_many(&mut self, events: Vec<Event>) {
        for event in events {
            if let Event::Shell { threads, .. } = &event {
                self.shell_threads = threads.clone();
            }
            self.emit(event);
        }
    }

    fn connected(&self) -> bool {
        self.client.is_some() && !self.down
    }

    fn schedule_retry(&mut self) {
        self.reconnect_due = Some(tokio::time::Instant::now() + self.backoff);
        self.backoff = (self.backoff * 2).min(MAX_BACKOFF);
    }

    fn reset_backoff(&mut self) {
        self.backoff = INITIAL_BACKOFF;
        self.reconnect_due = None;
        self.env_mismatch_warned = false;
    }

    /// Socket loss while connected: drop the dead subscriptions, tell
    /// the UI once, and let the timer drive reconnect attempts.
    fn mark_outage(&mut self) {
        self.shell_sub = None;
        self.thread_sub = None;
        if !self.down {
            self.down = true;
            if self.want_connected {
                self.emit(Event::Reconnecting);
                self.schedule_retry();
            }
        }
    }

    fn on_stream_error(&mut self, _error: kcode_rpc::Error) {
        if self.want_connected {
            self.mark_outage();
        } else {
            self.shell_sub = None;
            self.thread_sub = None;
        }
    }

    /// Spawn one dispatch. The pending copy stays in `inflight` until
    /// the outcome lands, so transport loss keeps the identical
    /// payload for replay; definite refusals surface immediately.
    fn launch(&mut self, pending: Pending) {
        let Some(client) = self.client.clone() else {
            self.queue.push_back(pending);
            return;
        };
        self.next_seq = self.next_seq.wrapping_add(1);
        let seq = self.next_seq;
        let payload = pending.payload.clone();
        self.inflight.push(InFlight { seq, pending });
        let tx = self.dispatch_tx.clone();
        tokio::spawn(async move {
            let result = commands::dispatch(&client, &payload).await;
            let _ = tx.send(DispatchOutcome { seq, result });
        });
    }

    fn handle_outcome(&mut self, outcome: DispatchOutcome) {
        let Some(pos) = self.inflight.iter().position(|i| i.seq == outcome.seq) else {
            return; // stale: already queued, rejected, or superseded
        };
        let item = self.inflight.remove(pos);
        match outcome.result {
            Ok(()) => match &item.pending.kind {
                PendingKind::Send { thread_id, .. } => self.emit(Event::Sent(thread_id.clone())),
                PendingKind::Create { thread_id } => {
                    self.emit(Event::Created(thread_id.clone()))
                }
            },
            Err(error) if ambiguous(&error) => {
                self.queue.push_back(item.pending);
                if self.want_connected && !self.down {
                    self.mark_outage();
                }
            }
            Err(error) => {
                let reason = safe_error(&error);
                match &item.pending.kind {
                    PendingKind::Send { thread_id, text } => self.emit(Event::Rejected {
                        thread_id: thread_id.clone(),
                        text: text.clone(),
                        reason,
                    }),
                    PendingKind::Create { .. } => {
                        self.emit(Event::Error(format!("thread creation failed: {reason}")))
                    }
                }
            }
        }
    }

    /// Fail every queued and in-flight send back to the UI text field
    /// and forget their payloads (disconnect or environment change:
    /// nothing may bleed across).
    fn reject_all_pending(&mut self, reason: &str) {
        let mut pending: Vec<Pending> = Vec::new();
        pending.extend(self.queue.drain(..));
        for item in self.inflight.drain(..) {
            pending.push(item.pending);
        }
        for item in pending {
            match item.kind {
                PendingKind::Send { thread_id, text } => self.emit(Event::Rejected {
                    thread_id,
                    text,
                    reason: reason.to_string(),
                }),
                PendingKind::Create { .. } => {
                    self.emit(Event::Error(format!("thread creation failed: {reason}")))
                }
            }
        }
    }

    async fn subscribe_shell(&mut self) -> Result<(), kcode_rpc::Error> {
        let client = self
            .client
            .clone()
            .ok_or(kcode_rpc::Error::Disconnected)?;
        let sub = client.subscribe(TAG_SUBSCRIBE_SHELL, json!({})).await?;
        self.shell_sub = Some(sub);
        Ok(())
    }

    async fn subscribe_thread(&mut self, thread_id: &str) -> Result<(), kcode_rpc::Error> {
        let client = self
            .client
            .clone()
            .ok_or(kcode_rpc::Error::Disconnected)?;
        let sub = client
            .subscribe(
                TAG_SUBSCRIBE_THREAD,
                json!({ "threadId": thread_id, "acceptBoundedSnapshot": true }),
            )
            .await?;
        self.thread_sub_id = thread_id.to_string();
        self.thread_sub = Some(sub);
        Ok(())
    }

    async fn drop_subscriptions(&mut self) {
        self.shell_sub = None;
        if let Some(mut sub) = self.thread_sub.take() {
            let _ = sub.interrupt().await;
        }
    }

    async fn close_client(&mut self) {
        self.drop_subscriptions().await;
        if let Some(client) = self.client.take() {
            let _ = client.close().await;
        }
    }

    fn connected_event(&self) -> Event {
        let endpoint = self.endpoint.as_ref();
        Event::Connected {
            origin: endpoint.map_or_else(String::new, |e| e.origin.clone()),
            environment_id: endpoint.map_or_else(String::new, |e| e.environment_id.clone()),
            server_version: endpoint.map_or_else(String::new, |e| e.server_version.clone()),
        }
    }

    /// Adopt a freshly paired/resumed client as a new environment
    /// session: pending work is rejected, decode caches reset, and
    /// only the shell resubscribes (selection starts empty).
    async fn adopt_fresh(&mut self, client: kcode_rpc::Client, endpoint: Endpoint) {
        self.reject_all_pending("connection changed");
        self.close_client().await;
        self.state = decode::State::default();
        self.selected = None;
        self.shell_threads.clear();
        self.thread_sub_id.clear();
        self.endpoint = Some(endpoint);
        self.client = Some(client);
        self.want_connected = true;
        self.down = false;
        self.reset_backoff();
        if let Err(error) = self.subscribe_shell().await {
            let reason = safe_error(&error);
            if ambiguous(&error) {
                self.down = true;
                self.schedule_retry();
            }
            self.emit(Event::Error(reason));
        }
        self.emit(self.connected_event());
    }

    /// After a socket reconnect on the same session: resubscribe the
    /// shell and the selected thread (fresh snapshots re-deliver),
    /// announce Connected again, then replay queued sends identically.
    async fn resubscribe_after_reconnect(&mut self) -> bool {
        self.shell_sub = None;
        self.thread_sub = None;
        // Refresh endpoint facts from the live descriptor (a local
        // restart on a new port keeps host class and environment).
        if let Some(client) = &self.client {
            let local = self.endpoint.as_ref().is_some_and(|e| e.local);
            self.endpoint = Some(Endpoint {
                origin: client.origin().to_string(),
                environment_id: client.descriptor().environment_id.clone(),
                server_version: client
                    .descriptor()
                    .server_version
                    .clone()
                    .unwrap_or_default(),
                local,
            });
        }
        if self.subscribe_shell().await.is_err() {
            return false;
        }
        if let Some(thread_id) = self.selected.clone() {
            match self.subscribe_thread(&thread_id).await {
                Ok(()) => {}
                Err(error) if ambiguous(&error) => return false,
                Err(error) => self.emit(Event::Error(safe_error(&error))),
            }
        }
        self.down = false;
        self.reset_backoff();
        self.emit(self.connected_event());
        while let Some(pending) = self.queue.pop_front() {
            self.launch(pending);
        }
        true
    }

    /// One reconnect attempt on the existing session. Local servers
    /// are rediscovered first so a port change after restart is
    /// followed, but only within the same environment; any other
    /// environment is refused without touching its socket.
    async fn attempt_reconnect(&mut self) -> bool {
        if !self.want_connected {
            return false;
        }
        let Some(old_client) = self.client.clone() else {
            return false;
        };
        let Some(old_endpoint) = self.endpoint.clone() else {
            return false;
        };
        if old_endpoint.local {
            match poc::discover(&self.home).await {
                Ok(found) if found.environment_id == old_endpoint.environment_id => {
                    if found.origin != old_endpoint.origin {
                        let token = old_client.token().to_string();
                        return match poc::resume(&found, &token).await {
                            Ok(client) => {
                                self.client = Some(client);
                                self.endpoint = Some(found.clone());
                                let _ = poc::save(
                                    &self.home,
                                    &Saved {
                                        endpoint: found,
                                        token,
                                    },
                                );
                                self.resubscribe_after_reconnect().await
                            }
                            Err(_) => false,
                        };
                    }
                }
                Ok(_) => {
                    if !self.env_mismatch_warned {
                        self.env_mismatch_warned = true;
                        self.emit(Event::Error(
                            "server identity does not match the saved server".to_string(),
                        ));
                    }
                    return false;
                }
                Err(_) => {}
            }
        }
        if old_client.reconnect().await.is_err() {
            return false;
        }
        self.resubscribe_after_reconnect().await
    }

    async fn reconnect_now(&mut self) {
        if !self.want_connected {
            self.reconnect_due = None;
            return;
        }
        if !self.attempt_reconnect().await {
            self.schedule_retry();
        }
    }

    async fn do_connect_local(&mut self, code: String) {
        self.emit(Event::Connecting);
        let endpoint = match poc::discover(&self.home).await {
            Ok(endpoint) => endpoint,
            Err(reason) => {
                self.emit(Event::Error(reason));
                return;
            }
        };
        self.connect_with(endpoint, &code).await;
    }

    async fn do_connect_remote(&mut self, url: String, code: String) {
        self.emit(Event::Connecting);
        let endpoint = match poc::remote(&url).await {
            Ok(endpoint) => endpoint,
            Err(reason) => {
                self.emit(Event::Error(reason));
                return;
            }
        };
        self.connect_with(endpoint, &code).await;
    }

    async fn connect_with(&mut self, endpoint: Endpoint, code: &str) {
        let client = match poc::pair(&endpoint, code).await {
            Ok(client) => client,
            Err(reason) => {
                self.emit(Event::Error(reason));
                return;
            }
        };
        let save_result = poc::save(
            &self.home,
            &Saved {
                endpoint: endpoint.clone(),
                token: client.token().to_string(),
            },
        );
        self.adopt_fresh(client, endpoint).await;
        if let Err(reason) = save_result {
            self.emit(Event::Error(reason));
        }
    }

    async fn do_resume(&mut self) {
        let saved = match poc::load(&self.home) {
            Ok(Some(saved)) => saved,
            Ok(None) => {
                self.emit(Event::Error("no saved session".to_string()));
                return;
            }
            Err(reason) => {
                self.emit(Event::Error(reason));
                return;
            }
        };
        self.emit(Event::Connecting);
        // A local server may have restarted on a new port; rediscover
        // and follow it only within the saved environment.
        let mut endpoint = saved.endpoint.clone();
        if endpoint.local {
            match poc::discover(&self.home).await {
                Ok(found) if found.environment_id == endpoint.environment_id => {
                    endpoint = found;
                }
                _ => {}
            }
        }
        let client = match poc::resume(&endpoint, &saved.token).await {
            Ok(client) => client,
            Err(reason) => {
                self.emit(Event::Error(reason));
                return;
            }
        };
        let save_result = if endpoint != saved.endpoint {
            poc::save(
                &self.home,
                &Saved {
                    endpoint: endpoint.clone(),
                    token: saved.token.clone(),
                },
            )
        } else {
            Ok(())
        };
        self.adopt_fresh(client, endpoint).await;
        if let Err(reason) = save_result {
            self.emit(Event::Error(reason));
        }
    }

    async fn handle(&mut self, command: Command) {
        match command {
            Command::Discover => {
                match poc::discover(&self.home).await {
                    Ok(endpoint) => self.emit(Event::Discovered(Some(endpoint.origin))),
                    Err(reason) => {
                        self.emit(Event::Discovered(None));
                        self.emit(Event::Error(reason));
                    }
                }
                match poc::load(&self.home) {
                    Ok(Some(saved)) => {
                        self.emit(Event::Saved(Some(saved.endpoint.origin)))
                    }
                    Ok(None) => self.emit(Event::Saved(None)),
                    Err(reason) => {
                        self.emit(Event::Saved(None));
                        self.emit(Event::Error(reason));
                    }
                }
            }
            Command::ConnectLocal(code) => self.do_connect_local(code).await,
            Command::ConnectRemote { url, code } => {
                self.do_connect_remote(url, code).await
            }
            Command::Resume => self.do_resume().await,
            Command::Select(thread_id) => {
                if self.selected.as_deref() != Some(thread_id.as_str()) {
                    self.state.select(&thread_id);
                    self.selected = Some(thread_id.clone());
                }
                if self.client.is_none() {
                    if !self.want_connected {
                        self.emit(Event::Error("not connected".to_string()));
                    }
                    return;
                }
                if self.down {
                    return; // subscribe on reconnect
                }
                if let Some(mut old) = self.thread_sub.take() {
                    let _ = old.interrupt().await;
                }
                if let Err(error) = self.subscribe_thread(&thread_id).await {
                    if ambiguous(&error) {
                        self.mark_outage();
                    } else {
                        self.emit(Event::Error(safe_error(&error)));
                    }
                }
            }
            Command::NewThread(project_id) => {
                if !self.want_connected || self.client.is_none() {
                    self.emit(Event::Error("not connected".to_string()));
                    return;
                }
                let mut model = self.state.model_for_project(&project_id);
                if model.is_none() {
                    for thread in self
                        .shell_threads
                        .iter()
                        .filter(|thread| thread.project_id == project_id)
                    {
                        if let Some(found) = self.state.model_for_thread(&thread.id) {
                            model = Some(found);
                            break;
                        }
                    }
                }
                let Some(model) = model else {
                    self.emit(Event::Error(
                        "no model available for this project".to_string(),
                    ));
                    return;
                };
                let replay = replay_opt_in() && is_dev_replay(&model);
                let (new_thread_id, payload) =
                    commands::create(&project_id, model, replay);
                let pending = Pending {
                    kind: PendingKind::Create {
                        thread_id: new_thread_id,
                    },
                    payload,
                };
                if self.down {
                    self.queue.push_back(pending);
                } else {
                    self.launch(pending);
                }
            }
            Command::Send { thread_id, text } => {
                if !self.want_connected || self.client.is_none() {
                    self.emit(Event::Rejected {
                        thread_id,
                        text,
                        reason: "not connected".to_string(),
                    });
                    return;
                }
                let model = self
                    .state
                    .model_for_thread(&thread_id)
                    .unwrap_or(Value::Null);
                let payload = commands::send(&thread_id, &text, model);
                let pending = Pending {
                    kind: PendingKind::Send { thread_id, text },
                    payload,
                };
                if self.down {
                    self.queue.push_back(pending);
                } else {
                    self.launch(pending);
                }
            }
            Command::Cancel(thread_id) => {
                if !self.connected() {
                    self.emit(Event::Error("not connected".to_string()));
                    return;
                }
                let Some(run_id) = self.state.active_run(&thread_id) else {
                    self.emit(Event::Error("no active run to cancel".to_string()));
                    return;
                };
                let payload = commands::cancel(&thread_id, &run_id);
                let client = self.client.clone().unwrap_or_else(|| {
                    unreachable!("connected() guarantees a client")
                });
                match commands::dispatch(&client, &payload).await {
                    Ok(()) => {}
                    Err(error) => {
                        let reason = safe_error(&error);
                        self.emit(Event::Error(reason));
                        if ambiguous(&error) {
                            self.mark_outage();
                        }
                    }
                }
            }
            Command::Older(thread_id) => {
                if !self.connected() {
                    self.emit(Event::Error("not connected".to_string()));
                    return;
                }
                let client = self.client.clone().unwrap_or_else(|| {
                    unreachable!("connected() guarantees a client")
                });
                match self.state.older(&client, &thread_id).await {
                    Ok(event) => self.emit_many(vec![event]),
                    Err(reason) => self.emit(Event::Error(reason)),
                }
            }
            Command::Retry => {
                if self.connected() {
                    return;
                }
                if self.want_connected {
                    self.reconnect_due = None;
                    self.reconnect_now().await;
                } else {
                    self.do_resume().await;
                }
            }
            Command::Disconnect => {
                self.want_connected = false;
                self.down = false;
                self.reconnect_due = None;
                self.reject_all_pending("disconnected");
                let forget_result = poc::forget(&self.home);
                self.close_client().await;
                self.endpoint = None;
                self.selected = None;
                self.state = decode::State::default();
                self.shell_threads.clear();
                self.thread_sub_id.clear();
                self.emit(Event::Disconnected);
                match forget_result {
                    Ok(()) => self.emit(Event::Saved(None)),
                    Err(reason) => self.emit(Event::Error(reason)),
                }
            }
            Command::ForceReconnect => {
                if !self.want_connected || self.client.is_none() {
                    self.emit(Event::Error("not connected".to_string()));
                    return;
                }
                let was_down = self.down;
                // In-flight sends are ambiguous now: keep their exact
                // payloads for replay ahead of anything queued later.
                // Their spawned outcomes land stale and are ignored.
                if !self.inflight.is_empty() {
                    let mut moved: VecDeque<Pending> = self
                        .inflight
                        .drain(..)
                        .map(|item| item.pending)
                        .collect();
                    moved.extend(self.queue.drain(..));
                    self.queue = moved;
                }
                if !was_down {
                    self.emit(Event::Reconnecting);
                }
                self.shell_sub = None;
                self.thread_sub = None;
                if let Some(client) = self.client.clone() {
                    let _ = client.force_disconnect().await;
                }
                self.down = true;
                self.reconnect_now().await;
            }
        }
    }

    async fn shutdown(&mut self) {
        // Drop path: close the socket only. Saved credentials stay.
        self.close_client().await;
    }

    async fn run(mut self) {
        loop {
            let due = self.reconnect_due;
            tokio::select! {
                biased;
                command = self.cmd_rx.recv() => {
                    let Some(command) = command else {
                        self.shutdown().await;
                        break;
                    };
                    self.handle(command).await;
                }
                outcome = self.dispatch_rx.recv() => {
                    if let Some(outcome) = outcome {
                        self.handle_outcome(outcome);
                    }
                }
                shell_value = next_value(&mut self.shell_sub) => {
                    match shell_value {
                        Ok(value) => {
                            let events = self.state.shell(&value);
                            self.emit_many(events);
                        }
                        Err(error) => self.on_stream_error(error),
                    }
                }
                thread_value = next_value(&mut self.thread_sub) => {
                    match thread_value {
                        Ok(value) => {
                            let thread_id = self.thread_sub_id.clone();
                            let events = self.state.thread(&thread_id, &value);
                            self.emit_many(events);
                        }
                        Err(error) => self.on_stream_error(error),
                    }
                }
                _ = wait_until(due) => {
                    self.reconnect_now().await;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transport_errors_are_ambiguous_rpc_errors_are_definite() {
        assert!(ambiguous(&kcode_rpc::Error::Disconnected));
        assert!(ambiguous(&kcode_rpc::Error::Transport("x".into())));
        assert!(ambiguous(&kcode_rpc::Error::SubscriptionEnded));
        assert!(!ambiguous(&kcode_rpc::Error::Rpc {
            request_id: 1,
            causes: Vec::new(),
        }));
        assert!(!ambiguous(&kcode_rpc::Error::Unauthorized {
            status: 401,
            body: "secret-body".into(),
        }));
    }

    #[test]
    fn safe_error_never_echoes_server_bodies() {
        let unauthorized = safe_error(&kcode_rpc::Error::Unauthorized {
            status: 401,
            body: "marker-secret-body".into(),
        });
        assert!(!unauthorized.contains("marker-secret-body"));
        let rpc = safe_error(&kcode_rpc::Error::Rpc {
            request_id: 9,
            causes: vec![json!({"_tag": "Fail", "error": {"message": "raw detail"}})],
        });
        assert!(!rpc.contains("raw detail"));
    }

    #[test]
    fn replay_gate_requires_dev_replay_provider() {
        assert!(is_dev_replay(&json!({"instanceId": "devReplay", "model": "default"})));
        assert!(is_dev_replay(&json!({"providerId": "devReplay", "model": "default"})));
        assert!(!is_dev_replay(&json!({"instanceId": "codex", "model": "default"})));
        assert!(!is_dev_replay(&Value::Null));
    }
}

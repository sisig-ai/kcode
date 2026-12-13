//! Gate 5 live binary: opens (or finds) a real server Chromium tab via
//! `kcode-rpc`, attaches to `/api/preview-stream/ws`, acks every frame,
//! takes control over, sends input, and captures the latest JPEG frame.
//!
//! Credentials (`SPIKE_GRANT`, any minted ticket) are passed only to the
//! rpc client / stream URL and are never printed. The origin must be
//! loopback. Output is one JSON line describing observed results.

use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use kcode_browser_spike as spike;
use serde_json::{json, Map, Value};
use tokio_tungstenite::tungstenite::Message;

fn err_string(stage: &str, message: impl Into<String>) -> Value {
    json!({"binary": "kcode-browser-live", "ok": false, "stage": stage, "error": message.into()})
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let code = run().await;
    std::process::exit(code);
}

async fn run() -> i32 {
    let started = Instant::now();
    let config = match spike::SpikeConfig::from_env() {
        Ok(c) => c,
        Err(e) => {
            println!("{}", err_string("config", e));
            return 2;
        }
    };

    // Pairing discards the underlying error value on purpose: diagnostics
    // stay at stage granularity and can never echo credential material.
    let client = match kcode_rpc::Client::pair(&config.origin, &config.environment_id, &config.grant)
        .await
        .map_err(|_| "pairing failed")
    {
        Ok(c) => c,
        Err(e) => {
            println!("{}", err_string("pair", e));
            return 2;
        }
    };

    let call = |tag: &'static str, payload: Value| {
        let client = &client;
        async move {
            client
                .call(tag, payload)
                .await
                .map_err(|_| format!("rpc call {tag} failed"))
        }
    };

    // Status: list tabs in this thread.
    let list_result = call(
        spike::rpc_tags::PREVIEW_LIST,
        spike::preview_list_payload(&config.thread_id),
    )
    .await;
    let mut opened_by_us = false;
    let mut tab_id = match &list_result {
        Ok(v) => spike::tab_id_from_list(v),
        Err(_) => None,
    };
    let sessions_count = match &list_result {
        Ok(v) => v.get("sessions").and_then(Value::as_array).map(|a| a.len()),
        Err(_) => None,
    };

    // Open: create a server tab when none exists.
    if tab_id.is_none() {
        let url = std::env::var(spike::ENV_URL).ok().filter(|v| !v.trim().is_empty());
        match call(
            spike::rpc_tags::PREVIEW_OPEN,
            spike::preview_open_payload(&config.thread_id, url.as_deref()),
        )
        .await
        {
            Ok(v) => {
                tab_id = spike::tab_id_from_open(&v);
                opened_by_us = tab_id.is_some();
            }
            Err(e) => {
                println!(
                    "{}",
                    json!({
                        "binary": "kcode-browser-live", "ok": false, "stage": "open",
                        "error": e, "sessions_before_open": sessions_count,
                        "presence": config.presence(),
                    })
                );
                return 2;
            }
        }
    }
    let Some(tab_id) = tab_id else {
        println!(
            "{}",
            json!({
                "binary": "kcode-browser-live", "ok": false, "stage": "open",
                "error": "no tabId in preview.list/preview.open results",
                "sessions_before_open": sessions_count,
                "presence": config.presence(),
            })
        );
        return 2;
    };

    // Ticket: an explicit operator-supplied `SPIKE_WS_TICKET` env override,
    // otherwise the one tested mint: HTTP `POST
    // /api/auth/websocket-ticket/media` with the paired bearer, response
    // parsed by `extract_ticket`. There are no RPC-call or bare-path
    // fallbacks; speculative candidate tags were removed. The ticket value
    // is never logged.
    let mut ticket: Option<String> =
        std::env::var(spike::ENV_WS_TICKET).ok().filter(|v| !v.trim().is_empty());
    let mut ticket_source = if ticket.is_some() { "env" } else { "none" };
    if ticket.is_none() {
        let token = client.token();
        if !token.is_empty() {
            let url = format!(
                "{}/api/auth/websocket-ticket/media",
                config.origin.trim_end_matches('/')
            );
            if let Ok(response) = client
                .http()
                .post(&url)
                .header("authorization", format!("Bearer {token}"))
                .send()
                .await
            {
                if response.status().is_success() {
                    if let Ok(value) = response.json::<Value>().await {
                        if let Some(found) = spike::extract_ticket(&value) {
                            ticket = Some(found);
                            ticket_source = "http-mint";
                        }
                    }
                }
            }
        }
    }
    let Some(ticket) = ticket else {
        println!(
            "{}",
            json!({
                "binary": "kcode-browser-live", "ok": false, "stage": "ticket",
                "error": "no media ticket available: set SPIKE_WS_TICKET or the HTTP media ticket mint (POST /api/auth/websocket-ticket/media) failed",
                "tab_id": tab_id,
                "opened_by_us": opened_by_us,
                "sessions_before_open": sessions_count,
                "presence": config.presence(),
                "stream_path": spike::redacted_stream_url(&config.thread_id, &tab_id),
            })
        );
        return 3;
    };

    let budget = Duration::from_secs(spike::live_budget_secs());
    let deadline = started + budget;
    let url = spike::build_stream_url(&config.origin, &config.thread_id, &tab_id, &ticket);
    // The URL carries the ticket: connect with it, never print it.
    let ws_result = tokio_tungstenite::connect_async(url).await;
    let (mut socket, _response) = match ws_result {
        Ok(pair) => pair,
        Err(_) => {
            println!(
                "{}",
                json!({
                    "binary": "kcode-browser-live", "ok": false, "stage": "stream_connect",
                    "error": "preview-stream websocket connect failed",
                    "tab_id": tab_id, "ticket_source": ticket_source,
                    "stream_path": spike::redacted_stream_url(&config.thread_id, &tab_id),
                })
            );
            return 3;
        }
    };

    let mut frames: u64 = 0;
    let mut empty_probes: u64 = 0;
    let mut acks_sent: u64 = 0;
    let mut jpeg_frames: u64 = 0;
    let mut last_frame: Vec<u8> = Vec::new();
    let mut viewport: Value = Value::Null;
    let mut control: Value = Value::Null;
    let mut events: Vec<Value> = Vec::new();
    let mut takeover_sent = false;
    let mut takeover_observed = false;
    let mut input_sent: Vec<String> = Vec::new();
    let mut input_phase_done = false;
    let mut host_setup: Option<Value> = None;
    let mut close_info: Option<Value> = None;

    // Phase deadlines derived from the overall budget.
    let first_frame_deadline = started + budget.min(Duration::from_secs(10));
    let takeover_deadline = started + budget.min(Duration::from_secs(16));
    let capture_deadline = deadline;

    loop {
        let now = Instant::now();
        if now >= capture_deadline {
            break;
        }
        let phase_deadline = if frames == 0 {
            first_frame_deadline
        } else if !input_phase_done {
            takeover_deadline
        } else {
            capture_deadline
        };
        if now >= phase_deadline && frames > 0 && !input_phase_done {
            // Deliver whatever input was feasible, then keep capturing
            // until the overall deadline.
            input_phase_done = true;
            continue;
        }
        if now >= phase_deadline && frames == 0 {
            break;
        }

        let remaining = phase_deadline.saturating_duration_since(Instant::now());
        let recv_timeout = remaining.min(Duration::from_millis(250));
        let message = match tokio::time::timeout(recv_timeout, socket.next()).await {
            Ok(Some(Ok(m))) => m,
            Ok(Some(Err(_))) => {
                close_info = Some(json!({"stage": "recv_error"}));
                break;
            }
            Ok(None) => {
                close_info = Some(json!({"stage": "closed_by_server"}));
                break;
            }
            Err(_) => {
                // Timed slice elapsed: drive takeControl/input transitions.
                drive_input(
                    &mut socket,
                    &control,
                    &mut takeover_sent,
                    &mut input_phase_done,
                    &mut input_sent,
                    &mut takeover_observed,
                )
                .await;
                continue;
            }
        };

        match message {
            Message::Binary(bytes) => {
                // Ack every binary message, including the empty probe.
                if socket.send(Message::Text(spike::ack_payload().into())).await.is_ok() {
                    acks_sent += 1;
                }
                if bytes.is_empty() {
                    empty_probes += 1;
                } else {
                    frames += 1;
                    if spike::looks_like_jpeg(&bytes) {
                        jpeg_frames += 1;
                    }
                    last_frame = bytes.to_vec();
                }
                drive_input(
                    &mut socket,
                    &control,
                    &mut takeover_sent,
                    &mut input_phase_done,
                    &mut input_sent,
                    &mut takeover_observed,
                )
                .await;
            }
            Message::Text(text) => {
                if let Ok(value) = serde_json::from_str::<Value>(&text) {
                    match value.get("type").and_then(Value::as_str) {
                        Some("viewport") => viewport = value.clone(),
                        Some("control") => {
                            control = value.clone();
                            if control.get("controller").and_then(Value::as_str) == Some("you") {
                                takeover_observed = takeover_sent;
                            }
                        }
                        Some("hostSetup") => host_setup = Some(value.clone()),
                        Some(other) => events.push(json!({"type": other})),
                        None => events.push(json!({"untyped": true})),
                    }
                }
                drive_input(
                    &mut socket,
                    &control,
                    &mut takeover_sent,
                    &mut input_phase_done,
                    &mut input_sent,
                    &mut takeover_observed,
                )
                .await;
            }
            Message::Close(frame) => {
                close_info = Some(match frame {
                    Some(f) => json!({"code": f.code.to_string()}),
                    None => json!({"code": "none"}),
                });
                break;
            }
            Message::Ping(data) => {
                let _ = socket.send(Message::Pong(data)).await;
            }
            _ => {}
        }
    }

    let _ = socket.close(None).await;

    // Capture: write the latest JPEG frame verbatim.
    let mut capture: Value = json!({"written": false});
    if !last_frame.is_empty() {
        if let Some(cwd) = &config.cwd {
            let dir = std::path::Path::new(cwd);
            let _ = std::fs::create_dir_all(dir);
            let path = dir.join("preview-capture.jpg");
            if std::fs::write(&path, &last_frame).is_ok() {
                capture = json!({
                    "written": true,
                    "file_name": "preview-capture.jpg",
                    "bytes": last_frame.len(),
                    "is_jpeg": spike::looks_like_jpeg(&last_frame),
                });
            }
        } else {
            capture = json!({
                "written": false,
                "reason": "SPIKE_CWD not set; frame bytes counted only",
                "bytes": last_frame.len(),
                "is_jpeg": spike::looks_like_jpeg(&last_frame),
            });
        }
    }

    // Close only a tab we opened; never close a pre-existing tab.
    let mut closed_by_us = false;
    if opened_by_us {
        closed_by_us = client
            .call(
                spike::rpc_tags::PREVIEW_CLOSE,
                spike::preview_close_payload(&config.thread_id, &tab_id),
            )
            .await
            .is_ok();
    }
    drop(ticket);

    let ok = frames > 0 && acks_sent >= frames + empty_probes && capture["written"].as_bool() == Some(true);
    let mut result = Map::new();
    result.insert("binary".to_string(), json!("kcode-browser-live"));
    result.insert("ok".to_string(), json!(ok));
    result.insert("tab_id".to_string(), json!(tab_id));
    result.insert("opened_by_us".to_string(), json!(opened_by_us));
    result.insert("closed_by_us".to_string(), json!(closed_by_us));
    result.insert("sessions_before_open".to_string(), json!(sessions_count));
    result.insert("ticket_source".to_string(), json!(ticket_source));
    result.insert(
        "stream_path".to_string(),
        json!(spike::redacted_stream_url(&config.thread_id, &tab_id)),
    );
    result.insert("frames".to_string(), json!(frames));
    result.insert("jpeg_frames".to_string(), json!(jpeg_frames));
    result.insert("empty_probes".to_string(), json!(empty_probes));
    result.insert("acks_sent".to_string(), json!(acks_sent));
    result.insert("viewport".to_string(), viewport);
    result.insert("control".to_string(), control);
    result.insert("takeover_sent".to_string(), json!(takeover_sent));
    result.insert("takeover_observed".to_string(), json!(takeover_observed));
    result.insert("input_sent".to_string(), json!(input_sent));
    result.insert("host_setup".to_string(), json!(host_setup));
    result.insert("close".to_string(), json!(close_info));
    result.insert("text_events".to_string(), json!(events));
    result.insert("capture".to_string(), capture);
    result.insert(
        "snapshot_note".to_string(),
        json!("stream snapshot only: viewport/control/last frame; no rpc snapshot op exposed"),
    );
    result.insert("elapsed_ms".to_string(), json!(started.elapsed().as_millis()));
    result.insert("presence".to_string(), config.presence());
    let output = Value::Object(result);
    println!("{output}");
    if ok { 0 } else { 1 }
}

/// Sends takeover/input transitions once the observed control state allows
/// them, mirroring `createPreviewStreamClient.send` gating.
async fn drive_input<S>(
    socket: &mut S,
    control: &Value,
    takeover_sent: &mut bool,
    input_phase_done: &mut bool,
    input_sent: &mut Vec<String>,
    takeover_observed: &mut bool,
) where
    S: SinkExt<Message> + Unpin,
    S::Error: std::fmt::Debug,
{
    let can_operate = control.get("canOperate").and_then(Value::as_bool) == Some(true);
    let controller = control
        .get("controller")
        .and_then(Value::as_str)
        .unwrap_or("");
    if *takeover_observed {
        *input_phase_done = true;
        return;
    }
    if !*takeover_sent && spike::can_send_input(can_operate, controller, "takeControl") {
        if socket.send(Message::Text(json!({"type":"takeControl"}).to_string().into())).await.is_ok() {
            *takeover_sent = true;
            input_sent.push("takeControl".to_string());
        }
        return;
    }
    if controller == "you" && can_operate && !*input_phase_done {
        *takeover_observed = *takeover_sent;
        *input_phase_done = true;
        let inputs: [Value; 5] = [
            json!({"type":"resize","width":960,"height":600}),
            json!({"type":"probe","x":10,"y":10}),
            json!({"type":"mouse","action":"move","x":120,"y":90,"button":"none","buttons":0,"clickCount":1,"modifiers":0}),
            json!({"type":"mouse","action":"down","x":120,"y":90,"button":"left","buttons":1,"clickCount":1,"modifiers":0}),
            json!({"type":"mouse","action":"up","x":120,"y":90,"button":"left","buttons":0,"clickCount":1,"modifiers":0}),
        ];
        for input in &inputs {
            let label = input.get("type").and_then(Value::as_str).unwrap_or("?").to_string();
            if socket.send(Message::Text(input.to_string().into())).await.is_ok() {
                input_sent.push(label);
            }
        }
    }
}

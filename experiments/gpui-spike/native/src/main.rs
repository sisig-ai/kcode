//! Binary entry point: `kcode-gpui-spike`.
//!
//! Routes:
//! - default (no flags): the new POC UI (`poc::PocRoot`). The connect
//!   panel is always the first screen; Demo is entered only by clicking
//!   it in the panel. No silent demo, no implicit credentials — the
//!   `SPIKE_*` environment alone no longer launches anything.
//! - `--poc-smoke`: the POC UI, offline demo path, synthetic only. Uses
//!   a temp `kcode-gpui-spike-` home (never the real home), runs the
//!   transcript layout proof once at startup, then exercises the real
//!   root (Connect → Demo, sidebar select/new, composer, transcript)
//!   through actual `Window::draw` frames and exits PASS/FAIL.
//! - `--poc-live-smoke`: the POC UI against a disposable harness server
//!   only. Requires `HOME` to be the harness temp home (a
//!   `kcode-gpui-spike-` prefixed path holding the disposable server's
//!   `.kcode/userdata/server-runtime.json`), plus `SPIKE_ORIGIN`,
//!   `SPIKE_GRANT`, and `SPIKE_THREAD_ID`. Verifies the temp prefix and
//!   that the connected origin matches `SPIKE_ORIGIN`; refuses otherwise.
//! - `--poc-click-smoke`: like `--poc-live-smoke` (same guards, plus
//!   `SPIKE_THREAD_ID_B`) but proves real sidebar mouse input: driver
//!   posts AppKit mouse down/up events at painted row centers and
//!   verifies start → other → start selection from rendered state.
//!   `--dark`/`--light` force the window appearance for this guarded
//!   run only; the normal app always follows the system appearance.
//! - Phase 0 diagnostics (original workload, old `view::KCodeView`,
//!   not the POC UI): `--benchmark`, `--benchmark-offscreen`,
//!   `--live-smoke`, and `--synthetic`/`--phase0` keep their original
//!   behavior exactly.

use gpui::{
    actions, px, size, App, AppContext, Bounds, KeyBinding, WindowAppearance, WindowBounds,
    WindowOptions,
};
use kcode_gpui_spike::live::{LiveConfig, LiveHandle};
use kcode_gpui_spike::model::synthetic_workspace;
use kcode_gpui_spike::poc::smoke::{
    demo_smoke_home, live_smoke_guard_from, verify_live_smoke_runtime, LiveSmokeGuard,
};
use kcode_gpui_spike::poc::PocRoot;
use kcode_gpui_spike::view::KCodeView;
use std::io::Write as _;
use std::path::PathBuf;
use std::time::Duration;

actions!(kcode_gpui_spike, [Quit]);

fn flush() {
    let _ = std::io::stdout().flush();
}

fn print_help() {
    println!(
        "usage: kcode-gpui-spike [flags]\n\n\
         POC UI (default):\n\
         \x20 (no flags)          connect panel first, then the chat shell.\n\
         \x20                        Demo is explicit in the panel (offline).\n\
         \x20 --poc-smoke           synthetic offline smoke of the new root:\n\
         \x20                        temp kcode-gpui-spike- home, transcript\n\
         \x20                        layout proof at startup, real Window::draw\n\
         \x20                        frames through Connect->Demo, sidebar\n\
         \x20                        select/new, composer and transcript;\n\
         \x20                        exits PASS/FAIL. No network, no real home.\n\
         \x20 --poc-live-smoke      new root against a disposable harness\n\
         \x20                        server only. Requires HOME to be the\n\
         \x20                        harness kcode-gpui-spike- temp home plus\n\
         \x20                        SPIKE_ORIGIN, SPIKE_GRANT, SPIKE_THREAD_ID.\n\
         \x20                        Refuses a real home or an origin mismatch.\n\
         \x20 --poc-click-smoke     real-mouse sidebar switch proof against\n\
         \x20                        the same guarded harness (also requires\n\
         \x20                        SPIKE_THREAD_ID_B). Optional --dark or\n\
         \x20                        --light forces appearance for this run\n\
         \x20                        only; never a global setting.\n\n\
         Phase 0 diagnostics (original workload, old spike window — not\n\
         the POC UI):\n\
         \x20 --benchmark           synthetic paint benchmark, prints p50/p95\n\
         \x20                        and anchor drift, then exits.\n\
         \x20 --benchmark-offscreen same ops, explicit Window::draw frames.\n\
         \x20 --live-smoke          old live window via SPIKE_ORIGIN /\n\
         \x20                        SPIKE_ENVIRONMENT_ID / SPIKE_GRANT\n\
         \x20                        (optional SPIKE_THREAD_ID, SPIKE_PROJECT_ID,\n\
         \x20                        SPIKE_CWD); exits PASS/FAIL on real data.\n\
         \x20 --synthetic/--phase0  original synthetic 10k-row window."
    );
}

/// Fail-fast guard for `--poc-live-smoke` / `--poc-click-smoke`. No
/// fallback: any refused guard exits nonzero before a session or
/// window exists.
fn require_live_smoke_guard(label: &str) -> LiveSmokeGuard {
    let guard = match live_smoke_guard_from(|key| std::env::var(key).ok()) {
        Ok(guard) => guard,
        Err(reason) => {
            println!("{label}: FAIL guard: {reason}");
            flush();
            std::process::exit(2);
        }
    };
    // Before any pairing: SPIKE_ORIGIN must be loopback http and must
    // equal the origin/port in the temp home's runtime file. A real
    // home's runtime file is never read — the guard already proved
    // HOME is the harness temp home (basename-checked).
    if let Err(reason) = verify_live_smoke_runtime(&guard.home, &guard.origin) {
        println!("{label}: FAIL guard: {reason}");
        flush();
        std::process::exit(2);
    }
    guard
}

/// Second harness thread for `--poc-click-smoke`. Both ids are
/// colon-containing and distinct by harness construction; anything
/// else is a wrong-env refusal, never a fallback to one thread.
fn require_click_thread_b(thread_a: &str) -> String {
    let fail = |reason: &str| -> ! {
        println!("poc-click-smoke: FAIL guard: {reason}");
        flush();
        std::process::exit(2);
    };
    let thread_b = match std::env::var("SPIKE_THREAD_ID_B") {
        Ok(v) if !v.trim().is_empty() => v,
        _ => fail("SPIKE_THREAD_ID_B is unset or empty"),
    };
    if !thread_a.contains(':') || !thread_b.contains(':') {
        fail("SPIKE_THREAD_ID and SPIKE_THREAD_ID_B must be colon-containing ids");
    }
    if thread_a == thread_b {
        fail("SPIKE_THREAD_ID and SPIKE_THREAD_ID_B must be distinct");
    }
    thread_b
}

fn poc_smoke_home() -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let uniquifier = nanos ^ (std::process::id() as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    let home = demo_smoke_home(
        std::env::var("HOME").ok().as_deref(),
        &std::env::temp_dir(),
        uniquifier,
    );
    let _ = std::fs::create_dir_all(&home);
    home
}

fn normal_home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PocMode {
    Normal,
    Demo,
    Live,
    Click,
}

/// Guarded `--poc-click-smoke` parameters (grant is never printed).
#[derive(Clone)]
struct ClickParams {
    grant: String,
    id_a: String,
    id_b: String,
    origin: String,
    forced_dark: Option<bool>,
}

/// New POC UI. `PocMode::Normal` is the interactive app (system
/// appearance, no forced theme); the smoke modes run their drawn-window
/// drivers and exit through the root's checks.
fn run_poc(
    home: PathBuf,
    mode: PocMode,
    live: Option<(String, String, String)>, // (grant, thread_id, origin)
    click: Option<ClickParams>,
    appearance: Option<WindowAppearance>,
) {
    kcode_gpui_spike::diagnostics::init(&home);
    // Watchdog backstop, independent of GPUI callbacks (locked screens
    // still get explicit draws from the driver, so this is only a guard
    // against a wedged step machine).
    if mode != PocMode::Normal {
        let (label, secs) = match mode {
            PocMode::Demo => ("poc-smoke", 45u64),
            PocMode::Live => ("poc-live-smoke", 60u64),
            PocMode::Click => ("poc-click-smoke", 90u64),
            PocMode::Normal => unreachable!("normal mode has no watchdog"),
        };
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(secs));
            println!("{label}: FAIL watchdog timeout");
            flush();
            std::process::exit(2);
        });
    }

    gpui_platform::application().run(move |cx: &mut App| {
        // Appearance is forced only for a guarded click run that asked
        // for it (`--dark`/`--light`); the normal app and the other
        // smokes follow the system appearance.
        if let Some(appearance) = appearance {
            cx.set_window_appearance(Some(appearance));
        }
        // No Cmd-Q binding here: chrome::install owns it (QuitApp).
        kcode_gpui_spike::chrome::install(cx);
        // Last window close quits the app; dropping the root drops the
        // Session, which stops work and closes its socket.
        std::mem::forget(cx.on_window_closed(|cx, _window_id| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        }));

        // Transcript layout proof, once at startup, on the AppKit main
        // thread, before any window exists. A failure is a smoke FAIL.
        if mode == PocMode::Demo {
            match kcode_gpui_spike::transcript::layout_proof() {
                // Non-secret measured summary (synthetic fixture stats).
                Ok(info) => println!("poc-smoke: layout_proof=ok {info}"),
                Err(e) => {
                    println!("poc-smoke: FAIL layout_proof: {e}");
                    flush();
                    std::process::exit(2);
                }
            }
        }

        let bounds = Bounds::centered(None, size(px(1240.0), px(820.0)), cx);
        let opening = cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                window_min_size: Some(size(px(820.0), px(560.0))),
                titlebar: Some(gpui::TitlebarOptions {
                    title: Some(
                        format!(
                            "KCode GPUI ({})",
                            option_env!("KCODE_GPUI_SHA").unwrap_or("dev")
                        )
                        .into(),
                    ),
                    ..Default::default()
                }),
                ..Default::default()
            },
            move |window, cx| cx.new(|cx| PocRoot::new(home, window, cx)),
        );
        cx.activate(true);

        cx.spawn(async move |cx| {
            let window = opening.await?;
            cx.update(|cx| {
                window.update(cx, |view, window, cx| match mode {
                    PocMode::Demo => view.enable_poc_smoke(),
                    PocMode::Live => {
                        let (grant, thread_id, origin) = live.clone().expect("live smoke params");
                        view.enable_poc_live_smoke(grant, thread_id, origin, cx);
                    }
                    PocMode::Click => {
                        let params = click.clone().expect("click smoke params");
                        view.enable_poc_click_smoke(
                            params.grant,
                            params.id_a,
                            params.id_b,
                            params.origin,
                            params.forced_dark,
                            cx,
                        );
                        if let Some(number) =
                            kcode_gpui_spike::poc::clicks::ns_window_number(window)
                        {
                            println!("poc-click-smoke: window_number={number}");
                            flush();
                        }
                    }
                    PocMode::Normal => view.on_activate(window, cx),
                })
            })
            .ok();
            if mode == PocMode::Click {
                // Click driver: prepare inside a view update, then
                // deliver with no borrow held (hit-test + AppKit
                // postEvent into the real platform event loop), draw
                // one real frame, and verify — all on GPUI's
                // foreground/main executor task.
                let executor = cx.background_executor().clone();
                let driver_window = window;
                cx.spawn(async move |cx| loop {
                    executor.timer(Duration::from_millis(2)).await;
                    let pending = match cx.update(|cx| {
                        driver_window.update(cx, |view, window, cx| view.poc_click_pre(window, cx))
                    }) {
                        Ok(pending) => pending,
                        Err(_) => break,
                    };
                    if let Some(pending) = &pending {
                        kcode_gpui_spike::poc::clicks::deliver_pending_click(pending);
                    }
                    let any_handle: gpui::AnyWindowHandle = driver_window.into();
                    let draw_ok = cx.update(|cx| {
                        any_handle.update(cx, |_view, window, cx| {
                            PocRoot::draw_window(window, cx);
                        })
                    });
                    if draw_ok.is_err() {
                        break;
                    }
                    executor.timer(Duration::from_millis(2)).await;
                    let done = cx
                        .update(|cx| {
                            driver_window.update(cx, |view, _window, _cx| view.poc_click_post())
                        })
                        .ok()
                        .unwrap_or(true);
                    if done {
                        break;
                    }
                })
                .detach();
            } else if mode != PocMode::Normal {
                // Drawn-window driver: step the root, draw one real
                // frame via the erased handle (no root borrow held),
                // then verify — the Phase 0 locked-screen pattern.
                let executor = cx.background_executor().clone();
                let driver_window = window;
                cx.spawn(async move |cx| loop {
                    executor.timer(Duration::from_millis(2)).await;
                    let pre_ok = cx.update(|cx| {
                        driver_window.update(cx, |view, window, cx| {
                            view.poc_smoke_pre(window, cx);
                        })
                    });
                    if pre_ok.is_err() {
                        break;
                    }
                    let any_handle: gpui::AnyWindowHandle = driver_window.into();
                    let draw_ok = cx.update(|cx| {
                        any_handle.update(cx, |_view, window, cx| {
                            PocRoot::draw_window(window, cx);
                        })
                    });
                    if draw_ok.is_err() {
                        break;
                    }
                    executor.timer(Duration::from_millis(2)).await;
                    let done = cx
                        .update(|cx| {
                            driver_window.update(cx, |view, _window, cx| view.poc_smoke_post(cx))
                        })
                        .ok()
                        .unwrap_or(true);
                    if done {
                        break;
                    }
                })
                .detach();
            }
            anyhow::Ok(())
        })
        .detach();
    });
}

/// Original Phase 0 window and drivers, unchanged.
fn run_phase0(benchmark: bool, benchmark_offscreen: bool, live_smoke: bool, force_synthetic: bool) {
    // Benchmark modes are always synthetic: they must never pair or
    // touch a live service.
    let live_config = if benchmark || benchmark_offscreen || force_synthetic {
        None
    } else {
        LiveConfig::from_env()
    };

    // Out-of-band watchdog: display benchmarks depend on presented
    // frames, which never arrive while the screen is locked. This
    // thread is independent of GPUI callbacks and exits nonzero.
    if benchmark || benchmark_offscreen {
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_secs(90));
            println!(
                "kcode-gpui-spike benchmark TIMEOUT (watchdog: no completion in 90s; \
                 display frames may be paused, e.g. locked screen)"
            );
            flush();
            std::process::exit(2);
        });
    }
    if live_smoke && live_config.is_none() {
        println!(
            "live-smoke: FAIL missing SPIKE_ORIGIN/SPIKE_ENVIRONMENT_ID/SPIKE_GRANT \
             (no local default exists)"
        );
        std::process::exit(2);
    }
    let live_handle = live_config.clone().map(LiveHandle::spawn);

    let (workspace, long_thread) = if live_handle.is_some() {
        // Shell/thread data arrives over RPC and replaces this empty set.
        (kcode_gpui_spike::model::Workspace::default(), None)
    } else {
        let (ws, long) = synthetic_workspace(10_000);
        (ws, Some(long))
    };
    let initial_thread_id = live_config
        .as_ref()
        .and_then(|c| c.initial_thread_id.clone());

    gpui_platform::application().run(move |cx: &mut App| {
        cx.bind_keys([KeyBinding::new("cmd-q", Quit, None)]);
        cx.on_action(|_: &Quit, cx| cx.quit());

        let bounds = Bounds::centered(None, size(px(1280.0), px(820.0)), cx);
        let opening = cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                titlebar: Some(gpui::TitlebarOptions {
                    title: Some("KCode GPUI".into()),
                    ..Default::default()
                }),
                ..Default::default()
            },
            move |_window, cx| {
                cx.new(|cx| {
                    KCodeView::new(workspace, initial_thread_id, long_thread, live_handle, cx)
                })
            },
        );
        cx.activate(true);

        cx.spawn(async move |cx| {
            let window = opening.await?;
            cx.update(|cx| {
                let typed_window = window;
                typed_window.update(cx, |view, window, cx| {
                    if live_smoke {
                        view.enable_live_smoke();
                    }
                    view.start_live_polling(cx, typed_window);
                    if !benchmark_offscreen {
                        view.focus_composer(window, cx);
                    }
                    if benchmark {
                        view.start_benchmark(window, cx);
                    } else if benchmark_offscreen {
                        view.start_benchmark_offscreen();
                        // Driver: outer window updates step the
                        // benchmark; each step draws explicitly.
                        let executor = cx.background_executor().clone();
                        let driver_window = typed_window;
                        cx.spawn(async move |_this, cx| {
                            loop {
                                executor.timer(Duration::from_millis(2)).await;
                                // Phase 1+3 borrow the view in their own
                                // updates; phase 2 draws with no view
                                // borrowed (GPUI frame-loop pattern).
                                let pre_ok = cx.update(|cx| {
                                    driver_window.update(cx, |view, window, cx| {
                                        view.bench_offscreen_pre(window, cx);
                                    })
                                });
                                if pre_ok.is_err() {
                                    break;
                                }
                                // Erased handle: borrows the window
                                // only, never the root view, so draw's
                                // own root render cannot reenter.
                                let any_handle: gpui::AnyWindowHandle = driver_window.into();
                                let draw_ok = cx.update(|cx| {
                                    any_handle.update(cx, |_view, window, cx| {
                                        KCodeView::draw_window(window, cx);
                                    })
                                });
                                if draw_ok.is_err() {
                                    break;
                                }
                                // Sample end = draw completion, stamped
                                // now, before the verification yield.
                                let draw_ended = std::time::Instant::now();
                                // Yield so the composer's listener task
                                // can consume AppKit messages (text
                                // changed / submit) before post verifies
                                // key arrival. Verification only; timing
                                // above is already frozen.
                                executor.timer(Duration::from_millis(2)).await;
                                let done = cx
                                    .update(|cx| {
                                        driver_window.update(cx, |view, _window, cx| {
                                            view.bench_offscreen_post(cx, draw_ended)
                                        })
                                    })
                                    .ok()
                                    .unwrap_or(true);
                                if done {
                                    break;
                                }
                            }
                        })
                        .detach();
                    }
                })
            })
            .ok();
            anyhow::Ok(())
        })
        .detach();
    });
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let has = |flag: &str| args.iter().any(|a| a == flag);
    if has("--help") || has("-h") {
        print_help();
        return;
    }
    let poc_live_smoke = has("--poc-live-smoke");
    let poc_click_smoke = has("--poc-click-smoke");
    let poc_smoke = has("--poc-smoke");
    let click_dark = has("--dark");
    let click_light = has("--light");
    let benchmark = has("--benchmark");
    let benchmark_offscreen = has("--benchmark-offscreen");
    let live_smoke = has("--live-smoke");
    let synthetic = has("--synthetic") || has("--phase0");

    // Appearance forcing exists only inside the guarded click run:
    // never a global/normal-app setting, never both at once.
    if (click_dark || click_light) && !poc_click_smoke {
        println!("poc-click-smoke: FAIL guard: --dark/--light require --poc-click-smoke");
        flush();
        std::process::exit(2);
    }
    if poc_click_smoke && click_dark && click_light {
        println!("poc-click-smoke: FAIL guard: pass only one of --dark/--light");
        flush();
        std::process::exit(2);
    }
    let click_appearance = if click_dark {
        Some(WindowAppearance::Dark)
    } else if click_light {
        Some(WindowAppearance::Light)
    } else {
        None
    };
    let click_forced_dark = if click_dark {
        Some(true)
    } else if click_light {
        Some(false)
    } else {
        None
    };

    if poc_click_smoke {
        let guard = require_live_smoke_guard("poc-click-smoke");
        let thread_b = require_click_thread_b(&guard.thread_id);
        run_poc(
            guard.home,
            PocMode::Click,
            None,
            Some(ClickParams {
                grant: guard.grant,
                id_a: guard.thread_id,
                id_b: thread_b,
                origin: guard.origin,
                forced_dark: click_forced_dark,
            }),
            click_appearance,
        );
        return;
    }
    if poc_live_smoke {
        let guard = require_live_smoke_guard("poc-live-smoke");
        run_poc(
            guard.home,
            PocMode::Live,
            Some((guard.grant, guard.thread_id, guard.origin)),
            None,
            None,
        );
        return;
    }
    if poc_smoke {
        run_poc(poc_smoke_home(), PocMode::Demo, None, None, None);
        return;
    }
    if benchmark || benchmark_offscreen || live_smoke || synthetic {
        run_phase0(benchmark, benchmark_offscreen, live_smoke, synthetic);
        return;
    }
    run_poc(normal_home(), PocMode::Normal, None, None, None);
}

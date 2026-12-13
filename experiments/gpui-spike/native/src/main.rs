//! Binary entry point: `kcode-gpui-spike`.
//!
//! Modes:
//! - default: synthetic workspace (10k-row long thread). No network.
//! - live: when `SPIKE_ORIGIN`, `SPIKE_ENVIRONMENT_ID`, and `SPIKE_GRANT`
//!   are all set, pair through `kcode-rpc` (plus optional `SPIKE_THREAD_ID`,
//!   `SPIKE_PROJECT_ID`, `SPIKE_CWD`). There is no local-service default.
//! - `--benchmark`: synthetic workspace plus the bounded automated GPUI
//!   paint benchmark; prints the report and quits. Never pairs.

use gpui::{App, AppContext, Bounds, KeyBinding, WindowBounds, WindowOptions, actions, px, size};
use kcode_gpui_spike::live::{LiveConfig, LiveHandle};
use kcode_gpui_spike::model::synthetic_workspace;
use kcode_gpui_spike::view::KCodeView;

actions!(kcode_gpui_spike, [Quit]);

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let benchmark = args.iter().any(|a| a == "--benchmark");
    let benchmark_offscreen = args.iter().any(|a| a == "--benchmark-offscreen");
    let live_smoke = args.iter().any(|a| a == "--live-smoke");
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!(
            "usage: kcode-gpui-spike [--benchmark | --live-smoke]\n\n\
             default: synthetic 10k-row workspace, no network.\n\
             live: set SPIKE_ORIGIN, SPIKE_ENVIRONMENT_ID, SPIKE_GRANT \
             (optional: SPIKE_THREAD_ID, SPIKE_PROJECT_ID, SPIKE_CWD).\n\
             --benchmark: automated paint benchmark on the synthetic \
             workspace (100 thread switches, prepends, resizes, real \
             keyDown inputs), prints p50/p95 and anchor drift, then exits \
             (nonzero on failure). Requires presented display frames; \
             a 90s watchdog exits nonzero if none arrive (e.g. locked \
             screen).\n\
             --benchmark-offscreen: same ops, but each step draws one \
             frame explicitly via Window::draw from outer window \
             updates; samples are CPU layout/paint only, labelled \
             offscreen-CPU-draw, never display latency.\n\
             --live-smoke: live only; exits PASS after an observed live \
             project/thread/message is rendered (evidence on stdout), \
             FAIL after a 30s timeout. Requires the SPIKE_* env above."
        );
        return;
    }

    // Benchmark modes are always synthetic: they must never pair or
    // touch a live service.
    let live_config = if benchmark || benchmark_offscreen {
        None
    } else {
        LiveConfig::from_env()
    };

    // Out-of-band watchdog: display benchmarks depend on presented
    // frames, which never arrive while the screen is locked. This
    // thread is independent of GPUI callbacks and exits nonzero.
    if benchmark || benchmark_offscreen {
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_secs(90));
            println!(
                "kcode-gpui-spike benchmark TIMEOUT (watchdog: no completion in 90s; \
                 display frames may be paused, e.g. locked screen)"
            );
            use std::io::Write;
            let _ = std::io::stdout().flush();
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
    let live_handle = live_config
        .clone()
        .map(LiveHandle::spawn);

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
                    KCodeView::new(
                        workspace,
                        initial_thread_id,
                        long_thread,
                        live_handle,
                        cx,
                    )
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
                                executor
                                    .timer(std::time::Duration::from_millis(2))
                                    .await;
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
                                executor
                                    .timer(std::time::Duration::from_millis(2))
                                    .await;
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

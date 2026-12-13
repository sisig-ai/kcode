# KCode GPUI macOS spike — native crate

Disposable spike host. It renders a project/thread sidebar and a virtualized chat timeline in a GPUI window, embeds the sibling `../composer` crate, and can talk to a live KCode environment through the sibling `../rpc` crate via the disposable harness in `../service`.

## Prerequisites

- macOS with Xcode Command Line Tools available: `xcode-select -p`
- Rust 1.100.0 toolchain: `cargo +1.100.0 --version`
- Node >= 22, for the live harness only.

## Fresh-checkout setup

From the repo root:

```sh
cd experiments/gpui-spike
cargo +1.100.0 info zed-font-kit@0.3.0
sh apple/prepare.sh
python3 audit/audit.py --strict-full
```

`cargo info` populates the local cargo cache that `prepare.sh` needs. Run `sh apple/prepare.sh` before the audit or any build: this crate patches `zed-font-kit` to the local `apple/font-kit` copy that prepare creates (see `../apple/README.md`).

## Build

From `experiments/gpui-spike/native`:

```sh
export CARGO_TARGET_DIR="$PWD/target"
cargo +1.100.0 build --locked --bins
cargo +1.100.0 test --locked
cargo +1.100.0 clippy --locked --all-targets
sh scripts/build-app.sh --release
open "dist/KCode GPUI.app"
```

All builds are pinned with `--locked`. `build-app.sh --release` writes an ad-hoc-signed `dist/KCode GPUI.app` (local spike only; no Developer ID signing or notarization).

## Run: synthetic, visible vs offscreen

From `experiments/gpui-spike/native` (no network, no pairing):

```sh
./target/debug/kcode-gpui-spike                  # interactive synthetic window
./target/debug/kcode-gpui-spike --benchmark      # visible/display-driven, bounded, exits
./target/debug/kcode-gpui-spike --benchmark-offscreen
```

- Visible `--benchmark` depends on presented display frames. It prints a report and exits nonzero on timeout, missing anchors, or failed dispatches; on a locked screen with no presented frames it times out — use offscreen there.
- `--benchmark-offscreen` runs the same ops but draws each frame explicitly. Its samples are CPU layout/paint only (labelled `offscreen-CPU-draw`), not display latency, and imply no present or GPU completion.

## Live runs (disposable harness only)

Prebuild the bins first (Build section above: `cargo +1.100.0 build --locked --bins` from `native/`). Then, from `experiments/gpui-spike`:

```sh
node service/run.ts exec native/target/debug/kcode-gpui-spike --live-smoke
node service/run.ts exec native/target/debug/live-contract --live-contract
```

The harness creates a fresh disposable home, server, and pairing credential per run under the OS temp directory, injects what the child needs into its environment, and redacts streamed output. Do not set credentials in your shell and do not run the live binaries against a real KCode home (`~/.kcode/userdata`); live runs use disposable test homes only.

- `--live-smoke` exits PASS only after an observed live project, thread, and message have been rendered (output shows ids, role, text length, and rendered rows — never message text); FAIL after 30s.
- `--live-contract` drives the `LiveHandle` path directly: shell/thread subscriptions, a devReplay gate, one send observed in the timeline, then a cancel accepted only when the server reports the run interrupted/cancelled, with prior messages held. Observed: LiveHandle devReplay send + interrupt, retaining the 2 earlier messages.

## Implementation notes

- Sidebar and chat are virtualized lists. Chat flattens markdown into fixed-height line rows, re-flattens only the last message on streaming deltas, and re-anchors scroll by message identity + intra-message row offset on prepend and resize.
- The real `kcode-composer` view is embedded: Send appends the user message and starts the stream (live or synthetic); Cancel stops it / sends interrupt.
- Live path: a Tokio actor owns the `kcode-rpc` client (pair/call/subscribe/interrupt); GPUI polls a bounded event queue.

## Dependencies and audit

- `gpui = "=0.3.0"` and `gpui_platform = "=0.3.0"`, both `default-features = false`; `gpui_platform` enables `runtime_shaders` and `font-kit` (without `font-kit`, macOS text renders through a no-op text system).
- `pulldown-cmark = "=0.13.0"`, plus `kcode-composer` and `kcode-rpc` by path.
- `[patch.crates-io] zed-font-kit` points at `../apple/font-kit`, the prepared local copy (see `../apple/README.md`).
- License gate: `python3 audit/audit.py --strict-full` from `experiments/gpui-spike`, after prepare (see `../audit/README.md`).

## Limits

- Display input is unverified by offscreen mode: explicit offscreen draws do not verify presented-frame rendering or physical display input. Visible mode requires presented frames and times out without them.
- Wrapping is estimated: line rows use a character budget derived from viewport width, not shaped text measurement, so wide/CJK glyphs may wrap or clip differently than a shaped wrap.
- No production reconnect: when a live stream ends, the failure is surfaced to the view; there is no production reconnect, backoff, or resubscribe.
- Live decoding is tolerant extraction of the fields the spike renders, not a full mirror of the orchestration schemas.
- Spike only: ad-hoc-signed bundle, disposable test data, no production guarantees.

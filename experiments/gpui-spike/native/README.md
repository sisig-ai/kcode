# KCode GPUI macOS spike — native crate

Disposable spike host for a GPUI macOS client. With no flags it opens the POC UI: it first tries one automatic resume from a saved session (`session.json`, below), and otherwise shows the Connect choice screen, then the chat shell. Demo runs only after an explicit Demo click in that panel (offline). The original Phase 0 window and its diagnostics stay behind explicit flags (below); they are not the POC UI.

## Prerequisites

- macOS with Xcode Command Line Tools available: `xcode-select -p`
- Rust 1.100.0 toolchain: `cargo +1.100.0 --version`
- Node >= 22, for the live harness only.

## Fresh-checkout prep

From the repo root:

```sh
cd experiments/gpui-spike
cargo +1.100.0 info zed-font-kit@0.3.0
sh apple/prepare.sh
python3 audit/audit.py --strict-full
```

`cargo info` populates the local cargo cache that `prepare.sh` needs. Run `sh apple/prepare.sh` before the audit or any build: this crate patches `zed-font-kit` to the local `apple/font-kit` copy that prepare creates (see `../apple/README.md`). The audit command above is the strict license gate.

## Build and test

From `experiments/gpui-spike/native`:

```sh
export CARGO_TARGET_DIR="$PWD/target"
cargo +1.100.0 build --locked --bins
cargo +1.100.0 test --locked
cargo +1.100.0 clippy --locked --all-targets -- -D warnings
```

All builds are pinned with `--locked`.

## Package the POC

From `experiments/gpui-spike/native` (arm64 host):

```sh
sh scripts/package-poc.sh
open "dist/KCode GPUI.app"
```

`package-poc.sh` runs the release build (`build-app.sh --release`: Rust 1.100.0, `--locked --bin kcode-gpui-spike`, `MACOSX_DEPLOYMENT_TARGET=14.0`, remapped paths, ad-hoc signing, `verify-app.sh`), then writes `dist/KCode-GPUI-POC-arm64.zip` plus its `.sha256` sidecar and unzip-verifies the bundle in a disposable temp path with spaces. Ad-hoc signed, macOS 14.0 minimum; no Developer ID signing or notarization. User deployment steps and verification evidence are in the Suite guide.

## Run the POC (default)

From `experiments/gpui-spike/native`:

```sh
./target/debug/kcode-gpui-spike
```

On a normal launch the app first makes one automatic resume attempt from the saved session. If `session.json` exists (below), it reconnects that server without asking for a pairing code; a local server restarted on a new port is rediscovered only within the same environment, and a different environment is refused. With no saved session, or after a failed resume, it shows the Connect choice screen: pick Demo for the offline demo, or connect explicitly to a server. Demo is never entered silently.

### Saved credentials

Both credential files live in the app directory `~/Library/Application Support/KCode GPUI/` (directory mode `0700`, file mode `0600`):

- `session.json`: the endpoint plus the bearer token from the last successful pairing. This is what startup auto-resume uses.
- `pairing.json`: remembered permanent pairing codes, one entry per server (environment id + origin). An entry is stored only after a pairing fully succeeds (descriptor check, code exchange, and socket connect) and only for a reusable permanent code in canonical form. One-time codes pair normally but are never saved, a code that fails to pair is never saved, and entries for other servers are preserved.

A pairing code otherwise stays transient: it lives only in the secure field and a short-lived in-memory mirror, is cleared on submit or mode switch, and never appears in diagnostics, Debug output, errors, or logs.

On resume the saved bearer is tried first. Only if the server rejects that bearer with a 401 does the app make exactly one OAuth exchange using a remembered permanent code for the same environment and origin (a loopback server that moved ports on the same host and scheme still matches). It never exchanges twice, and other failures — offline, 403, 5xx, protocol or descriptor errors — never trigger an exchange and never remove a remembered code. A successful exchange saves the fresh token to `session.json`; if the remembered code itself is rejected, only that entry is removed.

If the saved bearer is rejected and no permanent code was previously remembered for that server, there is nothing to exchange: enter the permanent code once in the Connect panel. That successful pairing then remembers it for later resumes. To get back to pairing, use Disconnect (switch server) rather than Forget, so the saved session and remembered codes for other servers survive:

- **Disconnect** (chat header; switch server): drops the connection and clears per-server state, but keeps `session.json` and `pairing.json`. A later Resume, or the next startup auto-resume, reconnects the saved server.
- **Forget this server** (Connect panel, shown only when a server is saved): deletes both `session.json` and `pairing.json` — all remembered codes, for every server. Nothing resumes automatically after Forget until you pair again.

- Live mode is not read-only for the primary server: it intentionally creates server sessions and changes conversations. Linked-environment threads are the exception (below).
- Local discovery only reads `~/.kcode/userdata/server-runtime.json` as a hint (read-only; discovery does not change that file) and never pairs by itself.
- Quitting the app never manages the server: quit does not start, stop, or otherwise manage it.

### Sidebar and transcript

- Suites are real and nested. A dedicated Suites section lists each active suite with its coordinator thread row (which opens that thread) and a disclosure toggle. Members nest under the coordinator and hide when the suite is collapsed; members on offline or unknown linked environments stay listed. Archived suites are not shown.
- The Maestro section is always present, settled threads included, even when Show settled is off elsewhere in the sidebar.
- Settled leaves are hidden by default. Settled suite members (and settled threads generally) appear only with Show settled on, when selected, or while working. Settlement follows the server's settled override, not its timestamp.
- Linked-environment threads are read-only here: they open and render, but sends and cancels are refused locally with a notice and never reach the wire.
- Opening a thread lands on the latest message. While you are at the bottom, new content stays pinned to it; once you scroll up manually, the viewport stays put (Jump to latest returns), and loading older messages preserves both your scroll anchor and the history already loaded.

## Disposable POC proofs

From `experiments/gpui-spike`, after `cargo +1.100.0 build --locked --bins`:

```sh
node service/run.ts poc native/target/debug/poc-contract
node service/run.ts exec native/target/debug/kcode-gpui-spike --poc-live-smoke
node service/run.ts exec native/target/debug/poc-contract --poc-live-smoke
```

```sh
d=$(mktemp -d "${TMPDIR:-/tmp}/kcode-gpui-spike-smoke.XXXXXX")
env -i HOME="$d" TMPDIR="$d" PATH=/usr/bin:/bin native/target/debug/kcode-gpui-spike --poc-smoke
```

Opt-in cargo integration test, from `experiments/gpui-spike/native`:

```sh
cargo +1.100.0 test --locked --test poc_smoke -- --ignored
```

- `poc .../poc-contract`: fresh disposable server plus an oracle session in the harness; the binary drives the public Session API (`SPIKE_POC_REPLAY=1`, grants only in env). The harness never builds.
- `exec .../kcode-gpui-spike --poc-live-smoke`: the POC UI against the disposable harness server only. It refuses a real home or an origin mismatch before pairing.
- `exec .../poc-contract --poc-live-smoke`: the standalone session-contract mode (no harness checkpoints).
- `env -i ... --poc-smoke`: offline synthetic demo smoke in an isolated temp home; no network, no real home; exits PASS/FAIL.
- Opt-in `poc_smoke` integration test (ignored by default): launches the built binary with `--poc-smoke` as a child, so the AppKit views are created on the child's main thread, never on a libtest worker. It uses `env_clear` (no credentials) with a fresh `kcode-gpui-spike-...` HOME under the system temp directory and an isolated TMPDIR under that root, and removes only its own temp root. It passes only on exit 0 plus `layout_proof=ok` (`fonts=ok`, `hit=ok`), `connect_drawn=true`, `draft_preserved=true`, and `mode=demo`. It starts no external server and opens no other app; the direct `--poc-smoke` run above stays the underlying smoke.

The harness (`../service/run.ts`) creates a fresh disposable home, server, and pairing credential per run under the OS temp directory, injects what the child needs into a sanitized environment, redacts streamed output, and removes the temp root on exit. Do not point these commands at a real KCode home (`~/.kcode/userdata`); disposable homes only.

## Phase 0 diagnostics (old window, not the POC UI)

From `experiments/gpui-spike/native` (no network, no pairing):

```sh
./target/debug/kcode-gpui-spike --benchmark
./target/debug/kcode-gpui-spike --benchmark-offscreen
./target/debug/kcode-gpui-spike --synthetic
```

- Visible `--benchmark` depends on presented display frames. It prints a report and exits nonzero on timeout, missing anchors, or failed dispatches; on a locked screen with no presented frames it times out — use offscreen there.
- `--benchmark-offscreen` runs the same ops but draws each frame explicitly. Its samples are CPU layout/paint only (labelled `offscreen-CPU-draw`), not display latency, and imply no present or GPU completion.

Old live diagnostics, from `experiments/gpui-spike` (disposable harness only, after the build above):

```sh
node service/run.ts exec native/target/debug/kcode-gpui-spike --live-smoke
node service/run.ts exec native/target/debug/live-contract --live-contract
```

- `--live-smoke` (old window) exits PASS only after an observed live project, thread, and message have been rendered.
- `--live-contract` drives the `LiveHandle` path directly: shell/thread subscriptions, a devReplay gate, one send observed in the timeline, then a cancel accepted only when the server reports the run interrupted/cancelled, with prior messages held.

## Dependencies

- `gpui = "=0.3.0"` and `gpui_platform = "=0.3.0"`, both `default-features = false`; `gpui_platform` enables `runtime_shaders` and `font-kit` (without `font-kit`, macOS text renders through a no-op text system).
- `pulldown-cmark = "=0.13.0"`, plus `kcode-composer` and `kcode-rpc` by path.
- `[patch.crates-io] zed-font-kit` points at `../apple/font-kit`, the prepared local copy (see `../apple/README.md`).
- License gate: `python3 audit/audit.py --strict-full` from `experiments/gpui-spike`, after prepare (see `../audit/README.md`).

## Limits

- Explicit offscreen draws do not verify presented-frame rendering or physical display input. Visible mode requires presented frames and times out without them.
- Phase 0 diagnostics only: wrapping is estimated there — line rows use a character budget derived from viewport width, not shaped text measurement, so wide/CJK glyphs may wrap or clip differently than a shaped wrap. The new POC transcript is backed by a real `NSTextView`, so TextKit does shaping and wrapping there.
- Phase 0 live path has no production reconnect: when a live stream ends, the failure is surfaced to the view; there is no production reconnect, backoff, or resubscribe.
- Live decoding is tolerant extraction of the fields the spike renders, not a full mirror of the orchestration schemas.
- Spike only: ad-hoc-signed bundle, disposable test data, no production guarantees.

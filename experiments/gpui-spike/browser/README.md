# Gate 5 browser spike

Isolated Rust 1.100.0 crate (`experiments/gpui-spike/browser/`) with two
binaries. It depends on the sibling `../rpc` crate (`kcode-rpc`) only for
the live binary; the sandbox binary never reads credentials.

## Binaries

### `kcode-browser-sandbox` — real WKWebView, opaque sandbox

Direct `objc2-web-kit` (no wry/tao). Each probe window is a real
borderless `NSWindow` hosting a real `WKWebView` configured with a fresh
`WKWebsiteDataStore.nonPersistentDataStore()` (in-memory; `isPersistent`
observed `false`, store pointer distinct from `defaultDataStore`). The
KCode `html_render` fixture (`fixtures/html_render_fixture.html`, theme
CSS variables `--background`/`--foreground`/`--ring`, form, buttons) loads
via `loadHTMLString:baseURL:` with a `nil` base URL, giving an opaque
`null` origin. A top-level `WKWebView` has no iframe `sandbox` attribute,
so the boundary is enforced host-side, in layers:

- **Navigation gate (one shot).** The host arms the delegate immediately
  before the initial inline load and WebKit reports that load as an
  `about:blank` main-frame navigation (`last_nav_type=-1` / Other). The
  first main-frame decision consumes the arm; the delegate allows only
  that exact `about:blank` main-frame load and cancels everything else —
  subsequent main-frame navigations, subframes, new windows, form
  submissions, downloads (never `Download` policy), and unexpected URLs.
  Gate logic is the pure, unit-tested `navigation_gate` in `src/lib.rs`.
- **CSP.** The host injects a `<meta>` CSP as the first element in
  `<head>` of the fixture string (`apply_fixture_csp`): `default-src
  'none'` with only inline script/style allowed for the trusted fixture;
  network, file, data/blob loads, framing, objects, workers, manifests,
  form submission (`form-action 'none'`), and `<base>` retargeting are
  all denied.
- **WK content restrictions.** `WKPreferences` refuses script-opened
  windows and element fullscreen; `WKWebpagePreferences` enables lockdown
  mode (content JavaScript stays explicitly on for the trusted inline
  fixture); AirPlay media playback and known-host HTTPS upgrades are off;
  the user content controller registers no script message handlers (no
  privileged bridge — read back in-page as `none`) and no user scripts.
- **Content blocker.** A compiled `WKContentRuleList` (block
  `http`/`https`/`file`/`ws`/`wss`/`ftp` subresource loads; one rule per
  scheme because WebKit's parser rejects regex disjunctions) is added to
  every window's content controller.

Popups are refused by the script-open preference, the `WKUIDelegate`
`createWebViewWith...` nil return, and the navigation gate's new-window
cancellation. The binary reads only `SPIKE_CWD` (for the JSON report
artifact); it never reads `SPIKE_GRANT`, opens no existing profile, and
makes no network requests.

Observed run (macOS 27.2, Rust 1.100.0, exit 0, 16/16 checks; fresh temp
`HOME`/`TMPDIR`, no server):

| check                                | observed                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| navigation_finished                  | finished=1, failed=0, policy_allow=1 (the one armed `about:blank` main-frame load; last_nav_type=-1), all deny counters 0 at that point                                                                                                                                                                                                                             |
| nonpersistent_store                  | is_persistent=false, distinct_from_default=true, webview store persistent=false                                                                                                                                                                                                                                                                                     |
| opaque_origin                        | origin="null", href="about:blank", readyState="complete"                                                                                                                                                                                                                                                                                                            |
| storage_unavailable_on_opaque_origin | storage="throws:SecurityError", cookie=""                                                                                                                                                                                                                                                                                                                           |
| content_restrictions                 | CSP meta read back from the document equals the host policy; block_list present; bridge handlers "none"; user_scripts=0; javaScriptCanOpenWindowsAutomatically=false; elementFullscreenEnabled=false; allowsContentJavaScript=true; lockdownModeEnabled=true; allowsAirPlayForMediaPlayback=false; upgradeKnownHostsToHTTPS=false                                   |
| theme_initial_light                  | --background=rgb(255,255,255), html bg=rgb(255,255,255), color-scheme=light                                                                                                                                                                                                                                                                                         |
| theme_click_dark                     | --background=rgb(16,20,24), color-scheme=dark (after in-page button click)                                                                                                                                                                                                                                                                                          |
| theme_host_variables                 | --background=rgb(12,34,56) (after host replaced the `kcode-theme` sheet)                                                                                                                                                                                                                                                                                            |
| click_counter                        | count="2" after two clicks                                                                                                                                                                                                                                                                                                                                          |
| focus                                | activeElement="name"                                                                                                                                                                                                                                                                                                                                                |
| form_state                           | name=Ada, agree=true, choice=b (input/checkbox/select via dispatched events)                                                                                                                                                                                                                                                                                        |
| size_and_resize                      | 800x600→inner 800x600; resized 640x480→inner 640x480                                                                                                                                                                                                                                                                                                                |
| popup_refused                        | ui_create_requests=0 (the script-open preference stops `window.open` before the UI delegate), nav_policy_cancel_new_window=1 (the `target=_blank` link), window.open result=null, window count unchanged (2→2), main title unchanged                                                                                                                                |
| denied_navigation                    | delta_subsequent=2 (deny-link click + `location.href` assignment, both cancelled by the gate; last_url="https://example.com/changed"), subframe and form attempts stopped by CSP (violations=["form-action","frame-src"]; delegate deltas 0 because WebKit enforces CSP before the navigation decision for those classes), finished stays 1, title/origin unchanged |
| second_window_isolated               | loaded with policy_allow=1, is_persistent=false, origin="null", storage throws, cookie=""                                                                                                                                                                                                                                                                           |
| open_close_100                       | 100/100 successes (each policy_allow=1, opaque origin), total 5839 ms, max iteration 82 ms, 0 failures                                                                                                                                                                                                                                                              |

Full machine-readable report: stdout JSON, plus
`$SPIKE_CWD/browser-sandbox-report.json` when `SPIKE_CWD` is set.

### `kcode-browser-live` — real server Chromium tab over the preview stream

Reads `SPIKE_ORIGIN` (loopback-validated: `127.0.0.1`/`[::1]`/`localhost`
only), `SPIKE_ENVIRONMENT_ID`, `SPIKE_GRANT`, `SPIKE_THREAD_ID`,
`SPIKE_CWD` (plus optional `SPIKE_WS_TICKET`, `SPIKE_URL`,
`SPIKE_LIVE_SECS`). Flow:

1. `kcode_rpc::Client::pair(origin, environment_id, grant)`.
2. Status/open via rpc tags `preview.list` / `preview.open`
   (`{threadId, runtime:"server", reveal:false}`), reusing an existing
   server tab when one exists; a tab it opens is closed again at the end
   (`preview.close`), a pre-existing tab is never closed.
3. Media ticket for `/api/preview-stream/ws`: `SPIKE_WS_TICKET` if set,
   else the one tested HTTP mint, `POST /api/auth/websocket-ticket/media`
   with the paired bearer (`client.token()` / `client.http()` from
   `kcode-rpc`, response parsed by `extract_ticket`). Speculative
   rpc-call candidates and the bare-path fallback were removed; if the
   HTTP mint fails, the binary stops at stage `ticket` instead of guessing
   other mechanisms. The ticket is never printed; logs carry only the
   redacted stream path.
4. WebSocket to `/api/preview-stream/ws?threadId&tabId&wsTicket&maxWidth=1280&maxHeight=800`:
   every binary message is acked with `{"type":"ack"}` immediately
   (including the empty latency probe), JPEG frames are counted and
   marker-checked, `viewport`/`control`/`hostSetup`/other text events are
   tracked.
5. Takeover: sends `takeControl` when `control.canOperate` and the
   controller is not yet `you` (same gating as
   `packages/client-runtime/src/preview/serverBrowserStream.ts`), then,
   once controller is `you`, sends `resize` 960x600, `probe`, and
   mouse move/down/up input.
6. Capture: latest JPEG frame written verbatim to
   `$SPIKE_CWD/preview-capture.jpg`. Snapshot is the stream state
   (viewport + control + frame counts + capture) in the JSON output —
   there is no rpc snapshot op; MCP `preview_snapshot` is not reachable
   from this client.

Output is one JSON line; exit 0 only when frames flowed, acks cover every
binary message, and the capture was written. Credentials and tickets are
never logged (verified on the config/pair failure paths below).

## Commands (run by the lead)

From `experiments/gpui-spike/` in the kcode checkout. Build with the
pinned toolchain (`rust-toolchain.toml` selects 1.100.0):

```sh
cargo build --bins
cargo test
cargo clippy --all-targets
```

Sandbox verification (no server needed; opens real windows briefly).
Self-check with isolated temp `HOME`/`TMPDIR` so no real profile or
WebKit store is touched:

```sh
d=$(mktemp -d) && mkdir -p "$d/home" "$d/tmp" "$d/out"
env -i HOME="$d/home" TMPDIR="$d/tmp" SPIKE_CWD="$d/out" PATH=/usr/bin:/bin \
  ./browser/target/debug/kcode-browser-sandbox
# or via the lead harness:
node service/run.ts exec browser/target/debug/kcode-browser-sandbox
```

Live verification against a disposable loopback server (the harness
launches the server; this crate only connects to the origin it is given):

```sh
node service/run.ts exec browser/target/debug/kcode-browser-live
```

Builds used for the observed results above:
`CARGO_PROFILE_DEV_DEBUG=0 cargo build --bins` (the crate also sets
`[profile.dev] debug = 0`).

## Tests

`cargo test` — 10 unit tests for the pure helpers: loopback-origin
validation, stream URL encoding/redaction, ack payload exactness, JPEG
marker checks, input gating parity with the TS client, ticket extraction
(HTTP media mint response), tab picking (server-runtime preferred),
open/list/close payload shapes, CSP injection (meta first in `<head>`,
only inline script/style granted), and the one-shot navigation gate
(only the armed initial `about:blank` main-frame load is allowed).
Clippy is clean; `cargo build --locked --bins` succeeds.

## Dependencies and licenses

Direct: `kcode-rpc` (path, sibling), `objc2-web-kit 0.3.2`
(Zlib OR Apache-2.0 OR MIT), `objc2-app-kit`/`objc2-foundation` (same),
`objc2 0.6.5` (MIT), `block2 0.6.2` (MIT), `serde_json` / `serde`
(MIT OR Apache-2.0), `tokio` (MIT), `tokio-tungstenite 0.28` (MIT),
`futures-util` (MIT OR Apache-2.0).

Full graph audit (137 packages incl. `kcode-rpc`'s tree): every crate is
MIT/Apache-2.0/BSD/Zlib-permissive or carries a permissive branch of its
choice (`memchr` Unlicense-or-MIT, `ryu` BSL-1.0-or-MIT, `r-efi`
MIT/Apache/LGPL-choice — MIT branch). Unicode-3.0 crates appear only as
transitives of the `url`/`idna` stack (`icu_*`, `unicode-ident`, …). No
GPL/AGPL-only, MPL, or EPL crate is in the graph, and nothing from the Zed
application is used.

## Limitations

- The sandbox proof covers the **host-owned trusted fixture only**. It
  does not show that arbitrary HTML is safe in a top-level `WKWebView`:
  page script could still render misleading UI, consume unbounded
  CPU/memory, or attack WebKit itself. The layers proven here are
  navigation (one-shot gate), network/file/form/frame denial (CSP +
  content blocker), opaque origin/storage isolation, popup refusal, and
  the absence of a script-message bridge. Rendering untrusted HTML would
  need a separate design and threat model.
- For subframe and form loads, WebKit enforces the CSP before asking the
  navigation delegate, so those denials are observed as CSP
  `securitypolicyviolation`s (`frame-src`, `form-action`) with delegate
  deltas of 0; the delegate's subframe/form/download branches are covered
  by the pure `navigation_gate` unit tests, and same-frame subsequent
  navigations are delegate-cancelled in the live run (delta=2).
- The content-blocker layer is proven installed and present
  (`block_list_present`), not isolated: the CSP denies the same loads
  first in these probes. The compiled list is stored by WebKit under a
  fixed identifier (`kcode-gpui-sandbox-block-network-v2`) in the user's
  WebKit cache; the fresh-`HOME` self-check above keeps that in temp.
- Sandbox verification is macOS-only (WKWebView/AppKit); other platforms
  print an unsupported-stage JSON and exit 2.
- Form/click/focus probes dispatch in-page `click()`/events via
  `evaluateJavaScript` rather than synthesized hardware input; handlers,
  focus, and state transitions are real WebKit behavior, but trusted-event
  `isTrusted` paths are not exercised. Popup refusal is observed through
  the script-open preference plus the navigation gate (counts above; the
  UI delegate is now reached 0 times for `window.open`).
- The live binary was compile- and unit-verified here, plus its
  config/loopback/pair failure paths were run (clean stage errors, no
  credential echo). The full stream run against a real disposable server
  is lead-run via `node service/run.ts exec …/kcode-browser-live` (server
  launches are the delegate/lead's, per the spike contract); a fresh
  server may also answer `hostSetup` if its Chromium host lacks sandbox
  or libraries on that machine, which the binary reports as observed.
- Live input is deliberately minimal on a tab the binary opens or finds
  (takeover, resize, probe, mouse move/down/up on a blank page); it types
  no text and navigates nowhere else. `preview.open` requires the server
  browser host to be available in that disposable server.
- `windows_before/after` counts include AppKit's own auxiliary windows;
  the assertion that matters is before == after.

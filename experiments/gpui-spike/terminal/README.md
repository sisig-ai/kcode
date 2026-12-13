# Gate 4 — live `terminal.attach` test binary

Isolated crate (own `[workspace]`, own target dir). Drives **two
authenticated viewers** against one disposable loopback KCode server and
checks the `terminal.attach` contract end to end through an
`alacritty_terminal =0.26.0` model per viewer.

Depends on the sibling `../rpc` crate (`kcode-rpc`):
`Client::pair(origin, environment_id, grant).await?`,
`.call(tag, payload).await?`, `.subscribe(tag, payload).await?`,
`sub.next().await?`, `sub.interrupt().await?`.

## Run (lead owns the server)

```bash
cd experiments/gpui-spike/terminal
CARGO_PROFILE_DEV_DEBUG=0 cargo +1.100.0 build
SPIKE_ORIGIN=http://127.0.0.1:<port> \
SPIKE_ENVIRONMENT_ID=<id> \
SPIKE_GRANT=<pairing grant A> \
SPIKE_GRANT_B=<pairing grant B> \
SPIKE_THREAD_ID=<thread id> \
SPIKE_CWD=<fresh temp project dir> \
  target/debug/gate4-terminal
```

Expected: one `PASS <check>` line per phase on stderr, then
`ALL GATE 4 CHECKS PASSED`, exit 0. `note:` lines report the shell-ready
probe (see below). Any failure prints `FAIL <phase>: ...` plus one bounded
diagnostic line per viewer and exits 1. Grants are never printed; error
strings name variables, not values.

## Safety guards (checked before any network call)

- `SPIKE_ORIGIN` must be a bare loopback origin (`localhost`, `127.0.0.0/8`,
  or `[::1]`; explicit host only, no userinfo/query/path tricks). The
  `kcode-rpc` pair step additionally requires plain HTTP on `127.0.0.1`
  with a port.
- `SPIKE_CWD` must be an absolute, existing directory and must not resolve
  inside `~/.kcode` — the live install is never touched.
- `SPIKE_GRANT` and `SPIKE_GRANT_B` must differ (two real viewers).
- No shell is spawned by this binary. It writes one fixed-ASCII POSIX
  script (`.gate4-terminal-checks.sh`, compile-time content only) under
  `SPIKE_CWD` with `create_new`: a pre-existing file there fails the run
  before any phase and is never overwritten, truncated, or removed; only
  a file this run created is removed during cleanup. PTY input is only
  plain invocation lines (`sh ./.gate4-terminal-checks.sh <section>` plus
  CR) for fixed section literals; no environment value is interpolated
  into PTY input, and escape sequences are produced by `printf` octal
  escapes inside the script, never as raw ESC/BEL bytes to the line editor.

## Checks

| Phase                                 | What it proves                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env-validation`                      | loopback origin, distinct grants, temp cwd outside `~/.kcode`                                                                                                                                                                                                                                                                                                                                                                      |
| `pair-two-viewers`                    | both grants pair to the same environment                                                                                                                                                                                                                                                                                                                                                                                           |
| `attach-snapshot`                     | first `terminal.attach` snapshot reports status `running`, its own 80x24 grid, and the requested cwd                                                                                                                                                                                                                                                                                                                               |
| `shell-ready` (note line, not a PASS) | after the stream goes quiet, the script `ready` section prints its marker — proof the shell's line editor (zle/bash) is accepting input, retried up to 10 times; a `running` snapshot alone only means the process spawned, and short input typed before zle starts can be flushed (`terminal.write` only holds back over-long lines)                                                                                              |
| `input-echo-exactly-once`             | shell output marker occurs exactly once in raw output and as one exact grid line (the script prints it from a `%s` form and its contents are never echoed, so only real output matches)                                                                                                                                                                                                                                            |
| `color-and-wide-output`               | SGR-styled run detected cell-wise; CJK wide glyphs occupy 2 cells each                                                                                                                                                                                                                                                                                                                                                             |
| `fullscreen-alternate-screen`         | `?1049h` alt screen shows its marker; `?1049l` restores the main screen (styled line back, alt marker gone)                                                                                                                                                                                                                                                                                                                        |
| `resize-shared-min-grid`              | second viewer at 40x10 shrinks the shared PTY grid for both                                                                                                                                                                                                                                                                                                                                                                        |
| `resize-larger-viewer-cannot-grow`    | first viewer resizing to 100x30 changes nothing while the smaller viewer is attached                                                                                                                                                                                                                                                                                                                                               |
| `resize-owner-min-applies`            | smaller viewer resizing to 90x20 sets the shared grid to min(100,90)xmin(30,20)                                                                                                                                                                                                                                                                                                                                                    |
| `resize-detach-releases-grid`         | detaching the smaller viewer releases the grid to the remaining viewer's size                                                                                                                                                                                                                                                                                                                                                      |
| `resize-sole-viewer`                  | remaining viewer resizes freely                                                                                                                                                                                                                                                                                                                                                                                                    |
| `clipboard-osc52`                     | OSC 52 store from the shell reaches the model listener decoded (`GATE4OK`)                                                                                                                                                                                                                                                                                                                                                         |
| `mouse-modes-via-model`               | `?1000h`/`?1006h` set click+SGR mouse modes in the model; `...l` clears them                                                                                                                                                                                                                                                                                                                                                       |
| `resume-snapshot-matches-live`        | interrupt + `resume:true` reattach replays history into a fresh model with identical visible grid and cursor                                                                                                                                                                                                                                                                                                                       |
| `two-viewers-identical-grid`          | second viewer attaching mid-stream lands on the identical grid                                                                                                                                                                                                                                                                                                                                                                     |
| `scrollback-100k-bounded`             | one fixed `awk` program prints a begin marker, `SCROLL1`..`SCROLL100000`, and a done marker; each viewer's incremental tracker (armed just before the invocation, fed only later output) requires the begin marker first, every numbered line exactly once in order, then the done marker — missing, duplicate, or out-of-order lines fail at once; both models also stay at cap (1000) + visible rows with the final line present |
| `viewers-equal-after-flood`           | both models still render identical visible text                                                                                                                                                                                                                                                                                                                                                                                    |
| `sequence-monotonic`                  | no event sequence decreased on either viewer                                                                                                                                                                                                                                                                                                                                                                                       |
| `cleanup-close`                       | `terminal.close` with `deleteHistory` must succeed (a failed call fails the phase), both streams interrupted; the check script is removed only if this run created it                                                                                                                                                                                                                                                              |

Failure diagnostics: every timeout or failed assertion appends one
bounded line per viewer — event counts by type, snapshot process status
with pid/exit-code presence flags, model and snapshot dims, cursor,
alt-screen and mouse flags, clipboard match/total counts, last event
sequence, raw counts and exact-line/styled flags for each expected
marker, flood-tracker state (armed, begun, seen/expected counts, done,
first tracking error), the sanitized server error (if any), and the last
six non-empty visible screen lines (control characters replaced, each
truncated to 80 chars). No grants, tokens, environment values, or raw
stream bytes are printed. The flood phase additionally prints a `note:`
line with both viewers' accepted line counts once the begin marker
arrives, so a run that stalls mid-flood shows how far each viewer got;
the flood wait itself uses O(1) tracker-counter predicates and never
rescans retained raw output per event.

Model-level properties covered by unit tests (`cargo test`, 23 tests):
byte-split escape/UTF-8/OSC feeds equal whole feeds, wide-glyph cell
widths, alt-screen round trip, scrollback eviction, selection copy
(`Selection` + `selection_to_string`), mouse mode toggling and the SGR
mouse report encoder, OSC 52 decoding, origin/cwd guard tables, script
content/invocation purity (no raw ESC/BEL, printable-ASCII invocations
without markers, single fixed `awk` flood producer with begin/done
markers and no shell per-line loop), flood-tracker acceptance of the
full 100k sequence split across chunks plus missing/duplicate/early-done
failures, amortized `BoundedTail` trimming over many small pushes, and
diagnostic-line sanitization bounds.

## Build / test / lint

```bash
cd experiments/gpui-spike/terminal
CARGO_PROFILE_DEV_DEBUG=0 CARGO_TARGET_DIR=$PWD/target cargo +1.100.0 test --locked --offline
CARGO_PROFILE_DEV_DEBUG=0 CARGO_TARGET_DIR=$PWD/target cargo +1.100.0 clippy --locked --offline --all-targets -- -D warnings
CARGO_PROFILE_DEV_DEBUG=0 CARGO_TARGET_DIR=$PWD/target cargo +1.100.0 build
```

## Licenses

`cargo metadata` over the resolved graph (157 packages incl. `kcode-rpc`
transitives): every crate elects MIT / Apache-2.0 / BSD / Zlib /
Unicode-3.0. Notables: `alacritty_terminal` Apache-2.0; `unicode-width`
MIT OR Apache-2.0; the `icu_*`/`zerovec` family (via `kcode-rpc`'s
`reqwest` → `url` → `idna_adapter`) is Unicode-3.0; `r-efi` is
`MIT OR Apache-2.0 OR LGPL-2.1-or-later` and elects MIT (and is not
compiled for the macOS target). No GPL/AGPL/MPL/EPL crate, no Zed app
crates.

## Gaps (honest)

- **Not run live by the author.** The binary was unit-tested (23 tests),
  clippy-clean, and built against the real `../rpc` crate, and the
  generated script was verified byte-exact per section and by driving
  `zsh -f -i` in a local PTY (markers exactly once, printf escapes
  intact). The live phases still need the lead's disposable server
  (`service/run.ts`); no server was launched here. The first live run
  timed out at the echo marker because input was written before the
  shell's line editor was ready; the `shell-ready` probe above is the
  fix. A later debug-profile live run passed everything through
  `two-viewers-identical-grid` but hung in the flood phase until the
  240s deadline (the wait rescanned the retained raw buffer for the
  final marker after every event, and the script's shell loop wrote one
  echo per line); a release-profile run passed flood and grid equality
  with about 60k events. The flood fix above — single `awk` producer,
  per-viewer incremental trackers with begin/count evidence, amortized
  raw-tail trimming, and a checked `terminal.close` — is unit-tested
  offline only and still needs a live run. If a live run still fails,
  the appended diagnostics name the exact marker counts, flood-tracker
  counts and first tracking error, event types, process status, and
  screen tail.
- **Split escapes live:** server chunk boundaries cannot be forced from
  the client, so split-feed equivalence is proven in unit tests (whole vs
  1-byte feeds), plus live resume replays the same bytes as one history
  feed vs the incremental live feed.
- **Mouse reports live:** mode toggling is live-verified through the
  model; delivering an encoded SGR mouse report _into_ a PTY program is
  not exercised (needs a mouse-consuming program in the shell). The
  encoder itself is unit-tested byte-exact.
- **Selection live:** selection is a renderer-side model operation; it is
  unit-tested against the model, not driven by live pointer input.
- **Non-attached resize rejection** (a third, unattached client resizing
  while viewers are attached) is covered indirectly by the min-grid
  phases; a dedicated third pairing was not added.
- Script sections run under `/bin/sh` (POSIX `printf` octal escapes, one
  fixed `awk` flood producer, which assumes `awk` resolves on the shell's
  `PATH`) whatever interactive shell the server chose; the
  invocation assumes that shell's cwd is still `SPIKE_CWD` (the snapshot
  cwd is checked, and a readiness-probe failure reports the screen).
  `SPIKE_CWD` is passed verbatim in the attach payload.

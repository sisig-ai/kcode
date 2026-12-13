# GPUI spike — macOS launch measurement harness

`measure.py` times fresh launches of a macOS binary (stock Python 3
stdlib only; `ctypes` against CoreGraphics/CoreFoundation, no
third-party packages, no screen-recording APIs, no permissions).

## Run

```sh
python3 experiments/gpui-spike/measure/measure.py \
  "/abs/path/to/KCode GPUI.app/Contents/MacOS/KCodeGPUI"
```

Defaults: 20 launches, 30s per-launch window timeout, 10ms poll
interval, minimum window 50x50 px, idle RSS/CPU samples at +10s and
+600s. Shorten for a quick pass, e.g.
`--count 3 --idle-seconds 2,5`, or disable idle sampling with
`--idle-seconds none`. Exit code is nonzero if any launch fails.

If the screen is locked, no window reads as on-screen and the default
mode times out. `--include-occluded` switches the match to the first
ordered non-tiny owned window regardless of on-screen state; output
labels it an ordered-window proxy (not visibility), and final-launch
idle RSS/CPU sampling still runs.

## Metric definition

Per launch, elapsed milliseconds from just before `Popen` to the first
poll where `CGWindowListCopyWindowInfo` (on-screen only) reports a
window owned by the captured child PID with width and height both at
least `--min-window-px` (default 50), `kCGWindowIsOnscreen` true, and
non-zero alpha when reported. Only windows whose owner PID equals the
child PID are inspected; no other process's window data is read out or
printed. With `--include-occluded`, the list is all windows in order
and the on-screen/alpha checks are skipped: the first owned non-tiny
window in that ordered list is the match, reported as a proxy.

This is a window-server visibility time. It is **not** a first-paint,
first-frame, or content-rendered claim: no pixel/compositing evidence
is collected. Percentiles are nearest-rank (smallest sample with at
least p% of samples <= it), over the raw per-launch values printed in
launch order. Poll interval bounds timing resolution.

Idle offsets are seconds after that (final) launch's
first-matching-window detection. RSS (KiB) and CPU (%) come from
`ps -o rss=,%cpu= -p <child pid>` at each offset.

## Isolation guarantees

- Each launch gets a fresh disposable temp directory used as `HOME`,
  `TMPDIR`, `KCODE_HOME`, and cwd; it is deleted when the child ends.
- Child environment is an allowlist (`PATH`, `LANG`, `LC_ALL`, `USER`,
  `LOGNAME`, `TZ` inherited if present, plus the three temp dirs). No
  `SPIKE_*` (or other inherited) variables reach the child, so the
  binary runs with no live-service credentials. The harness never
  reads or writes `~/.kcode/userdata`, and refuses if a temp root or
  the binary path resolves inside it.
- Cleanup is per-launch in `finally`: SIGTERM to the captured child
  PID only, awaited, then SIGKILL to that same PID only after a 5s
  grace, then awaited. No process groups, no pattern kills.
- Failure fails closed: child exits before a window, no visible
  non-tiny owned window within `--timeout`, or a missing `ps` row all
  exit nonzero with the child terminated.

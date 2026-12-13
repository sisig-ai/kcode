#!/usr/bin/env python3
"""macOS spawn-to-visible-window timing harness for the GPUI spike binary.

Measures, per fresh launch, elapsed seconds from just before
``subprocess.Popen`` to the first poll at which
``CGWindowListCopyWindowInfo`` reports a non-tiny on-screen window whose
owner PID equals the captured child PID. That is a window-server
visibility time only: it makes no first-paint, first-frame, or
content-rendered claim. With --include-occluded the match is instead
the first ordered owned window regardless of on-screen state (for
occluded or locked-screen sessions) and is reported as a proxy time,
never as visibility; idle sampling still runs.

Each launch gets a fresh disposable temp dir used as HOME, TMPDIR and
KCODE_HOME (plus cwd), and a safe allowlist environment: no SPIKE_*
variables (or any other inherited variable beyond a short list) reach
the child, so the binary runs in its no-credentials synthetic mode and
never sees the live ~/.kcode/userdata or its service. The harness only
ever signals the captured child PID (terminate, then kill that same PID
after a grace timeout, then await); it never signals a process group.

The final launch additionally stays idle and is sampled with
``ps -o rss=,%cpu= -p <child pid>`` at each --idle-seconds offset
(default 10s and 600s after that launch's window was first detected).

Stdlib only: ctypes against CoreGraphics/CoreFoundation, no
third-party packages, no screen-recording APIs, no permissions.
"""

from __future__ import annotations

import argparse
import ctypes
import math
import os
import platform
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

DEFAULT_COUNT = 20
DEFAULT_TIMEOUT_S = 30.0
DEFAULT_POLL_INTERVAL_S = 0.01
DEFAULT_IDLE_SECONDS = "10,600"
DEFAULT_MIN_WINDOW_PX = 50
TERMINATE_GRACE_S = 5.0
PS_TIMEOUT_S = 10.0

# Only these inherited variables may reach the child. Everything else,
# including every SPIKE_* variable, is dropped.
ENV_ALLOWLIST = ("PATH", "LANG", "LC_ALL", "USER", "LOGNAME", "TZ")
DEFAULT_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"

KCG_WINDOW_LIST_ALL = 0
KCG_WINDOW_LIST_ON_SCREEN_ONLY = 1 << 0
KCG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS = 1 << 4
KCG_NULL_WINDOW_ID = 0
KCF_STRING_ENCODING_UTF8 = 0x08000100
KCF_NUMBER_FLOAT64_TYPE = 6


class MeasureError(Exception):
    """A launch failed to produce a measurement (run fails closed)."""


class WindowScanner:
    """CGWindowListCopyWindowInfo queries filtered to one owner PID.

    Only the requested PID's windows are inspected for size/visibility;
    nothing about any other process's windows is returned or printed.
    """

    def __init__(self) -> None:
        cg = ctypes.CDLL(
            "/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics"
        )
        cf = ctypes.CDLL(
            "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
        )
        self._cf = cf

        cg.CGWindowListCopyWindowInfo.restype = ctypes.c_void_p
        cg.CGWindowListCopyWindowInfo.argtypes = [ctypes.c_uint32, ctypes.c_uint32]
        self._cg_list = cg.CGWindowListCopyWindowInfo

        cf.CFRelease.restype = None
        cf.CFRelease.argtypes = [ctypes.c_void_p]
        cf.CFArrayGetCount.restype = ctypes.c_long
        cf.CFArrayGetCount.argtypes = [ctypes.c_void_p]
        cf.CFArrayGetValueAtIndex.restype = ctypes.c_void_p
        cf.CFArrayGetValueAtIndex.argtypes = [ctypes.c_void_p, ctypes.c_long]
        cf.CFDictionaryGetValue.restype = ctypes.c_void_p
        cf.CFDictionaryGetValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        cf.CFStringCreateWithCString.restype = ctypes.c_void_p
        cf.CFStringCreateWithCString.argtypes = [
            ctypes.c_void_p,
            ctypes.c_char_p,
            ctypes.c_uint32,
        ]
        cf.CFGetTypeID.restype = ctypes.c_ulong
        cf.CFGetTypeID.argtypes = [ctypes.c_void_p]
        cf.CFNumberGetTypeID.restype = ctypes.c_ulong
        cf.CFNumberGetTypeID.argtypes = []
        cf.CFBooleanGetTypeID.restype = ctypes.c_ulong
        cf.CFBooleanGetTypeID.argtypes = []
        cf.CFBooleanGetValue.restype = ctypes.c_bool
        cf.CFBooleanGetValue.argtypes = [ctypes.c_void_p]
        cf.CFNumberGetValue.restype = ctypes.c_bool
        cf.CFNumberGetValue.argtypes = [
            ctypes.c_void_p,
            ctypes.c_int32,
            ctypes.c_void_p,
        ]

        # CFString keys are created once and kept for the process lifetime.
        self._key_owner_pid = self._cf_string("kCGWindowOwnerPID")
        self._key_bounds = self._cf_string("kCGWindowBounds")
        self._key_alpha = self._cf_string("kCGWindowAlpha")
        self._key_is_onscreen = self._cf_string("kCGWindowIsOnscreen")
        self._key_width = self._cf_string("Width")
        self._key_height = self._cf_string("Height")
        self._number_type_id = cf.CFNumberGetTypeID()
        self._boolean_type_id = cf.CFBooleanGetTypeID()

    def _cf_string(self, text: str) -> int:
        value = self._cf.CFStringCreateWithCString(
            None, text.encode("utf-8"), KCF_STRING_ENCODING_UTF8
        )
        if not value:
            raise MeasureError(f"failed to create CFString for {text!r}")
        return value

    def _dict_value(self, dictionary: int, key: int):
        value = self._cf.CFDictionaryGetValue(dictionary, key)
        return value if value else None

    def _number(self, value) -> float | None:
        if value is None:
            return None
        if self._cf.CFGetTypeID(value) != self._number_type_id:
            return None
        result = ctypes.c_double()
        if not self._cf.CFNumberGetValue(
            value, KCF_NUMBER_FLOAT64_TYPE, ctypes.byref(result)
        ):
            return None
        return result.value

    def _bool_or_number(self, value) -> bool | None:
        if value is None:
            return None
        type_id = self._cf.CFGetTypeID(value)
        if type_id == self._boolean_type_id:
            return bool(self._cf.CFBooleanGetValue(value))
        number = self._number(value)
        return None if number is None else number != 0.0

    def has_non_tiny_owned_window(
        self, pid: int, min_px: int, *, include_occluded: bool = False
    ) -> bool:
        """First window (in list order) owned by ``pid`` meeting the size bar.

        Default mode lists on-screen windows only and requires
        kCGWindowIsOnscreen true (per CGWindow.h, an absent key means
        the window is not ordered on screen) with non-zero alpha when
        reported. With include_occluded, lists all windows regardless
        of on-screen state and skips the onscreen/alpha checks: an
        ordered-window proxy for occluded or locked-screen sessions,
        not a visibility claim.
        """
        if include_occluded:
            options = KCG_WINDOW_LIST_ALL | KCG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS
        else:
            options = (
                KCG_WINDOW_LIST_ON_SCREEN_ONLY
                | KCG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS
            )
        windows = self._cg_list(options, KCG_NULL_WINDOW_ID)
        if not windows:
            return False
        try:
            for index in range(self._cf.CFArrayGetCount(windows)):
                window = self._cf.CFArrayGetValueAtIndex(windows, index)
                if not window:
                    continue
                owner_pid = self._number(
                    self._dict_value(window, self._key_owner_pid)
                )
                if owner_pid is None or int(owner_pid) != pid:
                    continue
                if not include_occluded:
                    alpha = self._number(self._dict_value(window, self._key_alpha))
                    if alpha is not None and alpha <= 0.0:
                        continue
                    onscreen = self._bool_or_number(
                        self._dict_value(window, self._key_is_onscreen)
                    )
                    if onscreen is not True:
                        continue
                bounds = self._dict_value(window, self._key_bounds)
                if bounds is None:
                    continue
                width = self._number(self._dict_value(bounds, self._key_width))
                height = self._number(self._dict_value(bounds, self._key_height))
                if width is None or height is None:
                    continue
                if width >= min_px and height >= min_px:
                    return True
            return False
        finally:
            self._cf.CFRelease(windows)


def build_child_env(root: Path) -> dict:
    """Allowlist environment with HOME/TMPDIR/KCODE_HOME inside ``root``."""
    home_dir = root / "home"
    tmp_dir = root / "tmp"
    kcode_home = root / "kcode-home"
    env = {
        name: os.environ[name] for name in ENV_ALLOWLIST if name in os.environ
    }
    env.setdefault("PATH", DEFAULT_PATH)
    env["HOME"] = str(home_dir)
    env["TMPDIR"] = str(tmp_dir)
    env["KCODE_HOME"] = str(kcode_home)
    for forbidden_prefix in ("SPIKE_", "GPUI_SPIKE_"):
        leaked = [name for name in env if name.startswith(forbidden_prefix)]
        if leaked:
            raise MeasureError(f"internal error: would leak {leaked} to child")
    live_userdata = Path.home() / ".kcode" / "userdata"
    if Path(env["KCODE_HOME"]) == live_userdata or Path(env["HOME"]) == Path.home():
        raise MeasureError("internal error: child dirs resolve to the live install")
    return env


def stop_child(proc: subprocess.Popen) -> None:
    """Terminate only the captured child PID, then await it. No groups."""
    if proc.poll() is not None:
        proc.wait()
        return
    proc.terminate()
    try:
        proc.wait(timeout=TERMINATE_GRACE_S)
        return
    except subprocess.TimeoutExpired:
        pass
    proc.kill()
    proc.wait(timeout=TERMINATE_GRACE_S)


def read_ps(pid: int) -> tuple:
    """Return (rss_kib, cpu_percent) for exactly ``pid`` via ps."""
    try:
        completed = subprocess.run(
            ["/bin/ps", "-o", "rss=,%cpu=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=PS_TIMEOUT_S,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise MeasureError(f"ps failed for child pid {pid}: {exc}") from exc
    fields = completed.stdout.split()
    if completed.returncode != 0 or len(fields) < 2:
        raise MeasureError(
            f"ps returned no row for child pid {pid} "
            f"(returncode {completed.returncode}); process may have exited"
        )
    try:
        return int(float(fields[0])), float(fields[1])
    except ValueError as exc:
        raise MeasureError(
            f"unparseable ps output for child pid {pid}: {completed.stdout!r}"
        ) from exc


def parse_idle_seconds(text: str) -> list:
    """Parse --idle-seconds. 'none'/'0' (alone) disables idle sampling."""
    cleaned = text.strip()
    if cleaned.lower() in ("", "none", "off", "0"):
        return []
    offsets = []
    for token in cleaned.split(","):
        token = token.strip()
        if not token:
            raise ValueError(f"empty offset in --idle-seconds {text!r}")
        value = float(token)
        if value <= 0:
            raise ValueError(
                "--idle-seconds offsets must be > 0, "
                "or the single value 'none'/'0' to disable"
            )
        offsets.append(value)
    return sorted(set(offsets))


def percentile_nearest_rank(sorted_samples: list, pct: float) -> float:
    """Smallest sample with at least ``pct`` percent of samples <= it."""
    if not sorted_samples:
        raise ValueError("percentile of an empty sample set")
    rank = math.ceil(pct / 100.0 * len(sorted_samples))
    index = min(max(rank, 1), len(sorted_samples)) - 1
    return sorted_samples[index]


def wait_for_window(
    proc: subprocess.Popen,
    scanner: WindowScanner,
    *,
    started_at: float,
    timeout_s: float,
    poll_interval_s: float,
    min_px: int,
    include_occluded: bool,
) -> float:
    """Elapsed seconds from ``started_at`` to first matching non-tiny window.

    In include-occluded mode the match is the first ordered owned
    window (a proxy: the window may be occluded, off-screen, or behind
    a locked screen), not a visible window.
    """
    while True:
        returncode = proc.poll()
        if returncode is not None:
            raise MeasureError(
                f"child pid {proc.pid} exited with code {returncode} "
                "before a matching window"
            )
        if scanner.has_non_tiny_owned_window(
            proc.pid, min_px, include_occluded=include_occluded
        ):
            return time.monotonic() - started_at
        remaining = timeout_s - (time.monotonic() - started_at)
        if remaining <= 0:
            if include_occluded:
                detail = "no non-tiny owned window (ordered proxy) within"
            else:
                detail = (
                    "no visible non-tiny owned window within"
                    " (if the screen is locked, "
                    "retry with --include-occluded)"
                )
            raise MeasureError(
                f"{detail} {timeout_s:g}s for child pid {proc.pid}"
            )
        time.sleep(min(poll_interval_s, remaining))


def launch_once(
    binary: Path,
    scanner: WindowScanner,
    *,
    timeout_s: float,
    poll_interval_s: float,
    min_px: int,
    idle_offsets: list,
    include_occluded: bool,
) -> tuple:
    """One fresh launch. Returns (elapsed_ms, idle_samples).

    idle_samples is a list of (offset_s, rss_kib, cpu_percent), sampled
    only when idle_offsets is non-empty (the final launch). The child is
    always terminated and awaited in ``finally``, including on failure.
    """
    with tempfile.TemporaryDirectory(prefix="kcode-gpui-measure-") as temp_root:
        root = Path(temp_root).resolve()
        if str(root).startswith(str((Path.home() / ".kcode").resolve())):
            raise MeasureError(f"temp root {root} is inside ~/.kcode; refusing")
        for subdir in ("home", "tmp", "kcode-home", "work"):
            (root / subdir).mkdir(parents=True, exist_ok=True)
        env = build_child_env(root)

        proc = None
        try:
            started_at = time.monotonic()
            proc = subprocess.Popen(
                [str(binary)],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                cwd=str(root / "work"),
                env=env,
            )
            elapsed_s = wait_for_window(
                proc,
                scanner,
                started_at=started_at,
                timeout_s=timeout_s,
                poll_interval_s=poll_interval_s,
                min_px=min_px,
                include_occluded=include_occluded,
            )
            detected_at = time.monotonic()
            idle_samples = []
            for offset_s in idle_offsets:
                delay = detected_at + offset_s - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
                returncode = proc.poll()
                if returncode is not None:
                    raise MeasureError(
                        f"child pid {proc.pid} exited with code {returncode} "
                        f"before idle sample at +{offset_s:g}s"
                    )
                rss_kib, cpu_percent = read_ps(proc.pid)
                idle_samples.append((offset_s, rss_kib, cpu_percent))
            return elapsed_s * 1000.0, idle_samples
        finally:
            if proc is not None:
                stop_child(proc)


def _raise_keyboard_interrupt(signum, frame) -> None:
    raise KeyboardInterrupt


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Measure spawn-to-first-visible-non-tiny-owned-window time "
            "(CGWindowListCopyWindowInfo, child PID only) over fresh "
            "launches of a macOS binary with isolated temp "
            "HOME/TMPDIR/KCODE_HOME. Window-visible time only; not a "
            "first-paint/first-frame claim."
        )
    )
    parser.add_argument(
        "binary",
        help="absolute path to the executable to launch (e.g. KCodeGPUI)",
    )
    parser.add_argument(
        "--count",
        type=int,
        default=DEFAULT_COUNT,
        help=f"number of fresh launches (default {DEFAULT_COUNT})",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT_S,
        help="per-launch seconds to wait for a visible window "
        f"(default {DEFAULT_TIMEOUT_S:g})",
    )
    parser.add_argument(
        "--poll-interval",
        type=float,
        default=DEFAULT_POLL_INTERVAL_S,
        help="window-list poll interval in seconds "
        f"(default {DEFAULT_POLL_INTERVAL_S:g})",
    )
    parser.add_argument(
        "--min-window-px",
        type=int,
        default=DEFAULT_MIN_WINDOW_PX,
        help="minimum width and height, in pixels, for a window to count "
        f"as non-tiny (default {DEFAULT_MIN_WINDOW_PX})",
    )
    parser.add_argument(
        "--include-occluded",
        action="store_true",
        help="match the first ordered non-tiny owned window regardless of "
        "on-screen state (CGWindowListOptionAll) instead of requiring a "
        "visible on-screen window; for occluded/locked-screen sessions. "
        "Reports an ordered-window proxy time, not a visibility claim. "
        "Idle RSS/CPU sampling on the final launch still runs",
    )
    parser.add_argument(
        "--idle-seconds",
        default=DEFAULT_IDLE_SECONDS,
        help="comma-separated idle offsets in seconds, measured from "
        "first-matching-window detection on the final launch, at which "
        "ps RSS/CPU are sampled for that child pid (default "
        f"'{DEFAULT_IDLE_SECONDS}'); use 'none' or '0' to disable",
    )
    args = parser.parse_args(argv)

    binary = Path(args.binary)
    if not binary.is_absolute():
        parser.error("binary must be an absolute path")
    if not binary.is_file() or not os.access(binary, os.X_OK):
        parser.error(f"binary is not an existing executable file: {binary}")
    live_userdata = (Path.home() / ".kcode" / "userdata").resolve()
    if str(binary.resolve()).startswith(str(live_userdata)):
        parser.error("refusing to launch a binary from the live ~/.kcode/userdata")
    if args.count < 1:
        parser.error("--count must be >= 1")
    if args.timeout <= 0:
        parser.error("--timeout must be > 0")
    if args.poll_interval <= 0:
        parser.error("--poll-interval must be > 0")
    if args.min_window_px < 1:
        parser.error("--min-window-px must be >= 1")
    try:
        idle_offsets = parse_idle_seconds(args.idle_seconds)
    except ValueError as exc:
        parser.error(f"--idle-seconds: {exc}")

    if platform.system() != "Darwin":
        print("measure.py: error: macOS only", file=sys.stderr)
        return 2

    signal.signal(signal.SIGTERM, _raise_keyboard_interrupt)

    try:
        scanner = WindowScanner()
    except (OSError, MeasureError) as exc:
        print(f"measure.py: error: cannot load CoreGraphics: {exc}", file=sys.stderr)
        return 2

    print(f"binary: {binary}")
    if args.include_occluded:
        print(
            "metric: spawn_to_first_ordered_non_tiny_owned_window_proxy_ms "
            f"(owner pid == child pid, all windows regardless of on-screen "
            f"state, >= {args.min_window_px}x{args.min_window_px} px, "
            f"poll {args.poll_interval:g}s)"
        )
        print(
            "note: ordered-window proxy (--include-occluded); the matched "
            "window may be occluded/off-screen/behind a locked screen. "
            "Not a visibility, first-paint, or first-frame claim. "
            "Idle RSS/CPU sampling still runs on the final launch"
        )
    else:
        print(
            "metric: spawn_to_first_visible_non_tiny_owned_window_ms "
            f"(owner pid == child pid, on-screen only, "
            f">= {args.min_window_px}x{args.min_window_px} px, "
            f"poll {args.poll_interval:g}s)"
        )
        print(
            "note: window-server visibility time only; "
            "not first paint, first frame, or content readiness"
        )
    sys.stdout.flush()

    samples_ms: list = []
    try:
        for launch in range(1, args.count + 1):
            is_final = launch == args.count
            elapsed_ms, idle_samples = launch_once(
                binary,
                scanner,
                timeout_s=args.timeout,
                poll_interval_s=args.poll_interval,
                min_px=args.min_window_px,
                idle_offsets=idle_offsets if is_final else [],
                include_occluded=args.include_occluded,
            )
            samples_ms.append(elapsed_ms)
            print(f"launch {launch}/{args.count}: {elapsed_ms:.1f} ms", flush=True)
            if is_final and idle_offsets:
                print(
                    "idle (final launch; offsets are seconds after its "
                    "first-matching-window detection):"
                )
                for offset_s, rss_kib, cpu_percent in idle_samples:
                    print(
                        f"  idle+{offset_s:g}s: "
                        f"rss_kib={rss_kib} cpu_percent={cpu_percent:g}"
                    )
                sys.stdout.flush()
    except MeasureError as exc:
        print(f"measure.py: error: launch {len(samples_ms) + 1}: {exc}", file=sys.stderr)
        if samples_ms:
            print(f"partial raw_ms: {[round(value, 1) for value in samples_ms]}")
        return 1
    except KeyboardInterrupt:
        print("measure.py: interrupted; child terminated", file=sys.stderr)
        return 130

    ordered = sorted(samples_ms)
    print(f"raw_ms: {[round(value, 1) for value in samples_ms]}")
    print(f"n={len(ordered)}")
    print(f"p50_ms: {percentile_nearest_rank(ordered, 50):.1f}")
    print(f"p95_ms: {percentile_nearest_rank(ordered, 95):.1f}")
    print(f"min_ms: {ordered[0]:.1f} max_ms: {ordered[-1]:.1f}")
    print("percentile: nearest-rank")
    return 0


if __name__ == "__main__":
    sys.exit(main())

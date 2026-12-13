#!/usr/bin/env python3
"""License audit for the gpui spike sibling crates. Standard library only.

For every sibling lock (experiments/gpui-spike/*/Cargo.lock by default):
  1. run `cargo +1.100.0 metadata --locked --format-version 1`
  2. run `cargo +1.100.0 tree --locked --target <triple> -e normal` and
     `-e normal,build` (prefix none, package-spec format)
  3. compare lock / metadata / resolve totals
and classify each package against three sets, all detected with cargo tree
(never a hand-written cfg evaluator):

  * runtime set    = `tree -e normal` for the target
  * active set     = `tree -e normal,build` for the target (the gate)
  * full lock set  = every package in Cargo.lock

A package passes only when its SPDX expression can be satisfied entirely
from ALLOWED licenses.  `/` is an OR alias.  AND/OR/with parentheses and
WITH exceptions are evaluated, not pattern-matched.  Unknown, unparseable,
or restricted-source packages fail closed.  Any license text mentioning
GPL (GPL/LGPL/AGPL, in any branch, even an electable OR branch) is tracked
in its own section with a dependency path.

Exactly three MPL-2.0 packages are authorized by the requester, tracked in
their own section, and fail closed in every other form (any other MPL
package, any other version, or these names in the wrong tree set):
  * cbindgen 0.28.0   build-only  (in normal,build tree, absent from normal)
  * option-ext 0.2.0  inactive-only (absent from both target trees)
  * dwrote 0.11.5     inactive-only (absent from both target trees)

Path packages are allowed only when the manifest lives under the spike
root in composer/, rpc/, or apple/ (covers apple/font-kit and
apple/backend) and the license passes; external paths fail closed.

Exit codes: 0 = gate clean, 1 = gate problems (incl. any sibling lock that
`cargo metadata/tree --locked` cannot read), 2 = no lock could be audited.
The gate is the active normal+build tree, plus unresolved totals anywhere.
--strict-full also fails on full-lock-only problems.  Dependency paths are
shortest paths in the cargo resolve graph restricted to the relevant set.

Usage:
    python3 audit/audit.py [--strict-full] [--target aarch64-apple-darwin]
                           [--spike-root DIR] [--lock LOCK ...]
    python3 audit/audit.py --self-test
"""

import json
import re
import subprocess
import sys
from collections import Counter, deque
from pathlib import Path

CARGO_TOOLCHAIN = "+1.100.0"
DEFAULT_TARGET = "aarch64-apple-darwin"

# Individually verified permissive licenses.  Anything not listed here and
# not electable through an OR branch of listed licenses fails closed.
ALLOWED = {
    "0BSD",            # public domain (observed: adler2)
    "Apache-2.0",
    "BSD-1-Clause",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "CC0-1.0",         # public domain (observed: dunce, imgref)
    "ISC",
    "MIT",
    "MIT-0",           # no-attribution MIT (observed: dunce)
    "NCSA",            # permissive (observed: libfuzzer-sys, under AND)
    "Unicode-3.0",     # explicitly allowed by the requester
    "Unlicense",       # public domain (observed: memchr, jiff, ...)
    "Zlib",
}
ALLOWED_WITH = {("Apache-2.0", "LLVM-exception")}
CRATES_IO_PREFIXES = (
    "registry+https://github.com/rust-lang/crates.io-index",
    "sparse+https://index.crates.io/",
)
RESTRICTED_NAMES = {"zed"}  # the Zed editor app crate, never a dependency here
GPL_TEXT = re.compile(r"GPL")  # matches GPL-*, LGPL-*, AGPL-* SPDX ids

# The only authorized MPL-2.0 packages, keyed by exact name@version.
MPL_EXCEPTIONS = {
    ("cbindgen", "0.28.0"): "build-only",
    ("option-ext", "0.2.0"): "inactive-only",
    ("dwrote", "0.11.5"): "inactive-only",
}
# Path packages may live only under these first-level dirs of the spike root.
PATH_ALLOWED_TOP = {"composer", "rpc", "apple"}


# ---------------------------------------------------------------- SPDX eval

def _spdx_tokens(expr):
    expr = expr.replace("/", " OR ")  # crates.io legacy slash means OR
    return re.findall(r"\(|\)|[^\s()]+", expr)


def spdx_allowed(expr):
    """(allowed, reason-or-None).  Parses OR > AND > WITH > primary."""
    if not expr or expr.strip() == "NOASSERTION":
        return False, "unknown license (metadata has no SPDX expression)"
    toks = _spdx_tokens(expr)
    pos = [0]

    def peek():
        return toks[pos[0]] if pos[0] < len(toks) else None

    def take():
        tok = peek()
        pos[0] += 1
        return tok

    def parse_or():
        val = parse_and()
        while peek() == "OR":
            take()
            val = parse_and() or val
        return val

    def parse_and():
        val = parse_with()
        while peek() == "AND":
            take()
            val = parse_with() and val
        return val

    def parse_with():
        val, lic = parse_primary()
        if peek() == "WITH":
            take()
            exc = take()
            return (lic, exc) in ALLOWED_WITH
        return val

    def parse_primary():
        tok = peek()
        if tok is None:
            raise ValueError("unexpected end of expression")
        if tok == "(":
            take()
            val = parse_or()
            if take() != ")":
                raise ValueError("unbalanced parentheses")
            return val, None
        if tok in ("AND", "OR", "WITH", ")"):
            raise ValueError("unexpected token %r" % tok)
        take()
        return tok.rstrip("+") in ALLOWED, tok.rstrip("+")

    try:
        result = parse_or()
        if pos[0] != len(toks):
            return False, "unparseable license expression: %r" % expr
    except (ValueError, IndexError):
        return False, "unparseable license expression: %r" % expr
    return result, None if result else "no permissive election in %r" % expr


def mpl_status(name, version, license_expr, in_normal, in_active):
    """None if no MPL text, else ('exception'|'problem', note).

    Authorization is exact: name@version in MPL_EXCEPTIONS, license exactly
    MPL-2.0, and tree membership matching the authorized mode.  Every other
    MPL-mentioning package (incl. electable OR branches and wrong versions)
    is a problem.
    """
    if not license_expr or "MPL-2.0" not in license_expr:
        return None
    mode = MPL_EXCEPTIONS.get((name, version))
    if mode is None or license_expr.strip() != "MPL-2.0":
        return ("problem",
                "MPL-2.0 present but not an exactly authorized exception (fail closed)")
    if mode == "build-only" and in_active and not in_normal:
        return ("exception", "build-only: in normal,build tree, absent from normal tree")
    if mode == "inactive-only" and not in_active and not in_normal:
        return ("exception", "inactive-only: absent from both target trees")
    return ("problem",
            "MPL-2.0 %s %s authorized only as %s; tree membership violates it"
            % (name, version, mode))


# ------------------------------------------------------------------ lock parse

LOCK_PKG = re.compile(r"(?m)^\[\[package\]\]\s*$\n(.*?)(?=^\[\[package\]\]|\Z)", re.S)


def parse_lock_packages(path):
    text = path.read_text(encoding="utf-8")
    out = []
    for block in LOCK_PKG.findall(text):
        name = re.search(r'(?m)^name = "([^"]+)"', block)
        ver = re.search(r'(?m)^version = "([^"]+)"', block)
        if name and ver:
            out.append((name.group(1), ver.group(1)))
    return out


# ------------------------------------------------------------------ graph walk

def bfs_prev(nodes, roots, edge_ok):
    prev = {}
    queue = deque()
    for root in sorted(roots):
        if root in nodes and root not in prev:
            prev[root] = None
            queue.append(root)
    while queue:
        cur = queue.popleft()
        for dep in sorted(nodes[cur]["deps"], key=lambda d: d["pkg"]):
            if dep["pkg"] in nodes and edge_ok(dep) and dep["pkg"] not in prev:
                prev[dep["pkg"]] = cur
                queue.append(dep["pkg"])
    return prev


def format_path(prev, target, label):
    if target not in prev:
        return "<no path from workspace roots>"
    chain = []
    node = target
    while node is not None:
        chain.append(label(node))
        node = prev[node]
    return " -> ".join(reversed(chain))


def restricted_reason(pkg, workspace_ids, spike_root):
    src = pkg.get("source")
    if src is None:
        if pkg["id"] in workspace_ids:
            return None
        manifest = pkg.get("manifest_path") or ""
        if manifest:
            try:
                rel = Path(manifest).resolve().parent.relative_to(spike_root)
            except ValueError:
                rel = None
            if rel is not None and rel.parts and rel.parts[0] in PATH_ALLOWED_TOP:
                return None  # verified-permissive spike path; license checked separately
        return ("path package outside allowed spike dirs "
                "(composer/, rpc/, apple/) or external to the spike")
    if src.startswith("git+"):
        return "git source (restricted Zed app crates must not be vendored)"
    if not src.startswith(CRATES_IO_PREFIXES):
        return "non-crates.io source: %s" % src
    if pkg["name"] in RESTRICTED_NAMES:
        return "restricted Zed app crate"
    return None


# ----------------------------------------------------------------------- cargo

def run_cargo(args, what):
    proc = subprocess.run(["cargo", CARGO_TOOLCHAIN] + args,
                          capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError("%s failed:\n%s" % (what, proc.stderr.strip()[-2000:]))
    return proc.stdout


def cargo_tree_ids(manifest, target, edges, pkgs_by_nv, pkgs):
    """Package ids in `cargo tree -e <edges> --target <target>`.

    Lines are package specs: `name vX` (registry) or `name vX (/abs/path)`
    (path package).  Matching prefers the candidate whose manifest dir
    equals the printed path, else a registry candidate.  Unmatched specs
    are returned as unresolved (fail closed).
    """
    out = run_cargo(
        ["tree", "--locked", "--target", target, "-e", edges,
         "--prefix", "none", "--format", "{p}", "--manifest-path", str(manifest)],
        "cargo tree -e %s" % edges)
    ids = set()
    unresolved = []
    spec_re = re.compile(r"^(\S+) v(\S+)(?: \((.*)\))?$")
    for raw in out.splitlines():
        line = raw.strip()
        if line.endswith(" (*)"):
            line = line[:-4].strip()
        if not line:
            continue
        match = spec_re.match(line)
        if not match:
            unresolved.append(line)
            continue
        name, ver, path = match.groups()
        if path == "proc-macro":
            path = None  # cargo tree annotates proc-macro crates this way
        candidates = sorted(pkgs_by_nv.get((name, ver), []))
        chosen = None
        if path:
            # path line: prefer the candidate whose manifest dir matches
            for pid in candidates:
                man = pkgs[pid].get("manifest_path") or ""
                if man and str(Path(man).resolve().parent) == str(Path(path).resolve()):
                    chosen = pid
                    break
            if chosen is None:
                chosen = next((p for p in candidates if pkgs[p].get("source") is None), None)
        else:
            # registry line: prefer a candidate with a registry/git source
            chosen = next((p for p in candidates if pkgs[p].get("source") is not None), None)
            if chosen is None and candidates:
                chosen = candidates[0]
        if chosen is None:
            unresolved.append(line)
        else:
            ids.add(chosen)
    return ids, unresolved


def audit_lock(lock_path, label, spike_root, target):
    manifest = lock_path.parent / "Cargo.toml"
    if not manifest.exists():
        raise RuntimeError("no manifest next to lock: %s" % lock_path)
    meta = json.loads(run_cargo(
        ["metadata", "--locked", "--format-version", "1",
         "--manifest-path", str(manifest)], "cargo metadata"))
    pkgs = {p["id"]: p for p in meta["packages"]}
    nodes = {n["id"]: n for n in meta["resolve"]["nodes"]}
    workspace_ids = set(meta["workspace_members"])
    roots = workspace_ids & set(nodes)

    pkgs_by_nv = {}
    for pid, pkg in pkgs.items():
        pkgs_by_nv.setdefault((pkg["name"], pkg["version"]), []).append(pid)

    normal_ids, unres_normal = cargo_tree_ids(manifest, target, "normal", pkgs_by_nv, pkgs)
    active_ids, unres_active = cargo_tree_ids(manifest, target, "normal,build", pkgs_by_nv, pkgs)
    tree_unresolved = sorted(set(unres_normal) | set(unres_active))

    active_prev = bfs_prev(nodes, roots, lambda dep: dep["pkg"] in active_ids)
    full_prev = bfs_prev(nodes, roots, lambda dep: True)

    def pkg_label(pid):
        p = pkgs.get(pid)
        return "%s %s" % (p["name"], p["version"]) if p else pid

    lock_pkgs = parse_lock_packages(lock_path)
    lock_set = Counter(lock_pkgs)
    meta_set = Counter((p["name"], p["version"]) for p in pkgs.values())
    unresolved = []
    if len(lock_pkgs) != len(pkgs) or len(pkgs) != len(nodes):
        unresolved.append(
            "lock=%d metadata=%d resolve=%d" % (len(lock_pkgs), len(pkgs), len(nodes)))
    if lock_set != meta_set:
        only_lock = sorted((lock_set - meta_set).elements())[:5]
        only_meta = sorted((meta_set - lock_set).elements())[:5]
        unresolved.append("package sets differ lock-only=%s metadata-only=%s"
                          % (only_lock, only_meta))
    if set(nodes) != set(pkgs):
        unresolved.append("resolve/metadata id sets differ")
    dangling = sorted({d["pkg"] for n in nodes.values() for d in n["deps"]
                       if d["pkg"] not in pkgs})
    if dangling:
        unresolved.append("resolve deps with no package: %s" % dangling[:5])
    if not roots:
        unresolved.append("no workspace roots in resolve graph")
    if tree_unresolved:
        unresolved.append("cargo tree specs with no metadata package: %s"
                          % tree_unresolved[:5])
    if not normal_ids <= active_ids:
        unresolved.append("normal tree is not a subset of normal,build tree")

    problems = {}    # pid -> [reasons]
    exceptions = {}  # pid -> note (authorized MPL)
    gpl_tracked = {}  # pid -> electable bool
    for pid, pkg in pkgs.items():
        lic = pkg.get("license")
        ok, reason = spdx_allowed(lic)
        reasons = []
        mpl = mpl_status(pkg["name"], pkg["version"], lic,
                         pid in normal_ids, pid in active_ids)
        if mpl is not None and mpl[0] == "problem":
            reasons.append(mpl[1])
        elif mpl is not None and mpl[0] == "exception":
            exceptions[pid] = mpl[1]
        elif not ok:
            reasons.append(reason)
        rreason = restricted_reason(pkg, workspace_ids, spike_root)
        if rreason:
            reasons.append(rreason)
        if reasons:
            problems[pid] = reasons
        if lic and GPL_TEXT.search(lic):
            gpl_tracked[pid] = ok

    return {
        "label": label,
        "lock_total": len(lock_pkgs),
        "meta_total": len(pkgs),
        "resolve_total": len(nodes),
        "active_total": len(active_ids),
        "normal_total": len(normal_ids),
        "unresolved": unresolved,
        "pkgs": pkgs,
        "active_ids": active_ids,
        "normal_ids": normal_ids,
        "problems": problems,
        "exceptions": exceptions,
        "gpl_tracked": gpl_tracked,
        "active_prev": active_prev,
        "full_prev": full_prev,
        "label_of": pkg_label,
    }


def problem_lines(results, want_active):
    """Aggregated problem entries with per-lock dependency paths."""
    seen = {}
    for res in results:
        ids = (res["active_ids"] & set(res["problems"])) if want_active \
            else set(res["problems"]) - res["active_ids"]
        for pid in sorted(ids, key=lambda i: (res["pkgs"][i]["name"], res["pkgs"][i]["version"])):
            pkg = res["pkgs"][pid]
            prev = res["active_prev"] if want_active else res["full_prev"]
            key = (pkg["name"], pkg["version"], pkg.get("license") or "",
                   pkg.get("source") or "<path>", tuple(res["problems"][pid]))
            entry = seen.setdefault(key, {"reasons": res["problems"][pid], "paths": []})
            entry["paths"].append(
                "[%s] %s" % (res["label"], format_path(prev, pid, res["label_of"])))
    lines = []
    for key in sorted(seen):
        name, ver, lic, src, _ = key
        entry = seen[key]
        lines.append("- %s %s license=%r source=%s" % (name, ver, lic, src))
        for reason in entry["reasons"]:
            lines.append("  reason: %s" % reason)
        for path in entry["paths"]:
            lines.append("  path: %s" % path)
    return lines


def mpl_exception_lines(results):
    lines = []
    for res in results:
        for pid in sorted(res["exceptions"],
                          key=lambda i: (res["pkgs"][i]["name"], res["pkgs"][i]["version"])):
            pkg = res["pkgs"][pid]
            prev = res["active_prev"] if pid in res["active_ids"] else res["full_prev"]
            lines.append("- [%s] %s %s license=%r authorized: %s"
                         % (res["label"], pkg["name"], pkg["version"],
                            pkg.get("license"), res["exceptions"][pid]))
            lines.append("  path: %s" % format_path(prev, pid, res["label_of"]))
    return lines


def gpl_lines(results):
    seen = {}
    for res in results:
        for pid, electable in sorted(res["gpl_tracked"].items(),
                                      key=lambda kv: res["pkgs"][kv[0]]["name"]):
            pkg = res["pkgs"][pid]
            key = (pkg["name"], pkg["version"], pkg["license"])
            entry = seen.setdefault(key, {"electable": electable, "scopes": set(), "paths": []})
            if pid in res["active_ids"]:
                entry["scopes"].add("active")
                prev = res["active_prev"]
            else:
                entry["scopes"].add("full-only")
                prev = res["full_prev"]
            entry["paths"].append("[%s] %s" % (res["label"],
                                                format_path(prev, pid, res["label_of"])))
    lines = []
    for key in sorted(seen):
        name, ver, lic = key
        entry = seen[key]
        verdict = "permissive branch electable" if entry["electable"] else "NO permissive branch"
        lines.append("- %s %s license=%r [%s; %s]" % (name, ver, lic,
                                                       ",".join(sorted(entry["scopes"])), verdict))
        for path in entry["paths"]:
            lines.append("  path: %s" % path)
    return lines


def self_test():
    cases = [
        ("MIT OR Apache-2.0", True),
        ("MIT/Apache-2.0", True),
        ("MIT / Apache-2.0", True),
        ("(MIT OR Apache-2.0) AND NCSA", True),
        ("(MIT OR Apache-2.0) AND Unicode-3.0", True),
        ("Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT", True),
        ("Apache-2.0 OR GPL-2.0-only", True),   # electable; still GPL-tracked
        ("MIT OR Apache-2.0 OR LGPL-2.1-or-later", True),
        ("BSD-3-Clause OR Apache-2.0", True),
        ("Unicode-3.0", True),
        ("Apache-2.0 OR BSL-1.0", True),        # elects Apache-2.0
        ("GPL-3.0", False),
        ("MIT AND GPL-2.0", False),
        ("MPL-2.0", False),
        ("LicenseRef-Proprietary", False),
        (None, False),
        ("NOASSERTION", False),
    ]
    for expr, want in cases:
        got, _ = spdx_allowed(expr)
        assert got == want, (expr, got, want)
    mpl_cases = [
        # (name, version, license, in_normal, in_active, want_kind_or_None)
        ("cbindgen", "0.28.0", "MPL-2.0", False, True, "exception"),
        ("cbindgen", "0.28.0", "MPL-2.0", True, True, "problem"),
        ("option-ext", "0.2.0", "MPL-2.0", False, False, "exception"),
        ("option-ext", "0.2.0", "MPL-2.0", False, True, "problem"),
        ("dwrote", "0.11.5", "MPL-2.0", False, False, "exception"),
        ("dwrote", "0.9.0", "MPL-2.0", False, False, "problem"),
        ("foo", "1.0.0", "MPL-2.0 OR MIT", False, True, "problem"),
        ("foo", "1.0.0", "MIT", False, True, None),
    ]
    for name, ver, lic, in_normal, in_active, want in mpl_cases:
        got = mpl_status(name, ver, lic, in_normal, in_active)
        got_kind = got[0] if got else None
        assert got_kind == want, ((name, ver, lic, in_normal, in_active), got, want)
    print("self-test OK (%d SPDX cases, %d MPL cases)" % (len(cases), len(mpl_cases)))


def main(argv):
    strict_full = False
    selftest = False
    triple = DEFAULT_TARGET
    spike_root = None
    lock_args = []
    it = iter(range(len(argv)))
    for i in it:
        arg = argv[i]
        if arg == "--strict-full":
            strict_full = True
        elif arg == "--self-test":
            selftest = True
        elif arg == "--target":
            triple = argv[next(it)]
        elif arg == "--spike-root":
            spike_root = Path(argv[next(it)]).expanduser()
        elif arg == "--lock":
            lock_args.append(Path(argv[next(it)]).expanduser())
        else:
            print("unknown argument: %s" % arg, file=sys.stderr)
            return 2
    if selftest:
        self_test()
        return 0

    script_root = Path(__file__).resolve().parent
    spike_root = (spike_root or script_root.parent).resolve()

    ver = subprocess.run(["cargo", CARGO_TOOLCHAIN, "--version"],
                         capture_output=True, text=True)
    cargo_line = ver.stdout.strip().splitlines()[0] if ver.returncode == 0 else "<cargo unavailable>"

    if lock_args:
        locks = [p.resolve() for p in lock_args]
    else:
        locks = sorted(spike_root.glob("*/Cargo.lock"))
    if not locks:
        print("FAIL: no sibling Cargo.lock files found under %s" % spike_root, file=sys.stderr)
        return 2
    missing = [str(p) for p in locks if not p.exists()]
    if missing:
        print("FAIL: lock files not found: %s" % missing, file=sys.stderr)
        return 2

    results = []
    failed_locks = []
    for lock in locks:
        try:
            label = str(lock.resolve().relative_to(spike_root))
        except ValueError:
            label = "%s/Cargo.lock" % lock.parent.name
        try:
            results.append(audit_lock(lock, label, spike_root, triple))
        except (RuntimeError, json.JSONDecodeError) as exc:
            # Fail closed, but keep auditing the remaining locks so the
            # evidence names every stale sibling, not just the first.
            tail = " ".join(str(exc).splitlines()[-2:])
            failed_locks.append((label, tail))
    if not results:
        for label, tail in failed_locks:
            print("FAIL: %s: %s" % (label, tail), file=sys.stderr)
        return 2

    print("GPUI SPIKE LICENSE AUDIT")
    print("cargo: %s" % cargo_line)
    print("target: %s (cargo tree -e normal / normal,build; dev excluded)" % triple)
    print("strict-full: %s" % ("on" if strict_full else "off"))
    print("")
    print("== lock totals (lock vs metadata vs resolve; trees from cargo tree) ==")
    tot_lock = tot_meta = tot_resolve = tot_active = tot_normal = 0
    for res in results:
        delta = res["lock_total"] - res["meta_total"]
        status = "OK" if delta == 0 and res["lock_total"] == res["resolve_total"] else "MISMATCH"
        print("%s lock=%d metadata=%d resolve=%d normal-tree=%d active-tree=%d delta=%+d %s"
              % (res["label"], res["lock_total"], res["meta_total"], res["resolve_total"],
                 res["normal_total"], res["active_total"], delta, status))
        for note in res["unresolved"]:
            print("  unresolved: %s" % note)
        tot_lock += res["lock_total"]
        tot_meta += res["meta_total"]
        tot_resolve += res["resolve_total"]
        tot_active += res["active_total"]
        tot_normal += res["normal_total"]
    print("TOTAL locks=%d lock=%d metadata=%d resolve=%d normal-tree=%d active-tree=%d"
          % (len(results), tot_lock, tot_meta, tot_resolve, tot_normal, tot_active))

    census = Counter()
    unique = {}
    for res in results:
        for pkg in res["pkgs"].values():
            key = (pkg["name"], pkg["version"])
            unique[key] = pkg.get("license") or "<none>"
    for lic in unique.values():
        census[lic] += 1
    print("")
    print("== aggregate license census (unique name@version = %d) ==" % len(unique))
    for lic, count in sorted(census.items(), key=lambda kv: (-kv[1], kv[0])):
        print("%4d  %s" % (count, lic))

    print("")
    print("== active %s normal,build tree problems (gate) ==" % triple)
    active_lines = problem_lines(results, want_active=True)
    print("\n".join(active_lines) if active_lines else "NONE")

    print("")
    print("== authorized MPL-2.0 exceptions (tracked) ==")
    exc_lines = mpl_exception_lines(results)
    print("\n".join(exc_lines) if exc_lines else "NONE recorded")

    print("")
    print("== GPL text tracked separately (any branch, electable or not) ==")
    tracked = gpl_lines(results)
    print("\n".join(tracked) if tracked else "NONE")

    print("")
    print("== full-lock-only problems (not gate unless --strict-full) ==")
    full_lines = problem_lines(results, want_active=False)
    print("\n".join(full_lines) if full_lines else "NONE")

    if failed_locks:
        print("")
        print("== locks that could not be audited (fail closed) ==")
        for label, tail in failed_locks:
            print("- %s: %s" % (label, tail))

    unresolved_any = any(res["unresolved"] for res in results)
    gate_fail = (unresolved_any or bool(failed_locks) or bool(active_lines)
                 or (strict_full and bool(full_lines)))
    print("")
    if gate_fail:
        reasons = []
        if unresolved_any:
            reasons.append("unresolved lock/metadata/tree totals")
        if failed_locks:
            reasons.append("%d lock(s) failed cargo metadata/tree --locked" % len(failed_locks))
        if active_lines:
            reasons.append("active closure problems")
        if strict_full and full_lines:
            reasons.append("full-lock-only problems (--strict-full)")
        print("VERDICT: FAIL (%s)" % "; ".join(reasons))
        return 1
    print("VERDICT: PASS (active normal,build tree clean; "
          "full-lock-only problems listed above: %s)" % ("yes" if full_lines else "none"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

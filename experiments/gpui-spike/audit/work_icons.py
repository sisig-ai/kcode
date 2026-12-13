#!/usr/bin/env python3
"""Strict offline audit of the gpui spike work-log icons. Stdlib only.

Audits the 17 activity-kind marks embedded by
``native/src/transcript/cards/icons.rs`` against the exact tracked
repo sources they must resolve to under
``apps/mobile-nitro/src/ui/icons/``. Nothing is downloaded, redrawn,
regenerated, or launched; the mobile-nitro generator is not run.
Checks:

  * Model: ``ActivityKind`` in ``native/src/model.rs`` lists exactly
    the 17 expected kinds, in order.
  * Embedding: the pre-test part of ``icons.rs`` binds each kind, in
    model order, to exactly one ``include_bytes!`` resolving to its
    expected tracked source (direct paths only — no `include_str!`,
    no `.path(`/external assets, no URLs), and `icon` builds the
    16 px tinted `svg().data(...).text_color(...).size(px(16.))`.
  * Tracked: every expected source is a regular non-symlink file
    listed by `git ls-files` in this repo.
  * Safe: every source SVGs is well-formed, `viewBox="0 0 24 24"`,
    uses only inert shape elements (no image/script/use/foreign
    content, no href/src/style references), and its only URL text
    is the SVG xmlns identifier.
  * License/accounting: `native/assets/work/NOTICE.txt` is the only
    file in `assets/work/`, names every kind and source path plus
    the generator provenance (`apps/mobile-nitro/scripts/app-icons.ts`
    over `@tabler/icons-react-native`, incl. `IconRobot` for
    Delegate), and carries the Tabler MIT license verbatim from
    `apps/mobile/node_modules/@tabler/icons-react-native/LICENSE`.
  * Packaging: `native/scripts/build-app.sh` copies that NOTICE into
    the app Resources exactly once, before signing.

Output names files and counts only — never path data or file bytes.
Exit codes: 0 pass, 1 problems, 2 a required source could not be read.

Usage:
    python3 audit/work_icons.py [--repo-root DIR] [--spike-root DIR]
    python3 audit/work_icons.py --self-test
"""

import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

# ActivityKind order in crate::model; icons.rs must embed in this order.
KINDS = [
    "Reasoning", "Command", "Read", "Search", "Web", "Edit", "Mcp",
    "Tool", "Delegate", "Plan", "Todo", "Approval", "Question",
    "Notice", "Error", "Compaction", "Other",
]

ICONS_ROOT = "apps/mobile-nitro/src/ui/icons"
SOURCES = {
    "Reasoning": ICONS_ROOT + "/android/brain.svg",
    "Command": ICONS_ROOT + "/android/terminal2.svg",
    "Read": ICONS_ROOT + "/android/eye.svg",
    "Search": ICONS_ROOT + "/android/search.svg",
    "Web": ICONS_ROOT + "/android/world.svg",
    "Edit": ICONS_ROOT + "/android/edit.svg",
    "Mcp": ICONS_ROOT + "/android/plug.svg",
    "Tool": ICONS_ROOT + "/android/tool.svg",
    "Delegate": ICONS_ROOT + "/tabler-robot.svg",
    "Plan": ICONS_ROOT + "/android/list-numbers.svg",
    "Todo": ICONS_ROOT + "/android/check.svg",
    "Approval": ICONS_ROOT + "/android/shield-check.svg",
    "Question": ICONS_ROOT + "/android/message.svg",
    "Notice": ICONS_ROOT + "/android/bolt.svg",
    "Error": ICONS_ROOT + "/android/alert-circle.svg",
    "Compaction": ICONS_ROOT + "/android/refresh.svg",
    "Other": ICONS_ROOT + "/android/info-circle.svg",
}

NOTICE_COPY_LINE = (
    'cp assets/work/NOTICE.txt '
    '"$STAGED_APP/Contents/Resources/NOTICE.txt"'
)
SVG_XMLNS = 'xmlns="http://www.w3.org/2000/svg"'
SAFE_TAGS = {"svg", "path", "circle", "rect", "line", "polyline", "polygon"}


class Fatal(Exception):
    """A required source file could not be read (exit 2)."""


def read_required(path, label):
    try:
        return path.read_bytes()
    except OSError:
        raise Fatal("required source unreadable: %s" % label)


# ------------------------------------------------------------------ parsing

def enum_variants(model_text):
    """Variant identifiers of `pub enum ActivityKind`, in order."""
    match = re.search(r"pub enum ActivityKind \{(.*?)\n\}", model_text, re.S)
    if not match:
        return []
    return re.findall(r"^\s*([A-Z][A-Za-z0-9]*),", match.group(1), re.M)


def pretest_segment(rust_text):
    return rust_text.split("#[cfg(test)]", 1)[0]


def variant_order(segment):
    """`ActivityKind::X` names in order of appearance."""
    return re.findall(r"ActivityKind::([A-Za-z][A-Za-z0-9]*)", segment)


def svg_safe(data):
    """True when one source SVG is well-formed and inert."""
    try:
        text = data.decode("utf-8")
        root = ET.fromstring(data)
    except (UnicodeDecodeError, ET.ParseError):
        return False
    if root.tag.rsplit("}", 1)[-1] != "svg":
        return False
    if root.get("viewBox") != "0 0 24 24":
        return False
    # Outside the xmlns identifier, no URL or CSS reference may appear.
    if "http" in text.replace(SVG_XMLNS, ""):
        return False
    lowered = text.lower()
    if "url(" in lowered or "<script" in lowered or "<image" in lowered:
        return False
    seen_path = False
    for elem in root.iter():
        if elem.tag.rsplit("}", 1)[-1] not in SAFE_TAGS:
            return False
        if elem.tag.rsplit("}", 1)[-1] == "path":
            seen_path = True
        for attr, value in elem.attrib.items():
            local = attr.rsplit("}", 1)[-1].rsplit(":", 1)[-1]
            if local in ("href", "src", "style"):
                return False
            if "url(" in value.lower():
                return False
    return seen_path


def tracked_sources(repo_root, rel_paths):
    """Repo-relative paths `git ls-files` reports as tracked."""
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_root), "ls-files", "--", *rel_paths],
            capture_output=True, text=True, timeout=60, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        raise Fatal("required source unreadable: git ls-files")
    if proc.returncode != 0:
        raise Fatal("required source unreadable: git ls-files")
    return {line.strip() for line in proc.stdout.splitlines() if line.strip()}


# ------------------------------------------------------------------- audit

def audit(repo_root, spike_root):
    problems = []

    def problem(scope, reason):
        problems.append("%s: %s" % (scope, reason))

    icons_rs = (spike_root / "native" / "src" / "transcript"
                / "cards" / "icons.rs")
    work_dir = spike_root / "native" / "assets" / "work"
    notice_path = work_dir / "NOTICE.txt"
    model_rs = spike_root / "native" / "src" / "model.rs"
    build_sh = spike_root / "native" / "scripts" / "build-app.sh"
    if not icons_rs.is_file():
        raise Fatal("required source unreadable: icons.rs")
    if not work_dir.is_dir():
        raise Fatal("required source unreadable: assets/work directory")
    icons_text = read_required(icons_rs, "icons.rs").decode("utf-8", "replace")
    notice_text = read_required(notice_path, "NOTICE.txt").decode(
        "utf-8", "replace")
    model_text = read_required(model_rs, "model.rs").decode("utf-8", "replace")
    build_text = read_required(build_sh, "build-app.sh").decode(
        "utf-8", "replace")
    license_text = read_required(
        repo_root / "apps" / "mobile" / "node_modules"
        / "@tabler" / "icons-react-native" / "LICENSE",
        "Tabler LICENSE").decode("utf-8", "replace")

    counts = {"tracked": [0, 0], "embedded": [0, 0], "safe": [0, 0],
              "license": [0, 0]}

    def check(group):
        counts[group][1] += 1

        def ok(cond):
            if cond:
                counts[group][0] += 1
            return cond

        return ok

    # Model: exactly the 17 kinds, in the mapping order.
    if enum_variants(model_text) != KINDS:
        problem("model.rs", "ActivityKind is not the expected 17-kind list")

    # Embedding: kind binds each include to its expected source, in order.
    segment = pretest_segment(icons_text)
    if variant_order(segment) != KINDS:
        problem("icons.rs", "kind bindings are not the 17 kinds in order")
    includes = re.findall(r'include_bytes!\(\s*"([^"]+)"\s*\)', segment)
    icons_dir = icons_rs.parent
    resolved = [(icons_dir / inc).resolve() for inc in includes]
    expected_paths = [(repo_root / SOURCES[k]).resolve() for k in KINDS]
    icons_root_resolved = (repo_root / ICONS_ROOT).resolve()
    for kind, path in zip(KINDS, resolved):
        ok = check("embedded")
        if path != (repo_root / SOURCES[kind]).resolve():
            problem("icons.rs", "%s does not embed its expected source" % kind)
            continue
        try:
            path.relative_to(icons_root_resolved)
        except ValueError:
            problem("icons.rs", "%s embeds outside the icon sources" % kind)
            continue
        ok(True)
    if len(includes) != len(KINDS):
        problem("icons.rs", "%d include_bytes!, want %d"
                % (len(includes), len(KINDS)))
    for path in resolved[len(KINDS):]:
        problem("icons.rs", "extra include_bytes! beyond the 17 kinds")
    if not re.search(
            r"pub\(super\) fn icon\(kind:\s*(?:crate::model::)?ActivityKind,"
            r"\s+color: u32\)\s*->\s*(?:gpui::)?AnyElement", segment):
        problem("icons.rs", "icon() is not the pub(super) tinted signature")
    for needle in (".data(bytes(kind))", ".text_color(rgb(color))",
                   ".size(px(16.))"):
        if needle not in segment:
            problem("icons.rs", "missing %s in icon()" % needle)
    for banned in ("include_str!", "external_path", ".path(",
                   "http://", "https://"):
        if banned in segment:
            problem("icons.rs", "external/banned asset reference: %s" % banned)

    # Tracked sources, on disk as regular non-symlink files.
    rel_paths = [SOURCES[k] for k in KINDS]
    tracked = tracked_sources(repo_root, rel_paths)
    for kind in KINDS:
        ok = check("tracked")
        rel = SOURCES[kind]
        src = repo_root / rel
        if rel not in tracked:
            problem(kind, "source is not tracked: %s" % rel)
            continue
        if src.is_symlink() or not src.is_file():
            problem(kind, "source is not a regular file: %s" % rel)
            continue
        ok(True)

    # Safe SVG content for every expected source.
    for kind in KINDS:
        ok = check("safe")
        src = repo_root / SOURCES[kind]
        if src.is_symlink() or not src.is_file():
            problem(kind, "source missing for safety check: %s"
                    % SOURCES[kind])
            continue
        if not svg_safe(src.read_bytes()):
            problem(kind, "unsafe or malformed SVG: %s" % SOURCES[kind])
            continue
        ok(True)

    # NOTICE inventory, source list, provenance, verbatim license.
    work_entries = sorted(work_dir.iterdir(), key=lambda p: p.name)
    actual = []
    for entry in work_entries:
        if entry.is_symlink() or not entry.is_file():
            problem(entry.name, "not a regular file (symlink or directory)")
            continue
        actual.append(entry.name)
    if actual != ["NOTICE.txt"]:
        problem("assets/work", "holds %r, want exactly NOTICE.txt" % actual)
    for phrase in [SOURCES[k] for k in KINDS] + KINDS + [
            "apps/mobile-nitro/scripts/app-icons.ts",
            "@tabler/icons-react-native",
            "apps/mobile/src/components/ui/AppSymbol.android.tsx",
            "androidSymbols.ts",
            "Generated by scripts/app-icons.ts",
            "IconRobot",
            "tabler-robot.svg",
            "MIT License",
    ]:
        ok = check("license")
        if phrase not in notice_text:
            problem("NOTICE.txt", "missing source/provenance note: %s" % phrase)
            continue
        ok(True)
    ok = check("license")
    if license_text.rstrip("\n") not in notice_text:
        problem("NOTICE.txt", "Tabler MIT license is not verbatim")
    else:
        ok(True)

    # Packaging: NOTICE copied into Resources exactly once, pre-signing.
    if build_text.count(NOTICE_COPY_LINE) != 1:
        problem("build-app.sh", "want exactly one NOTICE copy into Resources")
    copy_at = build_text.find(NOTICE_COPY_LINE)
    sign_at = build_text.find("codesign --force")
    if copy_at < 0 or sign_at < 0 or copy_at > sign_at:
        problem("build-app.sh", "NOTICE copy is not before signing")

    return problems, counts


def self_test():
    good = (b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">'
            b'<path d="M0 0h24v24H0z"/></svg>')
    assert svg_safe(good)
    assert not svg_safe(b'<svg viewBox="0 0 24 24"><image href="x"/></svg>')
    assert not svg_safe(b'<svg viewBox="0 0 24 24"><path d="M0" '
                        b'style="fill:url(http://e/x)"/></svg>')
    assert not svg_safe(b'<svg viewBox="0 0 16 16"><path d="M0"/></svg>')
    assert not svg_safe(b"not xml")
    fake_model = "pub enum ActivityKind {\n    Reasoning,\n    Other,\n}\n"
    assert enum_variants(fake_model) == ["Reasoning", "Other"]
    assert variant_order("ActivityKind::Read x ActivityKind::Web") == [
        "Read", "Web"]
    assert len(KINDS) == 17 and len(set(SOURCES.values())) == 17
    assert [SOURCES[k] for k in KINDS][8].endswith("tabler-robot.svg")
    print("self-test OK (svg safety, enum/variant parsing, inventory)")


def main(argv):
    repo_root = None
    spike_root = None
    selftest = False
    it = iter(range(len(argv)))
    for i in it:
        arg = argv[i]
        if arg == "--self-test":
            selftest = True
        elif arg == "--repo-root":
            repo_root = Path(argv[next(it)]).expanduser()
        elif arg == "--spike-root":
            spike_root = Path(argv[next(it)]).expanduser()
        else:
            print("unknown argument: %s" % arg, file=sys.stderr)
            return 2
    if selftest:
        self_test()
        return 0
    # audit/ -> gpui-spike/ (spike root) -> experiments/ -> repo root.
    script_dir = Path(__file__).resolve().parent
    spike_root = (spike_root or script_dir.parent).resolve()
    repo_root = (repo_root or spike_root.parent.parent).resolve()

    try:
        problems, counts = audit(repo_root, spike_root)
    except Fatal as exc:
        print("FAIL: %s" % exc, file=sys.stderr)
        return 2

    print("GPUI SPIKE WORK ICON AUDIT")
    print("kinds=%d sources=%d (16 android/*.svg + tabler-robot.svg)"
          % (len(KINDS), len(SOURCES)))
    print("tracked-in-repo: %d/%d files" % tuple(counts["tracked"]))
    print("embedded-in-icons.rs: %d/%d kinds, in model order"
          % tuple(counts["embedded"]))
    print("safe-self-contained-svg: %d/%d files" % tuple(counts["safe"]))
    print("license-accounted-in-NOTICE.txt: %d/%d notes "
          "(Tabler MIT verbatim)" % tuple(counts["license"]))
    print("packaging: build-app.sh copies NOTICE.txt into Resources "
          "before signing")
    print("")
    if problems:
        print("problems (%d):" % len(problems))
        for line in problems:
            print("- %s" % line)
        print("VERDICT: FAIL")
        return 1
    print("problems: NONE")
    print("VERDICT: PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

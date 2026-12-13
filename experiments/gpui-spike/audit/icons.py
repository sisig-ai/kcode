#!/usr/bin/env python3
"""Strict offline audit of the gpui spike provider marks. Stdlib only.

Audits experiments/gpui-spike/native/assets/provider/ (27 asset files,
14 distinct marks, plus the final NOTICE.md) against the exact repo
sources named in that NOTICE. Nothing is downloaded, redrawn, or
regenerated; the mobile-nitro generator is not run. Checks:

  * Inventory: the directory holds exactly the 27 expected assets and
    NOTICE.md — no extra, missing, directory, or symlink entries.
  * Byte-verbatim group (17 files): acpRegistry, claudeAgent, fx,
    grok, kiro, muse, opencode, pi (light+dark) and antigravity.png
    are byte-identical to the same-named exports in
    apps/mobile-nitro/src/features/modelPicker/icons/. The bitmap is
    also byte-identical to apps/mobile/assets/antigravity.png and to
    the base64 data URL embedded in apps/web Icons.tsx.
  * Fill-adjusted group (4 files): codex and cursor keep the nitro
    export's path data verbatim (codex also matches the web OpenAI
    path, cursor also matches packages/provider-cursor icon paths)
    and differ from the export by exactly one fill value, replaced
    with the web fill: codex #000000/#FFFFFF from
    ProviderInstanceIcon text-black/dark:text-white, cursor
    #0F0F0F/#F5F5F5 from the provider-cursor client definition.
  * Simple Icons group (6 files): anthropic, ollama, openrouter
    (light+dark) reproduce the web SVG path verbatim from Icons.tsx
    components, in the generator wrapper, with the web
    text-black (#000000) / dark:text-white (#FFFFFF) fills. The
    openrouter glyph must not be the mobile-nitro brand glyph.
  * Embedding: native/src/poc/marks.rs lists exactly the 14 marks in
    PROVIDERS and ENTRIES, binding each name to its expected
    light/dark files, and every include_bytes! in the file resolves
    to the expected assets (antigravity.png twice, all others once).
  * License notes: repo LICENSE is MIT (T3 Tools Inc.); NOTICE.md
    states the MIT source, the CC0-1.0 Simple Icons paths, and that
    provider trademarks remain their owners' property.

Output names files and counts only — never path data or file bytes.
Exit codes: 0 pass, 1 problems, 2 a required source could not be read.

Usage:
    python3 audit/icons.py [--repo-root DIR] [--spike-root DIR]
    python3 audit/icons.py --self-test
"""

import base64
import re
import sys
import xml.etree.ElementTree as ET
from collections import Counter
from pathlib import Path

# The 14 distinct marks, in marks.rs PROVIDERS order.
MARKS = [
    "acpRegistry", "antigravity", "anthropic", "claudeAgent", "codex",
    "cursor", "fx", "grok", "kiro", "muse", "ollama", "opencode",
    "openrouter", "pi",
]
# Marks whose assets are byte-identical to the mobile-nitro exports.
BYTE_MARKS = [
    "acpRegistry", "claudeAgent", "fx", "grok", "kiro", "muse",
    "opencode", "pi",
]
# Mark -> web Icons.tsx component for the Simple Icons group.
SIMPLE_ICONS = {
    "anthropic": "AnthropicIcon",
    "ollama": "OllamaIcon",
    "openrouter": "OpenRouterIcon",
}
WEB_TEXT_BLACK = "#000000"   # text-black
WEB_DARK_WHITE = "#FFFFFF"   # dark:text-white


def expected_files(mark):
    """(light, dark) asset filenames for one mark."""
    if mark == "antigravity":
        return ("antigravity.png", "antigravity.png")
    return ("%s-light.svg" % mark, "%s-dark.svg" % mark)


EXPECTED_ASSETS = sorted({f for m in MARKS for f in expected_files(m)})


class Fatal(Exception):
    """A required source file could not be read (exit 2)."""


def read_required(path, label):
    try:
        return path.read_bytes()
    except OSError:
        raise Fatal("required source unreadable: %s" % label)


# ------------------------------------------------------------------ parsing

def svg_paths(text):
    return re.findall(r'\bd="([^"]+)"', text)


def svg_fills(text):
    # fill-rule="..." does not match: fill must be followed by =".
    return re.findall(r'\bfill="([^"]+)"', text)


def svg_viewbox(text):
    match = re.search(r'viewBox="([^"]+)"', text)
    return match.group(1) if match else None


def component_block(icons_text, name):
    """The `export const NAME ...` block, up to the next top-level const."""
    start = icons_text.find("export const %s" % name)
    if start < 0:
        return None
    nxt = re.search(r"\n(?:export const|const) ", icons_text[start + 10:])
    end = start + 10 + nxt.start() if nxt else len(icons_text)
    return icons_text[start:end]


def web_theme_fills(provider_instance_text, driver):
    """(light, dark) hex fills from a text-black dark:text-white entry."""
    match = re.search(
        r'ProviderDriverKind\.make\("%s"\)\]: "([^"]+)"' % re.escape(driver),
        provider_instance_text)
    if not match or match.group(1).split() != ["text-black", "dark:text-white"]:
        return None
    return (WEB_TEXT_BLACK, WEB_DARK_WHITE)


def fill_adjusted(nitro_bytes, asset_bytes, old_fill, new_fill):
    """True when asset is nitro with its single fill value replaced."""
    return (old_fill != new_fill
            and nitro_bytes.count(old_fill.encode()) == 1
            and nitro_bytes.replace(old_fill.encode(), new_fill.encode())
            == asset_bytes)


# --------------------------------------------------------------------- audit

def audit(repo_root, spike_root):
    problems = []

    def problem(scope, reason):
        problems.append("%s: %s" % (scope, reason))

    assets_dir = spike_root / "native" / "assets" / "provider"
    nitro_dir = (repo_root / "apps" / "mobile-nitro" / "src" / "features"
                 / "modelPicker" / "icons")
    if not assets_dir.is_dir():
        raise Fatal("required source unreadable: assets directory")
    notice_path = assets_dir / "NOTICE.md"
    notice_bytes = read_required(notice_path, "NOTICE.md")
    marks_rs = read_required(
        spike_root / "native" / "src" / "poc" / "marks.rs", "marks.rs"
    ).decode("utf-8", "replace")
    icons_text = read_required(
        repo_root / "apps" / "web" / "src" / "components" / "Icons.tsx",
        "Icons.tsx").decode("utf-8", "replace")
    instance_text = read_required(
        repo_root / "apps" / "web" / "src" / "components" / "chat"
        / "ProviderInstanceIcon.tsx",
        "ProviderInstanceIcon.tsx").decode("utf-8", "replace")
    cursor_text = read_required(
        repo_root / "packages" / "provider-cursor" / "src" / "client.ts",
        "provider-cursor client").decode("utf-8", "replace")
    license_text = read_required(
        repo_root / "LICENSE", "LICENSE").decode("utf-8", "replace")

    counts = {"byte": [0, 0], "fill": [0, 0], "simple": [0, 0]}

    def check(group):
        counts[group][1] += 1

        def ok(cond):
            if cond:
                counts[group][0] += 1
            return cond

        return ok

    # Inventory: exactly the 27 assets plus NOTICE.md, nothing else.
    entries = sorted(assets_dir.iterdir(), key=lambda p: p.name)
    actual = []
    for entry in entries:
        if entry.is_symlink() or not entry.is_file():
            problem(entry.name, "not a regular file (symlink or directory)")
            continue
        if entry.name != "NOTICE.md":
            actual.append(entry.name)
    for name in EXPECTED_ASSETS:
        if name not in actual:
            problem(name, "missing asset")
    for name in actual:
        if name not in EXPECTED_ASSETS:
            problem(name, "extra asset")
    asset_bytes = {}
    for name in actual:
        if name in EXPECTED_ASSETS:
            asset_bytes[name] = read_required(assets_dir / name, name)

    # License notes in NOTICE.md, LICENSE, and the Icons.tsx CC0 comment.
    flat_notice = " ".join(notice_bytes.decode("utf-8", "replace").split())
    for phrase in (
        "KCode source is MIT © 2026 T3 Tools Inc.",
        "CC0-1.0",
        "Simple Icons paths (anthropic, ollama, openrouter) are CC0-1.0",
        "Provider trademarks and logos remain the property of "
        "their respective owners",
        "No asset was downloaded and no logo was redrawn",
    ):
        if phrase not in flat_notice:
            problem("NOTICE.md", "missing required license/provenance note")
    if "MIT License" not in license_text \
            or "Copyright (c) 2026 T3 Tools Inc." not in license_text:
        problem("LICENSE", "repo license is not MIT (T3 Tools Inc.)")
    if "Brand marks from Simple Icons (CC0)" not in icons_text:
        problem("Icons.tsx", "Simple Icons CC0 comment missing")

    # Embedding in marks.rs: PROVIDERS, ENTRIES bindings, include_bytes!.
    prov_match = re.search(
        r"pub const PROVIDERS: &\[&str\] = &\[(.*?)\];", marks_rs, re.S)
    providers = re.findall(r'"([^"]+)"', prov_match.group(1)) if prov_match else []
    if providers != MARKS:
        problem("marks.rs", "PROVIDERS is not the expected 14-mark list")
    entry_re = re.compile(
        r'Entry \{\s+name: "([^"]+)",\s+'
        r'light: include_bytes!\("([^"]+)"\),\s+'
        r'dark: include_bytes!\("([^"]+)"\),')
    bindings = entry_re.findall(marks_rs)
    if [b[0] for b in bindings] != MARKS:
        problem("marks.rs", "ENTRIES names are not the expected 14 marks")
    for name, light, dark in bindings:
        want_light, want_dark = expected_files(name)
        if Path(light).name != want_light or Path(dark).name != want_dark:
            problem("marks.rs", "%s entry does not bind its expected files"
                    % name)
    marks_dir = spike_root / "native" / "src" / "poc"
    includes = re.findall(r'include_bytes!\("([^"]+)"\)', marks_rs)
    resolved = Counter((marks_dir / inc).resolve() for inc in includes)
    want_paths = {name: (assets_dir / name).resolve()
                  for name in EXPECTED_ASSETS}
    for name, path in want_paths.items():
        want_count = 2 if name == "antigravity.png" else 1
        if resolved.get(path, 0) != want_count:
            problem("marks.rs", "%s embedded %d times, want %d"
                    % (name, resolved.get(path, 0), want_count))
    for path, count in resolved.items():
        if path not in want_paths.values():
            problem("marks.rs", "include_bytes! of a non-provider asset")

    # SVG well-formedness and the PNG signature (all expected assets).
    for name in EXPECTED_ASSETS:
        data = asset_bytes.get(name)
        if data is None:
            continue
        if name.endswith(".svg"):
            try:
                root = ET.fromstring(data)
                wellformed = root.tag.rsplit("}", 1)[-1] == "svg"
            except ET.ParseError:
                wellformed = False
            if not wellformed:
                problem(name, "malformed SVG")
        elif not data.startswith(b"\x89PNG\r\n\x1a\n"):
            problem(name, "missing PNG signature")
        else:
            # Byte group below also compares this file to its origins.
            pass

    # Byte-verbatim group against the mobile-nitro exports.
    byte_files = [f for m in BYTE_MARKS for f in expected_files(m)]
    byte_files.append("antigravity.png")
    for name in byte_files:
        ok = check("byte")
        nitro_path = nitro_dir / name
        if name not in asset_bytes:
            problem(name, "missing asset (byte group)")
            continue
        if not nitro_path.is_file() or nitro_path.is_symlink():
            problem(name, "mobile-nitro export missing")
            continue
        if nitro_path.read_bytes() != asset_bytes[name]:
            problem(name, "differs from mobile-nitro export")
            continue
        ok(True)
    # Antigravity bitmap origins: mobile app file and web data URL.
    mobile_png = repo_root / "apps" / "mobile" / "assets" / "antigravity.png"
    b64_match = re.search(
        r'ANTIGRAVITY_ICON_DATA_URL =\s*\n\s*"data:image/png;base64,([^"]+)"',
        icons_text)
    origin_ok = True
    spike_png = asset_bytes.get("antigravity.png")
    if spike_png is None or not mobile_png.is_file() \
            or mobile_png.read_bytes() != spike_png:
        origin_ok = False
    if b64_match is None or spike_png is None:
        origin_ok = False
    else:
        try:
            origin_ok = origin_ok \
                and base64.b64decode(b64_match.group(1)) == spike_png
        except Exception:
            origin_ok = False
    if not origin_ok:
        problem("antigravity.png",
                "bitmap differs from mobile asset or web data URL")

    # Fill-adjusted group: paths verbatim, exactly one fill replaced.
    cursor_fill = re.search(
        r'fill: \{\s*light: "([^"]+)",\s*dark: "([^"]+)"\s*\}', cursor_text)
    cursor_paths = re.findall(r'\bd: "([^"]+)"', cursor_text)
    cursor_viewbox = re.search(r'viewBox: "([^"]+)"', cursor_text)
    openai_block = component_block(icons_text, "OpenAI")
    fill_sources = {
        "codex": web_theme_fills(instance_text, "codex"),
        "cursor": (cursor_fill.group(1), cursor_fill.group(2))
        if cursor_fill and len(re.findall(r"fill: \{", cursor_text)) == 1
        else None,
    }
    for mark in ("codex", "cursor"):
        fills = fill_sources[mark]
        if fills is None:
            problem(mark, "web fill source not found")
            continue
        for theme, new_fill in (("light", fills[0]), ("dark", fills[1])):
            ok = check("fill")
            name = "%s-%s.svg" % (mark, theme)
            nitro_path = nitro_dir / name
            if name not in asset_bytes or not nitro_path.is_file() \
                    or nitro_path.is_symlink():
                problem(name, "missing asset or mobile-nitro export")
                continue
            asset_text = asset_bytes[name].decode("utf-8", "replace")
            nitro_bytes = nitro_path.read_bytes()
            nitro_text = nitro_bytes.decode("utf-8", "replace")
            nitro_fills = svg_fills(nitro_text)
            if svg_paths(asset_text) != svg_paths(nitro_text) \
                    or svg_viewbox(asset_text) != svg_viewbox(nitro_text) \
                    or svg_fills(asset_text) != [new_fill] \
                    or len(nitro_fills) != 1 \
                    or not fill_adjusted(nitro_bytes, asset_bytes[name],
                                         nitro_fills[0], new_fill):
                problem(name, "paths differ from export, or fills are not "
                              "the web fills with only the fill changed")
                continue
            if mark == "codex" and (
                    openai_block is None
                    or svg_paths(asset_text) != svg_paths(openai_block)):
                problem(name, "path differs from web OpenAI path")
                continue
            if mark == "cursor" and (
                    svg_paths(asset_text) != cursor_paths
                    or not cursor_viewbox
                    or svg_viewbox(asset_text) != cursor_viewbox.group(1)):
                problem(name, "path differs from provider-cursor icon path")
                continue
            ok(True)

    # Simple Icons group: verbatim web path + web fills, exact wrapper.
    for mark, component in SIMPLE_ICONS.items():
        block = component_block(icons_text, component)
        fills = web_theme_fills(instance_text, mark)
        src_paths = svg_paths(block) if block else []
        src_viewbox = svg_viewbox(block) if block else None
        parts = src_viewbox.split(" ") if src_viewbox else []
        if fills is None or len(src_paths) != 1 or len(parts) != 4:
            problem(mark, "web Simple Icons source or fills not found")
            continue
        for theme, fill in (("light", fills[0]), ("dark", fills[1])):
            ok = check("simple")
            name = "%s-%s.svg" % (mark, theme)
            expected = (
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="%s" '
                'width="%s" height="%s"><path d="%s" fill="%s"/></svg>\n'
                % (src_viewbox, parts[2], parts[3], src_paths[0], fill))
            if name not in asset_bytes:
                problem(name, "missing asset (simple-icons group)")
                continue
            if asset_bytes[name].decode("utf-8", "replace") != expected:
                problem(name, "path, wrapper, or web fill differs from "
                              "Icons.tsx source")
                continue
            ok(True)
    # openrouter must be the Simple Icons glyph, not the nitro brand glyph.
    nitro_or = nitro_dir / "openrouter-light.svg"
    spike_or = asset_bytes.get("openrouter-light.svg")
    if nitro_or.is_file() and spike_or is not None:
        nitro_ds = svg_paths(nitro_or.read_bytes().decode("utf-8", "replace"))
        if svg_paths(spike_or.decode("utf-8", "replace")) == nitro_ds:
            problem("openrouter-light.svg",
                    "uses the mobile-nitro brand glyph, want Simple Icons")

    return problems, counts


def self_test():
    # Component block slicing stops at the next top-level const.
    fake_icons = (
        'export const AIcon: Icon = ({ className }) => (\n'
        '  <svg viewBox="0 0 24 24"><path d="AAA" /></svg>\n'
        ');\n'
        'export const BIcon: Icon = ({ className }) => (\n'
        '  <svg viewBox="0 0 24 24"><path d="BBB" /></svg>\n'
        ');\n'
        'const OTHER = 1;\n')
    block = component_block(fake_icons, "AIcon")
    assert block is not None and svg_paths(block) == ["AAA"], block
    assert svg_paths(component_block(fake_icons, "BIcon")) == ["BBB"]
    assert component_block(fake_icons, "Nope") is None
    # fill extraction ignores fill-rule; path extraction is exact.
    svg = '<path d="M0 0" fill="#000000" fill-rule="evenodd"/>'
    assert svg_fills(svg) == ["#000000"], svg_fills(svg)
    assert svg_paths(svg) == ["M0 0"]
    # Web theme fill translation requires the exact class pair.
    inst = '[ProviderDriverKind.make("codex")]: "text-black dark:text-white",'
    assert web_theme_fills(inst, "codex") == ("#000000", "#FFFFFF")
    assert web_theme_fills(inst, "cursor") is None
    inst_bad = '[ProviderDriverKind.make("codex")]: "text-red-500",'
    assert web_theme_fills(inst_bad, "codex") is None
    # Single-fill replacement reconstruction.
    nitro_b = b'<path d="M0" fill="#0D0D0D"/>'
    assert fill_adjusted(nitro_b, b'<path d="M0" fill="#000000"/>',
                         "#0D0D0D", "#000000")
    assert not fill_adjusted(nitro_b, b'<path d="M1" fill="#000000"/>',
                             "#0D0D0D", "#000000")
    assert not fill_adjusted(nitro_b, nitro_b, "#0D0D0D", "#000000")
    # Expected inventory is 27 files over 14 marks.
    assert len(MARKS) == 14 and len(set(MARKS)) == 14
    assert len(EXPECTED_ASSETS) == 27, EXPECTED_ASSETS
    assert expected_files("antigravity") == ("antigravity.png",
                                             "antigravity.png")
    print("self-test OK (block, fills, reconstruction, inventory)")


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

    print("GPUI SPIKE PROVIDER ICON AUDIT")
    print("assets=27 marks=14 (13 svg pairs + antigravity.png)")
    print("byte-identical-to-mobile-nitro: %d/%d files"
          % (counts["byte"][0], counts["byte"][1]))
    print("fill-adjusted-codex-cursor: %d/%d files "
          "(paths verbatim, only web fills changed)"
          % (counts["fill"][0], counts["fill"][1]))
    print("simple-icons-web-verbatim: %d/%d files "
          "(Icons.tsx paths, text-black/dark:text-white fills)"
          % (counts["simple"][0], counts["simple"][1]))
    print("embedded-in-marks.rs: 14 entries, 27 assets, "
          "28 include_bytes! (antigravity.png x2)")
    print("license: repo MIT (LICENSE); Simple Icons paths CC0-1.0; "
          "provider trademarks remain their owners' property")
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

#!/usr/bin/env python3
"""Generate KCode's raster brand icons from vector geometry.

Run from the repository root:

    python3 scripts/generate-kcode-icons.py

The KCode mark is a geometric K monogram: a thick vertical stem, two straight
diagonal arms, and a lime accent on the lower arm. Every raster brand icon in
``assets/`` is redrawn here from polygons, superellipse masks, and rounded
rectangles - no bitmap fonts, no external design tools - so the fork can
regenerate its icons after upstream updates with nothing but Python 3 and
Pillow installed.

Only raster assets are produced. The hand-authored SVG brand files
(``assets/prod/logo.svg``, ``Icon Composer`` layers, wordmark components, DMG
backgrounds) are edited by hand and share the same 128-unit design grid, so the
numbers below are the single source of truth for the mark's proportions.
"""

from __future__ import annotations

import io
import struct
from dataclasses import dataclass
from math import cos, sin
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

REPO_ROOT = Path.cwd()

# ---------------------------------------------------------------------------
# Vector geometry
# ---------------------------------------------------------------------------

# Design grid shared with the SVG brand files. The mark is drawn on a 128-unit
# artboard; the glyph itself occupies x 42.5..85.5, y 35..93 (43 x 58 units).
DESIGN = 128.0

# Vertical stem: full height of the mark.
STEM = ((42.5, 35.0), (58.5, 35.0), (58.5, 93.0), (42.5, 93.0))
# Upper arm: leaves the stem around its middle and rises to the cap line, with a
# small notch between the arms so the junction still reads as a K at 16px.
UPPER_ARM = ((58.5, 50.0), (85.5, 35.0), (85.5, 50.0), (58.5, 65.0))
# Lower arm: mirror of the upper arm around the glyph's horizontal center.
LOWER_ARM = ((58.5, 63.0), (85.5, 78.0), (85.5, 93.0), (58.5, 78.0))

# Fraction of the artboard the mark is scaled to inside an app-icon tile, plus a
# small optical bump for the tiny favicon renditions.
GLYPH_SCALE = 1.34
SMALL_GLYPH_SCALE = 1.48

INK = "#FAFAFA"
ACCENT = "#A3E635"


@dataclass(frozen=True)
class Theme:
    """Channel palette: a dark tile gradient plus the K's two inks."""

    top: str
    bottom: str
    ink: str = INK
    accent: str = ACCENT


THEMES = {
    # Production: near-black squircle, the canonical KCode icon.
    "prod": Theme(top="#181818", bottom="#050505"),
    # Development: same mark on a dark blue-grey tile.
    "dev": Theme(top="#18232F", bottom="#0B1218"),
    # Nightly: same mark on a deep purple tile.
    "nightly": Theme(top="#261845", bottom="#100A20"),
}


@dataclass(frozen=True)
class Output:
    path: str
    size: int
    # "macos": 824px squircle inset 100px with Icon Composer's shadow.
    # "full": full-bleed square (iOS / Linux / apple-touch, masked by the OS).
    # "rounded": full-bleed square with softened corners (favicons, ICOs).
    mode: str
    theme: str


#: ICO renditions, matching ``WINDOWS_ICON_SIZES`` in scripts/lib/icon-export.ts.
ICO_SIZES = (16, 24, 32, 48, 64, 128, 256)

PNG_OUTPUTS = (
    Output("assets/prod/black-macos-1024.png", 1024, "macos", "prod"),
    Output("assets/prod/black-ios-1024.png", 1024, "full", "prod"),
    Output("assets/prod/black-universal-1024.png", 1024, "full", "prod"),
    Output("assets/prod/kcode-black-web-favicon-16x16.png", 16, "rounded", "prod"),
    Output("assets/prod/kcode-black-web-favicon-32x32.png", 32, "rounded", "prod"),
    Output("assets/prod/kcode-black-web-apple-touch-180.png", 180, "full", "prod"),
    Output("assets/dev/blueprint-macos-1024.png", 1024, "macos", "dev"),
    Output("assets/dev/blueprint-ios-1024.png", 1024, "full", "dev"),
    Output("assets/dev/blueprint-universal-1024.png", 1024, "full", "dev"),
    Output("assets/dev/blueprint-web-favicon-16x16.png", 16, "rounded", "dev"),
    Output("assets/dev/blueprint-web-favicon-32x32.png", 32, "rounded", "dev"),
    Output("assets/dev/blueprint-web-apple-touch-180.png", 180, "full", "dev"),
    Output("assets/nightly/nightly-macos-1024.png", 1024, "macos", "nightly"),
    Output("assets/nightly/nightly-ios-1024.png", 1024, "full", "nightly"),
    Output("assets/nightly/nightly-universal-1024.png", 1024, "full", "nightly"),
    Output("assets/nightly/nightly-web-favicon-16x16.png", 16, "rounded", "nightly"),
    Output("assets/nightly/nightly-web-favicon-32x32.png", 32, "rounded", "nightly"),
    Output("assets/nightly/nightly-web-apple-touch-180.png", 180, "full", "nightly"),
)

ICO_OUTPUTS = (
    ("assets/prod/kcode-black-web-favicon.ico", "prod"),
    ("assets/prod/kcode-black-windows.ico", "prod"),
    ("assets/dev/blueprint-web-favicon.ico", "dev"),
    ("assets/dev/blueprint-windows.ico", "dev"),
    ("assets/nightly/nightly-web-favicon.ico", "nightly"),
    ("assets/nightly/nightly-windows.ico", "nightly"),
)


# ---------------------------------------------------------------------------
# Drawing helpers
# ---------------------------------------------------------------------------


def _rgb(value: str) -> tuple[int, int, int]:
    value = value.lstrip("#")
    return tuple(int(value[i : i + 2], 16) for i in (0, 2, 4))  # type: ignore[return-value]


def _gradient(width: int, height: int, top: str, bottom: str) -> Image.Image:
    """Vertical two-stop gradient, rendered at 256 rows and scaled up."""
    first, last = _rgb(top), _rgb(bottom)
    strip = Image.new("RGB", (1, 256))
    pixels = strip.load()
    for y in range(256):
        t = y / 255
        pixels[0, y] = tuple(round(a + (b - a) * t) for a, b in zip(first, last))
    return strip.resize((width, height), Image.Resampling.BILINEAR)


def _squircle_points(
    box: tuple[float, float, float, float], exponent: float, steps: int
) -> list[tuple[float, float]]:
    """Superellipse outline approximating Apple's continuous-corner squircle."""
    x0, y0, x1, y1 = box
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    rx, ry = (x1 - x0) / 2, (y1 - y0) / 2
    power = 2.0 / exponent
    points = []
    for step in range(steps):
        angle = 2.0 * 3.141592653589793 * step / steps
        cos_a, sin_a = cos(angle), sin(angle)
        points.append(
            (
                cx + rx * _signed_pow(cos_a, power),
                cy + ry * _signed_pow(sin_a, power),
            )
        )
    return points


def _signed_pow(value: float, power: float) -> float:
    return (1.0 if value >= 0 else -1.0) * abs(value) ** power


def _tile_mask(size: int, mode: str) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    if mode == "macos":
        inset = size * 100 / 1024
        draw.polygon(
            _squircle_points((inset, inset, size - inset, size - inset), 5.0, 2048),
            fill=255,
        )
    elif mode == "full":
        draw.rectangle((0, 0, size, size), fill=255)
    elif mode == "rounded":
        radius = size * 0.2
        draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    else:  # pragma: no cover - configuration error
        raise ValueError(f"unknown icon mode: {mode}")
    return mask


def _glyph_polygons(size: int) -> tuple[list[tuple[float, float]], ...]:
    center = size / 2
    scale = SMALL_GLYPH_SCALE if size <= 32 else GLYPH_SCALE
    factor = size / DESIGN * scale

    def project(points):
        return [
            ((x - DESIGN / 2) * factor + center, (y - DESIGN / 2) * factor + center)
            for x, y in points
        ]

    return tuple(project(points) for points in (STEM, UPPER_ARM, LOWER_ARM))


def _draw_glyph(canvas: Image.Image, theme: Theme) -> None:
    size = canvas.width
    stem, upper, lower = _glyph_polygons(size)
    draw = ImageDraw.Draw(canvas)
    draw.polygon(stem, fill=_rgb(theme.ink) + (255,))
    draw.polygon(upper, fill=_rgb(theme.ink) + (255,))
    draw.polygon(lower, fill=_rgb(theme.accent) + (255,))


def render_icon(size: int, theme: Theme, mode: str) -> Image.Image:
    """Render one icon at ``size`` px with supersampled vector geometry."""
    supersample = 8 if size <= 64 else 4 if size <= 256 else 3
    canvas_px = size * supersample

    mask = _tile_mask(canvas_px, mode)
    fill = _gradient(canvas_px, canvas_px, theme.top, theme.bottom).convert("RGBA")
    tile = Image.new("RGBA", (canvas_px, canvas_px), (0, 0, 0, 0))
    tile.paste(fill, (0, 0), mask)

    _draw_glyph(tile, theme)

    canvas = Image.new("RGBA", (canvas_px, canvas_px), (0, 0, 0, 0))
    if mode == "macos":
        shadow = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
        shadow.putalpha(mask.filter(ImageFilter.GaussianBlur(canvas_px * 0.022)).point(
            lambda value: round(value * 0.42)
        ))
        canvas.alpha_composite(shadow, (0, round(canvas_px * 0.011)))
    canvas.alpha_composite(tile)

    return canvas.resize((size, size), Image.Resampling.LANCZOS)


def write_png(path: Path, image: Image.Image) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, format="PNG", optimize=True)


def write_ico(path: Path, images: dict[int, Image.Image]) -> None:
    """Write a modern PNG-compressed ICO holding every rendition natively."""
    entries = []
    for size in ICO_SIZES:
        buffer = io.BytesIO()
        images[size].save(buffer, format="PNG", optimize=True)
        entries.append((size, buffer.getvalue()))

    header = struct.pack("<HHH", 0, 1, len(entries))
    directory = bytearray()
    offset = 6 + 16 * len(entries)
    for size, payload in entries:
        encoded = 0 if size >= 256 else size
        directory += struct.pack(
            "<BBBBHHII", encoded, encoded, 0, 0, 1, 32, len(payload), offset
        )
        offset += len(payload)

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(header + bytes(directory) + b"".join(payload for _, payload in entries))


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def main() -> None:
    if not (REPO_ROOT / "assets" / "prod").is_dir():
        raise SystemExit(
            "Run this script from the repository root (assets/prod/ was not found)."
        )

    for output in PNG_OUTPUTS:
        theme = THEMES[output.theme]
        write_png(REPO_ROOT / output.path, render_icon(output.size, theme, output.mode))
        print(f"wrote {output.path} ({output.size}x{output.size})")

    for relative_path, theme_key in ICO_OUTPUTS:
        theme = THEMES[theme_key]
        sizes = {
            size: render_icon(size, theme, "rounded") for size in ICO_SIZES
        }
        write_ico(REPO_ROOT / relative_path, sizes)
        print(f"wrote {relative_path} ({', '.join(str(s) for s in ICO_SIZES)})")


if __name__ == "__main__":
    main()

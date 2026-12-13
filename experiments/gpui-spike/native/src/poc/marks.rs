//! Provider marks for sidebar rows: embedded full-color assets,
//! rasterized once per provider+theme and cached, drawn as 14 px
//! `img` elements at 60% opacity (the compact web mark). Providers
//! with no brand mark draw web's compact initials instead (see
//! `icon`).
//!
//! Rendering-path experiment (gpui 0.3.0, scratch probe against the
//! repo multicolor SVGs before choosing this path):
//! - The `svg()` element paints through `Window::paint_svg` ->
//!   `SvgRenderer::render_alpha_mask`, which keeps only each pixel's
//!   alpha and tints it with the single `text_color`
//!   (`MonochromeSprite`). Measured on repo assets at 28 px wide:
//!   kiro has 11 distinct opaque RGBs (30 at intrinsic size),
//!   muse 22 (71 intrinsic, gradients), opencode 2 — the mask path
//!   collapses every one of those to exactly 1 RGB.
//! - `Image::to_image_data` / `SvgRenderer::render_parsed` keep
//!   full BGRA color (kiro top colors #9046FFx489 + #FFFFFFx180 at
//!   28 px; muse gradient stops #0081FB/#0064E1/#0082FB present;
//!   opencode both fills present). `img` paints that as a
//!   `PolychromeSprite`, so this module rasterizes the embedded SVG
//!   bytes with gpui's own renderer, caches the `RenderImage`, and
//!   hands it to `img`. No `svg()` element, no path access.
//! - `verified` re-checks the cached raster's pixels for the same
//!   provider+theme (expected solid fills, transparent surround),
//!   so a true result proves the embedded bytes decoded full-color
//!   for that theme — never a fallback mark.

use gpui::{
    div, img, prelude::*, px, rgb, AnyElement, DevicePixels, FontWeight, Image, ImageFormat,
    ObjectFit, RenderImage, Size, Styled, StyledImage, SvgRenderer, SvgSize,
};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

/// Every unique provider mark this module can draw, by canonical
/// driver id. `openai` is an alias of `codex`, not a separate mark.
pub const PROVIDERS: &[&str] = &[
    "acpRegistry",
    "antigravity",
    "anthropic",
    "claudeAgent",
    "codex",
    "cursor",
    "fx",
    "grok",
    "kiro",
    "muse",
    "ollama",
    "opencode",
    "openrouter",
    "pi",
];

const ICON_PX: f32 = 14.0;
/// Web compact marks render at 60% opacity (`opacity-60` in
/// `SidebarThreadRow.tsx`).
const ICON_OPACITY: f32 = 0.6;
/// Web unknown-provider fallback size (`text-3xs`, 10 px) and
/// custom-endpoint tile size (`text-4xs`, 8 px); both semibold.
const UNKNOWN_INITIALS_PX: f32 = 10.0;
const CUSTOM_INITIAL_PX: f32 = 8.0;
/// Longest provider/driver slug contracts accept
/// (`PROVIDER_SLUG_MAX_CHARS`); longer strings are not ids we may
/// derive initials from.
const MAX_INITIALS_SOURCE_CHARS: usize = 64;
/// Rasterize SVGs with their longest side at 56 device px (4x the
/// 14 px box) so GPU downscale to the displayed size stays smooth
/// on 1x and 2x displays.
const RASTER_LONGEST_SIDE: i32 = 56;

struct Entry {
    name: &'static str,
    light: &'static [u8],
    dark: &'static [u8],
    /// Solid fills that must appear opaque in the light raster,
    /// dominant color first. Empty only for the antigravity bitmap,
    /// which has no fully opaque pixels (checked separately).
    light_colors: &'static [[u8; 3]],
    dark_colors: &'static [[u8; 3]],
}

const BLACK: [u8; 3] = [0x00, 0x00, 0x00];
const WHITE: [u8; 3] = [0xFF, 0xFF, 0xFF];
const NEAR_BLACK: [u8; 3] = [0x0F, 0x0F, 0x0F];
const NEAR_WHITE: [u8; 3] = [0xF5, 0xF5, 0xF5];

static ENTRIES: &[Entry] = &[
    Entry {
        name: "acpRegistry",
        light: include_bytes!("../../assets/provider/acpRegistry-light.svg"),
        dark: include_bytes!("../../assets/provider/acpRegistry-dark.svg"),
        light_colors: &[BLACK],
        dark_colors: &[WHITE],
    },
    Entry {
        name: "antigravity",
        light: include_bytes!("../../assets/provider/antigravity.png"),
        dark: include_bytes!("../../assets/provider/antigravity.png"),
        light_colors: &[],
        dark_colors: &[],
    },
    Entry {
        name: "anthropic",
        light: include_bytes!("../../assets/provider/anthropic-light.svg"),
        dark: include_bytes!("../../assets/provider/anthropic-dark.svg"),
        light_colors: &[BLACK],
        dark_colors: &[WHITE],
    },
    Entry {
        name: "claudeAgent",
        light: include_bytes!("../../assets/provider/claudeAgent-light.svg"),
        dark: include_bytes!("../../assets/provider/claudeAgent-dark.svg"),
        light_colors: &[[0xD9, 0x77, 0x57]],
        dark_colors: &[[0xD9, 0x77, 0x57]],
    },
    Entry {
        name: "codex",
        light: include_bytes!("../../assets/provider/codex-light.svg"),
        dark: include_bytes!("../../assets/provider/codex-dark.svg"),
        light_colors: &[BLACK],
        dark_colors: &[WHITE],
    },
    Entry {
        name: "cursor",
        light: include_bytes!("../../assets/provider/cursor-light.svg"),
        dark: include_bytes!("../../assets/provider/cursor-dark.svg"),
        light_colors: &[NEAR_BLACK],
        dark_colors: &[NEAR_WHITE],
    },
    Entry {
        name: "fx",
        light: include_bytes!("../../assets/provider/fx-light.svg"),
        dark: include_bytes!("../../assets/provider/fx-dark.svg"),
        light_colors: &[NEAR_BLACK],
        dark_colors: &[NEAR_WHITE],
    },
    Entry {
        name: "grok",
        light: include_bytes!("../../assets/provider/grok-light.svg"),
        dark: include_bytes!("../../assets/provider/grok-dark.svg"),
        light_colors: &[NEAR_BLACK],
        dark_colors: &[NEAR_WHITE],
    },
    Entry {
        name: "kiro",
        light: include_bytes!("../../assets/provider/kiro-light.svg"),
        dark: include_bytes!("../../assets/provider/kiro-dark.svg"),
        light_colors: &[[0x90, 0x46, 0xFF], WHITE],
        dark_colors: &[[0x90, 0x46, 0xFF], WHITE],
    },
    Entry {
        name: "muse",
        light: include_bytes!("../../assets/provider/muse-light.svg"),
        dark: include_bytes!("../../assets/provider/muse-dark.svg"),
        light_colors: &[[0x00, 0x81, 0xFB], [0x00, 0x64, 0xE1]],
        dark_colors: &[[0x00, 0x81, 0xFB], [0x00, 0x64, 0xE1]],
    },
    Entry {
        name: "ollama",
        light: include_bytes!("../../assets/provider/ollama-light.svg"),
        dark: include_bytes!("../../assets/provider/ollama-dark.svg"),
        light_colors: &[BLACK],
        dark_colors: &[WHITE],
    },
    Entry {
        name: "opencode",
        light: include_bytes!("../../assets/provider/opencode-light.svg"),
        dark: include_bytes!("../../assets/provider/opencode-dark.svg"),
        light_colors: &[[0x21, 0x1E, 0x1E], [0xCF, 0xCE, 0xCD]],
        dark_colors: &[[0xF1, 0xEC, 0xEC], [0x4B, 0x46, 0x46]],
    },
    Entry {
        name: "openrouter",
        light: include_bytes!("../../assets/provider/openrouter-light.svg"),
        dark: include_bytes!("../../assets/provider/openrouter-dark.svg"),
        light_colors: &[BLACK],
        dark_colors: &[WHITE],
    },
    Entry {
        name: "pi",
        light: include_bytes!("../../assets/provider/pi-light.svg"),
        dark: include_bytes!("../../assets/provider/pi-dark.svg"),
        light_colors: &[NEAR_BLACK],
        dark_colors: &[NEAR_WHITE],
    },
];

fn find_entry(name: &str) -> Option<&'static Entry> {
    ENTRIES.iter().find(|e| e.name == name)
}

/// Resolve a provider string to its canonical mark name.
///
/// Accepts canonical driver ids, the `openai` text-generator alias
/// (web maps it to the OpenAI/Codex glyph), the dev Replay provider
/// (its instance id is `devReplay` and its driver is `acpRegistry`,
/// per the server's hydration seed), provider-instance ids
/// (`<driver>_<label>`, the default instance id is the driver
/// itself), and case-insensitive driver/label spellings. Anything
/// else (including `openaiCompatible`, which web draws as initials,
/// not a brand mark) resolves to `None`. `icon` draws those
/// initials; `verified` still returns false for them.
fn canonicalize(provider: &str) -> Option<&'static str> {
    let trimmed = provider.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(name) = PROVIDERS.iter().find(|name| **name == trimmed) {
        return Some(name);
    }
    if let Some(name) = resolve_alias(trimmed) {
        return Some(name);
    }
    // Provider-instance ids are `<driver>_<label>`; the default
    // instance id equals the driver (handled above).
    if let Some(head) = trimmed.split('_').next() {
        if head.len() < trimmed.len() {
            return resolve_alias(head);
        }
    }
    None
}

fn resolve_alias(value: &str) -> Option<&'static str> {
    if let Some(name) = PROVIDERS.iter().find(|name| **name == value) {
        return Some(name);
    }
    let lower = value.to_ascii_lowercase();
    match lower.as_str() {
        // Web `ProviderInstanceIcon` draws `openai` with the same
        // OpenAI glyph as `codex`.
        "openai" => Some("codex"),
        // Dev Replay (dev): instance `devReplay`, driver
        // `acpRegistry` (server ProviderInstanceRegistryHydration).
        "devreplay" | "replay" | "replay (dev)" => Some("acpRegistry"),
        "claude" => Some("claudeAgent"),
        "muse code" => Some("muse"),
        // The `cursor` driver is labelled "Grok Build" with the cube
        // icon (`packages/provider-cursor/src/client.ts`); the
        // standalone `grok` driver keeps the `grok-*.svg` xAI mark.
        "grok build" => Some("cursor"),
        "grok build (legacy acp)" => Some("grok"),
        "acp registry" => Some("acpRegistry"),
        _ => PROVIDERS
            .iter()
            .find(|name| name.to_ascii_lowercase() == lower)
            .copied(),
    }
}

fn renderer() -> SvgRenderer {
    static RENDERER: OnceLock<SvgRenderer> = OnceLock::new();
    RENDERER
        .get_or_init(|| SvgRenderer::new(Arc::new(())))
        .clone()
}

/// Width (device px) that makes the SVG's longest viewBox side
/// [`RASTER_LONGEST_SIDE`] px. `SvgSize::Size` scales by width and
/// preserves aspect, so this never stretches non-square marks.
fn raster_width(bytes: &[u8]) -> i32 {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return RASTER_LONGEST_SIDE;
    };
    let Some(start) = text.find("viewBox=\"") else {
        return RASTER_LONGEST_SIDE;
    };
    let rest = &text[start + "viewBox=\"".len()..];
    let Some(end) = rest.find('"') else {
        return RASTER_LONGEST_SIDE;
    };
    let parts: Vec<f32> = rest[..end]
        .split_whitespace()
        .filter_map(|part| part.parse().ok())
        .collect();
    if parts.len() != 4 || parts[2] <= 0.0 || parts[3] <= 0.0 {
        return RASTER_LONGEST_SIDE;
    }
    let (vb_w, vb_h) = (parts[2], parts[3]);
    if vb_w >= vb_h {
        RASTER_LONGEST_SIDE
    } else {
        ((RASTER_LONGEST_SIDE as f32 * vb_w / vb_h).round() as i32).max(1)
    }
}

fn decode(name: &str, dark: bool) -> Option<Arc<RenderImage>> {
    let entry = find_entry(name)?;
    let bytes = if dark { entry.dark } else { entry.light };
    let renderer = renderer();
    if name == "antigravity" {
        // Bitmap mark: gpui's PNG decoder, native 128 px raster.
        return Image::from_bytes(ImageFormat::Png, bytes.to_vec())
            .to_image_data(renderer)
            .ok();
    }
    let parsed = renderer.parse_svg(bytes).ok()?;
    let width = raster_width(bytes);
    let size: Size<DevicePixels> = Size {
        width: DevicePixels(width),
        height: DevicePixels(width),
    };
    renderer.render_parsed(&parsed, SvgSize::Size(size)).ok()
}

type RasterCache = Mutex<HashMap<(&'static str, bool), Option<Arc<RenderImage>>>>;

fn cache() -> &'static RasterCache {
    static CACHE: OnceLock<RasterCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The cached raster for one canonical provider+theme, decoding the
/// embedded bytes on first use. Repeated calls return the same
/// `Arc` (one atlas tile, one decode).
fn cached_raster(name: &'static str, dark: bool) -> Option<Arc<RenderImage>> {
    let mut cache = cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(raster) = cache.get(&(name, dark)) {
        return raster.clone();
    }
    let raster = decode(name, dark);
    cache.insert((name, dark), raster.clone());
    raster
}

struct PixelScan {
    transparent: usize,
    at_least_half: usize,
    max_alpha: u8,
    /// RGB -> pixel count over fully opaque pixels (alpha == 255).
    /// Antialiased edge pixels blend RGB as alpha drops, so only
    /// exactly-opaque pixels attest the asset's own fills.
    solid: HashMap<[u8; 3], usize>,
    /// RGB -> pixel count over pixels with alpha >= 128.
    half: HashMap<[u8; 3], usize>,
}

fn scan(raster: &RenderImage) -> Option<PixelScan> {
    if raster.frame_count() != 1 {
        return None;
    }
    let size = raster.size(0);
    if size.width.0 <= 0 || size.height.0 <= 0 {
        return None;
    }
    let bytes = raster.as_bytes(0)?;
    let expected = (size.width.0 as usize)
        .checked_mul(size.height.0 as usize)?
        .checked_mul(4)?;
    if bytes.len() != expected {
        return None;
    }
    let mut scan = PixelScan {
        transparent: 0,
        at_least_half: 0,
        max_alpha: 0,
        solid: HashMap::new(),
        half: HashMap::new(),
    };
    // gpui raster storage is BGRA.
    for pixel in bytes.as_chunks::<4>().0 {
        let (b, g, r, a) = (pixel[0], pixel[1], pixel[2], pixel[3]);
        scan.max_alpha = scan.max_alpha.max(a);
        match a {
            0 => scan.transparent += 1,
            128.. => {
                scan.at_least_half += 1;
                *scan.half.entry([r, g, b]).or_default() += 1;
                if a == 255 {
                    *scan.solid.entry([r, g, b]).or_default() += 1;
                }
            }
            _ => {}
        }
    }
    Some(scan)
}

/// True when `provider` (or an alias of it) has a mark whose embedded
/// bytes decode full-color for the requested theme: the cached
/// raster holds the theme's expected solid fills (dominant color
/// first, at least four near-opaque pixels each), a transparent
/// surround, and — for multicolor marks — more than one distinct
/// solid color. The antigravity bitmap instead must show a dense
/// alpha>=128 region with hundreds of distinct colors and no blank
/// or opaque-slab fallback. Unknown providers return false.
pub fn verified(provider: &str, dark: bool) -> bool {
    let Some(name) = canonicalize(provider) else {
        return false;
    };
    let Some(entry) = find_entry(name) else {
        return false;
    };
    let Some(raster) = cached_raster(name, dark) else {
        return false;
    };
    let Some(scan) = scan(&raster) else {
        return false;
    };
    if scan.transparent == 0 {
        return false;
    }
    let expected = if dark {
        entry.dark_colors
    } else {
        entry.light_colors
    };
    if expected.is_empty() {
        // Antigravity PNG: max alpha is 252 and colors grade across
        // the mark, so there are no solid fills to match.
        return scan.at_least_half >= 1000 && scan.max_alpha >= 200 && scan.half.len() > 100;
    }
    if expected
        .iter()
        .any(|color| scan.solid.get(color).copied().unwrap_or(0) < 4)
    {
        return false;
    }
    let dominant = scan
        .solid
        .iter()
        .max_by_key(|(_, count)| *count)
        .map(|(color, _)| *color);
    if dominant != Some(expected[0]) {
        return false;
    }
    // Multicolor marks must keep their second fill; monochrome
    // marks must not invent one (antialiasing only blends alpha,
    // so any extra solid RGB means the wrong asset decoded).
    if expected.len() > 1 {
        scan.solid.len() >= 2
    } else {
        scan.solid.len() == 1
    }
}

/// True for an `openaiCompatible` driver string, or an instance id
/// whose driver segment (before the first `_`) is that driver.
/// Web checks the driver kind exactly; the segment form covers the
/// `<driver>_<label>` instance spelling this module already accepts
/// for brand marks.
fn is_openai_compatible(provider: &str) -> bool {
    let trimmed = provider.trim();
    let head = trimmed.split('_').next().unwrap_or(trimmed);
    head.eq_ignore_ascii_case("openaiCompatible")
}

/// The string initials may be derived from, or `None` when it must
/// not be shown even in part. Callers pass a driver kind or a
/// provider-instance id — contract slugs (start with a letter, at
/// most 64 chars) — so anything longer, or carrying URL/separator
/// characters, is arbitrary server input (a secret, a URL, an error
/// string), never a label to echo.
fn initials_source(provider: &str) -> Option<&str> {
    let trimmed = provider.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_INITIALS_SOURCE_CHARS
        || !trimmed.chars().next().is_some_and(|c| c.is_alphabetic())
        || trimmed
            .chars()
            .any(|c| c.is_control() || matches!(c, '/' | '\\' | '=' | '@' | ':' | ';'))
    {
        return None;
    }
    Some(trimmed)
}

fn is_combining_mark(ch: char) -> bool {
    matches!(
        ch,
        '\u{0300}'..='\u{036f}'
            | '\u{1ab0}'..='\u{1aff}'
            | '\u{1dc0}'..='\u{1dff}'
            | '\u{20d0}'..='\u{20ff}'
            | '\u{fe20}'..='\u{fe2f}'
    )
}

/// Uppercase one glyph (a base char plus its combining marks).
fn uppercase_glyph(glyph: &str) -> String {
    let mut chars = glyph.chars();
    match chars.next() {
        None => String::new(),
        Some(base) => {
            let mut out: String = base.to_uppercase().collect();
            out.extend(chars);
            out
        }
    }
}

/// Glyphs of one word: a base char plus any combining marks after it.
fn glyphs(word: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for ch in word.chars() {
        if is_combining_mark(ch) {
            if let Some(last) = out.last_mut() {
                last.push(ch);
                continue;
            }
        }
        out.push(ch.to_string());
    }
    out
}

/// Words as web's `providerInstanceInitials` splits them:
/// punctuation separates (an apostrophe inside a word stays,
/// quoting apostrophes at the edges are stripped). Symbols are
/// treated as separators too — stricter than web, never looser.
fn initials_words(text: &str) -> Vec<String> {
    let cleaned: String = text
        .chars()
        .map(|ch| {
            if ch.is_alphanumeric() || ch == '\'' || ch == '’' || is_combining_mark(ch) {
                ch
            } else {
                ' '
            }
        })
        .collect();
    cleaned
        .split_whitespace()
        .map(|word| word.trim_matches(|ch| ch == '\'' || ch == '’'))
        .filter(|word| !word.is_empty())
        .map(str::to_string)
        .collect()
}

/// Split one word at lower-to-upper humps ("ClaudeProx" ->
/// "Claude" + "Prox"), web's single-word rule.
fn camel_split(word: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut previous_lowercase = false;
    for ch in word.chars() {
        if ch.is_uppercase() && previous_lowercase && !current.is_empty() {
            words.push(std::mem::take(&mut current));
        }
        previous_lowercase = ch.is_lowercase();
        current.push(ch);
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
}

/// Web's `providerInstanceInitials` result as glyphs (at most two):
/// a single word contributes its first two glyphs (after the
/// camel-hump split), several words contribute the first glyph of
/// each of the first two. Derived only from `initials_source`; the
/// result never reproduces the source string.
fn initial_glyphs(provider: &str) -> Vec<String> {
    let Some(source) = initials_source(provider) else {
        return Vec::new();
    };
    let mut words = initials_words(source);
    if words.len() == 1 {
        words = camel_split(&words[0])
            .iter()
            .map(|word| word.trim_matches(|ch| ch == '\'' || ch == '’'))
            .filter(|word| !word.is_empty())
            .map(str::to_string)
            .collect();
    }
    if words.is_empty() {
        return Vec::new();
    }
    if words.len() == 1 {
        return glyphs(&words[0])
            .iter()
            .take(2)
            .map(|glyph| uppercase_glyph(glyph))
            .collect();
    }
    words
        .iter()
        .take(2)
        .filter_map(|word| glyphs(word).first().map(|glyph| uppercase_glyph(glyph)))
        .collect()
}

/// Up to two initials for an unknown provider (web's fallback), or
/// empty when the source may not be shown at all.
fn provider_initials(provider: &str) -> String {
    initial_glyphs(provider).concat()
}

/// The single initial a compact custom-endpoint tile keeps.
fn custom_endpoint_initial(provider: &str) -> String {
    initial_glyphs(provider)
        .into_iter()
        .next()
        .unwrap_or_default()
}

fn empty_mark() -> AnyElement {
    div()
        .w(px(ICON_PX))
        .h(px(ICON_PX))
        .flex_none()
        .into_any_element()
}

/// Fixed theme ink for initials: web's `text-black dark:text-white`.
fn initials_color(dark: bool) -> u32 {
    let [r, g, b] = if dark { WHITE } else { BLACK };
    ((r as u32) << 16) | ((g as u32) << 8) | u32::from(b)
}

/// 14x14 box carrying `initials` (already capped by the caller) in
/// fixed theme ink, under the same `.opacity(ICON_OPACITY)` layer
/// brand marks use in `icon`, so compact
/// unknown/custom rows dim exactly like brand rows.
fn initials_mark(initials: &str, dark: bool, font_px: f32) -> AnyElement {
    if initials.is_empty() {
        return empty_mark();
    }
    div()
        .w(px(ICON_PX))
        .h(px(ICON_PX))
        .flex()
        .items_center()
        .justify_center()
        .flex_none()
        .opacity(ICON_OPACITY)
        .child(
            div()
                .text_size(px(font_px))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgb(initials_color(dark)))
                .child(initials.to_string()),
        )
        .into_any_element()
}

/// The 14 px provider mark for `provider` in the requested theme,
/// at 60% opacity, contained in a 14x14 box.
///
/// Brand providers draw the embedded raster; a decode failure
/// returns an empty box (`verified` is false there — no substitute
/// artwork). Providers with no brand mark follow web's
/// `ProviderInstanceIcon`: `openaiCompatible` custom endpoints keep
/// only their first initial at compact size (web hides the rest —
/// and its OpenAI mini badge — below a ~18 px tile, so the badge
/// does not fit this 14 px box and is not drawn), and unknown
/// providers show up to two initials. Initials come only from a
/// driver/instance slug (`initials_source`), never the raw string.
pub fn icon(provider: &str, dark: bool) -> AnyElement {
    if let Some(name) = canonicalize(provider) {
        return match cached_raster(name, dark) {
            Some(raster) => img(raster)
                .size(px(ICON_PX))
                .object_fit(ObjectFit::Contain)
                .opacity(ICON_OPACITY)
                .flex_none()
                .into_any_element(),
            None => empty_mark(),
        };
    }
    if is_openai_compatible(provider) {
        return initials_mark(&custom_endpoint_initial(provider), dark, CUSTOM_INITIAL_PX);
    }
    initials_mark(&provider_initials(provider), dark, UNKNOWN_INITIALS_PX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn solid_colors(name: &'static str, dark: bool) -> HashSet<[u8; 3]> {
        let raster = cached_raster(name, dark).expect("decode");
        scan(&raster).expect("scan").solid.keys().copied().collect()
    }

    #[test]
    fn providers_lists_every_unique_mark_once() {
        assert_eq!(PROVIDERS.len(), 14);
        let unique: HashSet<_> = PROVIDERS.iter().collect();
        assert_eq!(unique.len(), PROVIDERS.len());
        for name in [
            "acpRegistry",
            "antigravity",
            "anthropic",
            "claudeAgent",
            "codex",
            "cursor",
            "fx",
            "grok",
            "kiro",
            "muse",
            "ollama",
            "opencode",
            "openrouter",
            "pi",
        ] {
            assert!(PROVIDERS.contains(&name), "{name}");
            assert!(find_entry(name).is_some(), "{name}");
        }
        // `openai` aliases the codex mark; it is not a unique mark.
        assert!(!PROVIDERS.contains(&"openai"));
    }

    #[test]
    fn every_variant_decodes_verified_both_themes() {
        for name in PROVIDERS {
            assert!(verified(name, false), "{name} light");
            assert!(verified(name, true), "{name} dark");
            // Touch `icon` for every variant too: same decode path.
            let _ = icon(name, false);
            let _ = icon(name, true);
        }
    }

    #[test]
    fn aliases_resolve_to_their_marks() {
        // openai -> codex bytes, both themes.
        for dark in [false, true] {
            assert_eq!(canonicalize("openai"), Some("codex"));
            assert!(verified("openai", dark));
            let alias = cached_raster("codex", dark).expect("codex raster");
            let via_alias = canonicalize("openai").map(|n| cached_raster(n, dark));
            assert!(Arc::ptr_eq(
                &alias,
                &via_alias.expect("alias raster").expect("raster")
            ));
        }
        // Replay (dev): instance id and spellings -> acpRegistry.
        for alias in ["devReplay", "replay", "Replay (dev)", "REPLAY"] {
            assert_eq!(canonicalize(alias), Some("acpRegistry"), "{alias}");
            assert!(verified(alias, false), "{alias}");
            assert!(verified(alias, true), "{alias}");
        }
        // Real driver ids and instance ids.
        assert_eq!(canonicalize("claudeAgent"), Some("claudeAgent"));
        assert_eq!(canonicalize("acpRegistry"), Some("acpRegistry"));
        assert_eq!(canonicalize("codex_personal"), Some("codex"));
        assert_eq!(canonicalize("acpRegistry_gemini"), Some("acpRegistry"));
        assert_eq!(canonicalize("openai"), Some("codex"));
        // Case-insensitive driver/label spellings.
        assert_eq!(canonicalize("Codex"), Some("codex"));
        assert_eq!(canonicalize("claude"), Some("claudeAgent"));
        assert_eq!(canonicalize("Muse Code"), Some("muse"));
        // Human label "Grok Build" is the `cursor` driver's label
        // (cube icon); standalone `grok` keeps its own xAI mark.
        assert_eq!(canonicalize("Grok Build"), Some("cursor"));
        assert_eq!(canonicalize("grok build"), Some("cursor"));
        assert_eq!(canonicalize("grok"), Some("grok"));
        assert_eq!(canonicalize("Grok Build (legacy ACP)"), Some("grok"));
        for dark in [false, true] {
            assert!(verified("Grok Build", dark), "Grok Build dark={dark}");
            let via_label = canonicalize("Grok Build").map(|n| cached_raster(n, dark));
            let cursor = cached_raster("cursor", dark).expect("cursor raster");
            assert!(Arc::ptr_eq(
                &cursor,
                &via_label.expect("label raster").expect("raster")
            ));
            let grok = cached_raster("grok", dark).expect("grok raster");
            assert!(!Arc::ptr_eq(&grok, &cursor), "grok own mark dark={dark}");
        }
        // Not marks: custom-endpoint initials and unknown strings.
        assert_eq!(canonicalize("openaiCompatible"), None);
        assert_eq!(canonicalize("no-such-provider"), None);
        assert_eq!(canonicalize(""), None);
        assert!(!verified("no-such-provider", false));
        assert!(!verified("no-such-provider", true));
        assert!(!verified("openaiCompatible", false));
        assert!(!verified("openaiCompatible", true));
    }

    #[test]
    fn unknown_providers_get_web_initials() {
        // `providerInstanceInitials` cases, driven by the instance
        // slug/driver string this module receives.
        for (input, expected) in [
            ("ClaudeProx", "CP"),
            ("ClaudeProx Work", "CW"),
            ("Codex (hub)", "CH"),
            ("Theo's Codex", "TC"),
            ("no-such-provider", "NS"),
            ("customGateway", "CG"),
            ("myGateway", "MG"),
        ] {
            assert_eq!(provider_initials(input), expected, "{input}");
            // Same footprint in both themes; `icon` cannot fail.
            let _ = icon(input, false);
            let _ = icon(input, true);
        }
        assert_eq!(provider_initials(""), "");
        assert_eq!(provider_initials("   "), "");
    }

    #[test]
    fn openai_compatible_gets_one_initial_and_no_verified_mark() {
        assert!(is_openai_compatible("openaiCompatible"));
        assert!(is_openai_compatible("openaiCompatible_myGateway"));
        assert!(is_openai_compatible("OPENAICOMPATIBLE"));
        assert!(!is_openai_compatible("openai"));
        assert!(!is_openai_compatible("codex"));
        // Full initials would be two glyphs; the compact 14 px tile
        // keeps one (web hides the rest and the OpenAI badge below
        // ~18 px), based on the instance id when that is all we get.
        assert_eq!(provider_initials("openaiCompatible"), "OC");
        assert_eq!(custom_endpoint_initial("openaiCompatible"), "O");
        assert_eq!(custom_endpoint_initial("openaiCompatible_myGateway"), "O");
        assert_eq!(canonicalize("openaiCompatible"), None);
        assert!(!verified("openaiCompatible", false));
        assert!(!verified("openaiCompatible", true));
        let _ = icon("openaiCompatible", false);
        let _ = icon("openaiCompatible", true);
    }

    #[test]
    fn initials_never_echo_arbitrary_input() {
        // Over the 64-char slug bound, or URL-shaped: no initials at
        // all, so a secret-like server string cannot surface here.
        let long_token = format!("sk_live_{}", "x".repeat(80));
        for input in [
            long_token.as_str(),
            "https://api.example.com/v1",
            "api.example.com/v1?key=abc",
            "",
            "!!!",
        ] {
            assert_eq!(provider_initials(input), "", "{input}");
            assert_eq!(custom_endpoint_initial(input), "", "{input}");
            let _ = icon(input, false);
        }
        // Legitimate slug inputs still cap at two glyphs and never
        // reproduce the source string.
        for input in ["aVeryLongProviderNameIndeed", "some-custom-gateway"] {
            let initials = provider_initials(input);
            assert!(initials.chars().count() <= 2, "{input} -> {initials}");
            assert_ne!(initials, input);
        }
    }

    #[test]
    fn themes_decode_their_own_fills_not_each_others() {
        // Monochrome marks whose themes differ: each raster holds
        // only its own theme fill as a solid color.
        for name in [
            "acpRegistry",
            "anthropic",
            "codex",
            "cursor",
            "fx",
            "grok",
            "ollama",
            "opencode",
            "openrouter",
            "pi",
        ] {
            let light = solid_colors(name, false);
            let dark = solid_colors(name, true);
            assert!(!light.is_empty(), "{name} light solids");
            assert!(light.is_disjoint(&dark), "{name} themes share a solid");
            for color in &light {
                assert!(!dark.contains(color), "{name} light color in dark");
            }
        }
        // Same-color themes embed byte-identical assets.
        for name in ["claudeAgent", "kiro", "muse", "antigravity"] {
            let e = find_entry(name).expect("entry");
            assert_eq!(e.light, e.dark, "{name} themes differ");
        }
    }

    #[test]
    fn multicolor_marks_keep_every_fill() {
        let kiro = solid_colors("kiro", false);
        assert!(kiro.contains(&[0x90, 0x46, 0xFF]), "kiro purple");
        assert!(kiro.contains(&WHITE), "kiro ghost");
        let muse = solid_colors("muse", false);
        assert!(muse.len() >= 2, "muse gradient stops: {muse:?}");
        assert!(muse.contains(&[0x00, 0x81, 0xFB]), "muse main");
        let opencode = solid_colors("opencode", false);
        assert_eq!(opencode.len(), 2, "opencode fills: {opencode:?}");
        assert!(verified("kiro", true));
        assert!(verified("muse", true));
        assert!(verified("opencode", true));
    }

    #[test]
    fn raster_is_cached_one_arc_per_variant() {
        for name in PROVIDERS {
            for dark in [false, true] {
                let first = cached_raster(name, dark).expect("raster");
                let second = cached_raster(name, dark).expect("cached raster");
                assert!(Arc::ptr_eq(&first, &second), "{name} dark={dark}");
            }
        }
        // Light and dark are distinct decodes where themes differ.
        assert!(!Arc::ptr_eq(
            &cached_raster("codex", false).expect("light"),
            &cached_raster("codex", true).expect("dark")
        ));
    }

    #[test]
    fn antigravity_bitmap_has_graded_color_not_solid() {
        let raster = cached_raster("antigravity", false).expect("png decode");
        let scan = scan(&raster).expect("scan");
        assert_eq!(raster.size(0).width.0, 128);
        assert!(scan.max_alpha < 255, "max alpha {}", scan.max_alpha);
        assert!(scan.at_least_half >= 1000);
        assert!(scan.half.len() > 100, "distinct colors {}", scan.half.len());
        assert!(verified("antigravity", false));
        assert!(verified("antigravity", true));
    }
}

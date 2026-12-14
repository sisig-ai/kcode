//! Shared color palette for the spike UI.
//!
//! One semantic token set for both appearances, aligned to the web
//! default theme (`apps/web/src/index.css` `:root`, measured in
//! `styles-dark.json`/`styles-light.json`): neutral warm-gray surfaces,
//! never blue-gray and never pure black in dark. Translucent web tokens
//! are flattened over `paper`: demo/error surfaces and borders are the
//! amber/red mixes at 8%/16% (surfaces) and 35% (borders), inline code is
//! foreground at 10%, dark code is `--input` at 32%, and button hover is
//! primary at 90% (the web `--message-action-hover` mix). Light `slate`
//! is the web sidebar-muted value darkened slightly: the web value sits
//! at 4.49:1 on the light sidebar surface, under AA. All colors are
//! `0xRRGGBB` sRGB values.

use gpui::{Window, WindowAppearance};

/// Semantic colors for one appearance. `navy` is the primary text color
/// and `paper` the main surface, so both invert between appearances;
/// every text/background pair keeps WCAG AA contrast (see tests).
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct Palette {
    /// True for the dark appearance.
    pub dark: bool,
    /// Main surface background.
    pub paper: u32,
    /// Secondary surface / panel background.
    pub mist: u32,
    /// Primary text.
    pub navy: u32,
    /// Secondary/muted text.
    pub slate: u32,
    /// Accent/link text (web `--info-foreground`).
    pub indigo: u32,
    /// Accent tint background (badges, selected rows).
    pub indigo_tint: u32,
    /// Decorative border/divider.
    pub border: u32,
    /// Demo/offline badge background (warm amber).
    pub demo_bg: u32,
    /// Demo/offline badge text.
    pub demo_text: u32,
    /// Demo/offline badge border.
    pub demo_border: u32,
    /// Error banner background.
    pub error_bg: u32,
    /// Error banner text.
    pub error_text: u32,
    /// Error banner border.
    pub error_border: u32,
    /// Hover background.
    pub hover_bg: u32,
    /// Primary button background.
    pub button: u32,
    /// Primary button hover background.
    pub button_hover: u32,
    /// Text on `button`/`button_hover`.
    pub on_button: u32,
    /// Code block background.
    pub code_bg: u32,
    /// Code block text.
    pub code_text: u32,
    /// Inline code background.
    pub inline_bg: u32,
    /// Inline code text.
    pub inline_text: u32,
    /// Text selection background.
    pub selection: u32,
    /// Text on `selection`.
    pub selection_text: u32,
    /// Text caret (insertion point).
    pub caret: u32,
    /// Success signal/text.
    pub success: u32,
}

impl Palette {
    /// The palette for `dark` (`true`) or light (`false`).
    pub fn new(dark: bool) -> Self {
        if dark {
            Self {
                dark: true,
                paper: 0x191919,
                mist: 0x202020,
                navy: 0xe6e6e4,
                slate: 0x9b9b9b,
                indigo: 0x60a5fa,
                indigo_tint: 0x313131,
                border: 0x2f2f2f,
                demo_bg: 0x3c2e17,
                demo_text: 0xfbbf24,
                demo_border: 0x664814,
                error_bg: 0x3b2323,
                error_text: 0xf87171,
                error_border: 0x642f2f,
                hover_bg: 0x2c2c2c,
                button: 0x346bf1,
                button_hover: 0x3163db,
                on_button: 0xffffff,
                code_bg: 0x232323,
                code_text: 0xe6e6e4,
                inline_bg: 0x2e2e2d,
                inline_text: 0xe6e6e4,
                selection: 0x346bf1,
                selection_text: 0xffffff,
                caret: 0xb4cbff,
                success: 0x34d399,
            }
        } else {
            Self {
                dark: false,
                paper: 0xffffff,
                mist: 0xf7f7f5,
                navy: 0x37352f,
                slate: 0x696862,
                indigo: 0x1d4ed8,
                indigo_tint: 0xe9e9e7,
                border: 0xe9e9e7,
                demo_bg: 0xfef7eb,
                demo_text: 0xb45309,
                demo_border: 0xfcddaa,
                error_bg: 0xfef0f0,
                error_text: 0xb91c1c,
                error_border: 0xf9bebe,
                hover_bg: 0xf1f1ef,
                button: 0x1b4ed8,
                button_hover: 0x3260dc,
                on_button: 0xffffff,
                code_bg: 0xf7f7f5,
                code_text: 0x37352f,
                inline_bg: 0xebebea,
                inline_text: 0x37352f,
                selection: 0x1b4ed8,
                selection_text: 0xffffff,
                caret: 0x26384e,
                success: 0x047857,
            }
        }
    }

    /// The palette matching `window`'s current appearance: dark for
    /// `Dark`/`VibrantDark`, light otherwise.
    pub fn for_window(window: &Window) -> Self {
        Self::from_appearance(window.appearance())
    }

    pub(crate) fn from_appearance(appearance: WindowAppearance) -> Self {
        match appearance {
            WindowAppearance::Dark | WindowAppearance::VibrantDark => Self::new(true),
            WindowAppearance::Light | WindowAppearance::VibrantLight => Self::new(false),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn luminance(rgb: u32) -> f64 {
        let linear = |channel: u32| {
            let c = ((rgb >> channel) & 0xff) as f64 / 255.0;
            if c <= 0.04045 {
                c / 12.92
            } else {
                ((c + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * linear(16) + 0.7152 * linear(8) + 0.0722 * linear(0)
    }

    fn contrast(a: u32, b: u32) -> f64 {
        let (hi, lo) = (
            luminance(a).max(luminance(b)),
            luminance(a).min(luminance(b)),
        );
        (hi + 0.05) / (lo + 0.05)
    }

    #[test]
    fn appearance_mapping() {
        assert!(Palette::from_appearance(WindowAppearance::Dark).dark);
        assert!(Palette::from_appearance(WindowAppearance::VibrantDark).dark);
        assert!(!Palette::from_appearance(WindowAppearance::Light).dark);
        assert!(!Palette::from_appearance(WindowAppearance::VibrantLight).dark);
        assert_eq!(Palette::new(true), Palette::new(true));
        assert_ne!(Palette::new(true).paper, Palette::new(false).paper);
    }

    #[test]
    fn light_matches_web_default_tokens() {
        let p = Palette::new(false);
        assert_eq!(p.paper, 0xffffff);
        assert_eq!(p.mist, 0xf7f7f5);
        assert_eq!(p.navy, 0x37352f);
        assert_eq!(p.slate, 0x696862);
        assert_eq!(p.indigo, 0x1d4ed8);
        assert_eq!(p.indigo_tint, 0xe9e9e7);
        assert_eq!(p.border, 0xe9e9e7);
        assert_eq!(p.demo_bg, 0xfef7eb);
        assert_eq!(p.demo_text, 0xb45309);
        assert_eq!(p.demo_border, 0xfcddaa);
        assert_eq!(p.error_bg, 0xfef0f0);
        assert_eq!(p.error_text, 0xb91c1c);
        assert_eq!(p.error_border, 0xf9bebe);
        assert_eq!(p.hover_bg, 0xf1f1ef);
        assert_eq!(p.button, 0x1b4ed8);
        assert_eq!(p.button_hover, 0x3260dc);
        assert_eq!(p.code_bg, 0xf7f7f5);
        assert_eq!(p.inline_bg, 0xebebea);
        assert_eq!(p.selection, 0x1b4ed8);
        assert_eq!(p.caret, 0x26384e);
        assert_eq!(p.success, 0x047857);
    }

    #[test]
    fn dark_layers_are_web_charcoal_not_black() {
        let p = Palette::new(true);
        // Web `--background`/`--sidebar`/`--accent`/`--sidebar-row-selected`:
        // neutral charcoal layers, none black, no blue-gray cast.
        assert_eq!(p.paper, 0x191919);
        assert_eq!(p.mist, 0x202020);
        assert_eq!(p.hover_bg, 0x2c2c2c);
        assert_eq!(p.indigo_tint, 0x313131);
        assert_eq!(p.code_bg, 0x232323);
        assert_ne!(p.paper, 0x000000);
        assert_ne!(p.paper, p.mist);
        assert_ne!(p.paper, p.code_bg);
        assert_ne!(p.mist, p.code_bg);
        for layer in [p.paper, p.mist, p.code_bg, p.hover_bg, p.indigo_tint, p.border] {
            let (r, g, b) = ((layer >> 16) & 0xff, (layer >> 8) & 0xff, layer & 0xff);
            assert!(r <= 0x40 && g <= 0x45 && b <= 0x40, "{layer:06x}");
            assert!(r.abs_diff(b) <= 2 && g.abs_diff(b) <= 2, "{layer:06x}");
        }
    }

    #[test]
    fn text_pairs_meet_aa_in_both_themes() {
        for p in [Palette::new(false), Palette::new(true)] {
            let pairs = [
                ("navy/paper", p.navy, p.paper),
                ("slate/paper", p.slate, p.paper),
                ("navy/mist", p.navy, p.mist),
                ("slate/mist", p.slate, p.mist),
                ("navy/hover_bg", p.navy, p.hover_bg),
                ("slate/hover_bg", p.slate, p.hover_bg),
                ("navy/indigo_tint", p.navy, p.indigo_tint),
                ("slate/indigo_tint", p.slate, p.indigo_tint),
                ("indigo/paper", p.indigo, p.paper),
                ("indigo/indigo_tint", p.indigo, p.indigo_tint),
                ("demo_text/demo_bg", p.demo_text, p.demo_bg),
                ("error_text/error_bg", p.error_text, p.error_bg),
                ("on_button/button", p.on_button, p.button),
                ("on_button/button_hover", p.on_button, p.button_hover),
                ("code_text/code_bg", p.code_text, p.code_bg),
                ("inline_text/inline_bg", p.inline_text, p.inline_bg),
                ("selection_text/selection", p.selection_text, p.selection),
                ("caret/paper", p.caret, p.paper),
                ("success/paper", p.success, p.paper),
            ];
            for (name, fg, bg) in pairs {
                let ratio = contrast(fg, bg);
                assert!(
                    ratio >= 4.5,
                    "{} dark={} contrast {ratio:.2} < 4.5",
                    name,
                    p.dark
                );
            }
        }
    }
}

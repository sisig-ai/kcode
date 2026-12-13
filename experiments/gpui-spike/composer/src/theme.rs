//! Shared color palette for the spike UI.
//!
//! One semantic token set for both appearances. Light values are the
//! existing PK-009 palette; dark values are refined charcoal/slate layers
//! (never black) with high-contrast primary/secondary text, a periwinkle
//! accent, a blue call-to-action, and warm amber and red pairs.
//! All colors are `0xRRGGBB` sRGB values.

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
    /// Accent (links, highlights, caret in dark).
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
                paper: 0x1c222c,
                mist: 0x232b37,
                navy: 0xe8edf5,
                slate: 0xa7b3c6,
                indigo: 0x93a5ff,
                indigo_tint: 0x2b3654,
                border: 0x39465c,
                demo_bg: 0x3a2d12,
                demo_text: 0xf5cf7a,
                demo_border: 0x6e5720,
                error_bg: 0x3d2226,
                error_text: 0xffa79e,
                error_border: 0x714046,
                hover_bg: 0x2a3344,
                button: 0x3d6fe0,
                button_hover: 0x3562c9,
                on_button: 0xffffff,
                code_bg: 0x151a22,
                code_text: 0xe8edf5,
                inline_bg: 0x2a3344,
                inline_text: 0xe8edf5,
                selection: 0x4055c8,
                selection_text: 0xffffff,
                caret: 0x93a5ff,
                success: 0x5ccf8f,
            }
        } else {
            Self {
                dark: false,
                paper: 0xffffff,
                mist: 0xf5f6f8,
                navy: 0x202831,
                slate: 0x637083,
                indigo: 0x4055c8,
                indigo_tint: 0xe9ecfb,
                border: 0xe2e6ee,
                demo_bg: 0xfdf0d5,
                demo_text: 0x8a5a12,
                demo_border: 0xf0dcae,
                error_bg: 0xfdecec,
                error_text: 0x8c2b23,
                error_border: 0xf3c2c2,
                hover_bg: 0xeceff5,
                button: 0x4055c8,
                button_hover: 0x35479e,
                on_button: 0xffffff,
                code_bg: 0xf5f6f8,
                code_text: 0x202831,
                inline_bg: 0xeef0f4,
                inline_text: 0x202831,
                selection: 0x4055c8,
                selection_text: 0xffffff,
                caret: 0x4055c8,
                success: 0x177245,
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
    fn light_is_the_existing_palette() {
        let p = Palette::new(false);
        assert_eq!(p.paper, 0xffffff);
        assert_eq!(p.mist, 0xf5f6f8);
        assert_eq!(p.navy, 0x202831);
        assert_eq!(p.slate, 0x637083);
        assert_eq!(p.indigo, 0x4055c8);
        assert_eq!(p.indigo_tint, 0xe9ecfb);
        assert_eq!(p.border, 0xe2e6ee);
        assert_eq!(p.demo_bg, 0xfdf0d5);
        assert_eq!(p.demo_text, 0x8a5a12);
        assert_eq!(p.demo_border, 0xf0dcae);
        assert_eq!(p.error_bg, 0xfdecec);
        assert_eq!(p.error_text, 0x8c2b23);
        assert_eq!(p.error_border, 0xf3c2c2);
        assert_eq!(p.hover_bg, 0xeceff5);
    }

    #[test]
    fn dark_layers_are_charcoal_not_black() {
        let p = Palette::new(true);
        // Not black, and the three surfaces are distinct layers.
        assert_ne!(p.paper, 0x000000);
        assert_ne!(p.paper, p.mist);
        assert_ne!(p.paper, p.code_bg);
        assert_ne!(p.mist, p.code_bg);
        for layer in [p.paper, p.mist, p.code_bg] {
            let (r, g, b) = ((layer >> 16) & 0xff, (layer >> 8) & 0xff, layer & 0xff);
            // Raised charcoal/slate: every channel present, none near white.
            assert!(r >= 0x14 && g >= 0x19 && b >= 0x21, "{layer:06x}");
            assert!(r <= 0x40 && g <= 0x45 && b <= 0x55, "{layer:06x}");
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
                ("navy/indigo_tint", p.navy, p.indigo_tint),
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

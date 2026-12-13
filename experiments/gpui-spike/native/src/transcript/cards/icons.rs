//! Work-log kind glyphs: one 16 px monochrome Tabler mark per
//! [`ActivityKind`], embedded with `include_bytes!` directly from
//! the tracked mobile-nitro SVG assets (no copies in this spike, no
//! downloads, no redrawn artwork). The full source list, generator
//! provenance, and the Tabler MIT license ship in the app bundle as
//! `assets/work/NOTICE.txt` (copied into Resources by
//! `scripts/build-app.sh`); `audit/work_icons.py` verifies that
//! accounting offline.
//!
//! GPUI's `svg()` element paints only the alpha mask of the SVG
//! data, tinted with the text color, so the sources' black strokes
//! become the caller's `color` and nothing else about the artwork
//! changes.

use crate::model::ActivityKind;
use gpui::{prelude::*, px, rgb, svg, AnyElement, Styled};

/// The embedded SVG bytes for one kind. Every path resolves
/// directly to a tracked file under
/// `apps/mobile-nitro/src/ui/icons/` in this repo; the audit
/// resolves each one and requires an exact match.
fn bytes(kind: ActivityKind) -> &'static [u8] {
    match kind {
        ActivityKind::Reasoning => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/android/brain.svg")
        }
        ActivityKind::Command => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/android/terminal2.svg")
        }
        ActivityKind::Read => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/android/eye.svg")
        }
        ActivityKind::Search => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/android/search.svg")
        }
        ActivityKind::Web => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/android/world.svg")
        }
        ActivityKind::Edit => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/android/edit.svg")
        }
        ActivityKind::Mcp => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/android/plug.svg")
        }
        ActivityKind::Tool => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/android/tool.svg")
        }
        ActivityKind::Delegate => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/tabler-robot.svg")
        }
        ActivityKind::Plan => include_bytes!(
            "../../../../../../apps/mobile-nitro/src/ui/icons/android/list-numbers.svg"
        ),
        ActivityKind::Todo => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/android/check.svg")
        }
        ActivityKind::Approval => include_bytes!(
            "../../../../../../apps/mobile-nitro/src/ui/icons/android/shield-check.svg"
        ),
        ActivityKind::Question => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/android/message.svg")
        }
        ActivityKind::Notice => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/android/bolt.svg")
        }
        ActivityKind::Error => include_bytes!(
            "../../../../../../apps/mobile-nitro/src/ui/icons/android/alert-circle.svg"
        ),
        ActivityKind::Compaction => {
            include_bytes!("../../../../../../apps/mobile-nitro/src/ui/icons/android/refresh.svg")
        }
        ActivityKind::Other => include_bytes!(
            "../../../../../../apps/mobile-nitro/src/ui/icons/android/info-circle.svg"
        ),
    }
}

/// The 16 px mark for `kind`, tinted `color` (an sRGB `0xRRGGBB`
/// value from the caller's palette).
pub(super) fn icon(kind: ActivityKind, color: u32) -> AnyElement {
    svg()
        .data(bytes(kind))
        .text_color(rgb(color))
        .size(px(16.))
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{DevicePixels, Size, SvgRenderer, SvgSize};
    use std::collections::HashSet;
    use std::sync::Arc;

    const ALL: &[ActivityKind] = &[
        ActivityKind::Reasoning,
        ActivityKind::Command,
        ActivityKind::Read,
        ActivityKind::Search,
        ActivityKind::Web,
        ActivityKind::Edit,
        ActivityKind::Mcp,
        ActivityKind::Tool,
        ActivityKind::Delegate,
        ActivityKind::Plan,
        ActivityKind::Todo,
        ActivityKind::Approval,
        ActivityKind::Question,
        ActivityKind::Notice,
        ActivityKind::Error,
        ActivityKind::Compaction,
        ActivityKind::Other,
    ];

    #[test]
    fn every_kind_has_distinct_svg_bytes_and_an_element() {
        let unique: HashSet<&[u8]> = ALL.iter().map(|kind| bytes(*kind)).collect();
        assert_eq!(unique.len(), ALL.len(), "one distinct asset per kind");
        for kind in ALL {
            let data = bytes(*kind);
            let text = std::str::from_utf8(data).expect("svg is utf-8");
            assert!(text.contains("<svg"), "{kind:?}");
            assert!(text.contains("viewBox=\"0 0 24 24\""), "{kind:?}");
            let _ = icon(*kind, 0x000000);
        }
    }

    #[test]
    fn every_kind_rasterizes_with_visible_and_clear_pixels() {
        let renderer = SvgRenderer::new(Arc::new(()));
        let size: Size<DevicePixels> = Size {
            width: DevicePixels(32),
            height: DevicePixels(32),
        };
        for kind in ALL {
            let parsed = renderer
                .parse_svg(bytes(*kind))
                .unwrap_or_else(|_| panic!("{kind:?} parses"));
            let raster = renderer
                .render_parsed(&parsed, SvgSize::Size(size))
                .unwrap_or_else(|_| panic!("{kind:?} rasterizes"));
            let pixels = raster.as_bytes(0).expect("raster bytes");
            assert!(
                !pixels.is_empty() && pixels.len().is_multiple_of(4),
                "{kind:?}"
            );
            let mut visible = 0usize;
            let mut clear = 0usize;
            for pixel in pixels.as_chunks::<4>().0 {
                if pixel[3] >= 128 {
                    visible += 1;
                } else if pixel[3] == 0 {
                    clear += 1;
                }
            }
            assert!(visible > 0, "{kind:?} has no visible pixel");
            assert!(clear > 0, "{kind:?} has no transparent pixel");
        }
    }
}

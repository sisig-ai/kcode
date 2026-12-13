//! Working-title shimmer for sidebar thread rows (PK-013).
//!
//! Electron parity (`TimelineRowParts.tsx` `ActivityShimmerOverlay`,
//! `index.css` `live-activity-focus`, `visibleAnimation.ts`): the base
//! title is muted, and a second copy of the same title in the foreground
//! color shows through a 72 px horizontal mask gradient that crosses
//! the line in 2.2 s in 30 steps (one step every ~73 ms). The mask
//! stops are 0 / .12 / .55 / 1 / .55 / .12 / 0 at
//! 0 / 15 / 35 / 50 / 65 / 85 / 100% of the 72 px window. The animation
//! pauses off-screen, while the document is hidden, and under reduced
//! motion, where Electron shows only a static cue instead.
//!
//! GPUI has no masked-text element, so the moving gradient is painted
//! per glyph: each shaped glyph is painted once, in the color obtained
//! by blending muted toward the foreground normal by the sweep profile
//! at the glyph's center. The gradient is therefore clipped to the
//! actual glyphs by construction (no rectangle ever shows), glyph
//! positions never move, and the title box has a fixed height, so a
//! tick cannot move its row. Titles wider than the row are truncated
//! with an ellipsis glyph shaped and painted the same way, and every
//! glyph paint is additionally clipped by a `content_mask` intersected
//! with the title bounds.
//!
//! Scheduling: a working row whose painted bounds actually intersect
//! both the window viewport and the current content mask (and whose
//! window is visible) claims the single outstanding tick slot for the
//! whole root from its canvas prepaint. The claim spawns one detached
//! ~73 ms one-shot timer; when it fires it clears the slot and, only
//! if this frame's painted flag is still set and the window is still
//! visible, advances the cumulative tick count and notifies the root
//! through a weak handle. The painted step is not the tick count: it
//! is the monotonic running time over the 2.2 s / 30-step cycle
//! (timer lateness therefore skips steps instead of accumulating
//! drift), accumulated only while a visible working row paints and
//! frozen from the first unpainted frame or a stale/hidden fire
//! until the next visible paint resumes it, as the CSS play-state
//! pauses. The flag is cleared at the start of every root render
//! and set only by a visible working prepaint, so a timer left
//! outstanding when the last working row is clipped, collapsed, or
//! resolved — or the window is hidden — fires stale: it consumes the
//! flag, neither advances nor notifies, and nothing re-arms until a
//! later paint passes the same visibility test again. GPUI's
//! visibility refresh never marks views dirty, so the root also
//! observes window visibility and refreshes on becoming visible;
//! that render repaints and re-arms a shimmer stopped while hidden.
//! There are no continuous frames, at most one timer per root is ever
//! outstanding, and off-screen rows shape no glyphs. The claim, the
//! phase, and the flag live in interior cells shared with the paint
//! closures, so no canvas callback ever re-borrows the root entity
//! mid-paint.
//!
//! Reduced motion never schedules: a working row renders the static
//! cue Electron uses there — a 6 px blue-500 (`--info`) dot before a
//! muted title, included in the element returned here, so the layout
//! owner must not add a second working dot for rows it passes through
//! `title`. Normal motion working rows show only the shimmer (no dot).
//!
//! Smoke-only present simulation: `simulate_present` defaults to
//! false and production semantics are unchanged (a hidden window
//! never arms a tick). Only the `--poc-sidebar-smoke` driver
//! (`sideproof.rs`) may set it, only after a measured hidden-working
//! phase produced exactly zero ticks, and only while the window is
//! actually not visible. When set, only the `is_visible` term is
//! simulated; the viewport and content-mask intersections stay real,
//! so a clipped row still arms nothing.

use super::PocRoot;
use gpui::{
    div, point, prelude::*, px, rgb, App, Bounds, ContentMask, Context, Font, FontId, GlyphId,
    Hsla, ParentElement, Pixels, Rgba, Styled, TextRun, WeakEntity, Window,
};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::{Duration, Instant};

/// Timer cadence only: ~73 ms between repaints (unchanged). The
/// painted phase is derived from elapsed time over the exact cycle
/// below, not from counting these timers.
pub(crate) const STEP_MS: u64 = 73;
/// Steps per sweep cycle (`steps(30)` in the CSS animation).
const STEPS: u32 = 30;
/// Exact animation cycle, 2.2 s in the CSS `live-activity-focus`.
const CYCLE: Duration = Duration::from_millis(2200);
/// Width of the moving mask window, in logical pixels (4.5 rem).
const MASK_WIDTH: f32 = 72.;
/// Half the mask window; the gradient peak sits at the window center.
const MASK_HALF: f32 = MASK_WIDTH / 2.;
/// Title font size, in logical pixels.
const FONT_SIZE: f32 = 14.;
/// Fixed title box height, so ticks and state changes cannot move rows.
const TITLE_HEIGHT: f32 = 20.;
/// Ellipsis appended when a working title is truncated.
const ELLIPSIS: &str = "\u{2026}";
/// Static reduced-motion cue color: Tailwind v4 blue-500
/// (`oklch(62.3% 0.214 259.815)`), Electron's `--info` in both modes.
const REDUCED_DOT: u32 = 0x2b7fff;

/// Shared sweep state for one root: the cumulative tick count used as
/// proof (`ticks`), the single-outstanding-tick claim, the painted
/// flag a visible working prepaint sets for the current frame, and
/// the monotonic phase (running time accumulated before the current
/// segment, the segment anchor, and the first frame start that has
/// not painted yet). All live in cells so canvas paint closures and
/// the detached timer can share them without borrowing the root
/// entity during paint.
/// Last working-title prepaint evaluation, for smoke diagnostics
/// only (booleans and numbers; never text). `seen` is false until a
/// working canvas prepaints.
#[derive(Clone, Copy, Debug, Default)]
pub struct PrepaintDiag {
    pub seen: bool,
    pub bounds_x: f32,
    pub bounds_y: f32,
    pub bounds_w: f32,
    pub bounds_h: f32,
    pub mask_x: f32,
    pub mask_y: f32,
    pub mask_w: f32,
    pub mask_h: f32,
    pub window_visible: bool,
    pub viewport_hit: bool,
    pub mask_hit: bool,
    pub gate_pass: bool,
    pub glyphs: u64,
}

#[derive(Clone, Debug)]
pub struct Shimmer {
    ticks: Rc<Cell<u64>>,
    scheduled: Rc<Cell<bool>>,
    painted: Rc<Cell<bool>>,
    simulate_present: Rc<Cell<bool>>,
    claim_attempts: Rc<Cell<u64>>,
    claim_granted: Rc<Cell<u64>>,
    diag: Rc<RefCell<PrepaintDiag>>,
    phase_accum: Rc<Cell<Duration>>,
    phase_anchor: Rc<Cell<Option<Instant>>>,
    phase_candidate: Rc<Cell<Option<Instant>>>,
    phase_candidate_confirmed: Rc<Cell<bool>>,
}

impl Default for Shimmer {
    fn default() -> Self {
        Self {
            ticks: Rc::new(Cell::new(0)),
            scheduled: Rc::new(Cell::new(false)),
            painted: Rc::new(Cell::new(false)),
            simulate_present: Rc::new(Cell::new(false)),
            claim_attempts: Rc::new(Cell::new(0)),
            claim_granted: Rc::new(Cell::new(0)),
            diag: Rc::new(RefCell::new(PrepaintDiag::default())),
            phase_accum: Rc::new(Cell::new(Duration::ZERO)),
            phase_anchor: Rc::new(Cell::new(None)),
            phase_candidate: Rc::new(Cell::new(None)),
            phase_candidate_confirmed: Rc::new(Cell::new(false)),
        }
    }
}

impl Shimmer {
    /// Cumulative ticks fired for this root, across all working rows.
    pub fn ticks(&self) -> u64 {
        self.ticks.get()
    }

    /// Current step within the 30-step sweep cycle, from monotonic
    /// running time over the 2.2 s cycle (not from `ticks`): a late
    /// timer skips steps instead of stretching the cycle. While a
    /// frame is in flight the phase is frozen at that frame's start.
    pub fn step(&self) -> u32 {
        self.step_at(Instant::now())
    }

    fn step_at(&self, now: Instant) -> u32 {
        step_for_elapsed(self.elapsed_at(now))
    }

    /// Running time so far: accumulated segments plus the current
    /// segment, capped at a pending candidate pause (the first
    /// frame start that has not painted yet).
    fn elapsed_at(&self, now: Instant) -> Duration {
        match self.phase_anchor.get() {
            Some(anchor) => {
                let end = self.phase_candidate.get().unwrap_or(now);
                self.phase_accum.get() + end.saturating_duration_since(anchor)
            }
            None => self.phase_accum.get(),
        }
    }

    /// Freeze the phase at `at`, discarding any candidate pause.
    fn pause_phase_at(&self, at: Instant) {
        if let Some(anchor) = self.phase_anchor.replace(None) {
            self.phase_accum
                .set(self.phase_accum.get() + at.saturating_duration_since(anchor));
        }
        self.phase_candidate.set(None);
        self.phase_candidate_confirmed.set(false);
    }

    /// Cumulative fired ticks (proof only; unchanged by the phase).
    pub(crate) fn advance(&self) {
        self.ticks.set(self.ticks.get().wrapping_add(1));
    }

    /// Smoke-only present simulation (default off; see module doc).
    /// Only the sidebar smoke driver sets this, and only while the
    /// window is actually not visible.
    pub fn simulate_present(&self) -> bool {
        self.simulate_present.get()
    }

    pub fn set_simulate_present(&self, on: bool) {
        self.simulate_present.set(on);
    }

    pub fn scheduled(&self) -> bool {
        self.scheduled.get()
    }

    pub fn painted_flag(&self) -> bool {
        self.painted.get()
    }

    pub fn claim_attempts(&self) -> u64 {
        self.claim_attempts.get()
    }

    pub fn claim_granted(&self) -> u64 {
        self.claim_granted.get()
    }

    pub fn prepaint_diag(&self) -> PrepaintDiag {
        *self.diag.borrow()
    }

    fn note_prepaint(&self, diag: PrepaintDiag) {
        *self.diag.borrow_mut() = PrepaintDiag { seen: true, ..diag };
    }

    /// Claim the one outstanding tick slot. Returns true only for the
    /// first caller since the slot was last released.
    fn claim(&self) -> bool {
        self.claim_attempts.set(self.claim_attempts.get().wrapping_add(1));
        let granted = claim(&self.scheduled);
        if granted {
            self.claim_granted.set(self.claim_granted.get().wrapping_add(1));
        }
        granted
    }

    fn release(&self) {
        self.scheduled.set(false);
    }

    /// Clear the painted flag at the start of a root render. A
    /// working row that is still actually visible re-sets it during
    /// that frame's prepaint; a row clipped, collapsed, resolved, or
    /// hidden leaves it cleared, so an outstanding timer goes stale.
    /// Also records the candidate pause point for the phase: the
    /// first frame start that does not paint. A candidate carried
    /// over from an earlier unpainted frame becomes confirmed, so
    /// the next visible paint resumes from it instead of jumping.
    pub(crate) fn begin_frame(&self) {
        self.begin_frame_at(Instant::now());
    }

    fn begin_frame_at(&self, now: Instant) {
        if self.phase_anchor.get().is_some() {
            if self.phase_candidate.get().is_none() {
                self.phase_candidate.set(Some(now));
                self.phase_candidate_confirmed.set(false);
            } else {
                self.phase_candidate_confirmed.set(true);
            }
        }
        self.painted.set(false);
    }

    /// Record that a visible working row painted during this frame.
    fn mark_painted(&self) {
        self.mark_painted_at(Instant::now());
    }

    fn mark_painted_at(&self, now: Instant) {
        self.painted.set(true);
        match self.phase_anchor.get() {
            Some(anchor) if self.phase_candidate_confirmed.get() => {
                // An earlier frame went unpainted: fold the pause at
                // its start and resume from this paint. An unconfirmed
                // candidate is this frame's render gap, not a pause,
                // so the segment stays continuous across frames.
                let at = self.phase_candidate.get().unwrap_or(now);
                self.phase_accum
                    .set(self.phase_accum.get() + at.saturating_duration_since(anchor));
                self.phase_anchor.set(Some(now));
            }
            Some(_) => {}
            None => self.phase_anchor.set(Some(now)),
        }
        self.phase_candidate.set(None);
        self.phase_candidate_confirmed.set(false);
    }

    /// Consume the painted flag when the outstanding timer fires.
    /// Returns true only when a visible working row painted since
    /// the last consume (or frame reset) and the window is still
    /// visible; the flag is consumed either way, so a stale fire
    /// cannot be spent later by an unrelated repaint. A stale or
    /// hidden fire also freezes the phase (at the candidate frame
    /// start, or at the fire when the last paint is still flagged).
    fn consume_tick(&self, window_visible: bool) -> bool {
        self.consume_tick_at(window_visible, Instant::now())
    }

    fn consume_tick_at(&self, window_visible: bool, now: Instant) -> bool {
        let painted = self.painted.replace(false);
        let tick = window_visible && painted;
        if !tick {
            let at = self.phase_candidate.get().unwrap_or(now);
            self.pause_phase_at(at);
        }
        tick
    }
}

/// The single-outstanding claim, over a bare cell for testability.
fn claim(scheduled: &Cell<bool>) -> bool {
    !scheduled.replace(true)
}

/// The foreground sweep alpha at `distance` px from the mask center,
/// interpolating the CSS gradient stops linearly.
fn sweep_alpha(distance: f32) -> f32 {
    const STOPS: [(f32, f32); 7] = [
        (-36., 0.),
        (-25.2, 0.12),
        (-10.8, 0.55),
        (0., 1.),
        (10.8, 0.55),
        (25.2, 0.12),
        (36., 0.),
    ];
    if distance <= STOPS[0].0 || distance >= STOPS[STOPS.len() - 1].0 {
        return 0.;
    }
    for pair in STOPS.windows(2) {
        let (x0, y0) = pair[0];
        let (x1, y1) = pair[1];
        if distance <= x1 {
            return y0 + (y1 - y0) * (distance - x0) / (x1 - x0);
        }
    }
    0.
}

/// Step within the cycle for a monotonic running `elapsed`, over
/// the exact 2.2 s cycle (`steps(30)`), wrapping each cycle.
fn step_for_elapsed(elapsed: Duration) -> u32 {
    let cycle_ms = CYCLE.as_millis();
    let within_ms = elapsed.as_millis() % cycle_ms;
    ((within_ms * u128::from(STEPS)) / cycle_ms) as u32
}

/// Mask center, in title-local x, for `step` of the cycle. The
/// 72 px window starts fully left of the title and its center crosses
/// from -36 to width+108 as the step advances, as in the CSS
/// `translateX(0 -> 100%)` of the (width + 144px) overlay.
fn sweep_center(width: f32, step: u32) -> f32 {
    let progress = (step % STEPS) as f32 / STEPS as f32;
    -MASK_HALF + progress * (width + 2. * MASK_WIDTH)
}

/// Blend muted toward normal by `alpha` (the per-glyph sweep color).
fn blend(muted: Rgba, normal: Rgba, alpha: f32) -> Hsla {
    let alpha = alpha.clamp(0., 1.);
    Hsla::from(Rgba {
        r: muted.r + (normal.r - muted.r) * alpha,
        g: muted.g + (normal.g - muted.g) * alpha,
        b: muted.b + (normal.b - muted.b) * alpha,
        a: 1.,
    })
}

/// True when `bounds` has a non-empty intersection with both the
/// viewport and the inherited content mask.
fn intersects_visible(
    bounds: Bounds<Pixels>,
    viewport: Bounds<Pixels>,
    mask: Bounds<Pixels>,
) -> bool {
    !bounds.intersect(&viewport).intersect(&mask).is_empty()
}

/// Effective presentation term: real window visibility, or the
/// smoke-only simulation flag. Simulation never replaces the
/// viewport/mask terms.
fn present_term(window_visible: bool, simulate_present: bool) -> bool {
    window_visible || simulate_present
}

fn bounds_visible(bounds: Bounds<Pixels>, window: &Window, simulate_present: bool) -> bool {
    // A minimized, occluded, or sleeping-display window is not
    // presented, so its rows must not arm timers (the Intersection-
    // Observer + document-visibility pause in Electron).
    if !present_term(window.is_visible(), simulate_present) {
        return false;
    }
    let viewport = Bounds {
        origin: point(px(0.), px(0.)),
        size: window.viewport_size(),
    };
    intersects_visible(bounds, viewport, window.content_mask().bounds)
}

/// Per-glyph extents: each glyph extends to the next distinct glyph
/// x greater than its own (or the line width when none is greater),
/// so glyphs sharing an x (a base and its combining marks) share the
/// same extent and travel together through truncation and coloring.
/// The next-greater is global, not the following glyph, so
/// nonmonotonic shaped runs keep the same widths; sorting the
/// distinct xs once makes each lookup a binary search.
fn glyph_widths(xs: &[f32], total: f32) -> Vec<f32> {
    let mut distinct: Vec<f32> = xs.to_vec();
    distinct.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    distinct.dedup();
    xs.iter()
        .map(|&x| {
            let next = distinct.partition_point(|&v| v <= x);
            let end = distinct.get(next).copied().unwrap_or(total);
            (end - x).max(0.)
        })
        .collect()
}

/// One glyph ready to paint, in title-local coordinates.
struct ReadyGlyph {
    font_id: FontId,
    id: GlyphId,
    x: f32,
    y: f32,
    width: f32,
    is_emoji: bool,
}

/// Shaped, possibly truncated glyphs plus the baseline offset.
struct Prepared {
    glyphs: Vec<ReadyGlyph>,
    baseline: f32,
}

/// Shape `text` at 14 px in the inherited font (family, weight, style,
/// features, and fallbacks all come from the row's text style; only the
/// size is forced), truncating with an ellipsis when the shaped width
/// exceeds the available bounds.
fn prepare(text: &str, bounds: Bounds<Pixels>, window: &mut Window, color: Hsla) -> Prepared {
    let bounds_width = f32::from(bounds.size.width);
    let bounds_height = f32::from(bounds.size.height);
    let style = window.text_style();
    let font = Font {
        family: style.font_family.clone(),
        features: style.font_features.clone(),
        fallbacks: style.font_fallbacks.clone(),
        weight: style.font_weight,
        style: style.font_style,
    };
    let run = |len: usize| TextRun {
        len,
        font: font.clone(),
        color,
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    let text_system = window.text_system().clone();
    let layout = text_system.layout_line(text, px(FONT_SIZE), &[run(text.len())], None);
    let layout_width = f32::from(layout.width);
    let mut flat: Vec<(FontId, gpui::ShapedGlyph)> = Vec::new();
    for shaped_run in &layout.runs {
        for glyph in shaped_run.glyphs.iter() {
            flat.push((shaped_run.font_id, glyph.clone()));
        }
    }
    let xs: Vec<f32> = flat.iter().map(|(_, g)| f32::from(g.position.x)).collect();
    let widths = glyph_widths(&xs, layout_width);

    let mut glyphs: Vec<ReadyGlyph> = Vec::new();
    let mut kept_width = 0f32;
    if layout_width <= bounds_width {
        for ((font_id, glyph), width) in flat.iter().zip(widths.iter()) {
            let x = f32::from(glyph.position.x);
            kept_width = kept_width.max(x + width);
            glyphs.push(ReadyGlyph {
                font_id: *font_id,
                id: glyph.id,
                x,
                y: f32::from(glyph.position.y),
                width: *width,
                is_emoji: glyph.is_emoji,
            });
        }
    } else {
        // Truncate: keep whole glyphs that fit beside an ellipsis,
        // then shape and append the ellipsis at the kept edge. When
        // even the ellipsis does not fit it is still appended and the
        // paint-time content mask clips it.
        let ellipsis =
            text_system.layout_line(ELLIPSIS, px(FONT_SIZE), &[run(ELLIPSIS.len())], None);
        let ellipsis_width = f32::from(ellipsis.width);
        let budget = bounds_width - ellipsis_width;
        for ((font_id, glyph), width) in flat.iter().zip(widths.iter()) {
            let x = f32::from(glyph.position.x);
            if x + width <= budget + 0.01 {
                kept_width = kept_width.max(x + width);
                glyphs.push(ReadyGlyph {
                    font_id: *font_id,
                    id: glyph.id,
                    x,
                    y: f32::from(glyph.position.y),
                    width: *width,
                    is_emoji: glyph.is_emoji,
                });
            }
        }
        let exs: Vec<f32> = ellipsis
            .runs
            .iter()
            .flat_map(|r| r.glyphs.iter().map(|g| f32::from(g.position.x)))
            .collect();
        let ewidths = glyph_widths(&exs, ellipsis_width);
        let mut index = 0usize;
        for shaped_run in &ellipsis.runs {
            for glyph in shaped_run.glyphs.iter() {
                let width = ewidths.get(index).copied().unwrap_or(ellipsis_width);
                index += 1;
                glyphs.push(ReadyGlyph {
                    font_id: shaped_run.font_id,
                    id: glyph.id,
                    x: kept_width + f32::from(glyph.position.x),
                    y: f32::from(glyph.position.y),
                    width,
                    is_emoji: glyph.is_emoji,
                });
            }
        }
    }

    let ascent = f32::from(layout.ascent);
    let descent = f32::from(layout.descent);
    let baseline = (bounds_height - (ascent + descent)) / 2. + ascent;
    Prepared { glyphs, baseline }
}

/// Arm the root's next tick, if no tick is already outstanding. The
/// detached one-shot clears the claim when it fires and advances the
/// tick count only when it consumes this frame's painted flag
/// while the window is still visible; a stale fire (last working
/// row clipped, collapsed, or resolved, or the window hidden since
/// the claim) neither advances nor notifies. Re-arming is left to
/// the next paint that passes the visibility test.
fn request_tick(weak: &WeakEntity<PocRoot>, pulse: &Shimmer, app: &mut App) {
    if !pulse.claim() {
        return;
    }
    let weak = weak.clone();
    let pulse = pulse.clone();
    app.spawn(async move |app| {
        app.background_executor()
            .timer(Duration::from_millis(STEP_MS))
            .await;
        pulse.release();
        let _ = weak.update_in(app, |_root, window, cx| {
            // Smoke-only simulation replaces only this visibility
            // term; the painted flag was set only after the real
            // viewport+mask gate passed in prepaint.
            let visible = present_term(window.is_visible(), pulse.simulate_present());
            if pulse.consume_tick(visible) {
                pulse.advance();
                cx.notify();
            }
        });
    })
    .detach();
}

/// Static title: 14 px, single line, truncating, inheriting the row's
/// font weight and (unless `color` is given) the row's text color.
fn static_title(text: String, color: Option<u32>) -> gpui::Div {
    let mut inner = div()
        .flex_1()
        .min_w(px(0.))
        .truncate()
        .text_size(px(FONT_SIZE))
        .child(text);
    if let Some(color) = color {
        inner = inner.text_color(rgb(color));
    }
    div()
        .flex_1()
        .min_w(px(0.))
        .h(px(TITLE_HEIGHT))
        .flex()
        .items_center()
        .child(inner)
}

/// Reduced-motion working title: the static 6 px blue dot before a
/// muted 14 px title. Never schedules a tick.
fn reduced_title(text: String, muted: u32) -> gpui::Div {
    div()
        .flex_1()
        .min_w(px(0.))
        .h(px(TITLE_HEIGHT))
        .flex()
        .items_center()
        .gap(px(6.))
        .child(
            div()
                .flex_none()
                .w(px(6.))
                .h(px(6.))
                .rounded_full()
                .bg(rgb(REDUCED_DOT)),
        )
        .child(static_title(text, Some(muted)))
}

/// Thread title element for a sidebar row.
///
/// Non-working rows render the static path (row color and weight
/// inherited). Working rows render the muted-to-normal sweep clipped
/// to the shaped glyphs, unless reduced motion is on, in which case
/// they render the static blue-dot cue. The returned element is a
/// 14 px single-line `flex_1` box with `min_w(0)` and a fixed height;
/// it has no interactive handlers of its own, so the surrounding row
/// controls stay hittable.
pub fn title(
    text: String,
    normal: u32,
    muted: u32,
    working: bool,
    pulse: &Shimmer,
    cx: &mut Context<PocRoot>,
) -> gpui::AnyElement {
    if !working {
        return static_title(text, None).into_any_element();
    }
    if cx.reduce_motion() {
        return reduced_title(text, muted).into_any_element();
    }

    let step = pulse.step();
    let weak = cx.entity().downgrade();
    let pulse = pulse.clone();
    let normal_rgba = rgb(normal);
    let muted_rgba = rgb(muted);
    let muted_hsla = Hsla::from(muted_rgba);

    let canvas = gpui::canvas(
        move |bounds, window, app| {
            let simulate = pulse.simulate_present();
            let gate_pass = bounds_visible(bounds, window, simulate);
            // Smoke diagnostics: record each gate term separately so
            // a locked display (viewport/mask hit, window hidden)
            // is distinguishable from a clipped row. Numbers and
            // booleans only; no text ever enters the diag cell.
            let viewport = Bounds {
                origin: point(px(0.), px(0.)),
                size: window.viewport_size(),
            };
            let mask = window.content_mask().bounds;
            let diag = PrepaintDiag {
                seen: true,
                bounds_x: f32::from(bounds.origin.x),
                bounds_y: f32::from(bounds.origin.y),
                bounds_w: f32::from(bounds.size.width),
                bounds_h: f32::from(bounds.size.height),
                mask_x: f32::from(mask.origin.x),
                mask_y: f32::from(mask.origin.y),
                mask_w: f32::from(mask.size.width),
                mask_h: f32::from(mask.size.height),
                window_visible: window.is_visible(),
                viewport_hit: !bounds.intersect(&viewport).is_empty(),
                mask_hit: !bounds.intersect(&mask).is_empty(),
                gate_pass,
                glyphs: 0,
            };
            pulse.note_prepaint(diag);
            if !gate_pass {
                // Off-screen, clipped by the content mask, or the
                // window hidden: shape no glyphs and arm nothing.
                // The painted flag stays cleared by this frame's
                // root render, so any outstanding timer fires stale.
                return Prepared {
                    glyphs: Vec::new(),
                    baseline: 0.,
                };
            }
            pulse.mark_painted();
            let prepared = prepare(&text, bounds, window, muted_hsla);
            pulse.note_prepaint(PrepaintDiag {
                glyphs: prepared.glyphs.len() as u64,
                ..diag
            });
            request_tick(&weak, &pulse, app);
            prepared
        },
        move |bounds, prepared, window, _cx| {
            let center = sweep_center(f32::from(bounds.size.width), step);
            window.with_content_mask(Some(ContentMask { bounds }), |window| {
                for glyph in &prepared.glyphs {
                    let origin = point(
                        bounds.origin.x + px(glyph.x),
                        bounds.origin.y + px(prepared.baseline + glyph.y),
                    );
                    if glyph.is_emoji {
                        let _ = window.paint_emoji(origin, glyph.font_id, glyph.id, px(FONT_SIZE));
                    } else {
                        let alpha = sweep_alpha(glyph.x + glyph.width / 2. - center);
                        let _ = window.paint_glyph(
                            origin,
                            glyph.font_id,
                            glyph.id,
                            px(FONT_SIZE),
                            blend(muted_rgba, normal_rgba, alpha),
                        );
                    }
                }
            });
        },
    )
    .w_full()
    .h_full()
    .min_w(px(0.));

    div()
        .flex_1()
        .min_w(px(0.))
        .h(px(TITLE_HEIGHT))
        .relative()
        .text_size(px(FONT_SIZE))
        .child(canvas)
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn near(a: f32, b: f32) -> bool {
        (a - b).abs() < 0.001
    }

    #[test]
    fn alpha_matches_css_gradient_stops() {
        assert!(near(sweep_alpha(0.), 1.));
        assert!(near(sweep_alpha(-10.8), 0.55));
        assert!(near(sweep_alpha(10.8), 0.55));
        assert!(near(sweep_alpha(-25.2), 0.12));
        assert!(near(sweep_alpha(25.2), 0.12));
        assert!(near(sweep_alpha(-36.), 0.));
        assert!(near(sweep_alpha(36.), 0.));
        assert!(near(sweep_alpha(-100.), 0.));
        assert!(near(sweep_alpha(100.), 0.));
        // Linear between the -25.2 (.12) and -10.8 (.55) stops.
        assert!(near(sweep_alpha(-18.), 0.335));
        assert!(near(sweep_alpha(18.), 0.335));
    }

    #[test]
    fn center_crosses_the_title_over_the_cycle() {
        // Width 200: the center starts one half-mask left of the
        // title, sits mid-title at the half step, and the 30th step
        // wraps back to the start of the next cycle.
        assert!(near(sweep_center(200., 0), -36.));
        assert!(near(sweep_center(200., 15), 136.));
        assert!(near(sweep_center(200., 30), -36.));
        assert!(sweep_center(200., 1) > sweep_center(200., 0));
        assert!(sweep_center(200., 29) > sweep_center(200., 15));
    }

    #[test]
    fn blend_endpoints_and_midpoint() {
        let muted = rgb(0x787774);
        let normal = rgb(0x37352f);
        let at_muted = blend(muted, normal, 0.);
        assert!(near(at_muted.l, Hsla::from(muted).l));
        let at_normal = blend(muted, normal, 1.);
        let expected = Hsla::from(normal);
        assert!(near(at_normal.h, expected.h));
        assert!(near(at_normal.s, expected.s));
        assert!(near(at_normal.l, expected.l));
        assert!(near(at_normal.a, 1.));
        // Out-of-range alphas clamp.
        let clamped = blend(muted, normal, 2.);
        assert!(near(clamped.l, expected.l));
    }

    #[test]
    fn claim_admits_exactly_one_outstanding_tick() {
        let cell = Cell::new(false);
        assert!(claim(&cell));
        assert!(!claim(&cell));
        assert!(!claim(&cell));
        cell.set(false);
        assert!(claim(&cell));
    }

    #[test]
    fn ticks_are_cumulative_and_do_not_drive_the_step() {
        let pulse = Shimmer::default();
        assert_eq!(pulse.ticks(), 0);
        assert_eq!(pulse.step(), 0);
        for _ in 0..31 {
            pulse.advance();
        }
        assert_eq!(pulse.ticks(), 31);
        // No visible paint has started the monotonic phase, so fired
        // ticks alone leave the step at the cycle start.
        assert_eq!(pulse.step(), 0);
        let clone = pulse.clone();
        clone.advance();
        assert_eq!(pulse.ticks(), 32);
        assert!(pulse.claim());
        assert!(!pulse.claim());
        pulse.release();
        assert!(pulse.claim());
    }

    #[test]
    fn step_for_elapsed_uses_the_exact_2p2s_cycle() {
        assert_eq!(step_for_elapsed(Duration::ZERO), 0);
        assert_eq!(step_for_elapsed(Duration::from_millis(73)), 0);
        assert_eq!(step_for_elapsed(Duration::from_millis(74)), 1);
        assert_eq!(step_for_elapsed(Duration::from_millis(1100)), 15);
        assert_eq!(step_for_elapsed(Duration::from_millis(2199)), 29);
        assert_eq!(step_for_elapsed(Duration::from_millis(2200)), 0);
        assert_eq!(step_for_elapsed(Duration::from_millis(2274)), 1);
    }

    #[test]
    fn late_timers_skip_steps_instead_of_drifting() {
        let pulse = Shimmer::default();
        let t0 = Instant::now();
        pulse.mark_painted_at(t0);
        // One tick fired late, at +200 ms: the step follows elapsed
        // time (200 ms is step 2), not the single counted tick.
        assert!(pulse.consume_tick_at(true, t0 + Duration::from_millis(200)));
        pulse.advance();
        assert_eq!(pulse.ticks(), 1);
        assert_eq!(pulse.step_at(t0 + Duration::from_millis(200)), 2);
    }

    #[test]
    fn steady_frames_keep_one_continuous_phase_segment() {
        let pulse = Shimmer::default();
        let t0 = Instant::now();
        pulse.mark_painted_at(t0);
        // 30 frames, each painting 1 ms after its frame start: the
        // render-to-paint gap is not a pause, so after a full cycle
        // of frame starts the phase wraps exactly with elapsed time.
        for frame in 1..=30u64 {
            let begin = t0 + Duration::from_millis(frame * 73);
            pulse.begin_frame_at(begin);
            assert_eq!(
                pulse.step_at(begin),
                step_for_elapsed(Duration::from_millis(frame * 73)),
                "frame {frame}"
            );
            pulse.mark_painted_at(begin + Duration::from_millis(1));
        }
        assert_eq!(
            pulse.step_at(t0 + Duration::from_millis(2200)),
            0,
            "render gaps must not accumulate as pauses"
        );
    }

    #[test]
    fn unpainted_frames_freeze_and_visible_paint_resumes_the_phase() {
        let pulse = Shimmer::default();
        let t0 = Instant::now();
        pulse.mark_painted_at(t0);
        // An unpainted frame starts at +100 ms and stays unpainted:
        // the phase freezes there across later frames and time.
        pulse.begin_frame_at(t0 + Duration::from_millis(100));
        pulse.begin_frame_at(t0 + Duration::from_millis(5000));
        assert_eq!(
            pulse.step_at(t0 + Duration::from_millis(5000)),
            step_for_elapsed(Duration::from_millis(100))
        );
        // The next visible paint resumes from the freeze point, so
        // +74 ms of new running time reaches step 2 (100 + 74 ms).
        pulse.mark_painted_at(t0 + Duration::from_millis(5000));
        assert_eq!(pulse.ticks(), 0, "pausing must not invent ticks");
        pulse.begin_frame_at(t0 + Duration::from_millis(5074));
        assert_eq!(
            pulse.step_at(t0 + Duration::from_millis(5074)),
            step_for_elapsed(Duration::from_millis(174))
        );
    }

    #[test]
    fn hidden_fire_freezes_the_phase_until_the_next_visible_paint() {
        let pulse = Shimmer::default();
        let t0 = Instant::now();
        pulse.mark_painted_at(t0);
        assert!(!pulse.consume_tick_at(false, t0 + Duration::from_millis(100)));
        assert_eq!(
            pulse.step_at(t0 + Duration::from_millis(5000)),
            step_for_elapsed(Duration::from_millis(100))
        );
        pulse.mark_painted_at(t0 + Duration::from_millis(5000));
        pulse.begin_frame_at(t0 + Duration::from_millis(5074));
        assert_eq!(
            pulse.step_at(t0 + Duration::from_millis(5074)),
            step_for_elapsed(Duration::from_millis(174))
        );
        assert_eq!(pulse.ticks(), 0);
    }

    #[test]
    fn tick_requires_a_paint_since_frame_start_and_consumes_it() {
        let pulse = Shimmer::default();
        // Frame starts clear: with no visible working paint this
        // frame, a firing timer is stale (row clipped, collapsed,
        // or resolved since the claim) and must not tick.
        pulse.begin_frame();
        assert!(!pulse.consume_tick(true));
        // A visible working prepaint arms exactly one tick.
        pulse.mark_painted();
        assert!(pulse.consume_tick(true));
        // Firing consumed the flag: a second fire before the next
        // visible paint is stale too.
        assert!(!pulse.consume_tick(true));
        // A new frame clears a set flag as well.
        pulse.mark_painted();
        pulse.begin_frame();
        assert!(!pulse.consume_tick(true));
    }

    #[test]
    fn hidden_window_fire_consumes_without_ticking() {
        let pulse = Shimmer::default();
        pulse.begin_frame();
        pulse.mark_painted();
        // Window hidden at fire time: no tick, and the flag is
        // consumed so becoming visible alone cannot spend it; the
        // visibility refresh re-renders and repaints first.
        assert!(!pulse.consume_tick(false));
        assert!(!pulse.consume_tick(true));
        assert_eq!(pulse.ticks(), 0);
    }

    #[test]
    fn simulate_present_replaces_only_the_visibility_term() {
        // Real visibility passes; hidden without simulation fails.
        assert!(present_term(true, false));
        assert!(!present_term(false, false));
        // Smoke simulation (when the driver enables it) passes the
        // presentation term only.
        assert!(present_term(false, true));
        assert!(present_term(true, true));
        // Default is off, and clones share the flag.
        let pulse = Shimmer::default();
        assert!(!pulse.simulate_present());
        let clone = pulse.clone();
        clone.set_simulate_present(true);
        assert!(pulse.simulate_present());
        pulse.set_simulate_present(false);
        assert!(!clone.simulate_present());
    }

    #[test]
    fn claim_counters_track_attempts_and_grants() {
        let pulse = Shimmer::default();
        assert_eq!(pulse.claim_attempts(), 0);
        assert_eq!(pulse.claim_granted(), 0);
        assert!(pulse.claim());
        assert!(!pulse.claim());
        assert_eq!(pulse.claim_attempts(), 2);
        assert_eq!(pulse.claim_granted(), 1);
        assert!(pulse.scheduled());
        pulse.release();
        assert!(!pulse.scheduled());
        assert!(pulse.claim());
        assert_eq!(pulse.claim_granted(), 2);
    }

    #[test]
    fn visibility_requires_viewport_and_mask_intersection() {
        let viewport = Bounds {
            origin: point(px(0.), px(0.)),
            size: gpui::size(px(300.), px(200.)),
        };
        let mask = viewport;
        let inside = Bounds {
            origin: point(px(10.), px(10.)),
            size: gpui::size(px(100.), px(20.)),
        };
        assert!(intersects_visible(inside, viewport, mask));
        // Scrolled below the viewport.
        let below = Bounds {
            origin: point(px(10.), px(250.)),
            size: gpui::size(px(100.), px(20.)),
        };
        assert!(!intersects_visible(below, viewport, mask));
        // Inside the viewport but outside the content mask (a
        // collapsed or clipped scroll region).
        let clipped_mask = Bounds {
            origin: point(px(0.), px(150.)),
            size: gpui::size(px(300.), px(50.)),
        };
        assert!(!intersects_visible(inside, viewport, clipped_mask));
        // Zero-area bounds never intersect.
        let flat = Bounds {
            origin: point(px(10.), px(10.)),
            size: gpui::size(px(100.), px(0.)),
        };
        assert!(!intersects_visible(flat, viewport, mask));
    }

    #[test]
    fn glyph_widths_extend_to_the_next_distinct_x() {
        assert_eq!(glyph_widths(&[0., 10., 25.], 40.), vec![10., 15., 15.]);
        // A combining mark shares its base x and extent.
        assert_eq!(glyph_widths(&[0., 0., 8.], 12.), vec![8., 8., 4.]);
        assert!(glyph_widths(&[], 0.).is_empty());
        // The greatest x extends to the line width, clamped at zero
        // when the line is narrower than the glyph position.
        assert_eq!(glyph_widths(&[5., 5.], 9.), vec![4., 4.]);
        assert_eq!(glyph_widths(&[10.], 5.), vec![0.]);
    }

    #[test]
    fn glyph_widths_use_the_global_next_greater_for_nonmonotonic_runs() {
        // Out-of-order shaped runs: each glyph still extends to the
        // next distinct x greater than its own, wherever it occurs.
        assert_eq!(
            glyph_widths(&[10., 0., 25., 10.], 40.),
            vec![15., 10., 15., 15.]
        );
        assert_eq!(glyph_widths(&[25., 10., 0.], 40.), vec![15., 15., 10.]);
        // Same-x glyphs stay together even when nonmonotonic.
        assert_eq!(glyph_widths(&[8., 0., 0., 8.], 12.), vec![4., 8., 8., 4.]);
    }
}

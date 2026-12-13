//! Bounded in-app benchmark support: sample collection and percentiles.
//! The driver in `view.rs` performs real GPUI mutations (thread switches,
//! prepends, window resizes, composer sends, streaming appends) and times
//! each one from dispatch to a double-`on_next_frame` callback — i.e. to
//! the frame tick after the first frame that painted the mutation. See
//! `README.md` for the exact timing definition printed by `--benchmark`.

use std::time::Instant;

/// How samples were timed. `Display` waits for real presented frames
/// (double `on_next_frame`); `OffscreenCpu` drives `Window::draw`
/// directly and measures CPU layout/paint only — explicitly not
/// display latency or GPU completion.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum BenchMode {
    #[default]
    Display,
    OffscreenCpu,
}

impl BenchMode {
    pub fn label(self) -> &'static str {
        match self {
            BenchMode::Display => "display-frame",
            BenchMode::OffscreenCpu => "offscreen-CPU-draw",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BenchKind {
    Switch,
    Prepend,
    Resize,
    Input,
}

impl BenchKind {
    pub fn label(self) -> &'static str {
        match self {
            BenchKind::Switch => "switch",
            BenchKind::Prepend => "prepend",
            BenchKind::Resize => "resize",
            BenchKind::Input => "input",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Sample {
    pub kind: BenchKind,
    pub elapsed_ms: f64,
}

#[derive(Clone, Debug, Default)]
pub struct BenchResults {
    pub mode: BenchMode,
    pub samples: Vec<Sample>,
    /// Largest absolute anchor drift observed across prepend/resize ops,
    /// in pixels (rows * row height). Zero means the anchor message and
    /// its intra-message offset survived every op.
    pub max_anchor_drift_px: f64,
    /// Ops where an anchor was expected but none could be captured.
    /// Missing anchors are counted and reported, never passed as zero.
    pub anchor_checked: usize,
    pub anchor_missing: usize,
    pub switches: usize,
    pub prepends: usize,
    pub resizes: usize,
    pub inputs: usize,
    /// Consecutive frame-tick intervals (ms) from the benchmark's own
    /// per-frame ticker, reported separately from op samples.
    pub frame_intervals_ms: Vec<f64>,
    /// Real keyDown dispatches that did not land (no text view, typed
    /// character not observed in the composer draft, or Return did not
    /// produce the sent user message).
    pub dispatch_failures: usize,
}

impl BenchResults {
    pub fn record(&mut self, kind: BenchKind, started: Instant) {
        self.record_at(kind, started, Instant::now());
    }

    /// Record with an explicit end timestamp (offscreen: captured
    /// immediately when `Window::draw` returns, before any yield).
    pub fn record_at(&mut self, kind: BenchKind, started: Instant, ended: Instant) {
        let sample = Sample {
            kind,
            elapsed_ms: ended.duration_since(started).as_secs_f64() * 1000.0,
        };
        match kind {
            BenchKind::Switch => self.switches += 1,
            BenchKind::Prepend => self.prepends += 1,
            BenchKind::Resize => self.resizes += 1,
            BenchKind::Input => self.inputs += 1,
        }
        self.samples.push(sample);
    }

    /// Record a checked anchor drift. Only called with a real captured
    /// anchor; absent anchors go through `note_anchor_missing`.
    pub fn note_anchor_drift(&mut self, drift_px: f64) {
        self.anchor_checked += 1;
        if drift_px.abs() > self.max_anchor_drift_px.abs() {
            self.max_anchor_drift_px = drift_px;
        }
    }

    pub fn note_anchor_missing(&mut self) {
        self.anchor_missing += 1;
    }

    pub fn note_frame_interval(&mut self, started: Instant) {
        self.frame_intervals_ms
            .push(started.elapsed().as_secs_f64() * 1000.0);
    }

    pub fn note_dispatch_failure(&mut self) {
        self.dispatch_failures += 1;
    }

    /// Overall pass: no timeout (caller-side), no missing anchors, no
    /// failed key dispatches.
    pub fn passed(&self, timed_out: bool) -> bool {
        !timed_out && self.anchor_missing == 0 && self.dispatch_failures == 0
    }

    pub fn samples_of(&self, kind: BenchKind) -> Vec<f64> {
        self.samples
            .iter()
            .filter(|s| s.kind == kind)
            .map(|s| s.elapsed_ms)
            .collect()
    }

    /// Human-readable report with the timing definition, per-kind
    /// p50/p95/max, and global percentiles over every recorded sample.
    pub fn report(&self, row_height_px: f64) -> String {
        let mut out = String::new();
        out.push_str(&format!("kcode-gpui-spike benchmark mode={}\n", self.mode.label()));
        match self.mode {
            BenchMode::Display => out.push_str(
                "timing definition: frame_ms/input_ms = wall-clock from just before the \
op dispatch to a callback delivered on the frame tick AFTER the first frame that \
painted the op outcome (double on_next_frame). It includes vsync wait (up to two \
frame intervals) plus render+paint; it does not wait for GPU completion. \
input ops are real in-process NSEvent keyDown dispatches to the composer's \
NSTextView (9 character keys spelling \"bench-key\", then Return keyCode 36 \
through the composer's send path); input_ms is therefore a key-to-frame proxy \
from keyDown dispatch to the painted frame after AppKit handling, the composer \
listener, and any send/stream render. frame_interval_ms is reported separately \
from the benchmark's consecutive frame-tick ticker and is not mixed into op samples.\n",
            ),
            BenchMode::OffscreenCpu => out.push_str(
                "timing definition (OFFSCREEN CPU, not display latency): each sample \
is CPU wall-clock from op dispatch through Window::draw() producing the frame \
plus ArenaClearNeeded::clear, driven explicitly by outer window updates. No \
vsync wait, no present, no GPU-completion wait, no fake frames. input_ms is \
keyDown-to-draw CPU: in-process NSEvent keyDown to the composer's NSTextView \
in our own window, then one explicit draw. frame_interval_ms is not collected \
offscreen (n=0) and never mixed into op samples.\n",
            ),
        }
        out.push_str(&format!(
            "anchor drift definition: absolute px between the model row of the \
pre-op top-visible anchor (message id + intra-message offset) and its row after \
the op, at row height {row_height_px:.0}px; 0 = anchor preserved exactly.\n"
        ));
        for kind in [
            BenchKind::Switch,
            BenchKind::Prepend,
            BenchKind::Resize,
            BenchKind::Input,
        ] {
            let values = self.samples_of(kind);
            if values.is_empty() {
                out.push_str(&format!("{}: n=0\n", kind.label()));
            } else {
                out.push_str(&format!(
                    "{}: n={} p50_ms={:.3} p95_ms={:.3} max_ms={:.3}\n",
                    kind.label(),
                    values.len(),
                    percentile(&values, 50.0),
                    percentile(&values, 95.0),
                    percentile(&values, 100.0),
                ));
            }
        }
        let all: Vec<f64> = self.samples.iter().map(|s| s.elapsed_ms).collect();
        if !all.is_empty() {
            out.push_str(&format!(
                "all: n={} p50_ms={:.3} p95_ms={:.3} max_ms={:.3}\n",
                all.len(),
                percentile(&all, 50.0),
                percentile(&all, 95.0),
                percentile(&all, 100.0),
            ));
        }
        out.push_str(&format!(
            "max_anchor_drift_px={:.1} anchor_checked={} anchor_missing={} \
switches={} prepends={} resizes={} inputs={} dispatch_failures={}\n",
            self.max_anchor_drift_px,
            self.anchor_checked,
            self.anchor_missing,
            self.switches,
            self.prepends,
            self.resizes,
            self.inputs,
            self.dispatch_failures
        ));
        if self.frame_intervals_ms.is_empty() {
            out.push_str("frame_interval: n=0\n");
        } else {
            out.push_str(&format!(
                "frame_interval: n={} p50_ms={:.3} p95_ms={:.3} max_ms={:.3}\n",
                self.frame_intervals_ms.len(),
                percentile(&self.frame_intervals_ms, 50.0),
                percentile(&self.frame_intervals_ms, 95.0),
                percentile(&self.frame_intervals_ms, 100.0),
            ));
        }
        out
    }
}

/// Nearest-rank percentile: the smallest value `v` such that at least
/// `p` percent of the samples are <= `v`. `p` is clamped to [0, 100];
/// an empty input yields 0.
pub fn percentile(values: &[f64], p: f64) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let mut sorted: Vec<f64> = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let p = p.clamp(0.0, 100.0);
    if p <= 0.0 {
        return sorted[0];
    }
    let rank = (p / 100.0 * sorted.len() as f64).ceil() as usize;
    let idx = rank.saturating_sub(1).min(sorted.len() - 1);
    sorted[idx]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentile_nearest_rank() {
        let v: Vec<f64> = (1..=100).map(|i| i as f64).collect();
        assert_eq!(percentile(&v, 50.0), 50.0);
        assert_eq!(percentile(&v, 95.0), 95.0);
        assert_eq!(percentile(&v, 100.0), 100.0);
        assert_eq!(percentile(&v, 0.0), 1.0);
        assert_eq!(percentile(&[], 95.0), 0.0);
        assert_eq!(percentile(&[42.0], 95.0), 42.0);
        // Unsorted input.
        assert_eq!(percentile(&[9.0, 1.0, 5.0], 50.0), 5.0);
    }

    #[test]
    fn report_names_definition_and_kinds() {
        let mut r = BenchResults::default();
        r.record(BenchKind::Switch, Instant::now());
        r.note_anchor_drift(22.0);
        let report = r.report(22.0);
        assert!(report.contains("timing definition"));
        assert!(report.contains("switch: n=1"));
        assert!(report.contains("max_anchor_drift_px=22.0"));
    }
}

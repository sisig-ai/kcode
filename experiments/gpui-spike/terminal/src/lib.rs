//! Pure helpers for the Gate 4 live `terminal.attach` test binary.
//!
//! The binary in `main.rs` drives two authenticated viewers against a
//! disposable loopback KCode server. Everything testable without a server
//! lives here: environment validation (loopback-only origin, no live
//! `~/.kcode/userdata` cwd) and an `alacritty_terminal` model of one viewer
//! (split escapes, wide glyphs, alternate screen, bounded scrollback,
//! selection, mouse modes, OSC 52 clipboard).

use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line, Point, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::vte;
use std::net::IpAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

/// Server default terminal id (`DEFAULT_TERMINAL_ID` in contracts).
pub const DEFAULT_TERMINAL_ID: &str = "term-1";

/// Scrollback kept per viewer model. The live flood check feeds 100k lines
/// and asserts the model never exceeds this cap plus the visible rows.
pub const SCROLLBACK_CAP_LINES: usize = 1_000;

/// History bytes requested from the server in attach snapshots. While the
/// pre-flood phases run, history stays far below this, so resume snapshots
/// are never trimmed and carry no omitted-prefix parser state.
pub const MAX_HISTORY_BYTES: u64 = 8_388_608;

/// Fixed shell markers. Commands sent to the PTY are compile-time literals
/// only; no environment value is ever interpolated into one.
pub const ECHO_MARKER: &str = "GATE442OK";
pub const COLOR_MARKER: &str = "GREENOK";
pub const WIDE_MARKER_HEAD: &str = "AB";
pub const WIDE_MARKER: &str = "你好";
pub const ALT_MARKER: &str = "ALTFSOK";
pub const CLIPBOARD_MARKER: &str = "GATE4OK";
pub const FLOOD_LINE_COUNT: u32 = 100_000;
/// Line prefix of every numbered flood line (`SCROLL<n>`).
pub const FLOOD_LINE_PREFIX: &str = "SCROLL";
/// First line of the flood producer's output: proves the script actually
/// started in the interactive shell before any numbered line is counted.
pub const FLOOD_BEGIN_MARKER: &str = "G4FLOODBEGIN";
/// Last line of the flood producer's output, printed only after the final
/// numbered line.
pub const FLOOD_DONE_MARKER: &str = "G4FLOODDONE";

/// The `n`th flood line text, e.g. `SCROLL42`.
pub fn flood_line(n: u32) -> String {
    format!("{FLOOD_LINE_PREFIX}{n}")
}
/// Printed by the script's `ready` section once the interactive shell's
/// line editor demonstrably accepts and runs a command line.
pub const READY_MARKER: &str = "G4READYOK";

/// Name of the fixed check script written under `SPIKE_CWD`. Invoked by
/// relative path (`sh ./.gate4-terminal-checks.sh <section>`), so no
/// environment value is ever interpolated into PTY input.
pub const SCRIPT_FILE_NAME: &str = ".gate4-terminal-checks.sh";

/// Fixed section names accepted by [`script_content`].
pub const SCRIPT_SECTIONS: &[&str] = &[
    "ready", "echo", "colorwide", "altenter", "altexit", "clipboard", "mouseon", "mouseoff",
    "flood",
];

/// The one deterministic POSIX `sh` script for every shell-driven phase.
///
/// The file contains only printable ASCII plus the wide-glyph marker text:
/// escape sequences are written as literal backslash octal escapes
/// (`\033`, `\007`) inside `printf` formats, and the script's own bytes are
/// written to disk by the test binary, never typed into the PTY. The
/// interactive line editor therefore only ever sees plain invocation lines
/// such as `sh ./.gate4-terminal-checks.sh colorwide`, which contain no
/// marker text — so marker counting measures real program output only,
/// never prompt echo of the command that produced it.
pub fn script_content() -> String {
    let mut script = String::new();
    script.push_str("#!/bin/sh\n");
    script.push_str("# Gate 4 fixed check sections; invoked as: sh ./.gate4-terminal-checks.sh <section>\n");
    script.push_str("case \"${1:-}\" in\n");
    script.push_str("ready)\n");
    script.push_str(&format!("printf '{READY_MARKER}\\n'\n"));
    script.push_str(";;\n");
    script.push_str("echo)\n");
    script.push_str("printf 'GATE442%s\\n' OK\n");
    script.push_str(";;\n");
    script.push_str("colorwide)\n");
    script.push_str(&format!("printf '\\033[1;32m{COLOR_MARKER}\\033[0m\\n'\n"));
    script.push_str(&format!("printf '{WIDE_MARKER_HEAD}{WIDE_MARKER}CD\\n'\n"));
    script.push_str(";;\n");
    script.push_str("altenter)\n");
    script.push_str(&format!("printf '\\033[?1049h{ALT_MARKER}\\n'\n"));
    script.push_str(";;\n");
    script.push_str("altexit)\n");
    script.push_str("printf '\\033[?1049l\\n'\n");
    script.push_str(";;\n");
    script.push_str("clipboard)\n");
    script.push_str("printf '\\033]52;c;R0FURTRPSw==\\007'\n");
    script.push_str(";;\n");
    script.push_str("mouseon)\n");
    script.push_str("printf '\\033[?1000h\\033[?1006h'\n");
    script.push_str(";;\n");
    script.push_str("mouseoff)\n");
    script.push_str("printf '\\033[?1000l\\033[?1006l'\n");
    script.push_str(";;\n");
    script.push_str("flood)\n");
    // One fixed awk program emits the begin marker, every numbered line,
    // and the done marker. The shell does no per-line work, so the PTY
    // producer writes one program's buffered output instead of one echo
    // per line.
    script.push_str(&format!(
        "awk 'BEGIN {{ print \"{FLOOD_BEGIN_MARKER}\"; for (i = 1; i <= {FLOOD_LINE_COUNT}; i++) print \"{FLOOD_LINE_PREFIX}\" i; print \"{FLOOD_DONE_MARKER}\" }}'\n"
    ));
    script.push_str(";;\n");
    script.push_str("esac\n");
    script
}

/// The single PTY input line that runs one script section: plain printable
/// ASCII plus the accepting carriage return. `section` is always one of
/// the fixed [`SCRIPT_SECTIONS`] literals at the call sites.
pub fn script_invocation(section: &str) -> String {
    format!("sh ./{SCRIPT_FILE_NAME} {section}\r")
}

// ---------------------------------------------------------------------------
// Environment validation. Error strings name the variable only; values
// (grants especially) are never included.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct SpikeEnv {
    pub origin: String,
    pub environment_id: String,
    pub grant: String,
    pub grant_b: String,
    pub thread_id: String,
    /// Verbatim `SPIKE_CWD`, used for the attach payload.
    pub cwd: String,
    /// Canonicalized form, used for comparisons.
    pub cwd_canonical: PathBuf,
}

fn required(name: &str) -> Result<String, String> {
    match std::env::var(name) {
        Ok(value) if !value.trim().is_empty() => Ok(value),
        _ => Err(format!("{name} is missing or empty")),
    }
}

fn reject_whitespace(name: &str, value: &str) -> Result<(), String> {
    if value.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("{name} contains whitespace or control characters"));
    }
    Ok(())
}

/// Split `scheme://authority/path` without a URL crate. Returns the host
/// (IPv6 brackets stripped) when the origin is a bare loopback origin.
pub fn loopback_host(origin: &str) -> Result<String, String> {
    let (scheme, rest) = origin
        .split_once("://")
        .ok_or_else(|| "SPIKE_ORIGIN has no scheme".to_string())?;
    if !matches!(
        scheme.to_ascii_lowercase().as_str(),
        "http" | "https" | "ws" | "wss"
    ) {
        return Err(format!("SPIKE_ORIGIN scheme '{scheme}' is not allowed"));
    }
    if rest.contains('@') {
        return Err("SPIKE_ORIGIN contains userinfo".to_string());
    }
    if rest.contains('?') || rest.contains('#') {
        return Err("SPIKE_ORIGIN contains a query or fragment".to_string());
    }
    let authority = match rest.split_once('/') {
        Some((_authority, path)) if !path.is_empty() => {
            return Err("SPIKE_ORIGIN contains a non-root path".to_string());
        }
        Some((authority, _)) => authority,
        None => rest,
    };
    if authority.is_empty() {
        return Err("SPIKE_ORIGIN has no host".to_string());
    }
    let host = if let Some(stripped) = authority.strip_prefix('[') {
        let (host, after) = stripped
            .split_once(']')
            .ok_or_else(|| "SPIKE_ORIGIN has an unterminated IPv6 host".to_string())?;
        if !after.is_empty() {
            let port = after
                .strip_prefix(':')
                .ok_or_else(|| "SPIKE_ORIGIN host suffix is invalid".to_string())?;
            if port.parse::<u16>().is_err() {
                return Err("SPIKE_ORIGIN port is invalid".to_string());
            }
        }
        host.to_string()
    } else {
        match authority.rsplit_once(':') {
            Some((host, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => {
                if port.parse::<u16>().is_err() {
                    return Err("SPIKE_ORIGIN port is invalid".to_string());
                }
                host.to_string()
            }
            _ => authority.to_string(),
        }
    };
    if host.is_empty() {
        return Err("SPIKE_ORIGIN has no host".to_string());
    }
    let loopback = host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<IpAddr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false);
    if !loopback {
        return Err("SPIKE_ORIGIN host is not loopback".to_string());
    }
    Ok(host)
}

/// The disposable-server guardrail: cwd must be absolute and outside
/// `~/.kcode`, so a run can never point a shell at the live install.
pub fn validate_cwd(cwd: &Path, home: &Path) -> Result<PathBuf, String> {
    if !cwd.is_absolute() {
        return Err("SPIKE_CWD must be an absolute path".to_string());
    }
    let forbidden = home.join(".kcode");
    if cwd == forbidden || cwd.starts_with(&forbidden) {
        return Err("SPIKE_CWD is inside ~/.kcode; refusing to use the live install".to_string());
    }
    // Symlink/case-folded spellings of the same directory must not slip past.
    if let (Ok(canon_cwd), Ok(canon_home)) = (cwd.canonicalize(), home.canonicalize()) {
        let canon_forbidden = canon_home.join(".kcode");
        if canon_cwd == canon_forbidden || canon_cwd.starts_with(&canon_forbidden) {
            return Err(
                "SPIKE_CWD resolves inside ~/.kcode; refusing to use the live install".to_string(),
            );
        }
    }
    if !cwd.is_dir() {
        return Err("SPIKE_CWD is not an existing directory".to_string());
    }
    cwd.canonicalize()
        .map_err(|_| "SPIKE_CWD cannot be canonicalized".to_string())
}

/// Load and validate every `SPIKE_*` variable. Values never appear in
/// errors, so the run log cannot leak a grant.
pub fn load_env() -> Result<SpikeEnv, String> {
    let origin = required("SPIKE_ORIGIN")?;
    loopback_host(&origin)?;
    let environment_id = required("SPIKE_ENVIRONMENT_ID")?;
    reject_whitespace("SPIKE_ENVIRONMENT_ID", &environment_id)?;
    let grant = required("SPIKE_GRANT")?;
    let grant_b = required("SPIKE_GRANT_B")?;
    if grant.trim() == grant_b.trim() {
        return Err("SPIKE_GRANT and SPIKE_GRANT_B must be different grants".to_string());
    }
    let thread_id = required("SPIKE_THREAD_ID")?;
    reject_whitespace("SPIKE_THREAD_ID", &thread_id)?;
    let cwd_raw = required("SPIKE_CWD")?;
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "HOME is not set; cannot guard ~/.kcode".to_string())?;
    let cwd_canonical = validate_cwd(Path::new(&cwd_raw), &home)?;
    Ok(SpikeEnv {
        origin,
        environment_id,
        grant,
        grant_b,
        thread_id,
        cwd: cwd_raw,
        cwd_canonical,
    })
}

/// Canonicalize a path string for comparison when possible; fall back to
/// the lexical form (server cwd strings may use the unresolved temp prefix).
pub fn canonical_or_lexical(path: &str) -> PathBuf {
    let path = PathBuf::from(path);
    path.canonicalize().unwrap_or(path)
}

// ---------------------------------------------------------------------------
// Viewer model over alacritty_terminal.
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
pub struct CaptureListener {
    clipboard: Arc<Mutex<Vec<String>>>,
}

impl CaptureListener {
    pub fn clipboard_texts(&self) -> Vec<String> {
        self.clipboard.lock().map(|v| v.clone()).unwrap_or_default()
    }
}

impl EventListener for CaptureListener {
    fn send_event(&self, event: Event) {
        if let Event::ClipboardStore(_, text) = event {
            if let Ok(mut store) = self.clipboard.lock() {
                store.push(text);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Size {
    pub cols: usize,
    pub rows: usize,
}

impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.screen_lines()
    }
    fn screen_lines(&self) -> usize {
        self.rows
    }
    fn columns(&self) -> usize {
        self.cols
    }
}

fn is_spacer_cell(cell: &alacritty_terminal::term::cell::Cell) -> bool {
    use alacritty_terminal::term::cell::Flags;
    cell.flags.contains(Flags::WIDE_CHAR_SPACER)
        || cell.flags.contains(Flags::LEADING_WIDE_CHAR_SPACER)
}

/// One viewer's rendered terminal. Fed snapshot history and live output
/// exactly as a renderer would; the `vte` processor inside is stateful, so
/// escape and UTF-8 sequences split across feeds parse like whole feeds.
pub struct TermModel {
    term: Term<CaptureListener>,
    processor: vte::ansi::Processor,
    listener: CaptureListener,
    cols: usize,
    rows: usize,
    history_cap: usize,
}

impl TermModel {
    pub fn new(cols: usize, rows: usize, history_cap: usize) -> Self {
        let mut model = Self {
            term: Term::new(
                Config::default(),
                &Size { cols, rows },
                CaptureListener::default(),
            ),
            processor: vte::ansi::Processor::new(),
            listener: CaptureListener::default(),
            cols,
            rows,
            history_cap,
        };
        model.term = model.fresh_term(cols, rows);
        model
    }

    fn fresh_term(&self, cols: usize, rows: usize) -> Term<CaptureListener> {
        Term::new(
            Config {
                scrolling_history: self.history_cap,
                ..Config::default()
            },
            &Size { cols, rows },
            self.listener.clone(),
        )
    }

    pub fn reset_with_history(&mut self, cols: usize, rows: usize, history: &str) {
        self.cols = cols;
        self.rows = rows;
        self.term = self.fresh_term(cols, rows);
        self.processor = vte::ansi::Processor::new();
        self.feed_str(history);
    }

    pub fn feed(&mut self, bytes: &[u8]) {
        self.processor.advance(&mut self.term, bytes);
    }

    pub fn feed_str(&mut self, text: &str) {
        self.feed(text.as_bytes());
    }

    pub fn resize(&mut self, cols: usize, rows: usize) {
        if cols == self.cols && rows == self.rows {
            return;
        }
        self.cols = cols;
        self.rows = rows;
        self.term.resize(Size { cols, rows });
    }

    pub fn cols(&self) -> usize {
        self.term.grid().columns()
    }

    pub fn rows(&self) -> usize {
        self.term.grid().screen_lines()
    }

    pub fn total_lines(&self) -> usize {
        self.term.grid().total_lines()
    }

    /// `(line, column)` of the cursor in grid coordinates.
    pub fn cursor(&self) -> (i32, usize) {
        let point = self.term.grid().cursor.point;
        (point.line.0, point.column.0)
    }

    pub fn alt_screen(&self) -> bool {
        self.term.mode().contains(TermMode::ALT_SCREEN)
    }

    /// `(click-report, sgr, motion, drag)` mouse reporting modes.
    pub fn mouse_modes(&self) -> (bool, bool, bool, bool) {
        let mode = self.term.mode();
        (
            mode.contains(TermMode::MOUSE_REPORT_CLICK),
            mode.contains(TermMode::SGR_MOUSE),
            mode.contains(TermMode::MOUSE_MOTION),
            mode.contains(TermMode::MOUSE_DRAG),
        )
    }

    pub fn clipboard_texts(&self) -> Vec<String> {
        self.listener.clipboard_texts()
    }

    /// Visible lines, top first, trailing blanks trimmed. Wide-char spacer
    /// cells contribute nothing; combining characters append to their base.
    pub fn visible_lines(&self) -> Vec<String> {
        let grid = self.term.grid();
        let screen = grid.screen_lines();
        let mut lines = Vec::with_capacity(screen);
        // Grid line 0 is the top visible line; ascending order is top-first.
        for index in 0..screen {
            let row = &grid[Line(index as i32)];
            let mut line = String::new();
            for cell in row {
                if is_spacer_cell(cell) {
                    continue;
                }
                if !line.is_empty() || cell.c != ' ' {
                    line.push(cell.c);
                }
                if let Some(extra) = cell.zerowidth() {
                    for ch in extra {
                        line.push(*ch);
                    }
                }
            }
            lines.push(line.trim_end().to_string());
        }
        lines
    }

    pub fn visible_text(&self) -> String {
        self.visible_lines().join("\n")
    }

    /// True when any line is exactly `text` after trimming.
    pub fn has_exact_line(&self, text: &str) -> bool {
        self.visible_lines().iter().any(|line| line == text)
    }

    /// True when a visible run of `needle` has non-default styling on every
    /// cell (bold or non-foreground color), i.e. it came from styled output
    /// rather than the shell's plain echo of the command.
    pub fn has_styled_run(&self, needle: &str) -> bool {
        use alacritty_terminal::term::cell::Flags;
        use alacritty_terminal::vte::ansi::{Color, NamedColor};
        let grid = self.term.grid();
        let screen = grid.screen_lines();
        let needle: Vec<char> = needle.chars().collect();
        if needle.is_empty() {
            return false;
        }
        for index in 0..screen {
            let row = &grid[Line(index as i32)];
            let cells: Vec<_> = row.into_iter().collect();
            for start in 0..cells.len() {
                let mut matched = 0;
                let mut pos = start;
                while matched < needle.len() && pos < cells.len() {
                    let cell = cells[pos];
                    if is_spacer_cell(cell) {
                        pos += 1;
                        continue;
                    }
                    if cell.c != needle[matched] {
                        break;
                    }
                    matched += 1;
                    pos += 1;
                }
                if matched == needle.len() {
                    let styled = cells[start..pos].iter().all(|cell| {
                        cell.flags.contains(Flags::BOLD)
                            || !matches!(
                                cell.fg,
                                Color::Named(NamedColor::Foreground | NamedColor::Background)
                            )
                    });
                    if styled {
                        return true;
                    }
                }
            }
        }
        false
    }

    /// Width (in terminal cells) of the first visible occurrence of `needle`
    /// on any line, counting wide glyphs as two cells. `None` when absent.
    pub fn run_cell_width(&self, needle: &str) -> Option<usize> {
        let grid = self.term.grid();
        let screen = grid.screen_lines();
        for index in 0..screen {
            let row = &grid[Line(index as i32)];
            let mut text = String::new();
            let mut width_at_char: Vec<usize> = Vec::new();
            let mut width = 0usize;
            for cell in row {
                use alacritty_terminal::term::cell::Flags;
                if is_spacer_cell(cell) {
                    continue;
                }
                width_at_char.push(width);
                text.push(cell.c);
                width += if cell.flags.contains(Flags::WIDE_CHAR) {
                    2
                } else {
                    1
                };
                if let Some(extra) = cell.zerowidth() {
                    for ch in extra {
                        text.push(*ch);
                    }
                }
            }
            if let Some(byte_index) = text.find(needle) {
                let char_index = text[..byte_index].chars().count();
                let end_char = char_index + needle.chars().count();
                let start_width = width_at_char.get(char_index).copied().unwrap_or(0);
                let end_width = if end_char >= width_at_char.len() {
                    width
                } else {
                    width_at_char[end_char]
                };
                return Some(end_width - start_width);
            }
        }
        None
    }

    /// Select the half-open cell range `start..end` (grid lines, 0 = top
    /// visible line) and return what a renderer would copy.
    pub fn select_and_copy(&mut self, start: (i32, usize), end: (i32, usize)) -> Option<String> {
        self.term.selection = Some(Selection::new(
            SelectionType::Simple,
            Point::new(Line(start.0), Column(start.1)),
            Side::Left,
        ));
        if let Some(selection) = &mut self.term.selection {
            selection.update(Point::new(Line(end.0), Column(end.1)), Side::Right);
        }
        let copied = self.term.selection_to_string();
        self.term.selection = None;
        copied
    }
}

/// SGR (mode 1006) mouse report bytes a renderer sends back to the PTY,
/// columns/rows 1-based. `button` follows xterm numbering (0 = left press).
pub fn encode_sgr_mouse(button: u32, col: usize, row: usize, pressed: bool) -> String {
    format!(
        "\x1b[<{};{};{}{}",
        button,
        col + 1,
        row + 1,
        if pressed { 'M' } else { 'm' }
    )
}

/// Bounded tail of a viewer's raw output for marker counting. Keeps the cap
/// a whole number of bytes aligned to a UTF-8 boundary measured from the
/// front, so counts near the tail stay honest without unbounded memory.
/// Trimming is amortized: the buffer may grow to 1.5x the cap, and only then
/// is it drained back to half the cap, so a stream of small pushes never
/// pays a cap-sized memmove per push.
pub struct BoundedTail {
    buf: String,
    cap_bytes: usize,
}

impl BoundedTail {
    pub fn new(cap_bytes: usize) -> Self {
        Self {
            buf: String::new(),
            cap_bytes,
        }
    }

    pub fn push_str(&mut self, text: &str) {
        self.buf.push_str(text);
        if self.cap_bytes == 0 {
            self.buf.clear();
            return;
        }
        let limit = self.cap_bytes.saturating_add(self.cap_bytes / 2).max(1);
        if self.buf.len() > limit {
            let target = self.cap_bytes / 2;
            let mut cut = self.buf.len() - target;
            while cut < self.buf.len() && !self.buf.is_char_boundary(cut) {
                cut += 1;
            }
            self.buf.drain(..cut);
        }
    }

    pub fn count(&self, needle: &str) -> usize {
        if needle.is_empty() {
            return 0;
        }
        self.buf.matches(needle).count()
    }

    pub fn contains(&self, needle: &str) -> bool {
        self.buf.contains(needle)
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }
}

/// Incremental checker for one viewer's flood output, armed just before the
/// flood invocation is written to the PTY and fed only output arriving
/// afterwards. Each byte is examined once: lines are reassembled across
/// arbitrarily split output chunks in a bounded partial buffer, the begin
/// marker must precede `SCROLL1`, and every numbered line must arrive
/// exactly once in order before the done marker. Prompt and invocation-echo
/// lines are ignored; a missing, duplicate, out-of-order, or malformed
/// numbered line, an early or duplicate marker, or an over-long line fails
/// immediately instead of being rediscovered by rescanning retained output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FloodTracker {
    expected: u32,
    seen: u32,
    begun: bool,
    done: bool,
    error: Option<String>,
    partial: String,
}

impl Default for FloodTracker {
    fn default() -> Self {
        Self {
            expected: 1,
            seen: 0,
            begun: false,
            done: false,
            error: None,
            partial: String::new(),
        }
    }
}

/// Longest line the tracker will buffer while waiting for its newline. The
/// real lines are markers and `SCROLL<n>` (well under 32 bytes); the prompt
/// and echoed invocation line are also far below this bound.
const FLOOD_MAX_PARTIAL_BYTES: usize = 4_096;

impl FloodTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        *self = Self::default();
    }

    pub fn feed_str(&mut self, text: &str) {
        if self.error.is_some() {
            return;
        }
        let mut rest = text;
        while let Some(index) = rest.find('\n') {
            let (head, tail) = rest.split_at(index);
            if self.partial.len() + head.len() > FLOOD_MAX_PARTIAL_BYTES {
                self.error = Some(format!(
                    "line exceeds {FLOOD_MAX_PARTIAL_BYTES} bytes without a newline"
                ));
                self.partial.clear();
                return;
            }
            self.partial.push_str(head);
            let line = std::mem::take(&mut self.partial);
            self.on_line(&line);
            if self.error.is_some() {
                return;
            }
            rest = &tail[1..];
        }
        if self.partial.len() + rest.len() > FLOOD_MAX_PARTIAL_BYTES {
            self.error = Some(format!(
                "line exceeds {FLOOD_MAX_PARTIAL_BYTES} bytes without a newline"
            ));
            self.partial.clear();
            return;
        }
        self.partial.push_str(rest);
    }

    fn on_line(&mut self, raw_line: &str) {
        // PTY output terminates lines with CR/LF; a CR in the middle is a
        // carriage return, so only the text after the last one is the line.
        let trimmed = raw_line.trim_end_matches('\r');
        let line = trimmed.rsplit('\r').next().unwrap_or(trimmed);
        if line == FLOOD_BEGIN_MARKER {
            if self.begun {
                self.error = Some(format!("duplicate {FLOOD_BEGIN_MARKER} line"));
            } else if self.done || self.seen > 0 {
                self.error = Some(format!("{FLOOD_BEGIN_MARKER} after numbered lines"));
            } else {
                self.begun = true;
            }
            return;
        }
        if line == FLOOD_DONE_MARKER {
            if !self.begun {
                self.error = Some(format!("{FLOOD_DONE_MARKER} before {FLOOD_BEGIN_MARKER}"));
            } else if self.done {
                self.error = Some(format!("duplicate {FLOOD_DONE_MARKER} line"));
            } else if self.seen < FLOOD_LINE_COUNT {
                self.error = Some(format!(
                    "{FLOOD_DONE_MARKER} before {} ({} of {} seen)",
                    flood_line(self.expected),
                    self.seen,
                    FLOOD_LINE_COUNT
                ));
            } else {
                self.done = true;
            }
            return;
        }
        let Some(suffix) = line.strip_prefix(FLOOD_LINE_PREFIX) else {
            return;
        };
        if !self.begun {
            self.error = Some(format!("{line} before {FLOOD_BEGIN_MARKER}"));
            return;
        }
        if self.done {
            self.error = Some(format!("{line} after {FLOOD_DONE_MARKER}"));
            return;
        }
        let malformed = suffix.is_empty()
            || !suffix.bytes().all(|b| b.is_ascii_digit())
            || suffix.len() > 1 && suffix.starts_with('0');
        let number: Option<u32> = if malformed { None } else { suffix.parse().ok() };
        match number {
            Some(n) if n == self.expected && (1..=FLOOD_LINE_COUNT).contains(&n) => {
                self.seen = n;
                self.expected = n + 1;
            }
            Some(n) if n < self.expected => {
                self.error = Some(format!(
                    "duplicate or out-of-order {}; expected {}",
                    line,
                    flood_line(self.expected)
                ));
            }
            Some(n) if n > self.expected && self.expected <= FLOOD_LINE_COUNT => {
                self.error = Some(format!(
                    "missing {}; got {}",
                    flood_line(self.expected),
                    line
                ));
            }
            _ => {
                self.error = Some(format!("malformed flood line {line}"));
            }
        }
    }

    /// True once the begin marker has been seen on its own line.
    pub fn begun(&self) -> bool {
        self.begun
    }

    /// True once the done marker has been seen after the final numbered line.
    pub fn done(&self) -> bool {
        self.done
    }

    /// Contiguous numbered lines accepted so far (`SCROLL1..=seen`).
    pub fn seen(&self) -> u32 {
        self.seen
    }

    /// Next numbered line expected, or `FLOOD_LINE_COUNT + 1` when all seen.
    pub fn expected(&self) -> u32 {
        self.expected
    }

    /// The first tracking failure, if any. Bounded and ASCII-only.
    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }

    /// True only when the begin marker, every numbered line exactly once in
    /// order, and the done marker were all seen with no failure.
    pub fn complete(&self) -> bool {
        self.error.is_none()
            && self.begun
            && self.done
            && self.seen == FLOOD_LINE_COUNT
            && self.expected == FLOOD_LINE_COUNT + 1
    }
}

/// One screen line made safe for a failure diagnostic: control characters
/// become `?` and the result is truncated to `max_chars` characters.
pub fn sanitize_screen_line(line: &str, max_chars: usize) -> String {
    let mut out = String::with_capacity(line.len().min(max_chars));
    for (count, ch) in line.chars().enumerate() {
        if count >= max_chars {
            break;
        }
        out.push(if ch.is_control() { '?' } else { ch });
    }
    out.trim_end().to_string()
}

/// The last `max_lines` non-empty visible lines, sanitized and truncated.
/// Used only in failure diagnostics, so a bounded tail of the rendered
/// screen (test markers and prompt text) is visible without dumping the
/// whole grid or any raw stream bytes.
pub fn diagnostic_lines(model: &TermModel, max_lines: usize, max_chars: usize) -> Vec<String> {
    let mut lines: Vec<String> = model
        .visible_lines()
        .into_iter()
        .filter(|line| !line.trim().is_empty())
        .map(|line| sanitize_screen_line(&line, max_chars))
        .filter(|line| !line.is_empty())
        .collect();
    if lines.len() > max_lines {
        lines.drain(..lines.len() - max_lines);
    }
    lines
}

/// Path equality that survives the `/var` -> `/private/var` temp prefix and
/// component spellings like a trailing slash.
pub fn paths_equal(a: &Path, b: &Path) -> bool {
    fn components(path: &Path) -> Vec<Component<'_>> {
        let mut parts: Vec<_> = path.components().collect();
        parts.retain(|c| !matches!(c, Component::CurDir));
        parts
    }
    components(a) == components(b)
        || canonical_or_lexical(&a.display().to_string())
            == canonical_or_lexical(&b.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(cols: usize, rows: usize) -> TermModel {
        TermModel::new(cols, rows, 100)
    }

    #[test]
    fn origin_accepts_loopback_forms() {
        for origin in [
            "http://127.0.0.1:4096",
            "http://localhost:4317",
            "http://LOCALHOST",
            "https://127.5.0.1",
            "http://[::1]:4096",
            "ws://127.0.0.1:9000/",
        ] {
            assert!(loopback_host(origin).is_ok(), "{origin}");
        }
    }

    #[test]
    fn origin_rejects_non_loopback_and_tricks() {
        for origin in [
            "http://8.8.8.8:4096",
            "http://0.0.0.0:4096",
            "http://localhost.evil.example",
            "http://evil-localhost.example",
            "http://user@127.0.0.1:4096",
            "http://127.0.0.1:4096/path",
            "http://127.0.0.1:4096?x=1",
            "ftp://127.0.0.1:4096",
            "127.0.0.1:4096",
            "http://[::1",
            "http://127.0.0.1:notaport",
            "http://",
        ] {
            assert!(loopback_host(origin).is_err(), "{origin}");
        }
    }

    #[test]
    fn cwd_guard_rejects_live_install_and_relative() {
        let home = PathBuf::from("/Users/someone");
        let live = home.join(".kcode/userdata");
        // Lexical rejection must fire even though these paths do not exist.
        assert!(validate_cwd(&live, &home).is_err());
        assert!(validate_cwd(&home.join(".kcode"), &home).is_err());
        assert!(validate_cwd(Path::new("relative/dir"), &home).is_err());
    }

    #[test]
    fn cwd_guard_accepts_existing_temp_dir() {
        let dir = std::env::temp_dir();
        let home = PathBuf::from("/definitely/not/the/home");
        let accepted = validate_cwd(&dir, &home).expect("temp dir accepted");
        assert!(accepted.is_absolute());
    }

    #[test]
    fn split_escapes_match_whole_feed() {
        let payload = "A\x1b[1;32mGREEN\x1b[0mB\x1b]52;c;R0FURTRPSw==\x07C你好😀D";
        let mut whole = model(30, 5);
        whole.feed_str(payload);
        let mut split = model(30, 5);
        for byte in payload.as_bytes() {
            split.feed(&[*byte]);
        }
        assert_eq!(whole.visible_text(), split.visible_text());
        assert_eq!(whole.cursor(), split.cursor());
        assert_eq!(whole.clipboard_texts(), split.clipboard_texts());
        assert!(whole.has_styled_run("GREEN"));
    }

    #[test]
    fn utf8_split_across_feeds() {
        let mut split = model(20, 3);
        let bytes = "héllo😀".as_bytes();
        split.feed(&bytes[..2]);
        split.feed(&bytes[2..5]);
        split.feed(&bytes[5..]);
        assert!(
            split.visible_text().contains("héllo😀"),
            "{}",
            split.visible_text()
        );
    }

    #[test]
    fn wide_glyphs_take_two_cells() {
        let mut term = model(20, 3);
        term.feed_str("AB你好CD");
        let line = term
            .visible_lines()
            .into_iter()
            .find(|line| line.contains("AB你好CD"))
            .expect("wide line present");
        assert_eq!(line, "AB你好CD");
        assert_eq!(
            term.run_cell_width("你好"),
            Some(4),
            "visible lines: {:?}",
            term.visible_lines()
        );
        assert_eq!(term.run_cell_width("AB你好CD"), Some(8));
    }

    #[test]
    fn alternate_screen_round_trip_restores_main() {
        let mut term = model(20, 4);
        term.feed_str("MAINLINE\r\n");
        term.feed_str("\x1b[?1049hALTX");
        assert!(term.alt_screen());
        assert!(term.has_exact_line("ALTX"));
        term.feed_str("\x1b[?1049l");
        assert!(!term.alt_screen());
        assert!(!term.has_exact_line("ALTX"));
        assert!(term.visible_text().contains("MAINLINE"));
    }

    #[test]
    fn scrollback_is_bounded_and_evicts_oldest() {
        let cap = 50;
        let mut term = TermModel::new(20, 5, cap);
        let mut flood = String::new();
        for i in 0..5000 {
            flood.push_str(&format!("LINE{i}\r\n"));
        }
        flood.push_str("LASTLINE");
        term.feed_str(&flood);
        assert!(
            term.total_lines() <= cap + term.rows(),
            "total_lines {} exceeds cap+rows {}",
            term.total_lines(),
            cap + term.rows()
        );
        assert!(term.has_exact_line("LASTLINE"));
        assert!(!term.visible_text().contains("LINE0\n"));
    }

    #[test]
    fn selection_copies_range() {
        let mut term = model(20, 3);
        term.feed_str("SELWORLD");
        let copied = term.select_and_copy((0, 0), (0, 8));
        assert_eq!(copied.as_deref(), Some("SELWORLD"));
    }

    #[test]
    fn mouse_modes_and_encoder() {
        let mut term = model(20, 3);
        term.feed_str("\x1b[?1000h\x1b[?1006h");
        assert_eq!(term.mouse_modes(), (true, true, false, false));
        // 1003 (any-event) replaces click reporting in alacritty's modes.
        term.feed_str("\x1b[?1003h");
        assert_eq!(term.mouse_modes(), (false, true, true, false));
        term.feed_str("\x1b[?1003l\x1b[?1002h");
        assert_eq!(term.mouse_modes(), (false, true, false, true));
        term.feed_str("\x1b[?1000l\x1b[?1006l\x1b[?1002l");
        assert_eq!(term.mouse_modes(), (false, false, false, false));
        assert_eq!(encode_sgr_mouse(0, 9, 4, true), "\x1b[<0;10;5M");
        assert_eq!(encode_sgr_mouse(0, 9, 4, false), "\x1b[<0;10;5m");
        assert_eq!(encode_sgr_mouse(65, 0, 0, true), "\x1b[<65;1;1M");
    }

    #[test]
    fn osc52_clipboard_is_decoded_by_alacritty() {
        let mut term = model(20, 3);
        // Base64 of "GATE4OK" is R0FURTRPSw==.
        term.feed_str("\x1b]52;c;R0FURTRPSw==\x07");
        assert_eq!(term.clipboard_texts(), vec!["GATE4OK".to_string()]);
    }

    #[test]
    fn marker_counts_are_exact() {
        let mut tail = BoundedTail::new(32);
        tail.push_str("xxGATE442OKyyGATE442OK");
        assert_eq!(tail.count("GATE442OK"), 2);
        tail.push_str(&"z".repeat(64));
        assert_eq!(tail.count("GATE442OK"), 0);
        assert!(tail.len() <= 32);
    }

    #[test]
    fn flood_tracker_accepts_full_sequence_split_across_chunks() {
        let mut input = String::from("prompt% sh ./.gate4-terminal-checks.sh flood\r\n");
        input.push_str(FLOOD_BEGIN_MARKER);
        input.push_str("\r\n");
        for n in 1..=FLOOD_LINE_COUNT {
            input.push_str(&flood_line(n));
            input.push_str("\r\n");
        }
        input.push_str(FLOOD_DONE_MARKER);
        input.push_str("\r\nprompt% ");
        let mut tracker = FloodTracker::new();
        // 13-byte chunks split markers, prefixes, digits, and CRLF pairs.
        for chunk in input.as_bytes().chunks(13) {
            tracker.feed_str(std::str::from_utf8(chunk).expect("ascii chunks"));
        }
        assert!(tracker.begun(), "{tracker:?}");
        assert!(tracker.done(), "{tracker:?}");
        assert_eq!(tracker.seen(), FLOOD_LINE_COUNT);
        assert_eq!(tracker.expected(), FLOOD_LINE_COUNT + 1);
        assert_eq!(tracker.error(), None, "{tracker:?}");
        assert!(tracker.complete(), "{tracker:?}");
    }

    #[test]
    fn flood_tracker_fails_on_missing_line() {
        let mut tracker = FloodTracker::new();
        tracker.feed_str(&format!(
            "{FLOOD_BEGIN_MARKER}\r\nSCROLL1\r\nSCROLL3\r\n{FLOOD_DONE_MARKER}\r\n"
        ));
        assert!(!tracker.complete());
        assert_eq!(tracker.seen(), 1);
        let error = tracker.error().expect("missing line error");
        assert!(error.contains("missing SCROLL2"), "{error}");
    }

    #[test]
    fn flood_tracker_fails_on_duplicate_line() {
        let mut tracker = FloodTracker::new();
        tracker.feed_str(&format!("{FLOOD_BEGIN_MARKER}\nSCROLL1\nSCROLL1\n"));
        assert!(!tracker.complete());
        assert_eq!(tracker.seen(), 1);
        let error = tracker.error().expect("duplicate line error");
        assert!(error.contains("duplicate"), "{error}");
        assert!(error.contains("expected SCROLL2"), "{error}");
    }

    #[test]
    fn flood_tracker_fails_before_begin_and_on_early_done() {
        let mut early = FloodTracker::new();
        early.feed_str("SCROLL1\n");
        assert!(!early.begun());
        let error = early.error().expect("scroll before begin error");
        assert!(error.contains(FLOOD_BEGIN_MARKER), "{error}");

        let mut done_early = FloodTracker::new();
        done_early.feed_str(&format!("{FLOOD_BEGIN_MARKER}\nSCROLL1\n{FLOOD_DONE_MARKER}\n"));
        assert!(!done_early.complete());
        let error = done_early.error().expect("early done error");
        assert!(error.contains(FLOOD_DONE_MARKER), "{error}");
        assert!(error.contains("SCROLL2"), "{error}");
    }

    #[test]
    fn bounded_tail_many_small_pushes_stay_bounded() {
        let mut tail = BoundedTail::new(1024);
        for _ in 0..20_000 {
            tail.push_str("SCROLL1\r\n");
        }
        // Amortized trim: at most 1.5x the cap between drain points.
        assert!(tail.len() <= 1536, "len {} exceeds 1.5x cap", tail.len());
        // The tail starts mid-line after a drain, so the last partial line
        // may not contain a whole marker.
        let count = tail.count("SCROLL1");
        assert!(
            count + 1 >= tail.len() / 9 && count <= tail.len() / 9,
            "count {count} inconsistent with len {}",
            tail.len()
        );
    }

    #[test]
    fn script_content_is_plain_and_uses_printf_octal_escapes() {
        let script = script_content();
        // No raw ESC/BEL bytes: printf must interpret backslash octal escapes.
        assert!(!script.bytes().any(|b| b == 0x1b || b == 0x07), "{script:?}");
        for needle in [
            "\\033[1;32m",
            "\\033[0m",
            "\\033[?1049h",
            "\\033[?1049l",
            "\\033]52;c;R0FURTRPSw==",
            "\\007",
            "\\033[?1000h",
            "\\033[?1006l",
            "printf 'GATE442%s\\n' OK",
            "printf 'G4READYOK\\n'",
        ] {
            assert!(script.contains(needle), "script missing {needle}: {script}");
        }
        // The flood producer is one fixed awk program emitting the begin
        // marker, every numbered line, and the done marker. No shell loop:
        // a per-line echo loop made the PTY producer write once per line.
        let awk_line = format!(
            "awk 'BEGIN {{ print \"{FLOOD_BEGIN_MARKER}\"; for (i = 1; i <= {FLOOD_LINE_COUNT}; i++) print \"{FLOOD_LINE_PREFIX}\" i; print \"{FLOOD_DONE_MARKER}\" }}'"
        );
        assert!(script.contains(&awk_line), "script missing awk flood producer: {script}");
        assert!(!script.contains("echo SCROLL"), "script still echoes flood lines per line: {script}");
        assert!(!script.contains("while"), "script still loops in the shell: {script}");
        for section in SCRIPT_SECTIONS {
            assert!(script.contains(&format!("{section})")), "{section}");
        }
    }

    #[test]
    fn script_invocations_are_plain_ascii_without_markers() {
        for section in SCRIPT_SECTIONS {
            let line = script_invocation(section);
            assert!(line.ends_with('\r'), "{line:?}");
            assert!(
                line.bytes()
                    .all(|b| b == b'\r' || (0x20..0x7f).contains(&b)),
                "invocation is not printable ASCII: {line:?}"
            );
            for marker in [
                READY_MARKER,
                ECHO_MARKER,
                COLOR_MARKER,
                ALT_MARKER,
                WIDE_MARKER,
                FLOOD_BEGIN_MARKER,
                FLOOD_DONE_MARKER,
                FLOOD_LINE_PREFIX,
            ] {
                assert!(!line.contains(marker), "{line:?} contains {marker}");
            }
        }
    }

    #[test]
    fn sanitize_screen_line_bounds_controls_and_length() {
        assert_eq!(sanitize_screen_line("ab\x1b[31mred\x07!", 80), "ab?[31mred?!");
        assert_eq!(sanitize_screen_line("abcdefghij", 4), "abcd");
        assert_eq!(sanitize_screen_line("trailing   ", 80), "trailing");
    }

    #[test]
    fn diagnostic_lines_are_last_nonempty_sanitized() {
        let mut term = model(20, 6);
        term.feed_str("first\r\n\r\nsecond\x1b[31mred\r\nthird");
        let lines = diagnostic_lines(&term, 2, 80);
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("second"), "{lines:?}");
        assert!(lines[1].contains("third"), "{lines:?}");
        assert!(lines.iter().all(|l| !l.chars().any(|c| c.is_control())));
        let truncated = diagnostic_lines(&term, 6, 5);
        assert!(truncated.iter().all(|l| l.chars().count() <= 5), "{truncated:?}");
    }

    #[test]
    fn line_order_is_top_first() {
        let mut term = model(10, 3);
        term.feed_str("one\r\ntwo");
        let lines = term.visible_lines();
        let one = lines.iter().position(|l| l == "one").expect("one line");
        let two = lines.iter().position(|l| l == "two").expect("two line");
        assert!(one < two, "top-first ordering: {lines:?}");
    }
}

//! Pure markdown → styled-run rendering for the transcript.
//!
//! A [`Message`] becomes a [`RenderedSegment`]: flat text plus one
//! [`Run`] per styled span, ready to be applied to an
//! `NSMutableAttributedString` by the native layer. No GPUI or AppKit
//! types appear here, so every rule (link validation, code-block copy
//! actions, collapsed tool rows, UTF-16 index math) is unit-testable
//! without a window.
//!
//! Rendering rules:
//! - Paragraphs, headings (levels 1–6), lists (ordered counters and
//!   nesting), block quotes, inline code, fenced/indented code blocks,
//!   GFM tables, task-list markers, emphasis/strong/strikethrough, and
//!   links are supported via pulldown-cmark. A table is captured
//!   structurally ([`RenderedSegment::tables`]): every cell's runs
//!   carry a [`TableCellRef`] naming its table/row/column/header, so
//!   the native layer can lay it out as a TextKit `NSTextTable` with
//!   aligned columns and bordered, wrapping cells. Missing cells are
//!   padded with a placeholder space; extra cells are truncated to
//!   the delimiter row's column count.
//! - Raw HTML is never interpreted: HTML tags are dropped and the text
//!   between them is kept as plain text.
//! - Only `http://` / `https://` destinations become links. Every other
//!   scheme (including `mailto:`, `javascript:`, `file:`) renders as
//!   plain text. URLs with embedded credentials are also rejected.
//! - Fenced and indented code blocks get a header line whose `Copy`
//!   span carries [`RunAction::CopyCode`]; the exact code text is kept
//!   in [`RenderedSegment::codes`] for the click handler.
//! - [`Role::System`] messages are tool/activity rows: the first line
//!   is the summary, the rest is detail. Collapsed they render as one
//!   clickable `▸ summary` line; expanded as `▾ summary` plus details.

use crate::model::{Message, Role};
use pulldown_cmark::{Alignment, CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};

/// Base visual style of a run. Bold/italic/strike are orthogonal flags
/// on [`Run`]; the native layer combines them into one font.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Style {
    /// Role label line ("You", "Assistant").
    Meta,
    Body,
    /// Heading level 1–6.
    Heading(u8),
    Quote,
    List,
    InlineCode,
    CodeBlock,
    /// Code-block header (language label).
    CodeHeader,
    /// The clickable `Copy` span in a code-block header.
    CodeCopy,
    /// Collapsed/expanded tool-row summary line.
    ToolSummary,
    /// Expanded tool-row detail lines.
    ToolDetail,
    /// Table header cell text.
    TableHeader,
    /// Table body cell text.
    TableCell,
}

/// Column text alignment from a GFM table delimiter row. The parser's
/// `Alignment::None` (default) maps to `Left`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CellAlignment {
    Left,
    Center,
    Right,
}

impl From<Alignment> for CellAlignment {
    fn from(alignment: Alignment) -> Self {
        match alignment {
            Alignment::Center => CellAlignment::Center,
            Alignment::Right => CellAlignment::Right,
            Alignment::None | Alignment::Left => CellAlignment::Left,
        }
    }
}

/// Which cell of which table a run belongs to. The native layer uses
/// it to build one TextKit table block per cell.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TableCellRef {
    /// Index into [`RenderedSegment::tables`].
    pub table: usize,
    pub row: usize,
    pub column: usize,
    pub header: bool,
    pub alignment: CellAlignment,
}

/// Foreground kind of a cell's first run, resolved to palette tokens
/// by the native layer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CellFg {
    /// Primary text color.
    Text,
    /// Link color.
    Link,
    /// Inline-code text color.
    InlineCode,
}

/// Run-background kind of a cell's first run. Header shading is a
/// table-block background, not a run background, so it is not listed
/// here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CellBg {
    None,
    InlineCode,
}

/// Measured location of one table cell inside a segment's plain
/// text. `len` excludes the cell's terminating newline.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TableCellData {
    pub table: usize,
    pub row: usize,
    pub column: usize,
    pub header: bool,
    pub alignment: CellAlignment,
    /// UTF-16 location within [`RenderedSegment::plain`].
    pub loc: usize,
    /// UTF-16 length within the plain text.
    pub len: usize,
    pub fg: CellFg,
    pub bg: CellBg,
}

/// One captured GFM table: per-column alignments and row-major
/// cells (header row first when present).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TableData {
    pub alignments: Vec<CellAlignment>,
    pub rows: Vec<Vec<TableCellData>>,
}

/// A click action attached to a run. The native layer encodes it into
/// an attributed-string attribute via [`encode_action`] and reports
/// clicks back; the transcript entity performs the action.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunAction {
    /// Copy the message's code block with this index (see
    /// [`RenderedSegment::codes`]) to the pasteboard.
    CopyCode(usize),
    /// Expand/collapse a `Role::System` tool row.
    ToggleTool,
}

/// One styled span of a rendered segment.
#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub text: String,
    pub style: Style,
    pub bold: bool,
    pub italic: bool,
    pub strike: bool,
    /// Validated http(s) URL when this span is a link.
    pub link: Option<String>,
    pub action: Option<RunAction>,
    /// Table cell this run belongs to, when it is table content
    /// (including the newline terminating the cell paragraph).
    pub table_cell: Option<TableCellRef>,
    /// Exact paragraph line height in points for a spacer run
    /// (see [`spacer`]); `None` for ordinary runs. The native layer
    /// applies it as both paragraph minimum and maximum line height.
    pub spacer_height: Option<u32>,
}

impl Run {
    pub fn plain(text: impl Into<String>, style: Style) -> Self {
        Self {
            text: text.into(),
            style,
            bold: false,
            italic: false,
            strike: false,
            link: None,
            action: None,
            table_cell: None,
            spacer_height: None,
        }
    }
}

/// One message rendered to flat text + styled runs.
#[derive(Clone, Debug, PartialEq)]
pub struct RenderedSegment {
    pub id: String,
    /// Concatenation of all run texts, in order.
    pub plain: String,
    pub runs: Vec<Run>,
    /// Raw code-block contents, in order; index matches
    /// [`RunAction::CopyCode`].
    pub codes: Vec<String>,
    /// GFM tables captured in this segment, in order.
    pub tables: Vec<TableData>,
}

impl RenderedSegment {
    /// Length of [`Self::plain`] in UTF-16 code units (NSString units).
    pub fn utf16_len(&self) -> usize {
        utf16_len(&self.plain)
    }

    /// Whether this segment is a user (`Role::User`) message. The
    /// native layer recognizes it from the leading role-label run
    /// (`Style::Meta` "You", the same run the plain text carries for
    /// selection, copy, and accessibility) so it can lay the message
    /// out as the web's right-aligned 80% bubble.
    pub fn is_user_message(&self) -> bool {
        matches!(&self.runs.first(), Some(run) if run.style == Style::Meta && run.text == "You")
    }

    /// `(location, length)` in UTF-16 units for run `index`.
    pub fn run_utf16_range(&self, index: usize) -> Option<(usize, usize)> {
        let mut utf16_pos = 0usize;
        for (i, run) in self.runs.iter().enumerate() {
            let len16 = utf16_len(&run.text);
            if i == index {
                return Some((utf16_pos, len16));
            }
            utf16_pos += len16;
        }
        None
    }
}

/// Number of UTF-16 code units in `s` (NSString indexing units).
pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Convert a byte range of `s` to a UTF-16 `(location, length)` pair.
/// `start`/`end` must be char boundaries; they are clamped defensively.
pub fn utf16_range_for_byte_range(s: &str, start: usize, end: usize) -> (usize, usize) {
    let start = start.min(s.len());
    let end = end.min(s.len()).max(start);
    let loc = utf16_len(&s[..start]);
    let len = utf16_len(&s[start..end]);
    (loc, len)
}

/// Slice `s` by UTF-16 `(loc, len)` (NSString units). Returns
/// `None` when the range is out of bounds or splits a surrogate
/// pair; the empty range at the very end yields `Some("")`.
pub fn utf16_slice(s: &str, loc: usize, len: usize) -> Option<&str> {
    let end = loc.checked_add(len)?;
    let mut pos = 0usize;
    let mut start: Option<usize> = None;
    let mut stop: Option<usize> = None;
    for (byte, ch) in s.char_indices() {
        if pos == loc {
            start = Some(byte);
        }
        if pos == end {
            stop = Some(byte);
            break;
        }
        pos += ch.len_utf16();
    }
    if start.is_none() && pos == loc {
        start = Some(s.len());
    }
    if stop.is_none() && pos == end {
        stop = Some(s.len());
    }
    match (start, stop) {
        (Some(a), Some(b)) if a <= b => Some(&s[a..b]),
        _ => None,
    }
}

/// WCAG contrast ratio between two `0xRRGGBB` sRGB tokens. Used to
/// prove table text/background pairs stay legible in both themes.
pub fn contrast_ratio(a: u32, b: u32) -> f64 {
    let luminance = |rgb: u32| -> f64 {
        let linear = |shift: u32| {
            let c = ((rgb >> shift) & 0xff) as f64 / 255.0;
            if c <= 0.04045 {
                c / 12.92
            } else {
                ((c + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * linear(16) + 0.7152 * linear(8) + 0.0722 * linear(0)
    };
    let (hi, lo) = (
        luminance(a).max(luminance(b)),
        luminance(a).min(luminance(b)),
    );
    (hi + 0.05) / (lo + 0.05)
}

/// `true` when `s` is an http(s) URL safe to hand to the default
/// browser: scheme `http`/`https` (any case), a non-empty host, no
/// whitespace or control characters, and no embedded credentials.
pub fn is_http_url(s: &str) -> bool {
    if s.is_empty() || s.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let lower_prefix: String = s.chars().take(8).collect::<String>().to_ascii_lowercase();
    let rest = if lower_prefix.starts_with("https://") {
        &s[8.min(s.len())..]
    } else if lower_prefix.starts_with("http://") {
        &s[7.min(s.len())..]
    } else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    // Host required, credentials forbidden.
    !authority.is_empty() && !authority.contains('@')
}

/// Encode a run action plus its owning message id into the string
/// stored in the attributed-string action attribute.
pub fn encode_action(message_id: &str, action: RunAction) -> String {
    match action {
        RunAction::ToggleTool => format!("kcode-tool:{message_id}"),
        RunAction::CopyCode(index) => format!("kcode-copy:{index}:{message_id}"),
    }
}

/// Inverse of [`encode_action`]. Message ids may contain `:`, so the
/// copy form parses the numeric index first and keeps the remainder.
pub fn decode_action(s: &str) -> Option<(String, RunAction)> {
    if let Some(id) = s.strip_prefix("kcode-tool:") {
        return Some((id.to_string(), RunAction::ToggleTool));
    }
    let rest = s.strip_prefix("kcode-copy:")?;
    let (index, id) = rest.split_once(':')?;
    let index: usize = index.parse().ok()?;
    Some((id.to_string(), RunAction::CopyCode(index)))
}

/// A segment reserving exactly `height` logical points of vertical
/// space for a whole GPUI work block painted over the transcript
/// (GPUI paints native-view overlays after the view, so the overlay
/// covers this reserved band and intercepts its mouse actions; the
/// single `NSScrollView` stays the only text view). The segment is
/// one blank space — invisible, with no label or detail text — whose
/// paragraph minimum and maximum line heights are both exactly
/// `height`, applied by the native layer through
/// [`Run::spacer_height`]. Segments joined to it keep their ordinary
/// blank-line separators: the spacer paragraph is a paragraph of its
/// own between the surrounding separators.
pub(crate) fn spacer(id: &str, height: u32) -> RenderedSegment {
    let mut run = Run::plain(" ", Style::Body);
    run.spacer_height = Some(height);
    RenderedSegment {
        id: id.to_string(),
        plain: " ".to_string(),
        runs: vec![run],
        codes: Vec::new(),
        tables: Vec::new(),
    }
}

const SEPARATOR: &str = "\n\n";

struct Builder {
    runs: Vec<Run>,
    codes: Vec<String>,
    tables: Vec<TableData>,
    /// UTF-16 length of the runs emitted so far; the cursor table
    /// cell locations are measured against.
    plain_utf16: usize,
    /// Runs accumulated for the block currently being built.
    buf: Vec<Run>,
    /// True when `buf` starts with a list-item prefix run that block
    /// trimming must preserve.
    buf_has_list_prefix: bool,
    /// True when the last flushed block was a list item, so a
    /// following list item joins with a single newline (the web's
    /// `li + li` 4px rhythm) instead of a blank-line separator.
    last_was_list_item: bool,
}

impl Builder {
    fn new() -> Self {
        Self {
            runs: Vec::new(),
            codes: Vec::new(),
            tables: Vec::new(),
            plain_utf16: 0,
            buf: Vec::new(),
            buf_has_list_prefix: false,
            last_was_list_item: false,
        }
    }

    fn push_buf(&mut self, run: Run) {
        if !run.text.is_empty() {
            self.buf.push(run);
        }
    }

    fn push_run(&mut self, run: Run) {
        if !run.text.is_empty() {
            self.plain_utf16 += utf16_len(&run.text);
            self.runs.push(run);
        }
    }

    /// End the current block buffer: trim its outer whitespace and
    /// append it to the segment, preceded by a blank-line separator
    /// unless it is the first block. Consecutive list items join
    /// with a single newline instead (the web's tight `li + li`
    /// rhythm); the native layer gives list paragraphs their 4px
    /// spacing.
    fn flush_block(&mut self) {
        let mut buf = std::mem::take(&mut self.buf);
        let protect_prefix = self.buf_has_list_prefix;
        self.buf_has_list_prefix = false;
        trim_block(&mut buf, protect_prefix);
        if buf.is_empty() {
            return;
        }
        if !self.runs.is_empty() {
            let separator = if protect_prefix && self.last_was_list_item {
                "\n"
            } else {
                SEPARATOR
            };
            self.push_run(Run::plain(separator, Style::Body));
        }
        for run in buf {
            self.push_run(run);
        }
        self.last_was_list_item = protect_prefix;
    }

    /// Append a captured table as one block: each cell's runs
    /// followed by a newline that terminates the cell paragraph.
    /// Rows are padded/truncated to the column count, and empty
    /// cells get a single-space placeholder so every cell has
    /// measurable glyphs. Cell locations exclude the terminator.
    fn emit_table(&mut self, built: BuiltTable) {
        self.flush_block();
        let mut alignments = built.alignments;
        let mut ncols = alignments.len();
        if ncols == 0 {
            ncols = built
                .rows
                .iter()
                .map(|row| row.cells.len())
                .max()
                .unwrap_or(0);
        }
        if ncols == 0 {
            return;
        }
        while alignments.len() < ncols {
            alignments.push(CellAlignment::Left);
        }
        if !self.runs.is_empty() {
            self.push_run(Run::plain(SEPARATOR, Style::Body));
        }
        let table_index = self.tables.len();
        let mut meta_rows = Vec::new();
        for (row_index, row) in built.rows.into_iter().enumerate() {
            let style = if row.header {
                Style::TableHeader
            } else {
                Style::TableCell
            };
            let mut meta_row = Vec::new();
            for (column, &alignment) in alignments.iter().enumerate() {
                let mut cell_runs: Vec<Run> = row.cells.get(column).cloned().unwrap_or_default();
                trim_cell_runs(&mut cell_runs);
                if cell_runs.is_empty() {
                    cell_runs.push(Run::plain(" ", style));
                }
                let reference = TableCellRef {
                    table: table_index,
                    row: row_index,
                    column,
                    header: row.header,
                    alignment,
                };
                let (fg, bg) = cell_run_kinds(&cell_runs);
                let loc = self.plain_utf16;
                for mut run in cell_runs {
                    run.table_cell = Some(reference);
                    self.push_run(run);
                }
                let len = self.plain_utf16 - loc;
                meta_row.push(TableCellData {
                    table: table_index,
                    row: row_index,
                    column,
                    header: row.header,
                    alignment,
                    loc,
                    len,
                    fg,
                    bg,
                });
                let mut terminator = Run::plain("\n", style);
                terminator.table_cell = Some(reference);
                self.push_run(terminator);
            }
            meta_rows.push(meta_row);
        }
        self.tables.push(TableData {
            alignments,
            rows: meta_rows,
        });
    }

    /// Append a finished code block (header + lines) as one block.
    fn emit_code_block(&mut self, lang: &str, raw: &str) {
        self.flush_block();
        let code_index = self.codes.len();
        self.codes.push(raw.to_string());
        if !self.runs.is_empty() {
            self.push_run(Run::plain(SEPARATOR, Style::Body));
        }
        if !lang.is_empty() {
            self.push_run(Run::plain(lang.to_string(), Style::CodeHeader));
            self.push_run(Run::plain("  ", Style::CodeHeader));
        }
        let mut copy = Run::plain("Copy", Style::CodeCopy);
        copy.action = Some(RunAction::CopyCode(code_index));
        self.push_run(copy);
        if !raw.is_empty() {
            self.push_run(Run::plain("\n", Style::CodeBlock));
            let lines: Vec<&str> = raw.lines().collect();
            for (i, line) in lines.iter().enumerate() {
                if i > 0 {
                    self.push_run(Run::plain("\n", Style::CodeBlock));
                }
                self.push_run(Run::plain((*line).to_string(), Style::CodeBlock));
            }
        }
    }

    fn finish(self, id: String) -> RenderedSegment {
        let mut plain = String::new();
        for run in &self.runs {
            plain.push_str(&run.text);
        }
        RenderedSegment {
            id,
            plain,
            runs: self.runs,
            codes: self.codes,
            tables: self.tables,
        }
    }
}

/// A table row captured from the parser: inline runs per cell, not
/// yet trimmed or referenced.
struct BuiltRow {
    header: bool,
    cells: Vec<Vec<Run>>,
}

/// A whole table captured from the parser, ready for
/// [`Builder::emit_table`].
struct BuiltTable {
    alignments: Vec<CellAlignment>,
    rows: Vec<BuiltRow>,
}

/// Trim outer whitespace of a cell's runs (inline-code text is
/// content and never trimmed) and drop runs it empties.
fn trim_cell_runs(runs: &mut Vec<Run>) {
    if let Some(first) = runs.first_mut() {
        if first.style != Style::InlineCode {
            first.text = first.text.trim_start().to_string();
        }
    }
    if let Some(last) = runs.last_mut() {
        if last.style != Style::InlineCode {
            last.text = last.text.trim_end().to_string();
        }
    }
    runs.retain(|run| !run.text.is_empty());
}

/// Foreground/background kinds from a cell's first run.
fn cell_run_kinds(runs: &[Run]) -> (CellFg, CellBg) {
    let Some(first) = runs.first() else {
        return (CellFg::Text, CellBg::None);
    };
    let fg = if first.link.is_some() {
        CellFg::Link
    } else if first.style == Style::InlineCode {
        CellFg::InlineCode
    } else {
        CellFg::Text
    };
    let bg = if first.style == Style::InlineCode {
        CellBg::InlineCode
    } else {
        CellBg::None
    };
    (fg, bg)
}

fn trim_block(buf: &mut Vec<Run>, protect_prefix: bool) {
    let first = if protect_prefix { 1 } else { 0 };
    if buf.len() > first {
        let trimmed = buf[first].text.trim_start().to_string();
        buf[first].text = trimmed;
    }
    let last_index = buf.len().saturating_sub(1);
    if buf.len() > first {
        if let Some(last) = buf.get_mut(last_index) {
            let trimmed = last.text.trim_end().to_string();
            last.text = trimmed;
        }
    }
    buf.retain(|run| !run.text.is_empty());
}

fn heading_level(level: HeadingLevel) -> u8 {
    match level {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

/// Render one message. `tool_expanded` only affects
/// [`Role::System`] messages.
pub fn render_message(msg: &Message, tool_expanded: bool) -> RenderedSegment {
    if msg.role == Role::System {
        return render_system(msg, tool_expanded);
    }

    let mut b = Builder::new();
    b.push_run(Run::plain(msg.role.label(), Style::Meta));

    let options =
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let parser = Parser::new_ext(&msg.text, options);

    let mut bold = 0usize;
    let mut italic = 0usize;
    let mut strike = 0usize;
    let mut heading: Option<u8> = None;
    let mut quote_depth = 0usize;
    // (ordered, next number) per enclosing list.
    let mut lists: Vec<(bool, u64)> = Vec::new();
    let mut item_open = false;
    // Table capture: parser events fill `table_cell` (the open
    // cell's runs), then `table_row`, then `table` itself.
    let mut table: Option<BuiltTable> = None;
    let mut table_row: Option<BuiltRow> = None;
    let mut table_cell: Option<Vec<Run>> = None;
    let mut link_url: Option<String> = None;
    let mut in_link = false;
    let mut image_depth = 0usize;

    let mut in_code = false;
    let mut code_buf = String::new();
    let mut code_lang = String::new();

    macro_rules! cur_style {
        () => {
            if let Some(level) = heading {
                Style::Heading(level)
            } else if item_open {
                Style::List
            } else if quote_depth > 0 {
                Style::Quote
            } else {
                Style::Body
            }
        };
    }

    macro_rules! cell_style {
        () => {
            if table_row.as_ref().is_some_and(|row| row.header) {
                Style::TableHeader
            } else {
                Style::TableCell
            }
        };
    }

    macro_rules! text_run {
        ($text:expr) => {{
            let mut run = Run::plain($text, cur_style!());
            run.bold = bold > 0;
            run.italic = italic > 0 || (quote_depth > 0 && heading.is_none() && !item_open);
            run.strike = strike > 0;
            if in_link && image_depth == 0 {
                run.link = link_url.clone();
            }
            run
        }};
    }

    for event in parser {
        match event {
            Event::Start(tag) => match tag {
                Tag::Paragraph => {
                    // A paragraph directly inside a list item continues
                    // the item block started by the prefix run.
                    if !item_open || !(b.buf_has_list_prefix && b.buf.len() == 1) {
                        b.flush_block();
                    }
                }
                Tag::Heading { level, .. } => {
                    b.flush_block();
                    heading = Some(heading_level(level));
                }
                Tag::BlockQuote(_) => {
                    b.flush_block();
                    quote_depth += 1;
                }
                Tag::List(start) => {
                    b.flush_block();
                    lists.push((start.is_some(), start.unwrap_or(1)));
                }
                Tag::Item => {
                    b.flush_block();
                    item_open = true;
                    let depth = lists.len().saturating_sub(1);
                    let indent = "  ".repeat(depth);
                    let marker = match lists.last_mut() {
                        Some((true, next)) => {
                            let label = format!("{next}. ");
                            *next += 1;
                            label
                        }
                        _ => "• ".to_string(),
                    };
                    b.push_buf(Run::plain(format!("{indent}{marker}"), Style::List));
                    b.buf_has_list_prefix = true;
                }
                Tag::CodeBlock(kind) => {
                    b.flush_block();
                    in_code = true;
                    code_buf.clear();
                    code_lang = match kind {
                        CodeBlockKind::Fenced(info) => info.trim().to_string(),
                        CodeBlockKind::Indented => String::new(),
                    };
                }
                Tag::Emphasis => italic += 1,
                Tag::Strong => bold += 1,
                Tag::Strikethrough => strike += 1,
                Tag::Link { dest_url, .. } => {
                    in_link = true;
                    link_url = if is_http_url(&dest_url) {
                        Some(dest_url.to_string())
                    } else {
                        None
                    };
                }
                Tag::Image { .. } => image_depth += 1,
                Tag::Table(alignments) => {
                    b.flush_block();
                    table = Some(BuiltTable {
                        alignments: alignments
                            .iter()
                            .copied()
                            .map(CellAlignment::from)
                            .collect(),
                        rows: Vec::new(),
                    });
                    table_row = None;
                    table_cell = None;
                }
                Tag::TableHead => {
                    table_row = Some(BuiltRow {
                        header: true,
                        cells: Vec::new(),
                    });
                }
                Tag::TableRow => {
                    table_row = Some(BuiltRow {
                        header: false,
                        cells: Vec::new(),
                    });
                }
                Tag::TableCell => {
                    table_cell = Some(Vec::new());
                }
                _ => {}
            },
            Event::End(tag) => match tag {
                TagEnd::Paragraph => {
                    if !item_open {
                        b.flush_block();
                    }
                }
                TagEnd::Heading(_) => {
                    b.flush_block();
                    heading = None;
                }
                TagEnd::BlockQuote(_) => {
                    b.flush_block();
                    quote_depth = quote_depth.saturating_sub(1);
                }
                TagEnd::List(_) => {
                    b.flush_block();
                    lists.pop();
                }
                TagEnd::Item => {
                    b.flush_block();
                    item_open = false;
                }
                TagEnd::CodeBlock => {
                    in_code = false;
                    let raw = code_buf.trim_end_matches('\n');
                    let raw = raw.strip_suffix('\r').unwrap_or(raw);
                    b.emit_code_block(&code_lang, raw);
                    code_buf.clear();
                }
                TagEnd::Emphasis => italic = italic.saturating_sub(1),
                TagEnd::Strong => bold = bold.saturating_sub(1),
                TagEnd::Strikethrough => strike = strike.saturating_sub(1),
                TagEnd::Link => {
                    in_link = false;
                    link_url = None;
                }
                TagEnd::Image => image_depth = image_depth.saturating_sub(1),
                TagEnd::TableCell => {
                    if let Some(cell) = table_cell.take() {
                        if let Some(row) = &mut table_row {
                            row.cells.push(cell);
                        }
                    }
                }
                TagEnd::TableHead | TagEnd::TableRow => {
                    if let Some(row) = table_row.take() {
                        if let Some(t) = &mut table {
                            t.rows.push(row);
                        }
                    }
                }
                TagEnd::Table => {
                    // Close any dangling cell/row defensively
                    // (streaming truncation), then emit.
                    if let Some(cell) = table_cell.take() {
                        if let Some(row) = &mut table_row {
                            row.cells.push(cell);
                        }
                    }
                    if let Some(row) = table_row.take() {
                        if let Some(t) = &mut table {
                            t.rows.push(row);
                        }
                    }
                    if let Some(t) = table.take() {
                        b.emit_table(t);
                    }
                }
                _ => {}
            },
            Event::Text(text) => {
                if in_code {
                    code_buf.push_str(&text);
                } else if table_cell.is_some() {
                    let mut run = Run::plain(text.to_string(), cell_style!());
                    run.bold = bold > 0;
                    run.italic = italic > 0;
                    run.strike = strike > 0;
                    if in_link && image_depth == 0 {
                        run.link = link_url.clone();
                    }
                    if let Some(cell) = &mut table_cell {
                        if !run.text.is_empty() {
                            cell.push(run);
                        }
                    }
                } else {
                    let run = text_run!(text.to_string());
                    b.push_buf(run);
                }
            }
            Event::Code(text) => {
                let mut run = Run::plain(text.to_string(), Style::InlineCode);
                if in_link && image_depth == 0 {
                    run.link = link_url.clone();
                }
                if table_cell.is_some() {
                    if let Some(cell) = &mut table_cell {
                        if !run.text.is_empty() {
                            cell.push(run);
                        }
                    }
                } else {
                    b.push_buf(run);
                }
            }
            Event::SoftBreak => {
                if in_code {
                    code_buf.push('\n');
                } else if table_cell.is_some() {
                    let run = Run::plain(" ", cell_style!());
                    if let Some(cell) = &mut table_cell {
                        cell.push(run);
                    }
                } else {
                    let run = text_run!(" ".to_string());
                    b.push_buf(run);
                }
            }
            Event::HardBreak => {
                if in_code {
                    code_buf.push('\n');
                } else if table_cell.is_some() {
                    // Cells are single-paragraph: a break becomes a
                    // space and TextKit wraps it inside the cell.
                    let run = Run::plain(" ", cell_style!());
                    if let Some(cell) = &mut table_cell {
                        cell.push(run);
                    }
                } else {
                    let run = text_run!("\n".to_string());
                    b.push_buf(run);
                }
            }
            Event::Rule => {
                b.flush_block();
                b.push_buf(Run::plain("---", Style::Meta));
                b.flush_block();
            }
            Event::TaskListMarker(checked) => {
                let marker = if checked { "[x] " } else { "[ ] " };
                if table_cell.is_some() {
                    if let Some(cell) = &mut table_cell {
                        cell.push(Run::plain(marker, cell_style!()));
                    }
                } else {
                    b.push_buf(Run::plain(marker, Style::List));
                }
            }
            Event::FootnoteReference(name) => {
                if table_cell.is_some() {
                    if let Some(cell) = &mut table_cell {
                        cell.push(Run::plain(format!("[{name}]"), cell_style!()));
                    }
                } else {
                    let run = text_run!(format!("[{name}]"));
                    b.push_buf(run);
                }
            }
            // Raw HTML is never interpreted: tags are dropped, their
            // inner text arrives as ordinary Text events.
            Event::Html(_) | Event::InlineHtml(_) => {}
            // Math source (options off, so rare): keep it readable
            // as plain styled text rather than dropping it.
            Event::InlineMath(text) | Event::DisplayMath(text) => {
                if table_cell.is_some() {
                    if let Some(cell) = &mut table_cell {
                        cell.push(Run::plain(text.to_string(), cell_style!()));
                    }
                } else {
                    let run = text_run!(text.to_string());
                    b.push_buf(run);
                }
            }
        }
    }
    b.flush_block();
    if in_code {
        // Unterminated fence while streaming: emit what we have.
        let raw = code_buf.trim_end_matches('\n');
        b.emit_code_block(&code_lang, raw);
    }

    b.finish(msg.id.clone())
}

fn render_system(msg: &Message, tool_expanded: bool) -> RenderedSegment {
    let mut lines = msg.text.splitn(2, '\n');
    let summary = lines.next().unwrap_or("").trim();
    let details = lines.next().unwrap_or("").trim_end();
    let summary = if summary.is_empty() {
        "System"
    } else {
        summary
    };

    let mut runs = Vec::new();
    let marker = if tool_expanded { "▾" } else { "▸" };
    let mut head = Run::plain(format!("{marker} {summary}"), Style::ToolSummary);
    head.bold = true;
    head.action = Some(RunAction::ToggleTool);
    runs.push(head);

    if tool_expanded && !details.is_empty() {
        runs.push(Run::plain("\n", Style::ToolDetail));
        for (i, line) in details.lines().enumerate() {
            if i > 0 {
                runs.push(Run::plain("\n", Style::ToolDetail));
            }
            runs.push(Run::plain(line.to_string(), Style::ToolDetail));
        }
    }

    let mut plain = String::new();
    for run in &runs {
        plain.push_str(&run.text);
    }
    RenderedSegment {
        id: msg.id.clone(),
        plain,
        runs,
        codes: Vec::new(),
        tables: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: Role, text: &str) -> Message {
        Message::new("m1", role, text)
    }

    fn find_run<'a>(seg: &'a RenderedSegment, needle: &str) -> Option<&'a Run> {
        seg.runs.iter().find(|r| r.text.contains(needle))
    }

    #[test]
    fn heading_paragraph_and_styles() {
        let seg = render_message(
            &msg(Role::Assistant, "# Title\n\nHello **bold** and *italic*.\n"),
            false,
        );
        assert!(seg
            .plain
            .starts_with("Assistant\n\nTitle\n\nHello bold and italic."));
        let heading = find_run(&seg, "Title").expect("heading run");
        assert_eq!(heading.style, Style::Heading(1));
        let bold = find_run(&seg, "bold").expect("bold run");
        assert!(bold.bold && !bold.italic);
        let italic = find_run(&seg, "italic").expect("italic run");
        assert!(italic.italic && !italic.bold);
        assert_eq!(seg.runs[0].style, Style::Meta);
        assert_eq!(seg.runs[0].text, "Assistant");
    }

    #[test]
    fn fenced_code_has_copy_action_and_exact_code() {
        let seg = render_message(
            &msg(
                Role::Assistant,
                "Before\n\n```rust\nfn main() {}\nlet x = 1;\n```\n\nAfter\n",
            ),
            false,
        );
        assert_eq!(seg.codes, vec!["fn main() {}\nlet x = 1;"]);
        let copy = seg
            .runs
            .iter()
            .find(|r| r.action == Some(RunAction::CopyCode(0)))
            .expect("copy run");
        assert_eq!(copy.text, "Copy");
        assert_eq!(copy.style, Style::CodeCopy);
        let lang = find_run(&seg, "rust").expect("lang run");
        assert_eq!(lang.style, Style::CodeHeader);
        let code = find_run(&seg, "fn main() {}").expect("code run");
        assert_eq!(code.style, Style::CodeBlock);
        // The whole block is readable flat text.
        assert!(seg.plain.contains("rust  Copy\nfn main() {}\nlet x = 1;"));
        assert!(seg.plain.contains("After"));
    }

    #[test]
    fn unterminated_fence_still_emits_code_while_streaming() {
        let seg = render_message(&msg(Role::Assistant, "```\nlet x = 1;\nlet y"), false);
        assert_eq!(seg.codes, vec!["let x = 1;\nlet y"]);
        assert!(seg.runs.iter().any(|r| r.text == "Copy"));
    }

    #[test]
    fn inline_code_is_styled() {
        let seg = render_message(&msg(Role::User, "run `cargo test` now"), false);
        let code = find_run(&seg, "cargo test").expect("inline code run");
        assert_eq!(code.style, Style::InlineCode);
        assert!(seg.plain.contains("run cargo test now"));
    }

    #[test]
    fn http_links_become_links_other_schemes_do_not() {
        let seg = render_message(
            &msg(
                Role::Assistant,
                "see [site](https://example.com/a?b=1) and [bad](javascript:alert(1)) and [mail](mailto:a@b.c) end",
            ),
            false,
        );
        let site = find_run(&seg, "site").expect("link text run");
        assert_eq!(site.link.as_deref(), Some("https://example.com/a?b=1"));
        let bad = find_run(&seg, "bad").expect("bad link text run");
        assert_eq!(bad.link, None);
        let mail = find_run(&seg, "mail").expect("mail link text run");
        assert_eq!(mail.link, None);
        assert!(seg.plain.contains("see site and bad and mail end"));
    }

    #[test]
    fn autolink_and_credential_urls() {
        assert!(is_http_url("http://localhost:8080/x"));
        assert!(is_http_url("HTTPS://Example.com"));
        assert!(!is_http_url("https://user:pass@example.com/"));
        assert!(!is_http_url("http://"));
        assert!(!is_http_url("http://exa mple.com"));
        assert!(!is_http_url("ftp://example.com"));
        assert!(!is_http_url("//example.com"));
        assert!(!is_http_url(""));
    }

    #[test]
    fn html_tags_are_dropped_text_kept() {
        let seg = render_message(
            &msg(Role::Assistant, "a <b>bold</b> <script>alert(1)</script> c"),
            false,
        );
        assert!(
            seg.plain.contains("a bold alert(1) c"),
            "plain={:?}",
            seg.plain
        );
        assert!(!seg.plain.contains("<b>"));
        assert!(!seg.plain.contains("<script>"));
    }

    #[test]
    fn ordered_list_numbers_and_indents() {
        let seg = render_message(
            &msg(Role::Assistant, "1. first\n2. second\n   - nested\n"),
            false,
        );
        assert!(seg.plain.contains("1. first"), "plain={:?}", seg.plain);
        // Consecutive items join with one newline, not a blank line.
        assert!(seg.plain.contains("1. first\n2. second"), "plain={:?}", seg.plain);
        assert!(seg.plain.contains("2. second"));
        assert!(seg.plain.contains("• nested"));
        let item = find_run(&seg, "second").expect("list run");
        assert_eq!(item.style, Style::List);
    }

    #[test]
    fn task_list_markers_render() {
        let seg = render_message(&msg(Role::Assistant, "- [x] done\n- [ ] todo\n"), false);
        assert!(seg.plain.contains("[x] done"), "plain={:?}", seg.plain);
        assert!(seg.plain.contains("[ ] todo"));
    }

    #[test]
    fn system_tool_row_collapses_and_expands() {
        let m = Message::new(
            "tool-1",
            Role::System,
            "Ran cargo test\n     40 passed\n     0 failed\n",
        );
        let collapsed = render_message(&m, false);
        assert_eq!(collapsed.plain, "▸ Ran cargo test");
        assert_eq!(collapsed.runs.len(), 1);
        assert_eq!(collapsed.runs[0].action, Some(RunAction::ToggleTool));
        assert_eq!(collapsed.runs[0].style, Style::ToolSummary);

        let expanded = render_message(&m, true);
        assert!(expanded.plain.starts_with("▾ Ran cargo test\n"));
        assert!(expanded.plain.contains("40 passed"));
        assert!(expanded.plain.contains("0 failed"));
        assert!(expanded
            .runs
            .iter()
            .any(|r| r.style == Style::ToolDetail && r.text.contains("40 passed")));
    }

    #[test]
    fn system_tool_row_without_details() {
        let m = Message::new("t", Role::System, "Done");
        let seg = render_message(&m, true);
        assert_eq!(seg.plain, "▾ Done");
    }

    #[test]
    fn action_encoding_roundtrips_ids_with_colons() {
        let id = "message:run:42";
        let encoded = encode_action(id, RunAction::CopyCode(3));
        assert_eq!(
            decode_action(&encoded),
            Some((id.to_string(), RunAction::CopyCode(3)))
        );
        let encoded = encode_action(id, RunAction::ToggleTool);
        assert_eq!(
            decode_action(&encoded),
            Some((id.to_string(), RunAction::ToggleTool))
        );
        assert_eq!(decode_action("something-else"), None);
        assert_eq!(decode_action("kcode-copy:x:y"), None);
    }

    #[test]
    fn spacer_segment_is_one_blank_space_with_exact_line_height() {
        let seg = spacer("work-1", 120);
        assert_eq!(seg.id, "work-1");
        // One blank space, never a visible marker or label text.
        assert_eq!(seg.plain, " ");
        assert_eq!(seg.utf16_len(), 1);
        assert_eq!(seg.runs.len(), 1);
        let run = &seg.runs[0];
        assert_eq!(run.text, " ");
        assert_eq!(run.spacer_height, Some(120));
        assert_eq!(run.action, None);
        assert_eq!(run.link, None);
        assert_eq!(run.table_cell, None);
        assert!(!run.bold && !run.italic && !run.strike);
        assert!(seg.codes.is_empty() && seg.tables.is_empty());
        // Zero height stays exact (the native layer clamps the
        // paragraph to it like any other height).
        assert_eq!(spacer("w", 0).runs[0].spacer_height, Some(0));
        // Ordinary rendered runs never carry an exact line height, so
        // their paragraphs lay out at natural height.
        let normal = render_message(&msg(Role::Assistant, "plain body"), false);
        assert!(normal.runs.iter().all(|r| r.spacer_height.is_none()));
    }

    #[test]
    fn utf16_ranges_handle_cjk_and_emoji() {
        // "a" (1) + CJK char (1) + emoji surrogate pair (2) + "b" (1).
        let s = "a漢🙂b";
        assert_eq!(utf16_len(s), 5);
        assert_eq!(utf16_range_for_byte_range(s, 1, 1 + "漢".len()), (1, 1));
        assert_eq!(
            utf16_range_for_byte_range(s, 1 + "漢".len(), 1 + "漢".len() + "🙂".len()),
            (2, 2)
        );

        let seg = render_message(&msg(Role::Assistant, "a漢🙂b"), false);
        assert_eq!(seg.utf16_len(), utf16_len(&seg.plain));
        let body_index = seg
            .runs
            .iter()
            .position(|r| r.text.contains("a漢🙂b"))
            .expect("body run");
        let (loc, len) = seg.run_utf16_range(body_index).expect("range");
        // "Assistant" (9) + "\n\n" (2) precede the body.
        assert_eq!((loc, len), (11, 5));
    }

    #[test]
    fn long_code_line_is_preserved_verbatim() {
        let long = "x".repeat(400);
        let text = format!("```\n{long}\n```");
        let seg = render_message(&msg(Role::Assistant, &text), false);
        assert_eq!(seg.codes, vec![long]);
        assert!(seg.plain.contains(&"x".repeat(400)));
    }

    #[test]
    fn user_message_recognized_by_leading_label_run() {
        assert!(render_message(&msg(Role::User, "hi"), false).is_user_message());
        assert!(!render_message(&msg(Role::Assistant, "hi"), false).is_user_message());
        assert!(!spacer("w", 10).is_user_message());
    }

    #[test]
    fn empty_assistant_message_renders_header_only() {
        let seg = render_message(&msg(Role::Assistant, ""), false);
        assert_eq!(seg.plain, "Assistant");
        assert!(seg.codes.is_empty());
    }

    #[test]
    fn quote_and_strikethrough_styles() {
        let seg = render_message(
            &msg(Role::Assistant, "> quoted words\n\n~~gone~~ kept"),
            false,
        );
        let quote = find_run(&seg, "quoted words").expect("quote run");
        assert_eq!(quote.style, Style::Quote);
        let strike = find_run(&seg, "gone").expect("strike run");
        assert!(strike.strike);
    }

    #[test]
    fn image_alt_text_is_kept_without_link() {
        let seg = render_message(
            &msg(
                Role::Assistant,
                "before ![diagram](https://example.com/i.png) after",
            ),
            false,
        );
        assert!(
            seg.plain.contains("before diagram after"),
            "plain={:?}",
            seg.plain
        );
        let alt = find_run(&seg, "diagram").expect("alt run");
        assert_eq!(alt.link, None);
    }

    fn cell_text(seg: &RenderedSegment, table: usize, row: usize, column: usize) -> &str {
        let cell = seg.tables[table]
            .rows
            .iter()
            .flatten()
            .find(|c| c.row == row && c.column == column)
            .expect("cell");
        utf16_slice(&seg.plain, cell.loc, cell.len).expect("cell slice")
    }

    #[test]
    fn gfm_table_captures_structure_alignments_and_markup() {
        let long = "alpha bravo charlie delta echo foxtrot golf hotel india juliet";
        let text = format!(
            "| Name | Middle | Right |\n| :--- | :---: | ---: |\n| **bold** `code` [docs](https://example.com/docs) | {long} | x |\n| short | y | {long} |\n"
        );
        let seg = render_message(&msg(Role::Assistant, &text), false);
        assert_eq!(seg.tables.len(), 1);
        let table = &seg.tables[0];
        assert_eq!(
            table.alignments,
            vec![
                CellAlignment::Left,
                CellAlignment::Center,
                CellAlignment::Right
            ]
        );
        assert_eq!(table.rows.len(), 3);
        assert!(table.rows.iter().all(|row| row.len() == 3));
        assert!(table.rows[0].iter().all(|cell| cell.header));
        assert!(table.rows[1].iter().all(|cell| !cell.header));
        // Cell ranges slice the plain text exactly (terminator excluded).
        assert_eq!(cell_text(&seg, 0, 0, 0), "Name");
        assert_eq!(cell_text(&seg, 0, 0, 1), "Middle");
        assert_eq!(cell_text(&seg, 0, 1, 0), "bold code docs");
        assert_eq!(cell_text(&seg, 0, 1, 1), long);
        assert_eq!(cell_text(&seg, 0, 2, 2), long);
        // Cells are newline-terminated paragraphs in the plain text.
        assert!(seg.plain.contains("Name\nMiddle\nRight\n"));
        assert!(seg.plain.contains("bold code docs\n"));
        // Inline markup survives inside cells with table references.
        let bold = seg
            .runs
            .iter()
            .find(|r| r.text == "bold" && r.bold)
            .expect("bold cell run");
        assert_eq!(bold.style, Style::TableCell);
        assert_eq!(
            bold.table_cell,
            Some(TableCellRef {
                table: 0,
                row: 1,
                column: 0,
                header: false,
                alignment: CellAlignment::Left,
            })
        );
        let code = seg
            .runs
            .iter()
            .find(|r| r.text == "code" && r.style == Style::InlineCode)
            .expect("inline code cell run");
        assert!(code.table_cell.is_some());
        let link = seg
            .runs
            .iter()
            .find(|r| r.text == "docs")
            .expect("link cell run");
        assert_eq!(link.link.as_deref(), Some("https://example.com/docs"));
        let header = seg
            .runs
            .iter()
            .find(|r| r.text == "Name")
            .expect("header run");
        assert_eq!(header.style, Style::TableHeader);
        // Kinds resolve from the first run of each cell.
        let code_cell = table.rows[1][0];
        assert_eq!(code_cell.fg, CellFg::Text);
        assert_eq!(code_cell.bg, CellBg::None);
        let inline_first =
            render_message(&msg(Role::Assistant, "| `only` |\n| --- |\n| x |\n"), false);
        assert_eq!(inline_first.tables[0].rows[0][0].fg, CellFg::InlineCode);
        assert_eq!(inline_first.tables[0].rows[0][0].bg, CellBg::InlineCode);
    }

    #[test]
    fn gfm_table_default_alignment_and_missing_cells() {
        let text = "| a | b |\n| --- | --- |\n| only |\n| 1 | 2 | 3 |\n";
        let seg = render_message(&msg(Role::Assistant, text), false);
        let table = &seg.tables[0];
        assert_eq!(
            table.alignments,
            vec![CellAlignment::Left, CellAlignment::Left]
        );
        assert_eq!(table.rows.len(), 3);
        assert!(table.rows.iter().all(|row| row.len() == 2));
        // Missing cell padded with a measurable placeholder.
        assert_eq!(cell_text(&seg, 0, 1, 1), " ");
        // Extra cell truncated away.
        assert_eq!(cell_text(&seg, 0, 2, 1), "2");
        assert!(!seg.plain.contains("3\n"));
    }

    #[test]
    fn gfm_table_empty_cells_get_placeholders() {
        let seg = render_message(
            &msg(Role::Assistant, "| a | b |\n| --- | --- |\n|  | x |\n"),
            false,
        );
        assert_eq!(cell_text(&seg, 0, 1, 0), " ");
        assert_eq!(cell_text(&seg, 0, 1, 1), "x");
        for cell in seg.tables[0].rows.iter().flatten() {
            assert!(cell.len > 0, "cell {:?} must be measurable", cell);
        }
    }

    #[test]
    fn gfm_tables_between_paragraphs_and_multiple_tables() {
        let text = "Before\n\n| a |\n| --- |\n| 1 |\n\nMiddle\n\n| b |\n| --- |\n| 2 |\n\nAfter\n";
        let seg = render_message(&msg(Role::Assistant, text), false);
        assert_eq!(seg.tables.len(), 2);
        assert!(seg.plain.contains("Before\n\n"));
        assert!(seg.plain.contains("Middle"));
        assert!(seg.plain.contains("After"));
        assert_eq!(cell_text(&seg, 0, 1, 0), "1");
        assert_eq!(cell_text(&seg, 1, 1, 0), "2");
        let second = seg
            .runs
            .iter()
            .find(|r| r.table_cell.is_some_and(|c| c.table == 1))
            .expect("second table run");
        assert_eq!(second.table_cell.expect("ref").table, 1);
    }

    #[test]
    fn incomplete_table_syntax_stays_a_paragraph() {
        let seg = render_message(
            &msg(Role::Assistant, "| a | b |\nno delimiter here\n"),
            false,
        );
        assert!(seg.tables.is_empty(), "plain={:?}", seg.plain);
    }

    #[test]
    fn utf16_slice_handles_cjk_emoji_and_edges() {
        let s = "a漢🙂b";
        assert_eq!(utf16_slice(s, 0, 5), Some(s));
        assert_eq!(utf16_slice(s, 1, 1), Some("漢"));
        assert_eq!(utf16_slice(s, 2, 2), Some("🙂"));
        assert_eq!(utf16_slice(s, 4, 1), Some("b"));
        assert_eq!(utf16_slice(s, 5, 0), Some(""));
        assert_eq!(utf16_slice(s, 2, 1), None); // splits surrogate pair
        assert_eq!(utf16_slice(s, 4, 2), None); // out of bounds
        assert_eq!(utf16_slice(s, 99, 0), None);
    }

    #[test]
    fn table_text_pairs_meet_aa_in_both_palettes() {
        use kcode_composer::Palette;
        assert!((contrast_ratio(0x000000, 0xffffff) - 21.0).abs() < 0.01);
        for palette in [Palette::new(false), Palette::new(true)] {
            // Body text on paper; header text on the header tint.
            assert!(
                contrast_ratio(palette.navy, palette.paper) >= 4.5,
                "body dark={}",
                palette.dark
            );
            assert!(
                contrast_ratio(palette.navy, palette.indigo_tint) >= 4.5,
                "header dark={}",
                palette.dark
            );
            // Link and inline-code pairs used inside cells.
            assert!(contrast_ratio(palette.indigo, palette.paper) >= 4.5);
            assert!(contrast_ratio(palette.inline_text, palette.inline_bg) >= 4.5);
        }
    }
}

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
//!   tables, task-list markers, emphasis/strong/strikethrough, and
//!   links are supported via pulldown-cmark.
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
use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};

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
}

impl RenderedSegment {
    /// Length of [`Self::plain`] in UTF-16 code units (NSString units).
    pub fn utf16_len(&self) -> usize {
        utf16_len(&self.plain)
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

const SEPARATOR: &str = "\n\n";

struct Builder {
    runs: Vec<Run>,
    codes: Vec<String>,
    /// Runs accumulated for the block currently being built.
    buf: Vec<Run>,
    /// True when `buf` starts with a list-item prefix run that block
    /// trimming must preserve.
    buf_has_list_prefix: bool,
}

impl Builder {
    fn new() -> Self {
        Self {
            runs: Vec::new(),
            codes: Vec::new(),
            buf: Vec::new(),
            buf_has_list_prefix: false,
        }
    }

    fn push_buf(&mut self, run: Run) {
        if !run.text.is_empty() {
            self.buf.push(run);
        }
    }

    fn push_run(&mut self, run: Run) {
        if !run.text.is_empty() {
            self.runs.push(run);
        }
    }

    /// End the current block buffer: trim its outer whitespace and
    /// append it to the segment, preceded by a blank-line separator
    /// unless it is the first block.
    fn flush_block(&mut self) {
        let mut buf = std::mem::take(&mut self.buf);
        let protect_prefix = self.buf_has_list_prefix;
        self.buf_has_list_prefix = false;
        trim_block(&mut buf, protect_prefix);
        if buf.is_empty() {
            return;
        }
        if !self.runs.is_empty() {
            self.push_run(Run::plain(SEPARATOR, Style::Body));
        }
        self.runs.extend(buf);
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
        }
    }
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
    let mut in_table_row = false;
    let mut table_cell_count = 0usize;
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
                Tag::TableRow => {
                    b.flush_block();
                    in_table_row = true;
                    table_cell_count = 0;
                }
                Tag::TableCell if in_table_row => {
                    if table_cell_count > 0 {
                        b.push_buf(Run::plain(" | ", Style::Body));
                    }
                    table_cell_count += 1;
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
                TagEnd::TableRow => {
                    b.flush_block();
                    in_table_row = false;
                }
                _ => {}
            },
            Event::Text(text) => {
                if in_code {
                    code_buf.push_str(&text);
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
                b.push_buf(run);
            }
            Event::SoftBreak => {
                if in_code {
                    code_buf.push('\n');
                } else {
                    let run = text_run!(" ".to_string());
                    b.push_buf(run);
                }
            }
            Event::HardBreak => {
                if in_code {
                    code_buf.push('\n');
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
                b.push_buf(Run::plain(marker, Style::List));
            }
            Event::FootnoteReference(name) => {
                let run = text_run!(format!("[{name}]"));
                b.push_buf(run);
            }
            // Raw HTML is never interpreted: tags are dropped, their
            // inner text arrives as ordinary Text events.
            Event::Html(_) | Event::InlineHtml(_) => {}
            // Math source (options off, so rare): keep it readable
            // as plain styled text rather than dropping it.
            Event::InlineMath(text) | Event::DisplayMath(text) => {
                let run = text_run!(text.to_string());
                b.push_buf(run);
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
}

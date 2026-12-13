//! Markdown flattening for the virtualized chat timeline.
//!
//! A message is parsed once with pulldown-cmark into blocks (paragraph,
//! heading, quote, list item, fenced code). Each block becomes one or more
//! fixed-height line rows, word-wrapped to a character budget derived from
//! the viewport width. Inline markup (emphasis, links, inline code) is
//! reduced to its text; this spike does not render rich inline styles.

use pulldown_cmark::{CodeBlockKind, Event, Parser, Tag, TagEnd};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LineKind {
    Meta,
    Body,
    Heading,
    Quote,
    List,
    Code,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FlatLine {
    pub kind: LineKind,
    pub text: String,
}

/// Word-wrap `text` to lines of at most `max_chars` characters.
/// Words longer than the budget are hard-split. Empty input yields no lines.
pub fn wrap_text(text: &str, max_chars: usize) -> Vec<String> {
    let max_chars = max_chars.max(1);
    let mut out: Vec<String> = Vec::new();
    for paragraph in text.split('\n') {
        let paragraph = paragraph.trim();
        if paragraph.is_empty() {
            continue;
        }
        let mut line = String::new();
        for word in paragraph.split_whitespace() {
            // Hard-split a single word that can never fit the budget.
            let mut rest = word;
            while rest.chars().count() > max_chars {
                if !line.is_empty() {
                    out.push(std::mem::take(&mut line));
                }
                let cut: usize = rest
                    .char_indices()
                    .nth(max_chars)
                    .map(|(i, _)| i)
                    .unwrap_or(rest.len());
                out.push(rest[..cut].to_string());
                rest = &rest[cut..];
            }
            if rest.is_empty() {
                continue;
            }
            if line.is_empty() {
                line.push_str(rest);
            } else if line.chars().count() + 1 + rest.chars().count() <= max_chars {
                line.push(' ');
                line.push_str(rest);
            } else {
                out.push(std::mem::take(&mut line));
                line.push_str(rest);
            }
        }
        if !line.is_empty() {
            out.push(line);
        }
    }
    out
}

fn hard_wrap_line(line: &str, max_chars: usize, out: &mut Vec<String>) {
    let max_chars = max_chars.max(1);
    if line.is_empty() {
        out.push(String::new());
        return;
    }
    let mut rest = line;
    while rest.chars().count() > max_chars {
        let cut: usize = rest
            .char_indices()
            .nth(max_chars)
            .map(|(i, _)| i)
            .unwrap_or(rest.len());
        out.push(rest[..cut].to_string());
        rest = &rest[cut..];
    }
    out.push(rest.to_string());
}

/// Flatten one assistant/user message body to line rows at `wrap_chars`.
pub fn flatten_markdown(text: &str, wrap_chars: usize) -> Vec<FlatLine> {
    let mut lines: Vec<FlatLine> = Vec::new();
    let mut buf = String::new();
    let mut buf_kind: Option<LineKind> = None;
    let mut in_code = false;
    let mut code_buf = String::new();

    fn flush(lines: &mut Vec<FlatLine>, buf: &mut String, kind: Option<LineKind>, wrap: usize) {
        let Some(kind) = kind else { return };
        if buf.trim().is_empty() {
            buf.clear();
            return;
        }
        for wrapped in wrap_text(buf, wrap) {
            lines.push(FlatLine {
                kind,
                text: wrapped,
            });
        }
        buf.clear();
    }

    for event in Parser::new(text) {
        match event {
            Event::Start(tag) => match tag {
                Tag::Paragraph => {
                    flush(&mut lines, &mut buf, buf_kind.take(), wrap_chars);
                    buf_kind = Some(LineKind::Body);
                }
                Tag::Heading { .. } => {
                    flush(&mut lines, &mut buf, buf_kind.take(), wrap_chars);
                    buf_kind = Some(LineKind::Heading);
                }
                Tag::BlockQuote(_) => {
                    flush(&mut lines, &mut buf, buf_kind.take(), wrap_chars);
                    buf_kind = Some(LineKind::Quote);
                }
                Tag::Item => {
                    flush(&mut lines, &mut buf, buf_kind.take(), wrap_chars);
                    buf_kind = Some(LineKind::List);
                    buf.push_str("- ");
                }
                Tag::CodeBlock(CodeBlockKind::Fenced(_)) | Tag::CodeBlock(CodeBlockKind::Indented) => {
                    flush(&mut lines, &mut buf, buf_kind.take(), wrap_chars);
                    in_code = true;
                    code_buf.clear();
                }
                _ => {}
            },
            Event::End(tag) => match tag {
                TagEnd::Paragraph
                | TagEnd::Heading(_)
                | TagEnd::BlockQuote(_)
                | TagEnd::Item
                | TagEnd::List(_) => {
                    flush(&mut lines, &mut buf, buf_kind.take(), wrap_chars);
                }
                TagEnd::CodeBlock => {
                    in_code = false;
                    let mut code_lines: Vec<String> = Vec::new();
                    for raw in code_buf.lines() {
                        hard_wrap_line(raw, wrap_chars, &mut code_lines);
                    }
                    if code_lines.is_empty() {
                        code_lines.push(String::new());
                    }
                    for text in code_lines {
                        lines.push(FlatLine {
                            kind: LineKind::Code,
                            text,
                        });
                    }
                    code_buf.clear();
                }
                _ => {}
            },
            Event::Text(t) => {
                if in_code {
                    code_buf.push_str(&t);
                } else {
                    if buf_kind.is_none() {
                        buf_kind = Some(LineKind::Body);
                    }
                    buf.push_str(&t);
                }
            }
            Event::Code(t) => {
                if buf_kind.is_none() {
                    buf_kind = Some(LineKind::Body);
                }
                buf.push_str(&t);
            }
            Event::SoftBreak | Event::HardBreak => {
                if in_code {
                    code_buf.push('\n');
                } else {
                    buf.push(' ');
                }
            }
            _ => {}
        }
    }
    flush(&mut lines, &mut buf, buf_kind.take(), wrap_chars);
    if in_code && !code_buf.is_empty() {
        // Unterminated fence (streaming): emit what we have.
        for raw in code_buf.lines() {
            let mut wrapped: Vec<String> = Vec::new();
            hard_wrap_line(raw, wrap_chars, &mut wrapped);
            for text in wrapped {
                lines.push(FlatLine {
                    kind: LineKind::Code,
                    text,
                });
            }
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(lines: &[FlatLine]) -> Vec<&str> {
        lines.iter().map(|l| l.text.as_str()).collect()
    }

    #[test]
    fn wraps_paragraph_by_words() {
        let out = wrap_text("one two three four five", 11);
        assert_eq!(out, vec!["one two", "three four", "five"]);
    }

    #[test]
    fn hard_splits_long_word() {
        let out = wrap_text("abcdefghij", 4);
        assert_eq!(out, vec!["abcd", "efgh", "ij"]);
    }

    #[test]
    fn markdown_blocks_flatten() {
        let md = "# Title\n\nHello **bold** world.\n\n```rust\nfn main() {}\nlet x = 1;\n```\n\n- first\n- second\n";
        let lines = flatten_markdown(md, 80);
        assert_eq!(lines[0].kind, LineKind::Heading);
        assert_eq!(lines[0].text, "Title");
        assert!(texts(&lines).contains(&"Hello bold world."));
        let code: Vec<&FlatLine> = lines.iter().filter(|l| l.kind == LineKind::Code).collect();
        assert_eq!(code.len(), 2);
        assert_eq!(code[0].text, "fn main() {}");
        let list: Vec<&str> = lines
            .iter()
            .filter(|l| l.kind == LineKind::List)
            .map(|l| l.text.as_str())
            .collect();
        assert_eq!(list, vec!["- first", "- second"]);
    }

    #[test]
    fn unterminated_fence_still_emits_code_while_streaming() {
        let lines = flatten_markdown("```rust\nlet x = 1;\nlet y", 80);
        assert!(lines.iter().any(|l| l.kind == LineKind::Code && l.text == "let x = 1;"));
    }

    #[test]
    fn empty_and_blank_input_yield_no_lines() {
        assert!(flatten_markdown("", 80).is_empty());
        assert!(flatten_markdown("\n\n  \n", 80).is_empty());
    }
}

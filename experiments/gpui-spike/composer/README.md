# kcode-composer

A multiline macOS chat composer as a GPUI view, backed by a native AppKit
`NSTextView` composited through GPUI 0.3.0's `NativeView`. AppKit owns
selection, copy/paste/cut, undo/redo, dead keys, CJK IME marked text,
right-to-left text, emoji graphemes, and the VoiceOver tree. The crate adds
only the composer key rules and the GPUI event surface.

## Consume it

```toml
[dependencies]
kcode-composer = { path = "../composer" }
```

```rust
use gpui::{Context, Focusable as _};
use kcode_composer::{Composer, ComposerEvent};

let composer = cx.new(|cx| Composer::new(cx));
let subscription = cx.subscribe(&composer, |_, _, event: &ComposerEvent, _| {
    match event {
        ComposerEvent::Send(text) => { /* deliver; composer already cleared */ }
        ComposerEvent::Cancel => { /* e.g. close or blur; draft is kept */ }
    }
});
// Focus it through the entity:
// window.focus(&composer.read(cx).focus_handle(cx), cx);
```

No key bindings are needed for the composer. While it is focused AppKit
receives keys first; keys AppKit does not use still reach GPUI bindings.
The composer is transparent and borderless: wrap it in a styled container.
Height grows from one line to six, then the native text view scrolls.

## Key contract

| Key                                    | Effect                                                         |
| -------------------------------------- | -------------------------------------------------------------- |
| Return / keypad Enter                  | `Send(draft)`, then clear. All-whitespace drafts send nothing. |
| Shift+Return                           | Newline (AppKit default).                                      |
| Escape                                 | `Cancel`. Draft kept; call `clear()` to discard.               |
| Return while IME marked text is active | Confirms the composition; no send.                             |
| Escape while IME marked text is active | Cancels the composition; no `Cancel`.                          |

`Send` carries the draft exactly as typed, with line endings normalized to
`\n` and NUL bytes dropped. `Composer::text`, `set_text`, and `clear` are
the rest of the surface.

## Build and test

From this directory, with the pinned toolchain (`rust-toolchain.toml`,
Rust 1.100.0):

```sh
export CARGO_TARGET_DIR=$PWD/../native/target
export CARGO_PROFILE_DEV_DEBUG=0
cargo build
cargo test
cargo clippy --all-targets
```

Unit tests cover the pure key/text rules in `src/text.rs`. The AppKit
glue in `src/native.rs` compiles and links but is exercised only in a real
window: headless GPUI test apps take the read-only fallback path, and
non-macOS builds always use it.

## Licenses

This crate is Apache-2.0. It depends on `gpui = "=0.3.0"` with default
features off, plus `futures` (channel) and, on macOS, `objc2` /
`objc2-core-foundation`. The resolved macOS dependency tree (233 crates)
contains only MIT, Apache-2.0, BSD, Zlib, 0BSD, BSL-1.0 (dual-licensed
with Apache-2.0), Unlicense-or-MIT duals, and Unicode-3.0 licenses. No
GPL, AGPL, or MPL code is in the tree; `gpui_platform` is not used.

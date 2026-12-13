//! KCode GPUI macOS spike (native crate).
//!
//! Pure model/markdown/benchmark math lives in `model`, `markdown`, and
//! `bench`; `live` bridges the sibling `kcode-rpc` crate into GPUI; `view`
//! is the window. `main.rs` is the binary entry point.

pub mod bench;
pub mod keyinject;
pub mod live;
pub mod markdown;
pub mod model;
pub mod view;

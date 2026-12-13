//! Gate 5 sandbox binary: real WKWebView, nonpersistent store, opaque
//! origin (loadHTMLString with nil baseURL), with the window boundary
//! enforced by the host, not by page consent: the navigation delegate
//! allows exactly the armed initial inline load and cancels every later
//! main-frame, subframe, new-window, form, and download navigation; a
//! host-injected CSP meta denies all but the trusted fixture's inline
//! script/style; WK preferences/webpage preferences restrict scripted
//! windows, fullscreen, media, and network upgrades; a content rule list
//! blocks network-scheme subresource loads; and no script message handler
//! (privileged bridge) is registered. Automated denied-navigation, popup,
//! form/theme/click/size/focus/storage probes, a second-window isolation
//! check, and a 100x open/close loop print one JSON report.
//!
//! Scope: this proves the boundary for the host-owned trusted fixture
//! only. It does not show that arbitrary HTML is safe to render in a
//! top-level WKWebView (see the crate README limitations).
//!
//! This binary never reads `SPIKE_GRANT` (or any credential), never touches
//! an existing browser profile, and makes no network requests: the fixture
//! loads from a string with no base URL.

const FIXTURE: &str = include_str!("../../fixtures/html_render_fixture.html");

fn main() {
    let code = kcode_browser_spike::sandbox::run(FIXTURE);
    std::process::exit(code);
}

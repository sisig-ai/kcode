//! Native macOS chrome: the main menu bar and the global keyboard
//! commands behind it.
//!
//! [`install`] is called once at app startup, before the first window.
//! It binds the standard shortcuts, installs four menus (app, File,
//! Edit, Window), and registers the handlers for everything except
//! New Thread:
//!
//! | Menu | Item | Shortcut | Handler |
//! |---|---|---|---|
//! | KCode GPUI | About KCode GPUI | — | AppKit standard About panel |
//! | KCode GPUI | Hide KCode GPUI | Cmd-H | `App::hide` |
//! | KCode GPUI | Quit KCode GPUI | Cmd-Q | `App::quit` |
//! | File | New Thread | Cmd-N | the root view (see below) |
//! | File | Close Window | Cmd-W | removes the active window |
//! | Edit | Undo / Redo | Cmd-Z / Shift-Cmd-Z | responder chain |
//! | Edit | Cut / Copy / Paste / Select All | Cmd-X/C/V/A | responder chain |
//! | Window | Minimize | Cmd-M | `Window::minimize_window` |
//! | Window | Zoom | — | `Window::zoom_window` |
//! | Window | Enter Full Screen | Ctrl-Cmd-F | `Window::toggle_fullscreen` |
//!
//! New Thread is deliberately not handled here: only the root view knows
//! the projects and which one is selected. The root listens for
//! [`NewThread`] on an ancestor of its focused elements, so both the
//! menu item and Cmd-N reach it through normal GPUI action dispatch.
//! Menu validation follows the same path: the item is enabled exactly
//! when a focused element (or an ancestor) handles the action.
//!
//! Edit commands go through the AppKit responder chain so native text
//! works everywhere it exists, including the composer's `NSTextView`
//! and secure text fields (whose field editor is an `NSTextView`).
//! Cut, Copy, Paste, and Select All menu items carry an `OsAction`, so
//! AppKit sends `cut:`/`copy:`/`paste:`/`selectAll:` to the first
//! responder first; only when no native responder claims the action
//! does GPUI dispatch the matching action from here, which lets
//! GPUI-native selectable text (the transcript) handle Copy itself.
//! Undo and Redo have no AppKit selector path in GPUI's menu layer, and
//! a text view does not implement `undo:` itself, so their handler here
//! runs the undo manager of the first responder when it is a native
//! text view or field. Keyboard equivalents take
//! the same fallback: GPUI offers the key before the native view, the
//! focused element's handlers run first, and this handler performs the
//! edit on the native text responder when there is one. When neither a
//! native responder nor an element handler exists the edit is a no-op,
//! which matches AppKit's behaviour for a disabled menu item. GPUI text
//! inputs that want Undo/Redo/Copy from the keyboard should handle
//! these action types on their element; these globals are the fallback.

use gpui::{actions, App, KeyBinding, Menu, MenuItem, OsAction, Window};
use std::sync::atomic::{AtomicBool, Ordering};

actions!(
    chrome,
    [
        /// Cmd-N / File > New Thread. Handled by the root view, not here.
        NewThread,
        /// Cmd-Q / app menu Quit.
        QuitApp,
        /// Cmd-H / app menu Hide.
        HideApp,
        /// App menu About.
        AboutApp,
        /// Cmd-W / File > Close Window.
        CloseWindow,
        /// Cmd-M / Window > Minimize.
        MinimizeWindow,
        /// Window > Zoom. No default shortcut, matching macOS.
        ZoomWindow,
        /// Ctrl-Cmd-F / Window > Enter Full Screen.
        ToggleFullscreen,
        /// Cmd-X / Edit > Cut.
        Cut,
        /// Cmd-C / Edit > Copy.
        Copy,
        /// Cmd-V / Edit > Paste.
        Paste,
        /// Cmd-A / Edit > Select All.
        SelectAll,
        /// Cmd-Z / Edit > Undo.
        Undo,
        /// Shift-Cmd-Z / Edit > Redo.
        Redo,
    ]
);

/// Every chrome action that can carry a menu item or a binding. Kept as
/// data so the binding table below is testable without an `App`.
/// `AboutApp` and `ZoomWindow` never appear in the table (no default
/// shortcut); they exist so the mapping in `key_bindings` stays total.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
enum ChromeAction {
    NewThread,
    QuitApp,
    HideApp,
    AboutApp,
    CloseWindow,
    MinimizeWindow,
    ZoomWindow,
    ToggleFullscreen,
    Cut,
    Copy,
    Paste,
    SelectAll,
    Undo,
    Redo,
}

/// Default shortcuts. Zoom has none on macOS, so it is absent here; its
/// menu item consequently shows no key equivalent, which is correct.
const BINDINGS: &[(ChromeAction, &str)] = &[
    (ChromeAction::QuitApp, "cmd-q"),
    (ChromeAction::HideApp, "cmd-h"),
    (ChromeAction::NewThread, "cmd-n"),
    (ChromeAction::CloseWindow, "cmd-w"),
    (ChromeAction::Cut, "cmd-x"),
    (ChromeAction::Copy, "cmd-c"),
    (ChromeAction::Paste, "cmd-v"),
    (ChromeAction::SelectAll, "cmd-a"),
    (ChromeAction::Undo, "cmd-z"),
    (ChromeAction::Redo, "cmd-shift-z"),
    (ChromeAction::MinimizeWindow, "cmd-m"),
    (ChromeAction::ToggleFullscreen, "ctrl-cmd-f"),
];

/// An Edit-menu operation forwarded to the AppKit responder chain.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EditOp {
    Cut,
    Copy,
    Paste,
    SelectAll,
    Undo,
    Redo,
}

static INSTALLED: AtomicBool = AtomicBool::new(false);

/// Install the native menus, key bindings, and global handlers.
///
/// Call once at app startup. A second call is a no-op: duplicate global
/// Undo/Redo handlers would apply the edit twice.
pub fn install(cx: &mut App) {
    if INSTALLED.swap(true, Ordering::SeqCst) {
        return;
    }
    // Bindings first: the macOS platform snapshots the keymap when the
    // menus are built, and derives each item's key equivalent from it.
    cx.bind_keys(key_bindings());
    cx.set_menus(menus());

    cx.on_action(|_: &QuitApp, cx: &mut App| cx.quit());
    cx.on_action(|_: &HideApp, cx: &mut App| cx.hide());
    cx.on_action(|_: &AboutApp, _cx: &mut App| show_about());
    cx.on_action(|_: &CloseWindow, cx: &mut App| {
        with_active_window(cx, |window| window.remove_window());
    });
    cx.on_action(|_: &MinimizeWindow, cx: &mut App| {
        with_active_window(cx, |window| window.minimize_window());
    });
    cx.on_action(|_: &ZoomWindow, cx: &mut App| {
        with_active_window(cx, |window| window.zoom_window());
    });
    cx.on_action(|_: &ToggleFullscreen, cx: &mut App| {
        with_active_window(cx, |window| window.toggle_fullscreen());
    });
    cx.on_action(|_: &Cut, _cx: &mut App| perform_edit(EditOp::Cut));
    cx.on_action(|_: &Copy, _cx: &mut App| perform_edit(EditOp::Copy));
    cx.on_action(|_: &Paste, _cx: &mut App| perform_edit(EditOp::Paste));
    cx.on_action(|_: &SelectAll, _cx: &mut App| perform_edit(EditOp::SelectAll));
    cx.on_action(|_: &Undo, _cx: &mut App| perform_edit(EditOp::Undo));
    cx.on_action(|_: &Redo, _cx: &mut App| perform_edit(EditOp::Redo));
    // NewThread intentionally has no handler here. The root view listens
    // for it on an ancestor of the focused elements.
}

/// The key bindings from [`BINDINGS`]. Constructing them parses every
/// keystroke, so a malformed entry panics here rather than at dispatch.
fn key_bindings() -> Vec<KeyBinding> {
    BINDINGS
        .iter()
        .filter_map(|(action, keystroke)| match action {
            ChromeAction::NewThread => Some(KeyBinding::new(keystroke, NewThread, None)),
            ChromeAction::QuitApp => Some(KeyBinding::new(keystroke, QuitApp, None)),
            ChromeAction::HideApp => Some(KeyBinding::new(keystroke, HideApp, None)),
            ChromeAction::AboutApp => None,
            ChromeAction::CloseWindow => Some(KeyBinding::new(keystroke, CloseWindow, None)),
            ChromeAction::MinimizeWindow => Some(KeyBinding::new(keystroke, MinimizeWindow, None)),
            ChromeAction::ZoomWindow => None,
            ChromeAction::ToggleFullscreen => {
                Some(KeyBinding::new(keystroke, ToggleFullscreen, None))
            }
            ChromeAction::Cut => Some(KeyBinding::new(keystroke, Cut, None)),
            ChromeAction::Copy => Some(KeyBinding::new(keystroke, Copy, None)),
            ChromeAction::Paste => Some(KeyBinding::new(keystroke, Paste, None)),
            ChromeAction::SelectAll => Some(KeyBinding::new(keystroke, SelectAll, None)),
            ChromeAction::Undo => Some(KeyBinding::new(keystroke, Undo, None)),
            ChromeAction::Redo => Some(KeyBinding::new(keystroke, Redo, None)),
        })
        .collect()
}

/// The four application menus, in order.
fn menus() -> Vec<Menu> {
    vec![
        Menu::new("KCode GPUI").items([
            MenuItem::action("About KCode GPUI", AboutApp),
            MenuItem::separator(),
            MenuItem::action("Hide KCode GPUI", HideApp),
            MenuItem::action("Quit KCode GPUI", QuitApp),
        ]),
        Menu::new("File").items([
            MenuItem::action("New Thread", NewThread),
            MenuItem::action("Close Window", CloseWindow),
        ]),
        Menu::new("Edit").items([
            MenuItem::os_action("Undo", Undo, OsAction::Undo),
            MenuItem::os_action("Redo", Redo, OsAction::Redo),
            MenuItem::separator(),
            MenuItem::os_action("Cut", Cut, OsAction::Cut),
            MenuItem::os_action("Copy", Copy, OsAction::Copy),
            MenuItem::os_action("Paste", Paste, OsAction::Paste),
            MenuItem::os_action("Select All", SelectAll, OsAction::SelectAll),
        ]),
        Menu::new("Window").items([
            MenuItem::action("Minimize", MinimizeWindow),
            MenuItem::action("Zoom", ZoomWindow),
            MenuItem::action("Enter Full Screen", ToggleFullscreen),
        ]),
    ]
}

/// Run `f` against the active window, if there is one.
fn with_active_window(cx: &mut App, f: impl FnOnce(&mut Window)) {
    if let Some(handle) = cx.active_window() {
        let _ = handle.update(cx, |_, window, _| f(window));
    }
}

/// Show AppKit's standard About panel for this app.
fn show_about() {
    #[cfg(target_os = "macos")]
    {
        use objc2::{class, msg_send, runtime::AnyObject};
        // SAFETY: plain AppKit calls on the main thread during action
        // dispatch; a null sender is the documented argument.
        unsafe {
            let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            if !app.is_null() {
                let nil: *mut AnyObject = std::ptr::null_mut();
                let _: () = msg_send![app, orderFrontStandardAboutPanel: nil];
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        // No native About panel off macOS; the menu is macOS-only chrome.
    }
}

/// Perform an Edit operation on the native text responder, if the key
/// window's first responder is one (a text view, text field, or secure
/// text field — the last edits through an `NSTextView` field editor).
/// With a GPUI first responder this is a no-op: element handlers for
/// these actions have already run by the time this fallback runs.
fn perform_edit(op: EditOp) {
    #[cfg(target_os = "macos")]
    {
        use objc2::{class, msg_send, runtime::AnyObject};
        // SAFETY: plain AppKit calls on the main thread during action
        // dispatch. Every pointer is checked for null before use, and
        // the edit selectors are sent only to objects verified to be
        // native text views or fields, which implement all of them.
        unsafe {
            let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            if app.is_null() {
                return;
            }
            let window: *mut AnyObject = msg_send![app, keyWindow];
            if window.is_null() {
                return;
            }
            let responder: *mut AnyObject = msg_send![window, firstResponder];
            if responder.is_null() {
                return;
            }
            let is_text_view: bool = msg_send![responder, isKindOfClass: class!(NSTextView)];
            let is_text_field: bool = msg_send![responder, isKindOfClass: class!(NSTextField)];
            if !is_text_view && !is_text_field {
                return;
            }
            let nil: *mut AnyObject = std::ptr::null_mut();
            match op {
                EditOp::Cut => {
                    let _: () = msg_send![responder, cut: nil];
                }
                EditOp::Copy => {
                    let _: () = msg_send![responder, copy: nil];
                }
                EditOp::Paste => {
                    let _: () = msg_send![responder, paste: nil];
                }
                EditOp::SelectAll => {
                    let _: () = msg_send![responder, selectAll: nil];
                }
                EditOp::Undo | EditOp::Redo => {
                    // NSTextView/NSTextField do not implement undo:/redo:;
                    // the undo manager hangs off the responder.
                    let manager: *mut AnyObject = msg_send![responder, undoManager];
                    if !manager.is_null() {
                        if op == EditOp::Undo {
                            let _: () = msg_send![manager, undo];
                        } else {
                            let _: () = msg_send![manager, redo];
                        }
                    }
                }
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = op;
        // No AppKit responder chain off macOS; element handlers own these.
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item_names(menu: &Menu) -> Vec<String> {
        menu.items
            .iter()
            .map(|item| match item {
                MenuItem::Separator => "<sep>".to_string(),
                MenuItem::Action { name, .. } => name.to_string(),
                MenuItem::Submenu(_) => "<submenu>".to_string(),
                MenuItem::SystemMenu(_) => "<system>".to_string(),
            })
            .collect()
    }

    fn os_action_of(menu: &Menu, item_name: &str) -> Option<OsAction> {
        menu.items.iter().find_map(|item| match item {
            MenuItem::Action {
                name, os_action, ..
            } if name.as_ref() == item_name => *os_action,
            _ => None,
        })
    }

    fn action_name_of(menu: &Menu, item_name: &str) -> String {
        menu.items
            .iter()
            .find_map(|item| match item {
                MenuItem::Action { name, action, .. } if name.as_ref() == item_name => {
                    Some(action.name().to_string())
                }
                _ => None,
            })
            .unwrap_or_default()
    }

    #[test]
    fn menus_have_the_expected_shape() {
        let menus = menus();
        let names: Vec<&str> = menus.iter().map(|m| m.name.as_ref()).collect();
        assert_eq!(names, ["KCode GPUI", "File", "Edit", "Window"]);

        assert_eq!(
            item_names(&menus[0]),
            [
                "About KCode GPUI",
                "<sep>",
                "Hide KCode GPUI",
                "Quit KCode GPUI"
            ]
        );
        assert_eq!(item_names(&menus[1]), ["New Thread", "Close Window"]);
        assert_eq!(
            item_names(&menus[2]),
            [
                "Undo",
                "Redo",
                "<sep>",
                "Cut",
                "Copy",
                "Paste",
                "Select All"
            ]
        );
        assert_eq!(
            item_names(&menus[3]),
            ["Minimize", "Zoom", "Enter Full Screen"]
        );
    }

    #[test]
    fn menu_items_dispatch_the_chrome_actions() {
        let menus = menus();
        assert_eq!(
            action_name_of(&menus[0], "Quit KCode GPUI"),
            "chrome::QuitApp"
        );
        assert_eq!(
            action_name_of(&menus[0], "Hide KCode GPUI"),
            "chrome::HideApp"
        );
        assert_eq!(
            action_name_of(&menus[0], "About KCode GPUI"),
            "chrome::AboutApp"
        );
        assert_eq!(action_name_of(&menus[1], "New Thread"), "chrome::NewThread");
        assert_eq!(
            action_name_of(&menus[1], "Close Window"),
            "chrome::CloseWindow"
        );
        assert_eq!(
            action_name_of(&menus[3], "Minimize"),
            "chrome::MinimizeWindow"
        );
        assert_eq!(action_name_of(&menus[3], "Zoom"), "chrome::ZoomWindow");
        assert_eq!(
            action_name_of(&menus[3], "Enter Full Screen"),
            "chrome::ToggleFullscreen"
        );
    }

    #[test]
    fn edit_items_carry_responder_chain_os_actions() {
        let edit = &menus()[2];
        // OsAction has no Debug impl, so match instead of assert_eq.
        assert!(matches!(os_action_of(edit, "Undo"), Some(OsAction::Undo)));
        assert!(matches!(os_action_of(edit, "Redo"), Some(OsAction::Redo)));
        assert!(matches!(os_action_of(edit, "Cut"), Some(OsAction::Cut)));
        assert!(matches!(os_action_of(edit, "Copy"), Some(OsAction::Copy)));
        assert!(matches!(os_action_of(edit, "Paste"), Some(OsAction::Paste)));
        assert!(matches!(
            os_action_of(edit, "Select All"),
            Some(OsAction::SelectAll)
        ));
        // And they dispatch the matching GPUI actions as the fallback
        // when no native responder claims them.
        assert_eq!(action_name_of(edit, "Copy"), "chrome::Copy");
        assert_eq!(action_name_of(edit, "Undo"), "chrome::Undo");
        assert_eq!(action_name_of(edit, "Redo"), "chrome::Redo");
    }

    #[test]
    fn bindings_cover_the_standard_shortcuts() {
        let expected: &[(ChromeAction, &str)] = &[
            (ChromeAction::QuitApp, "cmd-q"),
            (ChromeAction::HideApp, "cmd-h"),
            (ChromeAction::NewThread, "cmd-n"),
            (ChromeAction::CloseWindow, "cmd-w"),
            (ChromeAction::Cut, "cmd-x"),
            (ChromeAction::Copy, "cmd-c"),
            (ChromeAction::Paste, "cmd-v"),
            (ChromeAction::SelectAll, "cmd-a"),
            (ChromeAction::Undo, "cmd-z"),
            (ChromeAction::Redo, "cmd-shift-z"),
            (ChromeAction::MinimizeWindow, "cmd-m"),
            (ChromeAction::ToggleFullscreen, "ctrl-cmd-f"),
        ];
        assert_eq!(BINDINGS, expected);
        // Zoom intentionally has no default shortcut on macOS.
        assert!(!BINDINGS.iter().any(|(a, _)| *a == ChromeAction::ZoomWindow));
        assert!(!BINDINGS.iter().any(|(a, _)| *a == ChromeAction::AboutApp));
    }

    #[test]
    fn key_bindings_parse_and_name_their_actions() {
        // Construction parses every keystroke; a bad entry panics here.
        let bindings = key_bindings();
        assert_eq!(bindings.len(), BINDINGS.len());
        let names: Vec<&str> = bindings.iter().map(|b| b.action().name()).collect();
        for expected in [
            "chrome::QuitApp",
            "chrome::HideApp",
            "chrome::NewThread",
            "chrome::CloseWindow",
            "chrome::Cut",
            "chrome::Copy",
            "chrome::Paste",
            "chrome::SelectAll",
            "chrome::Undo",
            "chrome::Redo",
            "chrome::MinimizeWindow",
            "chrome::ToggleFullscreen",
        ] {
            assert!(names.contains(&expected), "missing binding for {expected}");
        }
        // Every binding is a single keystroke (menu equivalents need it).
        assert!(bindings.iter().all(|b| b.keystrokes().len() == 1));
    }
}

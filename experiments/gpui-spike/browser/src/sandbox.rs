//! Real WKWebView sandbox verification (macOS). See the crate README.

#[cfg(not(target_os = "macos"))]
pub fn run(_fixture: &str) -> i32 {
    println!(
        "{{\"binary\":\"kcode-browser-sandbox\",\"ok\":false,\"stage\":\"unsupported\",\"error\":\"WKWebView sandbox verification requires macOS\"}}"
    );
    2
}

#[cfg(target_os = "macos")]
pub fn run(fixture: &str) -> i32 {
    imp::run(fixture)
}

#[cfg(target_os = "macos")]
mod imp {
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;
    use std::time::{Duration, Instant};

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{
        define_class, msg_send, DefinedClass, MainThreadMarker, MainThreadOnly, Message,
    };
    use objc2_app_kit::{
        NSApplication, NSApplicationActivationPolicy, NSAutoresizingMaskOptions, NSBackingStoreType,
        NSWindow, NSWindowStyleMask,
    };
    use objc2_foundation::{
        NSArray, NSDate, NSDefaultRunLoopMode, NSError, NSRunLoop, NSSize, NSString, NSPoint,
    };
    use objc2_web_kit::{
        WKContentRuleList, WKNavigation, WKNavigationAction, WKNavigationActionPolicy,
        WKNavigationDelegate, WKNavigationType, WKPreferences, WKUIDelegate, WKWebView,
        WKWebViewConfiguration, WKWebpagePreferences, WKWebsiteDataStore, WKWindowFeatures,
    };
    use serde_json::{json, Map, Value};

    // MARK: delegates

    struct NavIvars {
        finished: Cell<u32>,
        failed: Cell<u32>,
        last_error: RefCell<Option<String>>,
        // One-shot allowance for the host's initial inline load. Armed by
        // `load_and_wait` immediately before `loadHTMLString`, consumed by
        // the first main-frame navigation decision (allow or deny), and
        // never re-armed for a given window.
        armed: Cell<bool>,
        policy_allow: Cell<u32>,
        policy_cancel_new_window: Cell<u32>,
        deny_subsequent: Cell<u32>,
        deny_subframe: Cell<u32>,
        deny_form: Cell<u32>,
        deny_download: Cell<u32>,
        deny_unexpected_url: Cell<u32>,
        last_url: RefCell<String>,
        last_nav_type: Cell<isize>,
        last_is_main_frame: RefCell<Option<bool>>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "KcBrowserNavDelegate"]
        #[ivars = NavIvars]
        struct NavDelegate;

        unsafe impl NSObjectProtocol for NavDelegate {}

        #[allow(non_snake_case)]
        unsafe impl WKNavigationDelegate for NavDelegate {
            #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
            unsafe fn webView_decidePolicyForNavigationAction_decisionHandler(
                &self,
                _web_view: &WKWebView,
                navigation_action: &WKNavigationAction,
                decision_handler: &block2::DynBlock<dyn Fn(WKNavigationActionPolicy)>,
            ) {
                // One-shot gate (see `crate::navigation_gate`): the only
                // allowed navigation in this window's lifetime is the
                // host's armed initial inline load (`about:blank`, main
                // frame). Everything else — subsequent main-frame loads,
                // subframes, new windows, form submissions, downloads,
                // unexpected URLs — is cancelled here, before any load.
                let target_is_main = navigation_action
                    .targetFrame()
                    .map(|frame| unsafe { frame.isMainFrame() });
                let nav_type = navigation_action.navigationType();
                let is_form = nav_type == WKNavigationType::FormSubmitted
                    || nav_type == WKNavigationType::FormResubmitted;
                let should_download = navigation_action.shouldPerformDownload();
                let url = navigation_action
                    .request()
                    .URL()
                    .and_then(|u| u.absoluteString())
                    .map(|s| s.to_string())
                    .unwrap_or_default();
                let ivars = self.ivars();
                *ivars.last_url.borrow_mut() = url.clone();
                ivars.last_nav_type.set(nav_type.0);
                *ivars.last_is_main_frame.borrow_mut() = target_is_main;
                let was_armed = ivars.armed.get();
                let gate = crate::navigation_gate(
                    was_armed,
                    target_is_main,
                    is_form,
                    should_download,
                    &url,
                );
                // Fail closed: the first main-frame decision consumes the
                // allowance whether it allows or denies.
                if was_armed && target_is_main == Some(true) {
                    ivars.armed.set(false);
                }
                let policy = match gate {
                    crate::NavigationGate::AllowInitial => {
                        ivars.policy_allow.set(ivars.policy_allow.get() + 1);
                        WKNavigationActionPolicy::Allow
                    }
                    crate::NavigationGate::DenyDownload => {
                        ivars.deny_download.set(ivars.deny_download.get() + 1);
                        WKNavigationActionPolicy::Cancel
                    }
                    crate::NavigationGate::DenyNewWindow => {
                        ivars
                            .policy_cancel_new_window
                            .set(ivars.policy_cancel_new_window.get() + 1);
                        WKNavigationActionPolicy::Cancel
                    }
                    crate::NavigationGate::DenySubframe => {
                        ivars.deny_subframe.set(ivars.deny_subframe.get() + 1);
                        WKNavigationActionPolicy::Cancel
                    }
                    crate::NavigationGate::DenyForm => {
                        ivars.deny_form.set(ivars.deny_form.get() + 1);
                        WKNavigationActionPolicy::Cancel
                    }
                    crate::NavigationGate::DenySubsequent => {
                        ivars.deny_subsequent.set(ivars.deny_subsequent.get() + 1);
                        WKNavigationActionPolicy::Cancel
                    }
                    crate::NavigationGate::DenyUnexpectedUrl => {
                        ivars
                            .deny_unexpected_url
                            .set(ivars.deny_unexpected_url.get() + 1);
                        WKNavigationActionPolicy::Cancel
                    }
                };
                decision_handler.call((policy,));
            }

            #[unsafe(method(webView:didFinishNavigation:))]
            unsafe fn webView_didFinishNavigation(
                &self,
                _web_view: &WKWebView,
                _navigation: Option<&WKNavigation>,
            ) {
                self.ivars().finished.set(self.ivars().finished.get() + 1);
            }

            #[unsafe(method(webView:didFailNavigation:withError:))]
            unsafe fn webView_didFailNavigation_withError(
                &self,
                _web_view: &WKWebView,
                _navigation: Option<&WKNavigation>,
                error: &NSError,
            ) {
                self.ivars().failed.set(self.ivars().failed.get() + 1);
                *self.ivars().last_error.borrow_mut() =
                    Some(error.localizedDescription().to_string());
            }

            #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
            unsafe fn webView_didFailProvisionalNavigation_withError(
                &self,
                _web_view: &WKWebView,
                _navigation: Option<&WKNavigation>,
                error: &NSError,
            ) {
                self.ivars().failed.set(self.ivars().failed.get() + 1);
                *self.ivars().last_error.borrow_mut() =
                    Some(error.localizedDescription().to_string());
            }
        }
    );

    impl NavDelegate {
        fn new(mtm: MainThreadMarker) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(NavIvars {
                finished: Cell::new(0),
                failed: Cell::new(0),
                last_error: RefCell::new(None),
                armed: Cell::new(false),
                policy_allow: Cell::new(0),
                policy_cancel_new_window: Cell::new(0),
                deny_subsequent: Cell::new(0),
                deny_subframe: Cell::new(0),
                deny_form: Cell::new(0),
                deny_download: Cell::new(0),
                deny_unexpected_url: Cell::new(0),
                last_url: RefCell::new(String::new()),
                last_nav_type: Cell::new(0),
                last_is_main_frame: RefCell::new(None),
            });
            unsafe { msg_send![super(this), init] }
        }
        fn finished(&self) -> u32 {
            self.ivars().finished.get()
        }
        fn failed(&self) -> u32 {
            self.ivars().failed.get()
        }
        fn last_error(&self) -> Option<String> {
            self.ivars().last_error.borrow().clone()
        }
        fn policy_allow(&self) -> u32 {
            self.ivars().policy_allow.get()
        }
        fn policy_cancel_new_window(&self) -> u32 {
            self.ivars().policy_cancel_new_window.get()
        }
        fn arm_initial(&self) {
            self.ivars().armed.set(true);
        }
        fn deny_subsequent(&self) -> u32 {
            self.ivars().deny_subsequent.get()
        }
        fn deny_subframe(&self) -> u32 {
            self.ivars().deny_subframe.get()
        }
        fn deny_form(&self) -> u32 {
            self.ivars().deny_form.get()
        }
        fn deny_download(&self) -> u32 {
            self.ivars().deny_download.get()
        }
        fn deny_unexpected_url(&self) -> u32 {
            self.ivars().deny_unexpected_url.get()
        }
        fn last_url(&self) -> String {
            self.ivars().last_url.borrow().clone()
        }
        fn last_nav_type(&self) -> isize {
            self.ivars().last_nav_type.get()
        }
        fn last_is_main_frame(&self) -> Option<bool> {
            *self.ivars().last_is_main_frame.borrow()
        }
    }

    struct UiIvars {
        create_requests: Cell<u32>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "KcBrowserUiDelegate"]
        #[ivars = UiIvars]
        struct UiDelegate;

        unsafe impl NSObjectProtocol for UiDelegate {}

        #[allow(non_snake_case)]
        unsafe impl WKUIDelegate for UiDelegate {
            #[unsafe(method_id(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
            unsafe fn webView_createWebViewWithConfiguration_forNavigationAction_windowFeatures(
                &self,
                _web_view: &WKWebView,
                _configuration: &WKWebViewConfiguration,
                _navigation_action: &WKNavigationAction,
                _window_features: &WKWindowFeatures,
            ) -> Option<Retained<WKWebView>> {
                // Popup refusal: count the request, create nothing.
                self.ivars()
                    .create_requests
                    .set(self.ivars().create_requests.get() + 1);
                None
            }
        }
    );

    impl UiDelegate {
        fn new(mtm: MainThreadMarker) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(UiIvars {
                create_requests: Cell::new(0),
            });
            unsafe { msg_send![super(this), init] }
        }
        fn create_requests(&self) -> u32 {
            self.ivars().create_requests.get()
        }
    }

    // MARK: runloop + js

    fn pump_until(timeout: Duration, mut cond: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if cond() {
                return true;
            }
            if Instant::now() >= deadline {
                return cond();
            }
            let run_loop = NSRunLoop::currentRunLoop();
            let until = NSDate::dateWithTimeIntervalSinceNow(0.02);
            // SAFETY: NSDefaultRunLoopMode is a stable framework constant.
            unsafe { run_loop.runMode_beforeDate(NSDefaultRunLoopMode, &until) };
        }
    }

    #[derive(Debug, Clone)]
    enum JsOutcome {
        Pending,
        Text(String),
        Number(f64),
        Error(String),
    }

    fn evaluate(web_view: &WKWebView, script: &str) -> JsOutcome {
        let outcome = Rc::new(RefCell::new(JsOutcome::Pending));
        let slot = Rc::clone(&outcome);
        let block = RcBlock::new(move |result: *mut AnyObject, error: *mut NSError| {
            if !error.is_null() {
                let err: &NSError = unsafe { &*error };
                *slot.borrow_mut() = JsOutcome::Error(err.localizedDescription().to_string());
                return;
            }
            if result.is_null() {
                *slot.borrow_mut() = JsOutcome::Text(String::new());
                return;
            }
            let value: &AnyObject = unsafe { &*result };
            let retained: Retained<AnyObject> = value.retain();
            let outcome = match retained.downcast::<NSString>() {
                Ok(text) => JsOutcome::Text(text.to_string()),
                Err(any) => match any.downcast::<objc2_foundation::NSNumber>() {
                    Ok(number) => JsOutcome::Number(number.doubleValue()),
                    Err(_) => JsOutcome::Text(String::new()),
                },
            };
            *slot.borrow_mut() = outcome;
        });
        let script_text = NSString::from_str(script);
        unsafe {
            web_view.evaluateJavaScript_completionHandler(&script_text, Some(&block));
        }
        let _ = pump_until(Duration::from_secs(5), || {
            !matches!(&*outcome.borrow(), JsOutcome::Pending)
        });
        let result = outcome.borrow().clone();
        result
    }

    fn evaluate_json(web_view: &WKWebView, script: &str) -> Value {
        match evaluate(web_view, script) {
            JsOutcome::Text(text) => serde_json::from_str(&text).unwrap_or(Value::Null),
            JsOutcome::Number(n) => json!(n),
            JsOutcome::Error(e) => json!({"__error": e}),
            JsOutcome::Pending => json!({"__error": "timeout"}),
        }
    }

    fn probe(web_view: &WKWebView) -> Value {
        evaluate_json(web_view, "window.__probe ? window.__probe() : JSON.stringify({error:'no probe'})")
    }

    // MARK: window/webview lifecycle

    struct BrowserWindow {
        window: Retained<NSWindow>,
        web_view: Retained<WKWebView>,
        nav: Retained<NavDelegate>,
        ui: Retained<UiDelegate>,
        store_is_persistent: bool,
        store_pointer_distinct_from_default: bool,
    }

    /// WK-level network denial layer, independent of the page CSP: a
    /// content rule list that blocks every `http`/`https`/`file`/`ws`/`wss`/
    /// `ftp` subresource load. Compiled once per process (looked up by a
    /// fixed identifier first, so repeat runs reuse it) and shared by all
    /// windows. `None` only if the store or compilation is unavailable;
    /// the run reports that in `content_restrictions` rather than hiding it.
    fn compile_block_list(mtm: MainThreadMarker) -> Option<Retained<WKContentRuleList>> {
        use objc2_web_kit::WKContentRuleListStore;
        let store = unsafe { WKContentRuleListStore::defaultStore(mtm) }?;
        let identifier = NSString::from_str("kcode-gpui-sandbox-block-network-v2");
        let slot: Rc<RefCell<Option<Retained<WKContentRuleList>>>> =
            Rc::new(RefCell::new(None));
        let done = Rc::new(Cell::new(false));
        {
            let slot = Rc::clone(&slot);
            let done = Rc::clone(&done);
            let block = RcBlock::new(move |list: *mut WKContentRuleList, _error: *mut NSError| {
                if !list.is_null() {
                    let raw: &WKContentRuleList = unsafe { &*list };
                    *slot.borrow_mut() = Some(raw.retain());
                }
                done.set(true);
            });
            unsafe {
                store.lookUpContentRuleListForIdentifier_completionHandler(
                    Some(&identifier),
                    Some(&block),
                );
            }
        }
        let _ = pump_until(Duration::from_secs(5), || done.get());
        if slot.borrow().is_none() {
            // One rule per scheme: WebKit's content-blocker regex parser
            // rejects disjunctions such as `(https?|file):`.
            let rules = NSString::from_str(
                r#"[
                  {"trigger":{"url-filter":"^https://"},"action":{"type":"block"}},
                  {"trigger":{"url-filter":"^http://"},"action":{"type":"block"}},
                  {"trigger":{"url-filter":"^file:"},"action":{"type":"block"}},
                  {"trigger":{"url-filter":"^ws://"},"action":{"type":"block"}},
                  {"trigger":{"url-filter":"^wss://"},"action":{"type":"block"}},
                  {"trigger":{"url-filter":"^ftp://"},"action":{"type":"block"}}
                ]"#,
            );
            let slot = Rc::clone(&slot);
            let done_cb = Rc::clone(&done);
            done.set(false);
            let block = RcBlock::new(move |list: *mut WKContentRuleList, _error: *mut NSError| {
                if !list.is_null() {
                    let raw: &WKContentRuleList = unsafe { &*list };
                    *slot.borrow_mut() = Some(raw.retain());
                }
                done_cb.set(true);
            });
            unsafe {
                store.compileContentRuleListForIdentifier_encodedContentRuleList_completionHandler(
                    Some(&identifier),
                    Some(&rules),
                    Some(&block),
                );
            }
            let _ = pump_until(Duration::from_secs(5), || done.get());
        }
        let result = slot.borrow_mut().take();
        result
    }

    fn create_window(
        mtm: MainThreadMarker,
        width: f64,
        height: f64,
        block_list: Option<&WKContentRuleList>,
    ) -> BrowserWindow {
        // SAFETY: all calls are on the main thread with a live mtm.
        let store = unsafe { WKWebsiteDataStore::nonPersistentDataStore(mtm) };
        let default_store = unsafe { WKWebsiteDataStore::defaultDataStore(mtm) };
        let distinct = Retained::as_ptr(&store) != Retained::as_ptr(&default_store);
        let is_persistent = unsafe { store.isPersistent() };

        let configuration = unsafe { WKWebViewConfiguration::new(mtm) };
        unsafe { configuration.setWebsiteDataStore(&store) };

        // WK content restrictions, applied before any load. These are
        // host-side switches on the trusted fixture window, not a claim
        // that rendering arbitrary HTML in a top-level WKWebView is safe:
        // - preferences refuse script-opened windows and element fullscreen;
        // - webpage preferences explicitly allow content JavaScript (the
        //   host-owned fixture is inline-script-driven) and enable
        //   lockdown mode, which disables high-risk web features;
        // - AirPlay media playback and known-host HTTPS upgrades (both
        //   would reach the network) are off;
        // - the user content controller starts empty — no script message
        //   handlers, i.e. no privileged bridge into the page — and the
        //   block list compiled above is its only content rule.
        unsafe {
            let preferences = WKPreferences::new(mtm);
            preferences.setJavaScriptCanOpenWindowsAutomatically(false);
            preferences.setElementFullscreenEnabled(false);
            configuration.setPreferences(&preferences);
            let webpage_preferences = WKWebpagePreferences::new(mtm);
            webpage_preferences.setAllowsContentJavaScript(true);
            webpage_preferences.setLockdownModeEnabled(true);
            configuration.setDefaultWebpagePreferences(Some(&webpage_preferences));
            configuration.setAllowsAirPlayForMediaPlayback(false);
            configuration.setUpgradeKnownHostsToHTTPS(false);
            let content_controller = configuration.userContentController();
            content_controller.removeAllScriptMessageHandlers();
            content_controller.removeAllUserScripts();
            content_controller.removeAllContentRuleLists();
            if let Some(list) = block_list {
                content_controller.addContentRuleList(list);
            }
        }

        let nav = NavDelegate::new(mtm);
        let ui = UiDelegate::new(mtm);

        let frame = objc2_foundation::NSRect::new(
            NSPoint::new(120.0, 120.0),
            NSSize::new(width, height),
        );
        let web_view = unsafe {
            WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm), frame, &configuration)
        };
        unsafe {
            web_view.setNavigationDelegate(Some(
                &ProtocolObject::<dyn WKNavigationDelegate>::from_retained(nav.clone()),
            ));
            web_view.setUIDelegate(Some(
                &ProtocolObject::<dyn WKUIDelegate>::from_retained(ui.clone()),
            ));
        }
        web_view.setAutoresizingMask(
            NSAutoresizingMaskOptions::ViewWidthSizable
                | NSAutoresizingMaskOptions::ViewHeightSizable,
        );

        let window = unsafe {
            NSWindow::initWithContentRect_styleMask_backing_defer(
                NSWindow::alloc(mtm),
                frame,
                NSWindowStyleMask::Borderless,
                NSBackingStoreType::Buffered,
                false,
            )
        };
        window.setContentView(Some(&web_view));
        window.orderFrontRegardless();
        BrowserWindow {
            window,
            web_view,
            nav,
            ui,
            store_is_persistent: is_persistent,
            store_pointer_distinct_from_default: distinct,
        }
    }

    impl BrowserWindow {
        fn load_and_wait(&self, fixture: &str) -> bool {
            // Arm exactly one main-frame `about:blank` navigation — this
            // inline load — then load. The delegate consumes the arm on
            // the first main-frame decision and denies everything after.
            self.nav.arm_initial();
            let html = NSString::from_str(fixture);
            unsafe {
                self.web_view.loadHTMLString_baseURL(&html, None);
            }
            let nav = &self.nav;
            pump_until(Duration::from_secs(10), || nav.finished() > 0 || nav.failed() > 0)
                && self.nav.finished() > 0
        }

        fn close(self) {
            unsafe {
                self.web_view.setNavigationDelegate(None);
                self.web_view.setUIDelegate(None);
            }
            self.window.setContentView(None);
            self.window.close();
        }
    }

    fn window_count(app: &NSApplication) -> usize {
        let windows: Retained<NSArray<NSWindow>> = app.windows();
        windows.count()
    }

    // MARK: verification

    struct Report {
        checks: Vec<Value>,
        extra: Map<String, Value>,
    }

    impl Report {
        fn check(&mut self, name: &str, pass: bool, observed: Value) {
            self.checks.push(json!({"name": name, "pass": pass, "observed": observed}));
        }
        fn all_pass(&self) -> bool {
            self.checks.iter().all(|c| c["pass"].as_bool() == Some(true))
        }
    }

    pub fn run(fixture: &str) -> i32 {
        let started = Instant::now();
        let mtm = MainThreadMarker::new().expect("main thread");
        let app = NSApplication::sharedApplication(mtm);
        app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);

        let mut report = Report {
            checks: Vec::new(),
            extra: Map::new(),
        };

        // Host-owned trusted fixture only: inject the restrictive CSP
        // meta before any window loads it. This does not make arbitrary
        // HTML safe — see the crate README limitations.
        let secured_fixture = crate::apply_fixture_csp(fixture);
        let fixture = secured_fixture.as_str();
        let block_list = compile_block_list(mtm);
        let block_list_present = block_list.is_some();

        // ---- detailed single-window probes ----
        let browser = create_window(mtm, 800.0, 600.0, block_list.as_deref());
        let loaded = browser.load_and_wait(fixture);
        report.check(
            "navigation_finished",
            loaded && browser.nav.policy_allow() == 1,
            json!({
                "finished": browser.nav.finished(),
                "failed": browser.nav.failed(),
                "last_error": browser.nav.last_error(),
                "policy_allow": browser.nav.policy_allow(),
                "deny_subsequent": browser.nav.deny_subsequent(),
                "deny_subframe": browser.nav.deny_subframe(),
                "deny_form": browser.nav.deny_form(),
                "deny_download": browser.nav.deny_download(),
                "deny_unexpected_url": browser.nav.deny_unexpected_url(),
                "policy_cancel_new_window": browser.nav.policy_cancel_new_window(),
                "last_url": browser.nav.last_url(),
                "last_nav_type": browser.nav.last_nav_type(),
                "last_is_main_frame": browser.nav.last_is_main_frame(),
            }),
        );
        report.check(
            "nonpersistent_store",
            !browser.store_is_persistent && browser.store_pointer_distinct_from_default,
            json!({
                "is_persistent": browser.store_is_persistent,
                "distinct_from_default_store": browser.store_pointer_distinct_from_default,
                "webview_store_is_persistent": unsafe { browser.web_view.configuration().websiteDataStore().isPersistent() },
            }),
        );

        let initial = probe(&browser.web_view);
        report.check(
            "opaque_origin",
            initial["origin"].as_str() == Some("null"),
            json!({"origin": initial["origin"], "href": initial["href"], "readyState": initial["readyState"]}),
        );
        report.check(
            "storage_unavailable_on_opaque_origin",
            initial["storage"].as_str().map(|s| s.starts_with("throws:")) == Some(true),
            json!({"storage": initial["storage"], "cookie": initial["cookie"]}),
        );
        // WK restrictions + CSP actually in force for this window: read
        // the configuration back, read the injected CSP meta back from
        // the document, and confirm the page world has no script-message
        // bridge (no privileged handlers were registered).
        let (csp_text, bridge) = match (
            evaluate(
                &browser.web_view,
                "var m=document.querySelector('meta[http-equiv=\"Content-Security-Policy\"]'); m ? m.getAttribute('content') : ''",
            ),
            evaluate(
                &browser.web_view,
                "window.webkit && window.webkit.messageHandlers ? Object.keys(window.webkit.messageHandlers).join(',') : 'none'",
            ),
        ) {
            (JsOutcome::Text(csp), JsOutcome::Text(bridge)) => (csp, bridge),
            (other_csp, other_bridge) => (
                format!("{other_csp:?}"),
                format!("{other_bridge:?}"),
            ),
        };
        let configuration = unsafe { browser.web_view.configuration() };
        let (js_can_open_auto, fullscreen, user_scripts) = unsafe {
            let prefs = configuration.preferences();
            (
                prefs.javaScriptCanOpenWindowsAutomatically(),
                prefs.isElementFullscreenEnabled(),
                configuration.userContentController().userScripts().count(),
            )
        };
        let webpage = unsafe { configuration.defaultWebpagePreferences() };
        let (allows_js, lockdown) = unsafe {
            (
                webpage.allowsContentJavaScript(),
                webpage.isLockdownModeEnabled(),
            )
        };
        let (airplay, upgrade_https) = unsafe {
            (
                configuration.allowsAirPlayForMediaPlayback(),
                configuration.upgradeKnownHostsToHTTPS(),
            )
        };
        report.check(
            "content_restrictions",
            csp_text == crate::FIXTURE_CSP
                && (bridge.is_empty() || bridge == "none")
                && user_scripts == 0
                && !js_can_open_auto
                && !fullscreen
                && allows_js
                && lockdown
                && !airplay
                && !upgrade_https
                && block_list_present,
            json!({
                "csp_present": csp_text == crate::FIXTURE_CSP,
                "csp": csp_text,
                "block_list_present": block_list_present,
                "bridge_message_handlers": bridge,
                "user_scripts": user_scripts,
                "javaScriptCanOpenWindowsAutomatically": js_can_open_auto,
                "elementFullscreenEnabled": fullscreen,
                "allowsContentJavaScript": allows_js,
                "lockdownModeEnabled": lockdown,
                "allowsAirPlayForMediaPlayback": airplay,
                "upgradeKnownHostsToHTTPS": upgrade_https,
            }),
        );

        report.check(
            "theme_initial_light",
            initial["backgroundVar"].as_str() == Some("rgb(255, 255, 255)")
                && initial["htmlBackground"].as_str() == Some("rgb(255, 255, 255)"),
            json!({"backgroundVar": initial["backgroundVar"], "htmlBackground": initial["htmlBackground"], "colorScheme": initial["colorScheme"]}),
        );

        // Theme toggle by real in-page click handler.
        evaluate(&browser.web_view, "document.getElementById('theme-btn').click(); 'ok'");
        let dark = probe(&browser.web_view);
        report.check(
            "theme_click_dark",
            dark["backgroundVar"].as_str() == Some("rgb(16, 20, 24)"),
            json!({"backgroundVar": dark["backgroundVar"], "htmlBackground": dark["htmlBackground"], "colorScheme": dark["colorScheme"]}),
        );
        evaluate(&browser.web_view, "document.getElementById('theme-btn').click(); 'ok'");
        // Host-context theme analogue: replace the kcode-theme sheet vars.
        evaluate(
            &browser.web_view,
            "document.getElementById('kcode-theme').textContent=':root{--background:rgb(12, 34, 56);--foreground:rgb(250, 250, 250)}'; 'ok'",
        );
        let hosted = probe(&browser.web_view);
        report.check(
            "theme_host_variables",
            hosted["backgroundVar"].as_str() == Some("rgb(12, 34, 56)"),
            json!({"backgroundVar": hosted["backgroundVar"]}),
        );

        // Click counter.
        evaluate(&browser.web_view, "document.getElementById('count-btn').click(); document.getElementById('count-btn').click(); 'ok'");
        let counted = probe(&browser.web_view);
        report.check(
            "click_counter",
            counted["count"].as_str() == Some("2"),
            json!({"count": counted["count"]}),
        );

        // Focus.
        evaluate(&browser.web_view, "document.getElementById('name').focus(); 'ok'");
        let focused = probe(&browser.web_view);
        report.check(
            "focus",
            focused["activeElement"].as_str() == Some("name"),
            json!({"activeElement": focused["activeElement"]}),
        );

        // Form: type, toggle checkbox, select option (dispatched events).
        evaluate(
            &browser.web_view,
            "var n=document.getElementById('name'); n.value='Ada'; n.dispatchEvent(new Event('input',{bubbles:true})); \
             document.getElementById('agree').click(); \
             var s=document.getElementById('choice'); s.value='b'; s.dispatchEvent(new Event('change',{bubbles:true})); 'ok'",
        );
        let form = probe(&browser.web_view);
        report.check(
            "form_state",
            form["nameValue"].as_str() == Some("Ada")
                && form["agreeChecked"].as_bool() == Some(true)
                && form["choiceValue"].as_str() == Some("b"),
            json!({
                "nameValue": form["nameValue"],
                "agreeChecked": form["agreeChecked"],
                "choiceValue": form["choiceValue"],
                "formState": form["formState"],
            }),
        );

        // Size: measured scroll size, then resize the window and re-measure.
        let sized = probe(&browser.web_view);
        let base_frame = objc2_foundation::NSRect::new(
            NSPoint::new(120.0, 120.0),
            NSSize::new(640.0, 480.0),
        );
        browser.window.setFrame_display(base_frame, true);
        let _ = pump_until(Duration::from_millis(300), || false);
        let resized = probe(&browser.web_view);
        report.check(
            "size_and_resize",
            sized["innerWidth"].as_i64() == Some(800)
                && sized["innerHeight"].as_i64() == Some(600)
                && resized["innerWidth"].as_i64() == Some(640)
                && resized["innerHeight"].as_i64() == Some(480)
                && sized["scrollHeight"].as_i64().unwrap_or(0) > 0,
            json!({
                "at800x600": {"innerWidth": sized["innerWidth"], "innerHeight": sized["innerHeight"], "scrollWidth": sized["scrollWidth"], "scrollHeight": sized["scrollHeight"]},
                "at640x480": {"innerWidth": resized["innerWidth"], "innerHeight": resized["innerHeight"], "scrollWidth": resized["scrollWidth"], "scrollHeight": resized["scrollHeight"]},
            }),
        );

        // Popup refusal: window.open button + target=_blank link.
        let windows_before = window_count(&app);
        evaluate(
            &browser.web_view,
            "document.getElementById('popup-btn').click(); document.getElementById('popup-link').click(); 'ok'",
        );
        let _ = pump_until(Duration::from_millis(500), || false);
        let after_popup = probe(&browser.web_view);
        let windows_after = window_count(&app);
        let refused = browser.ui.create_requests() >= 1
            || browser.nav.policy_cancel_new_window() >= 1
            || after_popup["popupResult"].as_str() == Some("null");
        report.check(
            "popup_refused",
            refused
                && windows_after == windows_before
                && after_popup["title"].as_str() == Some("Gate 5 fixture"),
            json!({
                "ui_create_requests": browser.ui.create_requests(),
                "nav_policy_cancel_new_window": browser.nav.policy_cancel_new_window(),
                "popupResult": after_popup["popupResult"],
                "windows_before": windows_before,
                "windows_after": windows_after,
                "title": after_popup["title"],
            }),
        );

        // Denied navigation: after the one allowed inline load, the page
        // tries a same-frame link click, a script `location` change, a
        // subframe load, and a form submission. The delegate must cancel
        // the main-frame attempts; subframe/form attempts may instead be
        // stopped by the CSP (`frame-src`/`form-action` violations), which
        // is recorded either way. The fixture document must survive
        // untouched: same title, same opaque origin, no new finished
        // main-frame navigation.
        evaluate(
            &browser.web_view,
            "window.__cspViolations = []; \
             document.addEventListener('securitypolicyviolation', function (e) { window.__cspViolations.push(e.violatedDirective); }); \
             'ok'",
        );
        let finished_before = browser.nav.finished();
        let deny_subsequent_before = browser.nav.deny_subsequent();
        let deny_subframe_before = browser.nav.deny_subframe();
        let deny_form_before = browser.nav.deny_form();
        evaluate(
            &browser.web_view,
            "var link = document.getElementById('deny-link'); if (link) link.click(); \
             location.href = 'https://example.com/changed'; \
             var f = document.getElementById('deny-frame'); if (f) f.src = 'https://example.com/subframe-again'; \
             var form = document.getElementById('deny-form'); if (form && form.requestSubmit) form.requestSubmit(); \
             'ok'",
        );
        let _ = pump_until(Duration::from_millis(800), || false);
        let after_deny = probe(&browser.web_view);
        let violations = match evaluate(
            &browser.web_view,
            "window.__cspViolations ? window.__cspViolations.join(',') : ''",
        ) {
            JsOutcome::Text(text) => text,
            other => format!("{other:?}"),
        };
        let violation_list: Vec<&str> = violations.split(',').filter(|v| !v.is_empty()).collect();
        let delta_subsequent = browser.nav.deny_subsequent() - deny_subsequent_before;
        let delta_subframe = browser.nav.deny_subframe() - deny_subframe_before;
        let delta_form = browser.nav.deny_form() - deny_form_before;
        let subframe_denied = delta_subframe >= 1
            || violation_list.contains(&"frame-src")
            || violation_list.contains(&"child-src");
        let form_denied = delta_form >= 1 || violation_list.contains(&"form-action");
        report.check(
            "denied_navigation",
            delta_subsequent >= 1
                && subframe_denied
                && form_denied
                && browser.nav.finished() == finished_before
                && after_deny["title"].as_str() == Some("Gate 5 fixture")
                && after_deny["origin"].as_str() == Some("null"),
            json!({
                "delta_subsequent": delta_subsequent,
                "delta_subframe": delta_subframe,
                "delta_form": delta_form,
                "deny_download": browser.nav.deny_download(),
                "deny_unexpected_url": browser.nav.deny_unexpected_url(),
                "csp_violations": violation_list,
                "finished_before": finished_before,
                "finished_after": browser.nav.finished(),
                "last_url": browser.nav.last_url(),
                "last_nav_type": browser.nav.last_nav_type(),
                "last_is_main_frame": browser.nav.last_is_main_frame(),
                "title": after_deny["title"],
                "origin": after_deny["origin"],
            }),
        );
        browser.close();

        // ---- isolation: a second fresh window inherits nothing ----
        let second = create_window(mtm, 800.0, 600.0, block_list.as_deref());
        let loaded2 = second.load_and_wait(fixture);
        let second_probe = probe(&second.web_view);
        report.check(
            "second_window_isolated",
            loaded2
                && second.nav.policy_allow() == 1
                && !second.store_is_persistent
                && second.store_pointer_distinct_from_default
                && second_probe["origin"].as_str() == Some("null")
                && second_probe["storage"]
                    .as_str()
                    .map(|s| s.starts_with("throws:"))
                    == Some(true)
                && second_probe["cookie"].as_str() == Some(""),
            json!({
                "loaded": loaded2,
                "is_persistent": second.store_is_persistent,
                "distinct_from_default_store": second.store_pointer_distinct_from_default,
                "origin": second_probe["origin"],
                "storage": second_probe["storage"],
                "cookie": second_probe["cookie"],
            }),
        );
        second.close();

        // ---- 100 open/close loop ----
        let loop_started = Instant::now();
        let mut successes = 0u32;
        let mut failures: Vec<Value> = Vec::new();
        let mut max_iter_ms = 0u128;
        for i in 0..100u32 {
            let iter_started = Instant::now();
            let w = create_window(mtm, 640.0, 480.0, block_list.as_deref());
            let ok = w.load_and_wait(fixture);
            let p = if ok { probe(&w.web_view) } else { Value::Null };
            let probe_ok = ok
                && w.nav.policy_allow() == 1
                && p["origin"].as_str() == Some("null")
                && p["readyState"].as_str() == Some("complete");
            if probe_ok {
                successes += 1;
            } else {
                failures.push(json!({
                    "iteration": i,
                    "loaded": ok,
                    "nav_failed": w.nav.failed(),
                    "last_error": w.nav.last_error(),
                    "probe": p,
                }));
            }
            max_iter_ms = max_iter_ms.max(iter_started.elapsed().as_millis());
            w.close();
        }
        let loop_ms = loop_started.elapsed().as_millis();
        report.check(
            "open_close_100",
            successes == 100,
            json!({
                "successes": successes,
                "attempts": 100,
                "total_ms": loop_ms,
                "max_iteration_ms": max_iter_ms,
                "failures": failures,
            }),
        );

        let all_pass = report.all_pass();
        let mut result = Map::new();
        result.insert("binary".to_string(), json!("kcode-browser-sandbox"));
        result.insert("ok".to_string(), json!(all_pass));
        result.insert("elapsed_ms".to_string(), json!(started.elapsed().as_millis()));
        result.insert("checks".to_string(), Value::Array(report.checks));
        result.insert("extra".to_string(), Value::Object(report.extra));
        let report_value = Value::Object(result);
        println!("{report_value}");
        if let Ok(cwd) = std::env::var(crate::ENV_CWD) {
            if !cwd.trim().is_empty() {
                let path = std::path::Path::new(&cwd).join("browser-sandbox-report.json");
                if let Some(parent) = path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::write(&path, report_value.to_string());
            }
        }
        if all_pass { 0 } else { 1 }
    }
}

import UIKit
import Capacitor
#if targetEnvironment(simulator) && PASOFI_HEADER_DIAGNOSTICS
import WebKit

// Temporary simulator-only observer. Touches are forwarded exactly once; this
// adds no recognizer, hit-test override, focus change, bridge call or per-touch I/O.
final class PasoFiHeaderDiagnosticWindow: UIWindow {
    private var rows: [[Any]] = []
    private var dropped = 0
    private var keyObservers: [NSObjectProtocol] = []
    private var flushing = false
    private var tracedWebView: WKWebView? { (rootViewController as? CAPBridgeViewController)?.webView }
    private static let jsKinds: Set<String> = [
        "READY", "RENDER_COMMITTED", "AVATAR_CLICK", "BRAND_CLICK",
        "OPEN_ENTER", "OPEN_ABORTED", "OPEN_STATE_REQUESTED", "OPEN_SCROLL_DONE", "OPEN_THROW",
        "LEAVE_ENTER", "LEAVE_REFRESH_DONE", "CHECKOUT_CLEAR_DONE", "HISTORY_BEFORE", "HISTORY_AFTER", "LEAVE_STATE_REQUESTED", "LEAVE_THROW",
        "CHOOSE_ENTER", "CHOOSE_STATE_REQUESTED", "CHOOSE_SCROLL_DONE",
        "ACCOUNT_RENDER_ERROR", "WINDOW_ERROR", "UNHANDLED_REJECTION",
        "POINTERDOWN_C", "POINTERDOWN_B", "POINTERUP_C", "POINTERUP_B", "POINTERCANCEL_C", "POINTERCANCEL_B",
        "MOUSEDOWN_C", "MOUSEDOWN_B", "MOUSEUP_C", "MOUSEUP_B", "CLICK_C", "CLICK_B"
    ]

    func startCapture() {
        for (name, marker) in [(UIWindow.didBecomeKeyNotification, "WINDOW_KEY"), (UIWindow.didResignKeyNotification, "WINDOW_RESIGN_KEY")] {
            keyObservers.append(NotificationCenter.default.addObserver(forName: name, object: self, queue: .main) { [weak self] _ in
                self?.record(marker)
            })
        }
        record("WINDOW_CREATED")
    }

    override func sendEvent(_ event: UIEvent) {
        if event.type == .touches {
            for touch in event.allTouches ?? [] {
                switch touch.phase {
                case .began: record("TOUCH_BEGIN", touch: touch)
                case .ended: record("TOUCH_END", touch: touch)
                case .cancelled: record("TOUCH_CANCEL", touch: touch)
                default: break
                }
            }
        }
        super.sendEvent(event)
    }

    private func viewCode(_ view: UIView?) -> Int {
        guard let view else { return 0 }
        if view === self { return 1 }
        if view is WKWebView { return 2 }
        // Inspect class names locally but emit only these fixed categories.
        let type = String(describing: Swift.type(of: view))
        if type.contains("WKContentView") { return 3 }
        if type.contains("ScrollIndicator") { return 5 }
        if view is UIScrollView { return 4 }
        return 6
    }

    func record(_ kind: String, touch: UITouch? = nil) {
        guard rows.count < 512 else { dropped += 1; return }
        let web = tracedWebView
        let scroll = web?.scrollView
        let point = touch?.location(in: self) ?? CGPoint(x: -1, y: -1)
        let webPoint = touch.flatMap { input in web.map { input.location(in: $0) } } ?? CGPoint(x: -1, y: -1)
        let frame = web.map { $0.convert($0.bounds, to: self) } ?? CGRect(x: -1, y: -1, width: -1, height: -1)
        let inset = scroll?.contentInset ?? .zero
        let adjusted = scroll?.adjustedContentInset ?? .zero
        let values: [Double] = [
            isKeyWindow ? 1 : 0, Double(windowScene?.activationState.rawValue ?? -1), Double(UIApplication.shared.applicationState.rawValue),
            isFirstResponder ? 1 : 0, web?.isFirstResponder == true ? 1 : 0, rootViewController?.isFirstResponder == true ? 1 : 0,
            Double(touch?.phase.rawValue ?? -1), touch?.timestamp ?? -1,
            Double(point.x), Double(point.y), Double(webPoint.x), Double(webPoint.y), Double(viewCode(touch?.view)),
            Double(bounds.width), Double(bounds.height), Double(frame.minX), Double(frame.minY), Double(frame.width), Double(frame.height),
            Double(scroll?.contentOffset.x ?? -1), Double(scroll?.contentOffset.y ?? -1),
            Double(inset.top), Double(inset.left), Double(inset.bottom), Double(inset.right),
            Double(adjusted.top), Double(adjusted.left), Double(adjusted.bottom), Double(adjusted.right),
            Double(scroll?.bounds.minX ?? -1), Double(scroll?.bounds.minY ?? -1),
            Double(scroll?.contentSize.width ?? -1), Double(scroll?.contentSize.height ?? -1),
            scroll?.isDragging == true ? 1 : 0, scroll?.isDecelerating == true ? 1 : 0, scroll?.isTracking == true ? 1 : 0,
            scroll?.bounces == true ? 1 : 0, Double(scroll?.zoomScale ?? -1), Double(safeAreaInsets.top), Double(safeAreaInsets.bottom),
            Double(touch?.tapCount ?? -1), Double(windowLevel.rawValue)
        ]
        rows.append([rows.count + 1, (Date().timeIntervalSince1970 * 1000).rounded(), kind, values])
    }

    static func consume(_ url: URL) -> Bool {
        // A fixed, query-free simulator diagnostic command; never a payment or
        // account callback and compiled out of physical-device/store builds.
        guard url.absoluteString == "com.onesa.pasofi://diagnostic/flush-header" else { return false }
        for scene in UIApplication.shared.connectedScenes {
            for window in (scene as? UIWindowScene)?.windows ?? [] {
                (window as? PasoFiHeaderDiagnosticWindow)?.flush()
            }
        }
        return true
    }

    private static func finiteNumber(_ value: Any) -> Bool {
        guard let number = value as? NSNumber else { return false }
        return number.doubleValue.isFinite && abs(number.doubleValue) <= 1e15
    }

    private func flush() {
        guard !flushing else { return }
        flushing = true
        record("FLUSH_REQUEST")
        let nativeRows = rows
        let nativeDropped = dropped
        let finish: (Any?, Error?) -> Void = { value, error in
            var jsRows: [[Any]] = []
            var jsDropped = 0
            var status = error == nil ? "missing" : "error"
            if let result = value as? [String: Any], let version = result["version"] as? Int, version == 1,
               let entries = result["rows"] as? [[Any]], entries.count <= 4096,
               let lost = result["dropped"] as? Int, lost >= 0, lost <= 1000000 {
                let valid = entries.enumerated().allSatisfy { index, entry in
                    guard entry.count == 4, let sequence = entry[0] as? Int, sequence == index + 1,
                          Self.finiteNumber(entry[1]), let kind = entry[2] as? String, Self.jsKinds.contains(kind),
                          let values = entry[3] as? [Any], values.count == 19 else { return false }
                    return values.allSatisfy(Self.finiteNumber)
                }
                status = valid ? "available" : "invalid"
                if valid { jsRows = entries; jsDropped = lost }
            }
            let output: [String: Any] = [
                "version": 1, "nativeRows": nativeRows, "nativeDropped": nativeDropped,
                "jsRows": jsRows, "jsDropped": jsDropped, "jsStatus": status
            ]
            // Write only the validated fixed schema, once, after the observation.
            // The workflow reads this exact cache file, never arbitrary app data.
            guard let directory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
                  let data = try? JSONSerialization.data(withJSONObject: output, options: [.sortedKeys]) else { return }
            try? data.write(to: directory.appendingPathComponent("PasoFiHeaderDiagnostic-v1.json"), options: .atomic)
        }
        guard let web = tracedWebView else { finish(nil, nil); return }
        web.evaluateJavaScript("typeof window.__PASOFI_HEADER_DIAGNOSTICS_V1__ === 'function' ? window.__PASOFI_HEADER_DIAGNOSTICS_V1__() : null", completionHandler: finish)
    }

    deinit { for observer in keyObservers { NotificationCenter.default.removeObserver(observer) } }
}
#endif

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var coldStartObserver: NSObjectProtocol?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        #if targetEnvironment(simulator) && PASOFI_HEADER_DIAGNOSTICS
        let diagnosticWindow = PasoFiHeaderDiagnosticWindow(windowScene: windowScene)
        diagnosticWindow.startCapture()
        window = diagnosticWindow
        #else
        window = UIWindow(windowScene: windowScene)
        #endif
        window?.rootViewController = PasoFiBridgeViewController()

        // Preserve Capacitor's cold-start delivery timing, while consuming payment return
        // URLs before any plugin can forward their query parameters to the WebView.
        NotificationCenter.default.post(name: .capacitorSceneWillConnect, object: scene)
        coldStartObserver = NotificationCenter.default.addObserver(
            forName: .capacitorViewDidAppear, object: nil, queue: .main
        ) { [weak self] _ in
            guard let self else { return }
            if let observer = self.coldStartObserver {
                NotificationCenter.default.removeObserver(observer)
                self.coldStartObserver = nil
            }
            self.scene(scene, openURLContexts: connectionOptions.urlContexts)
            for activity in connectionOptions.userActivities {
                self.scene(scene, continue: activity)
            }
        }
        // Install the observer before making the view visible, so a fast cold start
        // cannot deliver capacitorViewDidAppear before the owned URL filter exists.
        window?.makeKeyAndVisible()
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        let otherURLs = Set(URLContexts.filter {
            #if targetEnvironment(simulator) && PASOFI_HEADER_DIAGNOSTICS
            if PasoFiHeaderDiagnosticWindow.consume($0.url) { return false }
            #endif
            return !PasoFiStripePlugin.consumeReturnURL($0.url) && !PasoFiCustomerApiPlugin.consumeAccountReturn($0.url)
        })
        if !otherURLs.isEmpty {
            SceneDelegateProxy.shared.scene(scene, openURLContexts: otherURLs)
        }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }

    #if targetEnvironment(simulator) && PASOFI_HEADER_DIAGNOSTICS
    func sceneDidBecomeActive(_ scene: UIScene) { (window as? PasoFiHeaderDiagnosticWindow)?.record("SCENE_ACTIVE") }
    func sceneWillResignActive(_ scene: UIScene) { (window as? PasoFiHeaderDiagnosticWindow)?.record("SCENE_INACTIVE") }
    func sceneDidEnterBackground(_ scene: UIScene) { (window as? PasoFiHeaderDiagnosticWindow)?.record("SCENE_BACKGROUND") }
    func sceneWillEnterForeground(_ scene: UIScene) { (window as? PasoFiHeaderDiagnosticWindow)?.record("SCENE_FOREGROUND") }
    #endif

    deinit {
        if let observer = coldStartObserver { NotificationCenter.default.removeObserver(observer) }
    }
}

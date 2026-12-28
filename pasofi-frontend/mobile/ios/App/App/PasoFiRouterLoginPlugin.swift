import Capacitor
import UIKit
import WebKit

/// Posts a prepared hotspot sign-in to the router. Capacitor hands an external
/// form submission to Safari as a bare URL, which drops the form, so the app
/// shows the router's own page in a private sheet and stays open underneath.
@objc(PasoFiRouterLoginPlugin)
public final class PasoFiRouterLoginPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PasoFiRouterLoginPlugin"
    public let jsName = "PasoFiRouterLogin"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "signIn", returnType: CAPPluginReturnPromise),
    ]

    @objc public func signIn(_ call: CAPPluginCall) {
        // The compiled list decides the destination; JavaScript cannot widen it.
        let origins = (getConfig().getArray("origins") ?? []).compactMap { $0 as? String }
        guard Set(call.jsObjectRepresentation.keys) == ["loginUrl", "username", "password"],
              let raw = call.getString("loginUrl"), let username = call.getString("username"),
              let password = call.getString("password"),
              let request = CustomerApiPolicy.routerSignIn(raw, username: username, password: password, origins: origins)
        else { call.reject("Hotspot sign-in could not open.", "router_sign_in_rejected"); return }
        DispatchQueue.main.async {
            guard let presenter = self.bridge?.viewController, presenter.view.window != nil,
                  presenter.presentedViewController == nil
            else { call.reject("Hotspot sign-in could not open.", "router_sign_in_unavailable"); return }
            let sheet = RouterLoginViewController(request: request) { loaded in
                // Whether the router's page opened, never whether Wi-Fi is connected.
                call.resolve(["loaded": loaded])
            }
            let navigation = UINavigationController(rootViewController: sheet)
            navigation.presentationController?.delegate = sheet
            presenter.present(navigation, animated: true)
        }
    }
}

/// Says whether this phone is on PasoFi Wi-Fi, and at which hotspot. Away from a
/// PasoFi router it only asks for a name. At one it also reads the router's public
/// status page, whose links name the hotspot. A web view reads it, because the app's
/// own request would first need the customer's permission for the local network.
@objc(PasoFiHotspotPlugin)
public final class PasoFiHotspotPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PasoFiHotspotPlugin"
    public let jsName = "PasoFiHotspot"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "nearby", returnType: CAPPluginReturnPromise),
    ]

    @objc public func nearby(_ call: CAPPluginCall) {
        // A name lookup can wait for the network, so it never holds up the app.
        DispatchQueue.global(qos: .userInitiated).async {
            guard Self.answer(for: Self.host).map(CustomerApiPolicy.answeredByRouter) == true, let status = URL(string: "https://\(Self.host)/status")
            else { call.resolve(["nearby": false]); return }
            DispatchQueue.main.async {
                let reader = RouterPageReader(status)
                self.readers.insert(reader)
                reader.read { page in
                    self.readers.remove(reader)
                    call.resolve(page.flatMap(CustomerApiPolicy.hotspotId).map { ["nearby": true, "nas": $0] } ?? ["nearby": true])
                }
            }
        }
    }

    private static let host = "login.pasofi.mobile.onesa.eu"
    private var readers = Set<RouterPageReader>()

    private static func answer(for host: String) -> UInt32? {
        var wanted = addrinfo(), found: UnsafeMutablePointer<addrinfo>?
        wanted.ai_family = AF_INET
        wanted.ai_socktype = SOCK_STREAM
        guard getaddrinfo(host, nil, &wanted, &found) == 0, let first = found else { return nil }
        defer { freeaddrinfo(first) }
        guard first.pointee.ai_family == AF_INET, let address = first.pointee.ai_addr else { return nil }
        return address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { UInt32(bigEndian: $0.pointee.sin_addr.s_addr) }
    }
}

/// Reads one page of the router without showing it. The page's own scripts stay off:
/// the welcome page would otherwise start the free minutes.
final class RouterPageReader: NSObject, WKNavigationDelegate {
    private let address: URL, patience: TimeInterval = 5
    private var answer: ((String?) -> Void)?
    private lazy var page: WKWebView = {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = self
        return view
    }()

    init(_ address: URL) { self.address = address }

    func read(_ answer: @escaping (String?) -> Void) {
        self.answer = answer
        page.load(URLRequest(url: address, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: patience))
        DispatchQueue.main.asyncAfter(deadline: .now() + patience) { [weak self] in self?.finish(nil) }
    }

    private func finish(_ text: String?) {
        guard let report = answer else { return }
        answer = nil
        page.stopLoading()
        report(text)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        decisionHandler(navigationAction.request.url.map { CustomerApiPolicy.isRouterPage($0, of: address) } == true ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.evaluateJavaScript("document.documentElement.outerHTML") { [weak self] text, _ in self?.finish(text as? String) }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { finish(nil) }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { finish(nil) }
}

private final class RouterLoginViewController: UIViewController, WKNavigationDelegate, UIAdaptivePresentationControllerDelegate {
    private var request: URLRequest?
    private let signIn: URL?
    private var closed: ((Bool) -> Void)?
    private var loaded = false
    private let failure = UILabel()
    private lazy var page: WKWebView = {
        // No cookie, form or cache entry outlives this sheet.
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = self
        return view
    }()

    init(request: URLRequest, closed: @escaping (Bool) -> Void) {
        self.request = request
        signIn = request.url
        self.closed = closed
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = "PasoFi Wi-Fi"
        view.backgroundColor = .systemBackground
        navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .done, target: self, action: #selector(done))
        failure.text = "The Wi-Fi sign-in page did not open. Check in Settings that this phone has joined PasoFi Wi-Fi, then tap Done and try again."
        failure.font = .preferredFont(forTextStyle: .body)
        failure.adjustsFontForContentSizeCategory = true
        failure.numberOfLines = 0
        failure.textAlignment = .center
        failure.isHidden = true
        for child in [page, failure] {
            child.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(child)
        }
        let area = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            page.topAnchor.constraint(equalTo: area.topAnchor), page.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            page.leadingAnchor.constraint(equalTo: view.leadingAnchor), page.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            failure.centerYAnchor.constraint(equalTo: area.centerYAnchor),
            failure.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            failure.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
        ])
        if let request { page.load(request) }
        request = nil
    }

    @objc private func done() {
        // Keep the sheet alive until it has reported, so the app never waits forever.
        dismiss(animated: true) { self.finish() }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { finish() }

    private func finish() {
        page.stopLoading()
        let report = closed
        closed = nil
        report?(loaded)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, let signIn, CustomerApiPolicy.isRouterPage(url, of: signIn) else {
            decisionHandler(.cancel)
            // "My WiFi" and similar links on the router page lead back to PasoFi,
            // which is the app under this sheet.
            if navigationAction.navigationType == .linkActivated { done() }
            return
        }
        // A new-window link has no frame to load into; open it in this sheet.
        if navigationAction.targetFrame == nil {
            decisionHandler(.cancel)
            webView.load(URLRequest(url: url))
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
        failure.isHidden = true
        page.isHidden = false
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { showFailure(error) }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { showFailure(error) }

    private func showFailure(_ error: Error) {
        // A navigation this sheet cancelled, or one a newer page replaced, is not a failure.
        let code = (error as NSError).code
        guard !loaded, code != NSURLErrorCancelled, code != 102 else { return }
        page.isHidden = true
        failure.isHidden = false
        UIAccessibility.post(notification: .screenChanged, argument: failure)
    }
}

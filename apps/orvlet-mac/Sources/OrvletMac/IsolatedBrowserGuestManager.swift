import Foundation
import OrvletMacCore
import WebKit

/// MAC-17: Unprivileged, isolated browser-guest primitives backed by per-guest non-persistent
/// `WKWebsiteDataStore` instances with zero workbench bridge injection and strict URL allowlisting.
@MainActor
final class IsolatedBrowserGuestManager {
    private let workbenchOrigin: LoopbackOrigin
    private var guests: [String: IsolatedBrowserGuest] = [:]

    init(workbenchOrigin: LoopbackOrigin) {
        self.workbenchOrigin = workbenchOrigin
    }

    func create(url rawURL: String?, partition: String?) -> BridgeBrowserGuestResult {
        guard guests.count < BrowserGuestNavigationPolicy.maxGuestsPerWindow else {
            return BridgeBrowserGuestResult(
                ok: false,
                error: "Maximum number of isolated browser guests reached."
            )
        }
        let targetURL: URL
        if let rawURL {
            guard let validated = BrowserGuestNavigationPolicy.allowedURL(rawURL, workbenchOrigin: workbenchOrigin) else {
                return BridgeBrowserGuestResult(ok: false, error: "Blocked disallowed browser guest URL.")
            }
            targetURL = validated
        } else {
            targetURL = URL(string: "about:blank")!
        }

        let guestId = UUID().uuidString.lowercased()
        let guest = IsolatedBrowserGuest(
            guestId: guestId,
            partition: partition,
            workbenchOrigin: workbenchOrigin
        )
        guests[guestId] = guest
        guest.navigate(to: targetURL)
        return BridgeBrowserGuestResult(ok: true, guestId: guestId, url: targetURL.absoluteString)
    }

    func navigate(guestId: String, url rawURL: String) -> BridgeBrowserGuestResult {
        guard let guest = guests[guestId] else {
            return BridgeBrowserGuestResult(ok: false, guestId: guestId, error: "Browser guest not found.")
        }
        guard let validated = BrowserGuestNavigationPolicy.allowedURL(rawURL, workbenchOrigin: workbenchOrigin) else {
            return BridgeBrowserGuestResult(ok: false, guestId: guestId, error: "Blocked disallowed browser guest URL.")
        }
        guest.navigate(to: validated)
        return BridgeBrowserGuestResult(ok: true, guestId: guestId, url: validated.absoluteString)
    }

    func destroy(guestId: String) -> BridgeBrowserGuestResult {
        guard let guest = guests.removeValue(forKey: guestId) else {
            return BridgeBrowserGuestResult(ok: false, guestId: guestId, error: "Browser guest not found.")
        }
        guest.dispose()
        return BridgeBrowserGuestResult(ok: true, guestId: guestId)
    }

    func destroyAll() {
        let existing = guests.values
        guests.removeAll()
        for guest in existing {
            guest.dispose()
        }
    }
}

@MainActor
private final class IsolatedBrowserGuest: NSObject, WKNavigationDelegate, WKUIDelegate {
    let guestId: String
    let partition: String?
    private let workbenchOrigin: LoopbackOrigin
    private let webView: WKWebView
    private var disposed = false

    init(guestId: String, partition: String?, workbenchOrigin: LoopbackOrigin) {
        self.guestId = guestId
        self.partition = partition
        self.workbenchOrigin = workbenchOrigin

        // Strictly isolated configuration: fresh non-persistent store, empty content controller,
        // zero user scripts, zero script message handlers, and no workbench bridge injection.
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController = WKUserContentController()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        self.webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1024, height: 768), configuration: configuration)
        super.init()
        self.webView.navigationDelegate = self
        self.webView.uiDelegate = self
    }

    func navigate(to url: URL) {
        guard !disposed else { return }
        webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    func dispose() {
        guard !disposed else { return }
        disposed = true
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.configuration.userContentController.removeAllUserScripts()
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction
    ) async -> WKNavigationActionPolicy {
        guard !disposed,
              !navigationAction.shouldPerformDownload,
              let url = navigationAction.request.url else {
            return .cancel
        }
        guard BrowserGuestNavigationPolicy.allowedURL(url.absoluteString, workbenchOrigin: workbenchOrigin) != nil else {
            return .cancel
        }
        return .allow
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        nil
    }

    func webView(
        _ webView: WKWebView,
        decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
        initiatedBy frame: WKFrameInfo,
        type: WKMediaCaptureType
    ) async -> WKPermissionDecision {
        .deny
    }

    @available(macOS 27.0, *)
    func webView(
        _ webView: WKWebView,
        requestGeolocationPermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void
    ) {
        decisionHandler(.deny)
    }
}

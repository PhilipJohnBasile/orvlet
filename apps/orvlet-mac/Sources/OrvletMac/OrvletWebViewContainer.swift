import AppKit
import OrvletMacCore
import os
import QuickLookUI
import SwiftUI
import WebKit

struct OrvletWebViewContainer: NSViewRepresentable {
    let endpoint: HostEndpoint
    let initialURL: URL
    let websiteDataStore: WKWebsiteDataStore
    let windowId: String
    let role: WindowRole
    let ownerMainWindow: WorkbenchWindowModel
    let manager: WorkbenchWindowManager

    func makeCoordinator() -> OrvletWebViewCoordinator {
        OrvletWebViewCoordinator(
            endpoint: endpoint,
            initialURL: initialURL,
            windowId: windowId,
            role: role,
            ownerMainWindow: ownerMainWindow,
            manager: manager
        )
    }

    func makeNSView(context: Context) -> NSVisualEffectView {
        let coordinator = context.coordinator
        let content = WKUserContentController()
        content.addScriptMessageHandler(coordinator, contentWorld: .page, name: "orvletMac")
        content.addUserScript(WKUserScript(
            source: BridgeBootstrapScript.source(for: endpoint.origin, role: role),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        let configuration = WKWebViewConfiguration()
        configuration.userContentController = content
        configuration.websiteDataStore = websiteDataStore
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        let webView = OrvletWKWebView(frame: .zero, configuration: configuration)
        webView.owner = coordinator
        webView.windowRole = role
        webView.navigationDelegate = coordinator
        webView.uiDelegate = coordinator
        if role == .companionPet {
            webView.underPageBackgroundColor = .clear
            webView.setValue(false, forKey: "drawsBackground")
        } else {
            webView.underPageBackgroundColor = ownerMainWindow.themeBackdrop.nsColor
        }
        coordinator.webView = webView
        if role == .main {
            ownerMainWindow.coordinator = coordinator
        }

        let backdrop = NSVisualEffectView()
        backdrop.material = .underWindowBackground
        backdrop.blendingMode = .behindWindow
        backdrop.state = .followsWindowActiveState
        webView.translatesAutoresizingMaskIntoConstraints = false
        backdrop.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: backdrop.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: backdrop.trailingAnchor),
            webView.topAnchor.constraint(equalTo: backdrop.topAnchor),
            webView.bottomAnchor.constraint(equalTo: backdrop.bottomAnchor),
        ])
        if role == .main {
            coordinator.beginFirstCommitSignpost()
        }
        webView.load(StartupAccelerationPolicy.buildInitialRequest(for: initialURL))
        return backdrop
    }

    func updateNSView(_ view: NSVisualEffectView, context: Context) {}

    static func dismantleNSView(_ view: NSVisualEffectView, coordinator: OrvletWebViewCoordinator) {
        coordinator.detach()
    }
}

@MainActor
final class OrvletWKWebView: WKWebView {
    weak var owner: OrvletWebViewCoordinator?
    var windowRole: WindowRole = .main

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard let window else { return }
        window.styleMask.insert(.fullSizeContentView)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        if window.title.isEmpty {
            window.title = windowRole.defaultTitle
        }
        owner?.observeWindow(window)
    }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        let items = sender.draggingPasteboard.readObjects(
            forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]
        ) as? [URL] ?? []
        let files = items.filter { $0.isFileURL && BridgeValue.isAbsolutePath($0.path) }
        guard let owner, owner.rendererIsReady, !files.isEmpty,
              WindowBridgePolicy.isAllowed(event: .filesDropped, for: windowRole) else {
            return super.performDragOperation(sender)
        }
        owner.emit(.filesDropped, files.map(\.path))
        let folders = files.filter(\.hasDirectoryPath)
        if windowRole == .main, !folders.isEmpty, folders.count == files.count {
            for folder in folders { owner.emit(.openWorkspacePath, folder.path) }
            return true
        }
        return super.performDragOperation(sender)
    }

    override func acceptsPreviewPanelControl(_ panel: QLPreviewPanel!) -> Bool {
        MainActor.assumeIsolated { owner?.actions.hasPreview == true }
    }

    override func beginPreviewPanelControl(_ panel: QLPreviewPanel!) {
        MainActor.assumeIsolated { panel.dataSource = owner?.actions }
    }

    override func endPreviewPanelControl(_ panel: QLPreviewPanel!) {
        MainActor.assumeIsolated { panel.dataSource = nil }
    }
}

@MainActor
final class OrvletWebViewCoordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply {
    private let endpoint: HostEndpoint
    private let initialURL: URL
    let windowId: String
    let role: WindowRole
    private weak var ownerMainWindow: WorkbenchWindowModel?
    private weak var manager: WorkbenchWindowManager?
    weak var webView: OrvletWKWebView?
    let actions = NativePlatformActions()
    private let browserGuests: IsolatedBrowserGuestManager
    private var monitor: MacMemoryPressureMonitor?
    private weak var observedWindow: NSWindow?
    private var generation = 0
    private var zoomLevel = 0.0
    private var readyFrame: WKFrameInfo?
    private var hasRecoveredWebContent = false
    private var revoked = false
    private var firstCommitSignpost: OSSignpostIntervalState?
    private var hasRecordedFirstCommit = false

    init(
        endpoint: HostEndpoint,
        initialURL: URL,
        windowId: String,
        role: WindowRole,
        ownerMainWindow: WorkbenchWindowModel,
        manager: WorkbenchWindowManager
    ) {
        self.endpoint = endpoint
        self.initialURL = initialURL
        self.windowId = windowId
        self.role = role
        self.ownerMainWindow = ownerMainWindow
        self.manager = manager
        self.browserGuests = IsolatedBrowserGuestManager(workbenchOrigin: endpoint.origin)
        super.init()
        if WindowBridgePolicy.isAllowed(event: .memoryPressure, for: role) {
            monitor = MacMemoryPressureMonitor { [weak self] pressure in
                Task { @MainActor in self?.emit(.memoryPressure, pressure.rawValue) }
            }
        }
    }

    var rendererIsReady: Bool { readyFrame != nil && isCurrent(generation) }

    func beginFirstCommitSignpost() {
        guard !hasRecordedFirstCommit, firstCommitSignpost == nil else { return }
        firstCommitSignpost = OrvletSignposts.shared.beginInterval(.firstWebViewCommit)
    }

    func observeWindow(_ window: NSWindow) {
        guard observedWindow !== window else { return }
        NotificationCenter.default.removeObserver(self)
        observedWindow = window
        for name in [NSWindow.didEnterFullScreenNotification, NSWindow.didExitFullScreenNotification] {
            NotificationCenter.default.addObserver(self, selector: #selector(fullscreenChanged), name: name, object: window)
        }
    }

    @objc private func fullscreenChanged() {
        guard WindowBridgePolicy.isAllowed(event: .windowFullscreenChanged, for: role) else { return }
        emit(.windowFullscreenChanged, observedWindow?.styleMask.contains(.fullScreen) == true)
    }

    func emit(_ event: BridgeEvent, _ payload: Any = NSNull()) {
        guard WindowBridgePolicy.isAllowed(event: event, for: role),
              rendererIsReady, let webView, let readyFrame else { return }
        webView.callAsyncJavaScript(
            "window.__orvletMacBridge?.dispatchNativeEvent(event, payload);",
            arguments: ["event": event.rawValue, "payload": payload],
            in: readyFrame,
            in: .page,
            completionHandler: nil
        )
    }

    func emitShortcut(_ command: WindowShortcutCommand) {
        emit(.windowShortcutCommand, command.rawValue)
    }

    func setZoom(_ level: Double) {
        zoomLevel = min(5, max(-3, level))
        webView?.pageZoom = pow(1.1, zoomLevel)
        emit(.desktopZoomLevelChanged, ["zoomLevel": zoomLevel])
    }

    func stepZoom(by delta: Double) { setZoom(zoomLevel + delta) }

    func chooseQuickLookFile() async {
        guard role == .main, rendererIsReady, let webView else { return }
        let expected = generation
        let files = await actions.select(window: webView.window)
        guard isCurrent(expected), let path = files.first?.path else { return }
        _ = await actions.quickLook(path, in: webView) { self.isCurrent(expected) }
    }

    func revoke() {
        revoked = true
        if role == .main {
            manager?.updateUnreadCount(0, for: windowId)
        }
        resetDocument()
        webView?.stopLoading()
    }

    func detach() {
        revoke()
        NotificationCenter.default.removeObserver(self)
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "orvletMac", contentWorld: .page)
        webView?.navigationDelegate = nil
        webView?.uiDelegate = nil
        if role == .main, ownerMainWindow?.coordinator === self {
            ownerMainWindow?.coordinator = nil
        }
        monitor = nil
    }

    func reload() {
        guard let webView, !revoked, ownerMainWindow?.hostIsRunning == true else { return }
        resetDocument()
        let reloadURL = role == .main ? endpoint.origin.url : initialURL
        webView.load(URLRequest(url: reloadURL, cachePolicy: .reloadIgnoringLocalCacheData))
    }

    private func resetDocument() {
        generation += 1
        readyFrame = nil
        browserGuests.destroyAll()
        actions.cancelPendingActions()
        actions.clearRepresentedFilename(window: webView?.window)
        if role == .main {
            manager?.setShortcutRecording(false)
            manager?.updateTaskMenuSummary(.empty, for: windowId)
        }
    }

    private func isCurrent(_ expected: Int) -> Bool {
        expected == generation && !revoked && ownerMainWindow?.hostIsRunning == true
            && webView?.url.map(endpoint.origin.contains) == true
    }

    private func isTrustedFrame(_ frame: WKFrameInfo) -> Bool {
        let origin = frame.securityOrigin
        return frame.isMainFrame
            && endpoint.origin.matches(scheme: origin.protocol, host: origin.host, port: origin.port)
            && frame.request.url.map(endpoint.origin.contains) == true
    }

    private func isTrustedNavigationSourceFrame(_ frame: WKFrameInfo) -> Bool {
        let origin = frame.securityOrigin
        return endpoint.origin.allowsNavigationSource(
            isMainFrame: frame.isMainFrame,
            securityScheme: origin.protocol,
            securityHost: origin.host,
            securityPort: origin.port,
            frameURL: frame.request.url
        )
    }

    private func hasAuthenticatedSession(_ frame: WKFrameInfo, generation expected: Int) async -> Bool {
        guard isTrustedFrame(frame), isCurrent(expected), let webView else { return false }
        let cookies = await webView.configuration.websiteDataStore.httpCookieStore.allCookies()
        return isCurrent(expected) && cookies.contains(where: endpoint.authenticates)
    }

    private func hasAuthenticatedNavigationSession(_ frame: WKFrameInfo, generation expected: Int) async -> Bool {
        guard isTrustedNavigationSourceFrame(frame), isCurrent(expected), let webView else { return false }
        let cookies = await webView.configuration.websiteDataStore.httpCookieStore.allCookies()
        return isCurrent(expected) && cookies.contains(where: endpoint.authenticates)
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor (Any?, String?) -> Void
    ) {
        let expected = generation
        guard message.name == "orvletMac", message.webView === webView, isTrustedFrame(message.frameInfo),
              let request = try? BridgeRequest.decode(message.body) else {
            replyHandler(nil, "Invalid native bridge request.")
            return
        }
        guard WindowBridgePolicy.isAllowed(method: request.method, for: role) else {
            replyHandler(nil, "Native method is not permitted for this window role.")
            return
        }
        Task {
            guard await hasAuthenticatedSession(message.frameInfo, generation: expected) else {
                replyHandler(nil, "The native session is unavailable.")
                return
            }
            let result = await run(request, frame: message.frameInfo, generation: expected)
            guard isCurrent(expected) else {
                replyHandler(nil, "The native session is unavailable.")
                return
            }
            replyHandler(result, nil)
        }
    }

    private func run(_ request: BridgeRequest, frame: WKFrameInfo, generation expected: Int) async -> Any {
        guard let webView else { return NSNull() }
        let params = request.params
        switch request.method {
        case .selectDirectory, .selectFile, .selectFiles:
            let files = await actions.select(
                directories: request.method == .selectDirectory,
                multiple: request.method == .selectFiles,
                window: webView.window
            ).map(\.path)
            if request.method == .selectFiles { return files }
            if let first = files.first { return first }
        case .saveFile:
            return Self.json(await actions.save(name: params.suggestedName!, base64: params.base64!, window: webView.window) {
                self.isCurrent(expected)
            })
        case .openExternal:
            let opened = NavigationPolicy.externalURL(params.url!).map { url in
                !endpoint.origin.contains(url) && NSWorkspace.shared.open(url)
            } ?? false
            return Self.json(BridgeOpenResult(opened: opened))
        case .openInFileManager:
            return Self.json(await actions.reveal(params.path!) { self.isCurrent(expected) })
        case .openExternalFile:
            return Self.json(await actions.openFile(params.path!, window: webView.window) { self.isCurrent(expected) })
        case .openPrivacyAndSecuritySettings:
            return actions.openPrivacySettings(params.pane!)
        case .quickLookFile:
            return Self.json(await actions.quickLook(params.path!, in: webView) { self.isCurrent(expected) })
        case .shareLocalFile:
            return Self.json(await actions.shareLocalFile(params.path!, in: webView) { self.isCurrent(expected) })
        case .confirmHighRiskApproval:
            guard webView.window?.isKeyWindow == true else {
                return Self.json(BridgeApprovalResult(approved: false, method: .unavailable))
            }
            return Self.json(await actions.verify(params.reason!))
        case .verifyAppLock:
            return Self.json(await actions.verifyAppLock(params.reason!))
        case .keychainStatus:
            return Self.json(await actions.keychainStatus())
        case .voiceCapabilities:
            return Self.json(await actions.voiceCapabilities())
        case .syncWindowUnreadCount:
            manager?.updateUnreadCount(params.count!, for: windowId)
        case .showTaskNotification:
            await actions.showNotification(
                windowId: windowId,
                taskID: params.taskId!,
                title: params.title!,
                body: params.body!,
                deliverWhenActive: params.deliverWhenActive!,
                playSound: params.playSound!,
                soundChoice: params.soundChoice!,
                dockBounce: params.dockBounce!,
                actions: params.actions ?? [],
                requestId: params.requestId,
                redactWhenLocked: params.redactWhenLocked ?? false
            ) {
                self.isCurrent(expected)
            }
        case .performHaptic:
            actions.haptic(params.pattern!, window: webView.window)
        case .setTitleBarTheme:
            actions.setTheme(params.theme!, window: webView.window)
        case .syncThemeBackdrop:
            if let snapshot = ThemeBackdropSnapshot(
                backgroundHex: params.backgroundHex!,
                appearance: params.appearance!
            ) {
                actions.applyThemeBackdrop(snapshot, to: webView.window, webView: webView)
                ownerMainWindow?.updateThemeBackdrop(snapshot)
                manager?.persistThemeBackdrop(snapshot)
            }
        case .getDesktopZoomLevel:
            return Self.json(BridgeZoomState(zoomLevel: zoomLevel))
        case .setDesktopZoomLevel:
            setZoom(params.zoomLevel!)
        case .setWindowTitle:
            webView.window?.title = params.title!
        case .setRepresentedFilename:
            await actions.setRepresentedFilename(params.path, window: webView.window) { self.isCurrent(expected) }
        case .getSystemTelemetry:
            return Self.json(MacSystemTelemetry.sample())
        case .setKeepAwake:
            actions.setKeepAwake(params.active!)
        case .closeWindow:
            webView.window?.performClose(nil)
        case .syncMenuShortcuts:
            manager?.updateMenuShortcuts(params.bindings!)
        case .setShortcutRecording:
            manager?.setShortcutRecording(params.active!)
        case .takePendingOrvletLinks:
            return Self.json(ownerMainWindow?.takePendingDeepLinks() ?? [])
        case .takeOpenedFiles:
            return await ownerMainWindow?.takeOpenedFiles() ?? []
        case .syncActiveTaskSession:
            actions.syncActiveTaskSession(params.sessionId)
        case .printPageToPdf:
            return Self.json(await actions.printPageToPdf(
                html: params.html,
                pageWidth: params.pageWidth,
                pageHeight: params.pageHeight,
                in: webView
            ) {
                self.isCurrent(expected)
            })
        case .printDocument:
            return Self.json(await actions.printDocument(
                title: params.title,
                html: params.html,
                in: webView
            ) {
                self.isCurrent(expected)
            })
        case .getOpenAtLoginState:
            return Self.json(actions.getOpenAtLoginState())
        case .setOpenAtLogin:
            return Self.json(await actions.setOpenAtLogin(params.enabled!))
        case .syncWindowTaskMenuSummary:
            manager?.updateTaskMenuSummary(
                WindowTaskMenuSummary(
                    waiting: params.waiting!,
                    running: params.running!,
                    unread: params.unread!,
                    recent: params.recent!
                ),
                for: windowId
            )
        case .setMenuBarExtraEnabled:
            manager?.setMenuBarExtraEnabled(params.enabled!)
        case .openNewMainWindow:
            if let openedId = manager?.openNewMainWindow(workspaceKey: params.workspaceKey) {
                return Self.json(BridgeWindowOpenResult(windowId: openedId))
            }
        case .openAuxiliaryWindow:
            if let openedId = manager?.openAuxiliaryWindow(
                role: params.role!,
                taskId: params.taskId,
                ownerWindowId: windowId
            ) {
                return Self.json(BridgeWindowOpenResult(windowId: openedId))
            }
        case .setNativeWindowTabbing:
            manager?.setNativeWindowTabbing(enabled: params.enabled!)
        case .browserGuestCreate:
            return Self.json(browserGuests.create(url: params.url, partition: params.partition))
        case .browserGuestNavigate:
            return Self.json(browserGuests.navigate(guestId: params.guestId!, url: params.url!))
        case .browserGuestDestroy:
            return Self.json(browserGuests.destroy(guestId: params.guestId!))
        case .notifyRendererReady:
            readyFrame = frame
            fullscreenChanged()
            if role == .main {
                ownerMainWindow?.deliverPendingNotification()
                ownerMainWindow?.deliverPendingNotificationActions()
                ownerMainWindow?.deliverPendingWorkspaceFolders()
                ownerMainWindow?.notifyPendingOpenedFiles()
                ownerMainWindow?.notifyPendingDeepLinks()
                ownerMainWindow?.deliverPendingShortcutSearch()
            }
        }
        return NSNull()
    }

    private static func json(_ result: some Encodable) -> Any {
        guard let bytes = try? JSONEncoder().encode(result),
              let object = try? JSONSerialization.jsonObject(with: bytes) else { return NSNull() }
        return object
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard !revoked, let url = action.request.url, !action.shouldPerformDownload else { return .cancel }
        let target = action.targetFrame
        let sourceIsMain = action.sourceFrame.isMainFrame
        let isUserLink = action.navigationType == .linkActivated && isTrustedNavigationSourceFrame(action.sourceFrame)
        let decision = NavigationPolicy.decide(
            url, origin: endpoint.origin,
            isMainFrame: (target?.isMainFrame ?? sourceIsMain),
            isUserActivated: isUserLink
        )
        switch decision {
        case .allow:
            if target != nil { return .allow }
            if isUserLink && isTrustedFrame(action.sourceFrame) { webView.load(action.request) }
        case .openExternally:
            if await hasAuthenticatedNavigationSession(action.sourceFrame, generation: generation) {
                NSWorkspace.shared.open(url)
            }
        case .cancel:
            break
        }
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard !revoked, response.canShowMIMEType, let url = response.response.url,
              endpoint.origin.contains(url) || (!response.isForMainFrame && endpoint.origin.containsSameOriginBlob(url)) else { return .cancel }
        if response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode >= 400 {
            if role == .main {
                ownerMainWindow?.reportFailure("The workbench could not authenticate or load. Retry to start a new session.")
            }
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        resetDocument()
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard role == .main, !hasRecordedFirstCommit else { return }
        hasRecordedFirstCommit = true
        if let state = firstCommitSignpost {
            OrvletSignposts.shared.endInterval(.firstWebViewCommit, state)
            firstCommitSignpost = nil
        } else {
            OrvletSignposts.shared.emitEvent(.firstWebViewCommit)
        }
        ownerMainWindow?.markFirstWebViewCommit()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        navigationFailed(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        navigationFailed(error)
    }

    private func navigationFailed(_ error: any Error) {
        let error = error as NSError
        guard !revoked, error.domain != NSURLErrorDomain || error.code != NSURLErrorCancelled else { return }
        if role == .main {
            ownerMainWindow?.reportFailure("WebKit could not load the workbench. Retry to start a new session.")
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard !revoked else { return }
        if hasRecoveredWebContent || readyFrame == nil {
            if role == .main {
                ownerMainWindow?.reportFailure("The WebKit process exited. Retry to start a new session.")
            }
        } else {
            hasRecoveredWebContent = true
            OrvletSignposts.shared.emitHostRecovery(attempt: 1)
            reload()
        }
    }

    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? { nil }

    func webView(
        _ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
        initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType
    ) async -> WKPermissionDecision { .deny }

    @available(macOS 27.0, *)
    func webView(
        _ webView: WKWebView, requestGeolocationPermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo, decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void
    ) {
        decisionHandler(.deny)
    }
}

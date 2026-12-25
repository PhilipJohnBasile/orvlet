import AppKit
import IOKit.pwr_mgt
import LocalAuthentication
import OrvletMacCore
import QuickLookUI
import ServiceManagement
import UniformTypeIdentifiers
import UserNotifications
import WebKit

@MainActor
final class NativePlatformActions: NSObject, @preconcurrency QLPreviewPanelDataSource {
    private var previewURL: URL?
    private var panel: NSSavePanel?
    private var authentication: LAContext?
    private var activeNotificationSound: NSSound?
    private var activeShareSession: SharePickerSession?
    private var activePrintLoader: OffscreenPrintWebViewLoader?
    private var activePrintRunner: PrintOperationRunner?
    private var activeHandoffActivity: NSUserActivity?
    private var activeTaskSessionID: String?
    private var isPrinting = false
    private var sleepAssertionID: IOPMAssertionID = 0
    private var holdingSleepAssertion = false

    var hasPreview: Bool { previewURL != nil }

    func cancelPendingActions() {
        panel?.cancel(nil)
        authentication?.invalidate()
        activeNotificationSound?.stop()
        activeNotificationSound = nil
        activeShareSession?.cancel()
        activeShareSession = nil
        activePrintLoader?.cancel()
        activePrintLoader = nil
        activePrintRunner?.cancel()
        activePrintRunner = nil
        syncActiveTaskSession(nil)
        setKeepAwake(false)
    }

    func setKeepAwake(_ active: Bool) {
        if active {
            guard !holdingSleepAssertion else { return }
            var id: IOPMAssertionID = 0
            let status = IOPMAssertionCreateWithName(
                kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
                IOPMAssertionLevel(kIOPMAssertionLevelOn),
                "Orvlet is running an active task or automation" as CFString,
                &id
            )
            if status == kIOReturnSuccess {
                sleepAssertionID = id
                holdingSleepAssertion = true
            }
        } else if holdingSleepAssertion {
            IOPMAssertionRelease(sleepAssertionID)
            sleepAssertionID = 0
            holdingSleepAssertion = false
        }
    }

    func select(
        directories: Bool = false, multiple: Bool = false, window: NSWindow?
    ) async -> [URL] {
        guard let window, panel == nil else { return [] }
        let signpost = OrvletSignposts.shared.beginPanelPresent(.openPanel)
        let picker = NSOpenPanel()
        picker.canChooseDirectories = directories
        picker.canChooseFiles = !directories
        picker.allowsMultipleSelection = multiple
        panel = picker
        var completed = false
        defer {
            panel = nil
            OrvletSignposts.shared.endPanelPresent(signpost, completed: completed)
        }
        guard await picker.beginSheetModal(for: window) == .OK else { return [] }
        completed = true
        return picker.urls.filter { BridgeValue.isAbsolutePath($0.path) }
    }

    func save(
        name: String, base64: String, window: NSWindow?, isCurrent: @MainActor () -> Bool
    ) async -> BridgeOperationResult {
        guard let window, panel == nil else {
            return .init(success: false, error: "The save dialog is unavailable.")
        }
        guard let bytes = Data(base64Encoded: base64), bytes.count <= BridgeValue.maxSaveBytes else {
            return .init(success: false, error: "The file data is invalid or exceeds 16 MiB.")
        }
        let signpost = OrvletSignposts.shared.beginPanelPresent(.savePanel)
        let picker = NSSavePanel()
        picker.nameFieldStringValue = name
        panel = picker
        var completed = false
        defer {
            panel = nil
            OrvletSignposts.shared.endPanelPresent(signpost, completed: completed)
        }
        guard await picker.beginSheetModal(for: window) == .OK, let url = picker.url, isCurrent() else {
            return .init(success: false, canceled: true)
        }
        do {
            try await Task.detached { try bytes.write(to: url, options: .atomic) }.value
            completed = true
            return .init(success: true, path: url.path)
        } catch {
            return .init(success: false, error: "Could not write the selected file.")
        }
    }

    func reveal(_ path: String, isCurrent: @MainActor () -> Bool) async -> BridgeOperationResult {
        guard await Self.fileExists(path) else { return .init(success: false, error: "The item was not found.") }
        guard isCurrent() else { return .init(success: false, canceled: true) }
        NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
        return .init(success: true)
    }

    func openFile(
        _ path: String, window: NSWindow?, isCurrent: @MainActor () -> Bool
    ) async -> BridgeOperationResult {
        let url = URL(fileURLWithPath: path)
        let target = await Task.detached { url.resolvingSymlinksInPath() }.value
        let needsConfirmation = await Task.detached {
            Self.canRunCode(url) || Self.canRunCode(target)
        }.value
        guard isCurrent() else { return .init(success: false, canceled: true) }
        if needsConfirmation {
            guard let window, window.attachedSheet == nil else {
                return .init(success: false, error: "This file requires confirmation before opening.")
            }
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "Open a file that may run code?"
            alert.informativeText = target.lastPathComponent
            alert.addButton(withTitle: "Cancel")
            alert.addButton(withTitle: "Open")
            let response = await withCheckedContinuation { continuation in
                alert.beginSheetModal(for: window) { continuation.resume(returning: $0) }
            }
            guard response == .alertSecondButtonReturn, isCurrent() else {
                return .init(success: false, canceled: true)
            }
        }
        let opened = NSWorkspace.shared.open(target)
        return .init(success: opened, error: opened ? nil : "Could not open the selected file.")
    }

    nonisolated private static func canRunCode(_ url: URL) -> Bool {
        let values = try? url.resourceValues(forKeys: [.contentTypeKey, .isAliasFileKey, .isRegularFileKey])
        let executableExtensions: Set<String> = [
            "app", "sh", "bash", "zsh", "csh", "ksh", "fish", "run", "bin", "command", "tool", "terminal",
            "scpt", "scptd", "applescript", "workflow", "action", "pkg", "mpkg", "fileloc", "inetloc",
            "webloc", "mobileconfig", "osax", "prefpane", "py", "rb", "pl", "js", "mjs", "cjs", "ts", "jar",
        ]
        let name = url.lastPathComponent.precomposedStringWithCompatibilityMapping
            .trimmingCharacters(in: CharacterSet(charactersIn: ". ")).lowercased()
        let ext = (name as NSString).pathExtension
        if executableExtensions.contains(ext) || values?.isAliasFile == true
            || values?.contentType?.conforms(to: .executable) == true
            || values?.contentType?.conforms(to: .script) == true { return true }
        guard values?.isRegularFile == true else { return false }
        if FileManager.default.isExecutableFile(atPath: url.path) { return true }
        guard ext.isEmpty, let file = try? FileHandle(forReadingFrom: url) else { return false }
        defer { try? file.close() }
        return (try? file.read(upToCount: 2)) == Data([35, 33])
    }

    func openPrivacySettings(_ pane: BridgeRequest.Parameters.PrivacyPane) -> Bool {
        let anchor = pane == .fullDiskAccess ? "Privacy_AllFiles" : "Privacy_FilesAndFolders"
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchor)") else { return false }
        return NSWorkspace.shared.open(url)
    }

    func quickLook(
        _ path: String, in webView: OrvletWKWebView, isCurrent: @MainActor () -> Bool
    ) async -> BridgeOperationResult {
        let signpost = OrvletSignposts.shared.beginPanelPresent(.quickLook)
        var completed = false
        defer { OrvletSignposts.shared.endPanelPresent(signpost, completed: completed) }

        let readable = await Task.detached { FileManager.default.isReadableFile(atPath: path) }.value
        guard readable else {
            return .init(success: false, error: "The file could not be read for Quick Look.")
        }
        guard isCurrent() else { return .init(success: false, canceled: true) }
        previewURL = URL(fileURLWithPath: path)
        webView.window?.makeFirstResponder(webView)
        guard let panel = QLPreviewPanel.shared() else {
            return .init(success: false, error: "macOS Quick Look panel is unavailable.")
        }
        panel.makeKeyAndOrderFront(nil)
        panel.updateController()
        panel.reloadData()
        completed = true
        return .init(success: true)
    }

    func shareLocalFile(
        _ path: String, in webView: OrvletWKWebView, isCurrent: @MainActor () -> Bool
    ) async -> BridgeOperationResult {
        guard activeShareSession == nil else {
            return .init(success: false, error: "The Share menu is already open.")
        }
        let validation = await Task.detached { BridgeValue.validateLocalRegularFilePath(path) }.value
        guard case .success(let fileURL) = validation else {
            if case .failure(let error) = validation {
                return .init(success: false, error: error.message)
            }
            return .init(success: false, error: "The file cannot be shared.")
        }
        guard isCurrent() else { return .init(success: false, canceled: true) }
        guard let window = webView.window, window.isVisible else {
            return .init(success: false, error: "No active window for sharing.")
        }

        let signpost = OrvletSignposts.shared.beginPanelPresent(.sharePicker)
        let anchorRect = shareAnchorRect(in: webView, window: window)
        let result: BridgeOperationResult = await withCheckedContinuation { continuation in
            let session = SharePickerSession(window: window) { [weak self] outcome in
                self?.activeShareSession = nil
                continuation.resume(returning: outcome)
            }
            activeShareSession = session
            session.present(fileURL: fileURL, relativeTo: anchorRect, of: webView)
        }
        OrvletSignposts.shared.endPanelPresent(signpost, completed: result.success)
        return result
    }

    private func shareAnchorRect(in view: NSView, window: NSWindow) -> NSRect {
        let bounds = view.bounds
        let mouseInView = view.convert(window.mouseLocationOutsideOfEventStream, from: nil)
        if bounds.contains(mouseInView) {
            return NSRect(x: mouseInView.x, y: mouseInView.y, width: 1, height: 1)
        }
        return NSRect(x: bounds.midX, y: bounds.midY, width: 1, height: 1)
    }

    func setRepresentedFilename(
        _ path: String?, window: NSWindow?, isCurrent: @MainActor () -> Bool
    ) async {
        let resolvedURL = await Task.detached { BridgeValue.resolveRepresentedLocalURL(for: path) }.value
        guard isCurrent(), let window else { return }
        applyRepresentedURL(resolvedURL, to: window)
    }

    func clearRepresentedFilename(window: NSWindow?) {
        guard let window else { return }
        applyRepresentedURL(nil, to: window)
    }

    private func applyRepresentedURL(_ url: URL?, to window: NSWindow) {
        let preservedTitle = window.title
        window.representedURL = url
        window.title = preservedTitle
    }

    func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int { previewURL == nil ? 0 : 1 }

    func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> (any QLPreviewItem)! {
        previewURL as NSURL?
    }

    func verify(_ reason: String) async -> BridgeApprovalResult {
        guard authentication == nil else { return .init(approved: false, method: .unavailable) }
        let signpost = OrvletSignposts.shared.beginPanelPresent(.highRiskAuth)
        var completed = false
        let context = LAContext()
        authentication = context
        defer {
            authentication = nil
            OrvletSignposts.shared.endPanelPresent(signpost, completed: completed)
        }
        var policy = LAPolicy.deviceOwnerAuthentication
        var method = BridgeApprovalResult.Method.deviceOwner
        if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil),
           context.biometryType == .touchID {
            policy = .deviceOwnerAuthenticationWithBiometrics
            method = .touchID
        }
        guard context.canEvaluatePolicy(policy, error: nil) else {
            return .init(approved: false, method: .unavailable)
        }
        let prompt = "Orvlet wants to \(reason)"
        do {
            let approved = try await context.evaluatePolicy(policy, localizedReason: prompt)
            completed = approved
            return .init(approved: approved, method: method)
        } catch let error as LAError where error.code == .userFallback && method == .touchID {
            let approved = (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: prompt)) == true
            completed = approved
            return .init(approved: approved, method: .deviceOwner)
        } catch {
            return .init(approved: false, method: method)
        }
    }

    func verifyAppLock(_ reason: String) async -> BridgeAppLockVerificationResult {
        guard authentication == nil else {
            return AppLockPolicy.failClosedResult(for: .alreadyInProgress)
        }
        let signpost = OrvletSignposts.shared.beginPanelPresent(.highRiskAuth)
        var completed = false
        let context = LAContext()
        context.touchIDAuthenticationAllowableReuseDuration = 0
        authentication = context
        defer {
            authentication = nil
            OrvletSignposts.shared.endPanelPresent(signpost, completed: completed)
        }

        var policy = LAPolicy.deviceOwnerAuthentication
        var method = "device-owner"
        if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil),
           context.biometryType == .touchID {
            policy = .deviceOwnerAuthenticationWithBiometrics
            method = "touch-id"
        }

        var policyError: NSError?
        guard context.canEvaluatePolicy(policy, error: &policyError) else {
            if policy == .deviceOwnerAuthenticationWithBiometrics {
                var fallbackError: NSError?
                if context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &fallbackError) {
                    return await evaluateDeviceOwnerFallback(context: context, reason: reason, completed: &completed)
                }
                return Self.mapAppLockError(fallbackError ?? policyError, method: "unavailable")
            }
            return Self.mapAppLockError(policyError, method: "unavailable")
        }

        do {
            let ok = try await context.evaluatePolicy(policy, localizedReason: reason)
            completed = ok
            if ok {
                return BridgeAppLockVerificationResult(authenticated: true, method: method, cancelled: false)
            }
            return AppLockPolicy.failClosedResult(for: .authenticationFailed, method: method)
        } catch let error as LAError where error.code == .userFallback && policy == .deviceOwnerAuthenticationWithBiometrics {
            return await evaluateDeviceOwnerFallback(context: context, reason: reason, completed: &completed)
        } catch {
            return Self.mapAppLockError(error, method: method)
        }
    }

    private func evaluateDeviceOwnerFallback(
        context: LAContext,
        reason: String,
        completed: inout Bool
    ) async -> BridgeAppLockVerificationResult {
        do {
            let ok = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            completed = ok
            if ok {
                return BridgeAppLockVerificationResult(authenticated: true, method: "device-owner", cancelled: false)
            }
            return AppLockPolicy.failClosedResult(for: .authenticationFailed, method: "device-owner")
        } catch {
            return Self.mapAppLockError(error, method: "device-owner")
        }
    }

    private static func mapAppLockError(_ error: (any Error)?, method: String) -> BridgeAppLockVerificationResult {
        guard let laError = error as? LAError else {
            return AppLockPolicy.failClosedResult(for: .unavailable, method: method)
        }
        switch laError.code {
        case .userCancel:
            return AppLockPolicy.failClosedResult(for: .userCancelled, method: method)
        case .appCancel, .systemCancel:
            return AppLockPolicy.failClosedResult(for: .systemCancelled, method: method)
        case .biometryLockout:
            return AppLockPolicy.failClosedResult(for: .biometryLockout, method: method)
        case .biometryNotAvailable, .biometryNotEnrolled:
            return AppLockPolicy.failClosedResult(for: .biometryUnavailable, method: "unavailable")
        case .passcodeNotSet:
            return AppLockPolicy.failClosedResult(for: .passcodeNotSet, method: "unavailable")
        case .authenticationFailed:
            return AppLockPolicy.failClosedResult(for: .authenticationFailed, method: method)
        default:
            return AppLockPolicy.failClosedResult(for: .unavailable, method: method)
        }
    }

    func keychainStatus() async -> BridgeKeychainStatusResult {
        await Task.detached {
            KeychainStatusPolicy.probeCurrentKeychain()
        }.value
    }

    func voiceCapabilities() async -> BridgeVoiceCapabilitiesResult {
        let resourceURL = Bundle.main.resourceURL
        return await Task.detached {
            VoiceCapabilitiesPolicy.resolve(resourceURL: resourceURL)
        }.value
    }

    private static func isScreenCurrentlyLocked() -> Bool {
        guard let sessionInfo = CGSessionCopyCurrentDictionary() as? [String: Any] else {
            return false
        }
        return (sessionInfo["CGSSessionScreenIsLocked"] as? Bool) == true
    }

    func showNotification(
        windowId: String,
        taskID: String,
        title: String,
        body: String,
        deliverWhenActive: Bool,
        playSound: Bool,
        soundChoice: String,
        dockBounce: Bool,
        actions: [NotificationActionDescriptor] = [],
        requestId: String? = nil,
        redactWhenLocked: Bool = false,
        isCurrent: @MainActor () -> Bool
    ) async {
        guard deliverWhenActive || !NSApp.isActive else { return }
        let soundPlan = BridgeValue.notificationSoundPlan(for: soundChoice, playSound: playSound)
        var soundFileName: String? = nil
        var customSound: NSSound? = nil
        switch soundPlan {
        case .none:
            break
        case .userNotification(let resolvedName):
            soundFileName = resolvedName
        case .customFile:
            let customURL = await Task.detached {
                BridgeValue.resolveCustomNotificationSoundURL(choice: soundChoice)
            }.value
            guard isCurrent() else { return }
            if let customURL, let loaded = NSSound(contentsOf: customURL, byReference: true) {
                // Keep UNNotification silent so the custom NSSound does not double-play.
                customSound = loaded
                soundFileName = nil
            } else {
                // Missing or unreadable custom file: fall back to the bundled default sound.
                soundFileName = "task-notification-pop.mp3"
            }
        }
        let effectivePlaySound = soundFileName != nil
        let center = UNUserNotificationCenter.current()
        let options: UNAuthorizationOptions = effectivePlaySound ? [.alert, .sound] : [.alert]
        guard (try? await center.requestAuthorization(options: options)) == true, isCurrent() else { return }

        let resolved = NotificationActionPolicy.resolveContent(
            title: title,
            body: body,
            actions: actions,
            redactWhenLocked: redactWhenLocked,
            isScreenLocked: Self.isScreenCurrentlyLocked()
        )
        if let categoryID = resolved.categoryIdentifier {
            NotificationCategoryRegistry.shared.register(
                identifier: categoryID,
                actions: resolved.actions,
                hiddenPreviewsBodyPlaceholder: resolved.hiddenPreviewsBodyPlaceholder,
                requiresUnlockForActions: resolved.requiresUnlockForActions,
                on: center
            )
        }

        let content = UNMutableNotificationContent()
        content.title = resolved.title
        content.body = resolved.body
        if let categoryID = resolved.categoryIdentifier {
            content.categoryIdentifier = categoryID
        }
        var userInfo: [AnyHashable: Any] = [
            "windowId": windowId,
            "taskId": taskID,
            "deliverWhenActive": deliverWhenActive,
            "playSound": effectivePlaySound,
        ]
        if let requestId {
            userInfo["requestId"] = requestId
        }
        content.userInfo = userInfo
        content.sound = soundFileName.map { UNNotificationSound(named: UNNotificationSoundName($0)) }
        try? await center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
        if let customSound {
            activeNotificationSound?.stop()
            activeNotificationSound = customSound
            customSound.play()
        }
        if dockBounce && !NSApp.isActive {
            NSApp.requestUserAttention(.informationalRequest)
        }
    }

    func applyThemeBackdrop(_ snapshot: ThemeBackdropSnapshot, to window: NSWindow?, webView: WKWebView?) {
        let color = snapshot.nsColor
        window?.appearance = NSAppearance(named: snapshot.appearance == .light ? .aqua : .darkAqua)
        if window?.isOpaque != false {
            window?.backgroundColor = color
        }
        webView?.underPageBackgroundColor = color
    }

    func haptic(_ pattern: BridgeRequest.Parameters.Haptic, window: NSWindow?) {
        guard NSApp.isActive,
              window?.isKeyWindow == true,
              !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
        let nativePattern: NSHapticFeedbackManager.FeedbackPattern = switch pattern {
        case .alignment: .alignment
        case .levelChange: .levelChange
        case .generic: .generic
        }
        NSHapticFeedbackManager.defaultPerformer.perform(nativePattern, performanceTime: .default)
    }

    func setTheme(_ theme: BridgeRequest.Parameters.Theme, window: NSWindow?) {
        window?.appearance = switch theme {
        case .light: NSAppearance(named: .aqua)
        case .dim, .dark: NSAppearance(named: .darkAqua)
        case .system: nil
        }
    }

    func syncActiveTaskSession(_ sessionID: String?) {
        let normalized = sessionID.flatMap { HandoffPolicy.isValidTaskID($0) ? $0 : nil }
        guard normalized != activeTaskSessionID else { return }
        activeHandoffActivity?.invalidate()
        activeHandoffActivity = nil
        activeTaskSessionID = normalized
        guard let normalized else { return }
        let activity = NSUserActivity(activityType: HandoffPolicy.taskActivityType)
        activity.title = "Orvlet Task"
        activity.userInfo = ["taskId": normalized]
        activity.isEligibleForHandoff = true
        activity.isEligibleForSearch = false
        activity.isEligibleForPublicIndexing = false
        activity.becomeCurrent()
        activeHandoffActivity = activity
    }

    func getOpenAtLoginState() -> BridgeOpenAtLoginState {
        let isPackaged = LoginItemPolicy.isPackagedAppBundle(bundlePath: Bundle.main.bundleURL.path)
        let status = Self.mapLoginItemStatus(SMAppService.mainApp.status)
        return LoginItemPolicy.resolveState(isPackagedApp: isPackaged, status: status)
    }

    func setOpenAtLogin(_ enabled: Bool) async -> BridgeOpenAtLoginState {
        let isPackaged = LoginItemPolicy.isPackagedAppBundle(bundlePath: Bundle.main.bundleURL.path)
        guard isPackaged else {
            return LoginItemPolicy.resolveState(isPackagedApp: false, status: .notRegistered)
        }
        await Task.detached {
            do {
                if enabled {
                    try SMAppService.mainApp.register()
                } else {
                    try SMAppService.mainApp.unregister()
                }
            } catch {
                // Read back the authoritative OS status below (e.g. requiresApproval or already registered).
            }
        }.value
        return getOpenAtLoginState()
    }

    private static func mapLoginItemStatus(_ status: SMAppService.Status) -> LoginItemServiceStatus {
        switch status {
        case .enabled: .enabled
        case .notRegistered: .notRegistered
        case .requiresApproval: .requiresApproval
        case .notFound: .notFound
        @unknown default: .notRegistered
        }
    }

    func printPageToPdf(
        html: String?,
        pageWidth: Double?,
        pageHeight: Double?,
        in webView: OrvletWKWebView,
        isCurrent: @MainActor () -> Bool
    ) async -> BridgePrintPdfResult {
        guard !isPrinting else {
            return BridgePrintPdfResult(success: false, error: "print_in_progress")
        }
        isPrinting = true
        defer {
            isPrinting = false
            activePrintLoader?.cancel()
            activePrintLoader = nil
        }

        let targetWebView: WKWebView
        if let html, !html.isEmpty {
            let width = pageWidth ?? 960
            let height = pageHeight ?? 720
            let loader = OffscreenPrintWebViewLoader(frame: NSRect(x: 0, y: 0, width: width, height: height))
            activePrintLoader = loader
            guard await loader.load(html: html), isCurrent() else {
                return BridgePrintPdfResult(success: false, error: "print_failed")
            }
            targetWebView = loader.webView
        } else {
            targetWebView = webView
        }

        do {
            let configuration = WKPDFConfiguration()
            let pdfData = try await targetWebView.pdf(configuration: configuration)
            guard isCurrent(), !pdfData.isEmpty, pdfData.count <= BridgeValue.maxPrintPDFBytes else {
                return BridgePrintPdfResult(success: false, error: "print_failed")
            }
            return BridgePrintPdfResult(success: true, base64: pdfData.base64EncodedString())
        } catch {
            return BridgePrintPdfResult(success: false, error: "print_failed")
        }
    }

    func printDocument(
        title: String?,
        html: String?,
        in webView: OrvletWKWebView,
        isCurrent: @MainActor () -> Bool
    ) async -> BridgePrintDocumentResult {
        guard !isPrinting else {
            return BridgePrintDocumentResult(success: false, error: "A print job is already in progress.")
        }
        guard let window = webView.window, window.isVisible else {
            return BridgePrintDocumentResult(success: false, error: "No active window is available for printing.")
        }
        isPrinting = true
        defer {
            isPrinting = false
            activePrintLoader?.cancel()
            activePrintLoader = nil
            activePrintRunner = nil
        }

        let targetWebView: WKWebView
        if let html, !html.isEmpty {
            let loader = OffscreenPrintWebViewLoader(frame: NSRect(x: 0, y: 0, width: 816, height: 1056))
            activePrintLoader = loader
            guard await loader.load(html: html), isCurrent() else {
                return BridgePrintDocumentResult(success: false, error: "Could not prepare the document for printing.")
            }
            targetWebView = loader.webView
        } else {
            targetWebView = webView
        }

        guard let liveWindow = webView.window, liveWindow.isVisible, isCurrent() else {
            return BridgePrintDocumentResult(success: false, cancelled: true)
        }

        let signpost = OrvletSignposts.shared.beginPanelPresent(.printDialog)
        let printInfo = (NSPrintInfo.shared.copy() as? NSPrintInfo) ?? NSPrintInfo()
        printInfo.isHorizontallyCentered = true
        printInfo.isVerticallyCentered = false
        let operation = targetWebView.printOperation(with: printInfo)
        operation.showsPrintPanel = true
        operation.showsProgressPanel = true
        if let title, !title.isEmpty {
            operation.jobTitle = title
        }

        let result: BridgePrintDocumentResult = await withCheckedContinuation { continuation in
            let runner = PrintOperationRunner(window: liveWindow) { [weak self] outcome in
                self?.activePrintRunner = nil
                continuation.resume(returning: outcome)
            }
            activePrintRunner = runner
            runner.run(operation, in: liveWindow)
        }
        OrvletSignposts.shared.endPanelPresent(signpost, completed: result.success)
        return result
    }

    nonisolated private static func fileExists(_ path: String) async -> Bool {
        await Task.detached { FileManager.default.fileExists(atPath: path) }.value
    }
}

@MainActor
private final class SharePickerSession: NSObject, @preconcurrency NSSharingServicePickerDelegate, NSSharingServiceDelegate {
    private weak var window: NSWindow?
    private var picker: NSSharingServicePicker?
    private var completion: ((BridgeOperationResult) -> Void)?
    private var closeObserver: (any NSObjectProtocol)?

    init(window: NSWindow, completion: @escaping (BridgeOperationResult) -> Void) {
        self.window = window
        self.completion = completion
        super.init()
        closeObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.willCloseNotification,
            object: window,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.finish(.init(success: false, canceled: true))
            }
        }
    }

    func present(fileURL: URL, relativeTo rect: NSRect, of view: NSView) {
        let picker = NSSharingServicePicker(items: [fileURL])
        picker.delegate = self
        self.picker = picker
        picker.show(relativeTo: rect, of: view, preferredEdge: .minY)
    }

    func cancel() {
        finish(.init(success: false, canceled: true))
    }

    private func finish(_ result: BridgeOperationResult) {
        if let closeObserver {
            NotificationCenter.default.removeObserver(closeObserver)
            self.closeObserver = nil
        }
        picker?.delegate = nil
        picker = nil
        guard let done = completion else { return }
        completion = nil
        done(result)
    }

    func sharingServicePicker(
        _ sharingServicePicker: NSSharingServicePicker,
        didChoose service: NSSharingService?
    ) {
        if service == nil {
            finish(.init(success: true, canceled: true))
        } else {
            finish(.init(success: true))
        }
    }

    func sharingServicePicker(
        _ sharingServicePicker: NSSharingServicePicker,
        delegateFor sharingService: NSSharingService
    ) -> (any NSSharingServiceDelegate)? {
        self
    }

    func sharingService(
        _ sharingService: NSSharingService,
        sourceWindowForShareItems items: [Any],
        sharingContentScope: UnsafeMutablePointer<NSSharingService.SharingContentScope>
    ) -> NSWindow? {
        window
    }
}

@MainActor
private final class OffscreenPrintWebViewLoader: NSObject, WKNavigationDelegate {
    let webView: WKWebView
    private var continuation: CheckedContinuation<Bool, Never>?
    private var timeoutTask: Task<Void, Never>?

    init(frame: NSRect) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        self.webView = WKWebView(frame: frame, configuration: configuration)
        super.init()
        self.webView.navigationDelegate = self
    }

    func load(html: String) async -> Bool {
        await withCheckedContinuation { continuation in
            self.continuation = continuation
            self.timeoutTask = Task { [weak self] in
                try? await Task.sleep(for: .seconds(15))
                self?.finish(false)
            }
            self.webView.loadHTMLString(html, baseURL: nil)
        }
    }

    func cancel() {
        webView.stopLoading()
        finish(false)
    }

    private func finish(_ loaded: Bool) {
        timeoutTask?.cancel()
        timeoutTask = nil
        webView.navigationDelegate = nil
        guard let done = continuation else { return }
        continuation = nil
        done.resume(returning: loaded)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard navigationAction.targetFrame?.isMainFrame == true,
              navigationAction.request.url?.absoluteString == "about:blank" else {
            return .cancel
        }
        return .allow
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finish(true)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        finish(false)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        finish(false)
    }
}

@MainActor
private final class PrintOperationRunner: NSObject {
    private var completion: ((BridgePrintDocumentResult) -> Void)?
    private var closeObserver: (any NSObjectProtocol)?

    init(window: NSWindow, completion: @escaping (BridgePrintDocumentResult) -> Void) {
        self.completion = completion
        super.init()
        closeObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.willCloseNotification,
            object: window,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.finish(BridgePrintDocumentResult(success: false, cancelled: true))
            }
        }
    }

    func run(_ operation: NSPrintOperation, in window: NSWindow) {
        operation.runModal(
            for: window,
            delegate: self,
            didRun: #selector(printOperationDidRun(_:success:contextInfo:)),
            contextInfo: nil
        )
    }

    func cancel() {
        finish(BridgePrintDocumentResult(success: false, cancelled: true))
    }

    @objc func printOperationDidRun(
        _ printOperation: NSPrintOperation,
        success: Bool,
        contextInfo: UnsafeMutableRawPointer?
    ) {
        if success {
            finish(BridgePrintDocumentResult(success: true))
        } else {
            finish(BridgePrintDocumentResult(success: false, cancelled: true))
        }
    }

    private func finish(_ result: BridgePrintDocumentResult) {
        if let closeObserver {
            NotificationCenter.default.removeObserver(closeObserver)
            self.closeObserver = nil
        }
        guard let done = completion else { return }
        completion = nil
        done(result)
    }
}

@MainActor
private final class NotificationCategoryRegistry {
    static let shared = NotificationCategoryRegistry()

    private var order: [String] = []
    private var categories: [String: UNNotificationCategory] = [:]

    func register(
        identifier: String,
        actions: [NotificationActionDescriptor],
        hiddenPreviewsBodyPlaceholder: String?,
        requiresUnlockForActions: Bool,
        on center: UNUserNotificationCenter
    ) {
        let nativeActions: [UNNotificationAction] = actions.map { descriptor in
            var options: UNNotificationActionOptions = []
            switch descriptor.style {
            case .destructive:
                options.insert(.destructive)
            case .authenticationRequired:
                options.insert(.authenticationRequired)
            case .foreground:
                options.insert(.foreground)
            case .default, .none:
                break
            }
            if requiresUnlockForActions {
                options.insert(.authenticationRequired)
            }
            if let textInput = descriptor.textInput, textInput.enabled {
                return UNTextInputNotificationAction(
                    identifier: descriptor.id,
                    title: descriptor.title,
                    options: options,
                    textInputButtonTitle: textInput.buttonTitle,
                    textInputPlaceholder: textInput.placeholder
                )
            }
            return UNNotificationAction(
                identifier: descriptor.id,
                title: descriptor.title,
                options: options
            )
        }

        let category: UNNotificationCategory
        if let placeholder = hiddenPreviewsBodyPlaceholder {
            category = UNNotificationCategory(
                identifier: identifier,
                actions: nativeActions,
                intentIdentifiers: [],
                hiddenPreviewsBodyPlaceholder: placeholder,
                options: [.hiddenPreviewsShowTitle]
            )
        } else {
            category = UNNotificationCategory(
                identifier: identifier,
                actions: nativeActions,
                intentIdentifiers: [],
                options: []
            )
        }

        categories[identifier] = category
        order.removeAll { $0 == identifier }
        order.append(identifier)
        while order.count > NotificationActionPolicy.maxRegisteredCategories {
            let evicted = order.removeFirst()
            categories.removeValue(forKey: evicted)
        }
        center.setNotificationCategories(Set(categories.values))
    }
}

extension ThemeBackdropSnapshot {
    var nsColor: NSColor {
        let c = rgb
        return NSColor(srgbRed: c.red, green: c.green, blue: c.blue, alpha: 1.0)
    }
}

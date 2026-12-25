import Foundation

public enum BridgeMethod: String, Codable, CaseIterable, Sendable {
    case selectDirectory, selectFile, selectFiles, saveFile
    case openExternal, openInFileManager, openExternalFile, openPrivacyAndSecuritySettings
    case quickLookFile, shareLocalFile, confirmHighRiskApproval, syncWindowUnreadCount, showTaskNotification
    case performHaptic, setTitleBarTheme, getDesktopZoomLevel, setDesktopZoomLevel
    case setWindowTitle, setRepresentedFilename, getSystemTelemetry, setKeepAwake
    case takePendingOrvletLinks, takeOpenedFiles, notifyRendererReady
    case closeWindow, syncMenuShortcuts, setShortcutRecording
    case syncActiveTaskSession, printPageToPdf, printDocument
    case getOpenAtLoginState, setOpenAtLogin, syncWindowTaskMenuSummary, setMenuBarExtraEnabled
    case openNewMainWindow, openAuxiliaryWindow, setNativeWindowTabbing
    case verifyAppLock, keychainStatus, voiceCapabilities
    case browserGuestCreate, browserGuestNavigate, browserGuestDestroy
    case syncThemeBackdrop

    fileprivate var requiredKeys: Set<String> {
        switch self {
        case .selectDirectory, .selectFile, .selectFiles, .getDesktopZoomLevel,
             .getSystemTelemetry, .takePendingOrvletLinks, .takeOpenedFiles, .notifyRendererReady,
             .closeWindow, .getOpenAtLoginState,
             .setRepresentedFilename, .syncActiveTaskSession, .printPageToPdf, .printDocument,
             .openNewMainWindow, .keychainStatus, .voiceCapabilities, .browserGuestCreate:
            []
        case .saveFile: ["suggestedName", "base64"]
        case .openExternal: ["url"]
        case .openInFileManager, .openExternalFile, .quickLookFile, .shareLocalFile: ["path"]
        case .openPrivacyAndSecuritySettings: ["pane"]
        case .confirmHighRiskApproval, .verifyAppLock: ["reason"]
        case .syncWindowUnreadCount: ["count"]
        case .showTaskNotification: ["taskId", "status", "title", "body", "deliverWhenActive", "playSound", "soundChoice", "dockBounce"]
        case .performHaptic: ["pattern"]
        case .setTitleBarTheme: ["theme"]
        case .setDesktopZoomLevel: ["zoomLevel"]
        case .setWindowTitle: ["title"]
        case .setKeepAwake, .setShortcutRecording: ["active"]
        case .syncMenuShortcuts: ["bindings"]
        case .setOpenAtLogin, .setMenuBarExtraEnabled, .setNativeWindowTabbing: ["enabled"]
        case .syncWindowTaskMenuSummary: ["waiting", "running", "unread", "recent"]
        case .openAuxiliaryWindow: ["role"]
        case .browserGuestNavigate: ["guestId", "url"]
        case .browserGuestDestroy: ["guestId"]
        case .syncThemeBackdrop: ["backgroundHex", "appearance"]
        }
    }

    fileprivate var allowedKeys: Set<String> {
        switch self {
        case .setRepresentedFilename: ["path"]
        case .syncActiveTaskSession: ["sessionId"]
        case .printPageToPdf: ["html", "pageWidth", "pageHeight"]
        case .printDocument: ["title", "html"]
        case .openNewMainWindow: ["workspaceKey"]
        case .openAuxiliaryWindow: ["role", "taskId"]
        case .showTaskNotification: requiredKeys.union(["actions", "requestId", "redactWhenLocked"])
        case .browserGuestCreate: ["url", "partition"]
        default: requiredKeys
        }
    }
}

public enum NotificationSoundPlan: Equatable, Sendable {
    case none
    case userNotification(soundName: String)
    case customFile(fileName: String)
}

public enum LocalFileValidationError: Error, Equatable, Sendable {
    case invalidPath
    case notFound
    case notRegularFile
    case notReadable

    public var message: String {
        switch self {
        case .invalidPath: "The file path is invalid."
        case .notFound: "The file was not found."
        case .notRegularFile: "Only local regular files can be shared."
        case .notReadable: "The file cannot be read."
        }
    }
}

public enum BridgeValue {
    public static let maxSaveBytes = 16 * 1024 * 1024
    public static let maxPrintHTMLBytes = 16 * 1024 * 1024
    public static let maxPrintPDFBytes = 32 * 1024 * 1024
    public static let maxCustomNotificationSoundBytes = 20 * 1024 * 1024

    public static func isText(_ value: String, maxLength: Int, multiline: Bool = false) -> Bool {
        value.utf8.count <= maxLength && !value.unicodeScalars.contains {
            CharacterSet.controlCharacters.contains($0) && !(multiline && "\n\r\t".unicodeScalars.contains($0))
        }
    }

    public static func isAbsolutePath(_ path: String) -> Bool {
        path.hasPrefix("/") && !path.contains("\\") && isText(path, maxLength: 4096)
            && !path.split(separator: "/").contains { $0 == "." || $0 == ".." }
    }

    public static func isFileName(_ name: String) -> Bool {
        !name.isEmpty && name != "." && name != ".." && !name.contains("/")
            && !name.contains("\\") && isText(name, maxLength: 255)
    }

    public static func isPrintHTML(_ html: String) -> Bool {
        html.utf8.count <= maxPrintHTMLBytes && !html.unicodeScalars.contains("\0")
    }

    /// Validates that `path` points to an existing readable regular local file (rejects missing files,
    /// directories, symlinks, traversal, relative paths, and remote identifiers).
    public static func validateLocalRegularFilePath(
        _ path: String,
        fileManager: FileManager = .default
    ) -> Result<URL, LocalFileValidationError> {
        guard isAbsolutePath(path) else { return .failure(.invalidPath) }
        guard let attributes = try? fileManager.attributesOfItem(atPath: path) else {
            return .failure(.notFound)
        }
        guard let fileType = attributes[.type] as? FileAttributeType,
              fileType == .typeRegular else {
            return .failure(.notRegularFile)
        }
        guard fileManager.isReadableFile(atPath: path) else {
            return .failure(.notReadable)
        }
        return .success(URL(fileURLWithPath: path))
    }

    /// Resolves an optional path for `NSWindow.representedURL`: returns a file URL only when `path`
    /// is a valid absolute path to an existing local regular file or directory, else `nil`.
    public static func resolveRepresentedLocalURL(
        for path: String?,
        fileManager: FileManager = .default
    ) -> URL? {
        guard let path, !path.isEmpty, isAbsolutePath(path) else { return nil }
        guard fileManager.fileExists(atPath: path) else { return nil }
        let url = URL(fileURLWithPath: path)
        let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey])
        guard values?.isRegularFile == true || values?.isDirectory == true else { return nil }
        return url
    }

    public static func customNotificationSoundFileName(for choice: String) -> String? {
        guard choice.hasPrefix("file:") else { return nil }
        let fileName = String(choice.dropFirst("file:".count))
        guard !fileName.contains("/"),
              !fileName.contains("\\"),
              !fileName.contains(".."),
              fileName.range(
                  of: #"^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:wav|mp3|m4a|aiff|aif|caf|aac)$"#,
                  options: .regularExpression
              ) != nil else { return nil }
        return fileName
    }

    public static func isNotificationSoundChoice(_ choice: String) -> Bool {
        if choice == "default" || choice == "classic" || choice == "none" { return true }
        if choice.hasPrefix("system:") {
            let name = String(choice.dropFirst("system:".count))
            return name.range(of: #"^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$"#, options: .regularExpression) != nil
        }
        return customNotificationSoundFileName(for: choice) != nil
    }

    /// Maps a validated renderer sound choice to its honest native playback plan.
    public static func notificationSoundPlan(for choice: String, playSound: Bool) -> NotificationSoundPlan {
        guard playSound, isNotificationSoundChoice(choice), choice != "none" else { return .none }
        if choice == "default" { return .userNotification(soundName: "task-notification-pop.mp3") }
        if choice == "classic" { return .userNotification(soundName: "classic-chime.wav") }
        if choice.hasPrefix("system:") {
            return .userNotification(soundName: "\(choice.dropFirst("system:".count)).aiff")
        }
        if let fileName = customNotificationSoundFileName(for: choice) {
            return .customFile(fileName: fileName)
        }
        return .none
    }

    /// Maps a validated renderer sound choice to the file name resolved by `UNNotificationSound(named:)`,
    /// or `nil` when silent or when a custom `file:` sound must be played via `NSSound` instead.
    public static func notificationSoundFileName(for choice: String, playSound: Bool) -> String? {
        guard case .userNotification(let soundName) = notificationSoundPlan(for: choice, playSound: playSound) else {
            return nil
        }
        return soundName
    }

    public static func defaultCustomNotificationSoundDirectories(
        homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser,
        applicationSupportDirectory: URL? = try? FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: false
        )
    ) -> [URL] {
        var directories = [
            homeDirectory.appending(path: ".orvlet/notification-sounds", directoryHint: .isDirectory),
        ]
        if let support = applicationSupportDirectory {
            directories.append(
                support.appending(path: "OrvletMac/data/.orvlet/notification-sounds", directoryHint: .isDirectory)
            )
            directories.append(
                support.appending(path: "Orvlet/notification-sounds", directoryHint: .isDirectory)
            )
        }
        return directories
    }

    /// Resolves a validated `file:<uuid>.<ext>` sound choice to an existing regular, non-symlink audio file.
    public static func resolveCustomNotificationSoundURL(
        choice: String,
        searchDirectories: [URL] = defaultCustomNotificationSoundDirectories(),
        fileManager: FileManager = .default
    ) -> URL? {
        guard let fileName = customNotificationSoundFileName(for: choice) else { return nil }
        for directory in searchDirectories {
            let candidate = directory.appending(path: fileName, directoryHint: .notDirectory)
            guard let attributes = try? fileManager.attributesOfItem(atPath: candidate.path),
                  let fileType = attributes[.type] as? FileAttributeType,
                  fileType == .typeRegular,
                  let size = (attributes[.size] as? NSNumber)?.intValue,
                  size > 0,
                  size <= maxCustomNotificationSoundBytes else { continue }
            return candidate
        }
        return nil
    }
}

public enum BridgeRequestError: Error {
    case invalidMessage
}

public struct BridgeRequest: Codable, Sendable {
    public let method: BridgeMethod
    public let params: Parameters

    private struct Key: CodingKey {
        let stringValue: String
        var intValue: Int? { nil }
        init(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { return nil }
    }

    private enum CodingKeys: String, CodingKey { case method, params }

    public init(from decoder: any Decoder) throws {
        let root = try decoder.container(keyedBy: Key.self)
        guard Set(root.allKeys.map(\.stringValue)) == ["method", "params"] else {
            throw BridgeRequestError.invalidMessage
        }
        let values = try decoder.container(keyedBy: CodingKeys.self)
        method = try values.decode(BridgeMethod.self, forKey: .method)
        let raw = try root.nestedContainer(keyedBy: Key.self, forKey: Key(stringValue: "params"))
        let presentKeys = Set(raw.allKeys.map(\.stringValue))
        guard method.requiredKeys.isSubset(of: presentKeys),
              presentKeys.isSubset(of: method.allowedKeys) else {
            throw BridgeRequestError.invalidMessage
        }
        params = try values.decode(Parameters.self, forKey: .params)
        guard params.isValid(for: method) else { throw BridgeRequestError.invalidMessage }
    }

    public static func decode(_ body: Any) throws -> Self {
        guard JSONSerialization.isValidJSONObject(body) else { throw BridgeRequestError.invalidMessage }
        return try JSONDecoder().decode(Self.self, from: JSONSerialization.data(withJSONObject: body))
    }

    public struct Parameters: Codable, Sendable {
        public let path: String?
        public let url: String?
        public let pane: PrivacyPane?
        public let reason: String?
        public let count: Int?
        public let taskId: String?
        public let status: NotificationStatus?
        public let title: String?
        public let body: String?
        public let deliverWhenActive: Bool?
        public let playSound: Bool?
        public let soundChoice: String?
        public let dockBounce: Bool?
        public let active: Bool?
        public let enabled: Bool?
        public let pattern: Haptic?
        public let theme: Theme?
        public let zoomLevel: Double?
        public let suggestedName: String?
        public let base64: String?
        public let bindings: [String: [String]]?
        public let sessionId: String?
        public let html: String?
        public let pageWidth: Double?
        public let pageHeight: Double?
        public let waiting: [TaskMenuEntry]?
        public let running: [TaskMenuEntry]?
        public let unread: [TaskMenuEntry]?
        public let recent: [TaskMenuEntry]?
        public let workspaceKey: String?
        public let role: WindowRole?
        public let actions: [NotificationActionDescriptor]?
        public let requestId: String?
        public let redactWhenLocked: Bool?
        public let guestId: String?
        public let partition: String?
        public let backgroundHex: String?
        public let appearance: ThemeBackdropAppearance?

        public enum PrivacyPane: String, Codable, Sendable { case filesAndFolders, fullDiskAccess }
        public enum NotificationStatus: String, Codable, Sendable {
            case completed, failed
            case permissionRequest = "permission_request"
            case elicitationRequest = "elicitation_request"
            case feedbackUpdate = "feedback_update"
        }
        public enum Haptic: String, Codable, Sendable { case alignment, levelChange, generic }
        public enum Theme: String, Codable, Sendable { case light, dim, dark, system }

        fileprivate func isValid(for method: BridgeMethod) -> Bool {
            switch method {
            case .openInFileManager, .openExternalFile, .quickLookFile, .shareLocalFile:
                return path.map(BridgeValue.isAbsolutePath) == true
            case .setRepresentedFilename:
                return path.map(BridgeValue.isAbsolutePath) ?? true
            case .openExternal: return url.flatMap(NavigationPolicy.externalURL) != nil
            case .openPrivacyAndSecuritySettings: return pane != nil
            case .confirmHighRiskApproval: return Self.valid(reason, max: 512)
            case .verifyAppLock: return reason.map(AppLockPolicy.isValidReason) == true
            case .syncWindowUnreadCount: return count.map { (0...Int(Int32.max)).contains($0) } == true
            case .showTaskNotification:
                return Self.valid(taskId, max: 256) && status != nil && Self.valid(title, max: 512)
                    && body.map { BridgeValue.isText($0, maxLength: 4096, multiline: true) } == true
                    && deliverWhenActive != nil && playSound != nil
                    && soundChoice.map(BridgeValue.isNotificationSoundChoice) == true
                    && dockBounce != nil
                    && (actions.map(NotificationActionPolicy.isValidActions) ?? true)
                    && (requestId.map(NotificationActionPolicy.isValidRequestID) ?? true)
            case .performHaptic: return pattern != nil
            case .setTitleBarTheme: return theme != nil
            case .setDesktopZoomLevel: return zoomLevel.map { $0.isFinite && (-3...5).contains($0) } == true
            case .setWindowTitle: return Self.valid(title, max: 512)
            case .setKeepAwake, .setShortcutRecording: return active != nil
            case .setOpenAtLogin, .setMenuBarExtraEnabled, .setNativeWindowTabbing: return enabled != nil
            case .syncMenuShortcuts:
                return bindings.map(MenuShortcutParser.isValidOverrideMap) == true
            case .syncActiveTaskSession:
                return sessionId.map(HandoffPolicy.isValidTaskID) ?? true
            case .printPageToPdf:
                let validHTML = html.map(BridgeValue.isPrintHTML) ?? true
                let validWidth = pageWidth.map { $0.isFinite && (72...14_400).contains($0) } ?? true
                let validHeight = pageHeight.map { $0.isFinite && (72...14_400).contains($0) } ?? true
                return validHTML && validWidth && validHeight
            case .printDocument:
                let validTitle = title.map { BridgeValue.isText($0, maxLength: 512) } ?? true
                let validHTML = html.map(BridgeValue.isPrintHTML) ?? true
                return validTitle && validHTML
            case .syncWindowTaskMenuSummary:
                guard let waiting, let running, let unread, let recent else { return false }
                return WindowTaskMenuSummary(
                    waiting: waiting,
                    running: running,
                    unread: unread,
                    recent: recent
                ).isValid
            case .openNewMainWindow:
                return workspaceKey.map(WindowRegistry.isValidWorkspaceKey) ?? true
            case .openAuxiliaryWindow:
                guard let role, role.isAuxiliary else { return false }
                return taskId.map(HandoffPolicy.isValidTaskID) ?? true
            case .browserGuestCreate:
                let validURL = url.map { BrowserGuestNavigationPolicy.allowedURL($0) != nil } ?? true
                let validPartition = partition.map(BrowserGuestNavigationPolicy.isValidPartition) ?? true
                return validURL && validPartition
            case .browserGuestNavigate:
                return guestId.map(BrowserGuestNavigationPolicy.isValidGuestID) == true
                    && url.map { BrowserGuestNavigationPolicy.allowedURL($0) != nil } == true
            case .browserGuestDestroy:
                return guestId.map(BrowserGuestNavigationPolicy.isValidGuestID) == true
            case .syncThemeBackdrop:
                return backgroundHex.map(ThemeBackdropCache.isValidHex) == true && appearance != nil
            case .saveFile:
                return suggestedName.map(BridgeValue.isFileName) == true
                    && base64.map { $0.utf8.count <= ((BridgeValue.maxSaveBytes + 2) / 3) * 4 } == true
            default: return true
            }
        }

        private static func valid(_ text: String?, max: Int) -> Bool {
            text.map { !$0.isEmpty && BridgeValue.isText($0, maxLength: max) } == true
        }
    }
}

public struct BridgeOperationResult: Codable, Sendable {
    public let success: Bool
    public var error: String? = nil
    public var canceled: Bool? = nil
    public var path: String? = nil

    public init(success: Bool, error: String? = nil, canceled: Bool? = nil, path: String? = nil) {
        self.success = success
        self.error = error
        self.canceled = canceled
        self.path = path
    }
}

public struct BridgePrintPdfResult: Codable, Equatable, Sendable {
    public let success: Bool
    public var base64: String? = nil
    public var error: String? = nil

    public init(success: Bool, base64: String? = nil, error: String? = nil) {
        self.success = success
        self.base64 = base64
        self.error = error
    }
}

public struct BridgePrintDocumentResult: Codable, Equatable, Sendable {
    public let success: Bool
    public var cancelled: Bool? = nil
    public var error: String? = nil

    public init(success: Bool, cancelled: Bool? = nil, error: String? = nil) {
        self.success = success
        self.cancelled = cancelled
        self.error = error
    }
}

public struct BridgeApprovalResult: Codable, Sendable {
    public enum Method: String, Codable, Sendable {
        case touchID = "touch-id"
        case deviceOwner = "device-owner"
        case unavailable
    }

    public let approved: Bool
    public let method: Method

    public init(approved: Bool, method: Method) {
        self.approved = approved
        self.method = method
    }
}

public struct BridgeZoomState: Codable, Sendable {
    public let zoomLevel: Double
    public init(zoomLevel: Double) { self.zoomLevel = zoomLevel }
}

public struct BridgeOpenResult: Codable, Sendable {
    public let opened: Bool
    public init(opened: Bool) { self.opened = opened }
}

public struct BridgeWindowOpenResult: Codable, Equatable, Sendable {
    public let windowId: String
    public init(windowId: String) { self.windowId = windowId }
}

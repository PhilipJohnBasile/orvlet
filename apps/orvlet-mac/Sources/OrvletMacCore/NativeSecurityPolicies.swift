import CryptoKit
import Foundation
import LocalAuthentication
import Security

// MARK: - MAC-17: Actionable Notification Models & Policy

public struct NotificationActionTextInput: Codable, Equatable, Sendable {
    public static let defaultButtonTitle = "Send"
    public static let defaultPlaceholder = "Reply…"
    public static let maxButtonTitleLength = 64
    public static let maxPlaceholderLength = 128

    public let enabled: Bool
    public let buttonTitle: String
    public let placeholder: String

    public init(
        enabled: Bool = true,
        buttonTitle: String = NotificationActionTextInput.defaultButtonTitle,
        placeholder: String = NotificationActionTextInput.defaultPlaceholder
    ) {
        self.enabled = enabled
        self.buttonTitle = buttonTitle
        self.placeholder = placeholder
    }

    private struct Key: CodingKey {
        let stringValue: String
        var intValue: Int? { nil }
        init(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    private enum CodingKeys: String, CodingKey { case buttonTitle, placeholder }

    public init(from decoder: any Decoder) throws {
        if let single = try? decoder.singleValueContainer(), let boolValue = try? single.decode(Bool.self) {
            self.enabled = boolValue
            self.buttonTitle = Self.defaultButtonTitle
            self.placeholder = Self.defaultPlaceholder
            return
        }
        let raw = try decoder.container(keyedBy: Key.self)
        let keys = Set(raw.allKeys.map(\.stringValue))
        guard keys.isSubset(of: ["buttonTitle", "placeholder"]) else {
            throw BridgeRequestError.invalidMessage
        }
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let title = try container.decodeIfPresent(String.self, forKey: .buttonTitle) ?? Self.defaultButtonTitle
        let hint = try container.decodeIfPresent(String.self, forKey: .placeholder) ?? Self.defaultPlaceholder
        guard !title.isEmpty,
              BridgeValue.isText(title, maxLength: Self.maxButtonTitleLength),
              BridgeValue.isText(hint, maxLength: Self.maxPlaceholderLength) else {
            throw BridgeRequestError.invalidMessage
        }
        self.enabled = true
        self.buttonTitle = title
        self.placeholder = hint
    }

    public func encode(to encoder: any Encoder) throws {
        if !enabled {
            var container = encoder.singleValueContainer()
            try container.encode(false)
            return
        }
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(buttonTitle, forKey: .buttonTitle)
        try container.encode(placeholder, forKey: .placeholder)
    }

    public var isValid: Bool {
        !buttonTitle.isEmpty
            && BridgeValue.isText(buttonTitle, maxLength: Self.maxButtonTitleLength)
            && BridgeValue.isText(placeholder, maxLength: Self.maxPlaceholderLength)
    }
}

public struct NotificationActionDescriptor: Codable, Equatable, Sendable {
    public enum Style: String, Codable, Equatable, Sendable {
        case `default`
        case destructive
        case authenticationRequired
        case foreground
    }

    public static let maxIDLength = 128
    public static let maxTitleLength = 80

    public let id: String
    public let title: String
    public let style: Style?
    public let textInput: NotificationActionTextInput?

    public init(
        id: String,
        title: String,
        style: Style? = nil,
        textInput: NotificationActionTextInput? = nil
    ) {
        self.id = id
        self.title = title
        self.style = style
        self.textInput = textInput
    }

    private struct Key: CodingKey {
        let stringValue: String
        var intValue: Int? { nil }
        init(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    private enum CodingKeys: String, CodingKey { case id, title, style, textInput }

    public init(from decoder: any Decoder) throws {
        let raw = try decoder.container(keyedBy: Key.self)
        let present = Set(raw.allKeys.map(\.stringValue))
        guard Set(["id", "title"]).isSubset(of: present),
              present.isSubset(of: ["id", "title", "style", "textInput"]) else {
            throw BridgeRequestError.invalidMessage
        }
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        title = try container.decode(String.self, forKey: .title)
        style = try container.decodeIfPresent(Style.self, forKey: .style)
        textInput = try container.decodeIfPresent(NotificationActionTextInput.self, forKey: .textInput)
        guard isValid else { throw BridgeRequestError.invalidMessage }
    }

    public var usesTextInput: Bool {
        textInput?.enabled == true
    }

    public var isValid: Bool {
        !id.isEmpty
            && id == id.trimmingCharacters(in: .whitespacesAndNewlines)
            && BridgeValue.isText(id, maxLength: Self.maxIDLength)
            && !id.hasPrefix("com.apple.UNNotification")
            && !title.isEmpty
            && BridgeValue.isText(title, maxLength: Self.maxTitleLength)
            && (textInput?.isValid ?? true)
    }
}

public struct NotificationActionEventPayload: Codable, Equatable, Sendable {
    public let taskId: String
    public let requestId: String?
    public let actionId: String
    public let replyText: String?

    public init(taskId: String, requestId: String? = nil, actionId: String, replyText: String? = nil) {
        self.taskId = taskId
        self.requestId = requestId
        self.actionId = actionId
        self.replyText = replyText
    }

    public func dictionaryRepresentation() -> [String: Any] {
        var result: [String: Any] = [
            "taskId": taskId,
            "actionId": actionId,
        ]
        if let requestId {
            result["requestId"] = requestId
        }
        if let replyText {
            result["replyText"] = replyText
        }
        return result
    }
}

public struct ResolvedNotificationContent: Equatable, Sendable {
    public let title: String
    public let body: String
    public let actions: [NotificationActionDescriptor]
    public let categoryIdentifier: String?
    public let hiddenPreviewsBodyPlaceholder: String?
    public let requiresUnlockForActions: Bool

    public init(
        title: String,
        body: String,
        actions: [NotificationActionDescriptor],
        categoryIdentifier: String?,
        hiddenPreviewsBodyPlaceholder: String?,
        requiresUnlockForActions: Bool
    ) {
        self.title = title
        self.body = body
        self.actions = actions
        self.categoryIdentifier = categoryIdentifier
        self.hiddenPreviewsBodyPlaceholder = hiddenPreviewsBodyPlaceholder
        self.requiresUnlockForActions = requiresUnlockForActions
    }
}

public enum NotificationResponseRoute: Equatable, Sendable {
    case defaultClick(taskId: String, windowId: String?)
    case action(payload: NotificationActionEventPayload, windowId: String?)
}

public enum NotificationActionPolicy {
    public static let maxActions = 4
    public static let maxRequestIDLength = 512
    public static let maxReplyChars = 4_000
    public static let maxRegisteredCategories = 32
    public static let redactedTitle = "Orvlet"
    public static let redactedBody = "A task needs your attention. Unlock Orvlet to see it."
    public static let defaultActionIdentifier = "com.apple.UNNotificationDefaultActionIdentifier"
    public static let dismissActionIdentifier = "com.apple.UNNotificationDismissActionIdentifier"

    public static func isValidActions(_ actions: [NotificationActionDescriptor]) -> Bool {
        guard actions.count <= maxActions else { return false }
        var seen = Set<String>()
        for action in actions {
            guard action.isValid, seen.insert(action.id).inserted else { return false }
        }
        return true
    }

    public static func isValidRequestID(_ requestId: String) -> Bool {
        !requestId.isEmpty
            && requestId == requestId.trimmingCharacters(in: .whitespacesAndNewlines)
            && BridgeValue.isText(requestId, maxLength: maxRequestIDLength)
    }

    /// Deterministically identifies a notification category from its action definitions and redaction flag.
    public static func categoryIdentifier(
        for actions: [NotificationActionDescriptor],
        redactWhenLocked: Bool
    ) -> String? {
        guard !actions.isEmpty || redactWhenLocked else { return nil }
        var canonical = redactWhenLocked ? "redacted=1|" : "redacted=0|"
        for action in actions {
            let style = action.style?.rawValue ?? "default"
            let textPart: String
            if let textInput = action.textInput, textInput.enabled {
                textPart = "text:\(textInput.buttonTitle):\(textInput.placeholder)"
            } else {
                textPart = "button"
            }
            canonical += "\(action.id)=\(action.title)=\(style)=\(textPart);"
        }
        let digest = SHA256.hash(data: Data(canonical.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
        return "tools.orvlet.task-action.\(digest)"
    }

    public static func resolveContent(
        title: String,
        body: String,
        actions: [NotificationActionDescriptor],
        redactWhenLocked: Bool,
        isScreenLocked: Bool
    ) -> ResolvedNotificationContent {
        if redactWhenLocked && isScreenLocked {
            // While locked, never expose task title, body, or interactive approval actions.
            return ResolvedNotificationContent(
                title: redactedTitle,
                body: redactedBody,
                actions: [],
                categoryIdentifier: nil,
                hiddenPreviewsBodyPlaceholder: redactedBody,
                requiresUnlockForActions: true
            )
        }
        let categoryID = categoryIdentifier(for: actions, redactWhenLocked: redactWhenLocked)
        return ResolvedNotificationContent(
            title: title,
            body: body,
            actions: actions,
            categoryIdentifier: categoryID,
            hiddenPreviewsBodyPlaceholder: redactWhenLocked ? redactedBody : nil,
            requiresUnlockForActions: redactWhenLocked
        )
    }

    public static func sanitizeReplyText(_ raw: String?) -> String? {
        guard let raw else { return nil }
        guard !raw.unicodeScalars.contains("\0") else { return nil }
        let cleaned = String(raw.unicodeScalars.filter { scalar in
            !CharacterSet.controlCharacters.contains(scalar) || "\n\r\t".unicodeScalars.contains(scalar)
        })
        let trimmed = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if cleaned.count <= maxReplyChars {
            return cleaned
        }
        return String(cleaned.prefix(maxReplyChars))
    }

    public static func parseResponse(
        actionIdentifier: String,
        userInfo: [AnyHashable: Any],
        userText: String? = nil
    ) -> NotificationResponseRoute? {
        guard let taskId = userInfo["taskId"] as? String,
              HandoffPolicy.isValidTaskID(taskId) else {
            return nil
        }
        let windowId = (userInfo["windowId"] as? String).flatMap {
            WindowRegistry.isValidWindowID($0) ? $0 : nil
        }
        if actionIdentifier == defaultActionIdentifier {
            return .defaultClick(taskId: taskId, windowId: windowId)
        }
        if actionIdentifier == dismissActionIdentifier {
            return nil
        }
        guard !actionIdentifier.isEmpty,
              BridgeValue.isText(actionIdentifier, maxLength: NotificationActionDescriptor.maxIDLength) else {
            return nil
        }
        let requestId = (userInfo["requestId"] as? String).flatMap {
            isValidRequestID($0) ? $0 : nil
        }
        let replyText = sanitizeReplyText(userText)
        return .action(
            payload: NotificationActionEventPayload(
                taskId: taskId,
                requestId: requestId,
                actionId: actionIdentifier,
                replyText: replyText
            ),
            windowId: windowId
        )
    }
}

// MARK: - MAC-17: App Lock Verification Policy

public struct BridgeAppLockVerificationResult: Codable, Equatable, Sendable {
    public let authenticated: Bool
    public let method: String?
    public let cancelled: Bool?
    public let error: String?

    public init(
        authenticated: Bool,
        method: String? = nil,
        cancelled: Bool? = nil,
        error: String? = nil
    ) {
        self.authenticated = authenticated
        self.method = method
        self.cancelled = cancelled
        self.error = error
    }
}

public enum AppLockFailureKind: Equatable, Sendable {
    case userCancelled
    case systemCancelled
    case biometryLockout
    case biometryUnavailable
    case passcodeNotSet
    case authenticationFailed
    case alreadyInProgress
    case unavailable
}

public enum AppLockPolicy {
    public static let maxReasonLength = 512

    public static func isValidReason(_ reason: String) -> Bool {
        !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && BridgeValue.isText(reason, maxLength: maxReasonLength)
    }

    public static func failClosedResult(
        for kind: AppLockFailureKind,
        method: String? = "unavailable"
    ) -> BridgeAppLockVerificationResult {
        switch kind {
        case .userCancelled, .systemCancelled:
            return BridgeAppLockVerificationResult(
                authenticated: false,
                method: method,
                cancelled: true,
                error: nil
            )
        case .biometryLockout:
            return BridgeAppLockVerificationResult(
                authenticated: false,
                method: method,
                cancelled: false,
                error: "Biometric authentication is locked out. Unlock with your macOS password."
            )
        case .biometryUnavailable:
            return BridgeAppLockVerificationResult(
                authenticated: false,
                method: "unavailable",
                cancelled: false,
                error: "Biometric authentication is unavailable on this Mac."
            )
        case .passcodeNotSet:
            return BridgeAppLockVerificationResult(
                authenticated: false,
                method: "unavailable",
                cancelled: false,
                error: "No macOS login password or biometric method is configured."
            )
        case .authenticationFailed:
            return BridgeAppLockVerificationResult(
                authenticated: false,
                method: method,
                cancelled: false,
                error: "Local device authentication failed."
            )
        case .alreadyInProgress:
            return BridgeAppLockVerificationResult(
                authenticated: false,
                method: "unavailable",
                cancelled: false,
                error: "An authentication prompt is already in progress."
            )
        case .unavailable:
            return BridgeAppLockVerificationResult(
                authenticated: false,
                method: "unavailable",
                cancelled: false,
                error: "Local device authentication is unavailable."
            )
        }
    }
}

// MARK: - MAC-17: Keychain Status Policy

public struct BridgeKeychainStatusResult: Codable, Equatable, Sendable {
    public enum Backend: String, Codable, Equatable, Sendable {
        case macosKeychain = "macos-keychain"
        case unavailable
    }

    public let available: Bool
    public let backend: Backend

    public init(available: Bool, backend: Backend) {
        self.available = available
        self.backend = backend
    }
}

public enum KeychainStatusPolicy {
    public static func resolve(osStatus: OSStatus) -> BridgeKeychainStatusResult {
        switch osStatus {
        case errSecSuccess, errSecItemNotFound:
            return BridgeKeychainStatusResult(available: true, backend: .macosKeychain)
        default:
            return BridgeKeychainStatusResult(available: false, backend: .unavailable)
        }
    }

    /// Runs a non-interactive macOS Keychain availability probe (never presents an authorization sheet).
    public static func probeCurrentKeychain() -> BridgeKeychainStatusResult {
        let context = LAContext()
        context.interactionNotAllowed = true
        let query: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: "tools.orvlet.native-mac.keychain-probe",
            kSecAttrAccount: "availability-check",
            kSecMatchLimit: kSecMatchLimitOne,
            kSecUseAuthenticationContext: context,
        ]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        return resolve(osStatus: status)
    }
}

// MARK: - MAC-17: Voice Capabilities Policy

public struct BridgeVoiceCapabilitiesResult: Codable, Equatable, Sendable {
    public let nativeHelperAvailable: Bool
    public let webSpeechFallback: Bool

    public init(nativeHelperAvailable: Bool, webSpeechFallback: Bool = true) {
        self.nativeHelperAvailable = nativeHelperAvailable
        self.webSpeechFallback = webSpeechFallback
    }
}

public enum VoiceCapabilitiesPolicy {
    public static let helperCandidateRelativePaths = [
        "voice/orvlet-voice",
        "orvlet-voice",
    ]

    public static func resolve(
        resourceURL: URL?,
        fileManager: FileManager = .default
    ) -> BridgeVoiceCapabilitiesResult {
        guard let resourceURL else {
            return BridgeVoiceCapabilitiesResult(nativeHelperAvailable: false, webSpeechFallback: true)
        }
        let available = helperCandidateRelativePaths.contains { relative in
            let candidate = resourceURL.appending(path: relative, directoryHint: .notDirectory)
            guard let attrs = try? fileManager.attributesOfItem(atPath: candidate.path),
                  let fileType = attrs[.type] as? FileAttributeType,
                  fileType == .typeRegular else {
                return false
            }
            return fileManager.isExecutableFile(atPath: candidate.path)
        }
        return BridgeVoiceCapabilitiesResult(nativeHelperAvailable: available, webSpeechFallback: true)
    }
}

// MARK: - MAC-17: Isolated Unprivileged Browser Guest Policy

public struct BridgeBrowserGuestResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let guestId: String?
    public let url: String?
    public let error: String?

    public init(ok: Bool, guestId: String? = nil, url: String? = nil, error: String? = nil) {
        self.ok = ok
        self.guestId = guestId
        self.url = url
        self.error = error
    }
}

public enum BrowserGuestNavigationPolicy {
    public static let maxGuestsPerWindow = 8
    public static let maxGuestIDLength = 128
    public static let maxPartitionLength = 128

    public static func isValidGuestID(_ guestId: String) -> Bool {
        !guestId.isEmpty
            && guestId == guestId.trimmingCharacters(in: .whitespacesAndNewlines)
            && BridgeValue.isText(guestId, maxLength: maxGuestIDLength)
    }

    public static func isValidPartition(_ partition: String) -> Bool {
        !partition.isEmpty
            && partition == partition.trimmingCharacters(in: .whitespacesAndNewlines)
            && BridgeValue.isText(partition, maxLength: maxPartitionLength)
    }

    /// Validates an initial or top-level navigation URL for an unprivileged isolated browser guest.
    /// Permits only `http`, `https`, and `about:blank`, rejecting credentials, disallowed schemes,
    /// and the privileged workbench loopback origin.
    public static func allowedURL(_ raw: String, workbenchOrigin: LoopbackOrigin? = nil) -> URL? {
        guard BridgeValue.isText(raw, maxLength: 8192),
              raw == raw.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.contains("\\") else {
            return nil
        }
        if raw == "about:blank" {
            return URL(string: "about:blank")
        }
        guard let components = URLComponents(string: raw),
              components.user == nil,
              components.password == nil,
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty,
              let url = components.url else {
            return nil
        }
        if let workbenchOrigin, workbenchOrigin.contains(url) {
            return nil
        }
        return url
    }
}

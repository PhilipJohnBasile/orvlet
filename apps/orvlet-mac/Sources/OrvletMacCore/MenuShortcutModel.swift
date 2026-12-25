import Foundation

public enum MenuCommandID: String, CaseIterable, Codable, Sendable {
    case newTask
    case newTab
    case closeActiveContext
    case openWorkspace
    case openSettings
    case findInTask
    case toggleSidebar
    case openCommandCenter
    case toggleTerminal
    case zoomIn
    case zoomOut
    case resetZoom
    case reload
    case openAgentManager
    case openNotificationCenter
    case showKeyboardShortcuts

    /// Window-channel commands yield their default binding when another command explicitly claims it.
    public var yieldsDefaultWhenClaimed: Bool {
        switch self {
        case .openSettings, .findInTask, .toggleSidebar, .openCommandCenter,
             .toggleTerminal, .openAgentManager, .openNotificationCenter, .showKeyboardShortcuts:
            return true
        case .newTask, .newTab, .closeActiveContext, .openWorkspace,
             .zoomIn, .zoomOut, .resetZoom, .reload:
            return false
        }
    }

    public var defaultBinding: String {
        switch self {
        case .newTask: "CmdOrCtrl+n"
        case .newTab: "CmdOrCtrl+t"
        case .closeActiveContext: "CmdOrCtrl+w"
        case .openWorkspace: "CmdOrCtrl+o"
        case .openSettings: "CmdOrCtrl+,"
        case .findInTask: "CmdOrCtrl+f"
        case .toggleSidebar: "CmdOrCtrl+b"
        case .openCommandCenter: "CmdOrCtrl+k"
        case .toggleTerminal: "CmdOrCtrl+j"
        case .zoomIn: "CmdOrCtrl+="
        case .zoomOut: "CmdOrCtrl+-"
        case .resetZoom: "CmdOrCtrl+0"
        case .reload: "CmdOrCtrl+r"
        case .openAgentManager: "CmdOrCtrl+Shift+e"
        case .openNotificationCenter: "CmdOrCtrl+Shift+k"
        case .showKeyboardShortcuts: "CmdOrCtrl+/"
        }
    }
}

public struct MenuShortcutModifiers: OptionSet, Hashable, Sendable {
    public let rawValue: Int

    public init(rawValue: Int) {
        self.rawValue = rawValue
    }

    public static let command = MenuShortcutModifiers(rawValue: 1 << 0)
    public static let control = MenuShortcutModifiers(rawValue: 1 << 1)
    public static let option = MenuShortcutModifiers(rawValue: 1 << 2)
    public static let shift = MenuShortcutModifiers(rawValue: 1 << 3)
}

public struct MenuShortcutDescriptor: Hashable, Sendable {
    public let key: String
    public let modifiers: MenuShortcutModifiers

    public init(key: String, modifiers: MenuShortcutModifiers) {
        self.key = key
        self.modifiers = modifiers
    }
}

public enum MenuShortcutParser {
    public static let maxCommandCount = 128
    public static let maxBindingsPerCommand = 8
    public static let maxBindingLength = 64

    private static let singleCharAllowed = CharacterSet(
        charactersIn: "abcdefghijklmnopqrstuvwxyz0123456789[]=-,./;'\\`+"
    )

    private static let namedKeys: Set<String> = [
        "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
        "Home", "End", "PageUp", "PageDown",
        "Delete", "Enter", "Tab", "Escape", "Space",
    ]

    public static func parse(_ raw: String) -> MenuShortcutDescriptor? {
        guard !raw.isEmpty,
              BridgeValue.isText(raw, maxLength: maxBindingLength) else { return nil }
        let tokens = raw.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
        guard let rawKey = tokens.last, !rawKey.isEmpty else { return nil }

        var modifiers: MenuShortcutModifiers = []
        for token in tokens.dropLast() {
            let next: MenuShortcutModifiers
            switch token {
            case "CmdOrCtrl", "Command", "Cmd":
                next = .command
            case "Ctrl", "Control":
                next = .control
            case "Alt", "Option":
                next = .option
            case "Shift":
                next = .shift
            default:
                return nil
            }
            if modifiers.contains(next) { return nil }
            modifiers.insert(next)
        }

        // Menu accelerators on macOS require at least one modifier so plain typing is never stolen.
        guard !modifiers.isEmpty else { return nil }

        guard let key = normalizeKey(rawKey) else { return nil }
        return MenuShortcutDescriptor(key: key, modifiers: modifiers)
    }

    public static func isValidOverrideMap(_ bindings: [String: [String]]) -> Bool {
        guard bindings.count <= maxCommandCount else { return false }
        for (command, list) in bindings {
            guard !command.isEmpty,
                  BridgeValue.isText(command, maxLength: 64),
                  list.count <= maxBindingsPerCommand else { return false }
            for binding in list {
                guard !binding.isEmpty,
                      BridgeValue.isText(binding, maxLength: maxBindingLength) else { return false }
            }
        }
        return true
    }

    private static func normalizeKey(_ rawKey: String) -> String? {
        let aliased: String
        switch rawKey {
        case "Plus", "Equal": aliased = "="
        case "Minus": aliased = "-"
        default: aliased = rawKey
        }
        if namedKeys.contains(aliased) { return aliased }
        guard aliased.count == 1 else { return nil }
        let lowered = aliased.lowercased()
        guard lowered.unicodeScalars.count == 1,
              let scalar = lowered.unicodeScalars.first,
              singleCharAllowed.contains(scalar) else { return nil }
        return lowered == "+" ? "=" : lowered
    }
}

public struct MenuShortcutState: Equatable, Sendable {
    public var overrides: [String: [String]]
    public var isRecording: Bool

    public init(overrides: [String: [String]] = [:], isRecording: Bool = false) {
        self.overrides = overrides
        self.isRecording = isRecording
    }

    /// Resolves the effective shortcut for a SwiftUI menu command.
    /// Returns `nil` while recording, when explicitly unbound (`[]`), or when a window-channel
    /// default has been claimed by an explicit user override on another command.
    public func effectiveShortcut(for command: MenuCommandID) -> MenuShortcutDescriptor? {
        guard !isRecording else { return nil }

        if let explicitList = overrides[command.rawValue] {
            if explicitList.isEmpty {
                return nil
            }
            for raw in explicitList {
                if let parsed = MenuShortcutParser.parse(raw) {
                    return parsed
                }
            }
            // All-invalid override falls back to default (matches specs/keyboard-shortcuts.md).
            return MenuShortcutParser.parse(command.defaultBinding)
        }

        guard let fallback = MenuShortcutParser.parse(command.defaultBinding) else { return nil }
        if command.yieldsDefaultWhenClaimed, isClaimedByOtherOverride(fallback, excluding: command.rawValue) {
            return nil
        }
        return fallback
    }

    private func isClaimedByOtherOverride(_ descriptor: MenuShortcutDescriptor, excluding commandID: String) -> Bool {
        for (otherID, list) in overrides where otherID != commandID {
            for raw in list {
                if MenuShortcutParser.parse(raw) == descriptor {
                    return true
                }
            }
        }
        return false
    }
}

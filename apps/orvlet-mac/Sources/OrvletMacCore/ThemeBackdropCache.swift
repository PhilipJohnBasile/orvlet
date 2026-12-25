import Foundation

public enum ThemeBackdropAppearance: String, Codable, CaseIterable, Equatable, Sendable {
    case light
    case dark
    case dim

    public var isDark: Bool {
        self != .light
    }

    /// Default Orvlet canvas background hex matching `packages/ui/src/styles.css`.
    public var defaultBackgroundHex: String {
        switch self {
        case .light: "#f6f6f7"
        case .dark: "#15171f"
        case .dim: "#262a32"
        }
    }
}

public struct ThemeBackdropRGB: Equatable, Sendable {
    public let red: Double
    public let green: Double
    public let blue: Double

    public init(red: Double, green: Double, blue: Double) {
        self.red = red
        self.green = green
        self.blue = blue
    }
}

public struct ThemeBackdropSnapshot: Codable, Equatable, Sendable {
    public let backgroundHex: String
    public let appearance: ThemeBackdropAppearance

    public init?(backgroundHex: String, appearance: ThemeBackdropAppearance) {
        guard let normalized = ThemeBackdropCache.normalizeHex(backgroundHex) else { return nil }
        self.backgroundHex = normalized
        self.appearance = appearance
    }

    private init(validatedHex: String, appearance: ThemeBackdropAppearance) {
        self.backgroundHex = validatedHex
        self.appearance = appearance
    }

    public static func defaultSnapshot(for appearance: ThemeBackdropAppearance = .dark) -> Self {
        Self(validatedHex: appearance.defaultBackgroundHex, appearance: appearance)
    }

    public var rgb: ThemeBackdropRGB {
        ThemeBackdropCache.parseRGB(backgroundHex) ?? ThemeBackdropRGB(red: 0x15 / 255.0, green: 0x17 / 255.0, blue: 0x1f / 255.0)
    }
}

/// MAC-18: persists the last resolved themed canvas hex and appearance locally so frame 1 paints
/// directly in the user's active theme instead of flashing unstyled system white or gray.
public enum ThemeBackdropCache {
    public static let defaultFileName = "orvlet-mac-theme-backdrop.json"

    public static func defaultURL(storageRoot: URL) -> URL {
        storageRoot.appending(path: defaultFileName, directoryHint: .notDirectory)
    }

    public static func normalizeHex(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed == raw,
              trimmed.utf8.count == 7,
              trimmed.wholeMatch(of: /#[0-9A-Fa-f]{6}/) != nil else {
            return nil
        }
        return trimmed.lowercased()
    }

    public static func isValidHex(_ raw: String) -> Bool {
        normalizeHex(raw) != nil
    }

    public static func parseRGB(_ hex: String) -> ThemeBackdropRGB? {
        guard let normalized = normalizeHex(hex) else { return nil }
        let digits = String(normalized.dropFirst())
        guard let value = UInt32(digits, radix: 16) else { return nil }
        let red = Double((value >> 16) & 0xFF) / 255.0
        let green = Double((value >> 8) & 0xFF) / 255.0
        let blue = Double(value & 0xFF) / 255.0
        return ThemeBackdropRGB(red: red, green: green, blue: blue)
    }

    public static func load(
        from url: URL,
        fallbackAppearance: ThemeBackdropAppearance = .dark,
        fileManager: FileManager = .default
    ) -> ThemeBackdropSnapshot {
        guard fileManager.fileExists(atPath: url.path),
              let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(RawThemeBackdropRecord.self, from: data),
              let snapshot = ThemeBackdropSnapshot(
                  backgroundHex: decoded.backgroundHex,
                  appearance: decoded.appearance
              ) else {
            return .defaultSnapshot(for: fallbackAppearance)
        }
        return snapshot
    }

    public static func save(
        _ snapshot: ThemeBackdropSnapshot,
        to url: URL,
        fileManager: FileManager = .default
    ) throws {
        let directory = url.deletingLastPathComponent()
        try fileManager.createDirectory(
            at: directory,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let payload = try encoder.encode(RawThemeBackdropRecord(
            backgroundHex: snapshot.backgroundHex,
            appearance: snapshot.appearance
        ))
        let temporary = directory.appending(path: ".\(url.lastPathComponent).\(UUID().uuidString).tmp")
        guard fileManager.createFile(
            atPath: temporary.path,
            contents: payload,
            attributes: [.posixPermissions: 0o600]
        ) else {
            throw CocoaError(.fileWriteUnknown)
        }
        do {
            _ = try fileManager.replaceItemAt(url, withItemAt: temporary)
            try? fileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        } catch {
            try? fileManager.removeItem(at: temporary)
            throw error
        }
    }

    private struct RawThemeBackdropRecord: Codable {
        let backgroundHex: String
        let appearance: ThemeBackdropAppearance
    }
}

import Foundation

/// Global clipboard rewrite presets and pure-CPU RFC 8259 JSON validation engine (`Cmd+Shift+Opt+R`)
/// for Orvlet's native macOS menu-bar companion (specs/orvlet-menubar-companion.md).
public enum OrvletClipboardRewritePreset: String, CaseIterable, Identifiable, Sendable, Codable {
    case polishAndConcise = "Polish & Concise"
    case fixGrammar = "Fix Grammar"
    case codeExplainRefactor = "Code Explain & Refactor"
    case extractStrictJSON = "Extract Strict JSON"

    public var id: String { rawValue }
    public var requiresStrictJSON: Bool { self == .extractStrictJSON }

    public var systemInstruction: String {
        switch self {
        case .polishAndConcise:
            return "Rewrite the provided text so it is crisp, concise, and clear while preserving meaning. Output only the rewritten text."
        case .fixGrammar:
            return "Fix grammar, spelling, and punctuation without altering voice or facts. Output only the corrected text."
        case .codeExplainRefactor:
            return "Explain or cleanly refactor the provided code snippet with concise developer clarity. Output only the improved code or explanation."
        case .extractStrictJSON:
            return "Extract structured facts from the provided text as a single valid RFC 8259 JSON object. Output raw JSON only with no markdown fences."
        }
    }
}

public enum OrvletClipboardHotkeySpec: Sendable {
    public static let displayShortcut = "Cmd+Shift+Opt+R"

    public static func isHeadlessOrTestEnvironment(
        arguments: [String] = CommandLine.arguments,
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> Bool {
        let headlessFlags = Set(["--self-test", "--idle-probe", "--capabilities"])
        if arguments.contains(where: { headlessFlags.contains($0) }) { return true }
        return environment["XCTestConfigurationFilePath"] != nil
            || environment["CI"] == "1"
            || environment["ORVLET_HEADLESS"] == "1"
    }
}

public enum OrvletClipboardRewriteError: LocalizedError, Equatable, Sendable {
    case emptyClipboard
    case invalidInput
    case emptyOutput
    case invalidJSONOutput

    public var errorDescription: String? {
        switch self {
        case .emptyClipboard: return "Clipboard has no text to rewrite."
        case .invalidInput: return "Clipboard text contains unsupported NUL characters."
        case .emptyOutput: return "Companion engine returned an empty rewrite."
        case .invalidJSONOutput: return "Output did not validate as strict RFC 8259 JSON; clipboard kept intact."
        }
    }
}

public struct OrvletClipboardRewriteRequest: Sendable, Equatable {
    public let prompt: String
    public let preset: OrvletClipboardRewritePreset
    public let autoKEnabled: Bool
    public let jsonModeEnabled: Bool
    public let tokenLimit: Int

    public init(
        prompt: String,
        preset: OrvletClipboardRewritePreset,
        autoKEnabled: Bool,
        jsonModeEnabled: Bool,
        tokenLimit: Int
    ) {
        self.prompt = prompt
        self.preset = preset
        self.autoKEnabled = autoKEnabled
        self.jsonModeEnabled = jsonModeEnabled
        self.tokenLimit = tokenLimit
    }
}

public struct OrvletClipboardRewriteReply: Sendable, Equatable {
    public let text: String
    public let ttftMilliseconds: Double?
    public let warmState: OrvletWarmDaemonState

    public init(
        text: String,
        ttftMilliseconds: Double? = nil,
        warmState: OrvletWarmDaemonState = .cold
    ) {
        self.text = text
        self.ttftMilliseconds = ttftMilliseconds
        self.warmState = warmState
    }
}

/// Zero-PII telemetry record containing counts and timings only (never clipboard content).
public struct OrvletClipboardRewriteTelemetry: Sendable, Codable, Equatable {
    public let preset: OrvletClipboardRewritePreset
    public let inputCharacterCount: Int
    public let outputCharacterCount: Int
    public let wasTruncated: Bool
    public let latencyMilliseconds: Double
    public let ttftMilliseconds: Double?
    public let jsonValidated: Bool
    public let warmState: OrvletWarmDaemonState
}

public struct OrvletClipboardRewriteResult: Sendable, Equatable {
    public let rewrittenText: String
    public let telemetry: OrvletClipboardRewriteTelemetry
}

public struct OrvletClipboardRewriteEngine: Sendable {
    public static let defaultInputByteLimit = 12_288

    private let inputByteLimit: Int
    private let provider: @Sendable (OrvletClipboardRewriteRequest) async throws -> OrvletClipboardRewriteReply

    public init(
        inputByteLimit: Int = OrvletClipboardRewriteEngine.defaultInputByteLimit,
        provider: @escaping @Sendable (OrvletClipboardRewriteRequest) async throws -> OrvletClipboardRewriteReply
    ) {
        self.inputByteLimit = max(64, inputByteLimit)
        self.provider = provider
    }

    public static func buildBoundedPrompt(
        for rawInput: String,
        preset: OrvletClipboardRewritePreset,
        inputByteLimit: Int = OrvletClipboardRewriteEngine.defaultInputByteLimit
    ) throws -> (prompt: String, boundedInput: String, wasTruncated: Bool) {
        guard !rawInput.utf8.contains(0) else { throw OrvletClipboardRewriteError.invalidInput }
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw OrvletClipboardRewriteError.emptyClipboard }
        let (bounded, truncated) = clampUTF8(trimmed, byteLimit: max(64, inputByteLimit))
        let prompt = """
        \(preset.systemInstruction)

        <input>
        \(bounded)
        </input>

        Output:
        """
        return (prompt, bounded, truncated)
    }

    public static func validateAndNormalizeStrictJSON(_ candidate: String) throws -> String {
        let stripped = stripMarkdownCodeFences(candidate).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !stripped.isEmpty,
              let bytes = stripped.data(using: .utf8),
              let parsed = try? JSONSerialization.jsonObject(with: bytes, options: []),
              JSONSerialization.isValidJSONObject(parsed),
              let normalized = try? JSONSerialization.data(
                  withJSONObject: parsed,
                  options: [.sortedKeys, .withoutEscapingSlashes]
              )
        else {
            throw OrvletClipboardRewriteError.invalidJSONOutput
        }
        return String(decoding: normalized, as: UTF8.self)
    }

    public func rewrite(
        _ rawInput: String,
        preset: OrvletClipboardRewritePreset,
        autoKEnabled: Bool = false,
        jsonModeOverride: Bool = false,
        tokenLimit: Int = 256
    ) async throws -> OrvletClipboardRewriteResult {
        let built = try Self.buildBoundedPrompt(for: rawInput, preset: preset, inputByteLimit: inputByteLimit)
        let useJSON = preset.requiresStrictJSON || jsonModeOverride
        let startNs = DispatchTime.now().uptimeNanoseconds

        let reply = try await provider(
            OrvletClipboardRewriteRequest(
                prompt: built.prompt,
                preset: preset,
                autoKEnabled: autoKEnabled,
                jsonModeEnabled: useJSON,
                tokenLimit: max(1, tokenLimit)
            )
        )
        let elapsedMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
        let sanitized = OrvletCompanionSecurityGuard.displayText(reply.text)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sanitized.isEmpty else { throw OrvletClipboardRewriteError.emptyOutput }

        let finalOutput: String
        let validatedJSON: Bool
        if useJSON {
            finalOutput = OrvletCompanionSecurityGuard.displayText(try Self.validateAndNormalizeStrictJSON(sanitized))
            validatedJSON = true
        } else {
            finalOutput = sanitized
            validatedJSON = false
        }

        let telemetry = OrvletClipboardRewriteTelemetry(
            preset: preset,
            inputCharacterCount: built.boundedInput.count,
            outputCharacterCount: finalOutput.count,
            wasTruncated: built.wasTruncated,
            latencyMilliseconds: elapsedMs,
            ttftMilliseconds: reply.ttftMilliseconds,
            jsonValidated: validatedJSON,
            warmState: reply.warmState
        )
        return OrvletClipboardRewriteResult(rewrittenText: finalOutput, telemetry: telemetry)
    }

    private static func clampUTF8(_ text: String, byteLimit: Int) -> (String, Bool) {
        if text.utf8.count <= byteLimit { return (text, false) }
        var result = ""
        result.reserveCapacity(byteLimit)
        var used = 0
        for scalar in text.unicodeScalars {
            let width = scalar.utf8.count
            if used + width > byteLimit { break }
            result.unicodeScalars.append(scalar)
            used += width
        }
        return (result, true)
    }

    private static func stripMarkdownCodeFences(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("```") else { return trimmed }
        var lines = trimmed.components(separatedBy: .newlines)
        if !lines.isEmpty && lines[0].trimmingCharacters(in: .whitespaces).hasPrefix("```") {
            lines.removeFirst()
        }
        if let last = lines.last, last.trimmingCharacters(in: .whitespaces) == "```" {
            lines.removeLast()
        }
        return lines.joined(separator: "\n")
    }
}

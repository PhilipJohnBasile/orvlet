import Foundation

/// Feature 9: Verified Bo8 Sub-600ms Adaptive Test-Time Compute Bridge
/// (specs/orvlet-menubar-companion.md). Pure CPU command planner and telemetry parser.
public struct OrvletBo8RunResult: Sendable, Codable, Equatable {
    public var text: String
    public var verified: Bool
    public var domain: String
    public var kUsed: Int
    public var earlyExit: Bool
    public var wallMilliseconds: Double
    public var verifierMilliseconds: Double

    public var badgeText: String {
        verified ? OrvletBo8Bridge.verifiedBadgeText : OrvletBo8Bridge.unverifiedFallbackBadgeText
    }

    public var telemetryLine: String {
        String(
            format: "%@ | domain=%@ | K=%d%@ | wall=%.1f ms (verifier %.2f ms)",
            badgeText,
            domain,
            kUsed,
            earlyExit ? " early-exit" : "",
            wallMilliseconds,
            verifierMilliseconds
        )
    }
}

public struct OrvletBo8CommandPlan: Sendable, Equatable {
    public var executable: URL
    public var arguments: [String]
    public var workingDirectory: URL
    public var environment: [String: String]
}

public enum OrvletBo8Bridge: Sendable {
    public static let verifiedBadgeText = "Bo8 Verified (0.0% FPR)"
    public static let unverifiedFallbackBadgeText = "Bo8 Unverified Fallback"
    public static let defaultLoopbackEndpoint = "http://127.0.0.1:8115"

    public enum BridgeError: LocalizedError, Equatable, Sendable {
        case emptyPrompt
        case invalidJSONOutput

        public var errorDescription: String? {
            switch self {
            case .emptyPrompt: return "Enter a non-empty prompt for Verified Bo8 test-time compute."
            case .invalidJSONOutput: return "Bo8 engine did not return valid JSON telemetry."
            }
        }
    }

    public static func buildSolvePlan(
        workingDirectory: URL,
        executable: URL,
        prompt: String,
        domain: OrvletBo8VerifierDomain,
        endpointURL: String = defaultLoopbackEndpoint,
        tokenLimit: Int = 256,
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) throws -> OrvletBo8CommandPlan {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !prompt.utf8.contains(0) else { throw BridgeError.emptyPrompt }
        let resolved = domain.resolvedEngineDomain(forPrompt: trimmed)
        let bounded = min(2048, max(1, tokenLimit))
        var env = OrvletCompanionSecurityGuard.scrubChildEnv(environment)
        env["PYTHONNOUSERSITE"] = "1"
        return OrvletBo8CommandPlan(
            executable: executable,
            arguments: [
                "foundry", "evaluate",
                "--endpoint", endpointURL,
                "--domain", resolved,
                "--max-tokens", String(bounded),
                "--prompt", trimmed,
            ],
            workingDirectory: workingDirectory,
            environment: env
        )
    }

    public static func parseSolveOutput(_ data: Data) throws -> OrvletBo8RunResult {
        guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rawText = obj["text"] as? String
        else { throw BridgeError.invalidJSONOutput }
        return OrvletBo8RunResult(
            text: OrvletCompanionSecurityGuard.displayText(rawText),
            verified: obj["verified"] as? Bool == true,
            domain: OrvletCompanionSecurityGuard.displayText((obj["domain"] as? String) ?? "auto"),
            kUsed: (obj["k_used"] as? NSNumber)?.intValue ?? 1,
            earlyExit: obj["early_exit"] as? Bool == true,
            wallMilliseconds: (obj["wall_ms"] as? NSNumber)?.doubleValue ?? 0.0,
            verifierMilliseconds: (obj["verifier_ms"] as? NSNumber)?.doubleValue ?? 0.0
        )
    }
}

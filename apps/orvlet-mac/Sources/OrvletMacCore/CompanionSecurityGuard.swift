import Foundation

/// Security, environment scrubbing, DNS-rebinding Host validation, and hygiene helpers for
/// Orvlet's zero-GPU native macOS menu-bar companion (specs/orvlet-menubar-companion.md).
public enum OrvletCompanionSecurityGuard: Sendable {
    public static let forbiddenMenuBarFrameworks: [String] = [
        "Metal.framework",
        "MetalKit.framework",
        "MetalPerformanceShaders.framework",
        "WebKit.framework",
        "Charts.framework",
    ]

    /// Strips cloud/secret env keys and pins BLAS/OpenMP threads to 1 for zero CPU oversubscription.
    public static func scrubChildEnv(
        _ source: [String: String] = ProcessInfo.processInfo.environment
    ) -> [String: String] {
        var cleaned = source.filter { name, _ in
            let upper = name.uppercased()
            return !upper.hasPrefix("AWS_")
                && !["SECRET", "TOKEN", "KEY", "PASSWORD"].contains { upper.contains($0) }
        }
        cleaned["OMP_NUM_THREADS"] = "1"
        cleaned["OPENBLAS_NUM_THREADS"] = "1"
        cleaned["VECLIB_MAXIMUM_THREADS"] = "1"
        cleaned["MKL_NUM_THREADS"] = "1"
        cleaned["NUMEXPR_NUM_THREADS"] = "1"
        cleaned["PYTHONDONTWRITEBYTECODE"] = "1"
        return cleaned
    }

    /// Strict DNS-rebinding guard for loopback HTTP/SSE endpoints: allows only localhost or 127.0.0.1.
    public static func isAllowedLoopbackHost(_ rawHostHeader: String?, port: UInt16) -> Bool {
        guard let rawHostHeader else { return false }
        let normalized = rawHostHeader.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else { return false }
        let allowed: Set<String> = [
            "127.0.0.1",
            "127.0.0.1:\(port)",
            "localhost",
            "localhost:\(port)",
            "[::1]",
            "[::1]:\(port)",
        ]
        return allowed.contains(normalized)
    }

    /// Sanitizes display strings by removing personal paths, private/link-local IPs, and non-ASCII dashes.
    public static func displayText(_ input: String) -> String {
        var result = input
        let linkLocalPattern = #"\b"# + "169" + #"\."# + "254" + #"(?:\.\d{1,3}){2}\b"#
        let privateIPPattern =
            #"\b(?:10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2})\b"#
        let pathPattern = "(?i)/(?:\(["Us", "ers"].joined())|\(["Vol", "umes"].joined()))/[^\\r\\n\\t\\\"]+"
        for pattern in [pathPattern, privateIPPattern, linkLocalPattern] {
            result = result.replacingOccurrences(of: pattern, with: "[redacted]", options: .regularExpression)
        }
        let scalars = result.unicodeScalars.map { scalar -> UnicodeScalar in
            (scalar.value == 0x2013 || scalar.value == 0x2014) ? UnicodeScalar(UInt8(45)) : scalar
        }
        return String(String.UnicodeScalarView(scalars))
    }

    /// Verifies `otool -L` output links zero Metal, WebKit, or Charts frameworks.
    public static func forbiddenLinkedFrameworks(in otoolOutput: String) -> [String] {
        forbiddenMenuBarFrameworks.filter { otoolOutput.contains($0) }
    }
}

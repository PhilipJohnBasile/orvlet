import Foundation
import Observation

/// Feature 11: 1-Click Pure-CPU Hardware Auto-Tuner & System Doctor with strict redaction
/// (specs/orvlet-menubar-companion.md). Zero GPU/Metal calls.
public struct OrvletDoctorPrescription: Identifiable, Sendable, Codable, Equatable {
    public var id: String
    public var severity: String
    public var title: String
    public var prescription: String
    public var expectedLift: String

    public init(id: String, severity: String, title: String, prescription: String, expectedLift: String) {
        self.id = id
        self.severity = severity
        self.title = title
        self.prescription = prescription
        self.expectedLift = expectedLift
    }
}

public struct OrvletDoctorReport: Sendable, Codable, Equatable {
    public var diagnosedUTC: String
    public var bridge0Active: Bool
    public var bridge0CurrentMTU: Int?
    public var jumboMTU4084Opportunity: Bool
    public var recommendedGradCkptEvery: Int
    public var ompSingleThreadGuarded: Bool
    public var popoverSummaryLine: String
    public var prescriptions: [OrvletDoctorPrescription]

    public enum ParseError: LocalizedError, Equatable, Sendable {
        case invalidJSON
        public var errorDescription: String? { "Hardware Doctor did not return a valid JSON report." }
    }

    /// Redacts personal home paths, hostnames, MAC addresses, non-loopback IPv4/IPv6 literals, and non-ASCII dashes.
    public static func redactSensitiveText(_ raw: String) -> String {
        var out = raw
        let home = NSHomeDirectory()
        if home.count > 1 {
            out = out.replacingOccurrences(of: home, with: "[redacted]", options: .caseInsensitive)
        }
        out = OrvletCompanionSecurityGuard.displayText(out)

        let hostName = ProcessInfo.processInfo.hostName
        for token in [hostName, hostName.components(separatedBy: ".").first ?? ""] {
            let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.count >= 3,
               !["localhost", "unknown", "darwin", "macos", "linux", "windows", "arm64"].contains(trimmed.lowercased()) {
                let escaped = NSRegularExpression.escapedPattern(for: trimmed)
                out = out.replacingOccurrences(
                    of: "(?i)(?<![A-Za-z0-9-])\(escaped)(?![A-Za-z0-9-])",
                    with: "[redacted]",
                    options: .regularExpression
                )
            }
        }
        let extraPatterns = [
            "(?i)\\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\\b",
            "(?i)\\b(?:fe80|fc[0-9a-f]{2}|fd[0-9a-f]{2}):[0-9a-f:%]+\\b",
            "(?i)\\b[a-z0-9][a-z0-9-]*\\.(?:local|lan|internal|intranet|corp|home\\.arpa)\\b",
        ]
        for pat in extraPatterns {
            out = out.replacingOccurrences(of: pat, with: "[redacted]", options: .regularExpression)
        }
        if let ipv4Regex = try? NSRegularExpression(pattern: "(?<![0-9.])(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})(?![0-9.])") {
            let matches = ipv4Regex.matches(in: out, range: NSRange(out.startIndex..., in: out))
            for match in matches.reversed() {
                guard let range = Range(match.range(at: 1), in: out) else { continue }
                let candidate = String(out[range])
                if candidate == "127.0.0.1" { continue }
                let parts = candidate.split(separator: ".").compactMap { Int($0) }
                if parts.count == 4 && parts.allSatisfy({ (0...255).contains($0) }) {
                    out.replaceSubrange(range, with: "[redacted]")
                }
            }
        }
        return OrvletCompanionSecurityGuard.displayText(out)
    }

    public static func parse(data: Data) throws -> OrvletDoctorReport {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw ParseError.invalidJSON
        }
        let payload = (root["payload"] as? [String: Any]) ?? root
        let host = payload["host"] as? [String: Any]
        let recipe = payload["recipe"] as? [String: Any]
        let rawFindings = (payload["findings"] as? [[String: Any]]) ?? []

        let prescriptions: [OrvletDoctorPrescription] = rawFindings.map { item in
            OrvletDoctorPrescription(
                id: redactSensitiveText((item["id"] as? String) ?? "finding"),
                severity: redactSensitiveText((item["severity"] as? String) ?? "info"),
                title: redactSensitiveText((item["title"] as? String) ?? "Hardware recommendation"),
                prescription: redactSensitiveText((item["prescription"] as? String) ?? (item["recommended_action"] as? String) ?? ""),
                expectedLift: redactSensitiveText((item["expectedLift"] as? String) ?? (item["expected_lift"] as? String) ?? "")
            )
        }
        let bridgeActive = (host?["thunderboltPresent"] as? Bool) ?? false
        let mtu = (host?["thunderboltMtu"] as? NSNumber)?.intValue
        let jumboOpp = bridgeActive && (mtu ?? 1500) < 4084
        let gradCkpt = (recipe?["gradCkptEvery"] as? NSNumber)?.intValue ?? 0
        let ompGuarded = ((host?["ompThreads"] as? NSNumber)?.intValue ?? 1) <= 1
        let summary = redactSensitiveText(
            "grad_ckpt_every=\(gradCkpt) | \(ompGuarded ? "OMP=1 OK" : "Pin OMP=1") | \(jumboOpp ? "TB MTU -> 4084" : "MTU OK")"
        )
        return OrvletDoctorReport(
            diagnosedUTC: redactSensitiveText((root["computedAt"] as? String) ?? ISO8601DateFormatter().string(from: Date())),
            bridge0Active: bridgeActive,
            bridge0CurrentMTU: mtu,
            jumboMTU4084Opportunity: jumboOpp,
            recommendedGradCkptEvery: gradCkpt,
            ompSingleThreadGuarded: ompGuarded,
            popoverSummaryLine: summary,
            prescriptions: prescriptions
        )
    }

    /// Zero-subprocess local pure-CPU doctor snapshot directly from POSIX host telemetry.
    public static func evaluateLocalCPU() -> OrvletDoctorReport {
        let link = OrvletTwoNodeLinkProbe.probe()
        let memGiB = Double(ProcessInfo.processInfo.physicalMemory) / (1024.0 * 1024.0 * 1024.0)
        let gradCkpt = memGiB >= 16.0 ? 0 : 2
        let omp = Int(ProcessInfo.processInfo.environment["OMP_NUM_THREADS"] ?? "") == 1
        var tips: [OrvletDoctorPrescription] = [
            OrvletDoctorPrescription(
                id: "grad_ckpt_headroom",
                severity: gradCkpt == 0 ? "ok" : "advisory",
                title: gradCkpt == 0 ? "grad_ckpt_every=0 headroom ready" : "Enable selective grad checkpointing",
                prescription: String(format: "Host physical memory %.0f GiB -> --grad-ckpt-every %d", memGiB, gradCkpt),
                expectedLift: gradCkpt == 0 ? "+25% step speed" : "Preserves zero swap"
            ),
        ]
        if !omp {
            tips.append(OrvletDoctorPrescription(
                id: "omp_guard",
                severity: "action",
                title: "Pin OMP/OPENBLAS/VECLIB=1 in worker subprocesses",
                prescription: "Export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 VECLIB_MAXIMUM_THREADS=1",
                expectedLift: "Prevents CPU thread oversubscription"
            ))
        }
        return OrvletDoctorReport(
            diagnosedUTC: ISO8601DateFormatter().string(from: Date()),
            bridge0Active: link.isThunderboltReady,
            bridge0CurrentMTU: nil,
            jumboMTU4084Opportunity: false,
            recommendedGradCkptEvery: gradCkpt,
            ompSingleThreadGuarded: omp,
            popoverSummaryLine: String(format: "%.0f GiB RAM | grad_ckpt=%d | %@", memGiB, gradCkpt, link.popoverPillText),
            prescriptions: tips
        )
    }
}

@MainActor
@Observable
public final class OrvletDoctorController {
    public private(set) var lastReport: OrvletDoctorReport?
    public private(set) var statusMessage = "System Doctor Standby (1-Click Pure-CPU Probe)"

    public init() {}

    public func runLocalProbe() {
        let report = OrvletDoctorReport.evaluateLocalCPU()
        lastReport = report
        statusMessage = "Doctor OK (\(report.prescriptions.count) items) | \(report.popoverSummaryLine)"
    }
}

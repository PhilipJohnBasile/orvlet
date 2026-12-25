import Foundation

/// Feature 12: Pure read-only local bake & 6-bucket dense validation monitor
/// (specs/orvlet-menubar-companion.md). Never touches GPU or mutates files.
public enum OrvletDenseValBucketKind: String, CaseIterable, Identifiable, Sendable, Codable {
    case code = "code_dense"
    case math = "math_dense"
    case textbook = "textbook_dense"
    case swift6 = "swift6_metal4"
    case fim = "fim_infill"
    case json = "json_tool_chat"

    public var id: String { rawValue }

    public var displayTitle: String {
        switch self {
        case .code: return "Code"
        case .math: return "Math"
        case .textbook: return "Textbook"
        case .swift6: return "Swift 6"
        case .fim: return "FIM"
        case .json: return "JSON"
        }
    }

    public var aliases: [String] {
        switch self {
        case .code: return ["code_dense", "code"]
        case .math: return ["math_dense", "math"]
        case .textbook: return ["textbook_dense", "textbook"]
        case .swift6: return ["swift6_metal4", "swift6", "swift"]
        case .fim: return ["fim_infill", "fim"]
        case .json: return ["json_tool_chat", "json_tool", "json"]
        }
    }
}

public struct OrvletDenseValBucketSnapshot: Identifiable, Sendable, Codable, Equatable {
    public var id: String { kind.rawValue }
    public var kind: OrvletDenseValBucketKind
    public var tokens: Int
    public var docs: Int
    public var deconHits: Int
    public var valCE: Double?

    public init(kind: OrvletDenseValBucketKind, tokens: Int = 0, docs: Int = 0, deconHits: Int = 0, valCE: Double? = nil) {
        self.kind = kind
        self.tokens = tokens
        self.docs = docs
        self.deconHits = deconHits
        self.valCE = valCE
    }

    public var metricLabel: String {
        if let valCE, valCE.isFinite { return String(format: "CE %.3f", valCE) }
        if tokens > 0 { return String(format: "%.1fK tok", Double(tokens) / 1000.0) }
        return "Standby"
    }
}

public struct OrvletBakeMonitorSnapshot: Sendable, Codable, Equatable {
    public static let standbyStatusText = "Standby (No local bake active)"

    public var isBakeActive: Bool
    public var statusText: String
    public var step: Int?
    public var valCE: Double?
    public var tokensPerSecond: Double?
    public var manifestPresent: Bool
    public var buckets: [OrvletDenseValBucketSnapshot]

    public var metricsLine: String {
        guard isBakeActive || step != nil || valCE != nil || tokensPerSecond != nil else {
            return Self.standbyStatusText
        }
        let s = step.map(String.init) ?? "--"
        let v = valCE.map { String(format: "%.3f", $0) } ?? "--"
        let r = tokensPerSecond.map { String(format: "%.0f tok/s", $0) } ?? "-- tok/s"
        return "Step \(s) | Val CE \(v) | \(r)"
    }
}

public enum OrvletBakeMonitor: Sendable {
    private static let terminalStatuses: Set<String> = [
        "complete", "completed", "stopped", "halted", "failed", "idle", "standby", "done",
    ]

    public static func scan(
        root: URL,
        now: Date = Date(),
        activeRecencySeconds: TimeInterval = 300
    ) -> OrvletBakeMonitorSnapshot {
        let (manifestPresent, baseBuckets) = readManifest(root: root)
        let candidatePaths = [
            root.appendingPathComponent("summary_s0.json"),
            root.appendingPathComponent("live_status.json"),
            root.appendingPathComponent("train_log.jsonl"),
            root.appendingPathComponent("telemetry.ndjson"),
            root.appendingPathComponent("results/summary_s0.json"),
            root.appendingPathComponent("results/live_status.json"),
        ]

        var bestStep: Int?
        var bestValCE: Double?
        var bestTokS: Double?
        var bestActive = false
        var bestMtime = Date.distantPast
        var bucketCEs: [OrvletDenseValBucketKind: Double] = [:]

        for url in candidatePaths where FileManager.default.isReadableFile(atPath: url.path) {
            guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
                  let mtime = attrs[.modificationDate] as? Date,
                  let row = readRecord(from: url)
            else { continue }
            let rawStatus = ((row["status"] as? String) ?? "").lowercased()
            let halted = (row["halted"] as? Bool) == true || terminalStatuses.contains(rawStatus) || (row["active"] as? Bool) == false
            let recent = now.timeIntervalSince(mtime) <= activeRecencySeconds
            let active = !halted && recent
            if (active && !bestActive) || (active == bestActive && mtime > bestMtime) {
                bestActive = active
                bestMtime = mtime
                bestStep = (row["step"] as? NSNumber)?.intValue ?? (row["global_step"] as? NSNumber)?.intValue
                bestValCE = finiteDouble(row["val_ce"]) ?? finiteDouble(row["best_val_ce"])
                bestTokS = finiteDouble(row["tok_s"]) ?? finiteDouble(row["tokens_per_second"])
                bucketCEs = extractBucketCEs(from: row)
            }
        }

        var merged = baseBuckets
        for idx in merged.indices {
            if let ce = bucketCEs[merged[idx].kind] { merged[idx].valCE = ce }
        }
        let headline = bestActive
            ? (bestStep.map { "Live Bake Active (Step \($0))" } ?? "Live Bake Active")
            : OrvletBakeMonitorSnapshot.standbyStatusText

        return OrvletBakeMonitorSnapshot(
            isBakeActive: bestActive,
            statusText: headline,
            step: bestStep,
            valCE: bestValCE,
            tokensPerSecond: bestTokS,
            manifestPresent: manifestPresent,
            buckets: merged
        )
    }

    /// The manifest of the first `datasets/<model>_dense_val_buckets_v1` folder, in name order.
    private static func manifestURL(root: URL) -> URL? {
        let datasets = root.appendingPathComponent("datasets", isDirectory: true)
        let names = (try? FileManager.default.contentsOfDirectory(atPath: datasets.path)) ?? []
        return names.sorted()
            .filter { $0.hasSuffix("_dense_val_buckets_v1") }
            .map { datasets.appendingPathComponent($0).appendingPathComponent("manifest.json") }
            .first { FileManager.default.fileExists(atPath: $0.path) }
    }

    private static func readManifest(root: URL) -> (Bool, [OrvletDenseValBucketSnapshot]) {
        guard let url = manifestURL(root: root),
              let data = try? Data(contentsOf: url),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let buckets = json["buckets"] as? [String: Any]
        else {
            return (false, OrvletDenseValBucketKind.allCases.map { OrvletDenseValBucketSnapshot(kind: $0) })
        }
        let items = OrvletDenseValBucketKind.allCases.map { kind -> OrvletDenseValBucketSnapshot in
            guard let entry = buckets[kind.rawValue] as? [String: Any] else { return OrvletDenseValBucketSnapshot(kind: kind) }
            return OrvletDenseValBucketSnapshot(
                kind: kind,
                tokens: (entry["tokens"] as? NSNumber)?.intValue ?? 0,
                docs: (entry["docs"] as? NSNumber)?.intValue ?? 0,
                deconHits: (entry["decon_hits"] as? NSNumber)?.intValue ?? 0,
                valCE: finiteDouble(entry["val_ce"])
            )
        }
        return (true, items)
    }

    private static func readRecord(from url: URL) -> [String: Any]? {
        guard let data = try? Data(contentsOf: url), !data.isEmpty else { return nil }
        let ext = url.pathExtension.lowercased()
        if ext == "jsonl" || ext == "ndjson" {
            for slice in data.split(separator: 10).reversed() {
                if let obj = try? JSONSerialization.jsonObject(with: Data(slice)) as? [String: Any] { return obj }
            }
            return nil
        }
        return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }

    private static func extractBucketCEs(from row: [String: Any]) -> [OrvletDenseValBucketKind: Double] {
        var out: [OrvletDenseValBucketKind: Double] = [:]
        for containerKey in ["val_buckets", "bucket_val_ce", "dense_val_buckets", "buckets"] {
            guard let dict = row[containerKey] as? [String: Any] else { continue }
            for kind in OrvletDenseValBucketKind.allCases {
                for alias in kind.aliases {
                    if let ce = finiteDouble(dict[alias]) { out[kind] = ce; break }
                    if let nested = dict[alias] as? [String: Any], let ce = finiteDouble(nested["val_ce"] ?? nested["ce"]) {
                        out[kind] = ce; break
                    }
                }
            }
        }
        return out
    }

    private static func finiteDouble(_ value: Any?) -> Double? {
        guard let num = value as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
        return num.doubleValue.isFinite ? num.doubleValue : nil
    }
}

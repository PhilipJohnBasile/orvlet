import Darwin
import Foundation

/// Feature 8: Long-Context YaRN (4K / 16K / 32K / 128K) + Q8_0 KV Cache Switcher &
/// persistent companion preferences (specs/orvlet-menubar-companion.md).
public enum OrvletContextLengthPreset: Int, CaseIterable, Identifiable, Sendable, Codable {
    case ctx4k = 4096
    case ctx16k = 16384
    case ctx32k = 32768
    case ctx128k = 131072

    public static let nativeOriginTokens = 4096
    public static let q8BlockSize = 32
    public static let q8BytesPerBlock = 34

    public var id: Int { rawValue }
    public var tokens: Int { rawValue }

    public var shortLabel: String {
        switch self {
        case .ctx4k: return "4K"
        case .ctx16k: return "16K"
        case .ctx32k: return "32K"
        case .ctx128k: return "128K"
        }
    }

    public var isYaRNActive: Bool { rawValue > Self.nativeOriginTokens }
    public var yarnScale: Double { Double(rawValue) / Double(Self.nativeOriginTokens) }

    /// Exact NTK-by-parts YaRN attention temperature scale: mscale = 0.1 * ln(s) + 1.0.
    public var yarnMScale: Double {
        yarnScale <= 1.0 ? 1.0 : (0.1 * Darwin.log(yarnScale) + 1.0)
    }

    public var ropeSummaryLabel: String {
        if !isYaRNActive { return "Native 4K RoPE (s=1.0x, mscale=1.000)" }
        return String(format: "YaRN NTK-by-parts (s=%.0fx, mscale=%.3f)", yarnScale, yarnMScale)
    }
}

public struct OrvletLongContextMemoryBudget: Sendable, Codable, Equatable {
    public let preset: OrvletContextLengthPreset
    public let q8KVCacheEnabled: Bool
    public let weightsMXFP4Bytes: Int64
    public let kdaStateBytes: Int64
    public let activeKVBytes: Int64
    public let totalBytes: Int64
    public let kvCompressionRatio: Double

    public var totalGiB: Double { Double(totalBytes) / (1024.0 * 1024.0 * 1024.0) }
    public var totalGiBRounded3: Double { (totalGiB * 1000.0).rounded() / 1000.0 }
    public var kvFormatLabel: String { q8KVCacheEnabled ? "Q8_0" : "BF16" }

    public var popoverSummary: String {
        let mib = 1024.0 * 1024.0
        let gib = 1024.0 * 1024.0 * 1024.0
        return String(
            format: "%.3f GiB RAM (%.3f GiB MXFP4 + %.2f MiB KDA+ + %.1f MiB %@ KV)",
            totalGiB,
            Double(weightsMXFP4Bytes) / gib,
            Double(kdaStateBytes) / mib,
            Double(activeKVBytes) / mib,
            kvFormatLabel
        )
    }

    /// Memory of the small reference model: MXFP4 weights, constant recurrent state and attention KV cache.
    /// Produces exact 0.341 / 0.378 / 0.428 / 0.727 GiB for 4K / 16K / 32K / 128K with Q8_0.
    public static func evaluate0p45B(
        preset: OrvletContextLengthPreset,
        q8KVCacheEnabled: Bool = true
    ) -> OrvletLongContextMemoryBudget {
        let d = 1024
        let nLayers = 24
        let h = 16
        let kv = 4
        let hd = 64
        let dFF = 3584
        let vocab = 65_536
        let mtpHeads = 4
        let shortConvK = 4
        let blk = 32

        func linBytes(_ rows: Int, _ cols: Int) -> Int64 {
            if rows >= 256 && cols % blk == 0 {
                return Int64(rows) * Int64(cols / 2 + cols / blk)
            }
            return Int64(rows) * Int64(cols) * 2
        }

        var weights: Int64 = Int64(vocab) * Int64(d) * 2 + Int64(d) * 2
        var kdaLayers = 0
        var gqaLayers = 0
        for layer in 0..<nLayers {
            weights += Int64(d) * 8 // norm1 + norm2 F32
            if (layer + 1) % 4 == 0 {
                gqaLayers += 1
                weights += linBytes(h * hd, d) + linBytes(kv * hd, d) * 2 + linBytes(d, h * hd) + linBytes(h * hd, d)
                weights += Int64(hd) * 8 // q_norm + k_norm F32
            } else {
                kdaLayers += 1
                weights += linBytes(3 * h * hd, d) + Int64(3 * h * hd * shortConvK) * 2
                weights += linBytes(h * hd, d) + Int64(3 * h) * Int64(d) * 2 + Int64(3 * h) * 4
                weights += linBytes(d, h * hd) + Int64(hd) * 4 + Int64(h) * 4
            }
            weights += linBytes(dFF, d) * 2 + linBytes(d, dFF)
        }
        for _ in 0..<mtpHeads {
            weights += Int64(d / 2) * Int64(d) * 4
        }

        let kdaState: Int64 = Int64(kdaLayers) * (Int64(h * hd * hd) * 4 + Int64(3 * h * hd * (shortConvK - 1)) * 4)
        let floatsPerTok = Int64(gqaLayers * 2 * kv * hd)
        let q8PerTok = (floatsPerTok / Int64(OrvletContextLengthPreset.q8BlockSize)) * Int64(OrvletContextLengthPreset.q8BytesPerBlock)
        let bf16PerTok = floatsPerTok * 2
        let kvBytes = Int64(preset.tokens) * (q8KVCacheEnabled ? q8PerTok : bf16PerTok)
        let ratio = ((Double(bf16PerTok) / Double(q8PerTok)) * 1000.0).rounded() / 1000.0

        return OrvletLongContextMemoryBudget(
            preset: preset,
            q8KVCacheEnabled: q8KVCacheEnabled,
            weightsMXFP4Bytes: weights,
            kdaStateBytes: kdaState,
            activeKVBytes: kvBytes,
            totalBytes: weights + kdaState + kvBytes,
            kvCompressionRatio: ratio
        )
    }
}

public enum OrvletBo8VerifierDomain: String, CaseIterable, Identifiable, Sendable, Codable {
    case auto = "Auto"
    case code = "Code"
    case math = "Math"
    case jsonTool = "JSON-Tool"
    case ifeval = "IFEval"

    public var id: String { rawValue }

    public var cliValue: String {
        switch self {
        case .auto: return "auto"
        case .code: return "code"
        case .math: return "math"
        case .jsonTool: return "json_tool"
        case .ifeval: return "ifeval"
        }
    }

    public func resolvedEngineDomain(forPrompt prompt: String) -> String {
        if self != .auto { return cliValue }
        let lower = prompt.lowercased()
        if lower.contains("rfc 8259") || lower.contains("tool call") || lower.contains("strict json") || lower.contains("json schema") {
            return OrvletBo8VerifierDomain.jsonTool.cliValue
        }
        if lower.contains("def ") || lower.contains("func ") || lower.contains("write a function") || lower.contains("assert ") {
            return OrvletBo8VerifierDomain.code.cliValue
        }
        if lower.contains("\\boxed") || lower.contains("solve for") || lower.contains("simplify") || lower.contains("calculate") {
            return OrvletBo8VerifierDomain.math.cliValue
        }
        return OrvletBo8VerifierDomain.ifeval.cliValue
    }
}

public struct OrvletCompanionPreferences: Sendable, Equatable, Codable {
    public static let contextPresetKey = "orvlet.companion.1_0.contextLengthPreset"
    public static let q8KVCacheKey = "orvlet.companion.1_0.q8KVCacheEnabled"
    public static let verifiedBo8Key = "orvlet.companion.1_0.verifiedBo8Enabled"
    public static let bo8DomainKey = "orvlet.companion.1_0.bo8VerifierDomain"
    public static let clusterNodeCountKey = "orvlet.companion.1_0.clusterNodeCount"

    public var contextLengthPreset: OrvletContextLengthPreset
    public var q8KVCacheEnabled: Bool
    public var verifiedBo8Enabled: Bool
    public var bo8VerifierDomain: OrvletBo8VerifierDomain
    public var clusterNodeCount: Int

    public init(
        contextLengthPreset: OrvletContextLengthPreset = .ctx4k,
        q8KVCacheEnabled: Bool = true,
        verifiedBo8Enabled: Bool = false,
        bo8VerifierDomain: OrvletBo8VerifierDomain = .auto,
        clusterNodeCount: Int = 3
    ) {
        self.contextLengthPreset = contextLengthPreset
        self.q8KVCacheEnabled = q8KVCacheEnabled
        self.verifiedBo8Enabled = verifiedBo8Enabled
        self.bo8VerifierDomain = bo8VerifierDomain
        self.clusterNodeCount = min(8, max(2, clusterNodeCount))
    }

    public static func load(from defaults: UserDefaults) -> OrvletCompanionPreferences {
        let ctx = OrvletContextLengthPreset(rawValue: defaults.integer(forKey: contextPresetKey)) ?? .ctx4k
        let q8 = defaults.object(forKey: q8KVCacheKey) != nil ? defaults.bool(forKey: q8KVCacheKey) : true
        let bo8 = defaults.object(forKey: verifiedBo8Key) != nil ? defaults.bool(forKey: verifiedBo8Key) : false
        let domain = defaults.string(forKey: bo8DomainKey).flatMap(OrvletBo8VerifierDomain.init(rawValue:)) ?? .auto
        let nodes = defaults.object(forKey: clusterNodeCountKey) != nil ? defaults.integer(forKey: clusterNodeCountKey) : 3
        return OrvletCompanionPreferences(
            contextLengthPreset: ctx,
            q8KVCacheEnabled: q8,
            verifiedBo8Enabled: bo8,
            bo8VerifierDomain: domain,
            clusterNodeCount: nodes
        )
    }

    /// Returns the stored preferences, or `nil` when none were ever saved, so a fresh install keeps the UI defaults.
    public static func loadIfStored(from defaults: UserDefaults) -> OrvletCompanionPreferences? {
        defaults.object(forKey: contextPresetKey) != nil ? load(from: defaults) : nil
    }

    public func save(to defaults: UserDefaults) {
        defaults.set(contextLengthPreset.tokens, forKey: Self.contextPresetKey)
        defaults.set(q8KVCacheEnabled, forKey: Self.q8KVCacheKey)
        defaults.set(verifiedBo8Enabled, forKey: Self.verifiedBo8Key)
        defaults.set(bo8VerifierDomain.rawValue, forKey: Self.bo8DomainKey)
        defaults.set(min(8, max(2, clusterNodeCount)), forKey: Self.clusterNodeCountKey)
    }
}

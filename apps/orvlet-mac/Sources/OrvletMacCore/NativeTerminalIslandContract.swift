import Foundation

/// Supported rendering backends for an OrvletMac terminal island (MAC-23).
public enum NativeTerminalBackend: String, Sendable, Equatable {
    case ghosttyMetal = "ghostty-metal"
    case webFallback = "web-fallback"
}

/// Clean-room capability descriptor for an optional bundled `libghostty-vt` Metal NSView island.
public struct NativeTerminalIslandCapabilities: Sendable, Equatable {
    public let backend: NativeTerminalBackend
    public let abiVersion: String
    public let dylibPath: String?
    public let targetFrameRateHz: Int
    public let frameBudgetMs: Double
    public let supportsLigatures: Bool
    public let supportsKittyGraphics: Bool
    public let fallbackReason: String?

    public init(
        backend: NativeTerminalBackend,
        abiVersion: String,
        dylibPath: String?,
        targetFrameRateHz: Int,
        frameBudgetMs: Double,
        supportsLigatures: Bool,
        supportsKittyGraphics: Bool,
        fallbackReason: String?
    ) {
        self.backend = backend
        self.abiVersion = abiVersion
        self.dylibPath = dylibPath
        self.targetFrameRateHz = targetFrameRateHz
        self.frameBudgetMs = frameBudgetMs
        self.supportsLigatures = supportsLigatures
        self.supportsKittyGraphics = supportsKittyGraphics
        self.fallbackReason = fallbackReason
    }
}

/// Probes strictly inside the app bundle for an optional signed `libghostty-vt.dylib`.
/// Never loads untrusted user-PATH libraries; falls back cleanly to the web terminal when absent.
public enum NativeTerminalIslandProbe {
    public static let expectedAbiVersion = "ghostty-vt-1.0"
    public static let dylibFilename = "libghostty-vt.dylib"
    public static let proMotionFrameRateHz = 120
    public static let proMotionFrameBudgetMs = 8.33

    public static func candidatePaths(bundleContentsURL: URL) -> [URL] {
        [
            bundleContentsURL.appendingPathComponent("Frameworks/\(dylibFilename)").standardizedFileURL,
            bundleContentsURL.appendingPathComponent("Resources/helpers/\(dylibFilename)").standardizedFileURL,
        ]
    }

    public static func probe(
        bundleContentsURL: URL,
        fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
    ) -> NativeTerminalIslandCapabilities {
        let normalizedRoot = bundleContentsURL.standardizedFileURL.path
        for candidate in candidatePaths(bundleContentsURL: bundleContentsURL) {
            let path = candidate.path
            guard path.hasPrefix(normalizedRoot + "/"), fileExists(path) else {
                continue
            }
            return NativeTerminalIslandCapabilities(
                backend: .ghosttyMetal,
                abiVersion: expectedAbiVersion,
                dylibPath: path,
                targetFrameRateHz: proMotionFrameRateHz,
                frameBudgetMs: proMotionFrameBudgetMs,
                supportsLigatures: true,
                supportsKittyGraphics: true,
                fallbackReason: nil
            )
        }
        return NativeTerminalIslandCapabilities(
            backend: .webFallback,
            abiVersion: expectedAbiVersion,
            dylibPath: nil,
            targetFrameRateHz: proMotionFrameRateHz,
            frameBudgetMs: proMotionFrameBudgetMs,
            supportsLigatures: true,
            supportsKittyGraphics: false,
            fallbackReason: "libghostty-vt.dylib not staged in app bundle; using web terminal."
        )
    }
}

/// Pure-CPU 120 Hz ProMotion frame pacing telemetry tracker for terminal and workbench surfaces.
public struct ProMotionFramePacerSummary: Sendable, Equatable {
    public let sampleCount: Int
    public let budgetMs: Double
    public let p50Ms: Double
    public let p95Ms: Double
    public let droppedFrames: Int
    public let withinBudget: Bool

    public init(
        sampleCount: Int,
        budgetMs: Double,
        p50Ms: Double,
        p95Ms: Double,
        droppedFrames: Int,
        withinBudget: Bool
    ) {
        self.sampleCount = sampleCount
        self.budgetMs = budgetMs
        self.p50Ms = p50Ms
        self.p95Ms = p95Ms
        self.droppedFrames = droppedFrames
        self.withinBudget = withinBudget
    }
}

public struct ProMotionFramePacer: Sendable {
    public let budgetMs: Double
    public let maxSamples: Int
    private var samples: [Double] = []

    public init(budgetMs: Double = NativeTerminalIslandProbe.proMotionFrameBudgetMs, maxSamples: Int = 240) {
        self.budgetMs = max(1.0, budgetMs)
        self.maxSamples = max(1, maxSamples)
    }

    public mutating func record(frameDurationMs: Double) {
        guard frameDurationMs.isFinite, frameDurationMs >= 0 else { return }
        samples.append(frameDurationMs)
        if samples.count > maxSamples {
            samples.removeFirst(samples.count - maxSamples)
        }
    }

    public func summary() -> ProMotionFramePacerSummary {
        guard !samples.isEmpty else {
            return ProMotionFramePacerSummary(
                sampleCount: 0,
                budgetMs: budgetMs,
                p50Ms: 0,
                p95Ms: 0,
                droppedFrames: 0,
                withinBudget: true
            )
        }
        let sorted = samples.sorted()
        let p50Index = min(sorted.count - 1, max(0, Int(ceil(Double(sorted.count) * 0.50)) - 1))
        let p95Index = min(sorted.count - 1, max(0, Int(ceil(Double(sorted.count) * 0.95)) - 1))
        let p50 = sorted[p50Index]
        let p95 = sorted[p95Index]
        let dropped = sorted.filter { $0 > budgetMs }.count
        return ProMotionFramePacerSummary(
            sampleCount: sorted.count,
            budgetMs: budgetMs,
            p50Ms: p50,
            p95Ms: p95,
            droppedFrames: dropped,
            withinBudget: p95 <= budgetMs
        )
    }
}

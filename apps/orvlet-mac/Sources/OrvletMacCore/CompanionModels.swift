import Foundation

/// Models for Orvlet's ultra-light native macOS menu-bar companion (specs/orvlet-menubar-companion.md).
public enum OrvletWarmDaemonState: String, CaseIterable, Sendable, Codable, Equatable {
    case cold = "COLD"
    case warming = "WARMING"
    case warmResident = "WARM RESIDENT"
}

public struct OrvletWarmEngineSnapshot: Sendable, Codable, Equatable {
    public var state: OrvletWarmDaemonState
    public var lastTTFTMilliseconds: Double?
    public var restartCount: Int
    public var usingOneShotFallback: Bool

    public init(
        state: OrvletWarmDaemonState = .cold,
        lastTTFTMilliseconds: Double? = nil,
        restartCount: Int = 0,
        usingOneShotFallback: Bool = false
    ) {
        self.state = state
        self.lastTTFTMilliseconds = lastTTFTMilliseconds
        self.restartCount = restartCount
        self.usingOneShotFallback = usingOneShotFallback
    }

    public var badgeText: String {
        if let ttft = lastTTFTMilliseconds {
            return String(format: "%@ (%.1f ms TTFT)", state.rawValue, ttft)
        }
        return state.rawValue
    }
}

public enum OrvletSpeculationMode: String, CaseIterable, Identifiable, Sendable, Codable, Equatable {
    case off = "Off"
    case amtp = "AMTP"
    case octoTree8 = "OctoTree-8"

    public var id: String { rawValue }

    public var cliArguments: [String] {
        switch self {
        case .off: return ["--speculation", "off"]
        case .amtp: return ["--speculation", "amtp"]
        case .octoTree8: return ["--speculation", "octotree-8"]
        }
    }
}

public struct OrvletComputeControls: Sendable, Codable, Equatable {
    public var autoKEnabled: Bool
    public var autoKDepth: Int
    public var jsonModeEnabled: Bool
    public var speculation: OrvletSpeculationMode

    public init(
        autoKEnabled: Bool = false,
        autoKDepth: Int = 4,
        jsonModeEnabled: Bool = false,
        speculation: OrvletSpeculationMode = .octoTree8
    ) {
        self.autoKEnabled = autoKEnabled
        self.autoKDepth = [1, 4, 8].contains(autoKDepth) ? autoKDepth : 4
        self.jsonModeEnabled = jsonModeEnabled
        self.speculation = speculation
    }

    public func daemonLaunchArguments(modelDirectoryPath: String, useGPU: Bool) -> [String] {
        var args = ["--daemon", "--model", modelDirectoryPath]
        args.append(contentsOf: speculation.cliArguments)
        if !useGPU { args.append("--cpu-only") }
        if autoKEnabled { args.append(contentsOf: ["--auto-k", "--best-of-k", String(autoKDepth)]) }
        if jsonModeEnabled { args.append("--json-mode") }
        return args
    }

    public func oneShotArguments(modelDirectoryPath: String, prompt: String, useGPU: Bool = false) -> [String] {
        var args = ["--model", modelDirectoryPath, "--prompt", prompt]
        args.append(contentsOf: speculation.cliArguments)
        if !useGPU { args.append("--cpu-only") }
        if autoKEnabled { args.append(contentsOf: ["--auto-k", "--best-of-k", String(autoKDepth)]) }
        if jsonModeEnabled { args.append("--json-mode") }
        return args
    }

    public func daemonRequestPayload(
        id: Int,
        prompt: String,
        tokenLimit: Int,
        stream: Bool
    ) -> [String: Any] {
        [
            "id": id,
            "method": "generate",
            "prompt": prompt,
            "max_tokens": max(1, tokenLimit),
            "stream": stream,
            "auto_k": autoKEnabled,
            "best_of_k": autoKEnabled ? autoKDepth : 1,
            "json_mode": jsonModeEnabled,
            "speculation": speculation.rawValue,
        ]
    }
}

/// AMTP Trap #1 K*=0 backoff decision evaluator.
public struct OrvletAMTPGuardDecision: Sendable, Codable, Equatable {
    public let chosenDepthK: Int
    public let backedOffToPlainDecode: Bool
    public let meanAcceptance: Double

    public static func evaluate(amtpEnabled: Bool, acceptance: [Double]) -> OrvletAMTPGuardDecision {
        guard amtpEnabled, !acceptance.isEmpty else {
            return OrvletAMTPGuardDecision(chosenDepthK: 0, backedOffToPlainDecode: true, meanAcceptance: 0)
        }
        let valid = acceptance.filter { $0.isFinite && (0...1).contains($0) }
        guard !valid.isEmpty else {
            return OrvletAMTPGuardDecision(chosenDepthK: 0, backedOffToPlainDecode: true, meanAcceptance: 0)
        }
        let mean = valid.reduce(0, +) / Double(valid.count)
        if mean < 0.30 {
            return OrvletAMTPGuardDecision(chosenDepthK: 0, backedOffToPlainDecode: true, meanAcceptance: mean)
        }
        let depth = valid.prefix(4).filter { $0 >= 0.35 }.count
        return OrvletAMTPGuardDecision(
            chosenDepthK: max(1, depth),
            backedOffToPlainDecode: false,
            meanAcceptance: mean
        )
    }
}

/// Pure-CPU capability descriptor for SDK 27.0 Metal 4.0 cooperative tensor readiness.
public struct OrvletNativeTensorCapabilities: Sendable, Codable, Equatable {
    public let sdk27Available: Bool
    public let mppMetallibReady: Bool
    public let mppKernels: [String]
    public let fusionMetallibPresent: Bool
    public let gpuProbed: Bool

    public init(
        sdk27Available: Bool,
        mppMetallibReady: Bool,
        mppKernels: [String],
        fusionMetallibPresent: Bool,
        gpuProbed: Bool = false
    ) {
        self.sdk27Available = sdk27Available
        self.mppMetallibReady = mppMetallibReady
        self.mppKernels = mppKernels
        self.fusionMetallibPresent = fusionMetallibPresent
        self.gpuProbed = gpuProbed
    }

    public var isNativeTensorReady: Bool { sdk27Available && mppMetallibReady }

    public var statusBadge: String {
        if isNativeTensorReady { return "MTL4 Native Tensor Ready" }
        if fusionMetallibPresent { return "Metal 3.2 Fusion Ready" }
        return "CPU Fallback"
    }

    public static func offline() -> OrvletNativeTensorCapabilities {
        OrvletNativeTensorCapabilities(
            sdk27Available: false,
            mppMetallibReady: false,
            mppKernels: [],
            fusionMetallibPresent: false,
            gpuProbed: false
        )
    }
}

public struct OrvletIdeAutoWireGroup: Identifiable, Sendable, Codable, Equatable {
    public let id: String
    public let label: String
    public let targetCount: Int
}

public struct OrvletIdeAutoWireStatus: Sendable, Codable, Equatable {
    public let totalTargets: Int
    public let groups: [OrvletIdeAutoWireGroup]

    public static let canonical34Targets = OrvletIdeAutoWireStatus(
        totalTargets: 34,
        groups: [
            .init(id: "editors", label: "Code Editors & IDEs", targetCount: 12),
            .init(id: "terminals", label: "Terminal & CLI Agents", targetCount: 8),
            .init(id: "mcp", label: "MCP & Tool Bridges", targetCount: 6),
            .init(id: "notebooks", label: "Notebooks & Data", targetCount: 4),
            .init(id: "automation", label: "CI & Daemon Hooks", targetCount: 4),
        ]
    )
}

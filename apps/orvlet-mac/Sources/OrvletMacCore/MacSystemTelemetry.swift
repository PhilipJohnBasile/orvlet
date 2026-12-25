import Darwin
import Dispatch
import Foundation

public struct MacHardwareAccelerationProfile: Codable, Equatable, Sendable {
    public let chipBrand: String
    public let chipGeneration: String
    public let chipTier: String
    public let isM5Max128GBFlagship: Bool
    public let wiredMemoryBudgetBytes: UInt64
    public let primaryModelBudgetBytes: UInt64
    public let fimSidecarBudgetBytes: UInt64
    public let warmKvCacheRamBytes: UInt64
    public let enableMetalIO: Bool
    public let enableApple10NAX: Bool
    public let enableANEOffload: Bool
    public let enablePromptCacheInRAM: Bool
    public let prefillChunkSize: Int
    public let maxSpeculativeDraftTokens: Int
    public let residencyRefreshIntervalMs: Int

    public static func resolve(brandString: String, physicalMemoryBytes: UInt64) -> Self {
        let normalized = brandString.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = normalized.lowercased()
        let generationNumber: Int?
        if let match = lower.firstMatch(of: /\bm([1-9][0-9]*)\b/) {
            generationNumber = Int(match.1)
        } else {
            generationNumber = nil
        }
        let chipGeneration = generationNumber.map { "m\($0)" } ?? "unknown"
        let chipTier: String
        if lower.contains("ultra") {
            chipTier = "ultra"
        } else if lower.contains("max") {
            chipTier = "max"
        } else if lower.contains("pro") {
            chipTier = "pro"
        } else if generationNumber != nil {
            chipTier = "base"
        } else {
            chipTier = "unknown"
        }

        let gib: UInt64 = 1 << 30
        let totalGiB = physicalMemoryBytes / gib
        let gen = generationNumber ?? 0
        let isM5Max128 = gen == 5 && chipTier == "max" && totalGiB >= 120 && totalGiB <= 136
        let enableMetalIO = gen >= 3
        let enableApple10NAX = gen >= 5

        let wiredBytes: UInt64
        let primaryBytes: UInt64
        let fimBytes: UInt64
        let warmKvBytes: UInt64
        let prefillChunk: Int
        let draftTokens: Int
        let keepCacheInRAM: Bool

        if isM5Max128 {
            wiredBytes = 96 * gib
            primaryBytes = 72 * gib
            fimBytes = 4 * gib
            warmKvBytes = 16 * gib
            prefillChunk = 1024
            draftTokens = 6
            keepCacheInRAM = true
        } else if totalGiB >= 192 {
            wiredBytes = (physicalMemoryBytes * 3) / 4
            primaryBytes = (wiredBytes * 3) / 4
            fimBytes = 4 * gib
            warmKvBytes = 24 * gib
            prefillChunk = 1024
            draftTokens = 6
            keepCacheInRAM = true
        } else if totalGiB >= 96 {
            wiredBytes = (physicalMemoryBytes * 3) / 4
            primaryBytes = (wiredBytes * 3) / 4
            fimBytes = 4 * gib
            warmKvBytes = 12 * gib
            prefillChunk = 1024
            draftTokens = 6
            keepCacheInRAM = true
        } else if totalGiB >= 48 {
            wiredBytes = (physicalMemoryBytes * 7) / 10
            primaryBytes = (wiredBytes * 7) / 10
            fimBytes = 2 * gib
            warmKvBytes = 6 * gib
            prefillChunk = 512
            draftTokens = 5
            keepCacheInRAM = true
        } else if totalGiB >= 32 {
            wiredBytes = (physicalMemoryBytes * 65) / 100
            primaryBytes = (wiredBytes * 7) / 10
            fimBytes = 2 * gib
            warmKvBytes = 2 * gib
            prefillChunk = 512
            draftTokens = 4
            keepCacheInRAM = false
        } else {
            let headroom = max(4 * gib, physicalMemoryBytes / 4)
            wiredBytes = physicalMemoryBytes > headroom ? physicalMemoryBytes - headroom : physicalMemoryBytes / 2
            primaryBytes = (wiredBytes * 3) / 4
            fimBytes = 1 * gib
            warmKvBytes = 0
            prefillChunk = 256
            draftTokens = 4
            keepCacheInRAM = false
        }

        return Self(
            chipBrand: normalized.isEmpty ? "Apple Silicon" : normalized,
            chipGeneration: chipGeneration,
            chipTier: chipTier,
            isM5Max128GBFlagship: isM5Max128,
            wiredMemoryBudgetBytes: wiredBytes,
            primaryModelBudgetBytes: primaryBytes,
            fimSidecarBudgetBytes: fimBytes,
            warmKvCacheRamBytes: warmKvBytes,
            enableMetalIO: enableMetalIO,
            enableApple10NAX: enableApple10NAX,
            enableANEOffload: gen >= 1,
            enablePromptCacheInRAM: keepCacheInRAM,
            prefillChunkSize: prefillChunk,
            maxSpeculativeDraftTokens: draftTokens,
            residencyRefreshIntervalMs: 1000
        )
    }

    public static func current() -> Self {
        resolve(brandString: readBrandString(), physicalMemoryBytes: ProcessInfo.processInfo.physicalMemory)
    }

    public func engineEnvironmentDefaults() -> [String: String] {
        [
            "ORVLET_ENGINE_METAL_IO": enableMetalIO ? "1" : "0",
            "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS": String(residencyRefreshIntervalMs),
            "ORVLET_ENGINE_PREFILL_CHUNK_SIZE": String(prefillChunkSize),
            "ORVLET_ENGINE_SPEC_MAX_DRAFT_TOKENS": String(maxSpeculativeDraftTokens),
            "ORVLET_ENGINE_KEEP_CACHE_IN_RAM": enablePromptCacheInRAM ? "1" : "0",
            "ORVLET_ENGINE_ANE_OFFLOAD": enableANEOffload ? "1" : "0",
            "ORVLET_ENGINE_WIRED_LIMIT_BYTES": String(wiredMemoryBudgetBytes),
        ]
    }

    private static func readBrandString() -> String {
        var size = 0
        guard sysctlbyname("machdep.cpu.brand_string", nil, &size, nil, 0) == 0, size > 0 else { return "" }
        var buffer = [CChar](repeating: 0, count: size)
        guard sysctlbyname("machdep.cpu.brand_string", &buffer, &size, nil, 0) == 0 else { return "" }
        let bytes = buffer.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }
        return String(decoding: bytes, as: UTF8.self)
    }
}

public struct MacSystemTelemetry: Codable, Equatable, Sendable {
    public let thermalState: String
    public let isLowPowerModeEnabled: Bool
    public let physicalMemoryBytes: UInt64
    public let availableMemoryBytes: UInt64
    public let activeProcessorCount: Int
    public let hardwareProfile: MacHardwareAccelerationProfile

    public static func sample() -> Self {
        let processInfo = ProcessInfo.processInfo
        let thermalState: String
        switch processInfo.thermalState {
        case .nominal: thermalState = "nominal"
        case .fair: thermalState = "fair"
        case .serious: thermalState = "serious"
        case .critical: thermalState = "critical"
        @unknown default: thermalState = "unknown"
        }
        return Self(
            thermalState: thermalState,
            isLowPowerModeEnabled: processInfo.isLowPowerModeEnabled,
            physicalMemoryBytes: processInfo.physicalMemory,
            availableMemoryBytes: availableMemory(),
            activeProcessorCount: processInfo.activeProcessorCount,
            hardwareProfile: MacHardwareAccelerationProfile.current()
        )
    }

    private static func availableMemory() -> UInt64 {
        // Native macOS marks os_proc_available_memory unavailable. Report free VM pages.
        let host = mach_host_self()
        defer { mach_port_deallocate(mach_task_self_, host) }
        var stats = vm_statistics64()
        var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64>.size / MemoryLayout<integer_t>.size)
        let result = withUnsafeMutablePointer(to: &stats) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                host_statistics64(host, HOST_VM_INFO64, $0, &count)
            }
        }
        return result == KERN_SUCCESS ? UInt64(stats.free_count) * UInt64(getpagesize()) : 0
    }
}

public enum MacMemoryPressure: String, Sendable {
    case warning, critical
}

public final class MacMemoryPressureMonitor {
    private let source: any DispatchSourceMemoryPressure

    public init(handler: @escaping @Sendable (MacMemoryPressure) -> Void) {
        let pressure = DispatchSource.makeMemoryPressureSource(
            eventMask: [.warning, .critical],
            queue: DispatchQueue(label: "orvlet.mac.memory-pressure")
        )
        pressure.setEventHandler { [weak pressure] in
            guard let pressure else { return }
            if pressure.data.contains(.critical) {
                handler(.critical)
            } else if pressure.data.contains(.warning) {
                handler(.warning)
            }
        }
        source = pressure
        source.resume()
    }

    deinit { source.cancel() }
}

import Darwin
import Foundation
import Observation

/// Pure POSIX `getifaddrs()` Thunderbolt 20 Gbps / LAN / Solo node detector, pairing command
/// generator, and 1-click Coordinator controller (specs/orvlet-menubar-companion.md).
public enum OrvletTwoNodeLinkMode: String, Sendable, Codable, Equatable {
    case thunderboltBridge
    case localNetwork
    case soloNode
}

public struct OrvletNetworkInterfaceSnapshot: Sendable, Equatable {
    public var name: String
    public var isUp: Bool
    public var isRunning: Bool
    public var isLoopback: Bool
    public var ipv4Address: String?

    public init(name: String, isUp: Bool, isRunning: Bool, isLoopback: Bool, ipv4Address: String?) {
        self.name = name
        self.isUp = isUp
        self.isRunning = isRunning
        self.isLoopback = isLoopback
        self.ipv4Address = ipv4Address
    }
}

public struct OrvletTwoNodeLinkStatus: Sendable, Equatable {
    public var mode: OrvletTwoNodeLinkMode
    public var interfaceName: String?
    public var badgeText: String
    public var popoverPillText: String
    public var interfaceStatusLabel: String
    public var bandwidthClassLabel: String
    public var runtimeBindHost: String?

    public var isThunderboltReady: Bool { mode == .thunderboltBridge }
}

public enum OrvletClusterCoordinatorBackend: String, CaseIterable, Identifiable, Sendable, Codable {
    case twoNodeThunderbolt = "2-Node Thunderbolt"
    case multiNodeCluster = "2..8-Node Cluster"

    public var id: String { rawValue }
}

public enum OrvletTwoNodePeerOS: String, CaseIterable, Identifiable, Sendable {
    case windowsCUDA = "Windows CUDA PC (PowerShell)"
    case secondMacLinux = "Second Mac (bash)"
    case linuxCudaRocm = "Linux CUDA / ROCm (bash)"

    public var id: String { rawValue }
}

public struct OrvletClusterRosterEntry: Identifiable, Sendable, Codable, Equatable {
    public var id: String { nodeKey }
    public var nodeKey: String
    public var workerID: String
    public var dynamicH: Int?
    public var isQuarantined: Bool
    public var quarantineReason: String?
}

public struct OrvletMultiNodeClusterHealthSnapshot: Sendable, Codable, Equatable {
    public var ok: Bool
    public var nodeCount: Int
    public var minQuorum: Int
    public var round: Int
    public var roster: [OrvletClusterRosterEntry]
    public var quarantinedEventsCount: Int
    public var stragglerWaitSeconds: Double?

    public static func parse(healthData: Data, clusterPlanData: Data? = nil) -> OrvletMultiNodeClusterHealthSnapshot? {
        guard let obj = try? JSONSerialization.jsonObject(with: healthData) as? [String: Any] else { return nil }
        let ok = obj["ok"] as? Bool ?? (obj["status"] as? String == "ok")
        let nodeCount = min(8, max(2, (obj["node_count"] as? NSNumber)?.intValue ?? 2))
        let minQuorum = max(1, (obj["min_quorum"] as? NSNumber)?.intValue ?? ((nodeCount + 1) / 2))
        let round = (obj["round"] as? NSNumber)?.intValue ?? 0

        var hByNode: [String: Int] = [:]
        var stragglerWait: Double?
        func ingestPlan(_ p: [String: Any]?) {
            guard let p else { return }
            if let hd = (p["H_by_node"] as? [String: Any]) ?? (p["dynamic_h"] as? [String: Any]) {
                for (k, v) in hd {
                    if let h = (v as? NSNumber)?.intValue, h > 0 { hByNode[OrvletCompanionSecurityGuard.displayText(k)] = h }
                }
            }
            if let w = (p["straggler_wait_s"] as? NSNumber)?.doubleValue, w.isFinite { stragglerWait = w }
        }
        ingestPlan(obj)
        ingestPlan(obj["plan"] as? [String: Any])
        if let clusterPlanData, let planRoot = try? JSONSerialization.jsonObject(with: clusterPlanData) as? [String: Any] {
            ingestPlan(planRoot)
            ingestPlan(planRoot["plan"] as? [String: Any])
        }

        var quarantined: [String: String] = [:]
        for key in ["banned_workers", "quarantined_workers"] {
            if let dict = obj[key] as? [String: Any] {
                for (w, r) in dict {
                    quarantined[OrvletCompanionSecurityGuard.displayText(w)] = OrvletCompanionSecurityGuard.displayText(String(describing: r))
                }
            }
        }
        let rawRegistered = (obj["registered_workers"] as? [String: String]) ?? [:]
        let roster = rawRegistered.keys.sorted().map { k -> OrvletClusterRosterEntry in
            let ck = OrvletCompanionSecurityGuard.displayText(k)
            let cw = OrvletCompanionSecurityGuard.displayText(rawRegistered[k] ?? k)
            let qReason = quarantined[cw] ?? quarantined[ck]
            return OrvletClusterRosterEntry(
                nodeKey: ck,
                workerID: cw,
                dynamicH: hByNode[ck] ?? hByNode[cw],
                isQuarantined: qReason != nil,
                quarantineReason: qReason
            )
        }
        let qEvents = (obj["quarantined_events"] as? NSNumber)?.intValue ?? quarantined.count
        return OrvletMultiNodeClusterHealthSnapshot(
            ok: ok,
            nodeCount: nodeCount,
            minQuorum: minQuorum,
            round: round,
            roster: roster,
            quarantinedEventsCount: qEvents,
            stragglerWaitSeconds: stragglerWait
        )
    }
}

public enum OrvletTwoNodeLinkProbe: Sendable {
    public static func probe() -> OrvletTwoNodeLinkStatus {
        classify(interfaces: collectInterfaces())
    }

    public static func classify(interfaces: [OrvletNetworkInterfaceSnapshot]) -> OrvletTwoNodeLinkStatus {
        if let tb = interfaces.first(where: { iface in
            iface.name == "bridge0"
                && iface.isUp
                && iface.isRunning
                && !iface.isLoopback
                && iface.ipv4Address.map(isThunderboltLinkLocalIPv4) == true
        }) {
            return OrvletTwoNodeLinkStatus(
                mode: .thunderboltBridge,
                interfaceName: tb.name,
                badgeText: "THUNDERBOLT 20 Gbps READY",
                popoverPillText: "TB 20 Gbps",
                interfaceStatusLabel: "\(tb.name) Active | Thunderbolt Ready",
                bandwidthClassLabel: "20 Gbps Direct Wire (< 1 ms)",
                runtimeBindHost: tb.ipv4Address
            )
        }

        let lanCandidates = interfaces.filter { iface in
            iface.isUp && iface.isRunning && !iface.isLoopback
                && iface.ipv4Address.map(isPrivateLANIPv4) == true
        }
        if let lan = lanCandidates.first(where: { $0.name.hasPrefix("en") }) ?? lanCandidates.first {
            return OrvletTwoNodeLinkStatus(
                mode: .localNetwork,
                interfaceName: lan.name,
                badgeText: "LAN READY",
                popoverPillText: "LAN Link",
                interfaceStatusLabel: "\(lan.name) Active | Local Network",
                bandwidthClassLabel: "Private LAN (< 5 ms)",
                runtimeBindHost: lan.ipv4Address
            )
        }

        return OrvletTwoNodeLinkStatus(
            mode: .soloNode,
            interfaceName: nil,
            badgeText: "SOLO NODE",
            popoverPillText: "SOLO NODE",
            interfaceStatusLabel: "No peer wire detected | Solo node",
            bandwidthClassLabel: "Local Machine Only",
            runtimeBindHost: nil
        )
    }

    public static func collectInterfaces() -> [OrvletNetworkInterfaceSnapshot] {
        var ifaddrPtr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddrPtr) == 0, let first = ifaddrPtr else { return [] }
        defer { freeifaddrs(ifaddrPtr) }

        var snapshots: [OrvletNetworkInterfaceSnapshot] = []
        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let ptr = cursor {
            let entry = ptr.pointee
            defer { cursor = entry.ifa_next }
            guard let namePtr = entry.ifa_name,
                  let addr = entry.ifa_addr,
                  addr.pointee.sa_family == UInt8(AF_INET) else { continue }
            let flags = Int32(bitPattern: entry.ifa_flags)
            let name = String(cString: namePtr)
            var sin = sockaddr_in()
            memcpy(&sin, addr, MemoryLayout<sockaddr_in>.size)
            let hostOrder = UInt32(bigEndian: sin.sin_addr.s_addr)
            let ipString = formatIPv4(hostOrder)
            snapshots.append(
                OrvletNetworkInterfaceSnapshot(
                    name: name,
                    isUp: (flags & IFF_UP) != 0,
                    isRunning: (flags & IFF_RUNNING) != 0,
                    isLoopback: (flags & IFF_LOOPBACK) != 0,
                    ipv4Address: ipString
                )
            )
        }
        return snapshots
    }

    static func isThunderboltLinkLocalIPv4(_ address: String) -> Bool {
        guard let octets = parseIPv4Octets(address), octets.0 == 169, octets.1 == 254 else { return false }
        if octets.2 == 169 && octets.3 == 254 { return false }
        if (octets.2 == 0 && octets.3 == 0) || (octets.2 == 255 && octets.3 == 255) { return false }
        return true
    }

    static func isPrivateLANIPv4(_ address: String) -> Bool {
        guard let octets = parseIPv4Octets(address) else { return false }
        if octets.0 == 10 { return true }
        if octets.0 == 172 && (16...31).contains(octets.1) { return true }
        if octets.0 == 192 && octets.1 == 168 { return true }
        if octets.0 == 100 && (64...127).contains(octets.1) { return true }
        return false
    }

    private static func parseIPv4Octets(_ address: String) -> (UInt8, UInt8, UInt8, UInt8)? {
        var addr = in_addr()
        guard address.withCString({ inet_pton(AF_INET, $0, &addr) }) == 1 else { return nil }
        let hostOrder = UInt32(bigEndian: addr.s_addr)
        return (
            UInt8((hostOrder >> 24) & 0xFF),
            UInt8((hostOrder >> 16) & 0xFF),
            UInt8((hostOrder >> 8) & 0xFF),
            UInt8(hostOrder & 0xFF)
        )
    }

    private static func formatIPv4(_ hostOrder: UInt32) -> String {
        "\((hostOrder >> 24) & 0xFF).\((hostOrder >> 16) & 0xFF).\((hostOrder >> 8) & 0xFF).\(hostOrder & 0xFF)"
    }
}

public enum OrvletTwoNodePairSnippet: Sendable {
    public static let sessionTokenPlaceholder = "<SESSION_TOKEN>"
    public static let bridgeHostPlaceholder = "<THUNDERBOLT_BRIDGE_IP>"

    public static func coordinatorCommand(
        backend: OrvletClusterCoordinatorBackend = .twoNodeThunderbolt,
        nodeCount: Int = 3,
        port: Int = 8765
    ) -> String {
        switch backend {
        case .twoNodeThunderbolt:
            return "orvlet foundry diloco --serve-coordinator --bind-thunderbolt --port \(port)"
        case .multiNodeCluster:
            let clamped = min(8, max(2, nodeCount))
            return "orvlet foundry diloco --serve-coordinator --cluster-nodes \(clamped) --compression zlib --port \(port)"
        }
    }

    public static func previewSnippet(
        for peerOS: OrvletTwoNodePeerOS,
        mode: OrvletTwoNodeLinkMode,
        backend: OrvletClusterCoordinatorBackend = .twoNodeThunderbolt,
        nodeCount: Int = 3,
        port: Int = 8765
    ) -> String {
        let hostToken = mode == .localNetwork ? "<LAN_HOST_IP>" : bridgeHostPlaceholder
        return render(for: peerOS, host: hostToken, backend: backend, nodeCount: nodeCount, port: port)
    }

    public static func clipboardSnippet(
        for peerOS: OrvletTwoNodePeerOS,
        status: OrvletTwoNodeLinkStatus,
        backend: OrvletClusterCoordinatorBackend = .twoNodeThunderbolt,
        nodeCount: Int = 3,
        port: Int = 8765
    ) -> String {
        let host = status.runtimeBindHost ?? (status.mode == .localNetwork ? "<LAN_HOST_IP>" : bridgeHostPlaceholder)
        return render(for: peerOS, host: host, backend: backend, nodeCount: nodeCount, port: port)
    }

    private static func render(
        for peerOS: OrvletTwoNodePeerOS,
        host: String,
        backend: OrvletClusterCoordinatorBackend,
        nodeCount: Int,
        port: Int
    ) -> String {
        let coord = coordinatorCommand(backend: backend, nodeCount: nodeCount, port: port)
        switch peerOS {
        case .windowsCUDA:
            return """
            # 1) Mac Coordinator (\(backend.rawValue)):
            \(coord)
            # 2) Windows CUDA PC (PowerShell):
            $env:ORVLET_DILOCO_SESSION_TOKEN = "\(sessionTokenPlaceholder)"
            curl.exe --fail --show-error --retry 3 "http://\(host):\(port)/health"
            """
        case .secondMacLinux:
            return """
            # 1) Mac Coordinator (\(backend.rawValue)):
            \(coord)
            # 2) Second Mac (bash):
            export ORVLET_DILOCO_SESSION_TOKEN="\(sessionTokenPlaceholder)"
            curl --fail --show-error --retry 3 "http://\(host):\(port)/health"
            """
        case .linuxCudaRocm:
            return """
            # 1) Mac Coordinator (\(backend.rawValue)):
            \(coord)
            # 2) Linux CUDA / ROCm Node (bash, DPKT1Z zlib compression):
            export ORVLET_DILOCO_SESSION_TOKEN="\(sessionTokenPlaceholder)"
            export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1
            curl --fail --show-error --retry 3 "http://\(host):\(port)/cluster_plan"
            """
        }
    }
}

@MainActor
@Observable
public final class OrvletTwoNodeCoordinatorController {
    public private(set) var isRunning = false
    public private(set) var statusText = "COORDINATOR IDLE"
    public private(set) var lastOutput: String?
    @ObservationIgnored private var process: Process?
    @ObservationIgnored private var pipe: Pipe?

    public init() {}

    nonisolated public static func coordinatorArguments(executableScript: URL, port: Int = 8765) -> [String] {
        ["-I", "-B", executableScript.path, "--serve-coordinator", "--bind-thunderbolt", "--port", String(port)]
    }

    public func start(executable: URL, arguments: [String], workingDirectory: URL) {
        guard !isRunning else { return }
        guard FileManager.default.isExecutableFile(atPath: executable.path) else {
            statusText = "COORDINATOR EXECUTABLE MISSING"
            return
        }
        let task = Process()
        task.executableURL = executable
        task.arguments = arguments
        task.currentDirectoryURL = workingDirectory
        task.environment = OrvletCompanionSecurityGuard.scrubChildEnv()
        task.standardInput = FileHandle.nullDevice
        let outPipe = Pipe()
        task.standardOutput = outPipe
        task.standardError = outPipe

        outPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { return }
            let raw = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !raw.isEmpty else { return }
            let clean = OrvletCompanionSecurityGuard.displayText(raw)
            Task { @MainActor [weak self] in self?.lastOutput = clean }
        }
        task.terminationHandler = { [weak self] finished in
            let code = finished.terminationStatus
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.pipe?.fileHandleForReading.readabilityHandler = nil
                self.isRunning = false
                self.process = nil
                self.pipe = nil
                if self.statusText != "COORDINATOR STOPPED" {
                    self.statusText = code == 0 ? "COORDINATOR STOPPED" : "COORDINATOR EXITED (\(code))"
                }
            }
        }
        do {
            try task.run()
            process = task
            pipe = outPipe
            isRunning = true
            statusText = "COORDINATOR RUNNING (Thunderbolt)"
        } catch {
            outPipe.fileHandleForReading.readabilityHandler = nil
            statusText = "COORDINATOR FAILED TO START"
            lastOutput = OrvletCompanionSecurityGuard.displayText(error.localizedDescription)
        }
    }

    public func stop() {
        pipe?.fileHandleForReading.readabilityHandler = nil
        if let target = process, target.isRunning {
            statusText = "COORDINATOR STOPPED"
            target.terminate()
            let pid = target.processIdentifier
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.75) {
                if target.isRunning, pid > 1 { Darwin.kill(pid, SIGKILL) }
            }
        } else {
            statusText = "COORDINATOR STOPPED"
        }
        isRunning = false
        process = nil
        pipe = nil
    }
}

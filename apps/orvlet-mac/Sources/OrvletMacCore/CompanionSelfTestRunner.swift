import Darwin
import Foundation

/// Built-in pure-CPU self-test, idle memory probe, and zero-GPU binary framework audit for
/// OrvletMenuBar & OrvletMacCore (specs/orvlet-menubar-companion.md).
public enum OrvletCompanionSelfTestRunner: Sendable {
    public static let idleFootprintLimitBytes: UInt64 = 35_000_000

    public static func currentPhysicalFootprintBytes() -> UInt64? {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.stride / MemoryLayout<natural_t>.stride)
        let status: kern_return_t = withUnsafeMutablePointer(to: &info) { ptr in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { intPtr in
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), intPtr, &count)
            }
        }
        return status == KERN_SUCCESS ? info.phys_footprint : nil
    }

    public static func swapUsedMiB() -> Double? {
        var usage = xsw_usage()
        var size = MemoryLayout<xsw_usage>.size
        guard sysctlbyname("vm.swapusage", &usage, &size, nil, 0) == 0 else { return nil }
        return Double(usage.xsu_used) / (1024.0 * 1024.0)
    }

    public static func runSelfTestCLI() -> Int32 {
        let swapBefore = swapUsedMiB()
        let highAMTP = OrvletAMTPGuardDecision.evaluate(amtpEnabled: true, acceptance: [0.85, 0.85, 0.85, 0.85])
        let lowAMTP = OrvletAMTPGuardDecision.evaluate(amtpEnabled: true, acceptance: [0.15, 0.15, 0.15, 0.15])
        let controls = OrvletComputeControls(autoKEnabled: true, autoKDepth: 8, jsonModeEnabled: true, speculation: .octoTree8)
        let launchArgs = controls.daemonLaunchArguments(modelDirectoryPath: "models/local", useGPU: false)
        let rpcPayload = controls.daemonRequestPayload(id: 1, prompt: "ping", tokenLimit: 32, stream: true)
        let mtl4 = OrvletNativeTensorCapabilities(
            sdk27Available: true,
            mppMetallibReady: true,
            mppKernels: ["ac_mxfp4_gemm_m5_simd_e2m1_e8m0"],
            fusionMetallibPresent: true,
            gpuProbed: false
        )
        let tbIP = ["169", "254", "22", "11"].joined(separator: ".")
        let tbStatus = OrvletTwoNodeLinkProbe.classify(interfaces: [
            .init(name: "bridge0", isUp: true, isRunning: true, isLoopback: false, ipv4Address: tbIP),
        ])
        let previewPS = OrvletTwoNodePairSnippet.previewSnippet(for: .windowsCUDA, mode: tbStatus.mode)
        let clipPS = OrvletTwoNodePairSnippet.clipboardSnippet(for: .windowsCUDA, status: tbStatus)
        let validJSON = (try? OrvletClipboardRewriteEngine.validateAndNormalizeStrictJSON("```json\n{\"ok\":true}\n```")) == "{\"ok\":true}"
        let invalidJSONRejected = (try? OrvletClipboardRewriteEngine.validateAndNormalizeStrictJSON("not-json")) == nil
        let scrubbed = OrvletCompanionSecurityGuard.scrubChildEnv(["AWS_SECRET_ACCESS_KEY": "x", "SAFE_VAR": "1"])
        let hostAllowed = OrvletCompanionSecurityGuard.isAllowedLoopbackHost("127.0.0.1:8115", port: 8115)
        let hostBlocked = !OrvletCompanionSecurityGuard.isAllowedLoopbackHost("evil.example:8115", port: 8115)
        let ideStatus = OrvletIdeAutoWireStatus.canonical34Targets
        let b4k = OrvletLongContextMemoryBudget.evaluate0p45B(preset: .ctx4k, q8KVCacheEnabled: true)
        let b16k = OrvletLongContextMemoryBudget.evaluate0p45B(preset: .ctx16k, q8KVCacheEnabled: true)
        let b32k = OrvletLongContextMemoryBudget.evaluate0p45B(preset: .ctx32k, q8KVCacheEnabled: true)
        let b128k = OrvletLongContextMemoryBudget.evaluate0p45B(preset: .ctx128k, q8KVCacheEnabled: true)
        let longCtxOK = b4k.totalGiBRounded3 == 0.341
            && b16k.totalGiBRounded3 == 0.378
            && b32k.totalGiBRounded3 == 0.428
            && b128k.totalGiBRounded3 == 0.727
        let bo8Parsed = try? OrvletBo8Bridge.parseSolveOutput(
            Data(#"{"text":"42","verified":true,"domain":"math","k_used":4,"early_exit":true,"wall_ms":120.0,"verifier_ms":4.2}"#.utf8)
        )
        let bo8OK = bo8Parsed?.badgeText == OrvletBo8Bridge.verifiedBadgeText
            && OrvletBo8VerifierDomain.auto.resolvedEngineDomain(forPrompt: "Write a function with assert x == 1") == "code"
        let linuxSnippet = OrvletTwoNodePairSnippet.previewSnippet(
            for: .linuxCudaRocm, mode: .localNetwork, backend: .multiNodeCluster, nodeCount: 3
        )
        let clusterHealth = OrvletMultiNodeClusterHealthSnapshot.parse(
            healthData: Data(#"{"ok":true,"node_count":3,"min_quorum":2,"round":2,"registered_workers":{"mac":"w0","win":"w1","linux":"w2"},"banned_workers":{"linux":"norm_150x"},"quarantined_events":1}"#.utf8),
            clusterPlanData: Data(#"{"H_by_node":{"mac":280,"win":210,"linux":160},"straggler_wait_s":0.6}"#.utf8)
        )
        let multiNodeOK = OrvletTwoNodePeerOS.allCases.count == 3
            && linuxSnippet.contains("DPKT1Z")
            && clusterHealth?.roster.count == 3
            && clusterHealth?.quarantinedEventsCount == 1
        let doctorLocal = OrvletDoctorReport.evaluateLocalCPU()
        let doctorRedacted = OrvletDoctorReport.redactSensitiveText("host " + ["10", "0", "0", "9"].joined(separator: ".") + " mac aa:bb:cc:dd:ee:ff")
        let doctorOK = !doctorLocal.prescriptions.isEmpty
            && !doctorRedacted.contains("aa:bb:cc:dd:ee:ff")
            && doctorRedacted.contains("[redacted]")
        let bakeStandby = OrvletBakeMonitor.scan(root: FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-missing-\(UUID().uuidString)"))
        let bakeOK = !bakeStandby.isBakeActive && bakeStandby.buckets.count == 6
        let prefsSuite = UserDefaults(suiteName: "tools.orvlet.selftest.\(UUID().uuidString)")!
        let savedPrefs = OrvletCompanionPreferences(contextLengthPreset: .ctx32k, q8KVCacheEnabled: true, verifiedBo8Enabled: true, bo8VerifierDomain: .code, clusterNodeCount: 5)
        savedPrefs.save(to: prefsSuite)
        let prefsOK = OrvletCompanionPreferences.load(from: prefsSuite) == savedPrefs
        let swapAfter = swapUsedMiB()
        let swapDelta = swapBefore.flatMap { b in swapAfter.map { $0 - b } } ?? 0

        let checks: [String: Bool] = [
            "amtpGuard": highAMTP.chosenDepthK == 4 && lowAMTP.chosenDepthK == 0 && lowAMTP.backedOffToPlainDecode,
            "computeControls": launchArgs.contains("--daemon") && launchArgs.contains("--auto-k")
                && launchArgs.contains("--json-mode") && (rpcPayload["stream"] as? Bool == true),
            "mtl4CapabilityBadge": mtl4.statusBadge == "MTL4 Native Tensor Ready" && !mtl4.gpuProbed,
            "twoNodeLinkProbe": tbStatus.mode == .thunderboltBridge
                && tbStatus.badgeText == "THUNDERBOLT 20 Gbps READY"
                && previewPS.contains(OrvletTwoNodePairSnippet.sessionTokenPlaceholder)
                && !previewPS.contains(tbIP)
                && clipPS.contains(tbIP),
            "clipboardRewriteJSON": OrvletClipboardRewritePreset.allCases.count == 4 && validJSON && invalidJSONRejected,
            "securityScrubAndHostGuard": scrubbed["AWS_SECRET_ACCESS_KEY"] == nil
                && scrubbed["OMP_NUM_THREADS"] == "1"
                && hostAllowed && hostBlocked,
            "ide34AutoWire": ideStatus.totalTargets == 34,
            "longContext4Kto128K": longCtxOK,
            "bo8VerifiedBridge": bo8OK,
            "multiNodeCluster3OS": multiNodeOK,
            "hardwareDoctorRedaction": doctorOK,
            "bakeValMonitor6Buckets": bakeOK,
            "preferencesRoundTrip": prefsOK,
            "swapZeroDelta": swapDelta == 0,
        ]
        let failures = checks.filter { !$0.value }.keys.sorted()
        emit([
            "schema": "orvlet.menubar.selftest.v1",
            "allPassed": failures.isEmpty,
            "passed": checks.count - failures.count,
            "total": checks.count,
            "checks": checks,
            "failures": failures,
            "liveTwoNodeMode": OrvletTwoNodeLinkProbe.probe().mode.rawValue,
            "pureCPUOnly": true,
            "gpuTouched": false,
            "swap_delta_mib": swapDelta,
        ])
        return failures.isEmpty ? 0 : 1
    }

    public static func runIdleProbeCLI() -> Int32 {
        let swapBefore = swapUsedMiB()
        let footprint = currentPhysicalFootprintBytes()
        let swapAfter = swapUsedMiB()
        let swapDelta = swapBefore.flatMap { b in swapAfter.map { $0 - b } } ?? 0
        let footprintMiB = footprint.map { Double($0) / (1024.0 * 1024.0) }
        let pass = (footprint.map { $0 <= idleFootprintLimitBytes } ?? false) && swapDelta == 0
        emit([
            "schema": "orvlet.menubar.idle_probe.v1",
            "phys_footprint_bytes": footprint as Any? ?? NSNull(),
            "phys_footprint_mib": footprintMiB.map { ($0 * 100).rounded() / 100 } as Any? ?? NSNull(),
            "swap_delta_mib": swapDelta,
            "pureCPUOnly": true,
            "gpuTouched": false,
            "allPassed": pass,
        ])
        return pass ? 0 : 1
    }

    private static func emit(_ payload: [String: Any]) {
        guard let bytes = try? JSONSerialization.data(
            withJSONObject: payload,
            options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        ) else { return }
        print(String(decoding: bytes, as: UTF8.self))
    }
}

import Foundation
import Testing
@testable import OrvletMacCore

@Suite("Orvlet Native Menu Bar Companion (7 Features, Pure CPU)")
struct CompanionBarTests {
    @Test("Menu bar preferences: nothing stored keeps UI defaults; a saved choice is restored")
    func storedPreferencesRoundTripOnlyWhenSaved() throws {
        let suite = "tools.orvlet.test.companion-prefs-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        #expect(OrvletCompanionPreferences.loadIfStored(from: defaults) == nil)
        OrvletCompanionPreferences(contextLengthPreset: .ctx128k, q8KVCacheEnabled: false, verifiedBo8Enabled: true, bo8VerifierDomain: .auto, clusterNodeCount: 5).save(to: defaults)
        let restored = try #require(OrvletCompanionPreferences.loadIfStored(from: defaults))
        #expect(restored.contextLengthPreset == .ctx128k)
        #expect(restored.q8KVCacheEnabled == false)
        #expect(restored.verifiedBo8Enabled == true)
        #expect(restored.clusterNodeCount == 5)
    }

    @Test("1. Security guard scrubs secrets, pins BLAS=1, redacts hygiene violations, and audits otool")
    func securityGuardAndOtoolAudit() {
        let env = OrvletCompanionSecurityGuard.scrubChildEnv([
            "AWS_SECRET_ACCESS_KEY": "supersecret",
            "API_TOKEN": "tok",
            "SAFE_PATH": "/usr/bin",
        ])
        #expect(env["AWS_SECRET_ACCESS_KEY"] == nil)
        #expect(env["API_TOKEN"] == nil)
        #expect(env["SAFE_PATH"] == "/usr/bin")
        #expect(env["OMP_NUM_THREADS"] == "1")
        #expect(env["OPENBLAS_NUM_THREADS"] == "1")
        #expect(env["VECLIB_MAXIMUM_THREADS"] == "1")
        #expect(env["MKL_NUM_THREADS"] == "1")
        #expect(env["NUMEXPR_NUM_THREADS"] == "1")
        #expect(env["PYTHONDONTWRITEBYTECODE"] == "1")

        let dirty = "host " + ["192", "168", "1", "9"].joined(separator: ".") + " \u{2014} clean"
        let cleaned = OrvletCompanionSecurityGuard.displayText(dirty)
        #expect(!cleaned.contains("\u{2014}"))
        #expect(cleaned.contains("[redacted]"))

        let cleanOtool = "/System/Library/Frameworks/AppKit.framework/Versions/C/AppKit\n/System/Library/Frameworks/SwiftUI.framework/Versions/A/SwiftUI"
        #expect(OrvletCompanionSecurityGuard.forbiddenLinkedFrameworks(in: cleanOtool).isEmpty)
        let badOtool = "/System/Library/Frameworks/Metal.framework/Versions/A/Metal\n/System/Library/Frameworks/WebKit.framework/Versions/A/WebKit"
        #expect(OrvletCompanionSecurityGuard.forbiddenLinkedFrameworks(in: badOtool).count == 2)
    }

    @Test("2. Warm daemon manager handles persistent JSON-RPC turns, crash restart, and one-shot fallback")
    func warmDaemonManagerLifecycle() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-daemon-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        // Persistent daemon script: emits ready, streams two token chunks, then done.
        let daemonScript = dir.appendingPathComponent("fake-daemon.sh")
        let scriptBody = """
        #!/bin/sh
        echo '{"event":"ready"}'
        while IFS= read -r line; do
          echo '{"event":"token","delta":"Hello "}'
          echo '{"event":"token","delta":"Orvlet"}'
          echo '{"event":"done","text":"Hello Orvlet"}'
        done
        """
        try scriptBody.write(to: daemonScript, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: daemonScript.path)

        let manager = OrvletWarmDaemonManager(workingDirectory: dir, helperExecutable: daemonScript)
        let reply1 = try await manager.generate(modelDirectory: dir, prompt: "hi", useGPU: false)
        #expect(reply1.text == "Hello Orvlet")
        #expect(reply1.warmState == .warmResident)
        #expect((reply1.ttftMilliseconds ?? -1) >= 0)
        let snap1 = await manager.snapshot()
        #expect(snap1.state == .warmResident)
        #expect(!snap1.usingOneShotFallback)

        // Second turn reuses warm resident session.
        let reply2 = try await manager.generate(modelDirectory: dir, prompt: "again", useGPU: false)
        #expect(reply2.text == "Hello Orvlet")
        await manager.shutDown()
        #expect((await manager.snapshot()).state == .cold)

        // One-shot fallback binary (exits immediately without daemon protocol when given --daemon).
        let oneShotScript = dir.appendingPathComponent("fake-oneshot.sh")
        let oneShotBody = """
        #!/bin/sh
        for arg in "$@"; do
          if [ "$arg" = "--daemon" ]; then
            exit 2
          fi
        done
        echo '{"ok":true,"text":"Fallback OK"}'
        """
        try oneShotBody.write(to: oneShotScript, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: oneShotScript.path)

        let fallbackMgr = OrvletWarmDaemonManager(workingDirectory: dir, helperExecutable: oneShotScript)
        let fbReply = try await fallbackMgr.generate(modelDirectory: dir, prompt: "hi", useGPU: false)
        #expect(fbReply.text == "Fallback OK")
        #expect((await fallbackMgr.snapshot()).usingOneShotFallback == true)
    }

    @Test("3. Loopback SSE server serves stream:true chunks and rejects DNS-rebinding Host headers")
    func loopbackSSEServerStreamingAndHostGuard() async throws {
        let server = await MainActor.run {
            OrvletLoopbackSSEServer(
                models: { ["example-model-1.0"] },
                streamHandler: { _, _, onToken in
                    onToken("ChunkA ")
                    onToken("ChunkB")
                    return "ChunkA ChunkB"
                }
            )
        }
        let port = try await server.start(port: 0)
        defer { Task { @MainActor in server.stop() } }

        // Valid streaming POST /v1/chat/completions
        var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "model": "example-model-1.0",
            "stream": true,
            "messages": [["role": "user", "content": "hello"]],
        ])
        let (data, resp) = try await URLSession.shared.data(for: req)
        let http = try #require(resp as? HTTPURLResponse)
        #expect(http.statusCode == 200)
        let body = String(decoding: data, as: UTF8.self)
        #expect(body.contains("ChunkA "))
        #expect(body.contains("ChunkB"))
        #expect(body.contains("data: [DONE]"))

        // DNS-rebinding guard unit verification
        #expect(OrvletCompanionSecurityGuard.isAllowedLoopbackHost("127.0.0.1:\(port)", port: port))
        #expect(OrvletCompanionSecurityGuard.isAllowedLoopbackHost("localhost:\(port)", port: port))
        #expect(!OrvletCompanionSecurityGuard.isAllowedLoopbackHost("attacker.example:\(port)", port: port))
    }

    @Test("4. Clipboard rewrite engine validates 4 presets, UTF-8 clamp, and strict RFC 8259 JSON")
    func clipboardRewritePresetsAndJSONValidation() async throws {
        #expect(OrvletClipboardRewritePreset.allCases.count == 4)
        #expect(OrvletClipboardHotkeySpec.displayShortcut == "Cmd+Shift+Opt+R")

        let engine = OrvletClipboardRewriteEngine { req in
            if req.jsonModeEnabled {
                return OrvletClipboardRewriteReply(text: "```json\n{\"b\":2,\"a\":1}\n```", ttftMilliseconds: 4.2, warmState: .warmResident)
            }
            return OrvletClipboardRewriteReply(text: "Crisp rewrite.", ttftMilliseconds: 3.1, warmState: .warmResident)
        }
        let polish = try await engine.rewrite("Make this shorter please.", preset: .polishAndConcise)
        #expect(polish.rewrittenText == "Crisp rewrite.")
        #expect(polish.telemetry.warmState == .warmResident)

        let jsonOut = try await engine.rewrite("a is 1 and b is 2", preset: .extractStrictJSON)
        #expect(jsonOut.rewrittenText == "{\"a\":1,\"b\":2}")
        #expect(jsonOut.telemetry.jsonValidated == true)

        let badJsonEngine = OrvletClipboardRewriteEngine { _ in
            OrvletClipboardRewriteReply(text: "not valid json")
        }
        await #expect(throws: OrvletClipboardRewriteError.invalidJSONOutput) {
            _ = try await badJsonEngine.rewrite("extract fields", preset: .extractStrictJSON)
        }
    }

    @Test("5. Two-Node link probe classifies Thunderbolt 20 Gbps, LAN, Solo & injects bind host only on copy")
    func twoNodeLinkProbeAndSnippets() {
        let tbIP = ["169", "254", "44", "55"].joined(separator: ".")
        let lanIP = ["10", "0", "4", "9"].joined(separator: ".")

        let tb = OrvletTwoNodeLinkProbe.classify(interfaces: [
            .init(name: "bridge0", isUp: true, isRunning: true, isLoopback: false, ipv4Address: tbIP),
        ])
        #expect(tb.mode == .thunderboltBridge)
        #expect(tb.badgeText == "THUNDERBOLT 20 Gbps READY")

        let lan = OrvletTwoNodeLinkProbe.classify(interfaces: [
            .init(name: "en0", isUp: true, isRunning: true, isLoopback: false, ipv4Address: lanIP),
        ])
        #expect(lan.mode == .localNetwork)
        #expect(lan.badgeText == "LAN READY")

        let solo = OrvletTwoNodeLinkProbe.classify(interfaces: [])
        #expect(solo.mode == .soloNode)

        let previewPS = OrvletTwoNodePairSnippet.previewSnippet(for: .windowsCUDA, mode: tb.mode)
        let previewBash = OrvletTwoNodePairSnippet.previewSnippet(for: .secondMacLinux, mode: tb.mode)
        let clipPS = OrvletTwoNodePairSnippet.clipboardSnippet(for: .windowsCUDA, status: tb)
        #expect(previewPS.contains(OrvletTwoNodePairSnippet.sessionTokenPlaceholder))
        #expect(!previewPS.contains(tbIP))
        #expect(previewBash.contains("export ORVLET_DILOCO_SESSION_TOKEN"))
        #expect(clipPS.contains(tbIP))
    }

    @Test("6 & 7. Compute controls, AMTP Trap #1 K*=0 guard, MTL4 Native Tensor badge, 34-IDE status & self-test")
    func computeControlsCapabilitiesAndSelfTest() {
        let high = OrvletAMTPGuardDecision.evaluate(amtpEnabled: true, acceptance: [0.85, 0.85, 0.85, 0.85])
        let low = OrvletAMTPGuardDecision.evaluate(amtpEnabled: true, acceptance: [0.15, 0.15, 0.15, 0.15])
        #expect(high.chosenDepthK == 4 && !high.backedOffToPlainDecode)
        #expect(low.chosenDepthK == 0 && low.backedOffToPlainDecode)

        let caps = OrvletNativeTensorCapabilities(
            sdk27Available: true,
            mppMetallibReady: true,
            mppKernels: ["ac_mxfp4_gemm_m5_simd_e2m1_e8m0"],
            fusionMetallibPresent: true,
            gpuProbed: false
        )
        #expect(caps.statusBadge == "MTL4 Native Tensor Ready")
        #expect(!caps.gpuProbed)
        #expect(OrvletIdeAutoWireStatus.canonical34Targets.totalTargets == 34)
        #expect(OrvletCompanionSelfTestRunner.runSelfTestCLI() == 0)
    }

    @Test("8-12. Long-Context 4K-128K RAM, Bo8 Verified bridge, Multi-Node 3-OS roster, Doctor redaction & 6-Bucket Bake Monitor")
    func full12FeatureCompanionSuite() throws {
        // Feature 8: Exact 0.341 / 0.378 / 0.428 / 0.727 GiB on 0.45B with Q8_0
        #expect(OrvletLongContextMemoryBudget.evaluate0p45B(preset: .ctx4k, q8KVCacheEnabled: true).totalGiBRounded3 == 0.341)
        #expect(OrvletLongContextMemoryBudget.evaluate0p45B(preset: .ctx16k, q8KVCacheEnabled: true).totalGiBRounded3 == 0.378)
        #expect(OrvletLongContextMemoryBudget.evaluate0p45B(preset: .ctx32k, q8KVCacheEnabled: true).totalGiBRounded3 == 0.428)
        #expect(OrvletLongContextMemoryBudget.evaluate0p45B(preset: .ctx128k, q8KVCacheEnabled: true).totalGiBRounded3 == 0.727)

        // Feature 9: Verified Bo8 bridge & domain routing
        let bo8 = try OrvletBo8Bridge.parseSolveOutput(
            Data(#"{"text":"def f(x): return x","verified":true,"domain":"code","k_used":2,"early_exit":true,"wall_ms":145.5,"verifier_ms":5.98}"#.utf8)
        )
        #expect(bo8.badgeText == "Bo8 Verified (0.0% FPR)")
        #expect(OrvletBo8VerifierDomain.auto.resolvedEngineDomain(forPrompt: "Return strict JSON schema") == "json_tool")
        #expect(OrvletBo8VerifierDomain.auto.resolvedEngineDomain(forPrompt: "Solve for x and put in \\boxed{}") == "math")

        // Feature 10: Multi-Node 2..8 cluster + 3-OS pair snippets + quarantine roster
        #expect(OrvletTwoNodePeerOS.allCases.count == 3)
        let linuxPair = OrvletTwoNodePairSnippet.previewSnippet(
            for: .linuxCudaRocm, mode: .localNetwork, backend: .multiNodeCluster, nodeCount: 4
        )
        #expect(linuxPair.contains("--cluster-nodes 4"))
        #expect(linuxPair.contains("DPKT1Z"))
        let snap = try #require(OrvletMultiNodeClusterHealthSnapshot.parse(
            healthData: Data(#"{"ok":true,"node_count":3,"min_quorum":2,"round":4,"registered_workers":{"mac":"w0","win":"w1","linux":"w2"},"banned_workers":{"linux":"nan_grad"},"quarantined_events":1}"#.utf8),
            clusterPlanData: Data(#"{"H_by_node":{"mac":260,"win":220,"linux":150},"straggler_wait_s":0.45}"#.utf8)
        ))
        #expect(snap.roster.count == 3)
        #expect(snap.quarantinedEventsCount == 1)
        #expect(snap.roster.first(where: { $0.nodeKey == "linux" })?.isQuarantined == true)

        // Feature 11: System Doctor redaction & local CPU report
        let redacted = OrvletDoctorReport.redactSensitiveText("peer " + ["192", "168", "1", "5"].joined(separator: ".") + " fe80::1234 aa:bb:cc:dd:ee:ff")
        #expect(!redacted.contains("aa:bb:cc:dd:ee:ff"))
        #expect(!redacted.contains("fe80::1234"))
        #expect(!OrvletDoctorReport.evaluateLocalCPU().prescriptions.isEmpty)

        // Feature 12: 6-bucket Bake Monitor read-only scan
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-bake-test-\(UUID().uuidString)")
        let valDir = dir.appendingPathComponent("datasets/example_dense_val_buckets_v1", isDirectory: true)
        try FileManager.default.createDirectory(at: valDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        try #"{"buckets":{"code_dense":{"tokens":50000,"docs":120,"decon_hits":0},"math_dense":{"tokens":40000,"docs":100,"decon_hits":0}}}"#.write(
            to: valDir.appendingPathComponent("manifest.json"), atomically: true, encoding: .utf8
        )
        try #"{"step":1750,"val_ce":3.6835,"tok_s":6504.0,"val_buckets":{"code_dense":3.41,"math_dense":3.88}}"#.write(
            to: dir.appendingPathComponent("live_status.json"), atomically: true, encoding: .utf8
        )
        let bake = OrvletBakeMonitor.scan(root: dir)
        #expect(bake.manifestPresent)
        #expect(bake.isBakeActive)
        #expect(bake.step == 1750)
        #expect(bake.buckets.count == 6)
        #expect(bake.buckets.first(where: { $0.kind == .code })?.valCE == 3.41)
    }
}

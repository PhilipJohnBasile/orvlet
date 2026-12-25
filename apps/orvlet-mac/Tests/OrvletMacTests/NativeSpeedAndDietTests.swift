import Foundation
@testable import OrvletMacCore
import XCTest

final class NativeSpeedAndDietTests: XCTestCase {
    func testStartupAccelerationPolicyBypassesCacheStrictlyForOneTimeLogin() {
        let loginURL = URL(string: "http://127.0.0.1:51234/?login=deadbeef0123")!
        let rootURL = URL(string: "http://127.0.0.1:51234/")!
        let assetURL = URL(string: "http://127.0.0.1:51234/assets/index-abc123.js")!
        let emptyLoginURL = URL(string: "http://127.0.0.1:51234/?login=")!

        XCTAssertTrue(StartupAccelerationPolicy.isOneTimeLoginURL(loginURL))
        XCTAssertEqual(StartupAccelerationPolicy.requestCachePolicy(for: loginURL), .reloadIgnoringLocalCacheData)
        XCTAssertEqual(StartupAccelerationPolicy.buildInitialRequest(for: loginURL).cachePolicy, .reloadIgnoringLocalCacheData)

        XCTAssertFalse(StartupAccelerationPolicy.isOneTimeLoginURL(rootURL))
        XCTAssertEqual(StartupAccelerationPolicy.requestCachePolicy(for: rootURL), .useProtocolCachePolicy)
        XCTAssertEqual(StartupAccelerationPolicy.requestCachePolicy(for: assetURL), .useProtocolCachePolicy)
        XCTAssertEqual(StartupAccelerationPolicy.requestCachePolicy(for: emptyLoginURL), .useProtocolCachePolicy)
    }

    func testStartupAccelerationPolicyNativeQuickEntryDefaultAndOverride() {
        XCTAssertTrue(StartupAccelerationPolicy.shouldUseNativeQuickEntry(environment: [:]))
        XCTAssertTrue(StartupAccelerationPolicy.shouldUseNativeQuickEntry(environment: ["ORVLET_MAC_QUICK_ENTRY_WEBVIEW": "0"]))
        XCTAssertFalse(StartupAccelerationPolicy.shouldUseNativeQuickEntry(environment: ["ORVLET_MAC_QUICK_ENTRY_WEBVIEW": "1"]))
    }

    func testQuickEntryPolicySanitizesAndParsesSlashCommandsSafely() {
        XCTAssertNil(QuickEntryPolicy.sanitizePrompt("   \n\t "))
        XCTAssertNil(QuickEntryPolicy.sanitizePrompt("hello\0world"))
        XCTAssertEqual(QuickEntryPolicy.sanitizePrompt("  refactor cache  "), "refactor cache")

        let current = QuickEntryPolicy.parseInput("Check tests", workspaceLabel: "Orvlet")
        XCTAssertEqual(current, QuickEntrySubmission(prompt: "Check tests", workspaceLabel: "Orvlet", action: .draftInCurrentWindow))

        let newTask = QuickEntryPolicy.parseInput("/new Build shader", workspaceLabel: "Orvlet")
        XCTAssertEqual(newTask, QuickEntrySubmission(prompt: "Build shader", workspaceLabel: "Orvlet", action: .draftInNewTask))

        let palette = QuickEntryPolicy.parseInput("/palette", workspaceLabel: "Orvlet")
        XCTAssertEqual(palette, QuickEntrySubmission(prompt: "", workspaceLabel: "Orvlet", action: .openCommandPalette))

        let workspace = QuickEntryPolicy.parseInput("/workspace", workspaceLabel: "Orvlet")
        XCTAssertEqual(workspace, QuickEntrySubmission(prompt: "", workspaceLabel: "Orvlet", action: .openWorkspace))

        XCTAssertEqual(QuickEntryPolicy.workspaceDisplayLabel(for: "/workspace/Orvlet"), "Orvlet")
        XCTAssertEqual(QuickEntryPolicy.workspaceDisplayLabel(for: nil), "Active Window")
    }

    func testNativeTerminalIslandProbeSelectsBundledGhosttyOrFallsBackCleanly() {
        let contents = URL(fileURLWithPath: "/Applications/OrvletMac.app/Contents")
        let fallback = NativeTerminalIslandProbe.probe(bundleContentsURL: contents) { _ in false }
        XCTAssertEqual(fallback.backend, .webFallback)
        XCTAssertNil(fallback.dylibPath)
        XCTAssertEqual(fallback.targetFrameRateHz, 120)
        XCTAssertNotNil(fallback.fallbackReason)

        let expectedPath = contents.appendingPathComponent("Frameworks/libghostty-vt.dylib").path
        let bundled = NativeTerminalIslandProbe.probe(bundleContentsURL: contents) { $0 == expectedPath }
        XCTAssertEqual(bundled.backend, .ghosttyMetal)
        XCTAssertEqual(bundled.dylibPath, expectedPath)
        XCTAssertTrue(bundled.supportsKittyGraphics)
        XCTAssertNil(bundled.fallbackReason)
    }

    func testProMotionFramePacerTracks120HzBudget() {
        var pacer = ProMotionFramePacer(budgetMs: 8.33, maxSamples: 100)
        for duration in [4.1, 5.2, 6.0, 7.1, 7.8, 8.0, 6.5, 5.9, 6.2, 7.4] {
            pacer.record(frameDurationMs: duration)
        }
        let healthy = pacer.summary()
        XCTAssertEqual(healthy.sampleCount, 10)
        XCTAssertEqual(healthy.droppedFrames, 0)
        XCTAssertTrue(healthy.withinBudget)

        pacer.record(frameDurationMs: 14.5)
        let degraded = pacer.summary()
        XCTAssertEqual(degraded.droppedFrames, 1)
        XCTAssertFalse(degraded.withinBudget)
    }

    func testHostLaunchConfigurationSetsNodeCompileCacheAndRespectsOverrides() throws {
        let storageRoot = URL(fileURLWithPath: "/tmp/orvlet-mac-test-root")
        let config = HostLaunchConfiguration(
            node: URL(fileURLWithPath: "/tmp/node"),
            serverEntry: URL(fileURLWithPath: "/tmp/entry-http.js"),
            webRoot: URL(fileURLWithPath: "/tmp/web"),
            agentEntry: URL(fileURLWithPath: "/tmp/orvlet.cjs"),
            workspace: URL(fileURLWithPath: "/tmp/ws"),
            storageRoot: storageRoot
        )
        let defaultEnv = try config.environment(inheriting: ["HOME": "/tmp"])
        XCTAssertEqual(
            defaultEnv["NODE_COMPILE_CACHE"],
            "/tmp/orvlet-mac-test-root/.orvlet/cache/node-compile-cache"
        )
        let disabledEnv = try config.environment(inheriting: ["NODE_DISABLE_COMPILE_CACHE": "1"])
        XCTAssertNil(disabledEnv["NODE_COMPILE_CACHE"])
        let userEnv = try config.environment(inheriting: ["NODE_COMPILE_CACHE": "/tmp/custom-cache"])
        XCTAssertNil(userEnv["NODE_COMPILE_CACHE"])
    }
}

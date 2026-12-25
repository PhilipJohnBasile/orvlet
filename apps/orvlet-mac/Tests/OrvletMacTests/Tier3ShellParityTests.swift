import CryptoKit
import Foundation
@testable import OrvletMacCore
import Security
import Testing

// MARK: - MAC-14: Multi-Window Registry, Host Independence, Restoration & Auxiliary Role Admission

@Test func multiWindowRegistryIsolatesWorkspacesBadgesSummariesAndCloseCleanup() throws {
    var registry = WindowRegistry()

    let winA = WindowDescriptor(
        windowId: "win-a",
        role: .main,
        workspaceKey: "/Users/dev/project-alpha",
        frame: WindowFrame(x: 100, y: 100, width: 1200, height: 800),
        isFocused: true
    )
    // Distinct remote workspace identity with the SAME filesystem path suffix must never merge.
    let winB = WindowDescriptor(
        windowId: "win-b",
        role: .main,
        workspaceKey: "remote:ssh:prod-box:/Users/dev/project-alpha",
        frame: WindowFrame(x: 220, y: 160, width: 1280, height: 860),
        isFocused: false
    )
    let taskPopoutA = WindowDescriptor(
        windowId: "aux-task-a",
        role: .task,
        workspaceKey: winA.workspaceKey,
        taskId: "task-101",
        ownerWindowId: "win-a",
        isFocused: false
    )
    let quickEntry = WindowDescriptor(
        windowId: "aux-quick",
        role: .quickEntry,
        workspaceKey: winA.workspaceKey,
        ownerWindowId: "win-a",
        isFocused: false
    )

    let regA = registry.register(winA)
    let regB = registry.register(winB)
    let regTask = registry.register(taskPopoutA)
    let regQuick = registry.register(quickEntry)
    #expect(regA && regB && regTask && regQuick)

    #expect(registry.mainDescriptors.count == 2)
    #expect(registry.descriptor(for: "win-a")?.workspaceKey != registry.descriptor(for: "win-b")?.workspaceKey)

    // Focusing an auxiliary window never hijacks activeMainWindowId.
    registry.markFocused("aux-quick")
    #expect(registry.activeMainWindowId == "win-a")

    registry.markFocused("win-b")
    #expect(registry.activeMainWindowId == "win-b")

    // Dock badge aggregates ONLY open main windows; auxiliary windows cannot mutate badge counts.
    let badgeAfterA = registry.updateUnreadCount(3, for: "win-a")
    let badgeAfterB = registry.updateUnreadCount(5, for: "win-b")
    let badgeAfterAux = registry.updateUnreadCount(99, for: "aux-quick")
    #expect(badgeAfterA == 3)
    #expect(badgeAfterB == 8)
    #expect(badgeAfterAux == 8)
    #expect(registry.aggregatedDockBadgeCount == 8)
    #expect(registry.dockBadgeLabel == "8")

    // Task menu summaries aggregate across open main windows (focused main window first).
    registry.updateTaskMenuSummary(
        WindowTaskMenuSummary(
            waiting: [TaskMenuEntry(taskId: "t-a1", title: "Approve A")],
            running: [],
            unread: [],
            recent: [TaskMenuEntry(taskId: "t-a2", title: "Recent A")]
        ),
        for: "win-a"
    )
    registry.updateTaskMenuSummary(
        WindowTaskMenuSummary(
            waiting: [TaskMenuEntry(taskId: "t-b1", title: "Approve B")],
            running: [TaskMenuEntry(taskId: "t-b2", title: "Build B")],
            unread: [],
            recent: []
        ),
        for: "win-b"
    )
    let combined = registry.aggregatedTaskMenuSummary
    #expect(combined.waiting.map(\.taskId) == ["t-b1", "t-a1"])
    #expect(combined.running.map(\.taskId) == ["t-b2"])

    // Closing win-a removes ONLY win-a's badge, task summary, and task pop-out,
    // reassigns shared Quick Entry to win-b, and leaves win-b intact.
    let outcome = registry.unregister("win-a")
    #expect(outcome.removedDescriptor?.windowId == "win-a")
    #expect(outcome.orphanedAuxiliaryWindowIds == ["aux-task-a"])
    #expect(outcome.reassignedAuxiliaryWindowIds == ["aux-quick"])
    #expect(outcome.nextActiveMainWindowId == "win-b")

    #expect(registry.mainDescriptors.map(\.windowId) == ["win-b"])
    #expect(registry.aggregatedDockBadgeCount == 5)
    #expect(registry.dockBadgeLabel == "5")
    #expect(registry.unreadCount(for: "win-b") == 5)
    #expect(registry.aggregatedTaskMenuSummary.waiting.map(\.taskId) == ["t-b1"])
    #expect(registry.aggregatedTaskMenuSummary.recent.isEmpty)
    #expect(registry.descriptor(for: "aux-quick")?.ownerWindowId == "win-b")
}

@Test @MainActor func twoIndependentMainWindowSupervisorsIsolateHostLifecycleOnClose() async throws {
    let tempRoot = FileManager.default.temporaryDirectory
        .appending(path: "orvlet-multi-host-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempRoot) }

    func makeConfig(name: String, port: Int) throws -> HostLaunchConfiguration {
        let dir = tempRoot.appending(path: name, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let script = dir.appending(path: "server.sh")
        try """
        IFS=' ' read -r token code
        test "${#token}" -eq 64 && test "${#code}" -eq 64 || exit 1
        printf '[time] [pid:%s] [orvlet-server:http] http://127.0.0.1:\(port)\\n' "$$"
        exec /bin/sleep 15
        """.write(to: script, atomically: true, encoding: .utf8)
        return HostLaunchConfiguration(
            node: URL(fileURLWithPath: "/bin/sh"),
            serverEntry: script,
            webRoot: dir,
            agentEntry: dir.appending(path: "agent.cjs"),
            workspace: dir,
            storageRoot: dir
        )
    }

    let supervisorA = HostProcessSupervisor()
    let supervisorB = HostProcessSupervisor()
    let streamA = try supervisorA.start(try makeConfig(name: "win-a", port: 24701))
    let streamB = try supervisorB.start(try makeConfig(name: "win-b", port: 24702))

    var iterA = streamA.makeAsyncIterator()
    var iterB = streamB.makeAsyncIterator()
    guard case .ready(let endpointA) = await iterA.next(),
          case .ready(let endpointB) = await iterB.next() else {
        await supervisorA.stop()
        await supervisorB.stop()
        Issue.record("Both independent Hosts should emit ready events.")
        return
    }
    #expect(endpointA.origin.port == 24701)
    #expect(endpointB.origin.port == 24702)
    #expect(supervisorA.isRunning)
    #expect(supervisorB.isRunning)

    // Stopping window A's Local Host leaves window B's Local Host completely untouched and running.
    await supervisorA.stop()
    #expect(!supervisorA.isRunning)
    #expect(supervisorB.isRunning)

    await supervisorB.stop()
    #expect(!supervisorB.isRunning)
}

@Test func windowRestorationClampsFramesSafelyAcrossDisplayChangesAndPersistsAtomically() throws {
    let tempRoot = FileManager.default.temporaryDirectory
        .appending(path: "orvlet-restore-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempRoot) }

    var registry = WindowRegistry()
    // Window A was on a disconnected 4K external monitor at x=3000; Window B is oversized and negative.
    registry.register(WindowDescriptor(
        windowId: "main-1",
        role: .main,
        workspaceKey: "/Users/dev/repo-1",
        frame: WindowFrame(x: 3200, y: 1200, width: 1800, height: 1100),
        isFocused: true
    ))
    registry.register(WindowDescriptor(
        windowId: "main-2",
        role: .main,
        workspaceKey: "/Users/dev/repo-2",
        frame: WindowFrame(x: -500, y: -300, width: 300, height: 200),
        isFocused: false
    ))
    // Auxiliary windows must NOT be written into main-window restoration snapshots.
    registry.register(WindowDescriptor(
        windowId: "aux-1",
        role: .quickEntry,
        ownerWindowId: "main-1"
    ))

    let snapshot = registry.restorationSnapshot()
    let storeURL = WindowRestorationStore.defaultURL(storageRoot: tempRoot)
    try WindowRestorationStore.save(snapshot, to: storeURL)

    let perms = try FileManager.default.attributesOfItem(atPath: storeURL.path)[.posixPermissions] as? Int
    #expect((perms ?? 0) & 0o777 == 0o600)

    let loaded = try #require(WindowRestorationStore.load(from: storeURL))
    #expect(loaded.mainWindows.count == 2)
    #expect(loaded.activeMainWindowId == "main-1")

    // Restore onto a single 1440x900 laptop display.
    let laptopScreen = WindowFrame(x: 0, y: 25, width: 1440, height: 875)
    let restored = WindowRegistry.restoredMainDescriptors(from: loaded, visibleScreens: [laptopScreen])
    #expect(restored.count == 2)

    let frame1 = try #require(restored[0].frame)
    #expect(frame1.x >= laptopScreen.x && frame1.maxX <= laptopScreen.maxX)
    #expect(frame1.y >= laptopScreen.y && frame1.maxY <= laptopScreen.maxY)
    #expect(frame1.width == 1440 && frame1.height == 875)
    #expect(restored[0].isFocused)

    let frame2 = try #require(restored[1].frame)
    #expect(frame2.x >= laptopScreen.x && frame2.y >= laptopScreen.y)
    #expect(frame2.width >= 680 && frame2.height >= 460)
    #expect(frame2.maxX <= laptopScreen.maxX && frame2.maxY <= laptopScreen.maxY)
    #expect(!restored[1].isFocused)
}

@Test func auxiliaryWindowsEnforceStrictRoleScopedBridgeAdmissionAndURLBuilder() throws {
    let origin = try #require(LoopbackOrigin(port: 24999))

    // Main window allows every declared bridge method and event.
    for method in BridgeMethod.allCases {
        #expect(WindowBridgePolicy.isAllowed(method: method, for: .main))
    }
    for event in BridgeEvent.allCases {
        #expect(WindowBridgePolicy.isAllowed(event: event, for: .main))
    }

    // Auxiliary windows refuse privileged app-wide and main-window methods.
    let privilegedMainOnly: [BridgeMethod] = [
        .openNewMainWindow,
        .openAuxiliaryWindow,
        .setNativeWindowTabbing,
        .verifyAppLock,
        .keychainStatus,
        .setOpenAtLogin,
        .setKeepAwake,
        .syncWindowUnreadCount,
        .showTaskNotification,
        .syncMenuShortcuts,
        .takePendingOrvletLinks,
        .takeOpenedFiles,
        .selectDirectory,
    ]
    for auxRole in [WindowRole.quickEntry, .task, .resourceManager, .companionPet] {
        for forbidden in privilegedMainOnly {
            #expect(!WindowBridgePolicy.isAllowed(method: forbidden, for: auxRole))
        }
        let script = BridgeBootstrapScript.source(for: origin, role: auxRole)
        for forbidden in privilegedMainOnly {
            #expect(!script.contains("'\(forbidden.rawValue)'"))
        }
        #expect(script.contains("'\(BridgeMethod.notifyRendererReady.rawValue)'"))
        #expect(script.contains("'\(BridgeMethod.closeWindow.rawValue)'"))
    }

    // Resource Manager gets telemetry but not file pickers or browser guests.
    #expect(WindowBridgePolicy.isAllowed(method: .getSystemTelemetry, for: .resourceManager))
    #expect(!WindowBridgePolicy.isAllowed(method: .selectFile, for: .resourceManager))
    #expect(!WindowBridgePolicy.isAllowed(method: .browserGuestCreate, for: .resourceManager))

    // Quick Entry & Companion Pet refuse file pickers, external links, and telemetry.
    #expect(!WindowBridgePolicy.isAllowed(method: .openExternal, for: .quickEntry))
    #expect(!WindowBridgePolicy.isAllowed(method: .getSystemTelemetry, for: .quickEntry))
    #expect(!WindowBridgePolicy.isAllowed(method: .voiceCapabilities, for: .companionPet))
    #expect(!WindowBridgePolicy.isAllowed(method: .openExternal, for: .companionPet))

    // Task pop-out gets task-scoped file/print/guest primitives but not app-wide mutations.
    #expect(WindowBridgePolicy.isAllowed(method: .printPageToPdf, for: .task))
    #expect(WindowBridgePolicy.isAllowed(method: .browserGuestCreate, for: .task))
    #expect(!WindowBridgePolicy.isAllowed(method: .syncWindowTaskMenuSummary, for: .task))

    // URL builder constructs exact loopback URLs for auxiliary views.
    let taskURL = AuxiliaryWindowURLBuilder.url(origin: origin, role: .task, taskId: "task-77", windowId: "w-9")
    #expect(origin.contains(taskURL))
    #expect(taskURL.absoluteString.contains("windowRole=task"))
    #expect(taskURL.absoluteString.contains("taskId=task-77"))
    #expect(taskURL.absoluteString.contains("windowId=w-9"))

    let quickURL = AuxiliaryWindowURLBuilder.url(origin: origin, role: .quickEntry)
    #expect(origin.contains(quickURL))
    #expect(quickURL.absoluteString.contains("windowRole=quickEntry"))
}

// MARK: - MAC-15: Opt-In Native macOS Window Tabbing Policy

@Test func nativeWindowTabbingIsOptInForMainWindowsAndAlwaysDisallowedForAuxiliaryRoles() {
    #expect(NativeWindowTabbingPolicy.mainWindowTabbingIdentifier == "tools.orvlet.main-window")

    let mainOff = NativeWindowTabbingPolicy.configuration(for: .main, nativeWindowTabbingEnabled: false)
    #expect(mainOff.tabbingIdentifier == "tools.orvlet.main-window")
    #expect(mainOff.tabbingMode == .disallowed)
    #expect(!mainOff.showsAlwaysVisibleTabBar)

    let mainOn = NativeWindowTabbingPolicy.configuration(for: .main, nativeWindowTabbingEnabled: true)
    #expect(mainOn.tabbingIdentifier == "tools.orvlet.main-window")
    #expect(mainOn.tabbingMode == .automatic)
    #expect(!mainOn.showsAlwaysVisibleTabBar)

    for auxRole in [WindowRole.quickEntry, .task, .resourceManager, .companionPet] {
        for enabled in [false, true] {
            let config = NativeWindowTabbingPolicy.configuration(for: auxRole, nativeWindowTabbingEnabled: enabled)
            #expect(config.tabbingIdentifier == nil)
            #expect(config.tabbingMode == .disallowed)
            #expect(!config.showsAlwaysVisibleTabBar)
        }
    }

    // Cmd+T remains owned exclusively by the in-workbench tab bar (`newTab`).
    #expect(MenuCommandID.newTab.defaultBinding == "CmdOrCtrl+t")
    let state = MenuShortcutState()
    #expect(state.effectiveShortcut(for: .newTab) == MenuShortcutDescriptor(key: "t", modifiers: [.command]))
}

// MARK: - MAC-17: Actionable Notifications, App Lock, Keychain, Voice, Isolated Browser Guest

@Test func actionableNotificationsValidateActionsRedactWhenLockedAndRouteResponsesToOwner() throws {
    let payload: [String: Any] = [
        "method": "showTaskNotification",
        "params": [
            "taskId": "task-9",
            "status": "permission_request",
            "title": "Run shell command?",
            "body": "git status",
            "deliverWhenActive": true,
            "playSound": true,
            "soundChoice": "default",
            "dockBounce": false,
            "requestId": "req-abc-1",
            "redactWhenLocked": true,
            "actions": [
                ["id": "approve", "title": "Approve Once", "style": "authenticationRequired"],
                ["id": "deny", "title": "Deny", "style": "destructive"],
                ["id": "reply", "title": "Reply", "textInput": ["buttonTitle": "Send", "placeholder": "Type reply…"]],
                ["id": "quick-reply", "title": "Quick Reply", "textInput": true],
            ],
        ],
    ]
    let decoded = try BridgeRequest.decode(payload)
    #expect(decoded.params.requestId == "req-abc-1")
    #expect(decoded.params.redactWhenLocked == true)
    #expect(decoded.params.actions?.count == 4)
    #expect(decoded.params.actions?[2].usesTextInput == true)
    #expect(decoded.params.actions?[2].textInput?.buttonTitle == "Send")
    #expect(decoded.params.actions?[3].usesTextInput == true)
    #expect(decoded.params.actions?[3].textInput?.buttonTitle == NotificationActionTextInput.defaultButtonTitle)

    // More than 4 actions or duplicate action IDs must be rejected.
    let tooManyActions = (1...5).map { ["id": "a\($0)", "title": "Action \($0)"] }
    #expect(throws: (any Error).self) {
        _ = try BridgeRequest.decode([
            "method": "showTaskNotification",
            "params": [
                "taskId": "task-9", "status": "permission_request", "title": "T", "body": "B",
                "deliverWhenActive": true, "playSound": false, "soundChoice": "none", "dockBounce": false,
                "actions": tooManyActions,
            ],
        ])
    }
    #expect(throws: (any Error).self) {
        _ = try BridgeRequest.decode([
            "method": "showTaskNotification",
            "params": [
                "taskId": "task-9", "status": "permission_request", "title": "T", "body": "B",
                "deliverWhenActive": true, "playSound": false, "soundChoice": "none", "dockBounce": false,
                "actions": [
                    ["id": "dup", "title": "One"],
                    ["id": "dup", "title": "Two"],
                ],
            ],
        ])
    }

    // Lock-screen redaction strips title/body/actions while locked and marks placeholder when unlocked.
    let actions = try #require(decoded.params.actions)
    let whileLocked = NotificationActionPolicy.resolveContent(
        title: "Secret task",
        body: "Sensitive prompt",
        actions: actions,
        redactWhenLocked: true,
        isScreenLocked: true
    )
    #expect(whileLocked.title == NotificationActionPolicy.redactedTitle)
    #expect(whileLocked.body == NotificationActionPolicy.redactedBody)
    #expect(whileLocked.actions.isEmpty)
    #expect(whileLocked.categoryIdentifier == nil)

    let whileUnlocked = NotificationActionPolicy.resolveContent(
        title: "Secret task",
        body: "Sensitive prompt",
        actions: actions,
        redactWhenLocked: true,
        isScreenLocked: false
    )
    #expect(whileUnlocked.title == "Secret task")
    #expect(whileUnlocked.actions.count == 4)
    #expect(whileUnlocked.categoryIdentifier != nil)
    #expect(whileUnlocked.hiddenPreviewsBodyPlaceholder == NotificationActionPolicy.redactedBody)
    #expect(whileUnlocked.requiresUnlockForActions)

    // Response parsing routes default click vs custom action vs text reply to owning window.
    let userInfo: [AnyHashable: Any] = [
        "windowId": "win-owner-2",
        "taskId": "task-9",
        "requestId": "req-abc-1",
    ]
    let defaultClick = NotificationActionPolicy.parseResponse(
        actionIdentifier: NotificationActionPolicy.defaultActionIdentifier,
        userInfo: userInfo
    )
    #expect(defaultClick == .defaultClick(taskId: "task-9", windowId: "win-owner-2"))

    let dismiss = NotificationActionPolicy.parseResponse(
        actionIdentifier: NotificationActionPolicy.dismissActionIdentifier,
        userInfo: userInfo
    )
    #expect(dismiss == nil)

    let approveAction = NotificationActionPolicy.parseResponse(
        actionIdentifier: "approve",
        userInfo: userInfo
    )
    #expect(approveAction == .action(
        payload: NotificationActionEventPayload(taskId: "task-9", requestId: "req-abc-1", actionId: "approve", replyText: nil),
        windowId: "win-owner-2"
    ))

    let replyAction = NotificationActionPolicy.parseResponse(
        actionIdentifier: "reply",
        userInfo: userInfo,
        userText: "Looks good!\u{0007}\nProceed."
    )
    #expect(replyAction == .action(
        payload: NotificationActionEventPayload(
            taskId: "task-9",
            requestId: "req-abc-1",
            actionId: "reply",
            replyText: "Looks good!\nProceed."
        ),
        windowId: "win-owner-2"
    ))
    let dict = NotificationActionEventPayload(
        taskId: "task-9",
        requestId: "req-abc-1",
        actionId: "reply",
        replyText: "Hi"
    ).dictionaryRepresentation()
    #expect(dict["taskId"] as? String == "task-9")
    #expect(dict["requestId"] as? String == "req-abc-1")
    #expect(dict["actionId"] as? String == "reply")
    #expect(dict["replyText"] as? String == "Hi")
}

@Test func appLockKeychainVoiceAndBrowserGuestPoliciesFailClosedHonestly() throws {
    // verifyAppLock validation & fail-closed mappings
    #expect(AppLockPolicy.isValidReason("Unlock Orvlet"))
    #expect(!AppLockPolicy.isValidReason(""))
    #expect(!AppLockPolicy.isValidReason("   \t "))
    #expect(!AppLockPolicy.isValidReason("Unlock\nnow"))

    let cancelled = AppLockPolicy.failClosedResult(for: .userCancelled, method: "touch-id")
    #expect(!cancelled.authenticated && cancelled.cancelled == true && cancelled.method == "touch-id")

    let lockout = AppLockPolicy.failClosedResult(for: .biometryLockout, method: "touch-id")
    #expect(!lockout.authenticated && lockout.cancelled == false && lockout.error != nil)

    let unavailable = AppLockPolicy.failClosedResult(for: .unavailable)
    #expect(!unavailable.authenticated && unavailable.method == "unavailable" && unavailable.error != nil)

    // keychainStatus mapping & non-interactive probe
    #expect(KeychainStatusPolicy.resolve(osStatus: errSecSuccess) == .init(available: true, backend: .macosKeychain))
    #expect(KeychainStatusPolicy.resolve(osStatus: errSecItemNotFound) == .init(available: true, backend: .macosKeychain))
    #expect(KeychainStatusPolicy.resolve(osStatus: errSecInteractionNotAllowed) == .init(available: false, backend: .unavailable))
    #expect(KeychainStatusPolicy.resolve(osStatus: errSecAuthFailed) == .init(available: false, backend: .unavailable))
    #expect(KeychainStatusPolicy.resolve(osStatus: errSecNoSuchKeychain) == .init(available: false, backend: .unavailable))
    let liveProbe = KeychainStatusPolicy.probeCurrentKeychain()
    #expect(liveProbe.backend == (liveProbe.available ? .macosKeychain : .unavailable))

    // voiceCapabilities checks bundle resource for executable regular orvlet-voice helper
    let tempBundle = FileManager.default.temporaryDirectory
        .appending(path: "orvlet-voice-cap-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: tempBundle, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempBundle) }

    #expect(VoiceCapabilitiesPolicy.resolve(resourceURL: nil) == .init(nativeHelperAvailable: false, webSpeechFallback: true))
    #expect(VoiceCapabilitiesPolicy.resolve(resourceURL: tempBundle) == .init(nativeHelperAvailable: false, webSpeechFallback: true))

    let voiceDir = tempBundle.appending(path: "voice", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: voiceDir, withIntermediateDirectories: true)
    let helperURL = voiceDir.appending(path: "orvlet-voice", directoryHint: .notDirectory)
    try Data("#!/bin/sh\nexit 0\n".utf8).write(to: helperURL)
    // Non-executable regular file must still report false.
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: helperURL.path)
    #expect(VoiceCapabilitiesPolicy.resolve(resourceURL: tempBundle) == .init(nativeHelperAvailable: false, webSpeechFallback: true))
    // Executable regular helper reports true.
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: helperURL.path)
    #expect(VoiceCapabilitiesPolicy.resolve(resourceURL: tempBundle) == .init(nativeHelperAvailable: true, webSpeechFallback: true))

    // Isolated browser guest URL policy blocks workbench origin & disallowed schemes.
    let workbenchOrigin = try #require(LoopbackOrigin(port: 24888))
    #expect(BrowserGuestNavigationPolicy.allowedURL("https://example.org/docs", workbenchOrigin: workbenchOrigin) != nil)
    #expect(BrowserGuestNavigationPolicy.allowedURL("http://127.0.0.1:3000/app", workbenchOrigin: workbenchOrigin) != nil)
    #expect(BrowserGuestNavigationPolicy.allowedURL("about:blank", workbenchOrigin: workbenchOrigin)?.absoluteString == "about:blank")
    for blocked in [
        "http://127.0.0.1:24888/",
        "http://127.0.0.1:24888/settings",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,hi",
        "orvlet://new?prompt=hi",
        "https://user:pass@example.org",
        "https://example.org\\bad",
    ] {
        #expect(BrowserGuestNavigationPolicy.allowedURL(blocked, workbenchOrigin: workbenchOrigin) == nil)
    }
}

// MARK: - MAC-18: Cached First Themed Frame & Reversible Non-Destructive Profile Migration

@Test func themeBackdropCacheValidatesHexNormalizesPersistsAndFallsBackCleanly() throws {
    let tempRoot = FileManager.default.temporaryDirectory
        .appending(path: "orvlet-theme-cache-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempRoot) }

    let cacheURL = ThemeBackdropCache.defaultURL(storageRoot: tempRoot)

    // Missing cache returns exact Orvlet dark default canvas hex.
    let missing = ThemeBackdropCache.load(from: cacheURL)
    #expect(missing.backgroundHex == "#15171f")
    #expect(missing.appearance == .dark)

    // Valid custom theme hex normalizes to lowercase and round-trips with 0600 permissions.
    let custom = try #require(ThemeBackdropSnapshot(backgroundHex: "#1E222A", appearance: .dim))
    #expect(custom.backgroundHex == "#1e222a")
    #expect(abs(custom.rgb.red - (0x1e / 255.0)) < 0.0001)
    try ThemeBackdropCache.save(custom, to: cacheURL)

    let perms = try FileManager.default.attributesOfItem(atPath: cacheURL.path)[.posixPermissions] as? Int
    #expect((perms ?? 0) & 0o777 == 0o600)
    #expect(ThemeBackdropCache.load(from: cacheURL) == custom)

    // Corrupted JSON falls back cleanly without crashing.
    try Data("{bad json".utf8).write(to: cacheURL)
    #expect(ThemeBackdropCache.load(from: cacheURL, fallbackAppearance: .light).backgroundHex == "#f6f6f7")

    for invalidHex in ["", "#fff", "15171f", "#15171f00", "#zzzzzz", " #15171f", "rgb(0,0,0)"] {
        #expect(!ThemeBackdropCache.isValidHex(invalidHex))
        #expect(ThemeBackdropSnapshot(backgroundHex: invalidHex, appearance: .dark) == nil)
    }
}

@Test func profileMigrationCopiesNonDestructivelyWithReceiptAndRollsBackWhileLeavingSourceUntouched() throws {
    let tempRoot = FileManager.default.temporaryDirectory
        .appending(path: "orvlet-profile-migration-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempRoot) }

    let electronRoot = ProfilePaths.defaultElectronRoot(applicationSupport: tempRoot)
    let macRoot = ProfilePaths.defaultMacRoot(applicationSupport: tempRoot)
    #expect(electronRoot.lastPathComponent == "Orvlet")
    #expect(macRoot.lastPathComponent == "OrvletMac")

    // Populate source Electron profile with real settings, nested DB/history, transient Chromium cache, and a symlink.
    let sourceSettings = electronRoot.appending(path: ".orvlet/v2/setting.json")
    let sourceHistory = electronRoot.appending(path: ".orvlet/sessions/task-1.jsonl")
    let sourceCacheFile = electronRoot.appending(path: "GPUCache/data_0")
    let sourceLockFile = electronRoot.appending(path: "SingletonLock")
    let sourceSymlink = electronRoot.appending(path: "escape-link.txt")
    for dir in [
        sourceSettings.deletingLastPathComponent(),
        sourceHistory.deletingLastPathComponent(),
        sourceCacheFile.deletingLastPathComponent(),
    ] {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    let settingsBytes = Data(#"{"theme":"orvlet-dim","language":"en"}"#.utf8)
    let historyBytes = Data("{\"role\":\"user\",\"text\":\"hello\"}\n".utf8)
    let cacheBytes = Data("transient-gpu-cache".utf8)
    try settingsBytes.write(to: sourceSettings)
    try historyBytes.write(to: sourceHistory)
    try cacheBytes.write(to: sourceCacheFile)
    try Data("lock".utf8).write(to: sourceLockFile)
    try FileManager.default.createSymbolicLink(at: sourceSymlink, withDestinationURL: sourceSettings)

    // Pre-populate OrvletMac with an existing setting.json that will be backed up and restored on rollback.
    let existingMacSettings = macRoot.appending(path: "data/.orvlet/v2/setting.json")
    try FileManager.default.createDirectory(at: existingMacSettings.deletingLastPathComponent(), withIntermediateDirectories: true)
    let originalMacBytes = Data(#"{"theme":"orvlet-dark","orvletMacOnly":true}"#.utf8)
    try originalMacBytes.write(to: existingMacSettings)

    // Snapshot source hashes before migration to prove source is untouched byte-for-byte.
    func snapshotDirectory(_ root: URL) throws -> [String: Data] {
        var map: [String: Data] = [:]
        guard let enumerator = FileManager.default.enumerator(atPath: root.path) else { return map }
        for case let rel as String in enumerator {
            let full = root.appending(path: rel)
            let attrs = try FileManager.default.attributesOfItem(atPath: full.path)
            if attrs[.type] as? FileAttributeType == .typeRegular {
                map[rel] = try Data(contentsOf: full)
            }
        }
        return map
    }
    let sourceBefore = try snapshotDirectory(electronRoot)

    // Execute explicit non-destructive migration.
    let receipt = try ProfileMigrationEngine.migrate(from: electronRoot, to: macRoot, migrationId: "mig-test-1")
    #expect(receipt.status == .completed)
    #expect(receipt.migrationId == "mig-test-1")
    #expect(receipt.copiedEntries.map(\.relativePath).sorted() == [
        ".orvlet/sessions/task-1.jsonl",
        ".orvlet/v2/setting.json",
    ])
    #expect(receipt.overwrittenBackups.map(\.relativePath) == [".orvlet/v2/setting.json"])

    // Verify migrated data matches source bytes and skipped cache/lock/symlink were NOT copied.
    #expect(try Data(contentsOf: existingMacSettings) == settingsBytes)
    #expect(try Data(contentsOf: macRoot.appending(path: "data/.orvlet/sessions/task-1.jsonl")) == historyBytes)
    #expect(!FileManager.default.fileExists(atPath: macRoot.appending(path: "data/GPUCache/data_0").path))
    #expect(!FileManager.default.fileExists(atPath: macRoot.appending(path: "data/SingletonLock").path))
    #expect(!FileManager.default.fileExists(atPath: macRoot.appending(path: "data/escape-link.txt").path))

    // Receipt exists on disk with 0600 permissions and blocks accidental duplicate migration.
    let receiptPath = ProfileMigrationEngine.receiptURL(in: macRoot)
    let receiptPerms = try FileManager.default.attributesOfItem(atPath: receiptPath.path)[.posixPermissions] as? Int
    #expect((receiptPerms ?? 0) & 0o777 == 0o600)
    #expect(throws: ProfileMigrationError.alreadyMigrated(migrationId: "mig-test-1")) {
        _ = try ProfileMigrationEngine.migrate(from: electronRoot, to: macRoot)
    }

    // Source Electron profile must remain byte-for-byte identical after migration.
    #expect(ProfileMigrationEngine.verifySourceIntegrity(receipt: receipt).intact)
    #expect(try snapshotDirectory(electronRoot) == sourceBefore)

    // Execute full rollback and verify pre-existing Mac data is restored, newly copied files removed,
    // and original Electron source profile is STILL byte-for-byte untouched!
    let rollback = try ProfileMigrationEngine.rollback(targetMacRoot: macRoot)
    #expect(rollback.migrationId == "mig-test-1")
    #expect(rollback.removedFileCount == 2)
    #expect(rollback.restoredBackupCount == 1)
    #expect(rollback.sourceIntegrity.intact)
    #expect(rollback.receipt.status == .rolledBack)

    #expect(try Data(contentsOf: existingMacSettings) == originalMacBytes)
    #expect(!FileManager.default.fileExists(atPath: macRoot.appending(path: "data/.orvlet/sessions/task-1.jsonl").path))
    #expect(!FileManager.default.fileExists(atPath: macRoot.appending(path: "data/.orvlet/sessions").path))
    #expect(try snapshotDirectory(electronRoot) == sourceBefore)

    // Rolling back a second time fails closed.
    #expect(throws: ProfileMigrationError.alreadyRolledBack) {
        _ = try ProfileMigrationEngine.rollback(targetMacRoot: macRoot)
    }

    // Guard against same/nested directory migration.
    #expect(throws: ProfileMigrationError.sameOrNestedDirectory) {
        _ = try ProfileMigrationEngine.migrate(from: electronRoot, to: electronRoot)
    }
    #expect(throws: ProfileMigrationError.sameOrNestedDirectory) {
        _ = try ProfileMigrationEngine.migrate(
            from: electronRoot,
            to: electronRoot.appending(path: "nested-mac", directoryHint: .isDirectory)
        )
    }
}

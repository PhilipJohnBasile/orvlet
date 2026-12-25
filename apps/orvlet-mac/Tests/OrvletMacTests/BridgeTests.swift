import Foundation
@testable import OrvletMacCore
import Testing

private func request(_ method: String, _ params: [String: Any] = [:]) throws -> BridgeRequest {
    try BridgeRequest.decode(["method": method, "params": params])
}

@Test func eachNativeMethodHasAStrictPayload() throws {
    let examples: [BridgeMethod: [String: Any]] = [
        .selectDirectory: [:], .selectFile: [:], .selectFiles: [:],
        .saveFile: ["suggestedName": "note.txt", "base64": "aGk="],
        .openExternal: ["url": "https://example.org/"],
        .openInFileManager: ["path": "/tmp/note.txt"],
        .openExternalFile: ["path": "/tmp/note.txt"],
        .openPrivacyAndSecuritySettings: ["pane": "fullDiskAccess"],
        .quickLookFile: ["path": "/tmp/note.txt"],
        .shareLocalFile: ["path": "/tmp/note.txt"],
        .confirmHighRiskApproval: ["reason": "approve the command"],
        .syncWindowUnreadCount: ["count": 3],
        .showTaskNotification: [
            "taskId": "task",
            "status": "completed",
            "title": "Finished",
            "body": "Done\n",
            "deliverWhenActive": false,
            "playSound": true,
            "soundChoice": "classic",
            "dockBounce": false,
        ],
        .performHaptic: ["pattern": "alignment"],
        .setTitleBarTheme: ["theme": "system"],
        .getDesktopZoomLevel: [:],
        .setDesktopZoomLevel: ["zoomLevel": 2],
        .setWindowTitle: ["title": "Orvlet"],
        .setRepresentedFilename: ["path": "/tmp/note.txt"],
        .getSystemTelemetry: [:],
        .setKeepAwake: ["active": true],
        .takePendingOrvletLinks: [:],
        .takeOpenedFiles: [:],
        .notifyRendererReady: [:],
        .closeWindow: [:],
        .syncMenuShortcuts: ["bindings": ["openCommandCenter": ["CmdOrCtrl+Shift+p"], "findInTask": []]],
        .setShortcutRecording: ["active": true],
        .syncActiveTaskSession: ["sessionId": "task-123"],
        .printPageToPdf: ["html": "<html><body>Hi</body></html>", "pageWidth": 960, "pageHeight": 540],
        .printDocument: ["title": "Report", "html": "<html><body>Report</body></html>"],
        .getOpenAtLoginState: [:],
        .setOpenAtLogin: ["enabled": true],
        .syncWindowTaskMenuSummary: [
            "waiting": [["taskId": "t1", "title": "Approve build"]],
            "running": [["taskId": "t2", "title": "Run tests"]],
            "unread": [],
            "recent": [["taskId": "t3", "title": "Old task"]],
        ],
        .setMenuBarExtraEnabled: ["enabled": true],
        .openNewMainWindow: ["workspaceKey": "/tmp/workspace-a"],
        .openAuxiliaryWindow: ["role": "task", "taskId": "task-42"],
        .setNativeWindowTabbing: ["enabled": true],
        .verifyAppLock: ["reason": "Unlock Orvlet"],
        .keychainStatus: [:],
        .voiceCapabilities: [:],
        .browserGuestCreate: ["url": "https://example.org/", "partition": "guest-1"],
        .browserGuestNavigate: ["guestId": "guest-1", "url": "https://example.org/docs"],
        .browserGuestDestroy: ["guestId": "guest-1"],
        .syncThemeBackdrop: ["backgroundHex": "#15171F", "appearance": "dark"],
    ]
    #expect(Set(examples.keys) == Set(BridgeMethod.allCases))
    for (method, params) in examples {
        let decoded = try request(method.rawValue, params)
        #expect(decoded.method == method)
        let roundTrip = try JSONDecoder().decode(BridgeRequest.self, from: JSONEncoder().encode(decoded))
        #expect(roundTrip.method == method)
        #expect(throws: (any Error).self) {
            _ = try request(method.rawValue, params.merging(["unexpected": true]) { _, extra in extra })
        }
    }
}

@Test func malformedRequestsAreRejected() {
    for body: Any in [
        ["method": "openExternal"], ["method": "exec", "params": [:]],
        ["method": "selectFile", "params": ["/tmp"]],
        ["method": "selectFile", "params": [:], "extra": 1],
        ["method": "syncWindowUnreadCount", "params": ["count": true]],
        ["method": "syncWindowUnreadCount", "params": ["count": -1]],
        ["method": "saveFile", "params": ["suggestedName": "../file", "base64": ""]],
        ["method": "setDesktopZoomLevel", "params": ["zoomLevel": 20]],
        ["method": "setTitleBarTheme", "params": ["theme": "custom"]],
        ["method": "confirmHighRiskApproval", "params": ["reason": NSNull()]],
        ["method": "showTaskNotification", "params": [
            "taskId": "task", "status": "completed", "title": "Finished", "body": "Done",
            "deliverWhenActive": false, "playSound": true, "soundChoice": "system:../Glass", "dockBounce": false,
        ]],
        ["method": "shareLocalFile", "params": ["path": "../secret.txt"]],
        ["method": "setRepresentedFilename", "params": ["path": "relative/path.txt"]],
        ["method": "setShortcutRecording", "params": ["active": "yes"]],
        ["method": "syncMenuShortcuts", "params": ["bindings": ["": ["CmdOrCtrl+k"]]]],
        ["method": "syncActiveTaskSession", "params": ["sessionId": "bad\nline"]],
        ["method": "printPageToPdf", "params": ["pageWidth": 10]],
        ["method": "printDocument", "params": ["title": "bad\ntitle"]],
        ["method": "setOpenAtLogin", "params": ["enabled": 1]],
        ["method": "setMenuBarExtraEnabled", "params": [:]],
        ["method": "syncWindowTaskMenuSummary", "params": ["waiting": [], "running": [], "unread": []]],
        ["method": "openNewMainWindow", "params": ["workspaceKey": "   "]],
        ["method": "openAuxiliaryWindow", "params": ["role": "main"]],
        ["method": "openAuxiliaryWindow", "params": ["role": "unknown"]],
        ["method": "openAuxiliaryWindow", "params": ["role": "task", "taskId": "bad\nid"]],
        ["method": "setNativeWindowTabbing", "params": ["enabled": "yes"]],
        ["method": "verifyAppLock", "params": ["reason": "   "]],
        ["method": "keychainStatus", "params": ["extra": true]],
        ["method": "voiceCapabilities", "params": ["extra": true]],
        ["method": "browserGuestCreate", "params": ["url": "file:///etc/passwd"]],
        ["method": "browserGuestNavigate", "params": ["guestId": "g1", "url": "javascript:alert(1)"]],
        ["method": "browserGuestDestroy", "params": [:]],
        ["method": "syncThemeBackdrop", "params": ["backgroundHex": "#fff", "appearance": "dark"]],
        ["method": "syncThemeBackdrop", "params": ["backgroundHex": "#15171f", "appearance": "system"]],
    ] {
        #expect(throws: (any Error).self) { _ = try BridgeRequest.decode(body) }
    }
}

@Test func notificationSoundChoicesAreValidatedAndMapped() throws {
    let customFileName = "12345678-1234-1234-1234-1234567890ab.wav"
    let customChoice = "file:\(customFileName)"
    #expect(BridgeValue.notificationSoundPlan(for: "default", playSound: true) == .userNotification(soundName: "task-notification-pop.mp3"))
    #expect(BridgeValue.notificationSoundPlan(for: "classic", playSound: true) == .userNotification(soundName: "classic-chime.wav"))
    #expect(BridgeValue.notificationSoundPlan(for: "system:Glass", playSound: true) == .userNotification(soundName: "Glass.aiff"))
    #expect(BridgeValue.notificationSoundPlan(for: customChoice, playSound: true) == .customFile(fileName: customFileName))
    #expect(BridgeValue.notificationSoundPlan(for: customChoice, playSound: false) == .none)
    #expect(BridgeValue.notificationSoundPlan(for: "none", playSound: true) == .none)

    #expect(BridgeValue.notificationSoundFileName(for: "default", playSound: true) == "task-notification-pop.mp3")
    #expect(BridgeValue.notificationSoundFileName(for: "classic", playSound: true) == "classic-chime.wav")
    #expect(BridgeValue.notificationSoundFileName(for: "system:Glass", playSound: true) == "Glass.aiff")
    #expect(BridgeValue.notificationSoundFileName(for: "none", playSound: true) == nil)
    #expect(BridgeValue.notificationSoundFileName(for: "classic", playSound: false) == nil)
    // Custom `file:` sounds must NEVER silently map to the bundled default UNNotification sound.
    #expect(BridgeValue.notificationSoundFileName(for: customChoice, playSound: true) == nil)
    #expect(BridgeValue.isNotificationSoundChoice(customChoice))
    #expect(BridgeValue.customNotificationSoundFileName(for: customChoice) == customFileName)
    for bad in [
        "", "bell", "system:", "system:../Glass", "system:Glass/Ping",
        "file:../evil.wav", "file:sub/12345678-1234-1234-1234-1234567890ab.wav",
        "file:..\\12345678-1234-1234-1234-1234567890ab.wav", "file:custom.sh",
    ] {
        #expect(!BridgeValue.isNotificationSoundChoice(bad))
        #expect(BridgeValue.customNotificationSoundFileName(for: bad) == nil)
        #expect(BridgeValue.notificationSoundPlan(for: bad, playSound: true) == .none)
        #expect(BridgeValue.notificationSoundFileName(for: bad, playSound: true) == nil)
    }

    // Verify resolving custom sound files on disk accepts only regular non-empty files and rejects symlinks/traversal.
    let tempRoot = FileManager.default.temporaryDirectory.appending(path: "orvlet-sound-test-\(UUID().uuidString)", directoryHint: .isDirectory)
    let soundDir = tempRoot.appending(path: ".orvlet/notification-sounds", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: soundDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempRoot) }

    let dirs = BridgeValue.defaultCustomNotificationSoundDirectories(homeDirectory: tempRoot, applicationSupportDirectory: nil)
    #expect(dirs == [soundDir])
    #expect(BridgeValue.resolveCustomNotificationSoundURL(choice: customChoice, searchDirectories: dirs) == nil)

    let validFile = soundDir.appending(path: customFileName, directoryHint: .notDirectory)
    try Data("RIFFtest".utf8).write(to: validFile)
    #expect(BridgeValue.resolveCustomNotificationSoundURL(choice: customChoice, searchDirectories: dirs) == validFile)

    let emptyFileName = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.wav"
    let emptyFile = soundDir.appending(path: emptyFileName, directoryHint: .notDirectory)
    try Data().write(to: emptyFile)
    #expect(BridgeValue.resolveCustomNotificationSoundURL(choice: "file:\(emptyFileName)", searchDirectories: dirs) == nil)

    let symlinkFileName = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.wav"
    let symlinkURL = soundDir.appending(path: symlinkFileName, directoryHint: .notDirectory)
    try FileManager.default.createSymbolicLink(at: symlinkURL, withDestinationURL: validFile)
    #expect(BridgeValue.resolveCustomNotificationSoundURL(choice: "file:\(symlinkFileName)", searchDirectories: dirs) == nil)
    #expect(BridgeValue.resolveCustomNotificationSoundURL(choice: "file:../\(customFileName)", searchDirectories: dirs) == nil)
}

@Test func pathsPreserveLiteralNamesAndRejectTraversal() throws {
    for path in ["relative", "/tmp/../secret", "/tmp/./file", "/tmp\\secret", "/tmp/line\nfeed", "/tmp/bad\0name"] {
        #expect(!BridgeValue.isAbsolutePath(path))
        #expect(throws: (any Error).self) { _ = try request("quickLookFile", ["path": path]) }
    }
    let decoded = try request("openInFileManager", ["path": "/Users/orvlet/alpha %20 beta.txt"])
    #expect(decoded.params.path == "/Users/orvlet/alpha %20 beta.txt")
    #expect(BridgeValue.isAbsolutePath("/"))
}

@Test func externalURLSchemesAreAllowlisted() throws {
    for value in ["http://example.org", "https://example.org", "mailto:test@example.org", "maps:?q=Park"] {
        #expect(NavigationPolicy.externalURL(value) != nil)
        #expect(try request("openExternal", ["url": value]).params.url == value)
    }
    for value in ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "ftp://example.org", "https://x@y", "http:relative", " https://example.org", "https:\\/bad"] {
        #expect(NavigationPolicy.externalURL(value) == nil)
    }
}

@Test func navigationRequiresExactLoopbackOriginAndUserActivation() throws {
    let origin = try #require(LoopbackOrigin(port: 24680))
    #expect(origin.matches(scheme: "http", host: "127.0.0.1", port: 24680))
    for (scheme, host, port) in [
        ("https", "127.0.0.1", 24680), ("http", "localhost", 24680),
        ("http", "127.0.0.2", 24680), ("http", "127.0.0.1", 24681),
    ] {
        #expect(!origin.matches(scheme: scheme, host: host, port: port))
    }
    for (target, mainFrame, userLink, expected) in [
        ("http://127.0.0.1:24680/settings", true, false, NavigationPolicy.Decision.allow),
        ("blob:http://127.0.0.1:24680/00000000-0000-0000-0000-000000000001", false, false, .allow),
        ("blob:http://127.0.0.1:24680/00000000-0000-0000-0000-000000000001", true, false, .cancel),
        ("blob:http://127.0.0.1:24681/00000000-0000-0000-0000-000000000001", false, false, .cancel),
        ("blob:https://example.org/00000000-0000-0000-0000-000000000001", false, false, .cancel),
        ("http://127.0.0.1:24681/", true, true, .openExternally),
        ("https://example.org", true, true, .openExternally),
        ("mailto:test@example.org", true, true, .openExternally),
        ("maps:?q=Park", true, true, .openExternally),
        ("https://example.org", true, false, .cancel),
        ("https://example.org", false, true, .openExternally),
        ("http://example.org/docs", false, true, .openExternally),
        ("mailto:test@example.org", false, true, .openExternally),
        ("https://example.org", false, false, .cancel),
        ("maps:?q=Park", false, true, .cancel),
        ("file:///tmp/file", false, true, .cancel),
        ("javascript:alert(1)", false, true, .cancel),
        ("orvlet://settings", false, true, .cancel),
        ("http://127.0.0.1.attacker.invalid:24680", true, false, .cancel),
        ("http://user@127.0.0.1:24680", true, true, .cancel),
        ("file:///tmp/file", true, true, .cancel),
        ("javascript:alert(1)", true, true, .cancel),
        ("orvlet://settings", true, true, .cancel),
    ] {
        let url = try #require(URL(string: target))
        #expect(NavigationPolicy.decide(url, origin: origin, isMainFrame: mainFrame, isUserActivated: userLink) == expected)
    }

    // Navigation source frame trust allows main frame and same-origin blob: PDF subframes, never cross-origin frames.
    #expect(origin.allowsNavigationSource(
        isMainFrame: true, securityScheme: "http", securityHost: "127.0.0.1", securityPort: 24680,
        frameURL: URL(string: "http://127.0.0.1:24680/workspace")
    ))
    #expect(origin.allowsNavigationSource(
        isMainFrame: false, securityScheme: "http", securityHost: "127.0.0.1", securityPort: 24680,
        frameURL: URL(string: "blob:http://127.0.0.1:24680/00000000-0000-0000-0000-000000000001")
    ))
    #expect(origin.allowsNavigationSource(
        isMainFrame: false, securityScheme: "", securityHost: "", securityPort: 0,
        frameURL: URL(string: "blob:http://127.0.0.1:24680/00000000-0000-0000-0000-000000000001")
    ))
    #expect(!origin.allowsNavigationSource(
        isMainFrame: false, securityScheme: "https", securityHost: "example.org", securityPort: 443,
        frameURL: URL(string: "blob:http://127.0.0.1:24680/00000000-0000-0000-0000-000000000001")
    ))
    #expect(!origin.allowsNavigationSource(
        isMainFrame: false, securityScheme: "http", securityHost: "127.0.0.1", securityPort: 24680,
        frameURL: URL(string: "blob:http://127.0.0.1:24681/00000000-0000-0000-0000-000000000001")
    ))
    #expect(!origin.allowsNavigationSource(
        isMainFrame: false, securityScheme: "https", securityHost: "example.org", securityPort: 443,
        frameURL: URL(string: "https://example.org/")
    ))
}

@Test func bootstrapInstallsTheFrozenMainFrameBridge() throws {
    let script = BridgeBootstrapScript.source(for: try #require(LoopbackOrigin(port: 24680)))
    #expect(script.contains("window.top !== window"))
    #expect(script.contains("http://127.0.0.1:24680/"))
    #expect(script.contains("location.origin"))
    #expect(script.contains("Object.freeze"))
    #expect(script.contains("__orvletMacBridge"))
    #expect(script.contains("messageHandlers?.orvletMac"))
    #expect(script.contains("channel.postMessage({ method, params })"))
    for event in BridgeEvent.allCases { #expect(script.contains("'\(event.rawValue)'")) }
    for method in BridgeMethod.allCases { #expect(script.contains("'\(method.rawValue)'")) }
}

@Test func deepLinkPolicyValidatesSchemeAndRejectsUnsafeURLs() {
    for valid in [
        "orvlet://new?prompt=Hello",
        "orvlet://recipe?config=abc&name=demo",
        "orvlet://extension/install?name=demo&cmd=npx",
        "orvlet://ssh/open?host=dev.example.com&folder=/srv/app",
    ] {
        #expect(DeepLinkPolicy.validate(valid) == valid)
    }
    for invalid in [
        "",
        "https://example.org",
        "file:///etc/passwd",
        "orvlet://",
        "orvlet://user@new?prompt=hi",
        "orvlet://user:pass@new?prompt=hi",
        "orvlet://new:8080?prompt=hi",
        " orvlet://new?prompt=hi",
        "orvlet://new?prompt=bad\nline",
        "orvlet://new?prompt=" + String(repeating: "a", count: DeepLinkPolicy.maxLength),
    ] {
        #expect(DeepLinkPolicy.validate(invalid) == nil)
    }
}

@Test func deepLinkQueueKeepsTenNewestAndDrainsAtomically() throws {
    var queue = OrvletDeepLinkQueue()
    #expect(queue.isEmpty)
    #expect(queue.enqueue("https://example.org") == nil)
    for index in 1...12 {
        let entry = queue.enqueue(
            "orvlet://new?prompt=item-\(index)",
            now: Date(timeIntervalSince1970: Double(1000 + index)),
            id: "link-\(index)"
        )
        #expect(entry != nil)
    }
    #expect(queue.count == DeepLinkPolicy.maxQueueSize)
    let drained = queue.drain()
    #expect(queue.isEmpty)
    #expect(queue.drain().isEmpty)
    #expect(drained.count == 10)
    #expect(drained.first?.id == "link-3")
    #expect(drained.last?.id == "link-12")
    #expect(drained.first?.url == "orvlet://new?prompt=item-3")
    #expect(drained.first?.receivedAt == 1_003_000)
}

@Test func windowShortcutCommandsStayInExpectedMenuSet() {
    #expect(Set(WindowShortcutCommand.allCases.map(\.rawValue)) == [
        "openSettings",
        "toggleSidebar",
        "openCommandCenter",
        "toggleTerminal",
        "findInTask",
        "openAgentManager",
        "openNotificationCenter",
        "showKeyboardShortcuts",
    ])
}

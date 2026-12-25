import Foundation
@testable import OrvletMacCore
import Testing

// MARK: - MAC-02: Dynamic Menu Shortcuts & Recording Suppression

@Test func menuShortcutParserHandlesCanonicalAndMacAliases() {
    let cmdK = MenuShortcutParser.parse("CmdOrCtrl+k")
    #expect(cmdK == MenuShortcutDescriptor(key: "k", modifiers: [.command]))

    let cmdShiftP = MenuShortcutParser.parse("CmdOrCtrl+Shift+P")
    #expect(cmdShiftP == MenuShortcutDescriptor(key: "p", modifiers: [.command, .shift]))

    let zoomPlus = MenuShortcutParser.parse("CmdOrCtrl+Plus")
    let zoomEqual = MenuShortcutParser.parse("CmdOrCtrl+=")
    #expect(zoomPlus == zoomEqual)
    #expect(zoomPlus == MenuShortcutDescriptor(key: "=", modifiers: [.command]))

    let named = MenuShortcutParser.parse("CmdOrCtrl+Alt+ArrowUp")
    #expect(named == MenuShortcutDescriptor(key: "ArrowUp", modifiers: [.command, .option]))

    // Bare keys, unknown modifiers, duplicate modifiers, and control characters must be rejected.
    for invalid in ["", "k", "CmdOrCtrl+CmdOrCtrl+k", "Meta+k", "CmdOrCtrl+", "CmdOrCtrl+k\n", "AltGr+k"] {
        #expect(MenuShortcutParser.parse(invalid) == nil)
    }
}

@Test func menuShortcutStateSupportsRebindingUnbindingYieldingAndRecordingSuppression() {
    var state = MenuShortcutState()
    #expect(state.effectiveShortcut(for: .openCommandCenter) == MenuShortcutDescriptor(key: "k", modifiers: [.command]))
    #expect(state.effectiveShortcut(for: .findInTask) == MenuShortcutDescriptor(key: "f", modifiers: [.command]))
    #expect(state.effectiveShortcut(for: .closeActiveContext) == MenuShortcutDescriptor(key: "w", modifiers: [.command]))

    // Rebinding Command Palette away from Cmd+K updates its menu shortcut.
    state.overrides = ["openCommandCenter": ["CmdOrCtrl+Shift+p"]]
    #expect(state.effectiveShortcut(for: .openCommandCenter) == MenuShortcutDescriptor(key: "p", modifiers: [.command, .shift]))

    // Explicit empty override unbinds the command cleanly (no fallback to default).
    state.overrides = ["findInTask": []]
    #expect(state.effectiveShortcut(for: .findInTask) == nil)

    // Rebinding another command to Cmd+K yields openCommandCenter's window-channel default.
    state.overrides = ["toggleSidebar": ["CmdOrCtrl+k"]]
    #expect(state.effectiveShortcut(for: .toggleSidebar) == MenuShortcutDescriptor(key: "k", modifiers: [.command]))
    #expect(state.effectiveShortcut(for: .openCommandCenter) == nil)

    // Removing the override restores the yielded default.
    state.overrides = [:]
    #expect(state.effectiveShortcut(for: .openCommandCenter) == MenuShortcutDescriptor(key: "k", modifiers: [.command]))

    // All-invalid overrides fall back to default rather than silently unbinding.
    state.overrides = ["openSettings": ["not-a-shortcut"]]
    #expect(state.effectiveShortcut(for: .openSettings) == MenuShortcutDescriptor(key: ",", modifiers: [.command]))

    // While recording a shortcut, every configurable menu accelerator is suppressed.
    state.isRecording = true
    for command in MenuCommandID.allCases {
        #expect(state.effectiveShortcut(for: command) == nil)
    }
    state.isRecording = false
    #expect(state.effectiveShortcut(for: .closeActiveContext) == MenuShortcutDescriptor(key: "w", modifiers: [.command]))
}

// MARK: - MAC-03 & MAC-04: Local Regular File Share Validation & Document Proxy

@Test func localFileShareAndRepresentedURLValidationEnforceLocalRegularAndExistingChecks() throws {
    let tempRoot = FileManager.default.temporaryDirectory
        .appending(path: "orvlet-local-file-test-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempRoot) }

    let regularFile = tempRoot.appending(path: "report.pdf", directoryHint: .notDirectory)
    try Data("%PDF-1.4\n".utf8).write(to: regularFile)

    let subDir = tempRoot.appending(path: "project", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: subDir, withIntermediateDirectories: true)

    let symlinkFile = tempRoot.appending(path: "link.pdf", directoryHint: .notDirectory)
    try FileManager.default.createSymbolicLink(at: symlinkFile, withDestinationURL: regularFile)

    let missingFile = tempRoot.appending(path: "missing.pdf", directoryHint: .notDirectory)

    // MAC-03 shareLocalFile accepts only existing readable regular local files.
    #expect(BridgeValue.validateLocalRegularFilePath(regularFile.path) == .success(regularFile))
    #expect(BridgeValue.validateLocalRegularFilePath(missingFile.path) == .failure(.notFound))
    #expect(BridgeValue.validateLocalRegularFilePath(subDir.path) == .failure(.notRegularFile))
    #expect(BridgeValue.validateLocalRegularFilePath(symlinkFile.path) == .failure(.notRegularFile))
    for badPath in ["relative.pdf", "/tmp/../escape.pdf", "ssh://host/path", "remote:ssh:host:/repo"] {
        #expect(BridgeValue.validateLocalRegularFilePath(badPath) == .failure(.invalidPath))
    }

    // MAC-04 setRepresentedFilename resolves existing local files & directories, clearing everything else.
    #expect(BridgeValue.resolveRepresentedLocalURL(for: regularFile.path) == regularFile)
    #expect(BridgeValue.resolveRepresentedLocalURL(for: subDir.path) == URL(fileURLWithPath: subDir.path))
    #expect(BridgeValue.resolveRepresentedLocalURL(for: nil) == nil)
    #expect(BridgeValue.resolveRepresentedLocalURL(for: "") == nil)
    #expect(BridgeValue.resolveRepresentedLocalURL(for: missingFile.path) == nil)
    #expect(BridgeValue.resolveRepresentedLocalURL(for: "remote:ssh:dev:/srv/app") == nil)
    #expect(BridgeValue.resolveRepresentedLocalURL(for: "/tmp/../etc/passwd") == nil)

    // BridgeRequest accepts nullable and omitted path for setRepresentedFilename.
    let clearWithNull = try BridgeRequest.decode(["method": "setRepresentedFilename", "params": ["path": NSNull()]])
    #expect(clearWithNull.params.path == nil)
    let clearEmpty = try BridgeRequest.decode(["method": "setRepresentedFilename", "params": [:]])
    #expect(clearEmpty.params.path == nil)
}

// MARK: - MAC-08: Finder Opens, Services Text, Shortcuts Ask, and Task-only Handoff

@Test func incomingURLClassificationSeparatesFinderFilesAndOrvletLinks() throws {
    let fileURL = URL(fileURLWithPath: "/Users/orvlet/doc.md")
    #expect(OrvletIncomingURL.classify(fileURL) == .localFile(path: "/Users/orvlet/doc.md"))

    let recipeURL = try #require(URL(string: "orvlet://recipe?config=abc&name=demo"))
    #expect(OrvletIncomingURL.classify(recipeURL) == .orvletLink(url: recipeURL.absoluteString))

    let askURL = try #require(URL(string: "orvlet://shortcuts/ask?project=Orvlet&prompt=Explain&mode=plan"))
    #expect(OrvletIncomingURL.classify(askURL) == .orvletLink(url: askURL.absoluteString))

    let webURL = try #require(URL(string: "https://example.org"))
    #expect(OrvletIncomingURL.classify(webURL) == .unsupported)
}

@Test func openedFilesQueueAndServicesTextPolicyEnforceBoundsAndPermissions() throws {
    let tempRoot = FileManager.default.temporaryDirectory
        .appending(path: "orvlet-intake-test-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempRoot) }

    let fileA = tempRoot.appending(path: "a.txt", directoryHint: .notDirectory)
    let fileB = tempRoot.appending(path: "b.txt", directoryHint: .notDirectory)
    let folder = tempRoot.appending(path: "workspace", directoryHint: .isDirectory)
    try Data("hello".utf8).write(to: fileA)
    try Data("world".utf8).write(to: fileB)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

    #expect(OpenedFilesQueue.classifyPathOnDisk(fileA.path) == .file)
    #expect(OpenedFilesQueue.classifyPathOnDisk(folder.path) == .folder)
    #expect(OpenedFilesQueue.classifyPathOnDisk(tempRoot.appending(path: "gone.txt").path) == .missing)
    #expect(!OpenedFilesQueue.isOpenedFileCandidate("/tmp/plugin.mcpb"))
    #expect(!OpenedFilesQueue.isOpenedFileCandidate("/tmp/plugin.dxt"))
    #expect(!OpenedFilesQueue.isOpenedFileCandidate("../relative.txt"))

    var queue = OpenedFilesQueue()
    for index in 1...25 {
        queue.enqueue(["/tmp/item-\(index).txt"])
    }
    #expect(queue.count == OpenedFilesQueue.maxQueueSize)
    let drained = queue.drain()
    #expect(drained.count == 20)
    #expect(drained.first == "/tmp/item-6.txt")
    #expect(drained.last == "/tmp/item-25.txt")
    #expect(queue.isEmpty)

    #expect(OpenedFilesQueue.filterExistingRegularFiles([fileA.path, folder.path, "/tmp/no-such-file", fileB.path]) == [fileA.path, fileB.path])

    var folderQueue = PendingWorkspaceFolderQueue()
    let addedFirst = folderQueue.enqueue(folder.path)
    let addedDuplicate = folderQueue.enqueue(folder.path)
    let drainedFolders = folderQueue.drain()
    #expect(addedFirst)
    #expect(!addedDuplicate)
    #expect(drainedFolders == [folder.path])
    #expect(folderQueue.isEmpty)

    // Services Send Text writes a private 0700 folder and 0600 file and rejects unsafe inputs.
    #expect(ServicesTextPolicy.sanitize("   \n\t ") == nil)
    #expect(ServicesTextPolicy.sanitize("bad\0text") == nil)
    #expect(ServicesTextPolicy.sanitize(String(repeating: "a", count: ServicesTextPolicy.maxTextBytes + 1)) == nil)
    let staged = try #require(ServicesTextPolicy.writeTemporarySelectionFile("Line 1\nLine 2\tOK", baseDirectory: tempRoot, id: "svc-1"))
    #expect(staged.lastPathComponent == ServicesTextPolicy.selectionFileName)
    #expect(try String(contentsOf: staged, encoding: .utf8) == "Line 1\nLine 2\tOK")
    let dirPerms = try FileManager.default.attributesOfItem(atPath: staged.deletingLastPathComponent().path)[.posixPermissions] as? Int
    let filePerms = try FileManager.default.attributesOfItem(atPath: staged.path)[.posixPermissions] as? Int
    #expect((dirPerms ?? 0) & 0o777 == 0o700)
    #expect((filePerms ?? 0) & 0o777 == 0o600)
}

@Test func shortcutLinksAndTaskOnlyHandoffPolicyValidateStrictly() {
    let ask = ShortcutLinkPolicy.parseAsk("orvlet://shortcuts/ask?project=/Users/me/app&prompt=Check%20tests&mode=plan")
    #expect(ask == ShortcutAskLink(project: "/Users/me/app", prompt: "Check tests", mode: .plan))

    let defaultMode = ShortcutLinkPolicy.parseAsk("orvlet://shortcuts/ask?project=Orvlet&prompt=Summarize")
    #expect(defaultMode == ShortcutAskLink(project: "Orvlet", prompt: "Summarize", mode: .ask))

    // Reject disallowed modes, missing required params, and non-ask routes.
    #expect(ShortcutLinkPolicy.parseAsk("orvlet://shortcuts/ask?project=Orvlet&prompt=Run&mode=full") == nil)
    #expect(ShortcutLinkPolicy.parseAsk("orvlet://shortcuts/ask?project=&prompt=Run") == nil)
    #expect(ShortcutLinkPolicy.parseAsk("orvlet://shortcuts/ask?project=Orvlet&prompt=") == nil)
    #expect(ShortcutLinkPolicy.parseAsk("orvlet://recipe?config=abc") == nil)

    #expect(ShortcutLinkPolicy.parseSearch("orvlet://shortcuts/search?q=auth%20bug") == "auth bug")
    #expect(ShortcutLinkPolicy.parseSearch("orvlet://shortcuts/search") == "")

    // Task-only Handoff and Core Spotlight continuation.
    #expect(HandoffPolicy.taskActivityType == "app.orvlet.task")
    #expect(HandoffPolicy.parseContinuedTaskID(activityType: "app.orvlet.task", userInfo: ["taskId": "task-42"]) == "task-42")
    #expect(HandoffPolicy.parseContinuedTaskID(
        activityType: HandoffPolicy.spotlightActivityType,
        userInfo: [HandoffPolicy.spotlightIdentifierKey: "orvlet-task:task-99"]
    ) == "task-99")
    #expect(HandoffPolicy.parseContinuedTaskID(activityType: "com.example.other", userInfo: ["taskId": "task-42"]) == nil)
    #expect(HandoffPolicy.parseContinuedTaskID(activityType: "app.orvlet.task", userInfo: ["taskId": "   "]) == nil)
    #expect(HandoffPolicy.parseContinuedTaskID(activityType: "app.orvlet.task", userInfo: ["taskId": "bad\nid"]) == nil)
}

// MARK: - MAC-09: Print & PDF Bridge Payloads

@Test func printBridgeRequestsSupportOptionalParametersAndCodableResults() throws {
    let barePdf = try BridgeRequest.decode(["method": "printPageToPdf", "params": [:]])
    #expect(barePdf.params.html == nil)
    let barePrint = try BridgeRequest.decode(["method": "printDocument", "params": [:]])
    #expect(barePrint.params.title == nil && barePrint.params.html == nil)

    let pdfResult = BridgePrintPdfResult(success: true, base64: "JVBERi0xLjQK")
    let decodedPdf = try JSONDecoder().decode(BridgePrintPdfResult.self, from: JSONEncoder().encode(pdfResult))
    #expect(decodedPdf == pdfResult)

    let docResult = BridgePrintDocumentResult(success: false, cancelled: true)
    let decodedDoc = try JSONDecoder().decode(BridgePrintDocumentResult.self, from: JSONEncoder().encode(docResult))
    #expect(decodedDoc == docResult)
}

// MARK: - MAC-11: Login Item Policy, Dock Menu & Status Item Templates

@Test func loginItemPolicyMapsPackagedAndUnpackagedStates() {
    #expect(LoginItemPolicy.isPackagedAppBundle(bundlePath: "/Applications/OrvletMac.app"))
    #expect(!LoginItemPolicy.isPackagedAppBundle(bundlePath: "/Users/dev/Orvlet/apps/orvlet-mac/.build/debug"))

    #expect(LoginItemPolicy.resolveState(isPackagedApp: false, status: .enabled)
        == BridgeOpenAtLoginState(supported: false, openAtLogin: false, requiresApproval: false))
    #expect(LoginItemPolicy.resolveState(isPackagedApp: true, status: .enabled)
        == BridgeOpenAtLoginState(supported: true, openAtLogin: true, requiresApproval: false))
    #expect(LoginItemPolicy.resolveState(isPackagedApp: true, status: .notRegistered)
        == BridgeOpenAtLoginState(supported: true, openAtLogin: false, requiresApproval: false))
    #expect(LoginItemPolicy.resolveState(isPackagedApp: true, status: .requiresApproval)
        == BridgeOpenAtLoginState(supported: true, openAtLogin: true, requiresApproval: true))
    #expect(LoginItemPolicy.resolveState(isPackagedApp: true, status: .notFound)
        == BridgeOpenAtLoginState(supported: true, openAtLogin: false, requiresApproval: false))
}

@Test func taskMenuModelBuildsBoundedDeduplicatedDockAndStatusMenus() {
    let waiting = (1...7).map { TaskMenuEntry(taskId: "w\($0)", title: "Waiting \($0)") }
    let summary = WindowTaskMenuSummary(
        waiting: waiting,
        running: [
            TaskMenuEntry(taskId: "w1", title: "Duplicate of waiting"),
            TaskMenuEntry(taskId: "r1", title: "Build release"),
        ],
        unread: [
            TaskMenuEntry(taskId: "r1", title: "Duplicate of running"),
            TaskMenuEntry(taskId: "u1", title: "Summary ready"),
        ],
        recent: [
            TaskMenuEntry(taskId: "w2", title: "Duplicate of waiting"),
            TaskMenuEntry(taskId: "rec1", title: "Refactor bridge"),
        ]
    )
    #expect(summary.isValid)
    #expect(TaskMenuModel.statusItemTitle(summary: summary) == "7")
    #expect(TaskMenuModel.statusItemTooltip(summary: summary) == "Orvlet — 7 tasks waiting for you")

    let dockItems = TaskMenuModel.dockMenuItems(summary: summary, quickEntryAvailable: true)
    #expect(dockItems.contains(.action(title: "New Task", kind: .newTask)))
    #expect(dockItems.contains(.action(title: "Quick Entry…", kind: .toggleQuickEntry)))
    #expect(dockItems.contains(.header("Waiting for You (7)")))
    #expect(dockItems.contains(.action(title: "+2 more waiting in Orvlet…", kind: .openOrvlet)))
    #expect(dockItems.contains(.action(title: "Refactor bridge", kind: .openTask(taskID: "rec1"))))
    // Waiting task w2 must not be duplicated under Recent Tasks.
    #expect(!dockItems.contains(.action(title: "Duplicate of waiting", kind: .openTask(taskID: "w2"))))

    let statusItems = TaskMenuModel.statusMenuItems(summary: summary, quickEntryAvailable: false)
    #expect(statusItems.contains(.header("Waiting for You (7)")))
    #expect(statusItems.contains(.header("Running")))
    #expect(statusItems.contains(.action(title: "Build release", kind: .openTask(taskID: "r1"))))
    #expect(statusItems.contains(.header("Unread")))
    #expect(statusItems.contains(.action(title: "Summary ready", kind: .openTask(taskID: "u1"))))
    #expect(statusItems.contains(.action(title: "Open Orvlet", kind: .openOrvlet)))
    #expect(statusItems.contains(.action(title: "Quit Orvlet", kind: .quit)))
    #expect(!statusItems.contains(.action(title: "Quick Entry…", kind: .toggleQuickEntry)))

    let emptyStatus = TaskMenuModel.statusMenuItems(summary: .empty)
    #expect(emptyStatus.first == .header("No active tasks"))
    #expect(TaskMenuModel.statusItemTitle(summary: .empty) == "")
    #expect(TaskMenuModel.statusItemTooltip(summary: .empty) == "Orvlet")
}

// MARK: - MAC-12: Privacy-Safe OSSignposter Tracing

@Test func signpostsExposeExactSubsystemCategoryAndLifecycleTokens() {
    #expect(OrvletSignposts.subsystem == "tools.orvlet.native-mac")
    #expect(OrvletSignposts.category == "lifecycle")
    #expect(Set(OrvletSignpostName.allCases.map(\.rawValue)) == [
        "appLaunch",
        "hostStart",
        "hostReady",
        "firstWebViewCommit",
        "panelPresent",
        "hostRecovery",
    ])

    let signposts = OrvletSignposts()
    for name in OrvletSignpostName.allCases {
        let state = signposts.beginInterval(name)
        signposts.endInterval(name, state)
        signposts.emitEvent(name)
    }
    for kind in OrvletSignpostPanelKind.allCases {
        let state = signposts.beginPanelPresent(kind)
        signposts.endPanelPresent(state, completed: true)
    }
    signposts.emitHostRecovery(attempt: 1)
}

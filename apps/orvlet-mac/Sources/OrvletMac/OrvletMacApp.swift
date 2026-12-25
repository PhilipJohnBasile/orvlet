import AppKit
import OrvletMacCore
import os
import SwiftUI
import UserNotifications
import WebKit

@main
struct OrvletMacApp: App {
    @NSApplicationDelegateAdaptor private var delegate: AppDelegate

    var body: some Scene {
        Settings {
            EmptyView()
        }
        .commands { WorkbenchCommands(manager: delegate.manager) }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let manager = WorkbenchWindowManager()
    private let notifications = WorkbenchNotificationDelegate()
    private lazy var servicesProvider = OrvletServicesProvider(manager: manager)
    private lazy var menuBuilder = NativeTaskMenuBuilder(manager: manager)
    private var terminating = false

    override init() {
        super.init()
        manager.beginAppLaunchSignpost()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        notifications.manager = manager
        UNUserNotificationCenter.current().delegate = notifications
        NSApp.servicesProvider = servicesProvider
        manager.bootstrapInitialWindows()
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        manager.handleIncomingURLs(urls)
    }

    func application(
        _ application: NSApplication,
        continue userActivity: NSUserActivity,
        restorationHandler: @escaping ([any NSUserActivityRestoring]) -> Void
    ) -> Bool {
        guard let taskID = HandoffPolicy.parseContinuedTaskID(
            activityType: userActivity.activityType,
            userInfo: userActivity.userInfo
        ) else {
            return false
        }
        manager.routeNotificationClick(taskId: taskID)
        return true
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let items = TaskMenuModel.dockMenuItems(
            summary: manager.aggregatedTaskMenuSummary,
            quickEntryAvailable: true
        )
        return menuBuilder.buildMenu(from: items)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        manager.handleApplicationReopen(hasVisibleWindows: flag)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        manager.shouldTerminateAfterLastWindowClosed
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !terminating else { return .terminateLater }
        terminating = true
        Task {
            await manager.shutdown()
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
}

@MainActor
private final class OrvletServicesProvider: NSObject {
    private unowned let manager: WorkbenchWindowManager

    init(manager: WorkbenchWindowManager) {
        self.manager = manager
        super.init()
    }

    /// macOS Services ▸ Send Text to Orvlet: stages text in a private file and prefills a draft attachment
    /// without ever auto-executing.
    @objc func sendTextToOrvlet(
        _ pboard: NSPasteboard,
        userData: String?,
        error: AutoreleasingUnsafeMutablePointer<NSString?>
    ) {
        guard let raw = pboard.string(forType: .string),
              ServicesTextPolicy.sanitize(raw) != nil else {
            error.pointee = "No valid plain text was provided to Orvlet."
            return
        }
        manager.handleServicesText(raw)
    }

    /// macOS Services ▸ Send Files to Orvlet: validates file/folder URLs and prefills a draft or opens folder.
    @objc func sendFilesToOrvlet(
        _ pboard: NSPasteboard,
        userData: String?,
        error: AutoreleasingUnsafeMutablePointer<NSString?>
    ) {
        let urls = pboard.readObjects(
            forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly: true]
        ) as? [URL] ?? []
        let valid = urls.filter { $0.isFileURL && BridgeValue.isAbsolutePath($0.path) }
        guard !valid.isEmpty else {
            error.pointee = "No valid local files were provided to Orvlet."
            return
        }
        manager.handleIncomingURLs(valid)
    }
}

@MainActor
private final class NativeTaskMenuBuilder: NSObject {
    private unowned let manager: WorkbenchWindowManager

    init(manager: WorkbenchWindowManager) {
        self.manager = manager
        super.init()
    }

    func buildMenu(from items: [TaskMenuItemModel]) -> NSMenu {
        let menu = NSMenu(title: "Orvlet")
        menu.autoenablesItems = false
        for item in items {
            switch item {
            case .separator:
                menu.addItem(.separator())
            case .header(let title):
                let entry = NSMenuItem(title: title, action: nil, keyEquivalent: "")
                entry.isEnabled = false
                menu.addItem(entry)
            case .action(let title, let kind):
                let entry = NSMenuItem(title: title, action: #selector(handleMenuAction(_:)), keyEquivalent: "")
                entry.target = self
                entry.isEnabled = true
                entry.representedObject = TaskMenuActionBox(kind: kind)
                menu.addItem(entry)
            }
        }
        return menu
    }

    @objc private func handleMenuAction(_ sender: NSMenuItem) {
        guard let box = sender.representedObject as? TaskMenuActionBox else { return }
        switch box.kind {
        case .newTask:
            manager.requestNewTask()
        case .openOrvlet:
            manager.activateMainWindow()
        case .toggleQuickEntry:
            manager.toggleQuickEntry()
        case .openTask(let taskID):
            manager.routeNotificationClick(taskId: taskID)
        case .quit:
            NSApp.terminate(nil)
        }
    }
}

private final class TaskMenuActionBox: NSObject {
    let kind: TaskMenuItemModel.ActionKind

    init(kind: TaskMenuItemModel.ActionKind) {
        self.kind = kind
    }
}

@MainActor
private final class WorkbenchStatusItemController {
    private unowned let manager: WorkbenchWindowManager
    private let menuBuilder: NativeTaskMenuBuilder
    private var statusItem: NSStatusItem?
    private(set) var isEnabled = false

    init(manager: WorkbenchWindowManager) {
        self.manager = manager
        self.menuBuilder = NativeTaskMenuBuilder(manager: manager)
    }

    func setEnabled(_ enabled: Bool) {
        guard enabled != isEnabled else {
            if enabled { refresh(summary: manager.aggregatedTaskMenuSummary) }
            return
        }
        isEnabled = enabled
        if !enabled {
            removeStatusItem()
            return
        }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = item.button {
            let image = NSImage(systemSymbolName: "sparkle", accessibilityDescription: "Orvlet")
            image?.isTemplate = true
            button.image = image
            button.imagePosition = .imageLeading
        }
        statusItem = item
        refresh(summary: manager.aggregatedTaskMenuSummary)
    }

    func refresh(summary: WindowTaskMenuSummary) {
        guard isEnabled, let statusItem else { return }
        if let button = statusItem.button {
            let title = TaskMenuModel.statusItemTitle(summary: summary)
            button.title = title.isEmpty ? "" : " \(title)"
            button.toolTip = TaskMenuModel.statusItemTooltip(summary: summary)
        }
        let items = TaskMenuModel.statusMenuItems(summary: summary, quickEntryAvailable: true)
        let menu = menuBuilder.buildMenu(from: items)
        let link = OrvletTwoNodeLinkProbe.probe()
        let companionHeader = NSMenuItem(
            title: "Companion: \(link.badgeText) | Hotkey \(OrvletClipboardHotkeySpec.displayShortcut)",
            action: nil,
            keyEquivalent: ""
        )
        companionHeader.isEnabled = false
        menu.insertItem(.separator(), at: 0)
        menu.insertItem(companionHeader, at: 0)
        statusItem.menu = menu
    }

    func removeStatusItem() {
        if let item = statusItem {
            NSStatusBar.system.removeStatusItem(item)
            statusItem = nil
        }
        isEnabled = false
    }
}

@MainActor
private final class WorkbenchNotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
    weak var manager: WorkbenchWindowManager?

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        let info = notification.request.content.userInfo
        guard info["deliverWhenActive"] as? Bool == true else { return [] }
        let playSound = info["playSound"] as? Bool ?? false
        return playSound ? [.banner, .list, .sound] : [.banner, .list]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userText = (response as? UNTextInputNotificationResponse)?.userText
        guard let route = NotificationActionPolicy.parseResponse(
            actionIdentifier: response.actionIdentifier,
            userInfo: response.notification.request.content.userInfo,
            userText: userText
        ) else {
            return
        }
        await MainActor.run {
            switch route {
            case .defaultClick(let taskId, let windowId):
                self.manager?.routeNotificationClick(taskId: taskId, preferredWindowId: windowId)
            case .action(let payload, let windowId):
                self.manager?.routeNotificationAction(payload: payload, preferredWindowId: windowId)
            }
        }
    }
}

extension ThemeBackdropSnapshot {
    var swiftUIColor: Color {
        let c = rgb
        return Color(.sRGB, red: c.red, green: c.green, blue: c.blue, opacity: 1.0)
    }
}

struct WorkbenchWindow: View {
    let model: WorkbenchWindowModel
    let manager: WorkbenchWindowManager

    var body: some View {
        ZStack {
            model.themeBackdrop.swiftUIColor
                .ignoresSafeArea()

            if let endpoint = model.endpoint, model.failure == nil {
                OrvletWebViewContainer(
                    endpoint: endpoint,
                    initialURL: endpoint.loginURL,
                    websiteDataStore: model.websiteDataStore,
                    windowId: model.windowId,
                    role: .main,
                    ownerMainWindow: model,
                    manager: manager
                )
                .ignoresSafeArea()
            } else if let failure = model.failure {
                ContentUnavailableView {
                    Label("Orvlet could not open the workbench", systemImage: "exclamationmark.circle")
                } description: {
                    Text(failure)
                } actions: {
                    Button("Retry", action: model.retry)
                }
                .preferredColorScheme(model.themeBackdrop.appearance.isDark ? .dark : .light)
            } else {
                ThemedStartupBackdropView(backdrop: model.themeBackdrop)
            }
        }
        .frame(minWidth: 680, minHeight: 460)
        .task { model.start() }
    }
}

private struct ThemedStartupBackdropView: View {
    let backdrop: ThemeBackdropSnapshot

    var body: some View {
        let isDark = backdrop.appearance.isDark
        let subtleForeground: Color = isDark
            ? Color.white.opacity(0.62)
            : Color.black.opacity(0.56)

        VStack(spacing: 12) {
            ProgressView()
                .controlSize(.small)
                .tint(subtleForeground)
            Text("Starting Orvlet")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(subtleForeground)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(backdrop.swiftUIColor)
        .preferredColorScheme(isDark ? .dark : .light)
        .ignoresSafeArea()
    }
}

private extension View {
    @ViewBuilder
    func optionalKeyboardShortcut(_ shortcut: KeyboardShortcut?) -> some View {
        if let shortcut {
            self.keyboardShortcut(shortcut)
        } else {
            self
        }
    }
}

private struct WorkbenchCommands: Commands {
    let manager: WorkbenchWindowManager

    var body: some Commands {
        CommandGroup(replacing: .newItem) {
            Button("New Task") { manager.activeMainCoordinator?.emit(.newTask) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .newTask))
            Button("New Tab") { manager.activeMainCoordinator?.emit(.newTab) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .newTab))
            Button("New Window") { _ = manager.openNewMainWindow(workspaceKey: nil) }
                .optionalKeyboardShortcut(
                    manager.menuShortcuts.isRecording ? nil : KeyboardShortcut("n", modifiers: [.command, .shift])
                )
            Button("Close Tab") { manager.activeMainCoordinator?.emit(.closeActiveContextRequest) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .closeActiveContext))
            Divider()
            Button("Open Workspace…") { manager.activeMainCoordinator?.emit(.openWorkspace) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .openWorkspace))
        }
        CommandGroup(replacing: .appSettings) {
            Button("Settings…") { manager.activeMainCoordinator?.emitShortcut(.openSettings) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .openSettings))
        }
        // Preserve standard macOS Edit menu items (Undo/Redo/Cut/Copy/Paste/Spelling/Substitutions/Writing Tools/Emoji/Speech).
        CommandGroup(after: .textEditing) {
            Divider()
            Button("Find in Task…") { manager.activeMainCoordinator?.emitShortcut(.findInTask) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .findInTask))
        }
        CommandMenu("View") {
            Button("Toggle Sidebar") { manager.activeMainCoordinator?.emitShortcut(.toggleSidebar) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .toggleSidebar))
            Button("Command Palette…") { manager.activeMainCoordinator?.emitShortcut(.openCommandCenter) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .openCommandCenter))
            Button("Toggle Terminal") { manager.activeMainCoordinator?.emitShortcut(.toggleTerminal) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .toggleTerminal))
            Divider()
            Button("Zoom In") { manager.activeMainCoordinator?.stepZoom(by: 1) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .zoomIn))
            Button("Zoom Out") { manager.activeMainCoordinator?.stepZoom(by: -1) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .zoomOut))
            Button("Actual Size") { manager.activeMainCoordinator?.setZoom(0) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .resetZoom))
            Button("Reload") { manager.activeMainWindow?.reload() }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .reload))
            Divider()
            Button("Quick Look…") {
                Task { await manager.activeMainCoordinator?.chooseQuickLookFile() }
            }
        }
        CommandGroup(before: .windowList) {
            Button("Agents") { manager.activeMainCoordinator?.emitShortcut(.openAgentManager) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .openAgentManager))
            Button("Notifications") { manager.activeMainCoordinator?.emitShortcut(.openNotificationCenter) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .openNotificationCenter))
            Button("Resource Manager") {
                _ = manager.openAuxiliaryWindow(role: .resourceManager, taskId: nil, ownerWindowId: nil)
            }
            Divider()
        }
        // Preserve the native macOS Help search field instead of replacing `.help`.
        CommandGroup(before: .help) {
            Button("Keyboard Shortcuts") { manager.activeMainCoordinator?.emitShortcut(.showKeyboardShortcuts) }
                .optionalKeyboardShortcut(manager.keyboardShortcut(for: .showKeyboardShortcuts))
        }
    }
}

private struct BootstrapPreferences: Sendable {
    let showInMenuBar: Bool
    let nativeWindowTabbing: Bool
    let shortcutBindings: [String: [String]]?
}

private struct BootstrapLaunchState: Sendable {
    let storageRoot: URL
    let preferences: BootstrapPreferences?
    let themeBackdrop: ThemeBackdropSnapshot
    let restorationSnapshot: WindowRestorationSnapshot?
}

/// Per-window model owning ONE independent Local Host (`HostProcessSupervisor`), its disposable
/// `WKWebsiteDataStore`, endpoint, and queued intake/notifications for that main window.
@MainActor
@Observable
final class WorkbenchWindowModel {
    let windowId: String
    private let supervisor = HostProcessSupervisor()
    private var hostTask: Task<Void, Never>?
    private var timeout: Task<Void, Never>?
    private var isClosing = false
    private var pendingNotificationTaskID: String?
    private var pendingNotificationActions: [NotificationActionEventPayload] = []
    private var pendingShortcutSearchQuery: String?
    private var deepLinks = OrvletDeepLinkQueue()
    private var openedFiles = OpenedFilesQueue()
    private var pendingFolders = PendingWorkspaceFolderQueue()
    private var hostStartSignpost: OSSignpostIntervalState?
    private var recoveryAttempts = 0

    private(set) var workspaceKey: String?
    private(set) var websiteDataStore: WKWebsiteDataStore = .nonPersistent()
    private(set) var endpoint: HostEndpoint?
    private(set) var failure: String?
    private(set) var themeBackdrop: ThemeBackdropSnapshot
    weak var coordinator: OrvletWebViewCoordinator?
    weak var manager: WorkbenchWindowManager?

    init(
        windowId: String,
        workspaceKey: String?,
        initialThemeBackdrop: ThemeBackdropSnapshot,
        manager: WorkbenchWindowManager
    ) {
        self.windowId = windowId
        self.workspaceKey = workspaceKey
        self.themeBackdrop = initialThemeBackdrop
        self.manager = manager
        if let workspaceKey, BridgeValue.isAbsolutePath(workspaceKey) {
            _ = pendingFolders.enqueue(workspaceKey)
        }
    }

    var hostIsRunning: Bool { supervisor.isRunning }

    func updateThemeBackdrop(_ snapshot: ThemeBackdropSnapshot) {
        themeBackdrop = snapshot
    }

    func updateWorkspaceKey(_ key: String?) {
        workspaceKey = key
        manager?.updateWorkspaceKey(key, for: windowId)
    }

    func markFirstWebViewCommit() {
        manager?.markFirstWebViewCommit()
    }

    func start() {
        guard !isClosing, hostTask == nil, failure == nil else { return }
        let startSignpost = OrvletSignposts.shared.beginInterval(.hostStart)
        hostStartSignpost = startSignpost
        let requestedWorkspaceKey = workspaceKey
        hostTask = Task { [weak self] in
            do {
                let configuration = try await Task.detached {
                    try WorkbenchWindowManager.launchConfiguration(workspaceKey: requestedWorkspaceKey)
                }.value
                guard let self, !Task.isCancelled, !isClosing else { return }
                for await event in try supervisor.start(configuration) {
                    guard !Task.isCancelled, !isClosing else { return }
                    switch event {
                    case .ready(let endpoint):
                        timeout?.cancel()
                        endHostStartSignpost()
                        OrvletSignposts.shared.emitEvent(.hostReady)
                        self.endpoint = endpoint
                    case .exited:
                        endHostStartSignpost()
                        reportFailure("The Local Host exited. Retry to start a new session.")
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                self?.endHostStartSignpost()
                self?.reportFailure("The Local Host could not start. Check that the app bundle contains the Node, server, agent and web assets.")
            }
        }
        timeout = Task { [weak self] in
            try? await Task.sleep(for: .seconds(25))
            guard let self, !Task.isCancelled, !isClosing, endpoint == nil else { return }
            hostTask?.cancel()
            endHostStartSignpost()
            reportFailure("The Local Host did not become ready. Retry to start a new session.")
            await supervisor.stop()
        }
    }

    private func endHostStartSignpost() {
        if let state = hostStartSignpost {
            OrvletSignposts.shared.endInterval(.hostStart, state)
            hostStartSignpost = nil
        }
    }

    func reportFailure(_ message: String) {
        guard failure == nil, !isClosing else { return }
        timeout?.cancel()
        endHostStartSignpost()
        coordinator?.revoke()
        endpoint = nil
        failure = message
    }

    func retry() {
        guard !isClosing, failure != nil else { return }
        recoveryAttempts += 1
        OrvletSignposts.shared.emitHostRecovery(attempt: recoveryAttempts)
        failure = nil
        websiteDataStore = .nonPersistent()
        hostTask?.cancel()
        hostTask = Task { [weak self] in
            guard let self else { return }
            await supervisor.stop()
            guard !Task.isCancelled, !isClosing else { return }
            hostTask = nil
            start()
        }
    }

    func reload() {
        if failure != nil { retry() } else { coordinator?.reload() }
    }

    func activateWindow() {
        guard !isClosing else { return }
        NSApp.activate()
        manager?.bringMainWindowToFront(windowId)
    }

    func requestNewTask() {
        guard !isClosing else { return }
        activateWindow()
        coordinator?.emit(.newTask)
    }

    func enqueueNotificationClick(_ taskID: String) {
        guard !isClosing, HandoffPolicy.isValidTaskID(taskID) else { return }
        activateWindow()
        pendingNotificationTaskID = taskID
        deliverPendingNotification()
    }

    func deliverPendingNotification() {
        guard let taskID = pendingNotificationTaskID,
              let coordinator, coordinator.rendererIsReady else { return }
        pendingNotificationTaskID = nil
        coordinator.emit(.taskNotificationClick, taskID)
    }

    func enqueueNotificationAction(_ payload: NotificationActionEventPayload) {
        guard !isClosing else { return }
        pendingNotificationActions.append(payload)
        if pendingNotificationActions.count > 20 {
            pendingNotificationActions.removeFirst(pendingNotificationActions.count - 20)
        }
        deliverPendingNotificationActions()
    }

    func deliverPendingNotificationActions() {
        guard !pendingNotificationActions.isEmpty,
              let coordinator, coordinator.rendererIsReady else { return }
        let drained = pendingNotificationActions
        pendingNotificationActions.removeAll(keepingCapacity: true)
        for payload in drained {
            coordinator.emit(.taskNotificationAction, payload.dictionaryRepresentation())
        }
    }

    func handleIncomingURLs(_ urls: [URL]) {
        guard !isClosing else { return }
        var filePaths: [String] = []
        var orvletURLs: [String] = []
        for url in urls {
            switch OrvletIncomingURL.classify(url) {
            case .localFile(let path):
                filePaths.append(path)
            case .orvletLink(let raw):
                orvletURLs.append(raw)
            case .unsupported:
                break
            }
        }
        if !orvletURLs.isEmpty {
            enqueueDeepLinkStrings(orvletURLs)
        }
        if !filePaths.isEmpty {
            enqueueOpenedPaths(filePaths)
        }
    }

    func handleServicesText(_ rawText: String) {
        guard !isClosing else { return }
        Task { [weak self] in
            let fileURL = await Task.detached {
                ServicesTextPolicy.writeTemporarySelectionFile(rawText)
            }.value
            guard let self, !isClosing, let fileURL else { return }
            if openedFiles.enqueue([fileURL.path]) {
                activateWindow()
                notifyPendingOpenedFiles()
            }
        }
    }

    private func enqueueOpenedPaths(_ paths: [String]) {
        Task { [weak self] in
            let classified: [(String, OpenedPathKind)] = await Task.detached {
                paths.map { ($0, OpenedFilesQueue.classifyPathOnDisk($0)) }
            }.value
            guard let self, !isClosing else { return }
            var files: [String] = []
            var folders: [String] = []
            for (path, kind) in classified {
                switch kind {
                case .file: files.append(path)
                case .folder: folders.append(path)
                case .missing: break
                }
            }
            var activated = false
            if !folders.isEmpty {
                for folder in folders {
                    _ = pendingFolders.enqueue(folder)
                }
                activateWindow()
                activated = true
                deliverPendingWorkspaceFolders()
            }
            if !files.isEmpty, openedFiles.enqueue(files) {
                if !activated { activateWindow() }
                notifyPendingOpenedFiles()
            }
        }
    }

    func deliverPendingWorkspaceFolders() {
        guard !pendingFolders.isEmpty, let coordinator, coordinator.rendererIsReady else { return }
        for folder in pendingFolders.drain() {
            coordinator.emit(.openWorkspacePath, folder)
        }
    }

    func notifyPendingOpenedFiles() {
        guard !openedFiles.isEmpty, let coordinator, coordinator.rendererIsReady else { return }
        coordinator.emit(.openedFilesAvailable)
    }

    func takeOpenedFiles() async -> [String] {
        let queued = openedFiles.drain()
        guard !queued.isEmpty else { return [] }
        return await Task.detached { OpenedFilesQueue.filterExistingRegularFiles(queued) }.value
    }

    private func enqueueDeepLinkStrings(_ urls: [String]) {
        var enqueuedLink = false
        var enqueuedSearch = false
        for raw in urls {
            if let searchQuery = ShortcutLinkPolicy.parseSearch(raw) {
                pendingShortcutSearchQuery = searchQuery
                enqueuedSearch = true
                continue
            }
            if deepLinks.enqueue(raw) != nil {
                enqueuedLink = true
            }
        }
        if enqueuedLink || enqueuedSearch {
            activateWindow()
        }
        if enqueuedLink {
            notifyPendingDeepLinks()
        }
        if enqueuedSearch {
            deliverPendingShortcutSearch()
        }
    }

    func notifyPendingDeepLinks() {
        guard !deepLinks.isEmpty, let coordinator, coordinator.rendererIsReady else { return }
        coordinator.emit(.orvletLinksOpened)
    }

    func deliverPendingShortcutSearch() {
        guard let query = pendingShortcutSearchQuery,
              let coordinator, coordinator.rendererIsReady else { return }
        pendingShortcutSearchQuery = nil
        coordinator.emit(.shortcutOpenSearch, ["query": query])
    }

    func takePendingDeepLinks() -> [PendingDeepLink] {
        deepLinks.drain()
    }

    /// Tears down ONLY this window's Local Host, tasks, and pending native actions.
    func shutdown() async {
        guard !isClosing else { return }
        isClosing = true
        timeout?.cancel()
        timeout = nil
        hostTask?.cancel()
        hostTask = nil
        endHostStartSignpost()
        coordinator?.revoke()
        endpoint = nil
        await supervisor.stop()
    }
}

/// App-level multi-window coordinator owning `WindowRegistry`, per-window Local Host models,
/// auxiliary window controllers, opt-in native tabbing state, cached first-frame theme backdrop,
/// and focused-window command/intake routing (MAC-14, MAC-15, MAC-17, MAC-18).
@MainActor
@Observable
final class WorkbenchWindowManager {
    private(set) var registry = WindowRegistry()
    private(set) var menuShortcuts = MenuShortcutState()
    private(set) var nativeWindowTabbingEnabled = false
    private(set) var cachedThemeBackdrop: ThemeBackdropSnapshot = .defaultSnapshot()

    private var mainWindows: [String: WorkbenchWindowModel] = [:]
    private var mainControllers: [String: MainWorkbenchWindowController] = [:]
    private var auxiliaryControllers: [String: AuxiliaryWorkbenchWindowController] = [:]
    private var statusItemController: WorkbenchStatusItemController?
    private var storageRootURL: URL?
    private var appLaunchSignpost: OSSignpostIntervalState?
    private var hasBootstrapped = false
    private var isQuitting = false

    var shouldTerminateAfterLastWindowClosed: Bool {
        hasBootstrapped && registry.mainDescriptors.isEmpty
    }

    var activeMainWindow: WorkbenchWindowModel? {
        guard let activeId = registry.activeMainWindowId else { return nil }
        return mainWindows[activeId]
    }

    var activeMainCoordinator: OrvletWebViewCoordinator? {
        activeMainWindow?.coordinator
    }

    var aggregatedTaskMenuSummary: WindowTaskMenuSummary {
        registry.aggregatedTaskMenuSummary
    }

    func beginAppLaunchSignpost() {
        guard appLaunchSignpost == nil else { return }
        appLaunchSignpost = OrvletSignposts.shared.beginInterval(.appLaunch)
    }

    func markFirstWebViewCommit() {
        if let state = appLaunchSignpost {
            OrvletSignposts.shared.endInterval(.appLaunch, state)
            appLaunchSignpost = nil
        }
    }

    func bootstrapInitialWindows() {
        guard !hasBootstrapped, !isQuitting else { return }
        Task { [weak self] in
            let launchState = await Task.detached {
                Self.loadBootstrapLaunchState()
            }.value
            guard let self, !isQuitting else { return }
            storageRootURL = launchState.storageRoot
            cachedThemeBackdrop = launchState.themeBackdrop
            if let prefs = launchState.preferences {
                if let bindings = prefs.shortcutBindings {
                    updateMenuShortcuts(bindings)
                }
                nativeWindowTabbingEnabled = prefs.nativeWindowTabbing
                if prefs.showInMenuBar {
                    setMenuBarExtraEnabled(true)
                }
            }

            let screens = NSScreen.screens.map { $0.visibleFrame.windowFrame }
            let restored: [WindowDescriptor]
            if let snapshot = launchState.restorationSnapshot {
                restored = WindowRegistry.restoredMainDescriptors(from: snapshot, visibleScreens: screens)
            } else {
                restored = []
            }

            hasBootstrapped = true
            if restored.isEmpty {
                _ = openNewMainWindow(workspaceKey: nil)
            } else {
                var focusId: String?
                for descriptor in restored {
                    _ = openNewMainWindow(
                        workspaceKey: descriptor.workspaceKey,
                        frame: descriptor.frame,
                        windowId: descriptor.windowId
                    )
                    if descriptor.isFocused {
                        focusId = descriptor.windowId
                    }
                }
                if let focusId {
                    bringMainWindowToFront(focusId)
                }
            }
        }
    }

    @discardableResult
    func openNewMainWindow(
        workspaceKey: String? = nil,
        frame: WindowFrame? = nil,
        windowId providedId: String? = nil
    ) -> String {
        let windowId = providedId.flatMap { WindowRegistry.isValidWindowID($0) ? $0 : nil }
            ?? UUID().uuidString.lowercased()
        let validatedWorkspaceKey = workspaceKey.flatMap {
            WindowRegistry.isValidWorkspaceKey($0) ? $0 : nil
        }
        let model = WorkbenchWindowModel(
            windowId: windowId,
            workspaceKey: validatedWorkspaceKey,
            initialThemeBackdrop: cachedThemeBackdrop,
            manager: self
        )
        let controller = MainWorkbenchWindowController(
            model: model,
            manager: self,
            frame: frame,
            nativeWindowTabbingEnabled: nativeWindowTabbingEnabled
        )
        mainWindows[windowId] = model
        mainControllers[windowId] = controller
        // MAC-20: Start the Local Host immediately in parallel with first-frame AppKit presentation.
        model.start()
        let initialFrame = controller.currentWindowFrame() ?? frame ?? .defaultMain
        registry.register(WindowDescriptor(
            windowId: windowId,
            role: .main,
            workspaceKey: validatedWorkspaceKey,
            frame: initialFrame,
            isFocused: true
        ))
        controller.showWindow(nil)
        controller.window?.makeKeyAndOrderFront(nil)
        NSApp.activate()
        persistRestorationSnapshot()
        return windowId
    }

    @discardableResult
    func openAuxiliaryWindow(
        role: WindowRole,
        taskId: String? = nil,
        ownerWindowId: String? = nil
    ) -> String? {
        guard role.isAuxiliary, !isQuitting else { return nil }
        let resolvedOwner: WorkbenchWindowModel? = ownerWindowId.flatMap { mainWindows[$0] } ?? activeMainWindow
        guard let ownerMain = resolvedOwner else { return nil }
        let useNativeQuickEntry = role == .quickEntry && StartupAccelerationPolicy.shouldUseNativeQuickEntry()
        let endpoint = ownerMain.endpoint
        guard useNativeQuickEntry || endpoint != nil else {
            return nil
        }

        // Reuse existing singleton auxiliary windows (or matching task pop-out) when already open.
        if let existing = existingAuxiliaryController(for: role, taskId: taskId) {
            existing.presentWindow()
            return existing.windowId
        }

        let auxWindowId = UUID().uuidString.lowercased()
        let controller = AuxiliaryWorkbenchWindowController(
            windowId: auxWindowId,
            role: role,
            taskId: taskId,
            endpoint: endpoint,
            ownerMainWindow: ownerMain,
            manager: self
        )
        auxiliaryControllers[auxWindowId] = controller
        registry.register(WindowDescriptor(
            windowId: auxWindowId,
            role: role,
            workspaceKey: ownerMain.workspaceKey,
            taskId: taskId,
            ownerWindowId: ownerMain.windowId,
            frame: controller.window?.frame.windowFrame,
            isFocused: false
        ))
        controller.presentWindow()
        return auxWindowId
    }

    private func existingAuxiliaryController(
        for role: WindowRole,
        taskId: String?
    ) -> AuxiliaryWorkbenchWindowController? {
        switch role {
        case .quickEntry, .resourceManager, .companionPet:
            return auxiliaryControllers.values.first { $0.role == role }
        case .task:
            guard let taskId else { return nil }
            return auxiliaryControllers.values.first { $0.role == .task && $0.taskId == taskId }
        case .main:
            return nil
        }
    }

    func setNativeWindowTabbing(enabled: Bool) {
        nativeWindowTabbingEnabled = enabled
        for controller in mainControllers.values {
            controller.applyNativeTabbing(enabled: enabled)
        }
        for controller in auxiliaryControllers.values {
            controller.enforceDisallowedTabbing()
        }
    }

    func bringMainWindowToFront(_ windowId: String) {
        guard let controller = mainControllers[windowId] else { return }
        controller.showWindow(nil)
        controller.window?.makeKeyAndOrderFront(nil)
        registry.markFocused(windowId)
    }

    func markWindowFocused(_ windowId: String) {
        registry.markFocused(windowId)
        refreshTaskMenus()
    }

    func updateWindowFrame(_ frame: WindowFrame, for windowId: String) {
        registry.updateFrame(frame, for: windowId)
        if registry.descriptor(for: windowId)?.role == .main {
            persistRestorationSnapshot()
        }
    }

    func updateWorkspaceKey(_ key: String?, for windowId: String) {
        registry.updateWorkspaceKey(key, for: windowId)
        persistRestorationSnapshot()
    }

    func handleMainWindowClosed(_ windowId: String) {
        // Persist latest frame before removing the last window so relaunch restores it cleanly.
        if registry.mainDescriptors.count == 1 {
            persistRestorationSnapshot()
        }
        let outcome = registry.unregister(windowId)
        mainControllers.removeValue(forKey: windowId)
        let closedModel = mainWindows.removeValue(forKey: windowId)

        // Update Dock badge and task menus immediately so remaining main windows keep their contributions intact.
        NSApp.dockTile.badgeLabel = registry.dockBadgeLabel
        refreshTaskMenus()

        // Close task pop-outs bound to the closed main window's Local Host.
        for orphanId in outcome.orphanedAuxiliaryWindowIds {
            if let aux = auxiliaryControllers.removeValue(forKey: orphanId) {
                registry.unregister(orphanId)
                aux.close()
            }
        }

        // Rebind shared auxiliary windows to the next open main window's Local Host (or close if none ready).
        for reassignedId in outcome.reassignedAuxiliaryWindowIds {
            guard let aux = auxiliaryControllers[reassignedId] else { continue }
            if let nextMainId = outcome.nextActiveMainWindowId,
               let nextMain = mainWindows[nextMainId],
               let nextEndpoint = nextMain.endpoint {
                aux.rebind(to: nextMain, endpoint: nextEndpoint)
            } else {
                auxiliaryControllers.removeValue(forKey: reassignedId)
                registry.unregister(reassignedId)
                aux.close()
            }
        }

        if !registry.mainDescriptors.isEmpty {
            persistRestorationSnapshot()
        }

        // Stop ONLY the closed main window's independent Local Host.
        if let closedModel {
            Task {
                await closedModel.shutdown()
            }
        }
    }

    func handleAuxiliaryWindowClosed(_ windowId: String) {
        registry.unregister(windowId)
        auxiliaryControllers.removeValue(forKey: windowId)
    }

    func updateUnreadCount(_ count: Int, for windowId: String) {
        _ = registry.updateUnreadCount(count, for: windowId)
        NSApp.dockTile.badgeLabel = registry.dockBadgeLabel
    }

    func updateTaskMenuSummary(_ summary: WindowTaskMenuSummary, for windowId: String) {
        registry.updateTaskMenuSummary(summary, for: windowId)
        refreshTaskMenus()
    }

    private func refreshTaskMenus() {
        statusItemController?.refresh(summary: registry.aggregatedTaskMenuSummary)
    }

    func updateMenuShortcuts(_ bindings: [String: [String]]) {
        guard MenuShortcutParser.isValidOverrideMap(bindings) else { return }
        menuShortcuts.overrides = bindings
    }

    func setShortcutRecording(_ active: Bool) {
        menuShortcuts.isRecording = active
    }

    func setMenuBarExtraEnabled(_ enabled: Bool) {
        if statusItemController == nil && enabled {
            statusItemController = WorkbenchStatusItemController(manager: self)
        }
        statusItemController?.setEnabled(enabled)
        if !enabled {
            statusItemController = nil
        }
    }

    func persistThemeBackdrop(_ snapshot: ThemeBackdropSnapshot) {
        cachedThemeBackdrop = snapshot
        for controller in mainControllers.values {
            controller.applyThemeBackdrop(snapshot)
        }
        guard let storageRoot = storageRootURL else { return }
        let fileURL = ThemeBackdropCache.defaultURL(storageRoot: storageRoot)
        Task.detached {
            try? ThemeBackdropCache.save(snapshot, to: fileURL)
        }
    }

    func ensureActiveMainWindow() -> WorkbenchWindowModel {
        if let active = activeMainWindow {
            return active
        }
        let createdId = openNewMainWindow(workspaceKey: nil)
        return mainWindows[createdId]!
    }

    func activateMainWindow() {
        guard !isQuitting else { return }
        ensureActiveMainWindow().activateWindow()
    }

    func requestNewTask() {
        guard !isQuitting else { return }
        ensureActiveMainWindow().requestNewTask()
    }

    func toggleQuickEntry() {
        guard !isQuitting else { return }
        if let existing = auxiliaryControllers.values.first(where: { $0.role == .quickEntry }),
           existing.window?.isVisible == true {
            existing.window?.orderOut(nil)
            return
        }
        let owner = ensureActiveMainWindow()
        if openAuxiliaryWindow(role: .quickEntry, taskId: nil, ownerWindowId: owner.windowId) == nil {
            owner.activateWindow()
        }
    }

    /// Routes a validated pure-SwiftUI Quick Entry submission (MAC-21) to the owning main window.
    /// Draft text is staged via `ServicesTextPolicy` and NEVER auto-executes tools or commands.
    func submitNativeQuickEntry(
        _ submission: QuickEntrySubmission,
        ownerWindowId: String?,
        quickEntryWindowId: String
    ) {
        guard !isQuitting else { return }
        auxiliaryControllers[quickEntryWindowId]?.window?.orderOut(nil)
        let target = ownerWindowId.flatMap { mainWindows[$0] } ?? ensureActiveMainWindow()
        switch submission.action {
        case .openCommandPalette:
            target.activateWindow()
            target.coordinator?.emitShortcut(.openCommandCenter)
        case .openWorkspace:
            target.activateWindow()
            target.coordinator?.emit(.openWorkspace)
        case .draftInNewTask:
            target.requestNewTask()
            if !submission.prompt.isEmpty {
                target.handleServicesText(submission.prompt)
            }
        case .draftInCurrentWindow:
            if !submission.prompt.isEmpty {
                target.handleServicesText(submission.prompt)
            } else {
                target.activateWindow()
            }
        }
    }

    func routeNotificationClick(taskId: String, preferredWindowId: String? = nil) {
        guard !isQuitting, HandoffPolicy.isValidTaskID(taskId) else { return }
        let target = preferredWindowId.flatMap { mainWindows[$0] } ?? ensureActiveMainWindow()
        target.enqueueNotificationClick(taskId)
    }

    func routeNotificationAction(payload: NotificationActionEventPayload, preferredWindowId: String? = nil) {
        guard !isQuitting else { return }
        let target = preferredWindowId.flatMap { mainWindows[$0] } ?? ensureActiveMainWindow()
        target.enqueueNotificationAction(payload)
    }

    func handleIncomingURLs(_ urls: [URL]) {
        guard !isQuitting else { return }
        ensureActiveMainWindow().handleIncomingURLs(urls)
    }

    func handleServicesText(_ rawText: String) {
        guard !isQuitting else { return }
        ensureActiveMainWindow().handleServicesText(rawText)
    }

    func handleApplicationReopen(hasVisibleWindows: Bool) -> Bool {
        guard !isQuitting else { return false }
        if !hasVisibleWindows || mainWindows.isEmpty {
            _ = ensureActiveMainWindow()
        } else {
            activeMainWindow?.activateWindow()
        }
        return true
    }

    func keyboardShortcut(for command: MenuCommandID) -> KeyboardShortcut? {
        guard let descriptor = menuShortcuts.effectiveShortcut(for: command),
              let equivalent = Self.keyEquivalent(for: descriptor.key) else {
            return nil
        }
        var modifiers: EventModifiers = []
        if descriptor.modifiers.contains(.command) { modifiers.insert(.command) }
        if descriptor.modifiers.contains(.control) { modifiers.insert(.control) }
        if descriptor.modifiers.contains(.option) { modifiers.insert(.option) }
        if descriptor.modifiers.contains(.shift) { modifiers.insert(.shift) }
        return KeyboardShortcut(equivalent, modifiers: modifiers)
    }

    private static func keyEquivalent(for key: String) -> KeyEquivalent? {
        switch key {
        case "ArrowUp": return .upArrow
        case "ArrowDown": return .downArrow
        case "ArrowLeft": return .leftArrow
        case "ArrowRight": return .rightArrow
        case "Home": return .home
        case "End": return .end
        case "PageUp": return .pageUp
        case "PageDown": return .pageDown
        case "Delete": return .delete
        case "Enter": return .return
        case "Tab": return .tab
        case "Escape": return .escape
        case "Space": return .space
        default:
            guard key.count == 1, let first = key.first else { return nil }
            return KeyEquivalent(first)
        }
    }

    func shutdown() async {
        isQuitting = true
        if !registry.mainDescriptors.isEmpty, let storageRoot = storageRootURL {
            let snapshot = registry.restorationSnapshot()
            let fileURL = WindowRestorationStore.defaultURL(storageRoot: storageRoot)
            await Task.detached {
                try? WindowRestorationStore.save(snapshot, to: fileURL)
            }.value
        }
        markFirstWebViewCommit()
        statusItemController?.removeStatusItem()
        statusItemController = nil
        NSApp.dockTile.badgeLabel = nil

        let auxToClose = Array(auxiliaryControllers.values)
        auxiliaryControllers.removeAll()
        for aux in auxToClose {
            aux.close()
        }

        let modelsToStop = Array(mainWindows.values)
        mainWindows.removeAll()
        mainControllers.removeAll()
        let shutdownTasks = modelsToStop.map { model in
            Task { @MainActor in
                await model.shutdown()
            }
        }
        for task in shutdownTasks {
            await task.value
        }
    }

    private func persistRestorationSnapshot() {
        guard !isQuitting, !registry.mainDescriptors.isEmpty, let storageRoot = storageRootURL else { return }
        let snapshot = registry.restorationSnapshot()
        let fileURL = WindowRestorationStore.defaultURL(storageRoot: storageRoot)
        Task.detached {
            try? WindowRestorationStore.save(snapshot, to: fileURL)
        }
    }

    nonisolated private static func resolveStorageDirectories() throws -> (root: URL, storage: URL, defaultWorkspace: URL) {
        let files = FileManager.default
        let support = try files.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let root = ProfilePaths.defaultMacRoot(applicationSupport: support)
        let storage = root.appending(path: "data", directoryHint: .isDirectory)
        let workspace = root.appending(path: "Workspace", directoryHint: .isDirectory)
        for directory in [storage, workspace] {
            try files.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        }
        return (root, storage, workspace)
    }

    nonisolated private static func loadBootstrapLaunchState() -> BootstrapLaunchState {
        let storageRoot: URL
        if let dirs = try? resolveStorageDirectories() {
            storageRoot = dirs.storage
        } else {
            storageRoot = FileManager.default.temporaryDirectory
        }
        let prefs = readBootstrapPreferences(storageRoot: storageRoot)
        let backdrop = ThemeBackdropCache.load(from: ThemeBackdropCache.defaultURL(storageRoot: storageRoot))
        let restoration = WindowRestorationStore.load(from: WindowRestorationStore.defaultURL(storageRoot: storageRoot))
        return BootstrapLaunchState(
            storageRoot: storageRoot,
            preferences: prefs,
            themeBackdrop: backdrop,
            restorationSnapshot: restoration
        )
    }

    nonisolated private static func readBootstrapPreferences(storageRoot: URL) -> BootstrapPreferences? {
        let settingsURL = storageRoot.appending(path: ".orvlet/v2/setting.json", directoryHint: .notDirectory)
        guard let data = try? Data(contentsOf: settingsURL),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        let showInMenuBar = object["showInMenuBar"] as? Bool ?? false
        let nativeWindowTabbing = object["nativeWindowTabbing"] as? Bool ?? false
        let rawBindings = object["shortcutBindings"] as? [String: [String]]
        let validBindings = rawBindings.flatMap { MenuShortcutParser.isValidOverrideMap($0) ? $0 : nil }
        return BootstrapPreferences(
            showInMenuBar: showInMenuBar,
            nativeWindowTabbing: nativeWindowTabbing,
            shortcutBindings: validBindings
        )
    }

    nonisolated static func launchConfiguration(workspaceKey: String?) throws -> HostLaunchConfiguration {
        guard let resources = Bundle.main.resourceURL else { throw CocoaError(.fileNoSuchFile) }
        let node = resources.appending(path: "bin/node")
        let server = resources.appending(path: "server/entry-http.js")
        let web = resources.appending(path: "web", directoryHint: .isDirectory)
        let agent = resources.appending(path: "agent/orvlet.cjs")
        let files = FileManager.default
        guard files.isExecutableFile(atPath: node.path),
              [server, web.appending(path: "index.html"), agent].allSatisfy({ files.isReadableFile(atPath: $0.path) }) else {
            throw CocoaError(.fileNoSuchFile)
        }
        let dirs = try resolveStorageDirectories()
        var workspace = dirs.defaultWorkspace
        if let workspaceKey, BridgeValue.isAbsolutePath(workspaceKey) {
            var isDir: ObjCBool = false
            if files.fileExists(atPath: workspaceKey, isDirectory: &isDir), isDir.boolValue {
                workspace = URL(fileURLWithPath: workspaceKey, isDirectory: true)
            }
        }
        return HostLaunchConfiguration(
            node: node, serverEntry: server, webRoot: web, agentEntry: agent, workspace: workspace, storageRoot: dirs.storage
        )
    }
}

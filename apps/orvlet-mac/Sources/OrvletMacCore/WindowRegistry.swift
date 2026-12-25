import Foundation

public enum WindowRole: String, Codable, CaseIterable, Hashable, Sendable {
    case main = "main"
    case quickEntry = "quick-entry"
    case task = "task"
    case resourceManager = "resource-manager"
    case companionPet = "companion-pet"

    public var isMain: Bool { self == .main }
    public var isAuxiliary: Bool { self != .main }

    /// Query value passed to the shared React shell (`?windowRole=...`).
    public var queryRoleValue: String {
        switch self {
        case .main: "main"
        case .quickEntry: "quickEntry"
        case .task: "task"
        case .resourceManager: "resourceManager"
        case .companionPet: "companionPet"
        }
    }

    public var defaultTitle: String {
        switch self {
        case .main: "Orvlet"
        case .quickEntry: "Quick Entry"
        case .task: "Orvlet Task"
        case .resourceManager: "Resource Manager"
        case .companionPet: "Orvlet Companion"
        }
    }
}

public struct WindowFrame: Codable, Equatable, Sendable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    public static let defaultMain = WindowFrame(x: 120, y: 120, width: 1200, height: 800)

    public var isValid: Bool {
        x.isFinite && y.isFinite && width.isFinite && height.isFinite && width > 0 && height > 0
    }

    public var minX: Double { x }
    public var maxX: Double { x + width }
    public var minY: Double { y }
    public var maxY: Double { y + height }

    public func intersectionArea(with other: WindowFrame) -> Double {
        let overlapX = max(0, min(maxX, other.maxX) - max(minX, other.minX))
        let overlapY = max(0, min(maxY, other.maxY) - max(minY, other.minY))
        return overlapX * overlapY
    }

    /// Clamps a persisted window frame so it stays visible and usable across display changes and restarts.
    public func clamped(
        to visibleScreens: [WindowFrame],
        minWidth: Double = 680,
        minHeight: Double = 460,
        fallback: WindowFrame = .defaultMain
    ) -> WindowFrame {
        let base = isValid ? self : fallback
        let validScreens = visibleScreens.filter(\.isValid)
        guard !validScreens.isEmpty else {
            return WindowFrame(
                x: base.x.isFinite ? base.x : fallback.x,
                y: base.y.isFinite ? base.y : fallback.y,
                width: max(minWidth, base.width),
                height: max(minHeight, base.height)
            )
        }

        let chosenScreen = validScreens.max { lhs, rhs in
            base.intersectionArea(with: lhs) < base.intersectionArea(with: rhs)
        }
        let targetScreen: WindowFrame
        if let chosenScreen, base.intersectionArea(with: chosenScreen) > 0 {
            targetScreen = chosenScreen
        } else {
            targetScreen = validScreens[0]
        }

        let boundedMinWidth = min(minWidth, targetScreen.width)
        let boundedMinHeight = min(minHeight, targetScreen.height)
        let clampedWidth = min(max(base.width, boundedMinWidth), targetScreen.width)
        let clampedHeight = min(max(base.height, boundedMinHeight), targetScreen.height)

        let maxOriginX = targetScreen.x + targetScreen.width - clampedWidth
        let maxOriginY = targetScreen.y + targetScreen.height - clampedHeight
        let clampedX = min(max(base.x, targetScreen.x), maxOriginX)
        let clampedY = min(max(base.y, targetScreen.y), maxOriginY)
        return WindowFrame(x: clampedX, y: clampedY, width: clampedWidth, height: clampedHeight)
    }
}

public struct WindowDescriptor: Codable, Equatable, Sendable {
    public let windowId: String
    public let role: WindowRole
    public var workspaceKey: String?
    public var taskId: String?
    public var ownerWindowId: String?
    public var frame: WindowFrame?
    public var isFocused: Bool

    public init(
        windowId: String,
        role: WindowRole,
        workspaceKey: String? = nil,
        taskId: String? = nil,
        ownerWindowId: String? = nil,
        frame: WindowFrame? = nil,
        isFocused: Bool = false
    ) {
        self.windowId = windowId
        self.role = role
        self.workspaceKey = workspaceKey
        self.taskId = taskId
        self.ownerWindowId = ownerWindowId
        self.frame = frame
        self.isFocused = isFocused
    }
}

public enum WindowTabbingBehavior: String, Codable, Equatable, Sendable {
    case automatic
    case disallowed
}

public struct WindowTabbingConfiguration: Equatable, Sendable {
    public let tabbingIdentifier: String?
    public let tabbingMode: WindowTabbingBehavior
    /// Untabbed windows must never display an always-visible second tab strip.
    public let showsAlwaysVisibleTabBar: Bool

    public init(
        tabbingIdentifier: String?,
        tabbingMode: WindowTabbingBehavior,
        showsAlwaysVisibleTabBar: Bool = false
    ) {
        self.tabbingIdentifier = tabbingIdentifier
        self.tabbingMode = tabbingMode
        self.showsAlwaysVisibleTabBar = showsAlwaysVisibleTabBar
    }
}

/// MAC-15 policy: opt-in native macOS window tabbing applies exclusively to independent main windows.
public enum NativeWindowTabbingPolicy {
    public static let mainWindowTabbingIdentifier = "tools.orvlet.main-window"

    public static func configuration(
        for role: WindowRole,
        nativeWindowTabbingEnabled: Bool
    ) -> WindowTabbingConfiguration {
        guard role == .main else {
            return WindowTabbingConfiguration(
                tabbingIdentifier: nil,
                tabbingMode: .disallowed,
                showsAlwaysVisibleTabBar: false
            )
        }
        return WindowTabbingConfiguration(
            tabbingIdentifier: mainWindowTabbingIdentifier,
            tabbingMode: nativeWindowTabbingEnabled ? .automatic : .disallowed,
            showsAlwaysVisibleTabBar: false
        )
    }
}

/// MAC-14 strict role-scoped bridge admission: each auxiliary window role gets only the minimum
/// native bridge methods and events it needs, never main-window or app-wide privileges.
public enum WindowBridgePolicy {
    public static func allowedMethods(for role: WindowRole) -> Set<BridgeMethod> {
        switch role {
        case .main:
            return Set(BridgeMethod.allCases)
        case .task:
            return [
                .selectFile,
                .selectFiles,
                .saveFile,
                .openExternal,
                .openInFileManager,
                .openExternalFile,
                .quickLookFile,
                .shareLocalFile,
                .confirmHighRiskApproval,
                .performHaptic,
                .setTitleBarTheme,
                .syncThemeBackdrop,
                .getDesktopZoomLevel,
                .setDesktopZoomLevel,
                .setWindowTitle,
                .setRepresentedFilename,
                .closeWindow,
                .syncActiveTaskSession,
                .printPageToPdf,
                .printDocument,
                .voiceCapabilities,
                .browserGuestCreate,
                .browserGuestNavigate,
                .browserGuestDestroy,
                .notifyRendererReady,
            ]
        case .quickEntry:
            return [
                .closeWindow,
                .setTitleBarTheme,
                .syncThemeBackdrop,
                .performHaptic,
                .setWindowTitle,
                .voiceCapabilities,
                .notifyRendererReady,
            ]
        case .resourceManager:
            return [
                .closeWindow,
                .setTitleBarTheme,
                .syncThemeBackdrop,
                .setWindowTitle,
                .getDesktopZoomLevel,
                .setDesktopZoomLevel,
                .getSystemTelemetry,
                .performHaptic,
                .notifyRendererReady,
            ]
        case .companionPet:
            return [
                .closeWindow,
                .setTitleBarTheme,
                .syncThemeBackdrop,
                .performHaptic,
                .notifyRendererReady,
            ]
        }
    }

    public static func allowedEvents(for role: WindowRole) -> Set<BridgeEvent> {
        switch role {
        case .main:
            return Set(BridgeEvent.allCases)
        case .task:
            return [
                .desktopZoomLevelChanged,
                .closeActiveContextRequest,
                .windowFullscreenChanged,
                .filesDropped,
                .memoryPressure,
            ]
        case .quickEntry:
            return [
                .closeActiveContextRequest,
            ]
        case .resourceManager:
            return [
                .desktopZoomLevelChanged,
                .closeActiveContextRequest,
                .windowFullscreenChanged,
                .memoryPressure,
            ]
        case .companionPet:
            return [
                .closeActiveContextRequest,
            ]
        }
    }

    public static func isAllowed(method: BridgeMethod, for role: WindowRole) -> Bool {
        allowedMethods(for: role).contains(method)
    }

    public static func isAllowed(event: BridgeEvent, for role: WindowRole) -> Bool {
        allowedEvents(for: role).contains(event)
    }
}

public enum AuxiliaryWindowURLBuilder {
    public static func url(
        origin: LoopbackOrigin,
        role: WindowRole,
        taskId: String? = nil,
        windowId: String? = nil
    ) -> URL {
        var components = URLComponents(url: origin.url, resolvingAgainstBaseURL: false)!
        var items: [URLQueryItem] = [
            URLQueryItem(name: "windowRole", value: role.queryRoleValue),
        ]
        if let taskId, HandoffPolicy.isValidTaskID(taskId) {
            items.append(URLQueryItem(name: "taskId", value: taskId))
        }
        if let windowId, WindowRegistry.isValidWindowID(windowId) {
            items.append(URLQueryItem(name: "windowId", value: windowId))
        }
        components.queryItems = items
        return components.url!
    }
}

public struct WindowUnregisterOutcome: Equatable, Sendable {
    public let removedDescriptor: WindowDescriptor?
    /// Auxiliary windows (such as task pop-outs) whose owning main window closed and must be torn down.
    public let orphanedAuxiliaryWindowIds: [String]
    /// Shared auxiliary windows (Quick Entry, Resource Manager, Companion Pet) reassigned to the next main window.
    public let reassignedAuxiliaryWindowIds: [String]
    public let nextActiveMainWindowId: String?

    public init(
        removedDescriptor: WindowDescriptor?,
        orphanedAuxiliaryWindowIds: [String],
        reassignedAuxiliaryWindowIds: [String],
        nextActiveMainWindowId: String?
    ) {
        self.removedDescriptor = removedDescriptor
        self.orphanedAuxiliaryWindowIds = orphanedAuxiliaryWindowIds
        self.reassignedAuxiliaryWindowIds = reassignedAuxiliaryWindowIds
        self.nextActiveMainWindowId = nextActiveMainWindowId
    }
}

/// Single authoritative owner of open native window descriptors, focused-window routing,
/// aggregated Dock badge calculation, aggregated task-menu summaries, and display-safe restoration.
public struct WindowRegistry: Equatable, Sendable {
    public static let maxRestorableMainWindows = 16
    public static let maxWindowIDLength = 128
    public static let maxWorkspaceKeyLength = 4096

    private var descriptors: [String: WindowDescriptor] = [:]
    private var creationOrder: [String] = []
    private var focusHistory: [String] = []
    private var unreadCounts: [String: Int] = [:]
    private var taskSummaries: [String: WindowTaskMenuSummary] = [:]

    public init() {}

    public static func isValidWindowID(_ value: String) -> Bool {
        !value.isEmpty && value.trimmingCharacters(in: .whitespacesAndNewlines) == value
            && BridgeValue.isText(value, maxLength: maxWindowIDLength)
    }

    public static func isValidWorkspaceKey(_ value: String) -> Bool {
        !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && BridgeValue.isText(value, maxLength: maxWorkspaceKeyLength)
    }

    public var allDescriptors: [WindowDescriptor] {
        creationOrder.compactMap { descriptors[$0] }
    }

    public var mainDescriptors: [WindowDescriptor] {
        creationOrder.compactMap { id in
            guard let descriptor = descriptors[id], descriptor.role == .main else { return nil }
            return descriptor
        }
    }

    public var auxiliaryDescriptors: [WindowDescriptor] {
        creationOrder.compactMap { id in
            guard let descriptor = descriptors[id], descriptor.role.isAuxiliary else { return nil }
            return descriptor
        }
    }

    public func descriptor(for windowId: String) -> WindowDescriptor? {
        descriptors[windowId]
    }

    /// Focused/key main window -> most recently focused open main window -> first open main window -> nil.
    /// Auxiliary windows are never returned as the active main routing target.
    public var activeMainWindowId: String? {
        if let focusedMain = focusHistory.reversed().first(where: { descriptors[$0]?.role == .main }) {
            return focusedMain
        }
        return creationOrder.first(where: { descriptors[$0]?.role == .main })
    }

    public var aggregatedDockBadgeCount: Int {
        mainDescriptors.reduce(0) { partial, descriptor in
            partial + max(0, unreadCounts[descriptor.windowId] ?? 0)
        }
    }

    public var dockBadgeLabel: String? {
        let total = aggregatedDockBadgeCount
        return total > 0 ? "\(total)" : nil
    }

    public func unreadCount(for windowId: String) -> Int {
        guard descriptors[windowId]?.role == .main else { return 0 }
        return unreadCounts[windowId] ?? 0
    }

    /// Aggregates bounded per-window task summaries across all open main windows, active main window first.
    public var aggregatedTaskMenuSummary: WindowTaskMenuSummary {
        var orderedMainIds: [String] = []
        if let active = activeMainWindowId {
            orderedMainIds.append(active)
        }
        for id in focusHistory.reversed() where descriptors[id]?.role == .main && !orderedMainIds.contains(id) {
            orderedMainIds.append(id)
        }
        for id in creationOrder where descriptors[id]?.role == .main && !orderedMainIds.contains(id) {
            orderedMainIds.append(id)
        }

        func merge(_ keyPath: KeyPath<WindowTaskMenuSummary, [TaskMenuEntry]>) -> [TaskMenuEntry] {
            var seen = Set<String>()
            var result: [TaskMenuEntry] = []
            for id in orderedMainIds {
                guard let summary = taskSummaries[id] else { continue }
                for entry in summary[keyPath: keyPath] {
                    guard result.count < WindowTaskMenuSummary.maxEntriesPerSection else { return result }
                    if seen.insert(entry.taskId).inserted {
                        result.append(entry)
                    }
                }
            }
            return result
        }

        return WindowTaskMenuSummary(
            waiting: merge(\.waiting),
            running: merge(\.running),
            unread: merge(\.unread),
            recent: merge(\.recent)
        )
    }

    @discardableResult
    public mutating func register(_ descriptor: WindowDescriptor) -> Bool {
        guard Self.isValidWindowID(descriptor.windowId) else { return false }
        if descriptors[descriptor.windowId] == nil {
            creationOrder.append(descriptor.windowId)
        }
        descriptors[descriptor.windowId] = descriptor
        if descriptor.isFocused {
            markFocused(descriptor.windowId)
        }
        return true
    }

    public mutating func markFocused(_ windowId: String) {
        guard descriptors[windowId] != nil else { return }
        for id in descriptors.keys {
            descriptors[id]?.isFocused = (id == windowId)
        }
        focusHistory.removeAll { $0 == windowId }
        focusHistory.append(windowId)
    }

    public mutating func updateFrame(_ frame: WindowFrame, for windowId: String) {
        guard frame.isValid, descriptors[windowId] != nil else { return }
        descriptors[windowId]?.frame = frame
    }

    public mutating func updateWorkspaceKey(_ workspaceKey: String?, for windowId: String) {
        guard descriptors[windowId]?.role == .main else { return }
        if let workspaceKey {
            guard Self.isValidWorkspaceKey(workspaceKey) else { return }
            descriptors[windowId]?.workspaceKey = workspaceKey
        } else {
            descriptors[windowId]?.workspaceKey = nil
        }
    }

    /// Updates unread badge contribution for a main window. Auxiliary windows cannot mutate Dock badges.
    @discardableResult
    public mutating func updateUnreadCount(_ count: Int, for windowId: String) -> Int {
        guard descriptors[windowId]?.role == .main else { return aggregatedDockBadgeCount }
        unreadCounts[windowId] = max(0, count)
        return aggregatedDockBadgeCount
    }

    public mutating func updateTaskMenuSummary(_ summary: WindowTaskMenuSummary, for windowId: String) {
        guard descriptors[windowId]?.role == .main, summary.isValid else { return }
        taskSummaries[windowId] = summary
    }

    /// Removes one window and only its badge, task summary, and focus records.
    /// When a main window closes, task pop-outs bound to its Host are marked orphaned for teardown,
    /// while remaining main windows' state stays untouched.
    @discardableResult
    public mutating func unregister(_ windowId: String) -> WindowUnregisterOutcome {
        guard let removed = descriptors.removeValue(forKey: windowId) else {
            return WindowUnregisterOutcome(
                removedDescriptor: nil,
                orphanedAuxiliaryWindowIds: [],
                reassignedAuxiliaryWindowIds: [],
                nextActiveMainWindowId: activeMainWindowId
            )
        }
        creationOrder.removeAll { $0 == windowId }
        focusHistory.removeAll { $0 == windowId }
        unreadCounts.removeValue(forKey: windowId)
        taskSummaries.removeValue(forKey: windowId)

        let nextMain = activeMainWindowId
        var orphaned: [String] = []
        var reassigned: [String] = []

        if removed.role == .main {
            for id in creationOrder {
                guard let aux = descriptors[id], aux.role.isAuxiliary, aux.ownerWindowId == windowId else {
                    continue
                }
                if aux.role == .task || nextMain == nil {
                    orphaned.append(id)
                } else {
                    descriptors[id]?.ownerWindowId = nextMain
                    reassigned.append(id)
                }
            }
        }

        return WindowUnregisterOutcome(
            removedDescriptor: removed,
            orphanedAuxiliaryWindowIds: orphaned,
            reassignedAuxiliaryWindowIds: reassigned,
            nextActiveMainWindowId: nextMain
        )
    }

    public func restorationSnapshot() -> WindowRestorationSnapshot {
        let mainWindows = mainDescriptors.prefix(Self.maxRestorableMainWindows).map { descriptor in
            RestorableMainWindowRecord(
                windowId: descriptor.windowId,
                workspaceKey: descriptor.workspaceKey,
                frame: descriptor.frame
            )
        }
        return WindowRestorationSnapshot(
            schemaVersion: WindowRestorationSnapshot.currentSchemaVersion,
            activeMainWindowId: activeMainWindowId,
            mainWindows: mainWindows
        )
    }

    public static func restoredMainDescriptors(
        from snapshot: WindowRestorationSnapshot,
        visibleScreens: [WindowFrame],
        defaultFrame: WindowFrame = .defaultMain
    ) -> [WindowDescriptor] {
        var seen = Set<String>()
        var descriptors: [WindowDescriptor] = []
        for record in snapshot.mainWindows.prefix(maxRestorableMainWindows) {
            guard isValidWindowID(record.windowId), seen.insert(record.windowId).inserted else { continue }
            let workspaceKey = record.workspaceKey.flatMap { isValidWorkspaceKey($0) ? $0 : nil }
            let rawFrame = record.frame ?? defaultFrame
            let clamped = rawFrame.clamped(to: visibleScreens, fallback: defaultFrame)
            descriptors.append(WindowDescriptor(
                windowId: record.windowId,
                role: .main,
                workspaceKey: workspaceKey,
                taskId: nil,
                ownerWindowId: nil,
                frame: clamped,
                isFocused: record.windowId == snapshot.activeMainWindowId
            ))
        }
        return descriptors
    }
}

public struct RestorableMainWindowRecord: Codable, Equatable, Sendable {
    public let windowId: String
    public let workspaceKey: String?
    public let frame: WindowFrame?

    public init(windowId: String, workspaceKey: String?, frame: WindowFrame?) {
        self.windowId = windowId
        self.workspaceKey = workspaceKey
        self.frame = frame
    }
}

public struct WindowRestorationSnapshot: Codable, Equatable, Sendable {
    public static let currentSchemaVersion = 1

    public let schemaVersion: Int
    public let activeMainWindowId: String?
    public let mainWindows: [RestorableMainWindowRecord]

    public init(
        schemaVersion: Int = WindowRestorationSnapshot.currentSchemaVersion,
        activeMainWindowId: String?,
        mainWindows: [RestorableMainWindowRecord]
    ) {
        self.schemaVersion = schemaVersion
        self.activeMainWindowId = activeMainWindowId
        self.mainWindows = mainWindows
    }
}

public enum WindowRestorationStore {
    public static let defaultFileName = "orvlet-mac-windows.json"

    public static func defaultURL(storageRoot: URL) -> URL {
        storageRoot.appending(path: defaultFileName, directoryHint: .notDirectory)
    }

    public static func load(from url: URL, fileManager: FileManager = .default) -> WindowRestorationSnapshot? {
        guard fileManager.fileExists(atPath: url.path),
              let data = try? Data(contentsOf: url),
              let snapshot = try? JSONDecoder().decode(WindowRestorationSnapshot.self, from: data),
              snapshot.schemaVersion == WindowRestorationSnapshot.currentSchemaVersion else {
            return nil
        }
        return snapshot
    }

    public static func save(
        _ snapshot: WindowRestorationSnapshot,
        to url: URL,
        fileManager: FileManager = .default
    ) throws {
        let directory = url.deletingLastPathComponent()
        try fileManager.createDirectory(
            at: directory,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(snapshot)
        let temporary = directory.appending(path: ".\(url.lastPathComponent).\(UUID().uuidString).tmp")
        guard fileManager.createFile(
            atPath: temporary.path,
            contents: data,
            attributes: [.posixPermissions: 0o600]
        ) else {
            throw CocoaError(.fileWriteUnknown)
        }
        do {
            _ = try fileManager.replaceItemAt(url, withItemAt: temporary)
            try? fileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        } catch {
            try? fileManager.removeItem(at: temporary)
            throw error
        }
    }
}

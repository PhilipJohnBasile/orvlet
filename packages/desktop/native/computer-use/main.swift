// Orvlet Computer Use helper.
//
// A small native process that the Orvlet desktop main process spawns and owns. It reads the
// Accessibility tree of an app's focused window, captures that window with ScreenCaptureKit and
// performs mouse and keyboard input with CGEvent, one request at a time. It keeps no state beyond
// the latest element snapshot per app and exits when its stdin closes.
//
// It performs no approval of its own: the Orvlet agent runtime asks the user before any action
// reaches this process. See specs/computer-use.md.
//
// Usage: orvlet-computer-use   (requests on stdin, responses on stdout, one JSON per line)

import AppKit
import ApplicationServices
import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// MARK: - Output

let outputLock = NSLock()

func writeLine(_ line: String) {
    outputLock.lock()
    defer { outputLock.unlock() }
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
}

func logDiagnostic(_ message: String) {
    FileHandle.standardError.write(Data("[computer-use] \(message)\n".utf8))
}

// BEGIN PURE REQUEST PHASE OBSERVER
enum RequestDiagnosticPhase: String {
    case request, window, content, image, jpeg, tree
}

struct RequestPhaseObserver {
    let requestID: Int
    let started: UInt64
    let now: () -> UInt64
    let sink: (String) throws -> Void

    init(requestID: Int, now: @escaping () -> UInt64 = { DispatchTime.now().uptimeNanoseconds },
         sink: @escaping (String) throws -> Void) {
        self.requestID = requestID
        self.now = now
        self.started = now()
        self.sink = sink
    }

    func emit(_ phase: RequestDiagnosticPhase, begin: Bool) {
        let current = now()
        let milliseconds = current >= started ? (current - started) / 1_000_000 : 0
        let line = "[computer-use] phase request=\(requestID) stage=\(phase.rawValue) boundary=\(begin ? "begin" : "end") elapsedMs=\(milliseconds)\n"
        try? sink(line)
    }
}
// END PURE REQUEST PHASE OBSERVER

// MARK: - Snapshot state

struct AppSnapshot {
    let id: Int
    let pid: pid_t
    let elements: [AXUIElement]
    var mapping: CoordinateMapping
    /// The exact window this state was read from (row 2467); nil when the window server did not report it.
    var window: WindowIdentity? = nil
}

/// The window element a mapping was taken from and its accessibility origin at that moment, so a
/// teach-mode region in window coordinates can follow the window when it moves (Teach mode).
struct MappedWindow {
    let element: AXUIElement
    let originX: Double
    let originY: Double
}

final class HelperState: @unchecked Sendable {
    var nextSnapshotId = 1
    var snapshots: [pid_t: AppSnapshot] = [:]
    /// Latest mapping per app, also set by a screenshot without an element snapshot.
    var mappings: [pid_t: CoordinateMapping] = [:]
    /// Window of the latest mapping, when Accessibility could read its frame.
    var mappedWindows: [pid_t: MappedWindow] = [:]
    /// Demonstration input exists only while the user has started a recording in Orvlet.
    var demonstrationInputMonitor: Any?
    var demonstrationInputEvents: [DemonstrationInputEvent] = []
    var demonstrationInputDropped = 0
    var demonstrationHostBundleIds: Set<String> = []
    var demonstrationHostProcessIds: Set<pid_t> = []
    var demonstrationLastTextAt: Double?
    var demonstrationLastScroll: (direction: String, at: Double)?
}

let state = HelperState()

// MARK: - Permissions

func currentPermissions() -> PermissionsResult {
    PermissionsResult(accessibility: AXIsProcessTrusted(), screenRecording: CGPreflightScreenCaptureAccess())
}

func requireAccessibility() throws {
    if !AXIsProcessTrusted() { throw HelperError.accessibilityMissing }
}

private let demonstrationProtectedBundleIds: Set<String> = [
    "com.apple.keychainaccess",
    "com.apple.securityagent",
    "com.apple.loginwindow",
    "com.apple.passwords",
    "com.apple.screentimeagent",
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.bitwarden.desktop",
]

private let demonstrationBrowserBundleIds: Set<String> = [
    "com.apple.safari", "com.apple.safaritechnologypreview", "com.google.chrome", "com.google.chrome.beta",
    "com.google.chrome.dev", "com.google.chrome.canary", "org.chromium.chromium", "company.thebrowser.browser",
    "com.microsoft.edgemac", "com.microsoft.edgemac.beta", "com.microsoft.edgemac.dev", "com.brave.browser",
    "com.operasoftware.opera", "com.vivaldi.vivaldi", "org.mozilla.firefox", "org.mozilla.firefoxdeveloperedition",
    "org.mozilla.nightly", "com.kagi.kagimacos", "app.zen-browser.zen", "com.duckduckgo.macos.browser",
    "com.sigmaos.sigmaos.macos",
]

private let demonstrationProtectedAppNames: Set<String> = ["keychain access", "passwords", "securityagent", "loginwindow", "screen time", "1password", "bitwarden"]

private func isDemonstrationProtectedApp(_ app: NSRunningApplication) -> Bool {
    if let bundleId = app.bundleIdentifier?.lowercased(), demonstrationProtectedBundleIds.contains(bundleId) { return true }
    let name = (app.localizedName ?? "").lowercased().replacingOccurrences(of: ".app", with: "")
    return demonstrationProtectedAppNames.contains(name)
}

private func isDemonstrationBrowser(_ app: NSRunningApplication) -> Bool {
    if let bundleId = app.bundleIdentifier?.lowercased(), demonstrationBrowserBundleIds.contains(bundleId) { return true }
    return ["safari", "google chrome", "chromium", "arc", "microsoft edge", "brave browser", "opera", "vivaldi", "firefox", "orion", "zen", "duckduckgo", "sigmaos"]
        .contains((app.localizedName ?? "").lowercased())
}

private func isDemonstrationPrivateWindow(_ title: String) -> Bool {
    let lower = title.lowercased()
    return ["private browsing", "private window", "incognito", "inprivate", "— private", "(private)"].contains(where: lower.contains)
}

private func demonstrationFocusedElementIsSecure(_ app: NSRunningApplication) -> Bool? {
    guard AXIsProcessTrusted() else { return nil }
    let application = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(application, 0.3)
    guard let focused = axAttribute(application, kAXFocusedUIElementAttribute as String),
          CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
    let element = focused as! AXUIElement
    let role = axString(element, kAXRoleAttribute as String)
    let subrole = axString(element, kAXSubroleAttribute as String)
    return role == "AXSecureTextField" || role == "AXPasswordField" || subrole == "AXSecureTextField" || subrole == "AXPasswordField"
}

private func demonstrationElementAtPointIsSecure(pid: pid_t, x: Double, y: Double) -> Bool? {
    guard AXIsProcessTrusted() else { return nil }
    let application = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(application, 0.3)
    var element: AXUIElement?
    let result = AXUIElementCopyElementAtPosition(application, Float(x), Float(y), &element)
    guard result == .success, let element else { return nil }
    let role = axString(element, kAXRoleAttribute as String)
    let subrole = axString(element, kAXSubroleAttribute as String)
    return role == "AXSecureTextField" || role == "AXPasswordField" || subrole == "AXSecureTextField" || subrole == "AXPasswordField"
}

private func demonstrationModifiers(_ flags: NSEvent.ModifierFlags) -> [String] {
    let relevant = flags.intersection(.deviceIndependentFlagsMask)
    return [
        (NSEvent.ModifierFlags.command, "Command"),
        (NSEvent.ModifierFlags.control, "Control"),
        (NSEvent.ModifierFlags.option, "Option"),
        (NSEvent.ModifierFlags.shift, "Shift"),
    ].compactMap { relevant.contains($0.0) ? $0.1 : nil }
}

private func appendDemonstrationInputEvent(_ event: DemonstrationInputEvent) {
    guard state.demonstrationInputMonitor != nil else { return }
    if state.demonstrationInputEvents.count >= 512 {
        state.demonstrationInputDropped = min(1_000_000, state.demonstrationInputDropped + 1)
        return
    }
    state.demonstrationInputEvents.append(event)
}

private func observeDemonstrationInput(_ event: NSEvent) {
    guard state.demonstrationInputMonitor != nil,
          CGPreflightScreenCaptureAccess(),
          let app = NSWorkspace.shared.frontmostApplication,
          !app.isTerminated,
          !isDemonstrationProtectedApp(app) else { return }
    let pid = app.processIdentifier
    let bundleId = app.bundleIdentifier?.lowercased()
    if state.demonstrationHostProcessIds.contains(pid) || (bundleId.map(state.demonstrationHostBundleIds.contains) ?? false) { return }

    let pointEvents: Set<NSEvent.EventType> = [.leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel]
    let point = pointEvents.contains(event.type) ? event.cgEvent?.location : nil
    let visibleWindows = windowServerWindows()[Int(pid)]?.filter(\.onScreen) ?? []
    let selectedWindow: WindowInfo?
    if let point {
        selectedWindow = visibleWindows.first { demonstrationWindowPoint(screenX: point.x, screenY: point.y, frame: $0.frame) != nil }
    } else {
        // Window-server order is front-to-back. Keyboard input belongs to the frontmost window,
        // regardless of where the pointer happened to be when the key was pressed.
        selectedWindow = visibleWindows.first
    }
    guard let selectedWindow else { return }
    if isDemonstrationBrowser(app) {
        guard let title = selectedWindow.title, !isDemonstrationPrivateWindow(title) else { return }
    }
    let appName = app.localizedName ?? "pid \(pid)"
    let title = selectedWindow.title
    let timestamp = Date().timeIntervalSince1970 * 1000

    switch event.type {
    case .leftMouseDown, .rightMouseDown, .otherMouseDown:
        guard let point,
              demonstrationElementAtPointIsSecure(pid: pid, x: point.x, y: point.y) == false,
              let position = demonstrationWindowPoint(screenX: point.x, screenY: point.y, frame: selectedWindow.frame) else { return }
        let button: String
        switch event.type {
        case .leftMouseDown: button = "left"
        case .rightMouseDown: button = "right"
        default:
            guard event.buttonNumber == 2 else { return }
            button = "middle"
        }
        state.demonstrationLastTextAt = nil
        state.demonstrationLastScroll = nil
        appendDemonstrationInputEvent(DemonstrationInputEvent(
            at: timestamp, app: appName, bundleId: bundleId, windowTitle: title, kind: .click,
            button: button, key: nil, modifiers: nil, direction: nil, x: position.x, y: position.y
        ))
    case .keyDown:
        let printable = event.characters?.unicodeScalars.contains { !CharacterSet.controlCharacters.contains($0) } ?? false
        let disposition = demonstrationKeyDisposition(
            keyCode: event.keyCode,
            modifiers: demonstrationModifiers(event.modifierFlags),
            hasPrintableCharacters: printable,
            secureField: demonstrationFocusedElementIsSecure(app)
        )
        switch disposition {
        case .skip:
            return
        case .textEntry:
            let prior = state.demonstrationLastTextAt
            state.demonstrationLastTextAt = timestamp
            guard prior.map({ timestamp - $0 >= 1_000 }) ?? true else { return }
            state.demonstrationLastScroll = nil
            appendDemonstrationInputEvent(DemonstrationInputEvent(
                at: timestamp, app: appName, bundleId: bundleId, windowTitle: title, kind: .textEntry,
                button: nil, key: nil, modifiers: nil, direction: nil, x: nil, y: nil
            ))
        case .key(let key, let modifiers):
            state.demonstrationLastTextAt = nil
            state.demonstrationLastScroll = nil
            appendDemonstrationInputEvent(DemonstrationInputEvent(
                at: timestamp, app: appName, bundleId: bundleId, windowTitle: title, kind: .key,
                button: nil, key: key, modifiers: modifiers, direction: nil, x: nil, y: nil
            ))
        }
    case .scrollWheel:
        guard let point,
              demonstrationElementAtPointIsSecure(pid: pid, x: point.x, y: point.y) == false,
              let position = demonstrationWindowPoint(screenX: point.x, screenY: point.y, frame: selectedWindow.frame) else { return }
        let delta = event.scrollingDeltaY
        guard delta != 0 else { return }
        let direction = delta > 0 ? "up" : "down"
        let prior = state.demonstrationLastScroll
        state.demonstrationLastScroll = (direction, timestamp)
        guard prior.map({ $0.direction != direction || timestamp - $0.at >= 700 }) ?? true else { return }
        state.demonstrationLastTextAt = nil
        appendDemonstrationInputEvent(DemonstrationInputEvent(
            at: timestamp, app: appName, bundleId: bundleId, windowTitle: title, kind: .scroll,
            button: nil, key: nil, modifiers: nil, direction: direction, x: position.x, y: position.y
        ))
    default:
        return
    }
}

private func startDemonstrationInputCapture(_ params: DemonstrationInputCaptureStartParams) throws -> [String: Bool] {
    guard CGPreflightListenEventAccess() else {
        throw HelperError(code: "input_monitoring_permission_missing", message: "Orvlet does not have Input Monitoring permission. Grant it in System Settings > Privacy & Security > Input Monitoring; Orvlet never requests it automatically.")
    }
    guard AXIsProcessTrusted() else { throw HelperError.accessibilityMissing }
    guard (params.hostBundleIds?.count ?? 0) <= 128, (params.hostProcessIds?.count ?? 0) <= 128 else {
        throw HelperError.invalidRequest("Too many Orvlet process identifiers were supplied for demonstration capture.")
    }
    guard onMain({ state.demonstrationInputMonitor == nil }) else {
        throw HelperError(code: "manual_input_capture_already_started", message: "Manual demonstration action capture is already running.")
    }
    let bundleIds = Set((params.hostBundleIds ?? []).compactMap { value -> String? in
        let normalized = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return normalized.isEmpty || normalized.count > 256 ? nil : normalized
    })
    let processIds = Set((params.hostProcessIds ?? []).compactMap { $0 > 0 && $0 <= Int(Int32.max) ? pid_t($0) : nil })
    let monitor = onMain {
        NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .scrollWheel]) { event in
            observeDemonstrationInput(event)
        }
    }
    guard let monitor else {
        throw HelperError(code: "input_monitoring_unavailable", message: "The helper could not start manual action observation.")
    }
    onMain {
        if let previous = state.demonstrationInputMonitor { NSEvent.removeMonitor(previous) }
        state.demonstrationInputMonitor = monitor
        state.demonstrationInputEvents.removeAll(keepingCapacity: true)
        state.demonstrationInputDropped = 0
        state.demonstrationHostBundleIds = bundleIds
        state.demonstrationHostProcessIds = processIds
        state.demonstrationLastTextAt = nil
        state.demonstrationLastScroll = nil
    }
    return ["started": true]
}

private func drainDemonstrationInputCapture() throws -> DemonstrationInputEventBatch {
    guard onMain({ state.demonstrationInputMonitor != nil }) else {
        throw HelperError(code: "manual_input_capture_not_started", message: "Manual demonstration action capture is not running.")
    }
    return onMain {
        let batch = DemonstrationInputEventBatch(events: state.demonstrationInputEvents, dropped: state.demonstrationInputDropped)
        state.demonstrationInputEvents.removeAll(keepingCapacity: true)
        state.demonstrationInputDropped = 0
        return batch
    }
}

private func stopDemonstrationInputCapture(discard: Bool) -> DemonstrationInputEventBatch {
    onMain {
        if let monitor = state.demonstrationInputMonitor { NSEvent.removeMonitor(monitor) }
        state.demonstrationInputMonitor = nil
        let batch = DemonstrationInputEventBatch(
            events: discard ? [] : state.demonstrationInputEvents,
            dropped: discard ? 0 : state.demonstrationInputDropped
        )
        state.demonstrationInputEvents.removeAll(keepingCapacity: true)
        state.demonstrationInputDropped = 0
        state.demonstrationHostBundleIds.removeAll(keepingCapacity: true)
        state.demonstrationHostProcessIds.removeAll(keepingCapacity: true)
        state.demonstrationLastTextAt = nil
        state.demonstrationLastScroll = nil
        return batch
    }
}

// MARK: - Apps

func runningAppCandidates() -> [(AppCandidate, NSRunningApplication)] {
    NSWorkspace.shared.runningApplications.compactMap { app in
        guard !app.isTerminated, app.processIdentifier > 0 else { return nil }
        let name = app.localizedName ?? app.bundleURL?.deletingPathExtension().lastPathComponent ?? "pid \(app.processIdentifier)"
        return (AppCandidate(name: name, bundleId: app.bundleIdentifier, pid: Int(app.processIdentifier), regular: app.activationPolicy == .regular), app)
    }
}

func resolveRunningApp(_ query: String) throws -> NSRunningApplication {
    let candidates = runningAppCandidates()
    guard let match = matchApp(query, in: candidates.map(\.0)),
          let app = candidates.first(where: { $0.0.pid == match.pid })?.1 else {
        throw HelperError.appNotFound(query)
    }
    return app
}

/// Runs AppKit work on the main thread, which runs the run loop; requests run on other threads.
func onMain<T>(_ body: () -> T) -> T {
    if Thread.isMainThread { return body() }
    return DispatchQueue.main.sync(execute: body)
}

/// Connected displays in global top-left coordinates (the space of CGWindow bounds).
func currentDisplays() -> [DisplayInfo] {
    onMain {
        let screens = NSScreen.screens
        guard let primary = screens.first else { return [] }
        let mainHeight = Double(primary.frame.height)
        return screens.compactMap { screen -> DisplayInfo? in
            guard let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else { return nil }
            let frame = screen.frame
            let visible = screen.visibleFrame
            let displayId = number.intValue
            return DisplayInfo(
                displayId: displayId,
                name: screen.localizedName,
                frame: globalTopLeftFrame(cocoaX: frame.origin.x, cocoaY: frame.origin.y, width: frame.width, height: frame.height, mainDisplayHeight: mainHeight),
                visibleFrame: globalTopLeftFrame(cocoaX: visible.origin.x, cocoaY: visible.origin.y, width: visible.width, height: visible.height, mainDisplayHeight: mainHeight),
                scale: Double(screen.backingScaleFactor),
                main: CGDirectDisplayID(displayId) == CGMainDisplayID()
            )
        }
    }
}

/// On-screen windows by owner pid, from the window server. Needs no permission; titles are only
/// present when Screen Recording is granted.
func windowServerWindows() -> [Int: [WindowInfo]] {
    guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return [:]
    }
    var byPid: [Int: [WindowInfo]] = [:]
    let displays = currentDisplays()
    for entry in list {
        guard let pid = entry[kCGWindowOwnerPID as String] as? Int,
              let layer = entry[kCGWindowLayer as String] as? Int, layer == 0,
              let number = entry[kCGWindowNumber as String] as? Int,
              let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
              bounds.width >= 40, bounds.height >= 40 else { continue }
        let title = (entry[kCGWindowName as String] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let ownerName = entry[kCGWindowOwnerName as String] as? String
        if isPrivacyIndicatorWindow(title: title, ownerName: ownerName, ownerBundleId: nil, layer: layer) { continue }
        let onScreen = (entry[kCGWindowIsOnscreen as String] as? Bool) ?? false
        let frame = Rect(x: bounds.origin.x, y: bounds.origin.y, width: bounds.width, height: bounds.height)
        byPid[pid, default: []].append(WindowInfo(
            windowId: number,
            title: title,
            frame: frame,
            onScreen: onScreen,
            displayId: displayContaining(frame, in: displays)?.displayId
        ))
    }
    return byPid
}

func appInfo(_ app: NSRunningApplication, windows: [Int: [WindowInfo]]? = nil) -> AppInfo {
    let allWindows = windows ?? windowServerWindows()
    let pid = Int(app.processIdentifier)
    return AppInfo(
        name: app.localizedName ?? "pid \(pid)",
        bundleId: app.bundleIdentifier,
        pid: pid,
        active: app.isActive,
        hidden: app.isHidden,
        windows: allWindows[pid] ?? []
    )
}

func listApps() -> ListAppsResult {
    let windows = windowServerWindows()
    let apps = runningAppCandidates()
        .filter { $0.0.regular }
        .map { appInfo($0.1, windows: windows) }
        .sorted { lhs, rhs in
            if lhs.active != rhs.active { return lhs.active }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }
    return ListAppsResult(apps: apps)
}

/// Hides every other regular app that is not already hidden (specs/computer-use.md, row 1885). Returns only
/// the apps that are hidden afterwards because of this call, so an app the user had hidden is never
/// unhidden later. `NSRunningApplication.hide()` sends the request and often reports false while the app
/// does hide, so the result is read from `isHidden` after a short wait (the main run loop delivers it).
func hideOtherApps(_ params: HideOtherAppsParams) async -> HideOtherAppsResult {
    let keep = Set(params.keepPids.map { pid_t($0) })
    let candidates = NSWorkspace.shared.runningApplications.filter {
        $0.activationPolicy == .regular && !$0.isTerminated && !$0.isHidden && !keep.contains($0.processIdentifier)
    }
    // The request goes out from the main thread, whose run loop also delivers the app's answer.
    await MainActor.run { for app in candidates { _ = app.hide() } }
    await waitUntil { candidates.allSatisfy { $0.isTerminated || $0.isHidden } }
    return HideOtherAppsResult(hiddenPids: candidates.filter { $0.isHidden && !$0.isTerminated }.map { Int($0.processIdentifier) })
}

/// Unhides the given processes if they are still running and hidden. Does not activate them.
func unhideApps(_ params: UnhideAppsParams) async -> UnhideAppsResult {
    let wanted = Set(params.pids.map { pid_t($0) })
    let targets = NSWorkspace.shared.runningApplications.filter { wanted.contains($0.processIdentifier) && !$0.isTerminated && $0.isHidden }
    await MainActor.run { for app in targets { _ = app.unhide() } }
    await waitUntil { targets.allSatisfy { $0.isTerminated || !$0.isHidden } }
    return UnhideAppsResult(unhiddenPids: targets.filter { !$0.isHidden && !$0.isTerminated }.map { Int($0.processIdentifier) })
}

/// Polls `condition` every 50 ms for at most 1.5 s.
func waitUntil(_ condition: () -> Bool) async {
    for _ in 0..<30 {
        if condition() { return }
        try? await Task.sleep(nanoseconds: 50_000_000)
    }
}

func findApplicationURL(_ query: String) -> URL? {
    if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: query) { return url }
    var name = query
    if name.lowercased().hasSuffix(".app") { name = String(name.dropLast(4)) }
    let fileManager = FileManager.default
    let roots = [
        "/Applications", "/System/Applications", "/System/Applications/Utilities",
        "/Applications/Utilities", (NSHomeDirectory() as NSString).appendingPathComponent("Applications"),
    ]
    for root in roots {
        let candidate = URL(fileURLWithPath: root).appendingPathComponent("\(name).app")
        if fileManager.fileExists(atPath: candidate.path) { return candidate }
        // Case-insensitive match within the directory.
        if let entries = try? fileManager.contentsOfDirectory(atPath: root),
           let entry = entries.first(where: { $0.caseInsensitiveCompare("\(name).app") == .orderedSame }) {
            return URL(fileURLWithPath: root).appendingPathComponent(entry)
        }
    }
    return nil
}

/// Identifies the app an action would target without acting on it, so the owner can apply its
/// safety policy first.
func resolveApp(_ query: String) throws -> ResolveAppResult {
    if let running = try? resolveRunningApp(query) {
        return ResolveAppResult(name: running.localizedName ?? query, bundleId: running.bundleIdentifier, pid: Int(running.processIdentifier), running: true)
    }
    guard let url = findApplicationURL(query) else { throw HelperError.appNotFound(query) }
    let bundle = Bundle(url: url)
    let name = (bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
        ?? (bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String)
        ?? url.deletingPathExtension().lastPathComponent
    return ResolveAppResult(name: name, bundleId: bundle?.bundleIdentifier, pid: nil, running: false)
}

func openApp(_ query: String) async throws -> AppInfo {
    if let running = try? resolveRunningApp(query) {
        activate(running)
        try await Task.sleep(nanoseconds: 300_000_000)
        return appInfo(running)
    }
    guard let url = findApplicationURL(query) else {
        throw HelperError(code: "app_not_installed", message: "No installed app matches '\(query)'.")
    }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = true
    let launched: NSRunningApplication
    do {
        launched = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
    } catch {
        throw HelperError(code: "open_failed", message: "Could not open '\(query)': \(error.localizedDescription)")
    }
    // Wait for the app to finish launching and show a window, up to 10 seconds.
    for _ in 0..<50 {
        if launched.isFinishedLaunching, (windowServerWindows()[Int(launched.processIdentifier)] ?? []).contains(where: \.onScreen) {
            break
        }
        try await Task.sleep(nanoseconds: 200_000_000)
    }
    activate(launched)
    return appInfo(launched)
}

func activate(_ app: NSRunningApplication) {
    if app.isHidden { app.unhide() }
    app.activate(options: [.activateAllWindows])
}

// MARK: - Accessibility

func axAttribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    return result == .success ? value : nil
}

func axString(_ element: AXUIElement, _ name: String) -> String? {
    guard let value = axAttribute(element, name) else { return nil }
    if let text = value as? String { return text }
    if let number = value as? NSNumber { return number.stringValue }
    if CFGetTypeID(value) == CFAttributedStringGetTypeID() {
        return (value as! NSAttributedString).string
    }
    return nil
}

func axBool(_ element: AXUIElement, _ name: String) -> Bool? {
    (axAttribute(element, name) as? NSNumber)?.boolValue
}

func axFrame(_ element: AXUIElement) -> Rect? {
    guard let positionValue = axAttribute(element, kAXPositionAttribute as String),
          let sizeValue = axAttribute(element, kAXSizeAttribute as String),
          CFGetTypeID(positionValue) == AXValueGetTypeID(), CFGetTypeID(sizeValue) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    var size = CGSize.zero
    AXValueGetValue(positionValue as! AXValue, .cgPoint, &point)
    AXValueGetValue(sizeValue as! AXValue, .cgSize, &size)
    return Rect(x: point.x, y: point.y, width: size.width, height: size.height)
}

func axChildren(_ element: AXUIElement) -> [AXUIElement] {
    (axAttribute(element, kAXChildrenAttribute as String) as? [AXUIElement]) ?? []
}

func axActions(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success, let list = names as? [String] else { return [] }
    return list
}

func targetWindow(for app: NSRunningApplication) -> AXUIElement? {
    targetWindowReporting(for: app).window
}

/// The focused window, else the main window, else the first window, and whether the app left the
/// question unanswered (its main thread is busy or frozen), which is not the same as having no
/// window. The first unanswered read ends the search: further reads would queue behind it.
func targetWindowReporting(for app: NSRunningApplication) -> (window: AXUIElement?, unanswered: Bool) {
    let appElement = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(appElement, 1.5)
    for name in [kAXFocusedWindowAttribute as String, kAXMainWindowAttribute as String] {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(appElement, name as CFString, &value)
        if result == .cannotComplete { return (nil, true) }
        if result == .success, let value, CFGetTypeID(value) == AXUIElementGetTypeID() { return ((value as! AXUIElement), false) }
    }
    var windows: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windows)
    if result == .cannotComplete { return (nil, true) }
    return (result == .success ? (windows as? [AXUIElement])?.first : nil, false)
}

/// The window-server identity of an Accessibility window, when both sources agree on its frame.
/// Needs no permission (titles are present only with Screen Recording).
func windowIdentity(of app: NSRunningApplication, window: AXUIElement, frame: Rect?) -> WindowIdentity? {
    guard let frame else { return nil }
    let title = axString(window, kAXTitleAttribute as String)
    // A window shown a moment ago may not be in the WindowServer list yet; retry briefly, bounded.
    for attempt in 0..<4 {
        let candidates = windowServerWindows()[Int(app.processIdentifier)] ?? []
        if let match = matchingWindowInfo(candidates, frame: frame, title: title) {
            return WindowIdentity(pid: app.processIdentifier, windowNumber: match.windowId,
              title: match.title ?? title, frame: match.frame)
        }
        if attempt < 3 { usleep(50_000) }
    }
    return nil
}

/// Fails unless the window the snapshot was approved from is still the same window of the same
/// process at the same frame (row 2467). Called immediately before every background input.
func verifyApprovedWindow(_ app: NSRunningApplication, snapshot: AppSnapshot) throws {
    guard let approved = snapshot.window else {
        throw HelperError(code: "window_identity_unavailable",
          message: "Orvlet could not identify the approved window, so it sent no background input. Call get_app_state again.")
    }
    guard let window = targetWindow(for: app), let frame = axFrame(window) else {
        throw HelperError(code: "window_changed",
          message: "The approved window is gone, so Orvlet sent no background input. Call get_app_state again.")
    }
    let title = axString(window, kAXTitleAttribute as String)
    guard windowIdentityMatches(approved, pid: app.processIdentifier,
      windows: windowServerWindows()[Int(app.processIdentifier)] ?? [], frame: frame, title: title) else {
        throw HelperError(code: "window_changed",
          message: "The approved window moved, changed or was replaced, so Orvlet sent no background input. Call get_app_state again.")
    }
}

/// Identity wrapper for `AXUIElement` using `CFHash` / `CFEqual` so cyclic accessibility trees
/// cannot infinite-loop or stack-overflow during traversal (row 3306).
struct AXElementIdentity: Hashable {
    let element: AXUIElement

    static func == (lhs: AXElementIdentity, rhs: AXElementIdentity) -> Bool {
        CFEqual(lhs.element, rhs.element)
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(CFHash(element))
    }
}

/// The Accessibility window that contains `element` (the element itself when it is a window).
func axOwningWindow(_ element: AXUIElement) -> AXUIElement? {
    var current: AXUIElement? = element
    var visited = Set<AXElementIdentity>()
    for _ in 0..<defaultMaxTreeRecursionDepth {
        guard let candidate = current, visited.insert(AXElementIdentity(element: candidate)).inserted else { return nil }
        if axString(candidate, kAXRoleAttribute as String) == "AXWindow" { return candidate }
        guard let parent = axAttribute(candidate, kAXParentAttribute as String),
              CFGetTypeID(parent) == AXUIElementGetTypeID() else { return nil }
        current = (parent as! AXUIElement)
    }
    return nil
}

/// Refuses a background element action whose element now lives in another window than the approved one.
func verifyElementInApprovedWindow(_ element: AXUIElement, app: NSRunningApplication, snapshot: AppSnapshot) throws {
    guard let approved = snapshot.window else {
        throw HelperError(code: "window_identity_unavailable",
          message: "Orvlet could not identify the approved window, so it sent no background input. Call get_app_state again.")
    }
    guard let owner = axOwningWindow(element), let frame = axFrame(owner) else {
        throw HelperError(code: "window_changed",
          message: "The element is no longer in the approved window, so Orvlet sent no background input. Call get_app_state again.")
    }
    let title = axString(owner, kAXTitleAttribute as String)
    guard windowIdentityMatches(approved, pid: app.processIdentifier,
      windows: windowServerWindows()[Int(app.processIdentifier)] ?? [], frame: frame, title: title) else {
        throw HelperError(code: "window_changed",
          message: "The element is no longer in the approved window, so Orvlet sent no background input. Call get_app_state again.")
    }
}

/// Returns focus to the app that was frontmost before a foreground action, unless the user switched
/// to another app while it ran (row 2467).
func restoreFocusIfUserDidNotSwitch(target app: NSRunningApplication, previous: NSRunningApplication?) async {
    let frontmostAfter = NSWorkspace.shared.frontmostApplication
    guard shouldRestoreFocus(previousPid: previous?.processIdentifier, targetPid: app.processIdentifier,
      frontmostAfter: frontmostAfter?.processIdentifier,
      previousRunning: previous.map { !$0.isTerminated } ?? false) else { return }
    if let previous { activate(previous) }
    try? await Task.sleep(nanoseconds: 50_000_000)
}

struct CollectedTree {
    var elements: [AXUIElement] = []
    var infos: [ElementInfo] = []
    var truncated = false
    /// The app stopped answering (an Accessibility call timed out); the walk ended there.
    var unresponsive = false
    /// Elements skipped because their role read timed out once (the list is then incomplete).
    var skipped = 0
}

/// Walks the window's accessibility tree depth-first. Structural containers without text or
/// actions are skipped (their children are kept) so the listing stays small.
///
/// The walk ends at `deadline` (at most 5 seconds) and as soon as the app stops answering: an
/// element whose role read times out (`kAXErrorCannotComplete`) is skipped, and when the window
/// itself or the next element times out as well
/// the app's main thread is busy and every further call would queue behind it,
/// so the elements read so far are returned with `unresponsive` set instead of spending the rest
/// of the request's time on timeouts.
func collectTree(
    root: AXUIElement,
    mapping: CoordinateMapping,
    maxElements: Int,
    maxDepth: Int = defaultMaxTreeDepth,
    maxRecursionDepth: Int = defaultMaxTreeRecursionDepth,
    deadline requestedDeadline: Date? = nil
) -> CollectedTree {
    var tree = CollectedTree()
    let walkLimit = Date().addingTimeInterval(5)
    let deadline = min(walkLimit, requestedDeadline ?? walkLimit)
    var stalledReads = 0
    var traversalGuard = CycleSafeTraversalGuard<AXElementIdentity>(maxRecursionDepth: max(maxDepth, maxRecursionDepth))

    func visit(_ element: AXUIElement, parentIndex: Int?, depth: Int, recursionDepth: Int) {
        if tree.truncated { return }
        guard traversalGuard.enter(AXElementIdentity(element: element), recursionDepth: recursionDepth) else {
            if traversalGuard.hitRecursionLimit { tree.truncated = true }
            return
        }
        // Child elements start with the system default (several seconds per call); bound every call.
        AXUIElementSetMessagingTimeout(element, 0.4)
        if tree.infos.count >= maxElements || depth > maxDepth || Date() > deadline {
            tree.truncated = true
            return
        }
        var roleValue: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &roleValue) == .cannotComplete {
            // One late answer skips this element; a second in a row means the app is not answering.
            stalledReads += 1
            tree.skipped += 1
            if stalledReads >= 2 || parentIndex == nil {
                tree.truncated = true
                tree.unresponsive = true
            }
            return
        }
        stalledReads = 0
        let role = (roleValue as? String) ?? "AXUnknown"
        let subrole = axString(element, kAXSubroleAttribute as String)
        let title = sanitizedAttribute(axString(element, kAXTitleAttribute as String), role: role, subrole: subrole, isValue: false)
        let value = sanitizedAttribute(axString(element, kAXValueAttribute as String), role: role, subrole: subrole, isValue: true)
        let description = sanitizedAttribute(axString(element, kAXDescriptionAttribute as String), role: role, subrole: subrole, isValue: false)
        let identifier = sanitizedAttribute(axString(element, kAXIdentifierAttribute as String), role: role, subrole: subrole, isValue: false)
        let actions = axActions(element).filter { $0 != "AXScrollToVisible" && $0 != "AXShowDefaultUI" && $0 != "AXShowAlternateUI" }
        let isStructural = structuralRoles.contains(role) && title == nil && value == nil && description == nil && actions.isEmpty
        var myIndex = parentIndex
        if !isStructural || depth == 0 {
            let index = tree.infos.count
            tree.elements.append(element)
            tree.infos.append(ElementInfo(
                index: index,
                parent: parentIndex,
                depth: depth,
                role: role,
                subrole: subrole,
                title: title,
                value: value,
                description: description,
                identifier: identifier,
                frame: axFrame(element).map { mapping.fromGlobal($0) },
                actions: actions,
                enabled: axBool(element, kAXEnabledAttribute as String),
                focused: axBool(element, kAXFocusedAttribute as String)
            ))
            myIndex = index
        }
        for child in axChildren(element) {
            visit(child, parentIndex: myIndex, depth: isStructural ? depth : depth + 1, recursionDepth: recursionDepth + 1)
            if tree.truncated { return }
        }
    }

    visit(root, parentIndex: nil, depth: 0, recursionDepth: 0)
    return tree
}

// MARK: - Screenshots

func encodeJPEG(_ image: CGImage, quality: Double = 0.8) -> Data? {
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    return CGImageDestinationFinalize(destination) ? data as Data : nil
}

#if ORVLET_REPLAY_STALLED_SCREEN_CAPTURE
/// CUA04 replay build only (`scripts/build-cua04-replay-helpers.mjs` compiles with
/// `-D ORVLET_REPLAY_STALLED_SCREEN_CAPTURE`; the shipped helper never does): listing the windows
/// waits for a completion that never arrives and ignores cancellation, as a held ScreenCaptureKit
/// call does, without asking the system for any capture (specs/computer-use.md, "App state").
func listShareableContent() async throws -> SCShareableContent {
    await withUnsafeContinuation { (_: UnsafeContinuation<Void, Never>) in }
    throw HelperError(code: "internal", message: "The replay stall ended.")
}
#else
func listShareableContent() async throws -> SCShareableContent {
    try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
}
#endif

/// Captures the app's window whose frame matches `windowFrame` (global points), or its largest
/// on-screen window. Returns the image and the frame that was captured.
func captureWindow(pid: pid_t, windowFrame: Rect?, maxEdge: Int, windowId: Int? = nil, sourceRect: Rect? = nil, observer: RequestPhaseObserver? = nil) async throws -> (ScreenshotPayload, Rect) {
    if !CGPreflightScreenCaptureAccess() { throw HelperError.screenRecordingMissing }
    // One budget for listing the windows and capturing one: either ScreenCaptureKit call can stall
    // (for example while the system holds it), and get_app_state must still answer before Main's
    // 25-second timeout with its tree and a screenshotError.
    let captureStarted = Date()
    let content: SCShareableContent
    do {
        // Include windows another app covers; on-screen windows are still preferred below.
        observer?.emit(.content, begin: true)
        defer { observer?.emit(.content, begin: false) }
        content = try await withDeadline(seconds: captureBudgetSeconds, timeoutError: HelperError(code: "screenshot_failed", message: "Screen capture did not list the windows within \(Int(captureBudgetSeconds)) seconds.")) {
            try await listShareableContent()
        }
    } catch let error as HelperError {
        throw error
    } catch {
        throw HelperError(code: "screenshot_failed", message: "Screen capture is unavailable: \(error.localizedDescription)")
    }
    let candidates = content.windows.filter {
        $0.owningApplication?.processID == pid
            && $0.windowLayer == 0
            && $0.frame.width >= 40
            && $0.frame.height >= 40
            && !isPrivacyIndicatorWindow(
                title: $0.title,
                ownerName: $0.owningApplication?.applicationName,
                ownerBundleId: $0.owningApplication?.bundleIdentifier,
                layer: Int($0.windowLayer)
            )
    }
    let chosen: SCWindow? = {
        if let windowId {
            // An exact window was asked for: that one or none.
            return candidates.first { Int($0.windowID) == windowId }
        }
        if let frame = windowFrame {
            let match = candidates.first { abs($0.frame.origin.x - frame.x) < 4 && abs($0.frame.origin.y - frame.y) < 4 && abs($0.frame.width - frame.width) < 4 && abs($0.frame.height - frame.height) < 4 }
            if let match { return match }
        }
        let visible = candidates.filter(\.isOnScreen)
        return (visible.isEmpty ? candidates : visible).max { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }
    }()
    guard let window = chosen else {
        throw HelperError(code: "no_window", message: "The app has no on-screen window to capture.")
    }
    let filter = SCContentFilter(desktopIndependentWindow: window)
    let configuration = SCStreamConfiguration()
    let captureWidth = sourceRect?.width ?? window.frame.width
    let captureHeight = sourceRect?.height ?? window.frame.height
    let size = scaledImageSize(pointWidth: captureWidth, pointHeight: captureHeight, backingScale: Double(filter.pointPixelScale), maxEdge: maxEdge)
    configuration.width = size.width
    configuration.height = size.height
    if let sourceRect {
        // A region of the window, in window points (zoom).
        configuration.sourceRect = CGRect(x: sourceRect.x, y: sourceRect.y, width: sourceRect.width, height: sourceRect.height)
    }
    configuration.showsCursor = false
    configuration.ignoreShadowsSingleWindow = true
    let image: CGImage
    do {
        observer?.emit(.image, begin: true)
        defer { observer?.emit(.image, begin: false) }
        let remaining = max(0.5, captureBudgetSeconds - Date().timeIntervalSince(captureStarted))
        image = try await withDeadline(seconds: remaining, timeoutError: HelperError(code: "screenshot_failed", message: "The window capture did not finish within \(Int(captureBudgetSeconds)) seconds.")) {
            try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        }
    } catch let error as HelperError {
        throw HelperError(code: error.code, message: "Window capture failed: \(error.message)")
    } catch {
        throw HelperError(code: "screenshot_failed", message: "Window capture failed: \(error.localizedDescription)")
    }
    let encoded: Data?
    do {
        observer?.emit(.jpeg, begin: true)
        defer { observer?.emit(.jpeg, begin: false) }
        encoded = encodeJPEG(image)
    }
    guard let jpeg = encoded else {
        throw HelperError(code: "screenshot_failed", message: "The screenshot could not be encoded.")
    }
    let frame = Rect(x: window.frame.origin.x, y: window.frame.origin.y, width: window.frame.width, height: window.frame.height)
    return (ScreenshotPayload(mimeType: "image/jpeg", data: jpeg.base64EncodedString(), width: image.width, height: image.height), frame)
}

// MARK: - App state

func getAppState(_ params: GetAppStateParams, observer: RequestPhaseObserver? = nil) async throws -> AppStateResult {
    let requestStarted = Date()
    try requireAccessibility()
    let (app, pid, window, axWindowFrame) = try {
        observer?.emit(.window, begin: true)
        defer { observer?.emit(.window, begin: false) }
        let app = try resolveRunningApp(params.app)
        let pid = app.processIdentifier
        let found = targetWindowReporting(for: app)
        if found.unanswered {
            throw HelperError(code: "app_unresponsive", message: "\(app.localizedName ?? params.app) is not answering Accessibility (its main thread is busy or frozen), so its window could not be read. Wait a few seconds and call get_app_state again; if it stays this way, tell the user the app seems frozen.")
        }
        guard let window = found.window else {
            throw HelperError(code: "no_window", message: "\(app.localizedName ?? params.app) has no window. Open or focus a window first.")
        }
        // The window element starts with the system default timeout (several seconds per call).
        AXUIElementSetMessagingTimeout(window, 1)
        return (app, pid, window, axFrame(window))
    }()
    let windowFrame = axWindowFrame ?? Rect(x: 0, y: 0, width: 0, height: 0)
    var screenshot: ScreenshotPayload?
    var screenshotError: HelperErrorPayload?
    var mapping = CoordinateMapping(windowOriginX: windowFrame.x, windowOriginY: windowFrame.y, scale: 1)
    if params.screenshot == true {
        do {
            let (payload, captured) = try await captureWindow(pid: pid, windowFrame: windowFrame, maxEdge: params.maxImageEdge ?? 1280, observer: observer)
            screenshot = payload
            mapping = CoordinateMapping(windowOriginX: captured.x, windowOriginY: captured.y, scale: captured.width > 0 ? Double(payload.width) / captured.width : 1)
        } catch let error as HelperError {
            screenshotError = HelperErrorPayload(code: error.code, message: error.message)
        }
    }
    let tree: CollectedTree
    do {
        observer?.emit(.tree, begin: true)
        defer { observer?.emit(.tree, begin: false) }
        // Main waits 25 seconds for the whole request; leave room for the last element and the reply.
        tree = collectTree(root: window, mapping: mapping, maxElements: max(20, min(params.maxElements ?? 400, 1500)), deadline: requestStarted.addingTimeInterval(19))
    }
    let snapshotId = state.nextSnapshotId
    state.nextSnapshotId += 1
    let identity = windowIdentity(of: app, window: window, frame: axWindowFrame)
    state.snapshots[pid] = AppSnapshot(id: snapshotId, pid: pid, elements: tree.elements, mapping: mapping, window: identity)
    state.mappings[pid] = mapping
    recordMappedWindow(pid: pid, window: window, frame: axWindowFrame)
    return AppStateResult(
        snapshotId: snapshotId,
        app: appInfo(app),
        // An app that stopped answering would only make this read wait out its timeout too.
        windowTitle: tree.unresponsive ? nil : axString(window, kAXTitleAttribute as String),
        windowWidth: (windowFrame.width * mapping.scale).rounded(),
        windowHeight: (windowFrame.height * mapping.scale).rounded(),
        coordinateSpace: mapping.spaceName,
        elements: tree.infos,
        truncated: tree.truncated || tree.skipped > 0,
        screenshot: screenshot,
        screenshotError: screenshotError,
        unresponsive: tree.unresponsive ? true : nil
    )
}

func takeScreenshot(_ params: ScreenshotParams, observer: RequestPhaseObserver? = nil) async throws -> ScreenshotResult {
    let (app, window) = try {
        observer?.emit(.window, begin: true)
        defer { observer?.emit(.window, begin: false) }
        let app = try resolveRunningApp(params.app)
        let window = AXIsProcessTrusted() ? targetWindow(for: app) : nil
        return (app, window)
    }()
    let axWindowFrame = window.flatMap(axFrame)
    let (payload, captured) = try await captureWindow(pid: app.processIdentifier, windowFrame: axWindowFrame, maxEdge: params.maxImageEdge ?? 1280, windowId: params.windowId, observer: observer)
    let mapping = CoordinateMapping(windowOriginX: captured.x, windowOriginY: captured.y, scale: captured.width > 0 ? Double(payload.width) / captured.width : 1)
    // Orvlet's own captures (live preview, Appshots) share this helper with the agent. Found on the
    // installed app 2026-10-20: an 800-pixel preview refresh between the agent's find_text and its
    // click re-scaled the click, which landed outside the text. They no longer touch agent state.
    if params.observeOnly == true {
        return ScreenshotResult(app: appInfo(app), windowTitle: window.flatMap { axString($0, kAXTitleAttribute as String) }, coordinateSpace: mapping.spaceName, screenshot: payload)
    }
    state.mappings[app.processIdentifier] = mapping
    // A capture of another window (windowId) is not the window Accessibility reported.
    if let window, params.windowId == nil { recordMappedWindow(pid: app.processIdentifier, window: window, frame: axWindowFrame) } else { state.mappedWindows.removeValue(forKey: app.processIdentifier) }
    // Element frames of an older snapshot were reported in the old space; the snapshot remains
    // valid for element indexes but coordinates now follow the new screenshot.
    if var snapshot = state.snapshots[app.processIdentifier] {
        snapshot.mapping = mapping
        state.snapshots[app.processIdentifier] = snapshot
    }
    return ScreenshotResult(app: appInfo(app), windowTitle: window.flatMap { axString($0, kAXTitleAttribute as String) }, coordinateSpace: mapping.spaceName, screenshot: payload)
}

// MARK: - Input

/// Brings the app forward and confirms it is frontmost, so input never lands in another app.
func focus(_ app: NSRunningApplication) async throws {
    if !app.isActive {
        activate(app)
        for _ in 0..<20 {
            if app.isActive { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
    }
    if let window = targetWindow(for: app) {
        AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    }
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else {
        throw HelperError(code: "app_not_frontmost", message: "\(app.localizedName ?? "The app") could not be brought to the front, so no input was sent.")
    }
}

/// Remembers the window a new mapping refers to, with its accessibility origin now.
func recordMappedWindow(pid: pid_t, window: AXUIElement, frame: Rect?) {
    if let frame {
        state.mappedWindows[pid] = MappedWindow(element: window, originX: frame.x, originY: frame.y)
    } else {
        state.mappedWindows.removeValue(forKey: pid)
    }
}

func mapping(for app: NSRunningApplication) -> CoordinateMapping {
    if let existing = state.mappings[app.processIdentifier] { return existing }
    let frame = targetWindow(for: app).flatMap(axFrame) ?? Rect(x: 0, y: 0, width: 0, height: 0)
    return CoordinateMapping(windowOriginX: frame.x, windowOriginY: frame.y, scale: 1)
}

func element(_ index: Int, of app: NSRunningApplication) throws -> AXUIElement {
    guard let snapshot = state.snapshots[app.processIdentifier] else {
        throw HelperError(code: "no_snapshot", message: "Call get_app_state for this app before using element indexes.")
    }
    guard index >= 0, index < snapshot.elements.count else {
        throw HelperError(code: "stale_element", message: "Element \(index) is not in the latest snapshot. Call get_app_state again.")
    }
    return snapshot.elements[index]
}

func approvedSnapshot(for app: NSRunningApplication) throws -> AppSnapshot {
    guard let snapshot = state.snapshots[app.processIdentifier] else {
        throw HelperError(code: "no_snapshot", message: "Call get_app_state for this app before using background input.")
    }
    return snapshot
}

/// Global point for an action: an element's centre or model coordinates.
func actionPoint(app: NSRunningApplication, elementIndex: Int?, x: Double?, y: Double?) throws -> CGPoint {
    if let elementIndex {
        guard let frame = axFrame(try element(elementIndex, of: app)) else {
            throw HelperError(code: "stale_element", message: "Element \(elementIndex) no longer has a position. Call get_app_state again.")
        }
        return CGPoint(x: frame.x + frame.width / 2, y: frame.y + frame.height / 2)
    }
    guard let x, let y else {
        throw HelperError.invalidRequest("Pass element_index or both x and y.")
    }
    let global = mapping(for: app).toGlobal(x: x, y: y)
    return CGPoint(x: global.x, y: global.y)
}

/// Reads the frontmost app, pointer, pasteboard change count and whether the target quit. Reading
/// these needs no permission and changes nothing (row 1389).
func backgroundSnapshot(target app: NSRunningApplication) -> BackgroundActionSnapshot {
    let front = NSWorkspace.shared.frontmostApplication
    let pointer = NSEvent.mouseLocation
    return BackgroundActionSnapshot(
        frontmostPid: front?.processIdentifier,
        frontmostName: front?.localizedName,
        pasteboardChangeCount: NSPasteboard.general.changeCount,
        pointerX: Double(pointer.x),
        pointerY: Double(pointer.y),
        targetTerminated: app.isTerminated
    )
}

/// Runs one background accessibility operation and reports what changed around it. The operation
/// itself must not activate, raise, focus or post events; a failure while the target quits is
/// reported as `app_terminated` (row 1389).
func performBackgroundAction(
    on app: NSRunningApplication,
    _ operation: () throws -> Void
) async throws -> BackgroundActionObservation {
    let before = backgroundSnapshot(target: app)
    if before.targetTerminated { throw backgroundTargetTerminatedError(appName: app.localizedName ?? "The app") }
    do {
        try operation()
    } catch let error as HelperError {
        if app.isTerminated { throw backgroundTargetTerminatedError(appName: app.localizedName ?? "The app") }
        throw error
    }
    try? await Task.sleep(nanoseconds: backgroundActionSettleNanoseconds)
    let after = backgroundSnapshot(target: app)
    return observeBackgroundAction(before: before, after: after, targetPid: app.processIdentifier)
}

func postMouse(_ type: CGEventType, at point: CGPoint, button: CGMouseButton, clickState: Int64 = 1, flags: CGEventFlags = []) {
    guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else { return }
    event.setIntegerValueField(.mouseEventClickState, value: clickState)
    if !flags.isEmpty { event.flags = flags }
    event.post(tap: .cghidEventTap)
}

/// The event flags of the modifiers held during a click.
func eventFlags(_ modifiers: ClickModifiers) -> CGEventFlags {
    var flags: CGEventFlags = []
    if modifiers.command { flags.insert(.maskCommand) }
    if modifiers.shift { flags.insert(.maskShift) }
    if modifiers.option { flags.insert(.maskAlternate) }
    if modifiers.control { flags.insert(.maskControl) }
    return flags
}

func click(_ params: ClickParams) async throws -> ActionResult {
    try requireAccessibility()
    let app = try resolveRunningApp(params.app)
    let button = params.button ?? .left
    let count = max(1, min(params.clickCount ?? 1, 3))
    let modifiers = try parseClickModifiers(params.modifiers)
    if params.background == true {
        guard params.elementIndex != nil, params.x == nil, params.y == nil,
              button == .left, (params.clickCount ?? 1) == 1, modifiers.isEmpty else {
            throw HelperError.invalidRequest("Background clicks require one indexed left click without coordinates.")
        }
    }
    // A plain click on a pressable control uses the accessibility action, which works even when
    // the control is partly covered and does not move the pointer.
    if let index = params.elementIndex, button == .left, count == 1, modifiers.isEmpty {
        let target = try element(index, of: app)
        let role = axString(target, kAXRoleAttribute as String) ?? ""
        let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSecureTextField", "AXPasswordField"]
        if !textRoles.contains(role), axActions(target).contains(kAXPressAction as String) {
            if params.background == true && (axAttribute(target, kAXEnabledAttribute as String) as? Bool) != true {
                throw HelperError(code: "background_action_unavailable", message: "The indexed control is not enabled for background input.")
            }
            if params.background == true {
                let snapshot = try approvedSnapshot(for: app)
                let observation = try await performBackgroundAction(on: app) {
                    try verifyApprovedWindow(app, snapshot: snapshot)
                    try verifyElementInApprovedWindow(target, app: app, snapshot: snapshot)
                    guard AXUIElementPerformAction(target, kAXPressAction as CFString) == .success else {
                        throw HelperError(code: "background_action_unavailable", message: "The background accessibility press failed; no pointer event was sent.")
                    }
                }
                return ActionResult(performed: "press", x: nil, y: nil, background: observation)
            }
            guard AXUIElementPerformAction(target, kAXPressAction as CFString) == .success else {
                throw HelperError(code: "internal", message: "The accessibility press failed; no pointer event was sent.")
            }
            return ActionResult(performed: "press", x: nil, y: nil)
        }
    }
    if params.background == true {
        throw HelperError(code: "background_action_unavailable", message: "The indexed control has no supported background press action.")
    }
    let point = try actionPoint(app: app, elementIndex: params.elementIndex, x: params.x, y: params.y)
    try await focus(app)
    let (down, up, cgButton): (CGEventType, CGEventType, CGMouseButton) = {
        switch button {
        case .left: return (.leftMouseDown, .leftMouseUp, .left)
        case .right: return (.rightMouseDown, .rightMouseUp, .right)
        case .middle: return (.otherMouseDown, .otherMouseUp, .center)
        }
    }()
    postMouse(.mouseMoved, at: point, button: cgButton)
    try await Task.sleep(nanoseconds: 30_000_000)
    let flags = eventFlags(modifiers)
    if !flags.isEmpty {
        // Hold the modifiers like a person does (keys down before the click, up after it).
        postFlagsChanged(flags)
        try await Task.sleep(nanoseconds: 20_000_000)
    }
    for clickIndex in 1...count {
        postMouse(down, at: point, button: cgButton, clickState: Int64(clickIndex), flags: flags)
        postMouse(up, at: point, button: cgButton, clickState: Int64(clickIndex), flags: flags)
    }
    if !flags.isEmpty { postFlagsChanged([]) }
    let local = mapping(for: app)
    let held = modifiers.isEmpty ? "" : "_with_modifiers"
    return ActionResult(performed: (count == 1 ? "\(button.rawValue)_click" : "\(button.rawValue)_click_x\(count)") + held, x: ((point.x - local.windowOriginX) * local.scale).rounded(), y: ((point.y - local.windowOriginY) * local.scale).rounded())
}

/// Posts a modifier-state change (keys held for a click, then released).
func postFlagsChanged(_ flags: CGEventFlags) {
    guard let event = CGEvent(source: nil) else { return }
    event.type = .flagsChanged
    event.flags = flags
    event.post(tap: .cghidEventTap)
}

func postKey(_ keyCode: CGKeyCode, flags: CGEventFlags) {
    let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true)
    let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false)
    down?.flags = flags
    up?.flags = flags
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
}

/// Posts one key down/up to a process, without activating it or moving the event stream (row 2467).
func postKeyToPid(_ keyCode: CGKeyCode, flags: CGEventFlags, pid: pid_t) {
    let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true)
    let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false)
    down?.flags = flags
    up?.flags = flags
    down?.postToPid(pid)
    up?.postToPid(pid)
}

func typeText(_ params: TypeTextParams) async throws -> ActionResult {
    try requireAccessibility()
    guard params.text.count <= 10_000 else { throw HelperError.invalidRequest("Text is longer than 10000 characters.") }
    let app = try resolveRunningApp(params.app)
    if params.background == true {
        guard let index = params.elementIndex else {
            throw HelperError.invalidRequest("Background text insertion requires an element index.")
        }
        let target = try element(index, of: app)
        let role = axString(target, kAXRoleAttribute as String) ?? ""
        let subrole = axString(target, kAXSubroleAttribute as String) ?? ""
        let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
        guard textRoles.contains(role), subrole != "AXSecureTextField", subrole != "AXPasswordField",
              (axAttribute(target, kAXEnabledAttribute as String) as? Bool) == true else {
            throw HelperError(code: "background_action_unavailable", message: "The indexed element is not an enabled ordinary text control.")
        }
        var settable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(target, kAXSelectedTextAttribute as CFString, &settable) == .success,
              settable.boolValue else {
            throw HelperError(code: "background_action_unavailable", message: "This field does not support background insertion into its selected range.")
        }
        let snapshot = try approvedSnapshot(for: app)
        let observation = try await performBackgroundAction(on: app) {
            try verifyApprovedWindow(app, snapshot: snapshot)
            try verifyElementInApprovedWindow(target, app: app, snapshot: snapshot)
            guard AXUIElementSetAttributeValue(target, kAXSelectedTextAttribute as CFString, params.text as CFString) == .success else {
                throw HelperError(code: "background_action_unavailable", message: "Background text insertion failed; no keyboard event was sent.")
            }
        }
        return ActionResult(performed: "background_type_text", x: nil, y: nil, background: observation)
    }
    guard params.elementIndex == nil else {
        throw HelperError.invalidRequest("An element index requires background: true for text insertion.")
    }
    try await focus(app)
    try await postTextKeystrokes(params.text, to: app)
    return ActionResult(performed: "type_text", x: nil, y: nil)
}

/// Posts `text` as keystrokes to the frontmost `app`, stopping if another app comes to the front.
func postTextKeystrokes(_ text: String, to app: NSRunningApplication) async throws {
    for segment in typingSegments(text) {
        switch segment {
        case .newline:
            postKey(0x24, flags: [])
        case .text(let text):
            for chunk in chunkTextForTyping(text) {
                let units = Array(chunk.utf16)
                let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
                let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
                units.withUnsafeBufferPointer { buffer in
                    down?.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
                    up?.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
                }
                down?.post(tap: .cghidEventTap)
                up?.post(tap: .cghidEventTap)
                try await Task.sleep(nanoseconds: 8_000_000)
            }
        }
        // Input must stay with the target app; stop if the user switched away.
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else {
            throw HelperError(code: "app_not_frontmost", message: "Typing stopped because another app came to the front.")
        }
    }
}

// MARK: - Focused text insertion (global dictation)

func focusedTextElement(of app: NSRunningApplication) -> AXUIElement? {
    let application = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(application, 0.5)
    guard let focused = axAttribute(application, kAXFocusedUIElementAttribute as String),
          CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
    let element = focused as! AXUIElement
    AXUIElementSetMessagingTimeout(element, 0.5)
    return element
}

/// Length and selection of a text element, or nil when Accessibility does not report both.
func measureFocusedText(_ element: AXUIElement) -> FocusedTextMeasure? {
    var range = CFRange(location: 0, length: 0)
    guard let rangeValue = axAttribute(element, kAXSelectedTextRangeAttribute as String),
          CFGetTypeID(rangeValue) == AXValueGetTypeID(),
          AXValueGetValue(rangeValue as! AXValue, .cfRange, &range) else { return nil }
    let characters: Int
    if let count = axAttribute(element, kAXNumberOfCharactersAttribute as String) as? NSNumber {
        characters = count.intValue
    } else if let value = axString(element, kAXValueAttribute as String) {
        characters = value.utf16.count
    } else {
        return nil
    }
    return FocusedTextMeasure(characters: characters, selectionLocation: range.location, selectionLength: range.length)
}

/// Polls the element until the insertion is measured as landed, or the time is up.
func awaitInsertion(_ element: AXUIElement, before: FocusedTextMeasure, insertedUnits: Int, timeoutMs: Int) async -> FocusedInsertionOutcome {
    let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000)
    var outcome = FocusedInsertionOutcome.unchanged
    repeat {
        if let after = measureFocusedText(element) {
            outcome = focusedInsertionOutcome(before: before, after: after, insertedUnits: insertedUnits)
            if outcome == .landedSelected {
                // Leave the caret after the text, as typing would, so the next dictation adds to it.
                var caret = CFRange(location: before.selectionLocation + insertedUnits, length: 0)
                if let value = AXValueCreate(.cfRange, &caret) {
                    _ = AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, value)
                }
                return .landed
            }
            if outcome == .landed { return outcome }
        }
        try? await Task.sleep(nanoseconds: 40_000_000)
    } while Date() < deadline
    return outcome
}

func insertFocusedText(_ params: InsertFocusedTextParams) async throws -> InsertFocusedTextResult {
    try requireAccessibility()
    guard params.text.count <= 10_000 else { throw HelperError.invalidRequest("Text is longer than 10000 characters.") }
    let app = try resolveRunningApp(params.app)
    guard let element = focusedTextElement(of: app) else {
        return InsertFocusedTextResult(inserted: false, method: nil, reason: "no_text_field")
    }
    let role = axString(element, kAXRoleAttribute as String) ?? ""
    let subrole = axString(element, kAXSubroleAttribute as String) ?? ""
    if ["AXSecureTextField", "AXPasswordField"].contains(role) || ["AXSecureTextField", "AXPasswordField"].contains(subrole) {
        return InsertFocusedTextResult(inserted: false, method: nil, reason: "secure_field")
    }
    let units = params.text.utf16.count
    let before = measureFocusedText(element)
    // 1. Accessibility insertion at the selection: no key events, nothing for the app to drop.
    var selectedTextSettable = DarwinBoolean(false)
    if let before,
       AXUIElementIsAttributeSettable(element, kAXSelectedTextAttribute as CFString, &selectedTextSettable) == .success,
       selectedTextSettable.boolValue,
       AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, params.text as CFString) == .success {
        switch await awaitInsertion(element, before: before, insertedUnits: units, timeoutMs: 400) {
        case .landed, .landedSelected: return InsertFocusedTextResult(inserted: true, method: "accessibility", reason: nil)
        case .altered: return InsertFocusedTextResult(inserted: false, method: "accessibility", reason: "unverified")
        case .unchanged: break // The element ignored it; type instead.
        }
    }
    // 2. Keystrokes into the app in front. Main has checked that it is the dictation's app; raise it
    // only when it is not active, and let a newly activated window settle before the first key.
    if !app.isActive {
        try await focus(app)
        try await Task.sleep(nanoseconds: 250_000_000)
    }
    try await postTextKeystrokes(params.text, to: app)
    guard let before, let afterElement = focusedTextElement(of: app) else {
        // Nothing to measure against: the keystrokes were sent, as `typeText` reports.
        return InsertFocusedTextResult(inserted: true, method: "keystrokes", reason: nil)
    }
    switch await awaitInsertion(afterElement, before: before, insertedUnits: units, timeoutMs: 1_500) {
    case .landed, .landedSelected: return InsertFocusedTextResult(inserted: true, method: "keystrokes", reason: nil)
    case .altered, .unchanged: return InsertFocusedTextResult(inserted: false, method: "keystrokes", reason: "unverified")
    }
}

func pressKey(_ params: PressKeyParams) async throws -> ActionResult {
    try requireAccessibility()
    let combo = try parseKeyCombo(params.key)
    let app = try resolveRunningApp(params.app)
    let times = max(1, min(params.repeatCount ?? 1, maxKeyRepeat))
    if params.background == true {
        guard backgroundKeySupported(combo) else {
            throw HelperError(code: "background_action_unavailable",
                message: "Background key input cannot hold Command or Fn; use the foreground form for shortcuts.")
        }
        let snapshot = try approvedSnapshot(for: app)
        var flags: CGEventFlags = []
        if combo.shift { flags.insert(.maskShift) }
        if combo.option { flags.insert(.maskAlternate) }
        if combo.control { flags.insert(.maskControl) }
        let observation = try await performBackgroundAction(on: app) {
            for time in 0..<times {
                if time > 0 { usleep(30_000) }
                // The approved window must still be the app's window immediately before each press.
                try verifyApprovedWindow(app, snapshot: snapshot)
                postKeyToPid(combo.keyCode, flags: flags, pid: app.processIdentifier)
            }
        }
        return ActionResult(performed: times == 1 ? "press_key_background" : "press_key_background_x\(times)",
            x: nil, y: nil, background: observation)
    }
    try await focus(app)
    var flags: CGEventFlags = []
    if combo.command { flags.insert(.maskCommand) }
    if combo.shift { flags.insert(.maskShift) }
    if combo.option { flags.insert(.maskAlternate) }
    if combo.control { flags.insert(.maskControl) }
    if combo.function { flags.insert(.maskSecondaryFn) }
    for time in 0..<times {
        if time > 0 {
            try await Task.sleep(nanoseconds: 30_000_000)
            // Repeated keys must stay with the target app; stop if the user switched away.
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else {
                throw HelperError(code: "app_not_frontmost", message: "Key repeat stopped after \(time) presses because another app came to the front.")
            }
        }
        postKey(combo.keyCode, flags: flags)
    }
    return ActionResult(performed: times == 1 ? "press_key" : "press_key_x\(times)", x: nil, y: nil)
}

func scroll(_ params: ScrollParams) async throws -> ActionResult {
    try requireAccessibility()
    let app = try resolveRunningApp(params.app)
    let point: CGPoint
    if params.elementIndex != nil || (params.x != nil && params.y != nil) {
        point = try actionPoint(app: app, elementIndex: params.elementIndex, x: params.x, y: params.y)
    } else {
        let frame = targetWindow(for: app).flatMap(axFrame) ?? Rect(x: 0, y: 0, width: 0, height: 0)
        point = CGPoint(x: frame.x + frame.width / 2, y: frame.y + frame.height / 2)
    }
    let modifierFlags = eventFlags(try parseClickModifiers(params.modifiers))
    try await focus(app)
    let amount = Int32(max(1, min(params.amount ?? 3, 50)))
    let (vertical, horizontal): (Int32, Int32) = {
        switch params.direction {
        case .up: return (amount, 0)
        case .down: return (-amount, 0)
        case .left: return (0, amount)
        case .right: return (0, -amount)
        }
    }()
    postMouse(.mouseMoved, at: point, button: .left)
    try await Task.sleep(nanoseconds: 30_000_000)
    if !modifierFlags.isEmpty {
        postFlagsChanged(modifierFlags)
        try await Task.sleep(nanoseconds: 20_000_000)
    }
    if let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: vertical, wheel2: horizontal, wheel3: 0) {
        event.location = point
        if !modifierFlags.isEmpty { event.flags = modifierFlags }
        event.post(tap: .cghidEventTap)
    }
    if !modifierFlags.isEmpty { postFlagsChanged([]) }
    return ActionResult(performed: "scroll_\(params.direction.rawValue)", x: nil, y: nil)
}

func drag(_ params: DragParams) async throws -> DragResult {
    try requireAccessibility()
    let app = try resolveRunningApp(params.app)
    let local = mapping(for: app)
    let from = local.toGlobal(x: params.fromX, y: params.fromY)
    let to = local.toGlobal(x: params.toX, y: params.toY)
    // Bounds are checked against the window's current frame before anything is posted.
    guard let windowFrame = targetWindow(for: app).flatMap(axFrame) else {
        throw HelperError(code: "no_window", message: "\(app.localizedName ?? params.app) has no window to drag in.")
    }
    let droppedInside = try checkDragBounds(from: from, to: to, window: windowFrame, displays: currentDisplays().map(\.frame), mapping: local)
    try await focus(app)
    let start = CGPoint(x: from.x, y: from.y)
    let end = CGPoint(x: to.x, y: to.y)
    postMouse(.mouseMoved, at: start, button: .left)
    postMouse(.leftMouseDown, at: start, button: .left)
    let steps = 12
    for step in 1...steps {
        let t = Double(step) / Double(steps)
        let point = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
        postMouse(.leftMouseDragged, at: point, button: .left)
        try await Task.sleep(nanoseconds: 15_000_000)
    }
    postMouse(.leftMouseUp, at: end, button: .left)
    return DragResult(performed: "drag", x: params.toX, y: params.toY, droppedInside: droppedInside)
}

// MARK: - Clipboard

func readClipboard(_ params: ReadClipboardParams) -> ClipboardReadResult {
    onMain {
        let pasteboard = NSPasteboard.general
        let types = (pasteboard.types ?? []).map(\.rawValue)
        // Concealed content is checked before the text is read at all.
        if types.contains(where: concealedPasteboardTypes.contains) {
            return clipboardReadResult(text: nil, types: types, maxChars: params.maxChars)
        }
        return clipboardReadResult(text: pasteboard.string(forType: .string), types: types, maxChars: params.maxChars)
    }
}

func writeClipboard(_ params: WriteClipboardParams) throws -> ClipboardWriteResult {
    guard params.text.count <= maxClipboardChars else {
        throw HelperError.invalidRequest("Text is longer than \(maxClipboardChars) characters.")
    }
    let written: Bool = onMain {
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        return pasteboard.setString(params.text, forType: .string)
    }
    guard written else { throw HelperError(code: "internal", message: "The clipboard could not be written.") }
    return ClipboardWriteResult(performed: "write_clipboard", characters: params.text.count)
}

// MARK: - Menus

struct MenuEntry {
    let element: AXUIElement
    let title: String
    let enabled: Bool
    let checked: Bool?
    let shortcut: String?
    let submenu: AXUIElement?
}

/// Titled entries of a menu bar or menu (separators and untitled items skipped).
func menuEntries(of container: AXUIElement) -> [MenuEntry] {
    axChildren(container).compactMap { child in
        guard let title = axString(child, kAXTitleAttribute as String)?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else {
            return nil
        }
        let submenu = axChildren(child).first { axString($0, kAXRoleAttribute as String) == "AXMenu" }
        let mark = axString(child, "AXMenuItemMarkChar")
        let modifiers = (axAttribute(child, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue
        return MenuEntry(
            element: child,
            title: title,
            enabled: axBool(child, kAXEnabledAttribute as String) ?? true,
            checked: mark.map { !$0.isEmpty },
            shortcut: formatMenuShortcut(character: axString(child, "AXMenuItemCmdChar"), modifiers: modifiers),
            submenu: submenu
        )
    }
}

func menuBar(of app: NSRunningApplication) throws -> AXUIElement {
    let appElement = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(appElement, 2)
    guard let bar = axAttribute(appElement, kAXMenuBarAttribute as String), CFGetTypeID(bar) == AXUIElementGetTypeID() else {
        throw HelperError(code: "no_window", message: "\(app.localizedName ?? "The app") has no menu bar.")
    }
    return bar as! AXUIElement
}

/// Walks `path` from the menu bar. Returns the matched entries (one per part).
func resolveMenuPath(_ path: [String], in app: NSRunningApplication) throws -> [MenuEntry] {
    var container = try menuBar(of: app)
    var matched: [MenuEntry] = []
    for (index, part) in path.enumerated() {
        let entries = menuEntries(of: container)
        guard let found = matchMenuTitle(part, in: entries.map(\.title)) else {
            throw menuItemNotFound(part, available: entries.map(\.title))
        }
        let entry = entries[found]
        matched.append(entry)
        if index < path.count - 1 {
            guard let submenu = entry.submenu else {
                throw HelperError(code: "menu_item_not_found", message: "\"\(entry.title)\" has no submenu.")
            }
            container = submenu
        }
    }
    return matched
}

func listMenuItems(_ params: ListMenuItemsParams) throws -> ListMenuItemsResult {
    try requireAccessibility()
    let app = try resolveRunningApp(params.app)
    let path = params.path ?? []
    if path.isEmpty {
        let entries = menuEntries(of: try menuBar(of: app))
        return ListMenuItemsResult(path: [], items: entries.map { MenuItemInfo(title: $0.title, enabled: $0.enabled, checked: nil, shortcut: nil, hasSubmenu: true) })
    }
    try validateMenuPath(path, forSelection: false)
    let matched = try resolveMenuPath(path, in: app)
    guard let last = matched.last, let submenu = last.submenu else {
        throw HelperError(code: "menu_item_not_found", message: "\"\(matched.last?.title ?? "")\" is a menu item, not a menu.")
    }
    let items = menuEntries(of: submenu).map {
        MenuItemInfo(title: $0.title, enabled: $0.enabled, checked: $0.checked, shortcut: $0.shortcut, hasSubmenu: $0.submenu != nil)
    }
    return ListMenuItemsResult(path: matched.map(\.title), items: items)
}

func selectMenuItem(_ params: SelectMenuItemParams) async throws -> SelectMenuItemResult {
    try requireAccessibility()
    try validateMenuPath(params.path, forSelection: true)
    let app = try resolveRunningApp(params.app)
    let matched = try resolveMenuPath(params.path, in: app)
    guard let item = matched.last else { throw HelperError.invalidRequest("Empty menu path.") }
    guard item.enabled else {
        throw HelperError(code: "menu_item_disabled", message: "The menu item \"\(item.title)\" is disabled right now.")
    }
    // Menu selection is always an accessibility press without activation; report what changed
    // around it like the explicit background branch (row 1389).
    let observation = try await performBackgroundAction(on: app) {
        let result = AXUIElementPerformAction(item.element, kAXPressAction as CFString)
        guard result == .success else {
            throw HelperError(code: "internal", message: "Choosing \"\(item.title)\" failed (accessibility error \(result.rawValue)).")
        }
    }
    return SelectMenuItemResult(performed: "select_menu_item", path: matched.map(\.title), background: observation)
}

// MARK: - Zoom

func zoom(_ params: ZoomParams, observer: RequestPhaseObserver? = nil) async throws -> ZoomResult {
    let (app, local, source, frame) = try {
        observer?.emit(.window, begin: true)
        defer { observer?.emit(.window, begin: false) }
        let app = try resolveRunningApp(params.app)
        let local = mapping(for: app)
        let window = AXIsProcessTrusted() ? targetWindow(for: app) : nil
        // The window frame the coordinates refer to: the latest mapping's origin and the window size.
        guard let frame = window.flatMap(axFrame) ?? (windowServerWindows()[Int(app.processIdentifier)] ?? []).first(where: \.onScreen)?.frame else {
            throw HelperError(code: "no_window", message: "\(app.localizedName ?? params.app) has no window to zoom into.")
        }
        guard let source = zoomSourceRect(x: params.x, y: params.y, width: params.width, height: params.height, scale: local.scale, windowWidth: frame.width, windowHeight: frame.height) else {
            throw HelperError.invalidRequest("The region lies outside the window. Use window coordinates from the latest state or screenshot.")
        }
        return (app, local, source, frame)
    }()
    let (payload, _) = try await captureWindow(pid: app.processIdentifier, windowFrame: frame, maxEdge: params.maxImageEdge ?? 1280, sourceRect: source, observer: observer)
    let region = Rect(x: (source.x * local.scale).rounded(), y: (source.y * local.scale).rounded(), width: (source.width * local.scale).rounded(), height: (source.height * local.scale).rounded())
    return ZoomResult(app: appInfo(app), region: region, coordinateSpace: local.spaceName, screenshot: payload)
}

// MARK: - Displays

func moveWindowToDisplay(_ params: MoveWindowToDisplayParams) async throws -> MoveWindowResult {
    try requireAccessibility()
    let displays = currentDisplays()
    guard let target = displays.first(where: { $0.displayId == params.displayId }) else {
        throw HelperError(code: "display_not_found", message: "No display with id \(params.displayId). Call list_displays.")
    }
    let app = try resolveRunningApp(params.app)
    guard let window = targetWindow(for: app), let frame = axFrame(window) else {
        throw HelperError(code: "no_window", message: "\(app.localizedName ?? params.app) has no window to move.")
    }
    let position = positionOnDisplay(window: frame, from: displayContaining(frame, in: displays), to: target.visibleFrame)
    var point = CGPoint(x: position.x, y: position.y)
    guard let value = AXValueCreate(.cgPoint, &point) else {
        throw HelperError(code: "internal", message: "The window position could not be encoded.")
    }
    let result = AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, value)
    guard result == .success else {
        throw HelperError(code: "internal", message: "The window could not be moved (accessibility error \(result.rawValue)).")
    }
    // Coordinates and element indexes of this app refer to the old place: read the app again.
    state.snapshots.removeValue(forKey: app.processIdentifier)
    state.mappings.removeValue(forKey: app.processIdentifier)
    state.mappedWindows.removeValue(forKey: app.processIdentifier)
    let moved = axFrame(window) ?? Rect(x: position.x, y: position.y, width: frame.width, height: frame.height)
    return MoveWindowResult(performed: "move_to_display", displayId: target.displayId, frame: moved)
}

// MARK: - Teach mode

func resolveRegion(_ params: ResolveRegionParams) throws -> ResolveRegionResult {
    let app = try resolveRunningApp(params.app)
    if let elementIndex = params.elementIndex {
        try requireAccessibility()
        let outlined = try element(elementIndex, of: app)
        guard let frame = axFrame(outlined) else {
            throw HelperError(code: "stale_element", message: "Element \(elementIndex) no longer has a position. Call get_app_state again.")
        }
        // What was outlined, read live (role, title, description; never the value).
        let info = outlinedElement(
            role: axString(outlined, kAXRoleAttribute as String),
            title: axString(outlined, kAXTitleAttribute as String),
            description: axString(outlined, kAXDescriptionAttribute as String)
        )
        return ResolveRegionResult(rect: frame, element: info)
    }
    guard let x = params.x, let y = params.y, let width = params.width, let height = params.height, width > 0, height > 0 else {
        throw HelperError.invalidRequest("Pass element_index or x, y, width and height.")
    }
    var local = mapping(for: app)
    var moved = false
    // Window coordinates are relative to the window: follow it when it moved since the mapping
    // was taken, instead of outlining the place where the control used to be.
    if state.mappings[app.processIdentifier] != nil, let recorded = state.mappedWindows[app.processIdentifier], AXIsProcessTrusted() {
        AXUIElementSetMessagingTimeout(recorded.element, 1)
        guard let now = axFrame(recorded.element) else {
            throw HelperError(code: "stale_element", message: "The window these coordinates refer to is closed or did not answer. Call get_app_state again.")
        }
        if let followed = followMovedWindow(local, mappedWindowOrigin: (x: recorded.originX, y: recorded.originY), currentWindowOrigin: (x: now.x, y: now.y)) {
            local = followed
            moved = true
        }
    }
    return ResolveRegionResult(rect: windowRegionToGlobal(local, x: x, y: y, width: width, height: height), windowMoved: moved ? true : nil)
}

// MARK: - Full screen

func setFullScreen(_ params: SetFullScreenParams) async throws -> SetFullScreenResult {
    try requireAccessibility()
    let app = try resolveRunningApp(params.app)
    guard let window = targetWindow(for: app) else {
        throw HelperError(code: "no_window", message: "\(app.localizedName ?? params.app) has no window.")
    }
    let attribute = "AXFullScreen" as CFString
    var settable: DarwinBoolean = false
    guard AXUIElementIsAttributeSettable(window, attribute, &settable) == .success, settable.boolValue else {
        throw HelperError(code: "full_screen_unsupported", message: "The window of \(app.localizedName ?? params.app) does not support full screen.")
    }
    func currentWindow() -> AXUIElement? { targetWindow(for: app) }
    func current() -> Bool? { currentWindow().flatMap { axBool($0, attribute as String) } }
    if current() == params.fullScreen {
        return SetFullScreenResult(performed: "none", fullScreen: params.fullScreen, frame: currentWindow().flatMap(axFrame))
    }
    try await focus(app)
    let result = AXUIElementSetAttributeValue(window, attribute, (params.fullScreen ? kCFBooleanTrue : kCFBooleanFalse) as CFTypeRef)
    guard result == .success else {
        throw HelperError(code: "internal", message: "Full screen could not be changed (accessibility error \(result.rawValue)).")
    }
    // A successful write can still be rejected by the app. Only report success after Accessibility
    // confirms the requested state; invalidate old coordinates as soon as the write is accepted.
    state.snapshots.removeValue(forKey: app.processIdentifier)
    state.mappings.removeValue(forKey: app.processIdentifier)
    state.mappedWindows.removeValue(forKey: app.processIdentifier)
    _ = try await waitForFullScreenTransition(
        requested: params.fullScreen,
        pollCount: 31,
        pollIntervalNanoseconds: 100_000_000,
        readState: current,
        sleep: { try await Task.sleep(nanoseconds: $0) }
    )
    try await Task.sleep(nanoseconds: 300_000_000)
    guard let transitionedWindow = currentWindow(), let observedState = axBool(transitionedWindow, attribute as String) else {
        throw HelperError(
            code: "full_screen_state_unavailable",
            message: "The helper could not re-read the window's full-screen state after the transition. Refresh app state before acting."
        )
    }
    guard observedState == params.fullScreen else {
        throw HelperError(
            code: "full_screen_transition_timeout",
            message: "The window no longer reports the requested full-screen state. Refresh app state before acting."
        )
    }
    return SetFullScreenResult(performed: "set_full_screen", fullScreen: observedState, frame: axFrame(transitionedWindow))
}

// MARK: - Front window (Appshots)

func frontmostWindow() throws -> FrontmostWindowResult {
    guard let app = NSWorkspace.shared.frontmostApplication else {
        throw HelperError(code: "app_not_found", message: "No app is in front.")
    }
    var entries: [WindowServerEntry] = []
    if let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for entry in list {
            guard let pid = entry[kCGWindowOwnerPID as String] as? Int,
                  let layer = entry[kCGWindowLayer as String] as? Int,
                  let number = entry[kCGWindowNumber as String] as? Int,
                  let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: boundsDict as CFDictionary) else { continue }
            let title = (entry[kCGWindowName as String] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let ownerName = entry[kCGWindowOwnerName as String] as? String
            entries.append(WindowServerEntry(
                pid: pid,
                layer: layer,
                windowId: number,
                title: title,
                bounds: Rect(x: bounds.origin.x, y: bounds.origin.y, width: bounds.width, height: bounds.height),
                onScreen: (entry[kCGWindowIsOnscreen as String] as? Bool) ?? true,
                ownerName: ownerName
            ))
        }
    }
    let window = pickFrontmostWindow(entries, pid: Int(app.processIdentifier)).map {
        WindowInfo(windowId: $0.windowId, title: $0.title, frame: $0.bounds, onScreen: true)
    }
    return FrontmostWindowResult(app: appInfo(app), window: window)
}

// MARK: - Focused text input (global dictation)

/// Protocol 5, Main only (specs/global-transcription-hotkey.md): what the app's focused element is,
/// read through Accessibility. It never focuses, clicks or types anything.
func focusedTextInput(_ params: AppParams) throws -> FocusedTextInputResult {
    try requireAccessibility()
    let app = try resolveRunningApp(params.app)
    let application = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(application, 0.5)
    guard let focused = axAttribute(application, kAXFocusedUIElementAttribute as String),
          CFGetTypeID(focused) == AXUIElementGetTypeID() else {
        return FocusedTextInputResult(state: "none", role: nil)
    }
    let element = focused as! AXUIElement
    AXUIElementSetMessagingTimeout(element, 0.5)
    let role = axString(element, kAXRoleAttribute as String) ?? ""
    let subrole = axString(element, kAXSubroleAttribute as String) ?? ""
    func settable(_ attribute: String) -> Bool {
        var value = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(element, attribute as CFString, &value) == .success && value.boolValue
    }
    let state = classifyFocusedTextInput(
        role: role,
        subrole: subrole,
        enabled: axAttribute(element, kAXEnabledAttribute as String) as? Bool,
        hasSelectedTextRange: axAttribute(element, kAXSelectedTextRangeAttribute as String) != nil,
        valueSettable: settable(kAXValueAttribute as String),
        selectedTextSettable: settable(kAXSelectedTextAttribute as String)
    )
    return FocusedTextInputResult(state: state, role: role.isEmpty ? nil : role)
}

// MARK: - Focused selection (selected-text AI actions)

/// Main only (specs/selected-text-ai-actions-v153-row-1409.md, "Replacing only the reviewed
/// selection"): the focused element's selected range and the SHA-256 of its selected text, read
/// through Accessibility. It never focuses, selects, clicks or types anything, and never returns text.
func focusedSelection(_ params: AppParams) throws -> FocusedSelectionResult {
    try requireAccessibility()
    let app = try resolveRunningApp(params.app)
    let application = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(application, 0.5)
    let none = FocusedSelectionResult(state: "none", role: nil, element: nil, location: nil, length: nil, sha256: nil)
    guard let focused = axAttribute(application, kAXFocusedUIElementAttribute as String),
          CFGetTypeID(focused) == AXUIElementGetTypeID() else {
        return none
    }
    let element = focused as! AXUIElement
    AXUIElementSetMessagingTimeout(element, 0.5)
    let role = axString(element, kAXRoleAttribute as String) ?? ""
    let subrole = axString(element, kAXSubroleAttribute as String) ?? ""
    var range = CFRange(location: 0, length: 0)
    var hasRange = false
    if let value = axAttribute(element, kAXSelectedTextRangeAttribute as String),
       CFGetTypeID(value) == AXValueGetTypeID(),
       AXValueGetValue(value as! AXValue, .cfRange, &range) {
        hasRange = true
    }
    let state = classifyFocusedSelection(role: role, subrole: subrole, hasSelectedTextRange: hasRange)
    guard state == "selection" else {
        return FocusedSelectionResult(state: state, role: role.isEmpty ? nil : role, element: nil, location: nil, length: nil, sha256: nil)
    }
    let text = axString(element, kAXSelectedTextAttribute as String) ?? ""
    let digest = SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    return FocusedSelectionResult(
        state: state,
        role: role.isEmpty ? nil : role,
        element: String(CFHash(element)),
        location: range.location,
        length: range.length,
        sha256: digest
    )
}

// MARK: - Batches

func wait(_ params: WaitParams) async throws -> ActionResult {
    let seconds = max(0, min(params.seconds, 10))
    try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
    return ActionResult(performed: "wait", x: nil, y: nil)
}

/// Runs one batch action; the same methods as single requests.
func runBatchAction(_ method: String, params: JSONValue) async throws -> JSONValue {
    switch method {
    case "click": return jsonValue(try await click(try decodeParams(ClickParams.self, from: params)))
    case "typeText": return jsonValue(try await typeText(try decodeParams(TypeTextParams.self, from: params)))
    case "pressKey": return jsonValue(try await pressKey(try decodeParams(PressKeyParams.self, from: params)))
    case "scroll": return jsonValue(try await scroll(try decodeParams(ScrollParams.self, from: params)))
    case "drag": return jsonValue(try await drag(try decodeParams(DragParams.self, from: params)))
    case "selectMenuItem": return jsonValue(try await selectMenuItem(try decodeParams(SelectMenuItemParams.self, from: params)))
    case "wait": return jsonValue(try await wait(try decodeParams(WaitParams.self, from: params)))
    default: throw HelperError.unknownMethod(method)
    }
}

func runBatch(_ params: BatchParams) async throws -> BatchResult {
    try validateBatch(params.actions)
    var results: [JSONValue] = []
    for (index, action) in params.actions.enumerated() {
        do {
            results.append(try await runBatchAction(action.method, params: batchActionParams(action, app: params.app)))
        } catch let error as HelperError {
            return BatchResult(completed: index, results: results, failedIndex: index, error: HelperErrorPayload(code: error.code, message: error.message))
        } catch {
            return BatchResult(completed: index, results: results, failedIndex: index, error: HelperErrorPayload(code: "internal", message: error.localizedDescription))
        }
        // Give the app a moment to react before the next action, as a person would.
        if index < params.actions.count - 1 { try await Task.sleep(nanoseconds: 80_000_000) }
    }
    return BatchResult(completed: results.count, results: results, failedIndex: nil, error: nil)
}

func requestPermission(_ params: RequestPermissionParams) -> RequestPermissionResult {
    switch params.kind {
    case .accessibility:
        let options = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
        return RequestPermissionResult(granted: AXIsProcessTrustedWithOptions(options))
    case .screenRecording:
        return RequestPermissionResult(granted: CGRequestScreenCaptureAccess())
    }
}

// MARK: - Dispatch

func handle(_ request: RequestEnvelope) async -> String {
    let observer = RequestPhaseObserver(requestID: request.id) { line in
        try FileHandle.standardError.write(contentsOf: Data(line.utf8))
    }
    observer.emit(.request, begin: true)
    defer { observer.emit(.request, begin: false) }
    do {
        switch request.method {
        case "ping":
            return encodeSuccess(id: request.id, result: ["pong": true])
        case "permissions":
            return encodeSuccess(id: request.id, result: currentPermissions())
        case "requestPermission":
            return encodeSuccess(id: request.id, result: requestPermission(try decodeParams(RequestPermissionParams.self, from: request.params)))
        case "resolveApp":
            let params = try decodeParams(AppParams.self, from: request.params)
            return encodeSuccess(id: request.id, result: try resolveApp(params.app))
        case "listApps":
            return encodeSuccess(id: request.id, result: listApps())
        case "hideOtherApps":
            return encodeSuccess(id: request.id, result: await hideOtherApps(try decodeParams(HideOtherAppsParams.self, from: request.params)))
        case "unhideApps":
            return encodeSuccess(id: request.id, result: await unhideApps(try decodeParams(UnhideAppsParams.self, from: request.params)))
        case "openApp":
            let params = try decodeParams(AppParams.self, from: request.params)
            return encodeSuccess(id: request.id, result: try await openApp(params.app))
        case "getAppState":
            return encodeSuccess(id: request.id, result: try await getAppState(try decodeParams(GetAppStateParams.self, from: request.params), observer: observer))
        case "screenshot":
            return encodeSuccess(id: request.id, result: try await takeScreenshot(try decodeParams(ScreenshotParams.self, from: request.params), observer: observer))
        case "click":
            let params = try decodeParams(ClickParams.self, from: request.params)
            let previous = NSWorkspace.shared.frontmostApplication
            var result = try await click(params)
            if result.background == nil {
                result.after = await observeAfterAction(params.app)
                if let app = try? resolveRunningApp(params.app) { await restoreFocusIfUserDidNotSwitch(target: app, previous: previous) }
            }
            return encodeSuccess(id: request.id, result: result)
        case "typeText":
            let params = try decodeParams(TypeTextParams.self, from: request.params)
            let previous = NSWorkspace.shared.frontmostApplication
            var result = try await typeText(params)
            if result.background == nil {
                result.after = await observeAfterAction(params.app)
                if let app = try? resolveRunningApp(params.app) { await restoreFocusIfUserDidNotSwitch(target: app, previous: previous) }
            }
            return encodeSuccess(id: request.id, result: result)
        case "pressKey":
            let params = try decodeParams(PressKeyParams.self, from: request.params)
            let previous = NSWorkspace.shared.frontmostApplication
            var result = try await pressKey(params)
            if result.background == nil {
                result.after = await observeAfterAction(params.app)
                if let app = try? resolveRunningApp(params.app) { await restoreFocusIfUserDidNotSwitch(target: app, previous: previous) }
            }
            return encodeSuccess(id: request.id, result: result)
        case "scroll":
            let params = try decodeParams(ScrollParams.self, from: request.params)
            let previous = NSWorkspace.shared.frontmostApplication
            var result = try await scroll(params)
            result.after = await observeAfterAction(params.app)
            if let app = try? resolveRunningApp(params.app) { await restoreFocusIfUserDidNotSwitch(target: app, previous: previous) }
            return encodeSuccess(id: request.id, result: result)
        case "drag":
            let params = try decodeParams(DragParams.self, from: request.params)
            let previous = NSWorkspace.shared.frontmostApplication
            var result = try await drag(params)
            result.after = await observeAfterAction(params.app)
            if let app = try? resolveRunningApp(params.app) { await restoreFocusIfUserDidNotSwitch(target: app, previous: previous) }
            return encodeSuccess(id: request.id, result: result)
        case "moveMouse":
            let params = try decodeParams(MoveMouseParams.self, from: request.params)
            let previous = NSWorkspace.shared.frontmostApplication
            var result = try await moveMouse(params)
            result.after = await observeAfterAction(params.app)
            if let app = try? resolveRunningApp(params.app) { await restoreFocusIfUserDidNotSwitch(target: app, previous: previous) }
            return encodeSuccess(id: request.id, result: result)
        case "findElements":
            return encodeSuccess(id: request.id, result: try await findElements(try decodeParams(FindElementsParams.self, from: request.params)))
        case "findText":
            return encodeSuccess(id: request.id, result: try await findText(try decodeParams(FindTextParams.self, from: request.params)))
        case "performAction":
            return encodeSuccess(id: request.id, result: try await performAction(try decodeParams(PerformActionParams.self, from: request.params)))
        case "readText":
            return encodeSuccess(id: request.id, result: try await readText(try decodeParams(ReadTextParams.self, from: request.params)))
        case "selectOption":
            return encodeSuccess(id: request.id, result: try await selectOption(try decodeParams(SelectOptionParams.self, from: request.params)))
        case "setValue":
            return encodeSuccess(id: request.id, result: try await setValue(try decodeParams(SetValueParams.self, from: request.params)))
        case "readClipboard":
            return encodeSuccess(id: request.id, result: readClipboard(try decodeParams(ReadClipboardParams.self, from: request.params)))
        case "writeClipboard":
            return encodeSuccess(id: request.id, result: try writeClipboard(try decodeParams(WriteClipboardParams.self, from: request.params)))
        case "listMenuItems":
            return encodeSuccess(id: request.id, result: try listMenuItems(try decodeParams(ListMenuItemsParams.self, from: request.params)))
        case "selectMenuItem":
            return encodeSuccess(id: request.id, result: try await selectMenuItem(try decodeParams(SelectMenuItemParams.self, from: request.params)))
        case "zoom":
            return encodeSuccess(id: request.id, result: try await zoom(try decodeParams(ZoomParams.self, from: request.params), observer: observer))
        case "listDisplays":
            return encodeSuccess(id: request.id, result: ListDisplaysResult(displays: currentDisplays()))
        case "moveWindowToDisplay":
            return encodeSuccess(id: request.id, result: try await moveWindowToDisplay(try decodeParams(MoveWindowToDisplayParams.self, from: request.params)))
        case "resolveRegion":
            return encodeSuccess(id: request.id, result: try resolveRegion(try decodeParams(ResolveRegionParams.self, from: request.params)))
        case "recognizeText":
            return encodeSuccess(id: request.id, result: try recognizeText(try decodeParams(RecognizeTextParams.self, from: request.params)))
        case "setFullScreen":
            return encodeSuccess(id: request.id, result: try await setFullScreen(try decodeParams(SetFullScreenParams.self, from: request.params)))
        case "wait":
            return encodeSuccess(id: request.id, result: try await wait(try decodeParams(WaitParams.self, from: request.params)))
        case "batch":
            return encodeSuccess(id: request.id, result: try await runBatch(try decodeParams(BatchParams.self, from: request.params)))
        case "frontmostWindow":
            return encodeSuccess(id: request.id, result: try frontmostWindow())
        case "insertFocusedText":
            return encodeSuccess(id: request.id, result: try await insertFocusedText(try decodeParams(InsertFocusedTextParams.self, from: request.params)))
        case "focusedTextInput":
            return encodeSuccess(id: request.id, result: try focusedTextInput(try decodeParams(AppParams.self, from: request.params)))
        case "focusedSelection":
            return encodeSuccess(id: request.id, result: try focusedSelection(try decodeParams(AppParams.self, from: request.params)))
        case "startDemonstrationInputCapture":
            return encodeSuccess(id: request.id, result: try startDemonstrationInputCapture(try decodeParams(DemonstrationInputCaptureStartParams.self, from: request.params)))
        case "drainDemonstrationInputCapture":
            return encodeSuccess(id: request.id, result: try drainDemonstrationInputCapture())
        case "stopDemonstrationInputCapture":
            return encodeSuccess(id: request.id, result: stopDemonstrationInputCapture(discard: false))
        case "discardDemonstrationInputCapture":
            _ = stopDemonstrationInputCapture(discard: true)
            return encodeSuccess(id: request.id, result: ["discarded": true])
        default:
            throw HelperError.unknownMethod(request.method)
        }
    } catch let error as HelperError {
        return encodeFailure(id: request.id, error: error)
    } catch {
        return encodeFailure(id: request.id, error: HelperError(code: "internal", message: error.localizedDescription))
    }
}

/// Reads requests on a background thread and handles them strictly one at a time, so input
/// actions never interleave. The main thread runs the run loop that AppKit notifications need.
func startRequestLoop() {
    let thread = Thread {
        while let line = readLine(strippingNewline: true) {
            if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
            let request: RequestEnvelope
            do {
                request = try parseRequestLine(line)
            } catch let error as HelperError {
                writeLine(encodeFailure(id: nil, error: error))
                continue
            } catch {
                continue
            }
            let done = DispatchSemaphore(value: 0)
            Task {
                writeLine(await handle(request))
                done.signal()
            }
            done.wait()
        }
        // The owner closed stdin: exit without leaving anything behind.
        exit(0)
    }
    thread.name = "computer-use-requests"
    thread.start()
}

signal(SIGPIPE, SIG_IGN)
// Connect to the window server (ScreenCaptureKit and CGEvent need it) without a Dock icon or menu bar.
let application = NSApplication.shared
application.setActivationPolicy(.prohibited)
let osVersion = ProcessInfo.processInfo.operatingSystemVersion
writeLine(encodeLine(ReadyLine(osVersion: "\(osVersion.majorVersion).\(osVersion.minorVersion).\(osVersion.patchVersion)")))
startRequestLoop()
RunLoop.main.run()

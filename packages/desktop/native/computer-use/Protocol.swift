// Orvlet Computer Use helper: wire protocol and pure logic.
//
// Everything in this file is free of AppKit, Accessibility and ScreenCaptureKit calls so it can be
// unit tested on its own (see protocol-tests.swift). The protocol is specified in
// specs/computer-use.md; keep the two in step.
//
// Transport: the helper is spawned by the Orvlet desktop main process with piped stdio. Requests
// arrive on stdin and responses leave on stdout, one JSON object per line (UTF-8, "\n"
// terminated). JSON string escaping guarantees a payload never contains a raw newline. Diagnostics
// go to stderr. There is no socket and no network listener.

import Foundation

let computerUseProtocolVersion = 6
let computerUseHelperVersion = "6.0.0"
/// Upper bound on one encoded response line. A scaled screenshot is far below this.
let computerUseMaxLineBytes = 32 * 1024 * 1024

// MARK: - JSON value

/// A decoded JSON value, used for the untyped `params` field of a request.
enum JSONValue: Codable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .bool(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .string(let value): try container.encode(value)
        case .array(let value): try container.encode(value)
        case .object(let value): try container.encode(value)
        }
    }
}

// MARK: - Envelope

struct RequestEnvelope: Decodable {
    let id: Int
    let method: String
    let params: JSONValue?
}

/// Seconds get_app_state, screenshot and zoom give ScreenCaptureKit to list the windows and
/// capture one, together.
let captureBudgetSeconds = 10.0

/// Settles once: the first of the work and the deadline wins, the other is ignored.
final class FirstSettle: @unchecked Sendable {
    private let lock = NSLock()
    private var settled = false

    func claim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if settled { return false }
        settled = true
        return true
    }
}

/// Wraps a value that crosses from the abandoned-or-finished work task to the caller.
struct Delivered<T>: @unchecked Sendable {
    let value: T
}

/// Runs `work` and throws `timeoutError` once `seconds` have passed, returning at that moment even
/// when `work` ignores cancellation (a ScreenCaptureKit completion that never arrives). A task
/// group would wait for its stalled child before returning, so the deadline would not hold; here
/// the abandoned work is cancelled and its late answer discarded (specs/computer-use.md, "App state").
func withDeadline<T>(seconds: Double, timeoutError: HelperError, _ work: @escaping @Sendable () async throws -> T) async throws -> T {
    let delivered: Delivered<T> = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Delivered<T>, Error>) in
        let first = FirstSettle()
        let timer = Task {
            try? await Task.sleep(nanoseconds: UInt64(max(0, seconds) * 1_000_000_000))
            if first.claim() { continuation.resume(throwing: timeoutError) }
        }
        let worker = Task {
            do {
                let value = try await work()
                if first.claim() {
                    timer.cancel()
                    continuation.resume(returning: Delivered(value: value))
                }
            } catch {
                if first.claim() {
                    timer.cancel()
                    continuation.resume(throwing: error)
                }
            }
        }
        // Cancel the work as soon as the deadline wins; it may still finish later (ignored).
        Task {
            _ = await timer.result
            worker.cancel()
        }
    }
    return delivered.value
}

struct HelperErrorPayload: Codable, Equatable {
    let code: String
    let message: String
}

/// A failure the helper reports to its caller. `code` is part of the protocol; `message` is
/// English text for logs and for the model.
struct HelperError: Error, Equatable {
    let code: String
    let message: String

    static func invalidRequest(_ message: String) -> HelperError {
        HelperError(code: "invalid_request", message: message)
    }
    static func unknownMethod(_ method: String) -> HelperError {
        HelperError(code: "unknown_method", message: "Unknown method '\(method)'.")
    }
    static func appNotFound(_ app: String) -> HelperError {
        HelperError(code: "app_not_found", message: "No running app matches '\(app)'. Call list_apps or open_app first.")
    }
    static let accessibilityMissing = HelperError(
        code: "accessibility_permission_missing",
        message: "Orvlet does not have Accessibility permission. Grant it in System Settings > Privacy & Security > Accessibility."
    )
    static let screenRecordingMissing = HelperError(
        code: "screen_recording_permission_missing",
        message: "Orvlet does not have Screen Recording permission. Grant it in System Settings > Privacy & Security > Screen & System Audio Recording."
    )
}

/// Polls a requested full-screen state and succeeds only after Accessibility reports it.
/// `readState` may return nil while Accessibility cannot read the current window state.
func waitForFullScreenTransition(
    requested: Bool,
    pollCount: Int,
    pollIntervalNanoseconds: UInt64,
    readState: () -> Bool?,
    sleep: (UInt64) async throws -> Void
) async throws -> Bool {
    let boundedPollCount = max(1, pollCount)
    var lastObservedState: Bool?

    for poll in 0..<boundedPollCount {
        if let observedState = readState() {
            lastObservedState = observedState
            if observedState == requested { return observedState }
        }
        if poll + 1 < boundedPollCount {
            try await sleep(pollIntervalNanoseconds)
        }
    }

    guard let lastObservedState else {
        throw HelperError(
            code: "full_screen_state_unavailable",
            message: "The helper could not read the window's full-screen state after the request. Refresh app state before acting."
        )
    }
    let lastState = lastObservedState ? "in full screen" : "not in full screen"
    throw HelperError(
        code: "full_screen_transition_timeout",
        message: "The requested full-screen state was not confirmed before timeout; the last observed state was \(lastState). Refresh app state before acting."
    )
}

/// Decodes the params of a request into a typed struct. Missing params decode as `{}`.
func decodeParams<T: Decodable>(_ type: T.Type, from params: JSONValue?) throws -> T {
    let value = params ?? .object([:])
    do {
        let data = try JSONEncoder().encode(value)
        return try JSONDecoder().decode(T.self, from: data)
    } catch let error as DecodingError {
        throw HelperError.invalidRequest("Invalid params: \(describeDecodingError(error))")
    }
}

func describeDecodingError(_ error: DecodingError) -> String {
    switch error {
    case .keyNotFound(let key, _): return "missing field '\(key.stringValue)'"
    case .typeMismatch(_, let context): return "wrong type at '\(codingPathString(context.codingPath))'"
    case .valueNotFound(_, let context): return "missing value at '\(codingPathString(context.codingPath))'"
    case .dataCorrupted(let context): return context.debugDescription
    @unknown default: return "undecodable params"
    }
}

private func codingPathString(_ path: [CodingKey]) -> String {
    path.map(\.stringValue).joined(separator: ".")
}

/// Parses one request line. Throws `HelperError` with code `invalid_request` for malformed input.
func parseRequestLine(_ line: String) throws -> RequestEnvelope {
    guard let data = line.data(using: .utf8), !data.isEmpty else {
        throw HelperError.invalidRequest("Empty request line.")
    }
    do {
        return try JSONDecoder().decode(RequestEnvelope.self, from: data)
    } catch let error as DecodingError {
        throw HelperError.invalidRequest("Malformed request: \(describeDecodingError(error))")
    }
}

private struct SuccessLine<T: Encodable>: Encodable {
    let type = "response"
    let id: Int
    let ok = true
    let result: T
}

private struct FailureLine: Encodable {
    let type = "response"
    let id: Int?
    let ok = false
    let error: HelperErrorPayload
}

struct ReadyLine: Encodable {
    let type = "ready"
    let protocolVersion = computerUseProtocolVersion
    let helperVersion = computerUseHelperVersion
    let osVersion: String
}

private let lineEncoder: JSONEncoder = {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return encoder
}()

/// Encodes a value as one protocol line without the trailing newline.
func encodeLine<T: Encodable>(_ value: T) -> String {
    guard let data = try? lineEncoder.encode(value), let text = String(data: data, encoding: .utf8) else {
        return #"{"error":{"code":"internal","message":"Response encoding failed."},"ok":false,"type":"response"}"#
    }
    return text
}

func encodeSuccess<T: Encodable>(id: Int, result: T) -> String {
    let line = encodeLine(SuccessLine(id: id, result: result))
    if line.utf8.count > computerUseMaxLineBytes {
        return encodeFailure(id: id, error: HelperError(code: "response_too_large", message: "The response exceeded the protocol line limit."))
    }
    return line
}

func encodeFailure(id: Int?, error: HelperError) -> String {
    encodeLine(FailureLine(id: id, error: HelperErrorPayload(code: error.code, message: error.message)))
}

// MARK: - Params

struct AppParams: Decodable {
    let app: String
}

struct GetAppStateParams: Decodable {
    let app: String
    let screenshot: Bool?
    let maxElements: Int?
    let maxImageEdge: Int?
}

struct ScreenshotParams: Decodable {
    let app: String
    let maxImageEdge: Int?
    /// Captures this exact window (from `listApps` or `frontmostWindow`) instead of the target window.
    let windowId: Int?
    /// A capture for Orvlet itself (live-preview refresh, Appshot), not for the agent: it leaves the
    /// app's coordinate mapping and element snapshot untouched. Since one helper serves both, a
    /// preview frame at its own size must not change the space the agent's x/y are read in.
    let observeOnly: Bool?
}

struct ReadClipboardParams: Decodable {
    let maxChars: Int?
}

struct WriteClipboardParams: Decodable {
    let text: String
}

struct ListMenuItemsParams: Decodable {
    let app: String
    let path: [String]?
}

struct SelectMenuItemParams: Decodable {
    let app: String
    let path: [String]
}

struct ZoomParams: Decodable {
    let app: String
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let maxImageEdge: Int?
}

struct MoveWindowToDisplayParams: Decodable {
    let app: String
    let displayId: Int
}

struct ResolveRegionParams: Decodable {
    let app: String
    let elementIndex: Int?
    let x: Double?
    let y: Double?
    let width: Double?
    let height: Double?
}

struct ResolveRegionResult: Codable, Equatable {
    let rect: Rect
    /// Window coordinates were mapped through the window's live position because it moved since
    /// the latest state or screenshot (specs/computer-use.md, "Teach mode").
    var windowMoved: Bool? = nil
    /// For an element index: what was outlined, so the model can check it is the control its note
    /// describes (specs/computer-use.md, "Teach mode", "What was outlined").
    var element: OutlinedElement? = nil
}

struct OutlinedElement: Codable, Equatable {
    let role: String
    let label: String?
}

/// The element's label for the model: its title, else its description, trimmed to 80 characters.
/// Never its value, so the contents of a secure field cannot leak.
func outlinedElement(role: String?, title: String?, description: String?) -> OutlinedElement {
    let label = [title, description]
        .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
        .first { !$0.isEmpty }
        .map { $0.count > 80 ? String($0.prefix(79)) + "…" : $0 }
    return OutlinedElement(role: role?.isEmpty == false ? role! : "AXUnknown", label: label)
}

/// The mapping for window coordinates after the window moved: the same scale, the origin shifted
/// by how far the window moved since the mapping was taken. nil when it moved less than half a
/// point (the mapping still holds).
func followMovedWindow(_ mapping: CoordinateMapping, mappedWindowOrigin: (x: Double, y: Double), currentWindowOrigin: (x: Double, y: Double)) -> CoordinateMapping? {
    let dx = currentWindowOrigin.x - mappedWindowOrigin.x
    let dy = currentWindowOrigin.y - mappedWindowOrigin.y
    guard abs(dx) >= 0.5 || abs(dy) >= 0.5 else { return nil }
    return CoordinateMapping(windowOriginX: mapping.windowOriginX + dx, windowOriginY: mapping.windowOriginY + dy, scale: mapping.scale)
}

/// A region in window coordinates (the model's space) as global screen points.
func windowRegionToGlobal(_ mapping: CoordinateMapping, x: Double, y: Double, width: Double, height: Double) -> Rect {
    let safeScale = mapping.scale > 0 ? mapping.scale : 1
    let origin = mapping.toGlobal(x: x, y: y)
    return Rect(x: origin.x.rounded(), y: origin.y.rounded(), width: (width / safeScale).rounded(), height: (height / safeScale).rounded())
}

struct SetFullScreenParams: Decodable {
    let app: String
    let fullScreen: Bool
}

struct WaitParams: Decodable {
    let seconds: Double
}

struct BatchAction: Decodable {
    let method: String
    let params: JSONValue?
}

struct BatchParams: Decodable {
    let app: String
    let actions: [BatchAction]
}

enum MouseButton: String, Codable {
    case left, right, middle
}

struct ClickParams: Decodable {
    let app: String
    let elementIndex: Int?
    let x: Double?
    let y: Double?
    let button: MouseButton?
    let clickCount: Int?
    let background: Bool?
    /// Modifier keys held during the click (`cmd`, `shift`, `option`, `ctrl`); foreground only.
    var modifiers: [String]? = nil
}

struct TypeTextParams: Decodable {
    let app: String
    let text: String
    let background: Bool?
    let elementIndex: Int?
}

struct PressKeyParams: Decodable {
    let app: String
    let key: String
    /// Presses the combo this many times (1-50, default 1), stopping if the app loses the front.
    var repeatCount: Int? = nil
    /// Row 2467: post the keys to the approved window's process without activating or raising it.
    var background: Bool? = nil
}

let maxKeyRepeat = 50

enum ScrollDirection: String, Codable {
    case up, down, left, right
}

struct ScrollParams: Decodable {
    let app: String
    let direction: ScrollDirection
    let amount: Int?
    let elementIndex: Int?
    let x: Double?
    let y: Double?
    /// Modifier keys held during the scroll (`shift` scrolls sideways in many apps, `cmd` zooms).
    var modifiers: [String]? = nil
}

struct DragParams: Decodable {
    let app: String
    let fromX: Double
    let fromY: Double
    let toX: Double
    let toY: Double
}

enum PermissionKind: String, Codable {
    case accessibility
    case screenRecording
}

struct RequestPermissionParams: Decodable {
    let kind: PermissionKind
}

struct DemonstrationInputCaptureStartParams: Decodable {
    let hostBundleIds: [String]?
    let hostProcessIds: [Int]?
}

enum DemonstrationInputKind: String, Codable {
    case click
    case key
    case textEntry = "text-entry"
    case scroll
}

/// Action metadata only. This wire type intentionally has no field for text, characters or values.
struct DemonstrationInputEvent: Codable, Equatable {
    let at: Double
    let app: String
    let bundleId: String?
    let windowTitle: String?
    let kind: DemonstrationInputKind
    let button: String?
    let key: String?
    let modifiers: [String]?
    let direction: String?
    let x: Double?
    let y: Double?
}

struct DemonstrationInputEventBatch: Codable, Equatable {
    let events: [DemonstrationInputEvent]
    let dropped: Int
}

// MARK: - Results

struct PermissionsResult: Codable, Equatable {
    let accessibility: Bool
    let screenRecording: Bool
}

struct Rect: Codable, Equatable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

enum DemonstrationKeyDisposition: Equatable {
    case skip
    case textEntry
    case key(String, [String])
}

private let demonstrationSpecialKeys: [UInt16: String] = [
    36: "Return", 48: "Tab", 51: "Delete", 53: "Escape", 115: "Home", 116: "Page Up",
    117: "Forward Delete", 119: "End", 121: "Page Down", 123: "Arrow Left", 124: "Arrow Right",
    125: "Arrow Down", 126: "Arrow Up", 96: "F5", 97: "F6", 98: "F7", 99: "F3", 100: "F8",
    101: "F9", 103: "F11", 109: "F10", 111: "F12", 118: "F4", 120: "F2", 122: "F1",
]

private let demonstrationShortcutKeys: [UInt16: String] = [
    0: "A", 1: "S", 2: "D", 3: "F", 4: "H", 5: "G", 6: "Z", 7: "X", 8: "C", 9: "V", 11: "B",
    12: "Q", 13: "W", 14: "E", 15: "R", 16: "Y", 17: "T", 18: "1", 19: "2", 20: "3", 21: "4",
    22: "6", 23: "5", 24: "=", 25: "9", 26: "7", 27: "-", 28: "8", 29: "0", 30: "]", 31: "O",
    32: "U", 33: "[", 34: "I", 35: "P", 37: "L", 38: "J", 39: "'", 40: "K", 41: ";", 42: "\\",
    43: ",", 44: "/", 45: "N", 46: "M", 47: ".", 49: "Space", 50: "`",
]

/// Decide what a keyboard event may contribute without retaining printable input or field contents.
func demonstrationKeyDisposition(keyCode: UInt16, modifiers: [String], hasPrintableCharacters: Bool, secureField: Bool?) -> DemonstrationKeyDisposition {
    // Fail closed when the helper cannot inspect focus. A secure field suppresses even deletion and
    // navigation events so activity inside password fields is absent from the demonstration.
    guard secureField == false else { return .skip }
    let safeModifiers = ["Command", "Control", "Option", "Shift"].filter { modifiers.contains($0) }
    if let key = demonstrationSpecialKeys[keyCode] { return .key(key, safeModifiers) }
    if safeModifiers.contains("Command") || safeModifiers.contains("Control"),
       let key = demonstrationShortcutKeys[keyCode] {
        return .key(key, safeModifiers)
    }
    // Shift and Option commonly change typed characters; they must not expose the resulting key.
    return hasPrintableCharacters ? .textEntry : .skip
}

/// Converts a global screen point to a bounded, portable position inside one window.
func demonstrationWindowPoint(screenX: Double, screenY: Double, frame: Rect) -> (x: Double, y: Double)? {
    guard frame.width > 0, frame.height > 0,
          screenX >= frame.x, screenY >= frame.y,
          screenX <= frame.x + frame.width, screenY <= frame.y + frame.height else { return nil }
    return (
        max(0, min(1, (screenX - frame.x) / frame.width)),
        max(0, min(1, (screenY - frame.y) / frame.height))
    )
}

struct WindowInfo: Codable, Equatable {
    let windowId: Int
    let title: String?
    let frame: Rect
    let onScreen: Bool
    /// The display that shows most of the window, when it is on a display.
    var displayId: Int? = nil
}

/// The exact window an approved app state was taken from (row 2467). The helper re-reads this before
/// every background input so an action cannot land in a different window, a moved window or another
/// process that reused the same app name.
struct WindowIdentity: Codable, Equatable {
    let pid: Int32
    let windowNumber: Int
    let title: String?
    let frame: Rect
}

/// The window-server entry whose frame (and title, when both are known) matches the Accessibility window.
func matchingWindowInfo(_ windows: [WindowInfo], frame: Rect, title: String?) -> WindowInfo? {
    let tolerance = 1.0
    let sameFrame = windows.filter {
        abs($0.frame.x - frame.x) <= tolerance && abs($0.frame.y - frame.y) <= tolerance
            && abs($0.frame.width - frame.width) <= tolerance && abs($0.frame.height - frame.height) <= tolerance
    }
    if let title, let named = sameFrame.first(where: { $0.title == title }) { return named }
    return sameFrame.first
}

/// Whether the approved window still exists for the same process at the same place, and (when both
/// titles are readable) is still the same window. A moved, resized, replaced or closed window fails.
func windowIdentityMatches(_ approved: WindowIdentity, pid: Int32, windows: [WindowInfo], frame: Rect, title: String?) -> Bool {
    guard approved.pid == pid else { return false }
    guard let current = windows.first(where: { $0.windowId == approved.windowNumber }) else { return false }
    let tolerance = 1.0
    let same = { (a: Rect, b: Rect) in
        abs(a.x - b.x) <= tolerance && abs(a.y - b.y) <= tolerance
            && abs(a.width - b.width) <= tolerance && abs(a.height - b.height) <= tolerance
    }
    // The Accessibility window and the window-server entry must both still be the approved frame.
    guard same(frame, approved.frame), same(current.frame, approved.frame) else { return false }
    if let approvedTitle = approved.title, let title, approvedTitle != title { return false }
    if let currentTitle = current.title, let title, currentTitle != title { return false }
    return true
}

/// Background key input carries no Command modifier: those shortcuts belong to the foreground and to
/// the user's own menu handling (row 2467).
func backgroundKeySupported(_ combo: KeyCombo) -> Bool {
    !combo.command && !combo.function
}

/// Whether focus may be returned to the app that was frontmost before a foreground action. The user
/// switched apps while the action ran (the frontmost app is now neither the target nor the app that
/// was frontmost before it): their choice wins, so nothing is restored (row 2467).
func shouldRestoreFocus(previousPid: Int32?, targetPid: Int32, frontmostAfter: Int32?, previousRunning: Bool) -> Bool {
    guard previousRunning, let previousPid, previousPid != targetPid else { return false }
    return frontmostAfter == targetPid
}

struct AppInfo: Codable, Equatable {
    let name: String
    let bundleId: String?
    let pid: Int
    let active: Bool
    let hidden: Bool
    let windows: [WindowInfo]
}

struct ListAppsResult: Codable {
    let apps: [AppInfo]
}

/// `hideOtherApps` / `unhideApps` (row 1885): foreground control hides the other regular apps and
/// restores exactly the ones it hid.
struct HideOtherAppsParams: Decodable {
    let keepPids: [Int]
}

struct HideOtherAppsResult: Codable, Equatable {
    let hiddenPids: [Int]
}

struct UnhideAppsParams: Decodable {
    let pids: [Int]
}

struct UnhideAppsResult: Codable, Equatable {
    let unhiddenPids: [Int]
}

struct ElementInfo: Codable, Equatable {
    let index: Int
    let parent: Int?
    let depth: Int
    let role: String
    let subrole: String?
    let title: String?
    let value: String?
    let description: String?
    let identifier: String?
    /// In the snapshot's coordinate space (see `CoordinateMapping`).
    let frame: Rect?
    let actions: [String]
    let enabled: Bool?
    let focused: Bool?
}

struct ScreenshotPayload: Codable, Equatable {
    let mimeType: String
    let data: String
    let width: Int
    let height: Int
}

struct AppStateResult: Codable {
    let snapshotId: Int
    let app: AppInfo
    let windowTitle: String?
    /// Size of the window in the snapshot coordinate space.
    let windowWidth: Double
    let windowHeight: Double
    let coordinateSpace: String
    let elements: [ElementInfo]
    let truncated: Bool
    let screenshot: ScreenshotPayload?
    let screenshotError: HelperErrorPayload?
    /// True when the app stopped answering Accessibility requests during the walk; the elements
    /// read before that are returned and `truncated` is true. Omitted otherwise.
    var unresponsive: Bool? = nil
}

struct ScreenshotResult: Codable {
    let app: AppInfo
    let windowTitle: String?
    let coordinateSpace: String
    let screenshot: ScreenshotPayload
}

struct ActionResult: Codable, Equatable {
    let performed: String
    let x: Double?
    let y: Double?
    /// Set only on the explicit background accessibility branch (row 1389).
    var background: BackgroundActionObservation? = nil
    /// What the target looked like just after a foreground action (action verification).
    var after: ActionObservation? = nil
}

// MARK: - Background action observation (row 1389)

/// The state around one background accessibility action, read just before the action and again
/// after a short settle. The background branch sends no activation, raise, focus, pointer, key or
/// pasteboard operation, so a difference was made by the target app (it may activate itself in
/// response to AXPress) or by the user. It is reported to the caller, never corrected.
struct BackgroundActionSnapshot: Equatable {
    let frontmostPid: Int32?
    let frontmostName: String?
    let pasteboardChangeCount: Int
    let pointerX: Double
    let pointerY: Double
    let targetTerminated: Bool
}

struct BackgroundActionObservation: Codable, Equatable {
    let frontmostAppBefore: String?
    let frontmostAppAfter: String?
    /// The frontmost app is a different process after the action.
    let frontmostChanged: Bool
    /// The target app was not frontmost before and is frontmost after the action.
    let targetBecameFrontmost: Bool
    /// The pointer moved by more than half a point while the action ran.
    let pointerMoved: Bool
    /// The general pasteboard's change count moved while the action ran.
    let clipboardChanged: Bool
    /// The target app quit while the action ran.
    let targetTerminated: Bool
}

/// How long the helper waits after a background action before reading the state again, so that a
/// target app that activates itself in response is seen and reported.
let backgroundActionSettleNanoseconds: UInt64 = 150_000_000

func observeBackgroundAction(
    before: BackgroundActionSnapshot,
    after: BackgroundActionSnapshot,
    targetPid: Int32
) -> BackgroundActionObservation {
    let frontmostChanged = before.frontmostPid != after.frontmostPid
    let pointerMoved = abs(before.pointerX - after.pointerX) > 0.5 || abs(before.pointerY - after.pointerY) > 0.5
    return BackgroundActionObservation(
        frontmostAppBefore: before.frontmostName,
        frontmostAppAfter: after.frontmostName,
        frontmostChanged: frontmostChanged,
        targetBecameFrontmost: before.frontmostPid != targetPid && after.frontmostPid == targetPid,
        pointerMoved: pointerMoved,
        clipboardChanged: before.pasteboardChangeCount != after.pasteboardChangeCount,
        targetTerminated: after.targetTerminated
    )
}

/// The error for a background action whose target app quit before the action completed.
func backgroundTargetTerminatedError(appName: String) -> HelperError {
    HelperError(
        code: "app_terminated",
        message: "\(appName) quit before the background action completed. No pointer or keyboard event was sent."
    )
}

struct ResolveAppResult: Codable, Equatable {
    let name: String
    let bundleId: String?
    let pid: Int?
    let running: Bool
}

struct RequestPermissionResult: Codable {
    let granted: Bool
}

struct ClipboardReadResult: Codable, Equatable {
    let text: String?
    let types: [String]
    /// Characters of the full text (before truncation); 0 when there is no text or it is concealed.
    let characters: Int
    let truncated: Bool
    let concealed: Bool
}

struct ClipboardWriteResult: Codable, Equatable {
    let performed: String
    let characters: Int
}

struct MenuItemInfo: Codable, Equatable {
    let title: String
    let enabled: Bool
    let checked: Bool?
    let shortcut: String?
    let hasSubmenu: Bool
}

struct ListMenuItemsResult: Codable, Equatable {
    let path: [String]
    let items: [MenuItemInfo]
}

struct SelectMenuItemResult: Codable, Equatable {
    let performed: String
    let path: [String]
    /// What changed around the accessibility press (row 1389); menu selection never activates.
    var background: BackgroundActionObservation? = nil
}

struct ZoomResult: Codable {
    let app: AppInfo
    /// The captured region in window coordinates after clamping.
    let region: Rect
    let coordinateSpace: String
    let screenshot: ScreenshotPayload
}

struct DisplayInfo: Codable, Equatable {
    let displayId: Int
    let name: String
    /// Global points, origin at the top-left of the main display.
    let frame: Rect
    let visibleFrame: Rect
    let scale: Double
    let main: Bool
}

struct ListDisplaysResult: Codable, Equatable {
    let displays: [DisplayInfo]
}

struct MoveWindowResult: Codable, Equatable {
    let performed: String
    let displayId: Int
    let frame: Rect
}

struct SetFullScreenResult: Codable, Equatable {
    let performed: String
    let fullScreen: Bool
    let frame: Rect?
}

struct DragResult: Codable, Equatable {
    let performed: String
    let x: Double
    let y: Double
    /// Whether the drop point lies inside the target window.
    let droppedInside: Bool
    /// What the target looked like just after the drag (action verification).
    var after: ActionObservation? = nil
}

struct FrontmostWindowResult: Codable {
    let app: AppInfo
    let window: WindowInfo?
}

/// `focusedTextInput` (protocol 5, Main only): whether the app's focused element takes typed text.
struct FocusedTextInputResult: Codable, Equatable {
    /// `editable` (an enabled text control), `secure` (a password field) or `none`.
    let state: String
    let role: String?
}

/// `focusedSelection` (Main only, specs/selected-text-ai-actions-v153-row-1409.md): the focused
/// element's selected range and the SHA-256 of its selected text, never the text itself. Main
/// compares two readings to replace a Services selection only while it is still the reviewed one.
/// Additive to protocol 5: an older helper answers `unknown_method`, which Main treats as
/// "cannot confirm the selection".
struct FocusedSelectionResult: Codable, Equatable {
    /// `selection` (a readable selected range), `secure` (a password field) or `none`.
    let state: String
    let role: String?
    /// Opaque identity of the focused element within its app (equal readings name the same element).
    let element: String?
    let location: Int?
    let length: Int?
    /// Lowercase hex SHA-256 of the selected text's UTF-8 bytes.
    let sha256: String?
}

/// A secure field never reports a selection; otherwise any focused element with a selected range does.
func classifyFocusedSelection(role: String, subrole: String, hasSelectedTextRange: Bool) -> String {
    let secure: Set<String> = ["AXSecureTextField", "AXPasswordField"]
    if secure.contains(role) || secure.contains(subrole) { return "secure" }
    return hasSelectedTextRange ? "selection" : "none"
}

/// The ordinary text-control roles dictated text may be typed into.
let dictationTextRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]

/// Global dictation (specs/global-transcription-hotkey.md, "Delivery"): a password field is never
/// typed into, and neither is anything that does not take text (a list, a canvas, a button), where
/// typed characters would act as shortcuts. Web and custom editors count as editable when they keep
/// a text selection and let it or their value be set.
func classifyFocusedTextInput(
    role: String,
    subrole: String,
    enabled: Bool?,
    hasSelectedTextRange: Bool,
    valueSettable: Bool,
    selectedTextSettable: Bool
) -> String {
    let secure: Set<String> = ["AXSecureTextField", "AXPasswordField"]
    if secure.contains(role) || secure.contains(subrole) { return "secure" }
    if enabled == false { return "none" }
    if dictationTextRoles.contains(role) && (hasSelectedTextRange || valueSettable || selectedTextSettable) { return "editable" }
    if hasSelectedTextRange && (valueSettable || selectedTextSettable) { return "editable" }
    return "none"
}

/// `insertFocusedText` (Main only, specs/global-transcription-hotkey.md, "Delivery"): puts dictated
/// text into the app's focused text element and reports whether it verifiably arrived. It first sets
/// the element's `AXSelectedText` (no keystrokes, so an app that drops early key events cannot lose
/// the start of the text); when the element does not take that, it types the text as keystrokes.
/// Either way the element's character count and selection are measured before and after, so a
/// partial delivery is reported instead of being called a success. The text is never returned.
/// Additive to protocol 5: an older helper answers `unknown_method`, and Main then uses `typeText`.
struct InsertFocusedTextParams: Decodable {
    let app: String
    let text: String
}

struct InsertFocusedTextResult: Codable, Equatable {
    /// True only when the measurement shows the whole text at the insertion point.
    let inserted: Bool
    /// `accessibility` or `keystrokes` when inserted; otherwise how it ended: `unverified` (the
    /// element changed, but not by exactly the text), `no_text_field`, `secure_field`.
    let method: String?
    let reason: String?
}

/// The focused element's length and selection in UTF-16 units, as Accessibility reports them.
struct FocusedTextMeasure: Equatable {
    let characters: Int
    let selectionLocation: Int
    let selectionLength: Int
}

enum FocusedInsertionOutcome: Equatable {
    /// The selection was replaced by exactly `insertedUnits` units and the caret follows them.
    case landed
    /// As `landed`, but the inserted text is left selected; the caller moves the caret after it.
    case landedSelected
    /// Nothing changed: the element ignored the insertion (safe to try another way).
    case unchanged
    /// Something else changed (a partial or altered insertion); never insert again on top of it.
    case altered
}

func focusedInsertionOutcome(before: FocusedTextMeasure, after: FocusedTextMeasure, insertedUnits: Int) -> FocusedInsertionOutcome {
    if after == before { return insertedUnits == 0 ? .landed : .unchanged }
    let expectedCharacters = before.characters - before.selectionLength + insertedUnits
    if after.characters == expectedCharacters,
       after.selectionLocation == before.selectionLocation + insertedUnits,
       after.selectionLength == 0 {
        return .landed
    }
    if after.characters == expectedCharacters,
       after.selectionLocation == before.selectionLocation,
       after.selectionLength == insertedUnits {
        return .landedSelected
    }
    return .altered
}

struct BatchResult: Codable {
    let completed: Int
    let results: [JSONValue]
    let failedIndex: Int?
    let error: HelperErrorPayload?
}

// MARK: - Coordinate mapping

/// Maps the coordinates the model sees to global screen points.
///
/// The model works in "window pixels": the origin is the top-left corner of the target window and
/// one unit is one pixel of the latest screenshot of that window. Without a screenshot one unit is
/// one screen point. Element frames in `get_app_state` use the same space, so a model that reads a
/// frame or a screenshot can click at it without further conversion.
struct CoordinateMapping: Equatable {
    /// Global top-left of the window in screen points (origin at the top-left of the main display).
    let windowOriginX: Double
    let windowOriginY: Double
    /// Screenshot pixels per screen point; 1 when no screenshot was taken.
    let scale: Double

    var spaceName: String {
        scale == 1 ? "window points (origin at the window's top-left)" : "screenshot pixels (origin at the window's top-left)"
    }

    func toGlobal(x: Double, y: Double) -> (x: Double, y: Double) {
        let safeScale = scale > 0 ? scale : 1
        return (windowOriginX + x / safeScale, windowOriginY + y / safeScale)
    }

    func fromGlobal(_ rect: Rect) -> Rect {
        Rect(
            x: ((rect.x - windowOriginX) * scale).rounded(),
            y: ((rect.y - windowOriginY) * scale).rounded(),
            width: (rect.width * scale).rounded(),
            height: (rect.height * scale).rounded()
        )
    }
}

/// Target pixel size for a screenshot whose longest edge is capped at `maxEdge`, never upscaling
/// beyond the window's native backing resolution.
func scaledImageSize(pointWidth: Double, pointHeight: Double, backingScale: Double, maxEdge: Int) -> (width: Int, height: Int) {
    let nativeWidth = max(1, pointWidth * max(backingScale, 1))
    let nativeHeight = max(1, pointHeight * max(backingScale, 1))
    let longest = max(nativeWidth, nativeHeight)
    let factor = longest > Double(maxEdge) ? Double(maxEdge) / longest : 1
    return (max(1, Int((nativeWidth * factor).rounded())), max(1, Int((nativeHeight * factor).rounded())))
}

// MARK: - App matching

struct AppCandidate: Equatable {
    let name: String
    let bundleId: String?
    let pid: Int
    let regular: Bool
}

/// Resolves the `app` argument: `pid:<n>`, an exact bundle identifier, or an app name (case and
/// ".app" suffix insensitive). Regular (Dock) apps win over background apps with the same name.
func matchApp(_ query: String, in candidates: [AppCandidate]) -> AppCandidate? {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return nil }
    if trimmed.lowercased().hasPrefix("pid:"), let pid = Int(trimmed.dropFirst(4)) {
        return candidates.first { $0.pid == pid }
    }
    let ordered = candidates.filter(\.regular) + candidates.filter { !$0.regular }
    if let byBundle = ordered.first(where: { $0.bundleId?.caseInsensitiveCompare(trimmed) == .orderedSame }) {
        return byBundle
    }
    var name = trimmed
    if name.lowercased().hasSuffix(".app") { name = String(name.dropLast(4)) }
    return ordered.first { $0.name.caseInsensitiveCompare(name) == .orderedSame }
}

// MARK: - Keys

struct KeyCombo: Equatable {
    let keyCode: UInt16
    let command: Bool
    let shift: Bool
    let option: Bool
    let control: Bool
    let function: Bool
}

/// ANSI virtual key codes (Carbon `kVK_*`). Letter shortcuts use US key positions.
let namedKeyCodes: [String: UInt16] = [
    "a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04, "g": 0x05, "z": 0x06, "x": 0x07,
    "c": 0x08, "v": 0x09, "b": 0x0B, "q": 0x0C, "w": 0x0D, "e": 0x0E, "r": 0x0F, "y": 0x10,
    "t": 0x11, "1": 0x12, "2": 0x13, "3": 0x14, "4": 0x15, "6": 0x16, "5": 0x17, "=": 0x18,
    "9": 0x19, "7": 0x1A, "-": 0x1B, "8": 0x1C, "0": 0x1D, "]": 0x1E, "o": 0x1F, "u": 0x20,
    "[": 0x21, "i": 0x22, "p": 0x23, "l": 0x25, "j": 0x26, "'": 0x27, "k": 0x28, ";": 0x29,
    "\\": 0x2A, ",": 0x2B, "/": 0x2C, "n": 0x2D, "m": 0x2E, ".": 0x2F, "`": 0x32,
    "return": 0x24, "enter": 0x24, "tab": 0x30, "space": 0x31, "delete": 0x33, "backspace": 0x33,
    "escape": 0x35, "esc": 0x35, "forwarddelete": 0x75, "home": 0x73, "end": 0x77,
    "pageup": 0x74, "pagedown": 0x79, "left": 0x7B, "right": 0x7C, "down": 0x7D, "up": 0x7E,
    "arrowleft": 0x7B, "arrowright": 0x7C, "arrowdown": 0x7D, "arrowup": 0x7E,
    "f1": 0x7A, "f2": 0x78, "f3": 0x63, "f4": 0x76, "f5": 0x60, "f6": 0x61, "f7": 0x62,
    "f8": 0x64, "f9": 0x65, "f10": 0x6D, "f11": 0x67, "f12": 0x6F, "help": 0x72,
    "keypadenter": 0x4C,
]

/// Parses combos such as `cmd+shift+t`, `Return`, `ctrl+a` or `⌘S`.
func parseKeyCombo(_ text: String) throws -> KeyCombo {
    var remaining = text.trimmingCharacters(in: .whitespaces)
    guard !remaining.isEmpty else { throw HelperError.invalidRequest("Key must not be empty.") }
    // Symbol prefixes (⌘⇧⌥⌃) may be written without separators.
    var command = false, shift = false, option = false, control = false, function = false
    while let first = remaining.first, "⌘⇧⌥⌃".contains(first), remaining.count > 1 {
        switch first {
        case "⌘": command = true
        case "⇧": shift = true
        case "⌥": option = true
        default: control = true
        }
        remaining.removeFirst()
        if remaining.first == "+" { remaining.removeFirst() }
    }
    // A trailing "+" key is written as "cmd++".
    var parts = remaining.split(separator: "+", omittingEmptySubsequences: false).map { String($0) }
    if remaining.hasSuffix("++") {
        parts = Array(parts.dropLast(2)) + ["+"]
    }
    guard let keyPart = parts.last, !keyPart.isEmpty else {
        throw HelperError.invalidRequest("Key '\(text)' has no key after its modifiers.")
    }
    for modifier in parts.dropLast() {
        switch modifier.lowercased().trimmingCharacters(in: .whitespaces) {
        case "cmd", "command", "meta", "super", "⌘": command = true
        case "shift", "⇧": shift = true
        case "alt", "option", "opt", "⌥": option = true
        case "ctrl", "control", "⌃": control = true
        case "fn", "function": function = true
        default: throw HelperError.invalidRequest("Unknown modifier '\(modifier)' in '\(text)'.")
        }
    }
    let keyName = keyPart.lowercased().trimmingCharacters(in: .whitespaces)
    if keyName == "+" {
        return KeyCombo(keyCode: 0x18, command: command, shift: true, option: option, control: control, function: function)
    }
    guard let code = namedKeyCodes[keyName] else {
        throw HelperError.invalidRequest("Unknown key '\(keyPart)'. Use a letter, digit, punctuation or a name such as return, escape, tab, space, delete, up, f5.")
    }
    return KeyCombo(keyCode: code, command: command, shift: shift, option: option, control: control, function: function)
}

// MARK: - Text

/// Splits text into chunks of at most `maxUnits` UTF-16 code units without splitting a character.
func chunkTextForTyping(_ text: String, maxUnits: Int = 16) -> [String] {
    var chunks: [String] = []
    var current = ""
    var currentUnits = 0
    for character in text {
        let units = String(character).utf16.count
        if currentUnits + units > maxUnits, !current.isEmpty {
            chunks.append(current)
            current = ""
            currentUnits = 0
        }
        current.append(character)
        currentUnits += units
    }
    if !current.isEmpty { chunks.append(current) }
    return chunks
}

/// Pieces of text to type: literal runs and line breaks, which are sent as the Return key.
enum TypingSegment: Equatable {
    case text(String)
    case newline
}

func typingSegments(_ text: String) -> [TypingSegment] {
    var segments: [TypingSegment] = []
    var current = ""
    for character in text {
        if character == "\n" || character == "\r\n" || character == "\r" {
            if !current.isEmpty { segments.append(.text(current)); current = "" }
            segments.append(.newline)
        } else {
            current.append(character)
        }
    }
    if !current.isEmpty { segments.append(.text(current)) }
    return segments
}

// MARK: - Element text

/// Both spellings of a password field: Cocoa reports `AXSecureTextField`, while web content in
/// Chromium/Electron (for example Orvlet's masked credential prompt) can report `AXPasswordField`.
let secureRoles: Set<String> = ["AXSecureTextField", "AXPasswordField"]
let maxAttributeLength = 300

/// Normalizes an accessibility attribute for output: trims, collapses empty strings to nil,
/// truncates long values and never returns the contents of a secure text field.
func sanitizedAttribute(_ value: String?, role: String, subrole: String?, isValue: Bool) -> String? {
    if isValue && (secureRoles.contains(role) || subrole.map(secureRoles.contains) == true) {
        return value == nil || value == "" ? nil : "[secure text hidden]"
    }
    guard let raw = value?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
    if raw.count <= maxAttributeLength { return raw }
    return String(raw.prefix(maxAttributeLength)) + "…"
}

/// Roles that carry no information for the model when they have no title, value or actions.
let structuralRoles: Set<String> = ["AXGroup", "AXSplitGroup", "AXScrollArea", "AXLayoutArea", "AXLayoutItem", "AXUnknown", "AXSplitter"]

// MARK: - Clipboard

/// Pasteboard types password managers use to mark secrets (nspasteboard.org conventions).
let concealedPasteboardTypes: Set<String> = ["org.nspasteboard.ConcealedType"]
let defaultClipboardReadChars = 20_000
let maxClipboardChars = 100_000

/// Builds the clipboard read result: concealed content is never returned and long text is cut at
/// `maxChars` characters (default 20 000, at most 100 000).
func clipboardReadResult(text: String?, types: [String], maxChars: Int?) -> ClipboardReadResult {
    let limit = max(1, min(maxChars ?? defaultClipboardReadChars, maxClipboardChars))
    if types.contains(where: concealedPasteboardTypes.contains) {
        return ClipboardReadResult(text: nil, types: types, characters: 0, truncated: false, concealed: true)
    }
    guard let text, !text.isEmpty else {
        return ClipboardReadResult(text: nil, types: types, characters: 0, truncated: false, concealed: false)
    }
    let count = text.count
    if count <= limit {
        return ClipboardReadResult(text: text, types: types, characters: count, truncated: false, concealed: false)
    }
    return ClipboardReadResult(text: String(text.prefix(limit)), types: types, characters: count, truncated: true, concealed: false)
}

// MARK: - Menus

/// Normalizes a menu title for matching: trimmed, case-insensitive, "..." equals "…".
func normalizedMenuTitle(_ title: String) -> String {
    title.trimmingCharacters(in: .whitespacesAndNewlines)
        .replacingOccurrences(of: "...", with: "…")
        .lowercased()
}

/// Index of the title that matches `query`, or nil. An exact (normalized) match wins; otherwise a
/// title that equals the query apart from a trailing ellipsis ("Export" matches "Export…").
func matchMenuTitle(_ query: String, in titles: [String]) -> Int? {
    let wanted = normalizedMenuTitle(query)
    guard !wanted.isEmpty else { return nil }
    if let exact = titles.firstIndex(where: { normalizedMenuTitle($0) == wanted }) { return exact }
    func bare(_ value: String) -> String { value.hasSuffix("…") ? String(value.dropLast()) : value }
    let wantedBare = bare(wanted)
    return titles.firstIndex { bare(normalizedMenuTitle($0)) == wantedBare }
}

/// Validates a menu path: 1–8 non-empty parts of at most 200 characters (2–8 to select an item).
func validateMenuPath(_ path: [String], forSelection: Bool) throws {
    let minimum = forSelection ? 2 : 1
    guard path.count >= minimum, path.count <= 8 else {
        throw HelperError.invalidRequest(forSelection
            ? "A menu path to select needs 2 to 8 parts, for example [\"File\", \"Export…\"]."
            : "A menu path has 1 to 8 parts.")
    }
    for part in path where part.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || part.count > 200 {
        throw HelperError.invalidRequest("Menu path parts must be non-empty titles of at most 200 characters.")
    }
}

func menuItemNotFound(_ part: String, available: [String]) -> HelperError {
    let listed = available.prefix(40).map { "\"\($0)\"" }.joined(separator: ", ")
    return HelperError(code: "menu_item_not_found", message: "No menu item \"\(part)\". Available here: \(listed.isEmpty ? "none" : listed).")
}

/// Renders a menu item's keyboard shortcut (`AXMenuItemCmdChar` and its modifier mask) as `⌃⌥⇧⌘K`.
/// The mask follows `kAXMenuItemModifier*`: 1 shift, 2 option, 4 control, 8 no command.
func formatMenuShortcut(character: String?, modifiers: Int?) -> String? {
    guard let character, !character.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
    let mask = modifiers ?? 0
    var text = ""
    if mask & 4 != 0 { text += "⌃" }
    if mask & 2 != 0 { text += "⌥" }
    if mask & 1 != 0 { text += "⇧" }
    if mask & 8 == 0 { text += "⌘" }
    return text + character.uppercased()
}

// MARK: - Zoom

/// Converts a zoom region in window coordinates (`scale` units per point) to window points,
/// clamped to the window. Returns nil when less than one point of it lies inside the window.
func zoomSourceRect(x: Double, y: Double, width: Double, height: Double, scale: Double, windowWidth: Double, windowHeight: Double) -> Rect? {
    let safeScale = scale > 0 ? scale : 1
    guard width > 0, height > 0, windowWidth > 0, windowHeight > 0 else { return nil }
    let left = max(0, x / safeScale)
    let top = max(0, y / safeScale)
    let right = min(windowWidth, (x + width) / safeScale)
    let bottom = min(windowHeight, (y + height) / safeScale)
    guard right - left >= 1, bottom - top >= 1 else { return nil }
    return Rect(x: left, y: top, width: right - left, height: bottom - top)
}

// MARK: - Displays

/// Converts a Cocoa screen frame (origin at the bottom-left of the main display) to global top-left
/// coordinates, the space of CGWindow bounds and CGEvent locations.
func globalTopLeftFrame(cocoaX: Double, cocoaY: Double, width: Double, height: Double, mainDisplayHeight: Double) -> Rect {
    Rect(x: cocoaX, y: mainDisplayHeight - (cocoaY + height), width: width, height: height)
}

func intersectionArea(_ a: Rect, _ b: Rect) -> Double {
    let width = min(a.x + a.width, b.x + b.width) - max(a.x, b.x)
    let height = min(a.y + a.height, b.y + b.height) - max(a.y, b.y)
    return width > 0 && height > 0 ? width * height : 0
}

/// The display that shows most of `rect`, or nil when it is on none.
func displayContaining(_ rect: Rect, in displays: [DisplayInfo]) -> DisplayInfo? {
    var best: (display: DisplayInfo, area: Double)?
    for display in displays {
        let area = intersectionArea(rect, display.frame)
        if area > (best?.area ?? 0) { best = (display, area) }
    }
    return best?.display
}

/// Where a window lands on another display: the same offset inside the visible frame, moved so the
/// window stays fully inside it when it fits, else at the visible frame's top-left.
func positionOnDisplay(window: Rect, from source: DisplayInfo?, to target: Rect) -> (x: Double, y: Double) {
    let offsetX = source.map { window.x - $0.visibleFrame.x } ?? 0
    let offsetY = source.map { window.y - $0.visibleFrame.y } ?? 0
    let maxX = target.x + max(0, target.width - window.width)
    let maxY = target.y + max(0, target.height - window.height)
    let x = min(max(target.x, target.x + offsetX), maxX)
    let y = min(max(target.y, target.y + offsetY), maxY)
    return (x.rounded(), y.rounded())
}

// MARK: - Drag bounds

func rectContains(_ rect: Rect, x: Double, y: Double) -> Bool {
    rect.width > 0 && rect.height > 0 && x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height
}

/// Checks a drag before any event is posted (specs/computer-use.md "Drag bounds"). `from` and `to`
/// are global screen points; `window` is the target window's current global frame; `displays` are
/// the full frames of the connected displays. The start must lie inside the window; the end may
/// leave the window (drag-and-drop to another app) but must lie on a display. Returns whether the
/// drop lands inside the window.
@discardableResult
func checkDragBounds(from: (x: Double, y: Double), to: (x: Double, y: Double), window: Rect, displays: [Rect], mapping: CoordinateMapping) throws -> Bool {
    let scale = mapping.scale > 0 ? mapping.scale : 1
    let size = "\(Int((window.width * scale).rounded()))x\(Int((window.height * scale).rounded())) in \(mapping.spaceName)"
    guard rectContains(window, x: from.x, y: from.y) else {
        throw HelperError(
            code: "drag_out_of_bounds",
            message: "The drag starts outside the app's window (the window is \(size)). Read the app again with get_app_state or screenshot and start the drag inside the window."
        )
    }
    guard displays.contains(where: { rectContains($0, x: to.x, y: to.y) }) else {
        throw HelperError(
            code: "drag_out_of_bounds",
            message: "The drag ends outside every display. Choose an end point on screen (the window is \(size); list_displays shows the displays)."
        )
    }
    return rectContains(window, x: to.x, y: to.y)
}

// MARK: - Front window & privacy indicator filtering (row 3306)

let defaultMaxTreeDepth = 40
let defaultMaxTreeRecursionDepth = 64

/// Cycle-safe, bounded-depth DFS traversal guard used for Accessibility trees and tested on
/// synthetic cyclic graphs in `protocol-tests.swift`. Tracks visited node identities in a `Set`
/// and enforces `maxRecursionDepth` independently of folded structural depth.
struct CycleSafeTraversalGuard<Node: Hashable> {
    let maxRecursionDepth: Int
    private(set) var visited = Set<Node>()
    private(set) var hitCycle = false
    private(set) var hitRecursionLimit = false

    init(maxRecursionDepth: Int = defaultMaxTreeRecursionDepth) {
        self.maxRecursionDepth = max(0, maxRecursionDepth)
    }

    mutating func enter(_ node: Node, recursionDepth: Int) -> Bool {
        if recursionDepth > maxRecursionDepth {
            hitRecursionLimit = true
            return false
        }
        if !visited.insert(node).inserted {
            hitCycle = true
            return false
        }
        return true
    }
}

private let privacyIndicatorSystemBundleIds: Set<String> = [
    "com.apple.controlcenter",
    "com.apple.screencaptureui",
    "com.apple.windowmanager",
    "com.apple.systemuiserver",
]

private let privacyIndicatorSystemOwnerNames: Set<String> = [
    "control center",
    "controlcenter",
    "screencaptureui",
    "window server",
    "windowserver",
    "windowmanager",
    "systemuiserver",
    "screencapturekit",
]

private let exactPrivacyIndicatorTitles: Set<String> = [
    "statusindicator",
    "privacy indicator",
    "privacyindicator",
    "window privacy indicator",
    "scprivacyindicator",
    "screen recording indicator",
    "screenrecordingindicator",
    "screen capture indicator",
    "screencaptureindicator",
    "recording indicator",
    "recordingindicator",
    "capture indicator",
    "captureindicator",
    "screen sharing indicator",
    "screensharingindicator",
    "screencapturekit privacy indicator",
    "screencapturekit indicator",
    "microphone indicator",
    "camera indicator",
]

/// True when a WindowServer or ScreenCaptureKit window entry is a macOS privacy indicator pill
/// (row 3306) rather than a target application window.
func isPrivacyIndicatorWindow(
    title: String?,
    ownerName: String? = nil,
    ownerBundleId: String? = nil,
    layer: Int = 0
) -> Bool {
    let bundle = ownerBundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let owner = ownerName?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let normalizedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    if bundle == "com.apple.screencaptureui" || owner == "screencaptureui" {
        return true
    }
    if let normalizedTitle, exactPrivacyIndicatorTitles.contains(normalizedTitle) {
        return true
    }
    let isSystemOwner = (bundle.map(privacyIndicatorSystemBundleIds.contains) ?? false)
        || (owner.map(privacyIndicatorSystemOwnerNames.contains) ?? false)
    if isSystemOwner {
        if let normalizedTitle {
            if normalizedTitle.contains("indicator")
                || normalizedTitle.contains("privacy")
                || normalizedTitle.contains("recording")
                || normalizedTitle.contains("capture")
                || normalizedTitle == "item-0"
            {
                return true
            }
        } else if layer != 0 {
            return true
        }
    }
    return false
}

struct WindowServerEntry: Equatable {
    let pid: Int
    let layer: Int
    let windowId: Int
    let title: String?
    let bounds: Rect
    let onScreen: Bool
    var ownerName: String? = nil
    var ownerBundleId: String? = nil
}

/// The app's frontmost normal window. Window-server order is front to back, so this is the first
/// on-screen layer-0 window of at least 40×40 points owned by `pid` that is not a macOS privacy
/// indicator pill.
func pickFrontmostWindow(_ entries: [WindowServerEntry], pid: Int) -> WindowServerEntry? {
    entries.first {
        $0.pid == pid
            && $0.layer == 0
            && $0.onScreen
            && $0.bounds.width >= 40
            && $0.bounds.height >= 40
            && !isPrivacyIndicatorWindow(title: $0.title, ownerName: $0.ownerName, ownerBundleId: $0.ownerBundleId, layer: $0.layer)
    }
}

// MARK: - Batches

let batchActionMethods: Set<String> = ["click", "typeText", "pressKey", "scroll", "drag", "selectMenuItem", "wait"]
let maxBatchActions = 20

/// Checks a batch before anything runs: 1–20 actions of the allowed methods, none naming its own app.
func validateBatch(_ actions: [BatchAction]) throws {
    guard !actions.isEmpty, actions.count <= maxBatchActions else {
        throw HelperError.invalidRequest("A batch has 1 to \(maxBatchActions) actions.")
    }
    for (index, action) in actions.enumerated() {
        guard batchActionMethods.contains(action.method) else {
            throw HelperError.invalidRequest("Action \(index + 1) uses '\(action.method)', which a batch cannot run.")
        }
        if case .object(let fields)? = action.params, fields["app"] != nil {
            throw HelperError.invalidRequest("Action \(index + 1) names an app; the batch's app applies to every action.")
        }
    }
}

/// Params of one batch action with the batch's app added.
func batchActionParams(_ action: BatchAction, app: String) -> JSONValue {
    var fields: [String: JSONValue] = [:]
    if case .object(let existing)? = action.params { fields = existing }
    fields["app"] = .string(app)
    return .object(fields)
}

/// Converts an encodable result to a JSON value for the batch result list.
func jsonValue<T: Encodable>(_ value: T) -> JSONValue {
    guard let data = try? JSONEncoder().encode(value), let decoded = try? JSONDecoder().decode(JSONValue.self, from: data) else {
        return .null
    }
    return decoded
}

// MARK: - Element search, text search, element actions and action verification

/// `findElements`: a fresh accessibility walk of the window that returns only the matching
/// elements, with indexes valid for the next action (specs/computer-use.md, "Finding controls").
struct FindElementsParams: Decodable {
    let app: String
    let query: String?
    let role: String?
    let maxResults: Int?
    let maxElements: Int?
}

struct FindElementsResult: Codable {
    let snapshotId: Int
    let app: AppInfo
    let windowTitle: String?
    let coordinateSpace: String
    let matches: [ElementInfo]
    /// Matches found in the walk (may exceed `matches.count`, which is capped at `maxResults`).
    let matchCount: Int
    /// Elements read in the walk.
    let scanned: Int
    let truncated: Bool
    var unresponsive: Bool? = nil
}

let defaultFindResults = 30
let maxFindResults = 200
/// A search walks more of the tree than `getAppState`'s default listing.
let defaultFindWalkElements = 1500

/// Lowercased, diacritic-insensitive, whitespace-collapsed text for matching.
func searchKey(_ text: String) -> String {
    text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
        .split(whereSeparator: { $0.isWhitespace })
        .joined(separator: " ")
}

/// `button`, `AXButton` and `axbutton` all name the role `AXButton`.
func roleSearchKey(_ role: String) -> String {
    let key = searchKey(role).replacingOccurrences(of: " ", with: "")
    return key.hasPrefix("ax") ? key : "ax" + key
}

/// Whether `needle` (already a search key) occurs in `haystack` as a whole or word by word.
func searchKeyMatches(_ haystack: String, _ needle: String) -> Bool {
    if haystack.contains(needle) { return true }
    let words = needle.split(separator: " ").map(String.init)
    return words.count > 1 && words.allSatisfy { haystack.contains($0) }
}

/// Whether an element matches a query and an optional role. The query matches when the whole
/// query, or every one of its words, occurs in the element's title, value, description or
/// identifier (case and diacritics ignored). A secure field's hidden value never matches.
func elementMatches(_ element: ElementInfo, query: String?, role: String?) -> Bool {
    if let role, !role.trimmingCharacters(in: .whitespaces).isEmpty {
        let wanted = roleSearchKey(role)
        guard wanted == roleSearchKey(element.role) || wanted == element.subrole.map(roleSearchKey) else { return false }
    }
    guard let query, !query.trimmingCharacters(in: .whitespaces).isEmpty else { return true }
    let secure = secureRoles.contains(element.role) || element.subrole.map(secureRoles.contains) == true
    let fields = [element.title, secure ? nil : element.value, element.description, element.identifier]
        .compactMap { $0 }
        .map(searchKey)
    return searchKeyMatches(fields.joined(separator: " \u{1F} "), searchKey(query))
}

/// The matching elements, in tree order, at most `limit` of them, and how many matched.
func filterElements(_ elements: [ElementInfo], query: String?, role: String?, limit: Int?) -> (matches: [ElementInfo], count: Int) {
    let all = elements.filter { elementMatches($0, query: query, role: role) }
    let cap = max(1, min(limit ?? defaultFindResults, maxFindResults))
    return (Array(all.prefix(cap)), all.count)
}

/// `findText`: on-screen text of the window, found by text recognition on a capture of that one
/// window, with frames in the app's current window coordinates (an OCR fallback for controls the
/// accessibility tree does not describe).
struct FindTextParams: Decodable {
    let app: String
    let query: String?
    let maxResults: Int?
}

struct TextMatch: Codable, Equatable {
    let text: String
    let confidence: Double
    /// In the app's current window coordinate space, clickable at its centre.
    let frame: Rect
}

struct FindTextResult: Codable {
    let app: AppInfo
    let windowTitle: String?
    let coordinateSpace: String
    let lines: [TextMatch]
    /// Lines recognized in the window, before the query and the result cap.
    let recognizedLines: Int
    let matchCount: Int
}

/// Captures for text recognition use more pixels than a screenshot for the model.
let findTextCaptureMaxEdge = 2400

/// A Vision bounding box (normalized, origin bottom-left) as a rectangle in the captured image's
/// pixels (origin top-left).
func visionBoxToImageRect(x: Double, y: Double, width: Double, height: Double, imageWidth: Int, imageHeight: Int) -> Rect {
    let w = Double(imageWidth), h = Double(imageHeight)
    return Rect(x: x * w, y: (1 - y - height) * h, width: width * w, height: height * h)
}

/// A rectangle in the captured image's pixels as a rectangle in the model's window coordinates:
/// image pixels → global points (the capture's frame and pixel scale) → the app's mapping.
func imageRectToWindowRect(_ rect: Rect, capturedFrame: Rect, imageWidth: Int, mapping: CoordinateMapping) -> Rect {
    let pixelsPerPoint = capturedFrame.width > 0 ? Double(imageWidth) / capturedFrame.width : 1
    let global = Rect(
        x: capturedFrame.x + rect.x / pixelsPerPoint,
        y: capturedFrame.y + rect.y / pixelsPerPoint,
        width: rect.width / pixelsPerPoint,
        height: rect.height / pixelsPerPoint
    )
    return mapping.fromGlobal(global)
}

/// Whether one recognized line matches the query (same rules as element text).
func textLineMatches(_ text: String, query: String?) -> Bool {
    guard let query, !query.trimmingCharacters(in: .whitespaces).isEmpty else { return true }
    return searchKeyMatches(searchKey(text), searchKey(query))
}

/// `moveMouse`: move the pointer over an element or a window point without clicking (hover).
struct MoveMouseParams: Decodable {
    let app: String
    let elementIndex: Int?
    let x: Double?
    let y: Double?
}

/// Modifier keys held during a click.
struct ClickModifiers: Equatable {
    var command = false
    var shift = false
    var option = false
    var control = false
    var isEmpty: Bool { !command && !shift && !option && !control }
}

func parseClickModifiers(_ names: [String]?) throws -> ClickModifiers {
    var result = ClickModifiers()
    guard let names else { return result }
    guard names.count <= 4 else { throw HelperError.invalidRequest("At most four modifiers can be held during a click.") }
    for name in names {
        switch name.lowercased().trimmingCharacters(in: .whitespaces) {
        case "cmd", "command", "⌘": result.command = true
        case "shift", "⇧": result.shift = true
        case "option", "alt", "opt", "⌥": result.option = true
        case "ctrl", "control", "⌃": result.control = true
        default: throw HelperError.invalidRequest("Unknown click modifier '\(name)'. Use cmd, shift, option or ctrl.")
        }
    }
    return result
}

/// `performAction`: one named accessibility action on an indexed element, without activating the
/// app or moving the pointer (like a background click, for actions other than a press).
struct PerformActionParams: Decodable {
    let app: String
    let elementIndex: Int
    let action: String
}

/// Accessibility actions the agent may perform by name. Anything else (private or app-defined
/// actions) is refused before it reaches the app.
let performableActions: [String: String] = [
    "press": "AXPress",
    "showmenu": "AXShowMenu",
    "increment": "AXIncrement",
    "decrement": "AXDecrement",
    "confirm": "AXConfirm",
    "cancel": "AXCancel",
    "pick": "AXPick",
    "raise": "AXRaise",
    "scrolltovisible": "AXScrollToVisible",
    "open": "AXOpen",
]

/// `press`, `show_menu`, `showMenu` and `AXShowMenu` all name `AXShowMenu`; nil when not allowed.
func normalizePerformableAction(_ name: String) -> String? {
    var key = name.trimmingCharacters(in: .whitespaces).lowercased().replacingOccurrences(of: "_", with: "")
    if key.hasPrefix("ax") { key = String(key.dropFirst(2)) }
    return performableActions[key]
}

/// `setValue`: set an indexed control's accessibility value directly (a text field's whole text,
/// a slider's number), then read it back to verify.
struct SetValueParams: Decodable {
    let app: String
    let elementIndex: Int
    let value: String
}

enum SetValueKind: Equatable {
    case text
    case number
}

let setValueTextRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
let setValueNumberRoles: Set<String> = ["AXSlider", "AXIncrementor", "AXStepper", "AXLevelIndicator", "AXValueIndicator"]
let maxSetValueCharacters = 10_000

/// What kind of value a role accepts, or nil when setting its value is not supported. Secure and
/// password fields are never set.
func setValueKind(role: String, subrole: String?) -> SetValueKind? {
    if secureRoles.contains(role) || subrole.map(secureRoles.contains) == true { return nil }
    if setValueTextRoles.contains(role) { return .text }
    if setValueNumberRoles.contains(role) { return .number }
    return nil
}

/// Whether the value read back after setting equals the requested value (numbers compare
/// numerically, text after trimming and line-ending normalization).
func setValueVerified(kind: SetValueKind, requested: String, readBack: String?) -> Bool {
    guard let readBack else { return false }
    switch kind {
    case .number:
        guard let a = Double(requested.trimmingCharacters(in: .whitespaces)),
              let b = Double(readBack.trimmingCharacters(in: .whitespaces)) else { return false }
        return abs(a - b) <= max(1e-6, abs(a) * 1e-6)
    case .text:
        let normalize = { (text: String) in text.replacingOccurrences(of: "\r\n", with: "\n").trimmingCharacters(in: .whitespacesAndNewlines) }
        return normalize(requested) == normalize(readBack)
    }
}

struct SetValueResult: Codable, Equatable {
    let performed: String
    /// The value read back equals the requested one.
    let verified: Bool
    /// The value read back, trimmed to 300 characters (never for a secure field).
    let valueAfter: String?
    var background: BackgroundActionObservation? = nil
}

// MARK: - Reading text and selecting options (row 2620)

/// `readText`: all visible text of the app's front window in one call.
struct ReadTextParams: Decodable {
    let app: String
    let maxLines: Int?
}

struct ReadTextResult: Codable, Equatable {
    let app: AppInfo
    let windowTitle: String?
    /// One entry per line: static text, fields as `label: value`, toggles as `[x] label` / `[ ] label`,
    /// table rows as cells joined by ` | `.
    let lines: [String]
    let truncated: Bool
}

let readTextMaxLines = 400
let readTextLineLimit = 300
let readTextToggleRoles: Set<String> = ["AXCheckBox", "AXRadioButton", "AXSwitch", "AXDisclosureTriangle"]
let readTextValueRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXPopUpButton", "AXSlider", "AXStepper", "AXIncrementor", "AXMenuButton"]

private func readTextLabel(_ info: ElementInfo) -> String? {
    for candidate in [info.title, info.description] {
        if let text = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty { return text }
    }
    return nil
}

private func readTextToggleOn(_ info: ElementInfo) -> Bool {
    guard let value = info.value?.trimmingCharacters(in: .whitespaces).lowercased() else { return false }
    return value == "1" || value == "true" || value == "on" || value == "yes"
}

/// The text of one element when it is not a table row: nil when it carries none.
func readTextLine(_ info: ElementInfo) -> String? {
    let role = info.role
    if role == "AXStaticText" {
        let text = (info.value ?? info.title ?? info.description)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return text?.isEmpty == false ? text : nil
    }
    if readTextToggleRoles.contains(role) {
        guard let label = readTextLabel(info) else { return nil }
        return "\(readTextToggleOn(info) ? "[x]" : "[ ]") \(label)"
    }
    if readTextValueRoles.contains(role) {
        let value = info.value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let label = readTextLabel(info)
        if value.isEmpty { return nil }
        return label.map { "\($0): \(value)" } ?? value
    }
    return nil
}

/// Text lines of a walked window in reading order. Table rows (`AXRow`) become one line of their
/// cells; everything under a row is consumed by it. Secure values were already removed by the walk.
func readTextLines(_ infos: [ElementInfo], limit: Int = readTextMaxLines) -> (lines: [String], truncated: Bool) {
    var lines: [String] = []
    var consumed = Set<Int>()
    var truncated = false
    var children: [Int: [Int]] = [:]
    for info in infos { if let parent = info.parent { children[parent, default: []].append(info.index) } }
    func cellTexts(_ index: Int, into cells: inout [String]) {
        consumed.insert(index)
        let info = infos[index]
        if let text = readTextLine(info) { cells.append(text) }
        for child in children[index] ?? [] { cellTexts(child, into: &cells) }
    }
    for info in infos where !consumed.contains(info.index) {
        if lines.count >= limit { truncated = true; break }
        if info.role == "AXRow" {
            var cells: [String] = []
            cellTexts(info.index, into: &cells)
            if !cells.isEmpty { lines.append(String(cells.joined(separator: " | ").prefix(readTextLineLimit))) }
            continue
        }
        if let text = readTextLine(info) { lines.append(String(text.prefix(readTextLineLimit))) }
    }
    return (lines, truncated)
}

/// `selectOption`: choose an option of a popup, combo box, radio group, tab group, checkbox or
/// slider, then read the control back.
struct SelectOptionParams: Decodable {
    let app: String
    let elementIndex: Int
    let option: String
}

struct SelectOptionResult: Codable, Equatable {
    let performed: String
    let role: String
    let verified: Bool
    let valueAfter: String?
    var background: BackgroundActionObservation? = nil
}

func quote(_ text: String) -> String { "\"\(text)\"" }

func optionMatches(_ title: String?, _ option: String) -> Bool {
    guard let title else { return false }
    return title.trimmingCharacters(in: .whitespacesAndNewlines).caseInsensitiveCompare(option.trimmingCharacters(in: .whitespacesAndNewlines)) == .orderedSame
}

/// Parses `on/off/true/false/yes/no/1/0` for checkboxes and switches.
func parseToggleOption(_ option: String) -> Bool? {
    switch option.trimmingCharacters(in: .whitespaces).lowercased() {
    case "on", "true", "yes", "1", "checked": return true
    case "off", "false", "no", "0", "unchecked": return false
    default: return nil
    }
}

struct PerformActionResult: Codable, Equatable {
    let performed: String
    let action: String
    var background: BackgroundActionObservation? = nil
}

/// What the target looked like just after a foreground action: which app is in front, the target
/// window's title and the element with keyboard focus (its role and label, never its value).
struct ActionObservation: Codable, Equatable {
    let frontmostApp: String?
    let targetFrontmost: Bool
    let windowTitle: String?
    let windowCount: Int?
    let focused: OutlinedElement?
}

/// Delay before reading the state after a foreground action, so the app has handled the events.
let actionObservationSettleNanoseconds: UInt64 = 120_000_000

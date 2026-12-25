// specs/tui.md: native acceptance only. --self-test never opens NSPasteboard.general.
import AppKit
import Darwin
import Foundation

private let marker = "TARGET_UNIQUE_SELECTION"
private let maximumSnapshotBytes = 64 * 1024 * 1024

private struct Representation: Equatable {
    let type: String
    let data: Data
}
private typealias SavedItems = [[Representation]]
private enum GuardFailure: Error { case unavailable, changed, tooLarge, invalidArguments }

private protocol PasteboardPort: AnyObject {
    var changeCount: Int { get }
    func capture() throws -> SavedItems
    func matchesMarker() -> Bool
    func replace(with items: SavedItems) -> Bool
}

private final class NativePasteboard: PasteboardPort {
    private let board = NSPasteboard.general
    var changeCount: Int { board.changeCount }

    func capture() throws -> SavedItems {
        var total = 0
        let items = board.pasteboardItems ?? []
        guard !items.isEmpty || (board.types ?? []).isEmpty else { throw GuardFailure.unavailable }
        return try items.map { item in
            try item.types.map { type in
                // Materialize every advertised flavor before allowing the fixture to start.
                guard let data = item.data(forType: type) else { throw GuardFailure.unavailable }
                total += data.count
                guard total <= maximumSnapshotBytes else { throw GuardFailure.tooLarge }
                return Representation(type: type.rawValue, data: data)
            }
        }
    }

    func matchesMarker() -> Bool { board.string(forType: .string) == marker }

    func replace(with items: SavedItems) -> Bool {
        var restored: [NSPasteboardItem] = []
        for representations in items {
            let item = NSPasteboardItem()
            for representation in representations {
                guard item.setData(representation.data, forType: .init(representation.type)) else { return false }
            }
            restored.append(item)
        }
        board.clearContents()
        return restored.isEmpty || board.writeObjects(restored)
    }
}

private final class ClipboardGuard {
    private let board: PasteboardPort
    private let original: SavedItems
    private let originalChange: Int
    private var observedChange: Int?
    private(set) var markerObserved = false

    init(_ board: PasteboardPort) throws {
        self.board = board
        originalChange = board.changeCount
        original = try board.capture()
        guard originalChange == board.changeCount else { throw GuardFailure.changed }
    }

    @discardableResult func verify() -> Bool {
        let before = board.changeCount
        let matches = board.matchesMarker()
        guard matches, before == board.changeCount, before != originalChange else { return false }
        observedChange = before
        markerObserved = true
        return true
    }

    func restore() -> String {
        let before = board.changeCount
        if before == originalChange { return "unchanged" }
        // If no checkpoint reached us, an exact disposable marker is still safe to restore.
        guard observedChange == nil || observedChange == before,
              board.matchesMarker(), before == board.changeCount else {
            return "skipped_clipboard_changed"
        }
        // NSPasteboard has no atomic compare-and-swap; check immediately before writing.
        guard before == board.changeCount else { return "skipped_clipboard_changed" }
        return board.replace(with: original) ? "restored" : "restore_failed"
    }
}

private final class FakePasteboard: PasteboardPort {
    var changeCount = 1
    var items: SavedItems
    var failCapture = false
    var changeDuringCapture = false
    var changeDuringMatch = false
    var writes = 0
    init(_ items: SavedItems) { self.items = items }
    func capture() throws -> SavedItems {
        if failCapture { throw GuardFailure.unavailable }
        if changeDuringCapture { changeCount += 1 }
        return items
    }
    func matchesMarker() -> Bool {
        if changeDuringMatch { changeCount += 1 }
        return items.first?.contains(Representation(type: "text", data: Data(marker.utf8))) == true
    }
    func replace(with saved: SavedItems) -> Bool {
        writes += 1
        items = saved
        changeCount += 1
        return true
    }
    func copy(_ value: String) { items = [[Representation(type: "text", data: Data(value.utf8))]]; changeCount += 1 }
}

private func selfTest() throws {
    let original: SavedItems = [
        [Representation(type: "text", data: Data("private fixture text".utf8)),
         Representation(type: "binary", data: Data([0, 1, 255, 0]))],
        [Representation(type: "custom", data: Data([4, 3, 2]))],
    ]
    let board = FakePasteboard(original)
    let guardState = try ClipboardGuard(board)
    board.copy(marker)
    precondition(guardState.verify())
    precondition(guardState.restore() == "restored" && board.items == original && board.writes == 1)

    let untouched = FakePasteboard(original)
    let untouchedGuard = try ClipboardGuard(untouched)
    precondition(untouchedGuard.restore() == "unchanged")
    precondition(untouched.writes == 0)

    let concurrent = FakePasteboard(original)
    let concurrentGuard = try ClipboardGuard(concurrent)
    concurrent.copy(marker)
    precondition(concurrentGuard.verify())
    concurrent.copy("a later user copy")
    precondition(concurrentGuard.restore() == "skipped_clipboard_changed" && concurrent.writes == 0)

    let sameText = FakePasteboard(original)
    let sameTextGuard = try ClipboardGuard(sameText)
    sameText.copy(marker)
    precondition(sameTextGuard.verify())
    sameText.copy(marker)
    precondition(sameTextGuard.restore() == "skipped_clipboard_changed")

    let empty = FakePasteboard([])
    let emptyGuard = try ClipboardGuard(empty)
    empty.copy(marker)
    precondition(emptyGuard.restore() == "restored" && empty.items.isEmpty)

    let racing = FakePasteboard(original)
    let racingGuard = try ClipboardGuard(racing)
    racing.copy(marker)
    racing.changeDuringMatch = true
    precondition(!racingGuard.verify())
    precondition(racingGuard.restore() == "skipped_clipboard_changed" && racing.writes == 0)

    for unavailable in [true, false] {
        let invalid = FakePasteboard(original)
        invalid.failCapture = unavailable
        invalid.changeDuringCapture = !unavailable
        do { _ = try ClipboardGuard(invalid); preconditionFailure("Invalid capture accepted") }
        catch { precondition(invalid.writes == 0) }
    }
    emit(["selfTest": true, "cases": 8, "nativePasteboardAccessed": false])
}

private func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else { return }
    FileHandle.standardOutput.write(data + Data([10]))
}

private func stopFixtureGroup(_ group: pid_t?) {
    guard let group, group > 1 else { return }
    kill(-group, SIGTERM)
    let deadline = ProcessInfo.processInfo.systemUptime + 2
    while kill(-group, 0) == 0 && ProcessInfo.processInfo.systemUptime < deadline { usleep(50_000) }
    if kill(-group, 0) == 0 { kill(-group, SIGKILL) }
}

private var interrupted: Int32 = 0
private func runNative() throws {
    let arguments = Array(CommandLine.arguments.dropFirst())
    func argument(_ key: String) -> String? {
        guard let at = arguments.firstIndex(of: key), at + 1 < arguments.count else { return nil }
        return arguments[at + 1]
    }
    guard let receipt = argument("--receipt"), receipt.hasPrefix("/"),
          let parent = argument("--parent-pid").flatMap(Int32.init), parent > 1,
          let timeout = argument("--timeout").flatMap(Double.init), (10...660).contains(timeout) else {
        throw GuardFailure.invalidArguments
    }
    umask(0o077)
    signal(SIGPIPE, SIG_IGN)
    signal(SIGINT) { _ in interrupted = 1 }
    signal(SIGTERM) { _ in interrupted = 1 }
    signal(SIGHUP) { _ in interrupted = 1 }
    let guardState = try ClipboardGuard(NativePasteboard())
    var group: pid_t?
    var reason = "watchdog"
    var buffer = Data()
    var done = false
    let deadline = ProcessInfo.processInfo.systemUptime + timeout
    emit(["ready": true])
    while !done {
        if interrupted != 0 { reason = "signal"; break }
        if kill(parent, 0) != 0 { reason = "parent_exited"; break }
        if ProcessInfo.processInfo.systemUptime >= deadline { break }
        var descriptor = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
        if poll(&descriptor, 1, 100) <= 0 { continue }
        var bytes = [UInt8](repeating: 0, count: 1024)
        let count = read(STDIN_FILENO, &bytes, bytes.count)
        if count <= 0 { reason = "input_closed"; break }
        buffer.append(contentsOf: bytes.prefix(count))
        if buffer.count > 4096 { reason = "invalid_control"; break }
        while let newline = buffer.firstIndex(of: 10) {
            let line = buffer.prefix(upTo: newline)
            buffer.removeSubrange(...newline)
            guard let command = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else {
                reason = "invalid_control"; done = true; break
            }
            switch command["command"] as? String {
            case "watch":
                guard group == nil, let value = command["processGroup"] as? Int32,
                      value > 1, getpgid(value) == value else { reason = "invalid_control"; done = true; break }
                group = value
                emit(["watchingFixture": true])
            case "verify": emit(["markerVerified": guardState.verify()])
            case "finish": reason = "operator_finished"; done = true
            default: reason = "invalid_control"; done = true
            }
        }
    }
    // Stop late writers before checking ownership and restoring the clipboard.
    stopFixtureGroup(group)
    let result: [String: Any] = [
        "schema": 1, "snapshotCaptured": true, "expectedMarkerObserved": guardState.markerObserved,
        "restoreOutcome": guardState.restore(), "finishedBy": reason,
        "fixtureGroupCleanupAttempted": group != nil,
    ]
    if let data = try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]) {
        try? data.write(to: URL(fileURLWithPath: receipt), options: .atomic)
        chmod(receipt, 0o600)
    }
    emit(result)
}

do {
    if CommandLine.arguments.dropFirst() == ["--self-test"] { try selfTest() }
    else { try runNative() }
} catch {
    // Never print clipboard values, flavor names, or underlying AppKit diagnostics.
    emit(["ready": false, "error": "clipboard_guard_initialization_failed"])
    exit(1)
}

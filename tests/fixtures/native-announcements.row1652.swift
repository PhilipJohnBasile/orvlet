// Observe only the disposable Electron child of the same test runner. This never turns
// VoiceOver on, sets system preferences, sends keys or requests Accessibility permission.
import ApplicationServices
import Foundation

func emit(_ fields: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) else { exit(5) }
    FileHandle.standardOutput.write(data + Data("\n".utf8))
}

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func attributeString(_ element: AXUIElement, _ name: String) -> String {
    attribute(element, name) as? String ?? ""
}

func text(_ element: AXUIElement, depth: Int = 0) -> String {
    if depth > 3 { return "" }
    if let value = attribute(element, "AXValue") as? String, !value.isEmpty { return value }
    let children = attribute(element, "AXChildren") as? [AXUIElement] ?? []
    return children.prefix(4).map { text($0, depth: depth + 1) }.joined(separator: " ")
}

func sameParent(_ pid: pid_t) -> Bool {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.stride)
    return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size && info.pbi_ppid == UInt32(getppid())
}

func capture(_ element: AXUIElement, _ event: String) {
    let live = attributeString(element, "AXARIALive")
    let role = attributeString(element, "AXRole")
    let detail = attributeString(element, "AXSubrole")
    let value = text(element)
    let phrases = ["Fixture title is working", "Approval needed in Fixture title: Change a file",
                   "Fixture title finished", "Plan ready for review in Fixture title", "Fixture title failed"]
    let matched = phrases.filter { value.contains($0) }
    if matched.isEmpty { return }
    emit(["event": event, "role": role, "subrole": detail, "live": live, "matches": matched,
          "atomic": (attribute(element, "AXARIAAtomic") as? Bool) ?? false])
}

guard CommandLine.arguments.count == 2, let pid = Int32(CommandLine.arguments[1]), pid > 1,
      getppid() > 1, sameParent(pid) else { emit(["error": "Wrong test process"]); exit(2) }
guard AXIsProcessTrusted() else { emit(["error": "Accessibility permission unavailable"]); exit(3) }

let target = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(target, 0.5)
var created: AXObserver?
let status = AXObserverCreate(pid, { _, element, notification, _ in
    capture(element, notification as String)
}, &created)
guard status == .success, let observer = created else { emit(["error": "Observer unavailable"]); exit(4) }
let source = AXObserverGetRunLoopSource(observer)
CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .defaultMode)
let name = "AXLiveRegionChanged"
guard AXObserverAddNotification(observer, target, name as CFString, nil) == .success else {
    emit(["error": "Cannot observe live regions"]); exit(6)
}
emit(["ready": true])
let started = ProcessInfo.processInfo.systemUptime
while ProcessInfo.processInfo.systemUptime - started < 180 && sameParent(pid) {
    CFRunLoopRunInMode(.defaultMode, 0.3, false)
}
CFRunLoopRemoveSource(CFRunLoopGetCurrent(), source, .defaultMode)

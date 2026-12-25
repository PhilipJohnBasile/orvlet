import ApplicationServices
import Foundation

// Presses one button of a native sheet (an NSAlert shown with dialog.showMessageBox on a window)
// in the process <pid>, through Accessibility, the way an assistive app presses it for the user.
// It never answers anything else: the button is chosen by its exact visible title, and the sheet's
// texts and buttons are printed (JSON) so the caller can check what the user was shown.
// Usage: native-sheet-press <pid> <button title> [timeout seconds]
// It needs the Accessibility permission already granted to the process that runs it; it never asks.

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    (attribute(element, kAXChildrenAttribute as String) as? [AXUIElement]) ?? []
}

func role(_ element: AXUIElement) -> String { (attribute(element, kAXRoleAttribute as String) as? String) ?? "" }

func collect(_ element: AXUIElement, texts: inout [String], buttons: inout [(String, AXUIElement)], depth: Int = 0) {
    if depth > 12 { return }
    switch role(element) {
    case kAXStaticTextRole:
        if let value = attribute(element, kAXValueAttribute as String) as? String, !value.isEmpty { texts.append(value) }
    case kAXButtonRole:
        if let title = attribute(element, kAXTitleAttribute as String) as? String, !title.isEmpty { buttons.append((title, element)) }
    default:
        break
    }
    for child in children(element) { collect(child, texts: &texts, buttons: &buttons, depth: depth + 1) }
}

func emit(_ fields: [String: Any]) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys])) ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data + Data("\n".utf8))
    exit(fields["pressed"] as? Bool == true ? 0 : 1)
}

let arguments = CommandLine.arguments
guard arguments.count >= 3, let pid = pid_t(arguments[1]) else {
    emit(["error": "usage: native-sheet-press <pid> <button title> [timeout seconds]", "pressed": false])
}
let wanted = arguments[2]
let deadline = Date().addingTimeInterval(Double(arguments.count > 3 ? arguments[3] : "") ?? 20)
guard AXIsProcessTrusted() else { emit(["error": "Accessibility is not granted; nothing was requested.", "pressed": false]) }

let application = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(application, 2)
while Date() < deadline {
    for window in (attribute(application, kAXWindowsAttribute as String) as? [AXUIElement]) ?? [] {
        for sheet in children(window) where role(sheet) == (kAXSheetRole as String) {
            var texts: [String] = []
            var buttons: [(String, AXUIElement)] = []
            collect(sheet, texts: &texts, buttons: &buttons)
            guard let target = buttons.first(where: { $0.0 == wanted }) else { continue }
            let result = AXUIElementPerformAction(target.1, kAXPressAction as CFString)
            emit(["texts": texts, "buttons": buttons.map(\.0), "pressed": result == .success, "axResult": Int(result.rawValue)])
        }
    }
    Thread.sleep(forTimeInterval: 0.2)
}
emit(["error": "No sheet with a \"\(wanted)\" button appeared.", "pressed": false])

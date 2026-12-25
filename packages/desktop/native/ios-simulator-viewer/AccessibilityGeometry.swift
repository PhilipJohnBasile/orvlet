// Accessibility geometry for the Simulator viewer: finds the accessibility window that matches a
// captured window and the simulated display's rectangle inside it. Read-only; it posts no input.

import ApplicationServices
import CoreGraphics
import Foundation

struct WindowRect {
    var x: Double
    var y: Double
    var width: Double
    var height: Double

    var valid: Bool {
        x.isFinite && y.isFinite && width.isFinite && height.isFinite && width > 0 && height > 0
    }
}

func axValue(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

func axText(_ element: AXUIElement, _ name: String) -> String? {
    axValue(element, name) as? String
}

func axRect(_ element: AXUIElement) -> WindowRect? {
    guard let positionValue = axValue(element, kAXPositionAttribute as String),
          let sizeValue = axValue(element, kAXSizeAttribute as String),
          CFGetTypeID(positionValue) == AXValueGetTypeID(),
          CFGetTypeID(sizeValue) == AXValueGetTypeID() else { return nil }
    let position = unsafeBitCast(positionValue, to: AXValue.self)
    let size = unsafeBitCast(sizeValue, to: AXValue.self)
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(position, .cgPoint, &point), AXValueGetValue(size, .cgSize, &dimensions) else { return nil }
    let rect = WindowRect(x: point.x, y: point.y, width: dimensions.width, height: dimensions.height)
    return rect.valid ? rect : nil
}

func sameFrame(_ first: WindowRect, _ second: CGRect, tolerance: Double = 16) -> Bool {
    abs(first.x - second.origin.x) <= tolerance &&
        abs(first.y - second.origin.y) <= tolerance &&
        abs(first.width - second.width) <= tolerance &&
        abs(first.height - second.height) <= tolerance
}

func accessibilityWindow(pid: pid_t, matching frame: CGRect) -> AXUIElement? {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1)
    guard let windows = axValue(app, kAXWindowsAttribute as String) as? [AXUIElement] else { return nil }
    let matches = windows.filter { axRect($0).map { sameFrame($0, frame) } ?? false }
    return matches.count == 1 ? matches[0] : nil
}

struct ScreenCandidate {
    let rect: WindowRect
    let ratioError: Double
    let area: Double
}

func accessibilityScreenRect(window: AXUIElement, windowFrame: CGRect, displayWidth: Int, displayHeight: Int) -> WindowRect? {
    let expected = Double(displayWidth) / Double(displayHeight)
    guard expected.isFinite, expected > 0 else { return nil }
    var candidates: [ScreenCandidate] = []
    var visited = 0

    func visit(_ element: AXUIElement, depth: Int) {
        guard depth <= 24, visited < 800 else { return }
        visited += 1
        if let rect = axRect(element) {
            let local = WindowRect(
                x: rect.x - windowFrame.origin.x,
                y: rect.y - windowFrame.origin.y,
                width: rect.width,
                height: rect.height
            )
            let inside = local.x >= 0 && local.y >= 0 &&
                local.x + local.width <= windowFrame.width + 2 &&
                local.y + local.height <= windowFrame.height + 2
            let area = local.width * local.height
            let ratio = local.width / local.height
            let ratioError = min(abs(ratio - expected), abs(ratio - 1 / expected))
            let role = axText(element, kAXRoleAttribute as String) ?? ""
            let description = [
                axText(element, kAXTitleAttribute as String),
                axText(element, kAXDescriptionAttribute as String),
                axText(element, kAXHelpAttribute as String),
                axText(element, kAXRoleDescriptionAttribute as String),
            ].compactMap { $0 }.joined(separator: " ").lowercased()
            let subrole = axText(element, kAXSubroleAttribute as String)
            let screenElement = isGuestScreenElement(role: role, subrole: subrole, label: description)
            let largeEnough = area >= windowFrame.width * windowFrame.height * 0.08
            if inside && largeEnough && screenElement && ratioError <= 0.12 {
                candidates.append(ScreenCandidate(rect: local, ratioError: ratioError, area: area))
            }
        }
        guard let children = axValue(element, kAXChildrenAttribute as String) as? [AXUIElement] else { return }
        for child in children { visit(child, depth: depth + 1) }
    }

    visit(window, depth: 0)
    guard let bestError = candidates.map(\.ratioError).min() else { return nil }
    let best = candidates.filter { $0.ratioError <= bestError + 0.015 }
    // Overlapping AX parents with the same bounds describe the same target. Different bounds are
    // ambiguous, so refuse to send input instead of guessing at the Simulator toolbar.
    let unique = Dictionary(grouping: best, by: {
        [
            Int(($0.rect.x * 2).rounded()),
            Int(($0.rect.y * 2).rounded()),
            Int(($0.rect.width * 2).rounded()),
            Int(($0.rect.height * 2).rounded()),
        ].map(String.init).joined(separator: ":")
    })
    guard unique.count == 1, let selected = best.max(by: { $0.area < $1.area }) else { return nil }
    return selected.rect
}

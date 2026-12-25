import AppKit
import ApplicationServices
import ScreenCaptureKit

// Stand-in for the person in the TextEdit teach-mode walkthrough
// (tests/fixtures/computer-use-teach-textedit-real-model.mjs; specs/computer-use.md, "Teach mode").
// It never goes through Orvlet or the Computer Use helper: it is the "user" who acts on what the
// agent outlined, and an independent observer of TextEdit and of the window stack.
//
//   select-all <pid>                 select the whole text of the document (setup, before the lesson)
//   press-at <pid> <x> <y>           press the control of app <pid> under global point x,y (top-left
//                                    points), the way a click at the centre of the outline would: it
//                                    brings app <pid> to the front first (as a person's click does, so
//                                    TextEdit's document window is key and the format bar acts on the
//                                    selection), then uses AXPress on the control; never moves the pointer
//   state <pid>                      text, font of the selection and the format bar segments
//   stack <pid>...                   on-screen windows of these processes, front to back (bounds,
//                                    layer, alpha; no titles or content)
//   capture <out.png> <x> <y> <w> <h> <ox> <oy> <ow> <oh> <pid>...
//                                    one still image of only these processes' windows composited as the
//                                    window server shows them, cropped to the rectangle x,y,w,h (global
//                                    points); reports how much of the outline rectangle ox,oy,ow,oh
//                                    (points, relative to the crop) is drawn in the agent's amber and
//                                    what is visible inside it. Needs Screen Recording already granted
//                                    (checked without prompting), else exits 3 without capturing
//
// Output is one JSON line.

func emit(_ fields: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]),
       let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
    }
}

func fail(_ message: String, code: Int32 = 1) -> Never {
    emit(["ok": false, "error": message])
    exit(code)
}

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func string(_ element: AXUIElement, _ name: String) -> String? {
    guard let value = attribute(element, name) else { return nil }
    if let text = value as? String { return text }
    if let number = value as? NSNumber { return number.stringValue }
    return nil
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    (attribute(element, kAXChildrenAttribute as String) as? [AXUIElement]) ?? []
}

func find(_ root: AXUIElement, depth: Int = 0, where match: (AXUIElement) -> Bool) -> AXUIElement? {
    if match(root) { return root }
    if depth > 30 { return nil }
    for child in children(root) {
        if let found = find(child, depth: depth + 1, where: match) { return found }
    }
    return nil
}

func window(_ pid: pid_t) -> AXUIElement {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 3)
    if let focused = attribute(app, kAXFocusedWindowAttribute as String) { return focused as! AXUIElement }
    if let first = (attribute(app, kAXWindowsAttribute as String) as? [AXUIElement])?.first { return first }
    fail("no window")
}

func textArea(_ pid: pid_t) -> AXUIElement {
    guard let area = find(window(pid), where: { string($0, kAXRoleAttribute as String) == "AXTextArea" }) else { fail("no text area") }
    return area
}

func describe(_ element: AXUIElement) -> [String: Any] {
    var info: [String: Any] = [:]
    for (key, name) in [("role", kAXRoleAttribute), ("subrole", kAXSubroleAttribute), ("description", kAXDescriptionAttribute), ("title", kAXTitleAttribute), ("value", kAXValueAttribute)] {
        if let text = string(element, name as String) { info[key] = String(text.prefix(80)) }
    }
    return info
}

func actions(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success, let list = names as? [String] else { return [] }
    return list
}

let arguments = Array(CommandLine.arguments.dropFirst())
guard let command = arguments.first else { fail("usage") }
if !AXIsProcessTrusted() && command != "stack" && command != "capture" { fail("Accessibility is not granted to this process tree; nothing was requested.", code: 3) }

switch command {
case "select-all":
    guard arguments.count == 2, let pid = pid_t(arguments[1]) else { fail("usage: select-all <pid>") }
    let area = textArea(pid)
    let length = (string(area, kAXValueAttribute as String) ?? "").utf16.count
    var range = CFRange(location: 0, length: length)
    guard let value = AXValueCreate(.cfRange, &range) else { fail("range") }
    let result = AXUIElementSetAttributeValue(area, kAXSelectedTextRangeAttribute as CFString, value)
    emit(["ok": result == .success, "selected": length, "axError": result.rawValue])

case "press-at":
    guard arguments.count == 4, let pid = pid_t(arguments[1]), let x = Float(arguments[2]), let y = Float(arguments[3]) else { fail("usage: press-at <pid> <x> <y>") }
    // Hit-test inside this app only: the click-through overlay of the agent is not part of it.
    let app = AXUIElementCreateApplication(pid)
    // A person's click activates the app it lands in.
    let frontmost = AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    if frontmost != .success { NSRunningApplication(processIdentifier: pid)?.activate(options: []) }
    Thread.sleep(forTimeInterval: 0.4)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(app, x, y, &hit) == .success, var element = hit else { fail("nothing at \(x),\(y)") }
    var hops = 0
    while !actions(element).contains(kAXPressAction as String), hops < 4, let parent = attribute(element, kAXParentAttribute as String) {
        element = parent as! AXUIElement
        hops += 1
    }
    guard actions(element).contains(kAXPressAction as String) else { emit(["ok": false, "error": "no pressable control at the point", "hit": describe(hit!)]); exit(1) }
    let before = describe(element)
    let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
    Thread.sleep(forTimeInterval: 0.3)
    emit(["ok": result == .success, "control": before, "after": describe(element), "axError": result.rawValue,
          "frontmost": NSRunningApplication(processIdentifier: pid)?.isActive ?? false])

case "state":
    guard arguments.count == 2, let pid = pid_t(arguments[1]) else { fail("usage: state <pid>") }
    let area = textArea(pid)
    var info: [String: Any] = ["ok": true, "text": string(area, kAXValueAttribute as String) ?? ""]
    if let rangeValue = attribute(area, kAXSelectedTextRangeAttribute as String) {
        var range = CFRange()
        AXValueGetValue(rangeValue as! AXValue, .cfRange, &range)
        info["selection"] = [range.location, range.length]
        // Font of the selected text, from the text area's own attributed string.
        var probe = CFRange(location: range.location, length: max(1, range.length))
        if let parameter = AXValueCreate(.cfRange, &probe) {
            var attributed: CFTypeRef?
            if AXUIElementCopyParameterizedAttributeValue(area, kAXAttributedStringForRangeParameterizedAttribute as CFString, parameter, &attributed) == .success,
               let text = attributed as? NSAttributedString, text.length > 0,
               let font = text.attribute(NSAttributedString.Key(kAXFontTextAttribute.takeUnretainedValue() as String), at: 0, effectiveRange: nil) as? [String: Any] {
                info["fontName"] = font[kAXFontNameKey.takeUnretainedValue() as String] as? String
            }
        }
    }
    var segments: [String: String] = [:]
    _ = find(window(pid)) { element in
        if string(element, kAXSubroleAttribute as String) == "AXSegment", let name = string(element, kAXDescriptionAttribute as String) {
            segments[name] = string(element, kAXValueAttribute as String) ?? ""
        }
        return false
    }
    info["formatBar"] = segments
    emit(info)

case "stack":
    let pids = Set(arguments.dropFirst().compactMap { Int($0) })
    let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
    var windows: [[String: Any]] = []
    for (order, entry) in list.enumerated() {
        guard let owner = entry[kCGWindowOwnerPID as String] as? Int, pids.contains(owner) else { continue }
        let bounds = entry[kCGWindowBounds as String] as? [String: Any] ?? [:]
        windows.append([
            "order": order,
            "pid": owner,
            "id": entry[kCGWindowNumber as String] as? Int ?? 0,
            "layer": entry[kCGWindowLayer as String] as? Int ?? 0,
            "alpha": entry[kCGWindowAlpha as String] as? Double ?? 1,
            "bounds": bounds,
        ])
    }
    emit(["ok": true, "frontToBack": windows])

case "capture":
    let numbers = arguments.dropFirst(2).prefix(8).compactMap { Double($0) }
    guard arguments.count >= 11, numbers.count == 8 else { fail("usage: capture <out.png> <x> <y> <w> <h> <ox> <oy> <ow> <oh> <pid>...") }
    let (x, y, w, h) = (numbers[0], numbers[1], numbers[2], numbers[3])
    let outline = CGRect(x: numbers[4], y: numbers[5], width: numbers[6], height: numbers[7])
    let output = URL(fileURLWithPath: arguments[1])
    let pids = Set(arguments.dropFirst(10).compactMap { Int32($0) })
    // Never prompts: without an existing grant the capture is skipped.
    guard CGPreflightScreenCaptureAccess() else { emit(["ok": false, "skipped": "Screen Recording is not granted; nothing was requested."]); exit(3) }
    let semaphore = DispatchSemaphore(value: 0)
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            let mine = content.windows.filter { pids.contains($0.owningApplication?.processID ?? -1) }
            guard let display = content.displays.first(where: { $0.frame.intersects(CGRect(x: x, y: y, width: w, height: h)) }) ?? content.displays.first else { fail("no display") }
            let filter = SCContentFilter(display: display, including: mine)
            let configuration = SCStreamConfiguration()
            configuration.sourceRect = CGRect(x: x - display.frame.minX, y: y - display.frame.minY, width: w, height: h)
            let scale = Double(filter.pointPixelScale)
            configuration.width = Int(w * scale)
            configuration.height = Int(h * scale)
            configuration.showsCursor = false
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
            let rep = NSBitmapImageRep(cgImage: image)
            try rep.representation(using: .png, properties: [:])?.write(to: output)
            // Sample the outline's 3-point border (inset 1.5 points) every 2 points.
            func color(_ px: Double, _ py: Double) -> NSColor? {
                let ix = Int(px * scale), iy = Int(py * scale)
                guard ix >= 0, iy >= 0, ix < rep.pixelsWide, iy < rep.pixelsHigh else { return nil }
                return rep.colorAt(x: ix, y: iy)?.usingColorSpace(.sRGB)
            }
            func isAmber(_ c: NSColor) -> Bool { c.alphaComponent > 0.5 && c.redComponent > 0.8 && c.greenComponent > 0.45 && c.greenComponent < 0.75 && c.blueComponent < 0.3 }
            var samples = 0, amber = 0
            let inset = 1.5
            var points: [(Double, Double)] = []
            var t = outline.minX + 8
            while t < outline.maxX - 8 { points.append((t, outline.minY + inset)); points.append((t, outline.maxY - inset)); t += 2 }
            t = outline.minY + 8
            while t < outline.maxY - 8 { points.append((outline.minX + inset, t)); points.append((outline.maxX - inset, t)); t += 2 }
            for (px, py) in points { if let c = color(px, py) { samples += 1; if isAmber(c) { amber += 1 } } }
            // Inside the outline the app shows through (the overlay is transparent there).
            var inside = 0, insideOpaqueNotAmber = 0
            var iy = outline.minY + 5
            while iy < outline.maxY - 5 {
                var ix = outline.minX + 5
                while ix < outline.maxX - 5 { if let c = color(ix, iy) { inside += 1; if c.alphaComponent > 0.9 && !isAmber(c) { insideOpaqueNotAmber += 1 } }; ix += 2 }
                iy += 2
            }
            emit(["ok": true, "path": output.path, "width": image.width, "height": image.height, "scale": scale,
                  "outlineSamples": samples, "outlineAmber": amber, "insideSamples": inside, "insideOpaqueNotAmber": insideOpaqueNotAmber,
                  "windows": mine.map { ["pid": Int($0.owningApplication?.processID ?? 0), "id": Int($0.windowID), "layer": $0.windowLayer] }])
        } catch {
            emit(["ok": false, "error": error.localizedDescription])
        }
        semaphore.signal()
    }
    semaphore.wait()

default:
    fail("unknown command \(command)")
}

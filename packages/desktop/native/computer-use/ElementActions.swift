import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import Vision

// Finding controls, on-screen text, element actions, hover and action verification
// (specs/computer-use.md, "Finding controls" and "Element actions"). Pure logic and the wire types
// are in Protocol.swift (tested by protocol-tests.swift); this file holds the Accessibility,
// ScreenCaptureKit, Vision and CGEvent calls.

// MARK: - Finding controls

/// A fresh walk of the target window that answers only the matching elements. The walk becomes the
/// app's latest snapshot, so the returned indexes are valid for the next click or action. Frames
/// stay in the coordinate space the model already uses for this app (screenshot pixels after a
/// screenshot, else window points).
func findElements(_ params: FindElementsParams) async throws -> FindElementsResult {
    let requestStarted = Date()
    try requireAccessibility()
    let app = try resolveRunningApp(params.app)
    let pid = app.processIdentifier
    let found = targetWindowReporting(for: app)
    if found.unanswered {
        throw HelperError(code: "app_unresponsive", message: "\(app.localizedName ?? params.app) is not answering Accessibility (its main thread is busy or frozen). Wait a few seconds and try again.")
    }
    guard let window = found.window else {
        throw HelperError(code: "no_window", message: "\(app.localizedName ?? params.app) has no window. Open or focus a window first.")
    }
    AXUIElementSetMessagingTimeout(window, 1)
    let axWindowFrame = axFrame(window)
    let frame = axWindowFrame ?? Rect(x: 0, y: 0, width: 0, height: 0)
    let mapping = CoordinateMapping(windowOriginX: frame.x, windowOriginY: frame.y, scale: state.mappings[pid]?.scale ?? 1)
    let walkLimit = max(20, min(params.maxElements ?? defaultFindWalkElements, 1500))
    let tree = collectTree(root: window, mapping: mapping, maxElements: walkLimit, deadline: requestStarted.addingTimeInterval(19))
    let snapshotId = state.nextSnapshotId
    state.nextSnapshotId += 1
    state.snapshots[pid] = AppSnapshot(id: snapshotId, pid: pid, elements: tree.elements, mapping: mapping)
    state.mappings[pid] = mapping
    recordMappedWindow(pid: pid, window: window, frame: axWindowFrame)
    let filtered = filterElements(tree.infos, query: params.query, role: params.role, limit: params.maxResults)
    return FindElementsResult(
        snapshotId: snapshotId,
        app: appInfo(app),
        windowTitle: tree.unresponsive ? nil : axString(window, kAXTitleAttribute as String),
        coordinateSpace: mapping.spaceName,
        matches: filtered.matches,
        matchCount: filtered.count,
        scanned: tree.infos.count,
        truncated: tree.truncated || tree.skipped > 0,
        unresponsive: tree.unresponsive ? true : nil
    )
}

// MARK: - On-screen text (OCR fallback)

struct RecognizedBox {
    let text: String
    let confidence: Double
    let box: CGRect
}

/// Vision text recognition with bounding boxes, top to bottom then left to right.
func recognizeTextBoxes(in image: CGImage) throws -> [RecognizedBox] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform([request])
    } catch {
        throw HelperError(code: "internal", message: "Text recognition failed: \(error.localizedDescription)")
    }
    let observations = (request.results ?? []).sorted { a, b in
        let dy = a.boundingBox.midY - b.boundingBox.midY
        if abs(dy) > 0.01 { return dy > 0 }
        return a.boundingBox.minX < b.boundingBox.minX
    }
    return observations.compactMap { observation in
        guard let candidate = observation.topCandidates(1).first else { return nil }
        let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : RecognizedBox(text: text, confidence: Double(candidate.confidence), box: observation.boundingBox)
    }
}

/// Captures only the target window, recognizes its text and returns the lines with frames in the
/// app's current window coordinates. Nothing is written to disk and no image is returned.
func findText(_ params: FindTextParams) async throws -> FindTextResult {
    let app = try resolveRunningApp(params.app)
    let pid = app.processIdentifier
    let window = AXIsProcessTrusted() ? targetWindow(for: app) : nil
    let axWindowFrame = window.flatMap(axFrame)
    let (payload, captured) = try await captureWindow(pid: pid, windowFrame: axWindowFrame, maxEdge: findTextCaptureMaxEdge)
    guard let data = Data(base64Encoded: payload.data),
          let source = CGImageSourceCreateWithData(data as CFData, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        throw HelperError(code: "screenshot_failed", message: "The window capture could not be read for text recognition.")
    }
    // Keep the model's current space; without one, window points from the captured frame.
    let mapping = state.mappings[pid].map {
        CoordinateMapping(windowOriginX: captured.x, windowOriginY: captured.y, scale: $0.scale)
    } ?? CoordinateMapping(windowOriginX: captured.x, windowOriginY: captured.y, scale: 1)
    state.mappings[pid] = mapping
    if var snapshot = state.snapshots[pid] {
        snapshot.mapping = mapping
        state.snapshots[pid] = snapshot
    }
    if let window { recordMappedWindow(pid: pid, window: window, frame: axWindowFrame) }
    let boxes = try recognizeTextBoxes(in: image)
    let all = boxes.compactMap { line -> TextMatch? in
        guard textLineMatches(line.text, query: params.query) else { return nil }
        let pixels = visionBoxToImageRect(x: line.box.minX, y: line.box.minY, width: line.box.width, height: line.box.height, imageWidth: image.width, imageHeight: image.height)
        let text = line.text.count > maxAttributeLength ? String(line.text.prefix(maxAttributeLength)) + "…" : line.text
        return TextMatch(text: text, confidence: (line.confidence * 100).rounded() / 100, frame: imageRectToWindowRect(pixels, capturedFrame: captured, imageWidth: image.width, mapping: mapping))
    }
    let cap = max(1, min(params.maxResults ?? 80, maxFindResults))
    return FindTextResult(
        app: appInfo(app),
        windowTitle: window.flatMap { axString($0, kAXTitleAttribute as String) },
        coordinateSpace: mapping.spaceName,
        lines: Array(all.prefix(cap)),
        recognizedLines: boxes.count,
        matchCount: all.count
    )
}

// MARK: - Hover

/// Moves the pointer over an element or a window point after bringing the app to the front, so a
/// tooltip, hover menu or hover state can appear. Nothing is clicked.
func moveMouse(_ params: MoveMouseParams) async throws -> ActionResult {
    try requireAccessibility()
    let app = try resolveRunningApp(params.app)
    let point = try actionPoint(app: app, elementIndex: params.elementIndex, x: params.x, y: params.y)
    try await focus(app)
    postMouse(.mouseMoved, at: point, button: .left)
    let local = mapping(for: app)
    return ActionResult(performed: "move_mouse", x: ((point.x - local.windowOriginX) * local.scale).rounded(), y: ((point.y - local.windowOriginY) * local.scale).rounded())
}

// MARK: - Element actions (no activation, no pointer)

/// Performs one allowlisted accessibility action on an indexed element of the latest snapshot.
/// The app is not activated and no pointer or key event is posted; what changed around the action
/// is reported like a background click (row 1389).
func performAction(_ params: PerformActionParams) async throws -> PerformActionResult {
    try requireAccessibility()
    guard let action = normalizePerformableAction(params.action) else {
        throw HelperError.invalidRequest("'\(params.action)' is not an action Computer Use performs. Use press, show_menu, increment, decrement, confirm, cancel, pick, raise, scroll_to_visible or open.")
    }
    let app = try resolveRunningApp(params.app)
    let target = try element(params.elementIndex, of: app)
    guard axActions(target).contains(action) else {
        let offered = axActions(target).filter { $0.hasPrefix("AX") }.joined(separator: ", ")
        throw HelperError(code: "action_unsupported", message: "Element \(params.elementIndex) does not offer \(action)\(offered.isEmpty ? "" : "; it offers \(offered)"). Nothing was sent.")
    }
    let observation = try await performBackgroundAction(on: app) {
        guard AXUIElementPerformAction(target, action as CFString) == .success else {
            throw HelperError(code: "action_failed", message: "The app did not perform \(action) on element \(params.elementIndex). No pointer or keyboard event was sent.")
        }
    }
    return PerformActionResult(performed: "perform_action", action: action, background: observation)
}

/// Sets an indexed text control's whole value, or a slider-like control's number, through
/// Accessibility, then reads the value back to verify it. No activation, focus or key event.
func setValue(_ params: SetValueParams) async throws -> SetValueResult {
    try requireAccessibility()
    guard params.value.count <= maxSetValueCharacters else {
        throw HelperError.invalidRequest("The value is longer than \(maxSetValueCharacters) characters.")
    }
    let app = try resolveRunningApp(params.app)
    let target = try element(params.elementIndex, of: app)
    let role = axString(target, kAXRoleAttribute as String) ?? ""
    let subrole = axString(target, kAXSubroleAttribute as String)
    guard let kind = setValueKind(role: role, subrole: subrole) else {
        throw HelperError(code: "value_unsupported", message: "Element \(params.elementIndex) (\(role.isEmpty ? "unknown role" : role)) does not take a value Computer Use sets. Secure fields are never set. Click it and type instead, or use computer_use_perform_action.")
    }
    if (axAttribute(target, kAXEnabledAttribute as String) as? Bool) == false {
        throw HelperError(code: "value_unsupported", message: "Element \(params.elementIndex) is disabled.")
    }
    var settable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(target, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue else {
        throw HelperError(code: "value_unsupported", message: "Element \(params.elementIndex) does not let its value be set. Click it and type instead.")
    }
    let newValue: CFTypeRef
    switch kind {
    case .text:
        newValue = params.value as CFString
    case .number:
        guard let number = Double(params.value.trimmingCharacters(in: .whitespaces)) else {
            throw HelperError.invalidRequest("Element \(params.elementIndex) is a \(role); pass a number as its value.")
        }
        newValue = NSNumber(value: number)
    }
    let observation = try await performBackgroundAction(on: app) {
        guard AXUIElementSetAttributeValue(target, kAXValueAttribute as CFString, newValue) == .success else {
            throw HelperError(code: "action_failed", message: "The app refused the new value. No keyboard event was sent.")
        }
    }
    let readBack: String? = {
        guard let raw = axAttribute(target, kAXValueAttribute as String) else { return nil }
        if let text = raw as? String { return text }
        if let number = raw as? NSNumber { return number.stringValue }
        return nil
    }()
    return SetValueResult(
        performed: "set_value",
        verified: setValueVerified(kind: kind, requested: params.value, readBack: readBack),
        valueAfter: sanitizedAttribute(readBack, role: role, subrole: subrole, isValue: true),
        background: observation
    )
}

// MARK: - Reading all text and selecting options (row 2620)

/// All visible text of the app's front window in one call; reads Accessibility only. The walk
/// becomes the app's latest snapshot, like findElements.
func readText(_ params: ReadTextParams) async throws -> ReadTextResult {
    let requestStarted = Date()
    try requireAccessibility()
    let app = try resolveRunningApp(params.app)
    let pid = app.processIdentifier
    let found = targetWindowReporting(for: app)
    if found.unanswered {
        throw HelperError(code: "app_unresponsive", message: "\(app.localizedName ?? params.app) is not answering Accessibility (its main thread is busy or frozen). Wait a few seconds and try again.")
    }
    guard let window = found.window else {
        throw HelperError(code: "no_window", message: "\(app.localizedName ?? params.app) has no window. Open or focus a window first.")
    }
    AXUIElementSetMessagingTimeout(window, 1)
    let axWindowFrame = axFrame(window)
    let frame = axWindowFrame ?? Rect(x: 0, y: 0, width: 0, height: 0)
    let mapping = CoordinateMapping(windowOriginX: frame.x, windowOriginY: frame.y, scale: state.mappings[pid]?.scale ?? 1)
    let tree = collectTree(root: window, mapping: mapping, maxElements: 1500, deadline: requestStarted.addingTimeInterval(19))
    let snapshotId = state.nextSnapshotId
    state.nextSnapshotId += 1
    state.snapshots[pid] = AppSnapshot(id: snapshotId, pid: pid, elements: tree.elements, mapping: mapping)
    state.mappings[pid] = mapping
    let limit = max(1, min(params.maxLines ?? readTextMaxLines, readTextMaxLines))
    let text = readTextLines(tree.infos, limit: limit)
    return ReadTextResult(
        app: appInfo(app),
        windowTitle: tree.unresponsive ? nil : axString(window, kAXTitleAttribute as String),
        lines: text.lines,
        truncated: text.truncated || tree.truncated
    )
}

private func axValueText(_ element: AXUIElement) -> String? { axString(element, kAXValueAttribute as String) }

/// The first descendant (breadth first, bounded and cycle-safe) whose role is in `roles` and whose
/// title or description matches `option`.
private func findOptionChild(of element: AXUIElement, roles: Set<String>, option: String, depth: Int = 4) -> AXUIElement? {
    var queue: [(AXUIElement, Int)] = [(element, 0)]
    var seen = Set<AXElementIdentity>([AXElementIdentity(element: element)])
    var visited = 0
    while !queue.isEmpty, visited < 400 {
        let (current, level) = queue.removeFirst()
        visited += 1
        AXUIElementSetMessagingTimeout(current, 0.5)
        if level > 0, let role = axString(current, kAXRoleAttribute as String), roles.contains(role),
           optionMatches(axString(current, kAXTitleAttribute as String), option) || optionMatches(axString(current, kAXDescriptionAttribute as String), option) {
            return current
        }
        if level < depth {
            for child in axChildren(current) where seen.insert(AXElementIdentity(element: child)).inserted {
                queue.append((child, level + 1))
            }
        }
    }
    return nil
}

/// Chooses an option of a popup button, radio group, tab group, checkbox/switch, combo box or
/// slider through Accessibility (no pointer, no key events), then reads the control back.
func selectOption(_ params: SelectOptionParams) async throws -> SelectOptionResult {
    try requireAccessibility()
    let app = try resolveRunningApp(params.app)
    let target = try element(params.elementIndex, of: app)
    let role = axString(target, kAXRoleAttribute as String) ?? ""
    let subrole = axString(target, kAXSubroleAttribute as String)
    if secureRoles.contains(role) || subrole.map(secureRoles.contains) == true {
        throw HelperError(code: "option_unsupported", message: "Secure fields are never changed.")
    }
    if (axAttribute(target, kAXEnabledAttribute as String) as? Bool) == false {
        throw HelperError(code: "option_unsupported", message: "Element \(params.elementIndex) is disabled.")
    }
    let option = params.option
    var verified = false
    var valueAfter: String?
    let observation: BackgroundActionObservation?
    switch role {
    case "AXPopUpButton", "AXMenuButton":
        observation = try await performBackgroundAction(on: app) {
            guard AXUIElementPerformAction(target, "AXPress" as CFString) == .success else {
                throw HelperError(code: "action_failed", message: "The popup did not open. Nothing was selected.")
            }
        }
        var item: AXUIElement?
        for _ in 0..<10 {
            item = findOptionChild(of: target, roles: ["AXMenuItem"], option: option)
            if item != nil { break }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        guard let item else {
            _ = AXUIElementPerformAction(target, "AXCancel" as CFString)
            throw HelperError(code: "option_not_found", message: "The popup has no option named \(quote(option)).")
        }
        guard AXUIElementPerformAction(item, "AXPress" as CFString) == .success else {
            throw HelperError(code: "action_failed", message: "The app did not choose \(quote(option)).")
        }
        // The menu's tracking loop ends asynchronously: give the control up to a second to show the new choice.
        for _ in 0..<10 {
            try await Task.sleep(nanoseconds: 100_000_000)
            valueAfter = axValueText(target) ?? axString(target, kAXTitleAttribute as String)
            verified = optionMatches(valueAfter, option)
            if verified { break }
        }
        if !verified {
            // Some popups ignore a press on an item of a menu that is not being tracked: close it and set the value.
            _ = AXUIElementPerformAction(target, "AXCancel" as CFString)
            var settable = DarwinBoolean(false)
            if AXUIElementIsAttributeSettable(target, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue,
               AXUIElementSetAttributeValue(target, kAXValueAttribute as CFString, option as CFString) == .success {
                try await Task.sleep(nanoseconds: 150_000_000)
                valueAfter = axValueText(target) ?? axString(target, kAXTitleAttribute as String)
                verified = optionMatches(valueAfter, option)
            }
        }
    case "AXRadioGroup", "AXTabGroup":
        guard let button = findOptionChild(of: target, roles: ["AXRadioButton", "AXTab"], option: option, depth: 2) else {
            throw HelperError(code: "option_not_found", message: "\(role == "AXTabGroup" ? "The tab group" : "The radio group") has no option named \(quote(option)).")
        }
        observation = try await performBackgroundAction(on: app) {
            guard AXUIElementPerformAction(button, "AXPress" as CFString) == .success else {
                throw HelperError(code: "action_failed", message: "The app did not select \(quote(option)).")
            }
        }
        try await Task.sleep(nanoseconds: 100_000_000)
        let selected = (axValueText(button) ?? "") == "1"
        valueAfter = selected ? axString(button, kAXTitleAttribute as String) ?? option : nil
        verified = selected
    case "AXRadioButton":
        guard optionMatches(axString(target, kAXTitleAttribute as String), option) || parseToggleOption(option) == true else {
            throw HelperError(code: "option_not_found", message: "This radio button is not named \(quote(option)).")
        }
        observation = try await performBackgroundAction(on: app) {
            guard AXUIElementPerformAction(target, "AXPress" as CFString) == .success else {
                throw HelperError(code: "action_failed", message: "The app did not select the radio button.")
            }
        }
        try await Task.sleep(nanoseconds: 100_000_000)
        valueAfter = axValueText(target)
        verified = valueAfter == "1"
    case "AXCheckBox", "AXSwitch":
        guard let wanted = parseToggleOption(option) else {
            throw HelperError.invalidRequest("A \(role) takes the option on or off.")
        }
        let current = (axValueText(target) ?? "0") == "1"
        if current == wanted {
            observation = nil
        } else {
            observation = try await performBackgroundAction(on: app) {
                guard AXUIElementPerformAction(target, "AXPress" as CFString) == .success else {
                    throw HelperError(code: "action_failed", message: "The app did not toggle the control.")
                }
            }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        valueAfter = axValueText(target)
        verified = ((valueAfter ?? "0") == "1") == wanted
    case "AXSlider", "AXIncrementor", "AXStepper":
        guard let number = Double(option.trimmingCharacters(in: .whitespaces)) else {
            throw HelperError.invalidRequest("A \(role) takes a number as the option.")
        }
        var settable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(target, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue else {
            throw HelperError(code: "option_unsupported", message: "Element \(params.elementIndex) does not let its value be set.")
        }
        observation = try await performBackgroundAction(on: app) {
            guard AXUIElementSetAttributeValue(target, kAXValueAttribute as CFString, NSNumber(value: number)) == .success else {
                throw HelperError(code: "action_failed", message: "The app refused the new value.")
            }
        }
        valueAfter = axValueText(target)
        verified = setValueVerified(kind: .number, requested: option, readBack: valueAfter)
    case "AXComboBox":
        observation = try await performBackgroundAction(on: app) {
            guard AXUIElementSetAttributeValue(target, kAXValueAttribute as CFString, option as CFString) == .success else {
                throw HelperError(code: "action_failed", message: "The app refused the new value.")
            }
        }
        valueAfter = axValueText(target)
        verified = setValueVerified(kind: .text, requested: option, readBack: valueAfter)
    default:
        throw HelperError(code: "option_unsupported", message: "Element \(params.elementIndex) (\(role.isEmpty ? "unknown role" : role)) has no options to select. Use computer_use_perform_action or computer_use_set_value.")
    }
    return SelectOptionResult(
        performed: "select_option",
        role: role,
        verified: verified,
        valueAfter: valueAfter.map { String($0.prefix(300)) },
        background: observation
    )
}

// MARK: - Action verification

/// Reads, shortly after a foreground action, which app is in front, the target window's title and
/// how many windows it has, and the focused element's role and label (never its value). Every
/// Accessibility read is bounded; nothing is changed. nil when Accessibility is not granted or the
/// app quit.
func observeAfterAction(_ query: String) async -> ActionObservation? {
    try? await Task.sleep(nanoseconds: actionObservationSettleNanoseconds)
    guard AXIsProcessTrusted(), let app = try? resolveRunningApp(query), !app.isTerminated else { return nil }
    let front = NSWorkspace.shared.frontmostApplication
    let application = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(application, 0.5)
    let window = axAttribute(application, kAXFocusedWindowAttribute as String).flatMap { value -> AXUIElement? in
        CFGetTypeID(value) == AXUIElementGetTypeID() ? (value as! AXUIElement) : nil
    }
    if let window { AXUIElementSetMessagingTimeout(window, 0.5) }
    let windowCount = (axAttribute(application, kAXWindowsAttribute as String) as? [AXUIElement])?.count
    let focused = axAttribute(application, kAXFocusedUIElementAttribute as String).flatMap { value -> OutlinedElement? in
        guard CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        let element = value as! AXUIElement
        AXUIElementSetMessagingTimeout(element, 0.5)
        return outlinedElement(
            role: axString(element, kAXRoleAttribute as String),
            title: axString(element, kAXTitleAttribute as String),
            description: axString(element, kAXDescriptionAttribute as String)
        )
    }
    let title = window.flatMap { axString($0, kAXTitleAttribute as String) }.map { $0.count > 120 ? String($0.prefix(119)) + "…" : $0 }
    return ActionObservation(
        frontmostApp: front?.localizedName,
        targetFrontmost: front?.processIdentifier == app.processIdentifier,
        windowTitle: title,
        windowCount: windowCount,
        focused: focused
    )
}

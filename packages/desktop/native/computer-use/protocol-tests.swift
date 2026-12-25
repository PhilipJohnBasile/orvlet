import Foundation

/// Unit tests for the Computer Use helper protocol and its pure logic. Run with:
///   swiftc -O -parse-as-library -target arm64-apple-macos14.0 Protocol.swift protocol-tests.swift -o /tmp/cu-tests && /tmp/cu-tests
///
/// Accessibility, ScreenCaptureKit and CGEvent are not exercised here; they need a real session
/// with permissions and are covered by the manual smoke test in specs/computer-use.md.

@main struct ProtocolTests {
    static func main() async throws {
        var failures: [String] = []

        func check(_ name: String, _ condition: Bool) {
            print(condition ? "[OK] \(name)" : "[FAIL] \(name)")
            if !condition { failures.append(name) }
        }

        func object(_ line: String) -> [String: Any]? {
            (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any]
        }

        #if CUA_PHASE_OBSERVER_TEST
        var records: [String] = []
        let phase = RequestPhaseObserver(requestID: 71, now: { 5_000_000 }) { records.append($0) }
        phase.emit(.content, begin: true)
        phase.emit(.content, begin: false)
        check("phase correlation", records.count == 2 && records.allSatisfy { $0.contains("request=71") })
        check("phase allowlist", records[0] == "[computer-use] phase request=71 stage=content boundary=begin elapsedMs=0\n")
        check("phase no caller payload", records.allSatisfy { !$0.contains("app=") && !$0.contains("params=") && !$0.contains("error=") })
        let failing = RequestPhaseObserver(requestID: 72) { _ in throw NSError(domain: "private sink", code: 1) }
        failing.emit(.image, begin: true)
        check("sink failure does not throw", true)
        let replyBefore = encodeSuccess(id: 71, result: ["pong": true])
        phase.emit(.request, begin: false)
        check("public reply unchanged", replyBefore == encodeSuccess(id: 71, result: ["pong": true]))
        var clock: UInt64 = 1_000_000
        var timed: [String] = []
        let elapsed = RequestPhaseObserver(requestID: 73, now: { clock }) { timed.append($0) }
        clock = 4_000_000
        elapsed.emit(.tree, begin: true)
        check("monotonic elapsed from request start", timed[0].contains("elapsedMs=3"))
        #endif

        // Envelope decoding.
        if let request = try? parseRequestLine(#"{"id":7,"method":"click","params":{"app":"TextEdit","x":10.5,"y":20,"button":"right","clickCount":2}}"#) {
            check("request id", request.id == 7)
            check("request method", request.method == "click")
            let params = try? decodeParams(ClickParams.self, from: request.params)
            check("click params app", params?.app == "TextEdit")
            check("click params coordinates", params?.x == 10.5 && params?.y == 20)
            check("click params button", params?.button == .right)
            check("click params count", params?.clickCount == 2)
            check("click params element absent", params?.elementIndex == nil)
        } else {
            check("request parses", false)
        }
        if let request = try? parseRequestLine(#"{"id":1,"method":"permissions"}"#) {
            check("missing params are allowed", request.params == nil)
        } else {
            check("request without params parses", false)
        }

        func throwsCode(_ code: String, _ body: () throws -> Void) -> Bool {
            do {
                try body()
                return false
            } catch let error as HelperError {
                return error.code == code
            } catch {
                return false
            }
        }
        check("malformed JSON is invalid_request", throwsCode("invalid_request") { _ = try parseRequestLine("not json") })
        check("missing id is invalid_request", throwsCode("invalid_request") { _ = try parseRequestLine(#"{"method":"ping"}"#) })
        check("empty line is invalid_request", throwsCode("invalid_request") { _ = try parseRequestLine("") })
        check("missing required param is invalid_request", throwsCode("invalid_request") {
            _ = try decodeParams(TypeTextParams.self, from: .object(["app": .string("Notes")]))
        })
        check("wrong param type is invalid_request", throwsCode("invalid_request") {
            _ = try decodeParams(ScrollParams.self, from: .object(["app": .string("Notes"), "direction": .string("sideways")]))
        })

        // Response encoding.
        let success = encodeSuccess(id: 3, result: ActionResult(performed: "press", x: nil, y: nil))
        check("success line has no newline", !success.contains("\n"))
        if let decoded = object(success) {
            check("success type", decoded["type"] as? String == "response")
            check("success ok", decoded["ok"] as? Bool == true)
            check("success id", decoded["id"] as? Int == 3)
            check("success result", (decoded["result"] as? [String: Any])?["performed"] as? String == "press")
        } else {
            check("success decodes", false)
        }
        let failure = encodeFailure(id: nil, error: HelperError.appNotFound("Nope"))
        if let decoded = object(failure) {
            check("failure ok false", decoded["ok"] as? Bool == false)
            check("failure without id", decoded["id"] == nil)
            check("failure code", (decoded["error"] as? [String: Any])?["code"] as? String == "app_not_found")
        } else {
            check("failure decodes", false)
        }
        let multiline = encodeSuccess(id: 4, result: ["text": "line one\nline two"])
        check("embedded newlines are escaped", !multiline.contains("\n") && multiline.contains("\\n"))
        if let ready = object(encodeLine(ReadyLine(osVersion: "27.0.0"))) {
            check("ready line", ready["type"] as? String == "ready" && ready["protocolVersion"] as? Int == computerUseProtocolVersion)
        } else {
            check("ready decodes", false)
        }
        let oversized = encodeSuccess(id: 5, result: ["data": String(repeating: "a", count: computerUseMaxLineBytes + 1)])
        check("oversized response becomes an error", object(oversized).flatMap { ($0["error"] as? [String: Any])?["code"] as? String } == "response_too_large")

        // Coordinate mapping.
        let mapping = CoordinateMapping(windowOriginX: 100, windowOriginY: 50, scale: 2)
        let global = mapping.toGlobal(x: 40, y: 20)
        check("window pixels to global points", global.x == 120 && global.y == 60)
        check("global frame to window pixels", mapping.fromGlobal(Rect(x: 110, y: 60, width: 30, height: 10)) == Rect(x: 20, y: 20, width: 60, height: 20))
        let points = CoordinateMapping(windowOriginX: 10, windowOriginY: 10, scale: 1)
        check("point space name", points.spaceName.hasPrefix("window points"))
        check("zero scale does not divide by zero", CoordinateMapping(windowOriginX: 0, windowOriginY: 0, scale: 0).toGlobal(x: 5, y: 5) == (5, 5))

        let capped = scaledImageSize(pointWidth: 1600, pointHeight: 1000, backingScale: 2, maxEdge: 1280)
        check("screenshot capped to max edge", capped.width == 1280 && capped.height == 800)
        let small = scaledImageSize(pointWidth: 400, pointHeight: 300, backingScale: 2, maxEdge: 1280)
        check("small window keeps native resolution", small.width == 800 && small.height == 600)

        // App matching.
        let candidates = [
            AppCandidate(name: "TextEdit", bundleId: "com.apple.TextEdit", pid: 10, regular: true),
            AppCandidate(name: "Helper", bundleId: "com.example.helper", pid: 11, regular: false),
            AppCandidate(name: "Helper", bundleId: "com.example.helper-app", pid: 12, regular: true),
        ]
        check("match by name", matchApp("textedit", in: candidates)?.pid == 10)
        check("match by .app name", matchApp("TextEdit.app", in: candidates)?.pid == 10)
        check("match by bundle id", matchApp("com.apple.textedit", in: candidates)?.pid == 10)
        check("match by pid", matchApp("pid:11", in: candidates)?.pid == 11)
        check("regular app wins a name tie", matchApp("Helper", in: candidates)?.pid == 12)
        check("no match", matchApp("Safari", in: candidates) == nil)
        check("empty query", matchApp("  ", in: candidates) == nil)

        // Keys.
        if let combo = try? parseKeyCombo("cmd+shift+t") {
            check("cmd+shift+t", combo.keyCode == 0x11 && combo.command && combo.shift && !combo.option && !combo.control)
        } else {
            check("cmd+shift+t parses", false)
        }
        check("Return", (try? parseKeyCombo("Return"))?.keyCode == 0x24)
        check("escape alias", (try? parseKeyCombo("esc"))?.keyCode == 0x35)
        check("arrow alias", (try? parseKeyCombo("ArrowDown"))?.keyCode == 0x7D)
        check("option alias", (try? parseKeyCombo("alt+f4"))?.option == true)
        check("symbol modifiers", (try? parseKeyCombo("⌘⇧S")).map { $0.command && $0.shift && $0.keyCode == 0x01 } == true)
        check("plus key", (try? parseKeyCombo("cmd++")).map { $0.command && $0.keyCode == 0x18 } == true)
        check("unknown key rejected", throwsCode("invalid_request") { _ = try parseKeyCombo("cmd+banana") })
        check("unknown modifier rejected", throwsCode("invalid_request") { _ = try parseKeyCombo("hyper+a") })
        check("empty key rejected", throwsCode("invalid_request") { _ = try parseKeyCombo("") })

        // Typing.
        check("chunks respect the limit", chunkTextForTyping(String(repeating: "a", count: 40), maxUnits: 16).map(\.count) == [16, 16, 8])
        let emoji = String(repeating: "😀", count: 9)
        check("chunks never split a surrogate pair", chunkTextForTyping(emoji, maxUnits: 16).allSatisfy { $0.utf16.count <= 16 } && chunkTextForTyping(emoji, maxUnits: 16).joined() == emoji)
        check("typing segments", typingSegments("Hello\nWorld\n") == [.text("Hello"), .newline, .text("World"), .newline])
        check("crlf is one newline", typingSegments("a\r\nb") == [.text("a"), .newline, .text("b")])

        // Element text.
        check("secure value hidden", sanitizedAttribute("hunter2", role: "AXSecureTextField", subrole: nil, isValue: true) == "[secure text hidden]")
        check("secure subrole hidden", sanitizedAttribute("hunter2", role: "AXTextField", subrole: "AXSecureTextField", isValue: true) == "[secure text hidden]")
        check("empty secure value is nil", sanitizedAttribute("", role: "AXSecureTextField", subrole: nil, isValue: true) == nil)
        // Web password fields (Orvlet's masked credential prompt) report AXPasswordField.
        check("web password role hidden", sanitizedAttribute("hunter2", role: "AXPasswordField", subrole: nil, isValue: true) == "[secure text hidden]")
        check("web password subrole hidden", sanitizedAttribute("hunter2", role: "AXTextField", subrole: "AXPasswordField", isValue: true) == "[secure text hidden]")
        check("whitespace becomes nil", sanitizedAttribute("  \n ", role: "AXButton", subrole: nil, isValue: false) == nil)
        let long = sanitizedAttribute(String(repeating: "x", count: 500), role: "AXStaticText", subrole: nil, isValue: true)
        check("long value truncated", long?.count == maxAttributeLength + 1 && long?.hasSuffix("…") == true)

        if let request = try? parseRequestLine(#"{"id":9,"method":"selectMenuItem","params":{"app":"pid:4","path":["File","Export..."]}}"#),
           let params = try? decodeParams(SelectMenuItemParams.self, from: request.params) {
            check("menu params decode", params.path == ["File", "Export..."] && params.app == "pid:4")
        } else {
            check("menu request parses", false)
        }
        check("menu select needs two parts", throwsCode("invalid_request") { try validateMenuPath(["File"], forSelection: true) })
        check("menu list allows one part", (try? validateMenuPath(["File"], forSelection: false)) != nil)
        check("menu path max eight parts", throwsCode("invalid_request") { try validateMenuPath(Array(repeating: "a", count: 9), forSelection: false) })
        check("empty menu part rejected", throwsCode("invalid_request") { try validateMenuPath(["File", " "], forSelection: true) })
        let titles = ["New", "Open…", "Export as PDF...", "Export…", "Close Window"]
        check("menu exact match ignores case", matchMenuTitle("close window", in: titles) == 4)
        check("three dots equal an ellipsis", matchMenuTitle("Open...", in: titles) == 1)
        check("missing ellipsis still matches", matchMenuTitle("Export", in: titles) == 3)
        check("exact match wins over prefix", matchMenuTitle("export as pdf…", in: titles) == 2)
        check("unknown menu title", matchMenuTitle("Print", in: titles) == nil)
        check("menu not found lists titles", menuItemNotFound("Print", available: titles).message.contains("\"Close Window\""))
        check("menu shortcut cmd", formatMenuShortcut(character: "s", modifiers: 0) == "⌘S")
        check("menu shortcut shift cmd", formatMenuShortcut(character: "s", modifiers: 1) == "⇧⌘S")
        check("menu shortcut ctrl option no cmd", formatMenuShortcut(character: "f", modifiers: 2 | 4 | 8) == "⌃⌥F")
        check("no shortcut", formatMenuShortcut(character: nil, modifiers: 0) == nil)

        let plain = clipboardReadResult(text: "hello", types: ["public.utf8-plain-text"], maxChars: nil)
        check("clipboard text", plain.text == "hello" && plain.characters == 5 && !plain.truncated && !plain.concealed)
        let concealed = clipboardReadResult(text: "hunter2", types: ["public.utf8-plain-text", "org.nspasteboard.ConcealedType"], maxChars: nil)
        check("concealed clipboard never returns text", concealed.text == nil && concealed.concealed && concealed.characters == 0)
        let cut = clipboardReadResult(text: String(repeating: "x", count: 50), types: [], maxChars: 10)
        check("clipboard truncated", cut.text?.count == 10 && cut.truncated && cut.characters == 50)
        check("clipboard limit capped", clipboardReadResult(text: String(repeating: "y", count: 150_000), types: [], maxChars: 500_000).text?.count == maxClipboardChars)
        check("empty clipboard", clipboardReadResult(text: nil, types: [], maxChars: nil).text == nil)

        let zoomed = zoomSourceRect(x: 100, y: 50, width: 200, height: 100, scale: 2, windowWidth: 800, windowHeight: 600)
        check("zoom converts pixels to points", zoomed == Rect(x: 50, y: 25, width: 100, height: 50))
        check("zoom clamps to the window", zoomSourceRect(x: -20, y: -20, width: 100, height: 100, scale: 1, windowWidth: 50, windowHeight: 60) == Rect(x: 0, y: 0, width: 50, height: 60))
        check("zoom outside the window", zoomSourceRect(x: 900, y: 10, width: 100, height: 100, scale: 1, windowWidth: 800, windowHeight: 600) == nil)
        check("zoom empty region", zoomSourceRect(x: 1, y: 1, width: 0, height: 10, scale: 1, windowWidth: 800, windowHeight: 600) == nil)

        check("cocoa frame to top-left", globalTopLeftFrame(cocoaX: 0, cocoaY: 0, width: 1440, height: 900, mainDisplayHeight: 900) == Rect(x: 0, y: 0, width: 1440, height: 900))
        check("display above the main one", globalTopLeftFrame(cocoaX: 0, cocoaY: 900, width: 1920, height: 1080, mainDisplayHeight: 900) == Rect(x: 0, y: -1080, width: 1920, height: 1080))
        let mainDisplay = DisplayInfo(displayId: 1, name: "Built-in", frame: Rect(x: 0, y: 0, width: 1440, height: 900), visibleFrame: Rect(x: 0, y: 25, width: 1440, height: 875), scale: 2, main: true)
        let external = DisplayInfo(displayId: 2, name: "External", frame: Rect(x: 1440, y: 0, width: 1920, height: 1080), visibleFrame: Rect(x: 1440, y: 25, width: 1920, height: 1055), scale: 1, main: false)
        check("window on the main display", displayContaining(Rect(x: 100, y: 100, width: 400, height: 300), in: [mainDisplay, external])?.displayId == 1)
        check("window mostly on the external display", displayContaining(Rect(x: 1300, y: 100, width: 600, height: 300), in: [mainDisplay, external])?.displayId == 2)
        check("window off every display", displayContaining(Rect(x: -5000, y: 0, width: 10, height: 10), in: [mainDisplay, external]) == nil)
        let moved = positionOnDisplay(window: Rect(x: 100, y: 125, width: 400, height: 300), from: mainDisplay, to: external.visibleFrame)
        check("move keeps the relative offset", moved.x == 1540 && moved.y == 125)
        let clamped = positionOnDisplay(window: Rect(x: 1300, y: 700, width: 400, height: 300), from: mainDisplay, to: external.visibleFrame)
        check("move keeps the window inside", clamped.x == 2740 && clamped.y == 700)
        let large = positionOnDisplay(window: Rect(x: 0, y: 25, width: 3000, height: 2000), from: mainDisplay, to: external.visibleFrame)
        check("too large a window goes to the top-left", large.x == 1440 && large.y == 25)
        if let decoded = object(encodeSuccess(id: 1, result: WindowInfo(windowId: 3, title: nil, frame: Rect(x: 0, y: 0, width: 1, height: 1), onScreen: true, displayId: 2))) {
            check("window info carries its display", (decoded["result"] as? [String: Any])?["displayId"] as? Int == 2)
        }

        let windows = [
            WindowServerEntry(pid: 5, layer: 25, windowId: 1, title: "menu", bounds: Rect(x: 0, y: 0, width: 300, height: 300), onScreen: true),
            WindowServerEntry(pid: 7, layer: 0, windowId: 2, title: "other", bounds: Rect(x: 0, y: 0, width: 300, height: 300), onScreen: true),
            WindowServerEntry(pid: 5, layer: 0, windowId: 3, title: "tiny", bounds: Rect(x: 0, y: 0, width: 20, height: 20), onScreen: true),
            WindowServerEntry(pid: 5, layer: 0, windowId: 4, title: "front", bounds: Rect(x: 0, y: 0, width: 800, height: 600), onScreen: true),
            WindowServerEntry(pid: 5, layer: 0, windowId: 5, title: "back", bounds: Rect(x: 0, y: 0, width: 800, height: 600), onScreen: true),
        ]
        check("frontmost window skips panels, other apps and tiny windows", pickFrontmostWindow(windows, pid: 5)?.windowId == 4)
        check("no window for an unknown app", pickFrontmostWindow(windows, pid: 99) == nil)
        if let request = try? parseRequestLine(#"{"id":2,"method":"screenshot","params":{"app":"pid:5","windowId":4}}"#) {
            check("screenshot takes a window id", (try? decodeParams(ScreenshotParams.self, from: request.params))?.windowId == 4)
        }

        let batchLine = #"{"id":3,"method":"batch","params":{"app":"pid:5","actions":[{"method":"click","params":{"x":1,"y":2}},{"method":"typeText","params":{"text":"hi"}},{"method":"wait","params":{"seconds":0.5}}]}}"#
        if let request = try? parseRequestLine(batchLine), let batch = try? decodeParams(BatchParams.self, from: request.params) {
            check("batch decodes", batch.actions.count == 3 && batch.actions[1].method == "typeText")
            check("batch validates", (try? validateBatch(batch.actions)) != nil)
            let clickParams = try? decodeParams(ClickParams.self, from: batchActionParams(batch.actions[0], app: batch.app))
            check("batch action gets the batch app", clickParams?.app == "pid:5" && clickParams?.x == 1)
            let waitParams = try? decodeParams(WaitParams.self, from: batchActionParams(batch.actions[2], app: batch.app))
            check("batch wait params", waitParams?.seconds == 0.5)
        } else {
            check("batch parses", false)
        }
        check("empty batch rejected", throwsCode("invalid_request") { try validateBatch([]) })
        check("long batch rejected", throwsCode("invalid_request") { try validateBatch(Array(repeating: BatchAction(method: "wait", params: nil), count: 21)) })
        check("batch cannot read the clipboard", throwsCode("invalid_request") { try validateBatch([BatchAction(method: "readClipboard", params: nil)]) })
        check("batch cannot nest", throwsCode("invalid_request") { try validateBatch([BatchAction(method: "batch", params: nil)]) })
        check("batch action cannot name an app", throwsCode("invalid_request") {
            try validateBatch([BatchAction(method: "click", params: .object(["app": .string("Terminal"), "x": .number(1), "y": .number(1)]))])
        })
        let batchResult = encodeSuccess(id: 4, result: BatchResult(completed: 1, results: [jsonValue(ActionResult(performed: "left_click", x: 1, y: 2))], failedIndex: 1, error: HelperErrorPayload(code: "app_not_frontmost", message: "no")))
        if let decoded = object(batchResult), let result = decoded["result"] as? [String: Any] {
            check("batch result reports the failure", result["completed"] as? Int == 1 && result["failedIndex"] as? Int == 1 && (result["error"] as? [String: Any])?["code"] as? String == "app_not_frontmost")
            check("batch result keeps completed results", ((result["results"] as? [[String: Any]])?.first?["performed"] as? String) == "left_click")
        } else {
            check("batch result decodes", false)
        }

        // Drag bounds: start inside the window, end on a display (specs/computer-use.md "Drag bounds").
        let dragWindow = Rect(x: 100, y: 200, width: 400, height: 300)
        let dragDisplays = [Rect(x: 0, y: 0, width: 1440, height: 900), Rect(x: 1440, y: 0, width: 2560, height: 1440)]
        let pointMapping = CoordinateMapping(windowOriginX: 100, windowOriginY: 200, scale: 1)
        let retinaMapping = CoordinateMapping(windowOriginX: 100, windowOriginY: 200, scale: 2)
        func dragInside(_ fx: Double, _ fy: Double, _ tx: Double, _ ty: Double, _ mapping: CoordinateMapping) throws -> Bool {
            try checkDragBounds(from: mapping.toGlobal(x: fx, y: fy), to: mapping.toGlobal(x: tx, y: ty), window: dragWindow, displays: dragDisplays, mapping: mapping)
        }
        check("drag inside the window is allowed", (try? dragInside(10, 10, 390, 290, pointMapping)) == true)
        check("drag on the window edges is allowed", (try? dragInside(0, 0, 400, 300, pointMapping)) == true)
        check("drag in screenshot pixels maps through the scale", (try? dragInside(20, 20, 780, 580, retinaMapping)) == true)
        check("drop outside the window but on a display is allowed", (try? dragInside(10, 10, 900, 10, pointMapping)) == false)
        check("drop on a second display is allowed", (try? dragInside(10, 10, 2000, 100, pointMapping)) == false)
        check("drag starting left of the window is refused", throwsCode("drag_out_of_bounds") { _ = try dragInside(-5, 10, 50, 50, pointMapping) })
        check("drag starting below the window is refused", throwsCode("drag_out_of_bounds") { _ = try dragInside(10, 301, 50, 50, pointMapping) })
        check("drag starting outside in screenshot pixels is refused", throwsCode("drag_out_of_bounds") { _ = try dragInside(801, 10, 50, 50, retinaMapping) })
        check("drag ending off every display is refused", throwsCode("drag_out_of_bounds") { _ = try dragInside(10, 10, 10, -500, pointMapping) })
        check("drag ending beyond the last display is refused", throwsCode("drag_out_of_bounds") { _ = try dragInside(10, 10, 5000, 10, pointMapping) })
        check("drag with an empty window is refused", throwsCode("drag_out_of_bounds") {
            _ = try checkDragBounds(from: (100, 200), to: (110, 210), window: Rect(x: 100, y: 200, width: 0, height: 0), displays: dragDisplays, mapping: pointMapping)
        })
        do {
            _ = try dragInside(-5, 10, 50, 50, retinaMapping)
        } catch let error as HelperError {
            check("out-of-bounds message names the window size in model units", error.message.contains("800x600"))
        } catch {
            check("out-of-bounds error type", false)
        }
        if let decoded = object(encodeSuccess(id: 5, result: DragResult(performed: "drag", x: 900, y: 10, droppedInside: false))), let result = decoded["result"] as? [String: Any] {
            check("drag result reports the drop", result["droppedInside"] as? Bool == false && result["performed"] as? String == "drag")
        }

        // Full screen.
        if let request = try? parseRequestLine(#"{"id":6,"method":"setFullScreen","params":{"app":"pid:5","fullScreen":true}}"#) {
            let params = try? decodeParams(SetFullScreenParams.self, from: request.params)
            check("setFullScreen params decode", params?.app == "pid:5" && params?.fullScreen == true)
        } else {
            check("setFullScreen parses", false)
        }
        check("setFullScreen needs the state", throwsCode("invalid_request") {
            _ = try decodeParams(SetFullScreenParams.self, from: .object(["app": .string("Notes")]))
        })
        if let decoded = object(encodeSuccess(id: 7, result: SetFullScreenResult(performed: "set_full_screen", fullScreen: true, frame: Rect(x: 0, y: 0, width: 1440, height: 900)))), let result = decoded["result"] as? [String: Any] {
            check("setFullScreen result", result["fullScreen"] as? Bool == true && (result["frame"] as? [String: Any])?["width"] as? Double == 1440)
        }
        var fullScreenReadCount = 0
        do {
            let confirmed = try await waitForFullScreenTransition(
                requested: true,
                pollCount: 3,
                pollIntervalNanoseconds: 1,
                readState: {
                    fullScreenReadCount += 1
                    return fullScreenReadCount == 3 ? true : false
                },
                sleep: { _ in }
            )
            check("setFullScreen waits for the requested state", confirmed && fullScreenReadCount == 3)
        } catch {
            check("setFullScreen waits for the requested state", false)
        }
        var timeoutCode: String?
        do {
            _ = try await waitForFullScreenTransition(
                requested: true,
                pollCount: 2,
                pollIntervalNanoseconds: 1,
                readState: { false },
                sleep: { _ in }
            )
        } catch let error as HelperError {
            timeoutCode = error.code
        } catch {
            timeoutCode = "unexpected"
        }
        check("setFullScreen timeout reports the last state", timeoutCode == "full_screen_transition_timeout")
        check("protocol version is 6", computerUseProtocolVersion == 6)
        // Protocol 5: where global dictation may type (specs/global-transcription-hotkey.md).
        check("a focused selection is reported", classifyFocusedSelection(role: "AXTextArea", subrole: "", hasSelectedTextRange: true) == "selection")
        check("a password field never reports a selection", classifyFocusedSelection(role: "AXTextField", subrole: "AXSecureTextField", hasSelectedTextRange: true) == "secure")
        check("an element without a selected range reports none", classifyFocusedSelection(role: "AXList", subrole: "", hasSelectedTextRange: false) == "none")
        // insertFocusedText measurement (global dictation into Notes lost its first typed chunk).
        let caret = FocusedTextMeasure(characters: 30, selectionLocation: 30, selectionLength: 0)
        check("an insertion at the caret lands", focusedInsertionOutcome(before: caret, after: FocusedTextMeasure(characters: 61, selectionLocation: 61, selectionLength: 0), insertedUnits: 31) == .landed)
        check("an insertion replacing a selection lands", focusedInsertionOutcome(before: FocusedTextMeasure(characters: 30, selectionLocation: 10, selectionLength: 5), after: FocusedTextMeasure(characters: 56, selectionLocation: 41, selectionLength: 0), insertedUnits: 31) == .landed)
        check("an insertion left selected lands with the caret to move", focusedInsertionOutcome(before: caret, after: FocusedTextMeasure(characters: 61, selectionLocation: 30, selectionLength: 31), insertedUnits: 31) == .landedSelected)
        check("an ignored insertion is unchanged", focusedInsertionOutcome(before: caret, after: caret, insertedUnits: 31) == .unchanged)
        check("a lost first chunk is altered, not landed", focusedInsertionOutcome(before: caret, after: FocusedTextMeasure(characters: 45, selectionLocation: 45, selectionLength: 0), insertedUnits: 31) == .altered)
        check("text that arrived elsewhere is altered", focusedInsertionOutcome(before: caret, after: FocusedTextMeasure(characters: 61, selectionLocation: 30, selectionLength: 0), insertedUnits: 31) == .altered)
        check("an empty insertion with no change lands", focusedInsertionOutcome(before: caret, after: caret, insertedUnits: 0) == .landed)
        if let decoded = try? JSONDecoder().decode(InsertFocusedTextParams.self, from: Data(#"{"app":"pid:7","text":"Dictation into Notes works too."}"#.utf8)) {
            check("insertFocusedText params decode", decoded.app == "pid:7" && decoded.text.hasPrefix("Dictation"))
        } else {
            check("insertFocusedText params decode", false)
        }
        check("a text field takes dictation", classifyFocusedTextInput(role: "AXTextField", subrole: "", enabled: true, hasSelectedTextRange: true, valueSettable: true, selectedTextSettable: true) == "editable")
        check("a text area without a settable value still takes typing", classifyFocusedTextInput(role: "AXTextArea", subrole: "", enabled: nil, hasSelectedTextRange: true, valueSettable: false, selectedTextSettable: false) == "editable")
        check("a password field is secure", classifyFocusedTextInput(role: "AXTextField", subrole: "AXSecureTextField", enabled: true, hasSelectedTextRange: true, valueSettable: true, selectedTextSettable: true) == "secure")
        check("a secure role is secure", classifyFocusedTextInput(role: "AXSecureTextField", subrole: "", enabled: true, hasSelectedTextRange: false, valueSettable: false, selectedTextSettable: false) == "secure")
        check("a disabled field takes nothing", classifyFocusedTextInput(role: "AXTextField", subrole: "", enabled: false, hasSelectedTextRange: true, valueSettable: true, selectedTextSettable: true) == "none")
        check("a list takes nothing", classifyFocusedTextInput(role: "AXList", subrole: "", enabled: true, hasSelectedTextRange: false, valueSettable: false, selectedTextSettable: false) == "none")
        check("a text role with no text attributes takes nothing", classifyFocusedTextInput(role: "AXTextField", subrole: "", enabled: true, hasSelectedTextRange: false, valueSettable: false, selectedTextSettable: false) == "none")
        check("a web editor with a selection takes dictation", classifyFocusedTextInput(role: "AXGroup", subrole: "", enabled: true, hasSelectedTextRange: true, valueSettable: false, selectedTextSettable: true) == "editable")
        check("a selection alone is not editable", classifyFocusedTextInput(role: "AXWebArea", subrole: "", enabled: true, hasSelectedTextRange: true, valueSettable: false, selectedTextSettable: false) == "none")
        let backgroundClick = try JSONDecoder().decode(ClickParams.self, from: Data(#"{"app":"TextEdit","elementIndex":2,"background":true}"#.utf8))
        check("background click decodes exact element", backgroundClick.background == true && backgroundClick.elementIndex == 2)
        let backgroundText = try JSONDecoder().decode(TypeTextParams.self, from: Data(#"{"app":"TextEdit","text":"hello","elementIndex":3,"background":true}"#.utf8))
        check("background text decodes exact element", backgroundText.background == true && backgroundText.elementIndex == 3)
        let foregroundText = try JSONDecoder().decode(TypeTextParams.self, from: Data(#"{"app":"TextEdit","text":"hello"}"#.utf8))
        check("foreground text remains default", foregroundText.background == nil && foregroundText.elementIndex == nil)

        // Background observation (row 1389): unchanged state, a self-activating target, a clipboard
        // change, pointer movement and a target that quit are each reported, never corrected.
        let quiet = BackgroundActionSnapshot(frontmostPid: 10, frontmostName: "Notes", pasteboardChangeCount: 7, pointerX: 100, pointerY: 200, targetTerminated: false)
        let unchanged = observeBackgroundAction(before: quiet, after: quiet, targetPid: 20)
        check("background observation reports an unchanged frontmost app", !unchanged.frontmostChanged && !unchanged.targetBecameFrontmost && unchanged.frontmostAppBefore == "Notes" && unchanged.frontmostAppAfter == "Notes")
        check("background observation reports unchanged clipboard and pointer", !unchanged.clipboardChanged && !unchanged.pointerMoved && !unchanged.targetTerminated)
        let activated = observeBackgroundAction(
            before: quiet,
            after: BackgroundActionSnapshot(frontmostPid: 20, frontmostName: "TextEdit", pasteboardChangeCount: 8, pointerX: 100.2, pointerY: 260, targetTerminated: false),
            targetPid: 20
        )
        check("background observation reports a target that brought itself forward", activated.frontmostChanged && activated.targetBecameFrontmost && activated.frontmostAppAfter == "TextEdit")
        check("background observation reports clipboard and pointer changes", activated.clipboardChanged && activated.pointerMoved)
        let subPoint = observeBackgroundAction(
            before: quiet,
            after: BackgroundActionSnapshot(frontmostPid: 10, frontmostName: "Notes", pasteboardChangeCount: 7, pointerX: 100.4, pointerY: 199.6, targetTerminated: false),
            targetPid: 20
        )
        check("background observation ignores sub-point pointer noise", !subPoint.pointerMoved)
        let otherApp = observeBackgroundAction(
            before: quiet,
            after: BackgroundActionSnapshot(frontmostPid: 30, frontmostName: "Safari", pasteboardChangeCount: 7, pointerX: 100, pointerY: 200, targetTerminated: true),
            targetPid: 20
        )
        check("background observation separates a user app switch from target activation", otherApp.frontmostChanged && !otherApp.targetBecameFrontmost)
        check("background observation reports a target that quit", otherApp.targetTerminated)
        let alreadyFront = observeBackgroundAction(
            before: BackgroundActionSnapshot(frontmostPid: 20, frontmostName: "TextEdit", pasteboardChangeCount: 1, pointerX: 0, pointerY: 0, targetTerminated: false),
            after: BackgroundActionSnapshot(frontmostPid: 20, frontmostName: "TextEdit", pasteboardChangeCount: 1, pointerX: 0, pointerY: 0, targetTerminated: false),
            targetPid: 20
        )
        check("a target that was already frontmost did not become frontmost", !alreadyFront.targetBecameFrontmost && !alreadyFront.frontmostChanged)
        check("terminated target error code is stable", backgroundTargetTerminatedError(appName: "TextEdit").code == "app_terminated")
        let foregroundJSON = String(data: try JSONEncoder().encode(ActionResult(performed: "left_click", x: 1, y: 2)), encoding: .utf8) ?? ""
        check("foreground action results carry no background observation", !foregroundJSON.contains("background"))
        let backgroundJSON = String(data: try JSONEncoder().encode(ActionResult(performed: "press", x: nil, y: nil, background: unchanged)), encoding: .utf8) ?? ""
        let backgroundObject = object(backgroundJSON)
        let encodedObservation = backgroundObject?["background"] as? [String: Any]
        check("background action results encode the observation", encodedObservation?["frontmostChanged"] as? Bool == false && encodedObservation?["clipboardChanged"] as? Bool == false && encodedObservation?["frontmostAppBefore"] as? String == "Notes")
        let menuJSON = String(data: try JSONEncoder().encode(SelectMenuItemResult(performed: "select_menu_item", path: ["File", "New"], background: activated)), encoding: .utf8) ?? ""
        check("menu selection results encode the observation", (object(menuJSON)?["background"] as? [String: Any])?["targetBecameFrontmost"] as? Bool == true)


        // Demonstration input is action metadata only and printable values are reduced to a marker.
        check("demonstration typing retains only a generic text-entry marker", demonstrationKeyDisposition(keyCode: 0, modifiers: [], hasPrintableCharacters: true, secureField: false) == .textEntry)
        check("demonstration skips keys when secure focus cannot be inspected", demonstrationKeyDisposition(keyCode: 36, modifiers: [], hasPrintableCharacters: false, secureField: nil) == .skip)
        check("demonstration suppresses all secure-field keyboard events", demonstrationKeyDisposition(keyCode: 51, modifiers: [], hasPrintableCharacters: false, secureField: true) == .skip)
        check("demonstration keeps only named non-printable keys", demonstrationKeyDisposition(keyCode: 36, modifiers: [], hasPrintableCharacters: false, secureField: false) == .key("Return", []))
        check("demonstration preserves named shortcut metadata", demonstrationKeyDisposition(keyCode: 0, modifiers: ["Command", "Shift"], hasPrintableCharacters: true, secureField: false) == .key("A", ["Command", "Shift"]))
        check("demonstration never retains shifted typed characters", demonstrationKeyDisposition(keyCode: 0, modifiers: ["Shift"], hasPrintableCharacters: true, secureField: false) == .textEntry)
        check("demonstration never retains option-modified typed characters", demonstrationKeyDisposition(keyCode: 0, modifiers: ["Option"], hasPrintableCharacters: true, secureField: false) == .textEntry)
        check("demonstration names function keys", demonstrationKeyDisposition(keyCode: 122, modifiers: [], hasPrintableCharacters: false, secureField: false) == .key("F1", []))
        let demonstrationPoint = demonstrationWindowPoint(screenX: 150, screenY: 75, frame: Rect(x: 100, y: 50, width: 200, height: 100))
        check("demonstration click point is normalized to the window", demonstrationPoint?.x == 0.25 && demonstrationPoint?.y == 0.25)
        check("demonstration click outside its window is rejected", demonstrationWindowPoint(screenX: 99, screenY: 75, frame: Rect(x: 100, y: 50, width: 200, height: 100)) == nil)
        let actionEvent = DemonstrationInputEvent(at: 1, app: "Notes", bundleId: nil, windowTitle: nil, kind: .textEntry, button: nil, key: nil, modifiers: nil, direction: nil, x: nil, y: nil)
        let actionJSON = String(data: try! JSONEncoder().encode(actionEvent), encoding: .utf8) ?? ""
        let actionKeys = Set(object(actionJSON)?.keys.map { $0 } ?? [])
        check("demonstration wire event cannot carry typed values", actionKeys.isDisjoint(with: ["text", "characters", "value"]) && actionJSON.contains("text-entry"))

        // Capture deadline (CUA04): a stalled ScreenCaptureKit call ignores cancellation; the
        // deadline must still return on time (the row-777 task group waited for it: 6.4 s for 0.5 s).
        do {
            let started = Date()
            var code: String?
            do {
                _ = try await withDeadline(seconds: 0.3, timeoutError: HelperError(code: "screenshot_failed", message: "late")) { () async throws -> Int in
                    await withCheckedContinuation { (continuation: CheckedContinuation<Int, Never>) in
                        DispatchQueue.global().asyncAfter(deadline: .now() + 4) { continuation.resume(returning: 1) }
                    }
                }
            } catch let error as HelperError {
                code = error.code
            }
            let elapsed = Date().timeIntervalSince(started)
            check("deadline returns on time although the work ignores cancellation (\(String(format: "%.2f", elapsed)) s)", code == "screenshot_failed" && elapsed < 1.5)
            let quick = try? await withDeadline(seconds: 2, timeoutError: HelperError(code: "screenshot_failed", message: "late")) { 42 }
            check("deadline passes a prompt answer through", quick == 42)
            var passedThrough: String?
            do {
                _ = try await withDeadline(seconds: 2, timeoutError: HelperError(code: "screenshot_failed", message: "late")) { () async throws -> Int in
                    throw HelperError(code: "no_window", message: "x")
                }
            } catch let error as HelperError {
                passedThrough = error.code
            }
            check("deadline passes the work's own error through", passedThrough == "no_window")
        }

        // Teach mode: regions.
        let region = windowRegionToGlobal(CoordinateMapping(windowOriginX: 100, windowOriginY: 200, scale: 2), x: 40, y: 20, width: 200, height: 60)
        check("region maps screenshot pixels to global points", region == Rect(x: 120, y: 210, width: 100, height: 30))
        // The window moved by (+150, +90) after the mapping was taken: the region follows it.
        let mapped = CoordinateMapping(windowOriginX: 100, windowOriginY: 200, scale: 2)
        let followed = followMovedWindow(mapped, mappedWindowOrigin: (x: 101, y: 199), currentWindowOrigin: (x: 251, y: 289))
        check("moved window shifts the origin and keeps the scale", followed == CoordinateMapping(windowOriginX: 250, windowOriginY: 290, scale: 2))
        if let followed {
            check("moved window region follows the window", windowRegionToGlobal(followed, x: 40, y: 20, width: 200, height: 60) == Rect(x: 270, y: 300, width: 100, height: 30))
        }
        check("unmoved window keeps the mapping", followMovedWindow(mapped, mappedWindowOrigin: (x: 101, y: 199), currentWindowOrigin: (x: 101.3, y: 199.2)) == nil)
        let movedJSON = String(data: try! JSONEncoder().encode(ResolveRegionResult(rect: Rect(x: 1, y: 2, width: 3, height: 4), windowMoved: true)), encoding: .utf8) ?? ""
        let stillJSON = String(data: try! JSONEncoder().encode(ResolveRegionResult(rect: Rect(x: 1, y: 2, width: 3, height: 4))), encoding: .utf8) ?? ""
        check("resolveRegion reports a moved window", movedJSON.contains(#""windowMoved":true"#) && !stillJSON.contains("windowMoved"))
        check("outlined element without an index is not encoded", !stillJSON.contains("element"))
        let titled = outlinedElement(role: "AXButton", title: "  Bold ", description: "Make bold")
        check("outlined element prefers the title, trimmed", titled == OutlinedElement(role: "AXButton", label: "Bold"))
        check("outlined element falls back to the description", outlinedElement(role: "AXCheckBox", title: "", description: "Wrap") == OutlinedElement(role: "AXCheckBox", label: "Wrap"))
        check("outlined element without a label", outlinedElement(role: "AXTextArea", title: nil, description: "   ") == OutlinedElement(role: "AXTextArea", label: nil))
        check("outlined element without a role", outlinedElement(role: nil, title: nil, description: nil).role == "AXUnknown")
        let longLabel = outlinedElement(role: "AXStaticText", title: String(repeating: "x", count: 200), description: nil)
        check("outlined element label is at most 80 characters", longLabel.label?.count == 80 && longLabel.label?.hasSuffix("…") == true)
        let elementJSON = String(data: try! JSONEncoder().encode(ResolveRegionResult(rect: Rect(x: 1, y: 2, width: 3, height: 4), element: titled)), encoding: .utf8) ?? ""
        check("resolveRegion encodes the outlined element", elementJSON.contains(#""element":{"#) && elementJSON.contains(#""role":"AXButton""#) && elementJSON.contains(#""label":"Bold""#))
        if let request = try? parseRequestLine(#"{"id":8,"method":"resolveRegion","params":{"app":"pid:5","elementIndex":3}}"#) {
            check("resolveRegion params decode", (try? decodeParams(ResolveRegionParams.self, from: request.params))?.elementIndex == 3)
        } else {
            check("resolveRegion parses", false)
        }

        // Finding controls, on-screen text, element actions and action verification.
        func info(_ index: Int, _ role: String, subrole: String? = nil, title: String? = nil, value: String? = nil, description: String? = nil, identifier: String? = nil) -> ElementInfo {
            ElementInfo(index: index, parent: nil, depth: 0, role: role, subrole: subrole, title: title, value: value, description: description, identifier: identifier, frame: nil, actions: [], enabled: true, focused: false)
        }
        let saveButton = info(1, "AXButton", title: "Save Document")
        check("find: whole query, case-insensitive", elementMatches(saveButton, query: "save doc", role: nil))
        check("find: every word in any order", elementMatches(saveButton, query: "document save", role: nil))
        check("find: missing word does not match", !elementMatches(saveButton, query: "save picture", role: nil))
        check("find: diacritics ignored", elementMatches(info(2, "AXStaticText", value: "Résumé"), query: "resume", role: nil))
        check("find: role with or without AX prefix", elementMatches(saveButton, query: nil, role: "button") && elementMatches(saveButton, query: nil, role: "AXButton") && !elementMatches(saveButton, query: nil, role: "checkbox"))
        check("find: subrole matches as a role", elementMatches(info(3, "AXButton", subrole: "AXCloseButton"), query: nil, role: "closebutton"))
        check("find: description and identifier are searched", elementMatches(info(4, "AXButton", description: "Bold"), query: "bold", role: nil) && elementMatches(info(5, "AXButton", identifier: "toolbar-share"), query: "share", role: nil))
        check("find: a secure field's value never matches", !elementMatches(info(6, "AXTextField", subrole: "AXSecureTextField", value: "hunter2"), query: "hunter2", role: nil))
        check("find: empty query matches everything of the role", elementMatches(info(7, "AXCheckBox"), query: "   ", role: "checkbox"))
        let many = (0..<50).map { info($0, "AXButton", title: "Item \($0)") }
        let filtered = filterElements(many, query: "item", role: "button", limit: 5)
        check("find: results are capped, count is total", filtered.matches.count == 5 && filtered.count == 50 && filtered.matches.first?.index == 0)
        check("find: default and maximum caps", filterElements(many, query: nil, role: nil, limit: nil).matches.count == defaultFindResults && filterElements(many, query: nil, role: nil, limit: 100_000).matches.count == 50)
        if let request = try? parseRequestLine(#"{"id":9,"method":"findElements","params":{"app":"TextEdit","query":"Bold","role":"button","maxResults":3}}"#),
           let params = try? decodeParams(FindElementsParams.self, from: request.params) {
            check("findElements params decode", params.query == "Bold" && params.role == "button" && params.maxResults == 3 && params.maxElements == nil)
        } else {
            check("findElements params decode", false)
        }

        // Vision box (bottom-left, normalized) → image pixels (top-left) → window coordinates.
        let pixelBox = visionBoxToImageRect(x: 0.25, y: 0.5, width: 0.5, height: 0.25, imageWidth: 800, imageHeight: 400)
        check("ocr: vision box to image pixels", pixelBox == Rect(x: 200, y: 100, width: 400, height: 100))
        let captured = Rect(x: 100, y: 50, width: 400, height: 200) // 2 image pixels per point
        let pointRect = imageRectToWindowRect(pixelBox, capturedFrame: captured, imageWidth: 800, mapping: CoordinateMapping(windowOriginX: 100, windowOriginY: 50, scale: 1))
        check("ocr: image pixels to window points", pointRect == Rect(x: 100, y: 50, width: 200, height: 50))
        let shotSpace = imageRectToWindowRect(pixelBox, capturedFrame: captured, imageWidth: 800, mapping: CoordinateMapping(windowOriginX: 100, windowOriginY: 50, scale: 1.6))
        check("ocr: image pixels to the screenshot space the model uses", shotSpace == Rect(x: 160, y: 80, width: 320, height: 80))
        let centre = CoordinateMapping(windowOriginX: 100, windowOriginY: 50, scale: 1).toGlobal(x: pointRect.x + pointRect.width / 2, y: pointRect.y + pointRect.height / 2)
        check("ocr: a frame's centre clicks inside the text", centre.x == 300 && centre.y == 125)
        check("ocr: line query", textLineMatches("Export as PDF…", query: "export pdf") && !textLineMatches("Export as PDF…", query: "print") && textLineMatches("anything", query: nil))

        check("click modifiers parse", (try? parseClickModifiers(["cmd", "Shift", "⌥", "control"])) == ClickModifiers(command: true, shift: true, option: true, control: true))
        check("no click modifiers", (try? parseClickModifiers(nil))?.isEmpty == true && (try? parseClickModifiers([]))?.isEmpty == true)
        check("unknown click modifier is refused", (try? parseClickModifiers(["hyper"])) == nil)
        check("click modifiers are bounded", (try? parseClickModifiers(["cmd", "cmd", "cmd", "cmd", "cmd"])) == nil)
        if let request = try? parseRequestLine(#"{"id":10,"method":"click","params":{"app":"Finder","x":5,"y":6,"modifiers":["cmd"]}}"#),
           let params = try? decodeParams(ClickParams.self, from: request.params) {
            check("click modifiers decode", params.modifiers == ["cmd"] && params.x == 5)
        } else {
            check("click modifiers decode", false)
        }
        if let request = try? parseRequestLine(#"{"id":11,"method":"click","params":{"app":"Finder","elementIndex":2}}"#) {
            check("click without modifiers still decodes", (try? decodeParams(ClickParams.self, from: request.params))?.modifiers == nil)
        }
        if let request = try? parseRequestLine(#"{"id":12,"method":"scroll","params":{"app":"Preview","direction":"down","modifiers":["shift"]}}"#) {
            check("scroll modifiers decode", (try? decodeParams(ScrollParams.self, from: request.params))?.modifiers == ["shift"])
        }
        if let request = try? parseRequestLine(#"{"id":13,"method":"pressKey","params":{"app":"Preview","key":"down","repeatCount":5}}"#),
           let single = try? parseRequestLine(#"{"id":14,"method":"pressKey","params":{"app":"Preview","key":"down"}}"#) {
            check("key repeat decodes, absent means once", (try? decodeParams(PressKeyParams.self, from: request.params))?.repeatCount == 5 && (try? decodeParams(PressKeyParams.self, from: single.params))?.repeatCount == nil)
        }

        check("perform action names", normalizePerformableAction("show_menu") == "AXShowMenu" && normalizePerformableAction("AXIncrement") == "AXIncrement" && normalizePerformableAction("scrollToVisible") == "AXScrollToVisible" && normalizePerformableAction("press") == "AXPress")
        check("unlisted accessibility actions are refused", normalizePerformableAction("AXZoomWindow") == nil && normalizePerformableAction("") == nil && normalizePerformableAction("delete") == nil)

        check("set value: text roles", setValueKind(role: "AXTextField", subrole: nil) == .text && setValueKind(role: "AXTextArea", subrole: nil) == .text && setValueKind(role: "AXComboBox", subrole: nil) == .text)
        check("set value: number roles", setValueKind(role: "AXSlider", subrole: nil) == .number && setValueKind(role: "AXIncrementor", subrole: nil) == .number)
        check("set value: secure fields are never set", setValueKind(role: "AXTextField", subrole: "AXSecureTextField") == nil && setValueKind(role: "AXSecureTextField", subrole: nil) == nil)
        check("set value: other roles unsupported", setValueKind(role: "AXButton", subrole: nil) == nil && setValueKind(role: "AXCheckBox", subrole: nil) == nil)
        check("set value: numbers verify numerically", setValueVerified(kind: .number, requested: "0.5", readBack: "0.50") && !setValueVerified(kind: .number, requested: "0.5", readBack: "0.6") && !setValueVerified(kind: .number, requested: "x", readBack: "0"))
        check("set value: text verifies after normalization", setValueVerified(kind: .text, requested: "a\r\nb ", readBack: "a\nb") && !setValueVerified(kind: .text, requested: "abc", readBack: "abd") && !setValueVerified(kind: .text, requested: "abc", readBack: nil))
        func info(_ index: Int, _ parent: Int?, _ role: String, title: String? = nil, value: String? = nil) -> ElementInfo {
            ElementInfo(index: index, parent: parent, depth: 0, role: role, subrole: nil, title: title, value: value, description: nil, identifier: nil, frame: nil, actions: [], enabled: true, focused: false)
        }
        let textInfos = [
            info(0, nil, "AXStaticText", value: "Welcome"),
            info(1, nil, "AXCheckBox", title: "Notify me", value: "1"),
            info(2, nil, "AXCheckBox", title: "Dark mode", value: "0"),
            info(3, nil, "AXPopUpButton", title: "Quality", value: "High"),
            info(4, nil, "AXTable"),
            info(5, 4, "AXRow"),
            info(6, 5, "AXStaticText", value: "Alice"),
            info(7, 5, "AXStaticText", value: "42"),
            info(8, nil, "AXTextField", value: ""),
        ]
        let rendered = readTextLines(textInfos)
        check("read text: lines, toggles, popups and table rows", rendered.lines == ["Welcome", "[x] Notify me", "[ ] Dark mode", "Quality: High", "Alice | 42"] && !rendered.truncated)
        check("read text: the line limit truncates", readTextLines(textInfos, limit: 2).truncated && readTextLines(textInfos, limit: 2).lines.count == 2)
        check("select option: names match ignoring case and spaces", optionMatches(" High ", "high") && !optionMatches("Low", "high") && !optionMatches(nil, "x"))
        check("select option: toggles parse", parseToggleOption("On") == true && parseToggleOption("off") == false && parseToggleOption("maybe") == nil)
        let setJSON = String(data: try! JSONEncoder().encode(SetValueResult(performed: "set_value", verified: true, valueAfter: "abc")), encoding: .utf8) ?? ""
        check("set value result encodes", setJSON.contains(#""verified":true"#) && setJSON.contains(#""valueAfter":"abc""#) && !setJSON.contains("background"))

        let observed = ActionObservation(frontmostApp: "TextEdit", targetFrontmost: true, windowTitle: "Untitled", windowCount: 2, focused: OutlinedElement(role: "AXTextArea", label: nil))
        var observedAction = ActionResult(performed: "left_click", x: 1, y: 2)
        let plainJSON = String(data: try! JSONEncoder().encode(observedAction), encoding: .utf8) ?? ""
        observedAction.after = observed
        let afterJSON = String(data: try! JSONEncoder().encode(observedAction), encoding: .utf8) ?? ""
        check("action verification is encoded only when read", !plainJSON.contains("after") && afterJSON.contains(#""after":{"#) && afterJSON.contains(#""targetFrontmost":true"#) && afterJSON.contains(#""windowCount":2"#))
        check("action verification never carries a value", !afterJSON.contains("value"))

        // Row 2467: the approved window identity is re-checked before background input.
        let frame = Rect(x: 40, y: 40, width: 340, height: 160)
        let approved = WindowIdentity(pid: 501, windowNumber: 77, title: "Row fixture", frame: frame)
        let info = { (id: Int, title: String?, rect: Rect) in WindowInfo(windowId: id, title: title, frame: rect, onScreen: true) }
        check("window identity: same window, frame and title", windowIdentityMatches(approved, pid: 501,
            windows: [info(77, "Row fixture", frame)], frame: frame, title: "Row fixture"))
        check("window identity: another process is refused", !windowIdentityMatches(approved, pid: 502,
            windows: [info(77, "Row fixture", frame)], frame: frame, title: "Row fixture"))
        check("window identity: a moved window is refused", !windowIdentityMatches(approved, pid: 501,
            windows: [info(77, "Row fixture", Rect(x: 60, y: 40, width: 340, height: 160))], frame: Rect(x: 60, y: 40, width: 340, height: 160), title: "Row fixture"))
        check("window identity: a resized window is refused", !windowIdentityMatches(approved, pid: 501,
            windows: [info(77, "Row fixture", Rect(x: 40, y: 40, width: 400, height: 160))], frame: Rect(x: 40, y: 40, width: 400, height: 160), title: "Row fixture"))
        check("window identity: a closed or replaced window is refused", !windowIdentityMatches(approved, pid: 501,
            windows: [info(78, "Row fixture", frame)], frame: frame, title: "Row fixture"))
        check("window identity: a different title is refused when both are readable", !windowIdentityMatches(approved, pid: 501,
            windows: [info(77, "Other document", frame)], frame: frame, title: "Other document"))
        check("window identity: a missing title still matches by number and frame", windowIdentityMatches(
            WindowIdentity(pid: 501, windowNumber: 77, title: nil, frame: frame), pid: 501,
            windows: [info(77, nil, frame)], frame: frame, title: nil))
        let twin = [info(80, "Other", frame), info(81, "Row fixture", frame)]
        check("window identity: a title picks the right twin", matchingWindowInfo(twin, frame: frame, title: "Row fixture")?.windowId == 81)
        check("window identity: no twin by frame means no identity", matchingWindowInfo([info(80, "Other", Rect(x: 0, y: 0, width: 1, height: 1))], frame: frame, title: "Row fixture") == nil)

        // Row 2467: background key input is non-Command; focus restore yields to a user switch.
        check("background keys: text and shift combos are allowed", backgroundKeySupported(try! parseKeyCombo("a")) && backgroundKeySupported(try! parseKeyCombo("shift+tab")) && backgroundKeySupported(try! parseKeyCombo("return")) && backgroundKeySupported(try! parseKeyCombo("ctrl+a")))
        check("background keys: Command and Fn are foreground only", !backgroundKeySupported(try! parseKeyCombo("cmd+s")) && !backgroundKeySupported(try! parseKeyCombo("fn+tab")))
        if let request = try? parseRequestLine(#"{"id":15,"method":"pressKey","params":{"app":"TextEdit","key":"tab","background":true}}"#),
           let plain = try? parseRequestLine(#"{"id":16,"method":"pressKey","params":{"app":"TextEdit","key":"tab"}}"#) {
            check("press key background decodes, absent means foreground",
                (try? decodeParams(PressKeyParams.self, from: request.params))?.background == true
                    && (try? decodeParams(PressKeyParams.self, from: plain.params))?.background == nil)
        }
        check("focus restore: previous app after an action on the target", shouldRestoreFocus(previousPid: 9, targetPid: 501, frontmostAfter: 501, previousRunning: true))
        check("focus restore: skipped when the user switched apps", !shouldRestoreFocus(previousPid: 9, targetPid: 501, frontmostAfter: 10, previousRunning: true))
        check("focus restore: nothing to restore without a previous app", !shouldRestoreFocus(previousPid: nil, targetPid: 501, frontmostAfter: 501, previousRunning: true))
        check("focus restore: target was already frontmost", !shouldRestoreFocus(previousPid: 501, targetPid: 501, frontmostAfter: 501, previousRunning: true))
        check("focus restore: a quit previous app is not activated", !shouldRestoreFocus(previousPid: 9, targetPid: 501, frontmostAfter: 501, previousRunning: false))

        // Row 3306: cycle-safe AX traversal guard + bounded recursion depth.
        var cycleGuard = CycleSafeTraversalGuard<Int>(maxRecursionDepth: 4)
        var order: [Int] = []
        let cyclicGraph: [Int: [Int]] = [1: [2, 3], 2: [1, 4], 3: [4], 4: [2]]
        func dfs(_ node: Int, _ recursionDepth: Int) {
            guard cycleGuard.enter(node, recursionDepth: recursionDepth) else { return }
            order.append(node)
            for next in cyclicGraph[node] ?? [] { dfs(next, recursionDepth + 1) }
        }
        dfs(1, 0)
        check("cycle guard visits each node once on cyclic graph", order == [1, 2, 4, 3] && cycleGuard.hitCycle && !cycleGuard.hitRecursionLimit)

        var depthGuard = CycleSafeTraversalGuard<Int>(maxRecursionDepth: 3)
        var deepVisited: [Int] = []
        func walkChain(_ node: Int, _ recursionDepth: Int) {
            guard depthGuard.enter(node, recursionDepth: recursionDepth) else { return }
            deepVisited.append(node)
            if node < 20 { walkChain(node + 1, recursionDepth + 1) }
        }
        walkChain(0, 0)
        check("cycle guard caps raw recursion depth independently of folding", deepVisited == [0, 1, 2, 3] && depthGuard.hitRecursionLimit)

        // Row 3306: macOS ScreenCaptureKit / Control Center privacy indicator pills are filtered out.
        check("privacy indicator: StatusIndicator pill filtered", isPrivacyIndicatorWindow(title: "StatusIndicator", ownerName: "Control Center", ownerBundleId: "com.apple.controlcenter", layer: 0))
        check("privacy indicator: Screen Recording Indicator pill filtered", isPrivacyIndicatorWindow(title: "Screen Recording Indicator", ownerName: "TextEdit", ownerBundleId: "com.apple.TextEdit", layer: 0))
        check("privacy indicator: ScreenCaptureKit privacy pill filtered", isPrivacyIndicatorWindow(title: "Window Privacy Indicator", ownerName: nil, ownerBundleId: nil, layer: 0))
        check("privacy indicator: screencaptureui overlay filtered", isPrivacyIndicatorWindow(title: nil, ownerName: "screencaptureui", ownerBundleId: "com.apple.screencaptureui", layer: 0))
        check("privacy indicator: normal user app window kept", !isPrivacyIndicatorWindow(title: "Privacy Indicator Docs — Safari", ownerName: "Safari", ownerBundleId: "com.apple.Safari", layer: 0))
        let windowsWithPill = [
            WindowServerEntry(pid: 5, layer: 0, windowId: 10, title: "Screen Recording Indicator", bounds: Rect(x: 0, y: 0, width: 120, height: 44), onScreen: true, ownerName: "TextEdit"),
            WindowServerEntry(pid: 5, layer: 0, windowId: 11, title: "Notes.txt", bounds: Rect(x: 0, y: 0, width: 800, height: 600), onScreen: true, ownerName: "TextEdit"),
        ]
        check("frontmost window skips privacy indicator pill", pickFrontmostWindow(windowsWithPill, pid: 5)?.windowId == 11)

        if failures.isEmpty {
            print("All protocol tests passed.")
            exit(0)
        }
        print("\(failures.count) protocol test(s) failed.")
        exit(1)
    }
}

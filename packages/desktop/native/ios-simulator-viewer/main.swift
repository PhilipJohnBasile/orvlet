// A Main-owned stream for one selected iOS Simulator window. It sends only that window's frames
// over stdio and accepts pointer input only after resolving an accessible guest-screen rectangle.

import AppKit
import ApplicationServices
import CoreGraphics
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import IOKit.ps
import ScreenCaptureKit

let outputLock = NSLock()
func writeMessage(_ object: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
          let text = String(data: data, encoding: .utf8) else { return }
    outputLock.lock()
    FileHandle.standardOutput.write(Data((text + "\n").utf8))
    outputLock.unlock()
}

struct StreamStartResult: Codable {
    let streamId: String
    let width: Int
    let height: Int
    let inputAvailable: Bool
    let inputUnavailableReason: String?
    let targetFps: Int
    let cadenceReason: String
}

func currentViewerPowerState() -> ViewerPowerState {
    var onBattery = false
    if let snapshot = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
       let sourceType = IOPSGetProvidingPowerSourceType(snapshot)?.takeUnretainedValue() as String? {
        onBattery = sourceType == kIOPSBatteryPowerValue
    }
    return ViewerPowerState(
        onBattery: onBattery,
        lowPowerMode: ProcessInfo.processInfo.isLowPowerModeEnabled
    )
}

@MainActor
func screenMaximumFramesPerSecond(forWindowFrame frame: CGRect) -> Int {
    var displays = [CGDirectDisplayID](repeating: 0, count: 8)
    var displayCount: UInt32 = 0
    if CGGetDisplaysWithRect(frame, 8, &displays, &displayCount) == .success, displayCount > 0 {
        var highest = 0
        for id in displays.prefix(Int(displayCount)) {
            if let screen = NSScreen.screens.first(where: {
                ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id
            }) {
                highest = max(highest, screen.maximumFramesPerSecond)
            }
        }
        if highest > 0 { return highest }
    }
    return NSScreen.main?.maximumFramesPerSecond ?? 60
}

func encodeJpeg(_ image: CGImage) -> Data? {
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.76] as CFDictionary)
    return CGImageDestinationFinalize(destination) ? data as Data : nil
}

final class SimulatorWindowStream: NSObject, SCStreamOutput, SCStreamDelegate {
    let streamId: String
    let simulatorId: String
    let deviceName: String
    let displayWidth: Int
    let displayHeight: Int
    private(set) var inputAvailable = false
    private(set) var inputUnavailableReason: String?
    private var application: NSRunningApplication?
    private var selectedWindow: SCWindow?
    private var windowFrame: WindowRect?
    private var viewport: WindowRect?
    private var screenStream: SCStream?
    private let imageContext = CIContext(options: [.cacheIntermediates: false])
    private let frameQueue = DispatchQueue(label: "orvlet.ios-simulator-viewer.frames")
    private let stateLock = NSLock()
    private var sequence: UInt64 = 0
    private var latestSize = ViewerSize(width: 1, height: 1)
    private var stopped = false

    init(params: ViewerStartParams) {
        streamId = params.streamId
        simulatorId = params.deviceId.uppercased()
        deviceName = params.deviceName
        displayWidth = params.displayWidth
        displayHeight = params.displayHeight
    }

    func start() async throws -> StreamStartResult {
        guard CGPreflightScreenCaptureAccess() else {
            throw ViewerFailure(code: "screen_recording_permission_missing", message: "Grant Screen Recording to view the iOS Simulator window.")
        }
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        } catch {
            throw ViewerFailure(code: "screen_capture_unavailable", message: "The Simulator window could not be listed.")
        }
        // ScreenCaptureKit names each window's owner. NSWorkspace.runningApplications omits Xcode 27's
        // DeviceHub (it re-executes itself from a trampoline), so it cannot be the source of truth.
        let candidates = content.windows.compactMap { window -> SimulatorWindowCandidate? in
            guard let owner = window.owningApplication else { return nil }
            return SimulatorWindowCandidate(
                windowId: window.windowID,
                processId: owner.processID,
                bundleIdentifier: owner.bundleIdentifier,
                title: window.title,
                layer: window.windowLayer,
                isOnScreen: window.isOnScreen,
                width: window.frame.width,
                height: window.frame.height
            )
        }
        let selected: SimulatorWindowCandidate
        switch selectSimulatorWindow(candidates, deviceName: deviceName, runningHosts: content.applications.map(\.bundleIdentifier)) {
        case .success(let candidate): selected = candidate
        case .failure(let failure): throw failure
        }
        guard let window = content.windows.first(where: { $0.windowID == selected.windowId }),
              let app = NSRunningApplication(processIdentifier: selected.processId), !app.isTerminated else {
            throw ViewerFailure(code: "simulator_window_missing", message: "The selected Simulator window is no longer on screen.")
        }
        application = app
        selectedWindow = window
        windowFrame = WindowRect(x: window.frame.origin.x, y: window.frame.origin.y, width: window.frame.width, height: window.frame.height)

        if AXIsProcessTrusted(), let axWindow = accessibilityWindow(pid: app.processIdentifier, matching: window.frame) {
            viewport = accessibilityScreenRect(window: axWindow, windowFrame: window.frame, displayWidth: displayWidth, displayHeight: displayHeight)
            inputAvailable = viewport != nil
            if !inputAvailable {
                inputUnavailableReason = "The simulated display area could not be identified safely; the stream is view-only."
            }
        } else {
            inputUnavailableReason = "Grant Accessibility to send tap and swipe input; the stream is view-only."
        }

        let filter = SCContentFilter(desktopIndependentWindow: window)
        let configuration = SCStreamConfiguration()
        let longEdge = max(window.frame.width, window.frame.height)
        let scale = min(1.0, 1280.0 / max(1, longEdge * Double(filter.pointPixelScale)))
        configuration.width = max(1, Int((window.frame.width * Double(filter.pointPixelScale) * scale).rounded()))
        configuration.height = max(1, Int((window.frame.height * Double(filter.pointPixelScale) * scale).rounded()))
        let screenMaxFps = await MainActor.run { screenMaximumFramesPerSecond(forWindowFrame: window.frame) }
        let cadence = resolveCaptureFramesPerSecond(explicitFps: cliExplicitFps, screenMaxFps: screenMaxFps, power: currentViewerPowerState())
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(cadence.fps))
        configuration.queueDepth = 2
        configuration.showsCursor = false
        configuration.capturesAudio = false
        configuration.ignoreShadowsSingleWindow = true

        let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
        do {
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: frameQueue)
            try await stream.startCapture()
        } catch {
            throw ViewerFailure(code: "screen_capture_unavailable", message: "ScreenCaptureKit could not start the Simulator window stream.")
        }
        screenStream = stream

        let dimensions: ViewerSize
        if let viewport {
            dimensions = ViewerSize(width: max(1, Int((viewport.width * Double(filter.pointPixelScale) * scale).rounded())),
                                    height: max(1, Int((viewport.height * Double(filter.pointPixelScale) * scale).rounded())))
        } else {
            dimensions = ViewerSize(width: configuration.width, height: configuration.height)
        }
        stateLock.withLock { latestSize = dimensions }
        return StreamStartResult(
            streamId: streamId, width: dimensions.width, height: dimensions.height,
            inputAvailable: inputAvailable, inputUnavailableReason: inputUnavailableReason,
            targetFps: cadence.fps, cadenceReason: cadence.reason
        )
    }

    func stop() async {
        stateLock.withLock { stopped = true }
        if let screenStream {
            try? await screenStream.stopCapture()
        }
        screenStream = nil
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, CMSampleBufferIsValid(sampleBuffer), CMSampleBufferDataIsReady(sampleBuffer),
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        stateLock.lock()
        let shouldStop = stopped
        stateLock.unlock()
        guard !shouldStop else { return }
        let source = CIImage(cvPixelBuffer: pixelBuffer)
        let pixelWidth = CVPixelBufferGetWidth(pixelBuffer), pixelHeight = CVPixelBufferGetHeight(pixelBuffer)
        let crop: CGRect = {
            guard let viewport, let windowFrame, windowFrame.valid else { return source.extent }
            let scaleX = Double(pixelWidth) / windowFrame.width, scaleY = Double(pixelHeight) / windowFrame.height
            return CGRect(x: viewport.x * scaleX, y: Double(pixelHeight) - viewport.y * scaleY - viewport.height * scaleY, width: viewport.width * scaleX, height: viewport.height * scaleY).integral
        }()
        guard crop.width >= 1, crop.height >= 1,
              crop.minX >= source.extent.minX, crop.minY >= source.extent.minY,
              crop.maxX <= source.extent.maxX, crop.maxY <= source.extent.maxY,
              let image = imageContext.createCGImage(source.cropped(to: crop), from: crop),
              max(image.width, image.height) <= 1280,
              let jpeg = encodeJpeg(image), jpeg.count <= iosSimulatorViewerMaxFrameBytes else { return }
        stateLock.lock()
        sequence &+= 1
        let currentSequence = sequence
        latestSize = ViewerSize(width: image.width, height: image.height)
        stateLock.unlock()
        writeMessage(["type": "frame", "streamId": streamId, "sequence": currentSequence, "mimeType": "image/jpeg", "data": jpeg.base64EncodedString(), "width": image.width, "height": image.height, "capturedAt": Int64(Date().timeIntervalSince1970 * 1000)])
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        writeMessage(["type": "failure", "streamId": streamId, "code": "screen_capture_stopped", "message": "The Simulator screen stream stopped."])
    }

    func sendInput(_ params: ViewerInputParams) async throws -> String {
        guard inputAvailable, let app = application, let viewport, let selectedWindow else {
            throw ViewerFailure(code: "input_unavailable", message: inputUnavailableReason ?? "Simulator input is unavailable.")
        }
        guard AXIsProcessTrusted() else {
            throw ViewerFailure(code: "accessibility_permission_missing", message: "Grant Accessibility to send tap and swipe input.")
        }
        let (frameSequence, frameSize, oldFrame) = stateLock.withLock { (sequence, latestSize, windowFrame) }
        let validated: ViewerInput
        switch validateViewerInput(params, activeStreamId: streamId, latestSequence: frameSequence, frameSize: frameSize) {
        case .success(let input): validated = input
        case .failure(let failure): throw failure
        }

        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        guard let current = content.windows.first(where: { Int($0.windowID) == Int(selectedWindow.windowID) }),
              current.owningApplication?.processID == app.processIdentifier, current.isOnScreen else {
            throw ViewerFailure(code: "simulator_window_missing", message: "The selected Simulator window is no longer on screen.")
        }
        let currentFrame = WindowRect(x: current.frame.origin.x, y: current.frame.origin.y, width: current.frame.width, height: current.frame.height)
        guard let oldFrame, abs(oldFrame.width - currentFrame.width) < 2, abs(oldFrame.height - currentFrame.height) < 2 else {
            throw ViewerFailure(code: "mapping_changed", message: "The Simulator window changed size; restart the screen view before interacting.")
        }
        guard let currentAXWindow = accessibilityWindow(pid: app.processIdentifier, matching: current.frame),
              let currentViewport = accessibilityScreenRect(window: currentAXWindow, windowFrame: current.frame, displayWidth: displayWidth, displayHeight: displayHeight),
              abs(currentViewport.x - viewport.x) < 2, abs(currentViewport.y - viewport.y) < 2,
              abs(currentViewport.width - viewport.width) < 2, abs(currentViewport.height - viewport.height) < 2 else {
            throw ViewerFailure(code: "mapping_changed", message: "The Simulator display mapping changed; restart the screen view before interacting.")
        }
        guard let mapped = mapViewerInput(validated, frameSize: frameSize, viewportInWindow: ViewerRect(x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height), windowFrame: ViewerWindowFrame(x: currentFrame.x, y: currentFrame.y, width: currentFrame.width, height: currentFrame.height)) else {
            throw ViewerFailure(code: "invalid_request", message: "The pointer is outside the simulated display.")
        }
        guard app.activate(options: [.activateIgnoringOtherApps]) else {
            throw ViewerFailure(code: "simulator_not_frontmost", message: "The Simulator window could not be brought forward; no input was sent.")
        }
        _ = AXUIElementSetAttributeValue(currentAXWindow, kAXMainAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(currentAXWindow, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        for _ in 0..<20 {
            if isFrontmost(app.processIdentifier) { break }
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        guard isFrontmost(app.processIdentifier) else {
            throw ViewerFailure(code: "simulator_not_frontmost", message: "The Simulator window is not frontmost; no input was sent.")
        }

        if mapped.isTap {
            postMouse(.mouseMoved, at: mapped.start)
            postMouse(.leftMouseDown, at: mapped.start)
            postMouse(.leftMouseUp, at: mapped.start)
            return "tap"
        }
        postMouse(.mouseMoved, at: mapped.start)
        postMouse(.leftMouseDown, at: mapped.start)
        let steps = max(2, min(30, mapped.durationMs / 30))
        for step in 1...steps {
            guard isFrontmost(app.processIdentifier) else {
                postMouse(.leftMouseUp, at: mapped.start)
                throw ViewerFailure(code: "simulator_not_frontmost", message: "Simulator lost focus during the swipe; input stopped.")
            }
            let fraction = Double(step) / Double(steps)
            postMouse(.leftMouseDragged, at: CGPoint(x: mapped.start.x + (mapped.end.x - mapped.start.x) * fraction, y: mapped.start.y + (mapped.end.y - mapped.start.y) * fraction))
            try await Task.sleep(nanoseconds: UInt64(mapped.durationMs) * 1_000_000 / UInt64(steps))
        }
        postMouse(.leftMouseUp, at: mapped.end)
        return "swipe"
    }
}

/// The frontmost application's process. Accessibility's focused application is checked as well as
/// NSWorkspace, which does not list Xcode 27's DeviceHub among running applications.
func isFrontmost(_ pid: pid_t) -> Bool {
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { return true }
    let systemWide = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(systemWide, 1)
    guard let focused = axValue(systemWide, kAXFocusedApplicationAttribute as String),
          CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
    var focusedPid: pid_t = 0
    guard AXUIElementGetPid(unsafeBitCast(focused, to: AXUIElement.self), &focusedPid) == .success else { return false }
    return focusedPid == pid
}

func postMouse(_ type: CGEventType, at point: CGPoint) {
    guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else { return }
    event.post(tap: .cghidEventTap)
}

func parseStartParams(_ value: Any?) -> ViewerStartParams? {
    guard let data = try? JSONSerialization.data(withJSONObject: value ?? [:]),
          let params = try? JSONDecoder().decode(ViewerStartParams.self, from: data) else { return nil }
    return params
}

func parseInputParams(_ value: Any?) -> ViewerInputParams? {
    guard let data = try? JSONSerialization.data(withJSONObject: value ?? [:]),
          let params = try? JSONDecoder().decode(ViewerInputParams.self, from: data) else { return nil }
    return params
}

var activeStream: SimulatorWindowStream?

func handleRequest(_ request: [String: Any]) async {
    let id = request["id"] as? Int ?? -1
    let method = request["method"] as? String ?? ""
    let params = request["params"]
    do {
        switch method {
        case "start":
            guard activeStream == nil, let parsed = parseStartParams(params) else {
                throw ViewerFailure(code: "invalid_request", message: "Invalid or duplicate stream start.")
            }
            if let failure = validateViewerStart(parsed) { throw failure }
            let stream = SimulatorWindowStream(params: parsed)
            let result = try await stream.start()
            activeStream = stream
            let data = try JSONEncoder().encode(result)
            let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
            writeMessage(["type": "response", "id": id, "ok": true, "result": object])
        case "input":
            guard let activeStream, let parsed = parseInputParams(params) else {
                throw ViewerFailure(code: "input_unavailable", message: "The Simulator stream is not active.")
            }
            let performed = try await activeStream.sendInput(parsed)
            writeMessage(["type": "response", "id": id, "ok": true, "result": ["performed": performed]])
        case "stop":
            if let stream = activeStream {
                await stream.stop()
                activeStream = nil
            }
            writeMessage(["type": "response", "id": id, "ok": true, "result": [:]])
            exit(0)
        default:
            throw ViewerFailure(code: "unknown_method", message: "Unknown Simulator viewer method.")
        }
    } catch let failure as ViewerFailure {
        writeMessage(["type": "response", "id": id, "ok": false, "error": ["code": failure.code, "message": failure.message]])
    } catch {
        writeMessage(["type": "response", "id": id, "ok": false, "error": ["code": "internal", "message": "The Simulator viewer request failed."]])
    }
}

func startRequestLoop() {
    let thread = Thread {
        while let line = readLine(strippingNewline: true) {
            guard !line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  let data = line.data(using: .utf8),
                  let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
            let done = DispatchSemaphore(value: 0)
            Task {
                await handleRequest(request)
                done.signal()
            }
            done.wait()
        }
        Task {
            await activeStream?.stop()
            exit(0)
        }
    }
    thread.name = "ios-simulator-viewer-requests"
    thread.start()
}

signal(SIGPIPE, SIG_IGN)
let cliExplicitFps = parseViewerCliFpsArgument(Array(CommandLine.arguments.dropFirst()))
let application = NSApplication.shared
application.setActivationPolicy(.prohibited)
writeMessage([
    "type": "ready",
    "protocolVersion": iosSimulatorViewerProtocolVersion,
    "osVersion": ProcessInfo.processInfo.operatingSystemVersionString,
    "defaultCadence": resolveCaptureFramesPerSecond(explicitFps: cliExplicitFps, screenMaxFps: 60, power: currentViewerPowerState()).fps,
])
startRequestLoop()
RunLoop.main.run()

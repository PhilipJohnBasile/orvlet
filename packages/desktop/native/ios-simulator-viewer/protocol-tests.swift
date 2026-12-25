import Foundation

private func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        fputs("FAIL: \(message)\n", stderr)
        exit(1)
    }
}

let streamId = "5a7d5c2e-1c4d-4b6e-a693-30f886b2bd3e"
let simulatorId = "8C1A7F3E-0000-4000-8000-000000000001"
let start = ViewerStartParams(streamId: streamId, deviceId: simulatorId, deviceName: "iPhone 17 Pro", displayWidth: 1206, displayHeight: 2622)
expect(validateViewerStart(start) == nil, "valid start")
expect(validateViewerStart(ViewerStartParams(streamId: "wrong", deviceId: simulatorId, deviceName: "Phone", displayWidth: 1206, displayHeight: 2622)) != nil, "invalid stream id")
expect(validateViewerStart(ViewerStartParams(streamId: streamId, deviceId: "booted", deviceName: "Phone", displayWidth: 1206, displayHeight: 2622)) != nil, "simulator name is not a UDID")
expect(!isValidViewerStreamId("not-a-uuid"), "reject malformed stream id")

let frameSize = ViewerSize(width: 1206, height: 2622)
func failureCode<T>(_ result: Result<T, ViewerFailure>) -> String? {
    if case .failure(let failure) = result { return failure.code }
    return nil
}
let tap = ViewerInputParams(streamId: streamId, frameSequence: 4, kind: "tap", x: 603, y: 1311, toX: nil, toY: nil, durationMs: nil)
let decodedTap = validateViewerInput(tap, activeStreamId: streamId, latestSequence: 4, frameSize: frameSize)
expect((try? decodedTap.get()) == .tap(ViewerPoint(x: 603, y: 1311)), "valid tap")
let recent = validateViewerInput(tap, activeStreamId: streamId, latestSequence: 6, frameSize: frameSize)
expect((try? recent.get()) == .tap(ViewerPoint(x: 603, y: 1311)), "accept a recent displayed frame while capture advances")
let stale = validateViewerInput(tap, activeStreamId: streamId, latestSequence: 7, frameSize: frameSize)
expect(failureCode(stale) == "stale_frame", "reject tap from old frame")
let wrongStream = validateViewerInput(tap, activeStreamId: "2b9f1f99-6e2e-4bce-aef7-5d7eedc78cd7", latestSequence: 4, frameSize: frameSize)
expect(failureCode(wrongStream) == "stale_stream", "reject another stream")

let outOfBounds = ViewerInputParams(streamId: streamId, frameSequence: 4, kind: "tap", x: 1206, y: 1, toX: nil, toY: nil, durationMs: nil)
expect(failureCode(validateViewerInput(outOfBounds, activeStreamId: streamId, latestSequence: 4, frameSize: frameSize)) == "invalid_request", "reject outside tap")
let swipe = ViewerInputParams(streamId: streamId, frameSequence: 4, kind: "swipe", x: 300, y: 2200, toX: 300, toY: 200, durationMs: 20_000)
let decodedSwipe = validateViewerInput(swipe, activeStreamId: streamId, latestSequence: 4, frameSize: frameSize)
expect((try? decodedSwipe.get()) == .swipe(from: ViewerPoint(x: 300, y: 2200), to: ViewerPoint(x: 300, y: 200), durationMs: 3000), "clamp swipe duration")
let unknown = ViewerInputParams(streamId: streamId, frameSequence: 4, kind: "key", x: 10, y: 10, toX: nil, toY: nil, durationMs: nil)
expect(failureCode(validateViewerInput(unknown, activeStreamId: streamId, latestSequence: 4, frameSize: frameSize)) == "invalid_request", "reject unsupported input")

let viewport = ViewerRect(x: 20, y: 48, width: 402, height: 874)
let window = ViewerWindowFrame(x: 100, y: 200, width: 450, height: 940)
let mapped = mapViewerInput(.tap(ViewerPoint(x: 603, y: 1311)), frameSize: frameSize, viewportInWindow: viewport, windowFrame: window)
expect(mapped?.start == CGPoint(x: 321, y: 685), "map device pixels through the viewport to global points")
expect(mapViewerInput(.tap(ViewerPoint(x: -1, y: 1)), frameSize: frameSize, viewportInWindow: viewport, windowFrame: window) == nil, "reject negative point")
expect(mapViewerInput(.tap(ViewerPoint(x: 1, y: 1)), frameSize: frameSize, viewportInWindow: ViewerRect(x: 500, y: 0, width: 10, height: 10), windowFrame: window) == nil, "reject viewport outside the window")

// Window selection across Simulator.app and Xcode 27 DeviceHub (metadata observed with CGWindowList
// on Xcode 27.0: owner "Device Hub", bundle com.apple.dt.Devices, window title "iPhone 18 Pro").
func candidate(_ id: UInt32, bundle: String?, title: String?, layer: Int = 0, onScreen: Bool = true, width: Double = 466, height: Double = 1003) -> SimulatorWindowCandidate {
    SimulatorWindowCandidate(windowId: id, processId: 42, bundleIdentifier: bundle, title: title, layer: layer, isOnScreen: onScreen, width: width, height: height)
}
func selectedId(_ result: Result<SimulatorWindowCandidate, ViewerFailure>) -> UInt32? { try? result.get().windowId }
expect(simulatorHostKind(bundleIdentifier: "com.apple.iphonesimulator") == .simulatorApp, "Simulator.app is a host")
expect(simulatorHostKind(bundleIdentifier: "com.apple.dt.Devices") == .deviceHub, "DeviceHub is a host")
expect(simulatorHostKind(bundleIdentifier: "com.apple.dt.DevicesSystemUpdater") == nil, "the DeviceHub updater is not a host")
expect(simulatorHostKind(bundleIdentifier: nil) == nil, "an unknown owner is not a host")
expect(windowTitleNamesDevice("iPhone 18 Pro", deviceName: "iPhone 18 Pro"), "exact title")
expect(windowTitleNamesDevice("iphone 18 pro", deviceName: "iPhone 18 Pro"), "case-insensitive title")
expect(windowTitleNamesDevice("iPhone 18 Pro \u{2013} iOS 27.0", deviceName: "iPhone 18 Pro"), "title with a runtime suffix")
expect(windowTitleNamesDevice("iPhone 18 Pro - iOS 27.0", deviceName: "iPhone 18 Pro"), "title with an ASCII suffix")
expect(!windowTitleNamesDevice("iPhone 18 Pro Max", deviceName: "iPhone 18 Pro"), "a longer device name is another device")
expect(!windowTitleNamesDevice("iPhone 18 Pro Max \u{2013} iOS 27.0", deviceName: "iPhone 18 Pro"), "a longer device name with suffix is another device")
expect(!windowTitleNamesDevice("Pro", deviceName: "iPhone 18 Pro"), "a substring of the device name is not a match")
expect(!windowTitleNamesDevice("", deviceName: "iPhone 18 Pro"), "an empty title never matches")
expect(!windowTitleNamesDevice(nil, deviceName: "iPhone 18 Pro"), "an absent title never matches")
expect(!windowTitleNamesDevice("iPhone 18 Pro", deviceName: "  "), "an empty device name never matches")

let hub = "com.apple.dt.Devices"
let simApp = "com.apple.iphonesimulator"
expect(selectedId(selectSimulatorWindow([candidate(7, bundle: hub, title: "iPhone 18 Pro")], deviceName: "iPhone 18 Pro", runningHosts: [hub])) == 7, "select the DeviceHub device window")
expect(selectedId(selectSimulatorWindow([candidate(3, bundle: simApp, title: "iPhone 17 Pro \u{2013} iOS 27.0")], deviceName: "iPhone 17 Pro", runningHosts: [simApp])) == 3, "select the Simulator.app window")
expect(selectedId(selectSimulatorWindow([
    candidate(1, bundle: hub, title: "iPhone 18 Pro Max"),
    candidate(2, bundle: hub, title: "iPhone 18 Pro"),
    candidate(3, bundle: hub, title: nil, width: 500, height: 500),
    candidate(4, bundle: "com.example.notes", title: "iPhone 18 Pro"),
    candidate(5, bundle: hub, title: "iPhone 18 Pro", layer: 3),
    candidate(6, bundle: hub, title: "iPhone 18 Pro", onScreen: false),
    candidate(8, bundle: hub, title: "iPhone 18 Pro", width: 40, height: 40),
], deviceName: "iPhone 18 Pro", runningHosts: [hub])) == 2, "ignore other devices, untitled, foreign, non-normal, hidden and tiny windows")
expect(failureCode(selectSimulatorWindow([], deviceName: "iPhone 18 Pro", runningHosts: ["com.apple.finder"])) == "simulator_app_not_running", "no host running")
expect(failureCode(selectSimulatorWindow([candidate(1, bundle: hub, title: "iPad Air")], deviceName: "iPhone 18 Pro", runningHosts: [hub])) == "simulator_window_missing", "host running without the device window")
expect(failureCode(selectSimulatorWindow([], deviceName: "iPhone 18 Pro", runningHosts: [hub])) == "simulator_window_missing", "DeviceHub with no on-screen window")
expect(failureCode(selectSimulatorWindow([
    candidate(1, bundle: hub, title: "iPhone 18 Pro"),
    candidate(2, bundle: simApp, title: "iPhone 18 Pro"),
], deviceName: "iPhone 18 Pro", runningHosts: [hub, simApp])) == "simulator_window_ambiguous", "the same device in two hosts is ambiguous")
expect(failureCode(selectSimulatorWindow([
    candidate(1, bundle: hub, title: "iPhone 18 Pro"),
    candidate(2, bundle: hub, title: "iPhone 18 Pro"),
], deviceName: "iPhone 18 Pro", runningHosts: [hub])) == "simulator_window_ambiguous", "a management window and a device window for one device are ambiguous")

expect(isGuestScreenElement(role: "AXGroup", subrole: "iOSContentGroup", label: ""), "DeviceHub's guest content group is the display")
expect(isGuestScreenElement(role: "AXImage", subrole: nil, label: ""), "an image element may be the display")
expect(isGuestScreenElement(role: "AXGroup", subrole: nil, label: "Device Screen"), "a labeled screen element may be the display")
expect(!isGuestScreenElement(role: "AXGroup", subrole: "AXHostingView", label: ""), "an unlabeled hosting view is not the display")
expect(!isGuestScreenElement(role: "AXButton", subrole: nil, label: "Home"), "a toolbar button is not the display")

expect(resolveCaptureFramesPerSecond(explicitFps: nil, screenMaxFps: 120, power: ViewerPowerState(onBattery: false, lowPowerMode: false)) == ViewerCadenceResolution(fps: 60, reason: "promotion-ac"), "ProMotion 120Hz AC runs at 60 fps")
expect(resolveCaptureFramesPerSecond(explicitFps: nil, screenMaxFps: 144, power: ViewerPowerState(onBattery: false, lowPowerMode: false)) == ViewerCadenceResolution(fps: 60, reason: "promotion-ac"), "144Hz AC runs at 60 fps")
expect(resolveCaptureFramesPerSecond(explicitFps: nil, screenMaxFps: 60, power: ViewerPowerState(onBattery: false, lowPowerMode: false)) == ViewerCadenceResolution(fps: 30, reason: "standard-ac"), "60Hz AC runs at 30 fps")
expect(resolveCaptureFramesPerSecond(explicitFps: nil, screenMaxFps: 120, power: ViewerPowerState(onBattery: true, lowPowerMode: false)) == ViewerCadenceResolution(fps: 15, reason: "battery-power"), "battery caps capture to 15 fps")
expect(resolveCaptureFramesPerSecond(explicitFps: nil, screenMaxFps: 120, power: ViewerPowerState(onBattery: false, lowPowerMode: true)) == ViewerCadenceResolution(fps: 15, reason: "low-power-mode"), "Low Power Mode caps capture to 15 fps")
expect(resolveCaptureFramesPerSecond(explicitFps: 24, screenMaxFps: 120, power: ViewerPowerState(onBattery: true, lowPowerMode: true)) == ViewerCadenceResolution(fps: 24, reason: "cli-override"), "explicit fps overrides automatic cadence")
expect(parseViewerCliFpsArgument(["--fps", "45"]) == 45, "parse --fps N")
expect(parseViewerCliFpsArgument(["--fps=180"]) == 120, "clamp --fps=N to max 120")

print("[ios-simulator-viewer] protocol tests passed")

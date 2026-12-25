import Foundation
import CoreGraphics

let iosSimulatorViewerProtocolVersion = 1
let iosSimulatorViewerMaxFrameBytes = 8 * 1024 * 1024
let iosSimulatorViewerMaxDimension = 10_000
let iosSimulatorViewerMaxInputFrameLag: UInt64 = 2
let iosSimulatorViewerMaxSwipeMs = 3_000
let iosSimulatorViewerMinSwipeMs = 100

struct ViewerPoint: Codable, Equatable {
    let x: Int
    let y: Int
}

struct ViewerSize: Codable, Equatable {
    let width: Int
    let height: Int

    var isValid: Bool {
        width > 0 && height > 0 && width <= iosSimulatorViewerMaxDimension && height <= iosSimulatorViewerMaxDimension
    }
}

struct ViewerRect: Codable, Equatable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double

    var isValid: Bool {
        x.isFinite && y.isFinite && width.isFinite && height.isFinite &&
            x >= 0 && y >= 0 && width > 0 && height > 0 &&
            width <= Double(iosSimulatorViewerMaxDimension) && height <= Double(iosSimulatorViewerMaxDimension)
    }

    func contains(_ point: ViewerPoint, in size: ViewerSize) -> Bool {
        guard isValid, size.isValid else { return false }
        return Double(point.x) >= x && Double(point.y) >= y &&
            Double(point.x) < x + width && Double(point.y) < y + height
    }
}

struct ViewerWindowFrame: Codable, Equatable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double

    var isValid: Bool {
        x.isFinite && y.isFinite && width.isFinite && height.isFinite &&
            width > 0 && height > 0 && width <= 20_000 && height <= 20_000
    }
}

struct ViewerStartParams: Codable, Equatable {
    let streamId: String
    let deviceId: String
    let deviceName: String
    let displayWidth: Int
    let displayHeight: Int
}

struct ViewerInputParams: Codable, Equatable {
    let streamId: String
    let frameSequence: UInt64
    let kind: String
    let x: Int
    let y: Int
    let toX: Int?
    let toY: Int?
    let durationMs: Int?
}

enum ViewerInput: Equatable {
    case tap(ViewerPoint)
    case swipe(from: ViewerPoint, to: ViewerPoint, durationMs: Int)
}

struct ViewerMappedInput: Equatable {
    let start: CGPoint
    let end: CGPoint
    let durationMs: Int
    let isTap: Bool
}

struct ViewerFrame: Codable, Equatable {
    let type: String
    let streamId: String
    let sequence: UInt64
    let mimeType: String
    let data: String
    let width: Int
    let height: Int
    let capturedAt: Int64
}

struct ViewerFailure: Error, Codable, Equatable {
    let code: String
    let message: String
}

func isSimulatorUDID(_ value: String) -> Bool {
    value.range(of: "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$", options: .regularExpression) != nil
}

func isValidViewerStreamId(_ value: String) -> Bool {
    guard let uuid = UUID(uuidString: value) else { return false }
    return uuid.uuidString.lowercased() == value.lowercased()
}

func validateViewerStart(_ params: ViewerStartParams) -> ViewerFailure? {
    guard isValidViewerStreamId(params.streamId), isSimulatorUDID(params.deviceId) else {
        return ViewerFailure(code: "invalid_request", message: "Invalid stream or simulator id.")
    }
    guard !params.deviceName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          params.deviceName.count <= 200 else {
        return ViewerFailure(code: "invalid_request", message: "Invalid simulator name.")
    }
    guard ViewerSize(width: params.displayWidth, height: params.displayHeight).isValid else {
        return ViewerFailure(code: "invalid_request", message: "Invalid simulator display size.")
    }
    return nil
}

func validateViewerInput(_ params: ViewerInputParams, activeStreamId: String, latestSequence: UInt64, frameSize: ViewerSize) -> Result<ViewerInput, ViewerFailure> {
    guard params.streamId == activeStreamId, isValidViewerStreamId(params.streamId) else {
        return .failure(ViewerFailure(code: "stale_stream", message: "The Simulator stream is no longer active."))
    }
    guard latestSequence > 0,
          params.frameSequence <= latestSequence,
          latestSequence - params.frameSequence <= iosSimulatorViewerMaxInputFrameLag,
          frameSize.isValid else {
        return .failure(ViewerFailure(code: "stale_frame", message: "The screen changed before the input could be sent."))
    }
    let start = ViewerPoint(x: params.x, y: params.y)
    let guestScreen = ViewerRect(x: 0, y: 0, width: Double(frameSize.width), height: Double(frameSize.height))
    guard guestScreen.contains(start, in: frameSize) else {
        return .failure(ViewerFailure(code: "invalid_request", message: "The input point is outside the simulated screen."))
    }
    switch params.kind {
    case "tap":
        guard params.toX == nil, params.toY == nil, params.durationMs == nil else {
            return .failure(ViewerFailure(code: "invalid_request", message: "A tap must contain one point."))
        }
        return .success(.tap(start))
    case "swipe":
        guard let toX = params.toX, let toY = params.toY, let requestedDuration = params.durationMs else {
            return .failure(ViewerFailure(code: "invalid_request", message: "A swipe needs an end point and duration."))
        }
        let end = ViewerPoint(x: toX, y: toY)
        guard guestScreen.contains(end, in: frameSize) else {
            return .failure(ViewerFailure(code: "invalid_request", message: "The swipe end is outside the simulated screen."))
        }
        let duration = min(iosSimulatorViewerMaxSwipeMs, max(iosSimulatorViewerMinSwipeMs, requestedDuration))
        return .success(.swipe(from: start, to: end, durationMs: duration))
    default:
        return .failure(ViewerFailure(code: "invalid_request", message: "Unsupported Simulator input."))
    }
}

func mapViewerInput(
    _ input: ViewerInput,
    frameSize: ViewerSize,
    viewportInWindow: ViewerRect,
    windowFrame: ViewerWindowFrame
) -> ViewerMappedInput? {
    guard frameSize.isValid, viewportInWindow.isValid, windowFrame.isValid else { return nil }
    guard viewportInWindow.x + viewportInWindow.width <= windowFrame.width + 1,
          viewportInWindow.y + viewportInWindow.height <= windowFrame.height + 1 else { return nil }

    func map(_ point: ViewerPoint) -> CGPoint? {
        guard point.x >= 0, point.y >= 0, point.x < frameSize.width, point.y < frameSize.height else { return nil }
        let x = windowFrame.x + viewportInWindow.x + Double(point.x) * viewportInWindow.width / Double(frameSize.width)
        let y = windowFrame.y + viewportInWindow.y + Double(point.y) * viewportInWindow.height / Double(frameSize.height)
        guard x.isFinite, y.isFinite else { return nil }
        return CGPoint(x: x, y: y)
    }

    switch input {
    case .tap(let point):
        guard let mapped = map(point) else { return nil }
        return ViewerMappedInput(start: mapped, end: mapped, durationMs: 0, isTap: true)
    case .swipe(let from, let to, let durationMs):
        guard let start = map(from), let end = map(to) else { return nil }
        return ViewerMappedInput(start: start, end: end, durationMs: durationMs, isTap: false)
    }
}

let iosSimulatorViewerDefaultAcFps = 30
let iosSimulatorViewerProMotionAcFps = 60
let iosSimulatorViewerBatteryFps = 15
let iosSimulatorViewerProMotionThresholdHz = 120
let iosSimulatorViewerMinFps = 1
let iosSimulatorViewerMaxFps = 120

struct ViewerPowerState: Equatable {
    let onBattery: Bool
    let lowPowerMode: Bool
}

struct ViewerCadenceResolution: Codable, Equatable {
    let fps: Int
    let reason: String
}

/// Adapts iOS Simulator stream capture cadence to display ProMotion refresh rate and power state,
/// honoring an explicit `--fps` CLI override when supplied.
func resolveCaptureFramesPerSecond(
    explicitFps: Int?,
    screenMaxFps: Int,
    power: ViewerPowerState
) -> ViewerCadenceResolution {
    if let explicitFps {
        let clamped = min(iosSimulatorViewerMaxFps, max(iosSimulatorViewerMinFps, explicitFps))
        return ViewerCadenceResolution(fps: clamped, reason: "cli-override")
    }
    if power.lowPowerMode {
        return ViewerCadenceResolution(fps: iosSimulatorViewerBatteryFps, reason: "low-power-mode")
    }
    if power.onBattery {
        return ViewerCadenceResolution(fps: iosSimulatorViewerBatteryFps, reason: "battery-power")
    }
    if screenMaxFps >= iosSimulatorViewerProMotionThresholdHz {
        return ViewerCadenceResolution(fps: iosSimulatorViewerProMotionAcFps, reason: "promotion-ac")
    }
    return ViewerCadenceResolution(fps: iosSimulatorViewerDefaultAcFps, reason: "standard-ac")
}

/// Parses `--fps <N>` or `--fps=<N>` from command-line arguments.
func parseViewerCliFpsArgument(_ arguments: [String]) -> Int? {
    var index = 0
    while index < arguments.count {
        let arg = arguments[index]
        if arg == "--fps", index + 1 < arguments.count, let value = Int(arguments[index + 1]) {
            return min(iosSimulatorViewerMaxFps, max(iosSimulatorViewerMinFps, value))
        }
        if arg.hasPrefix("--fps="), let value = Int(arg.dropFirst(6)) {
            return min(iosSimulatorViewerMaxFps, max(iosSimulatorViewerMinFps, value))
        }
        index += 1
    }
    return nil
}

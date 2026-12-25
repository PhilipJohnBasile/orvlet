// Pure selection rules for the window that shows the requested iOS Simulator device. Xcode 26 and
// earlier show devices in Simulator.app; Xcode 27 shows them in DeviceHub (com.apple.dt.Devices),
// either inline in its device management window or in a separate device window. Both title the
// window with the device name. Selection fails closed: exactly one on-screen window must name the
// requested device, or no window is streamed and no input is sent.

import Foundation

enum SimulatorHostKind: Equatable {
    case simulatorApp
    case deviceHub
}

let simulatorAppBundleIdentifier = "com.apple.iphonesimulator"
let deviceHubBundleIdentifier = "com.apple.dt.Devices"

func simulatorHostKind(bundleIdentifier: String?) -> SimulatorHostKind? {
    switch bundleIdentifier {
    case simulatorAppBundleIdentifier: return .simulatorApp
    case deviceHubBundleIdentifier: return .deviceHub
    default: return nil
    }
}

/// Window metadata the selection needs, read from ScreenCaptureKit (or CGWindowList).
struct SimulatorWindowCandidate: Equatable {
    let windowId: UInt32
    let processId: Int32
    let bundleIdentifier: String?
    let title: String?
    let layer: Int
    let isOnScreen: Bool
    let width: Double
    let height: Double
}

// Separators the hosts put between the device name and a runtime suffix ("iPhone 18 Pro – iOS 27.0").
private let deviceTitleSeparators = [" \u{2013} ", " \u{2014} ", " - "]

/// True when `title` names exactly `deviceName`, alone or followed by a runtime suffix. A longer
/// device name ("iPhone 18 Pro Max" for "iPhone 18 Pro") or a substring never matches.
func windowTitleNamesDevice(_ title: String?, deviceName: String) -> Bool {
    let name = deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let raw = title?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty, !name.isEmpty else {
        return false
    }
    if raw.compare(name, options: [.caseInsensitive]) == .orderedSame { return true }
    guard let prefix = raw.range(of: name, options: [.caseInsensitive, .anchored]) else { return false }
    let rest = raw[prefix.upperBound...]
    return deviceTitleSeparators.contains { rest.hasPrefix($0) }
}

/// Picks the single on-screen window of a Simulator host that names the requested device.
/// `runningHosts` are the bundle identifiers of running applications, used only to word the failure.
func selectSimulatorWindow(
    _ candidates: [SimulatorWindowCandidate],
    deviceName: String,
    runningHosts: [String?]
) -> Result<SimulatorWindowCandidate, ViewerFailure> {
    let hostRunning = runningHosts.contains { simulatorHostKind(bundleIdentifier: $0) != nil } ||
        candidates.contains { simulatorHostKind(bundleIdentifier: $0.bundleIdentifier) != nil }
    guard hostRunning else {
        return .failure(ViewerFailure(
            code: "simulator_app_not_running",
            message: "Open the selected iOS Simulator in Simulator or Xcode DeviceHub first."
        ))
    }
    let matches = candidates.filter {
        simulatorHostKind(bundleIdentifier: $0.bundleIdentifier) != nil &&
            $0.layer == 0 && $0.isOnScreen &&
            $0.width >= 100 && $0.height >= 100 &&
            windowTitleNamesDevice($0.title, deviceName: deviceName)
    }
    guard matches.count == 1, let selected = matches.first else {
        if matches.isEmpty {
            return .failure(ViewerFailure(
                code: "simulator_window_missing",
                message: "No on-screen Simulator or DeviceHub window shows the selected device."
            ))
        }
        return .failure(ViewerFailure(
            code: "simulator_window_ambiguous",
            message: "More than one window shows the selected device; close the extra Simulator or DeviceHub window."
        ))
    }
    return .success(selected)
}

/// DeviceHub exposes the simulated display as an accessibility group with this subrole.
let deviceHubGuestScreenSubrole = "iOSContentGroup"

/// Whether an accessibility element may be the simulated display. The caller still requires the
/// element to lie inside the window, cover enough of it and match the display's aspect ratio.
func isGuestScreenElement(role: String?, subrole: String?, label: String) -> Bool {
    if role == "AXImage" { return true }
    if subrole == deviceHubGuestScreenSubrole { return true }
    let lowered = label.lowercased()
    return lowered.contains("screen") || lowered.contains("display") || lowered.contains("device")
}

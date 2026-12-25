// Device-owner authentication for the desktop app lock (specs/desktop-app-lock-v153-row-1025.md).
// One request per run, started by Main:
//   orvlet-device-owner-auth status
//   orvlet-device-owner-auth authenticate <reason>
// Both print one JSON line. The policy offers Touch ID or a companion, with the macOS owner fallback.
// The helper never sees the password or fingerprint; macOS shows its own sheet and only reports the
// outcome. Exit status: 0 success, 1 cancelled, 2 failed, 3 unavailable, 64 invalid request.
import Foundation
import LocalAuthentication

private func writeResponse(_ value: [String: Any], status: Int32) -> Never {
    if var data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) {
        data.append(0x0A)
        FileHandle.standardOutput.write(data)
    }
    exit(status)
}

private func biometryName(_ context: LAContext) -> String {
    switch context.biometryType {
    case .touchID: return "touchID"
    case .none: return "none"
    default: return "other"
    }
}

/// Safe categories only; LocalAuthentication messages are not forwarded.
private func outcome(for error: Error?) -> (String, Int32, Int) {
    guard let error = error as NSError?, error.domain == LAError.errorDomain else {
        return ("failed", 2, 0)
    }
    switch LAError.Code(rawValue: error.code) {
    case .userCancel, .appCancel, .systemCancel, .userFallback:
        return ("cancelled", 1, error.code)
    case .passcodeNotSet, .biometryNotAvailable, .notInteractive:
        return ("unavailable", 3, error.code)
    default:
        return ("failed", 2, error.code)
    }
}

let arguments = Array(CommandLine.arguments.dropFirst())
guard let command = arguments.first else {
    writeResponse(["result": "invalid"], status: 64)
}

switch command {
case "hardware-status", "hardware-wrap", "hardware-unwrap", "hardware-proof":
    guard arguments.count == 1 else { writeResponse(["result": "invalid"], status: 64) }
    let response = SecureEnclaveOperations.run(command)
    var value = ["result": response.result]
    if let data = response.data { value["data"] = data.base64EncodedString() }
    writeResponse(value, status: 0)
case "status":
    guard arguments.count == 1 else { writeResponse(["result": "invalid"], status: 64) }
    let context = LAContext()
    var error: NSError?
    let available = context.canEvaluatePolicy(DeviceOwnerPolicy.preferred(for: context), error: &error)
    writeResponse(["available": available, "biometry": biometryName(context)], status: 0)
case "authenticate":
    guard arguments.count == 2, !arguments[1].isEmpty, arguments[1].count <= 200 else {
        writeResponse(["result": "invalid"], status: 64)
    }
    let context = LAContext()
    var availabilityError: NSError?
    guard context.canEvaluatePolicy(DeviceOwnerPolicy.preferred(for: context), error: &availabilityError) else {
        writeResponse(["result": "unavailable", "code": availabilityError?.code ?? 0], status: 3)
    }
    // Main stops a prompt that no longer matters (a macOS screen lock) with SIGTERM.
    signal(SIGTERM) { _ in exit(1) }
    DeviceOwnerPolicy.evaluate(context, reason: arguments[1]) { success, error, method in
        if success {
            writeResponse(["result": "success", "method": method], status: 0)
        }
        let (result, status, code) = outcome(for: error)
        writeResponse(["result": result, "code": code], status: status)
    }
    dispatchMain()
default:
    writeResponse(["result": "invalid"], status: 64)
}

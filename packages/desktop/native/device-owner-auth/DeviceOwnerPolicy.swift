// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import LocalAuthentication

enum DeviceOwnerPolicy {
    static func preferred(for context: LAContext) -> LAPolicy {
        if #available(macOS 15.0, *),
           context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometricsOrCompanion, error: nil) {
            return .deviceOwnerAuthenticationWithBiometricsOrCompanion
        }
        return .deviceOwnerAuthentication
    }

    private static func needsOwnerFallback(_ error: Error?) -> Bool {
        guard let code = (error as? LAError)?.code else { return false }
        if #available(macOS 15.0, *), code == .companionNotAvailable { return true }
        return [.userFallback, .biometryNotAvailable, .biometryNotEnrolled, .biometryLockout].contains(code)
    }

    static func evaluate(
        _ context: LAContext, reason: String,
        reply: @escaping @Sendable (Bool, Error?, String) -> Void
    ) {
        context.touchIDAuthenticationAllowableReuseDuration = 0
        let policy = preferred(for: context)
        let owner = LAPolicy.deviceOwnerAuthentication
        let label = policy == owner ? "device-owner" : "biometrics-or-companion"
        if #available(macOS 15.0, *), policy == .deviceOwnerAuthenticationWithBiometricsOrCompanion {
            context.localizedFallbackTitle = "Use Password…"
        }
        context.evaluatePolicy(policy, localizedReason: reason) { success, error in
            // Availability can change after the preflight, for example when the lid closes.
            if policy != owner, needsOwnerFallback(error) {
                context.localizedFallbackTitle = nil
                context.evaluatePolicy(owner, localizedReason: reason) { success, error in
                    reply(success, error, "device-owner")
                }
            } else {
                reply(success, error, label)
            }
        }
    }
}

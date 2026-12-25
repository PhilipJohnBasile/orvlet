import Foundation
import os

public enum OrvletSignpostName: String, CaseIterable, Sendable {
    case appLaunch
    case hostStart
    case hostReady
    case firstWebViewCommit
    case panelPresent
    case hostRecovery

    public var staticName: StaticString {
        switch self {
        case .appLaunch: "appLaunch"
        case .hostStart: "hostStart"
        case .hostReady: "hostReady"
        case .firstWebViewCommit: "firstWebViewCommit"
        case .panelPresent: "panelPresent"
        case .hostRecovery: "hostRecovery"
        }
    }
}

public enum OrvletSignpostPanelKind: String, CaseIterable, Sendable {
    case openPanel
    case savePanel
    case quickLook
    case sharePicker
    case printDialog
    case highRiskAuth
}

/// Privacy-safe local Instruments tracing for `OrvletMac` (specs/performance-tracing.md).
/// Accepts only fixed enum tokens, integer counters, and booleans—never paths, URLs, prompts, or PII.
public final class OrvletSignposts: Sendable {
    public static let subsystem = "tools.orvlet.native-mac"
    public static let category = "lifecycle"
    public static let shared = OrvletSignposts()

    private let signposter: OSSignposter

    public init(subsystem: String = OrvletSignposts.subsystem, category: String = OrvletSignposts.category) {
        self.signposter = OSSignposter(subsystem: subsystem, category: category)
    }

    public func beginInterval(_ name: OrvletSignpostName) -> OSSignpostIntervalState {
        let id = signposter.makeSignpostID()
        return signposter.beginInterval(name.staticName, id: id)
    }

    public func endInterval(_ name: OrvletSignpostName, _ state: OSSignpostIntervalState) {
        signposter.endInterval(name.staticName, state)
    }

    public func emitEvent(_ name: OrvletSignpostName) {
        let id = signposter.makeSignpostID()
        signposter.emitEvent(name.staticName, id: id)
    }

    public func beginPanelPresent(_ kind: OrvletSignpostPanelKind) -> OSSignpostIntervalState {
        let id = signposter.makeSignpostID()
        return signposter.beginInterval(
            OrvletSignpostName.panelPresent.staticName,
            id: id,
            "panel=\(kind.rawValue, privacy: .public)"
        )
    }

    public func endPanelPresent(_ state: OSSignpostIntervalState, completed: Bool) {
        signposter.endInterval(
            OrvletSignpostName.panelPresent.staticName,
            state,
            "completed=\(completed, privacy: .public)"
        )
    }

    public func emitHostRecovery(attempt: Int) {
        let id = signposter.makeSignpostID()
        let boundedAttempt = max(0, attempt)
        signposter.emitEvent(
            OrvletSignpostName.hostRecovery.staticName,
            id: id,
            "attempt=\(boundedAttempt, privacy: .public)"
        )
    }
}

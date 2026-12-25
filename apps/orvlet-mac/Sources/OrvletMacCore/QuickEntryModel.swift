import Foundation

/// Pure-Swift Quick Entry actions routed to the owning main workbench window without auto-execution.
public enum QuickEntryAction: String, Sendable, Equatable {
    case draftInCurrentWindow
    case draftInNewTask
    case openCommandPalette
    case openWorkspace
}

/// Validated Quick Entry submission staged from the pure-SwiftUI QuickEntryPanel (MAC-21).
public struct QuickEntrySubmission: Sendable, Equatable {
    public let prompt: String
    public let workspaceLabel: String?
    public let action: QuickEntryAction

    public init(prompt: String, workspaceLabel: String?, action: QuickEntryAction) {
        self.prompt = prompt
        self.workspaceLabel = workspaceLabel
        self.action = action
    }
}

/// Input validation and slash-command parser for pure-SwiftUI Quick Entry (MAC-21).
/// Never auto-executes tools or shell commands; text submissions only prefill a draft attachment.
public enum QuickEntryPolicy {
    /// Aligns with `ServicesTextPolicy` 1 MiB plain-text bound.
    public static let maxPromptBytes = 1_048_576

    public static func sanitizePrompt(_ raw: String) -> String? {
        guard !raw.contains("\0") else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard trimmed.utf8.count <= maxPromptBytes else { return nil }
        return trimmed
    }

    public static func parseInput(
        _ raw: String,
        workspaceLabel: String?,
        preferNewTask: Bool = false
    ) -> QuickEntrySubmission? {
        guard let clean = sanitizePrompt(raw) else { return nil }
        if clean == "/palette" || clean == "/commands" {
            return QuickEntrySubmission(prompt: "", workspaceLabel: workspaceLabel, action: .openCommandPalette)
        }
        if clean == "/workspace" || clean == "/open" {
            return QuickEntrySubmission(prompt: "", workspaceLabel: workspaceLabel, action: .openWorkspace)
        }
        if clean == "/new" {
            return QuickEntrySubmission(prompt: "", workspaceLabel: workspaceLabel, action: .draftInNewTask)
        }
        if clean.hasPrefix("/new ") {
            let remainder = String(clean.dropFirst(5)).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !remainder.isEmpty else {
                return QuickEntrySubmission(prompt: "", workspaceLabel: workspaceLabel, action: .draftInNewTask)
            }
            return QuickEntrySubmission(prompt: remainder, workspaceLabel: workspaceLabel, action: .draftInNewTask)
        }
        return QuickEntrySubmission(
            prompt: clean,
            workspaceLabel: workspaceLabel,
            action: preferNewTask ? .draftInNewTask : .draftInCurrentWindow
        )
    }

    public static func workspaceDisplayLabel(for workspaceKey: String?) -> String {
        guard let raw = workspaceKey?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return "Active Window"
        }
        let base = URL(fileURLWithPath: raw).lastPathComponent
        return base.isEmpty ? raw : base
    }
}

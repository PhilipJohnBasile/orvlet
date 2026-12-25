import AppIntents
import AppKit
// The WidgetKit extension (specs/macos-widgets.md). It reads only the snapshot in the app group
// container, makes no network request, and opens tasks through `orvlet://shortcuts/open-task`.
import SwiftUI
import WidgetKit

/// The app group comes from the extension's Info.plist (`OrvletWidgetAppGroup`), set at packaging.
enum OrvletWidgetSettings {
    static var appGroup: String? {
        guard let value = Bundle.main.object(forInfoDictionaryKey: "OrvletWidgetAppGroup") as? String, !value.isEmpty else { return nil }
        return value
    }

    static func loadSnapshot() -> WidgetSnapshot? {
        guard let group = appGroup,
              let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
        else { return nil }
        return try? WidgetSnapshotReader.read(groupContainer: container)
    }
}

struct OrvletEntry: TimelineEntry {
    let date: Date
    let snapshot: WidgetSnapshot?
}

struct OrvletWidgetConfiguration: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Orvlet Tasks"
}

struct QuickEntryUnavailable: LocalizedError {
    var errorDescription: String? { "Orvlet could not open Quick Entry." }
}

struct OpenOrvletQuickEntry: AppIntent {
    static let title: LocalizedStringResource = "Open Quick Entry"

    @MainActor
    func perform() async throws -> some IntentResult {
        guard NSWorkspace.shared.open(URL(string: "orvlet://shortcuts/quick-entry")!) else {
            throw QuickEntryUnavailable()
        }
        return .result()
    }
}

struct OrvletProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> OrvletEntry { OrvletEntry(date: Date(), snapshot: nil) }

    func snapshot(for configuration: OrvletWidgetConfiguration, in context: Context) async -> OrvletEntry {
        OrvletEntry(date: Date(), snapshot: OrvletWidgetSettings.loadSnapshot())
    }

    func timeline(for configuration: OrvletWidgetConfiguration, in context: Context) async -> Timeline<OrvletEntry> {
        let now = Date()
        let entry = OrvletEntry(date: now, snapshot: OrvletWidgetSettings.loadSnapshot())
        return Timeline(entries: [entry], policy: .after(now.addingTimeInterval(15 * 60)))
    }
}

struct TaskRow: View {
    let task: WidgetSnapshot.Task
    var body: some View {
        Link(destination: URL(string: task.link) ?? URL(string: "orvlet://")!) {
            VStack(alignment: .leading, spacing: 1) {
                Text(task.title).font(.caption).bold().lineLimit(1)
                Text("\(WidgetText.status(task.status)) · \(task.host)").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
            }
        }
    }
}

struct OrvletWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: OrvletEntry

    private var size: WidgetPresentation.Size {
        switch family {
        case .systemSmall: return .small
        case .systemLarge, .systemExtraLarge: return .large
        default: return .medium
        }
    }

    var body: some View {
        let presentation = WidgetPresentation.make(entry.snapshot, size: size)
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Orvlet").font(.caption2).foregroundStyle(.secondary)
                Spacer()
                if entry.snapshot?.locked == false {
                    Button(intent: OpenOrvletQuickEntry()) {
                        Image(systemName: "square.and.pencil")
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Open Quick Entry")
                }
            }
            if let message = presentation.message {
                Text(message).font(.caption)
            }
            ForEach(presentation.tasks, id: \.taskId) { task in TaskRow(task: task) }
            ForEach(presentation.limits, id: \.label) { limit in
                VStack(alignment: .leading, spacing: 1) {
                    Text("\(limit.provider) \(limit.label)\(limit.remainingPercent.map { ": \(Int($0))% left" } ?? "")").font(.caption2).lineLimit(1)
                    if let reset = WidgetText.resetsIn(limit.resetsAt, now: entry.date) {
                        Text(reset).font(.caption2).foregroundStyle(.secondary)
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .containerBackground(.background, for: .widget)
    }
}

struct OrvletTasksWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: "dev.orvlet.widgets.tasks", intent: OrvletWidgetConfiguration.self, provider: OrvletProvider()) { entry in
            OrvletWidgetView(entry: entry)
        }
        .configurationDisplayName("Orvlet tasks")
        .description("Recent tasks on this Mac and connected hosts, and provider limits from local records.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

@main
struct OrvletWidgetsBundle: WidgetBundle {
    var body: some Widget {
        OrvletTasksWidget()
    }
}

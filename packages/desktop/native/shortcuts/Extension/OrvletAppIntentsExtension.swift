import AppIntents
import ExtensionFoundation
import OrvletAppIntents

@main
struct OrvletAppIntentsExtension: AppIntentsExtension, AppIntentsPackage {
    static var includedPackages: [any AppIntentsPackage.Type] {
        [OrvletAppIntentsPackage.self]
    }
}

/// Siri phrases and the Shortcuts app's automatic actions. The provider lives in the extension
/// target, not in the Swift package: Xcode's App Intents metadata extraction only records App
/// Shortcuts declared in the bundle's own target (specs/shortcuts-app-intents-extension.md).
struct OrvletShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: AskOrvletIntent(),
            phrases: ["Ask \(.applicationName)", "Start a task in \(.applicationName)"],
            shortTitle: "Ask Orvlet",
            systemImageName: "text.bubble"
        )
        AppShortcut(
            intent: RunOrvletAgentIntent(),
            phrases: ["Run an agent in \(.applicationName)"],
            shortTitle: "Run Agent",
            systemImageName: "play.fill"
        )
        AppShortcut(
            intent: SearchOrvletTasksIntent(),
            phrases: ["Search \(.applicationName) tasks"],
            shortTitle: "Search Tasks",
            systemImageName: "magnifyingglass"
        )
        AppShortcut(
            intent: SearchKnowledgeIntent(),
            phrases: ["Search knowledge in \(.applicationName)"],
            shortTitle: "Search Knowledge",
            systemImageName: "books.vertical"
        )
        AppShortcut(
            intent: StartDictationIntent(),
            phrases: ["Start dictation in \(.applicationName)"],
            shortTitle: "Start Dictation",
            systemImageName: "mic"
        )
        AppShortcut(
            intent: OpenOrvletTaskIntent(),
            phrases: ["Open a task in \(.applicationName)"],
            shortTitle: "Open Task",
            systemImageName: "arrow.up.forward.app"
        )
    }
}

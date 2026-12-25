// swift-tools-version: 6.0
//
// Orvlet Shortcuts (specs/shortcuts-and-spotlight.md, "App Intents"): the App Intents that expose
// "Ask Orvlet", "Open Task" and "Search Tasks" to the Shortcuts app, Siri and Spotlight.
//
// `OrvletShortcutsCore` holds the `orvlet://shortcuts/...` links, local MCP bridge client (file
// checks, wire format) and search filter. `OrvletAppIntents` holds the AppIntent types and the
// AppIntentsPackage marker used by the Xcode extension target. Xcode extracts the metadata when it
// builds the `.appex`; this SwiftPM package alone never registers intents, URL handlers or Spotlight
// items on the machine that builds or tests it.
import PackageDescription

let package = Package(
  name: "OrvletShortcuts",
  platforms: [.macOS("14.0")],
  products: [
    .library(name: "OrvletShortcutsCore", targets: ["OrvletShortcutsCore"]),
    .library(name: "OrvletAppIntents", targets: ["OrvletAppIntents"]),
  ],
  targets: [
    .target(name: "OrvletShortcutsCore", path: "Sources/OrvletShortcutsCore"),
    .target(name: "OrvletAppIntents", dependencies: ["OrvletShortcutsCore"], path: "Sources/OrvletAppIntents"),
    .testTarget(name: "OrvletShortcutsCoreTests", dependencies: ["OrvletShortcutsCore"], path: "Tests/OrvletShortcutsCoreTests"),
  ]
)

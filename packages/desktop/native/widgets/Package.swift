// swift-tools-version: 6.0
//
// Orvlet widgets (specs/macos-widgets.md): `OrvletWidgetsCore` decodes and validates the snapshot
// the app writes into its app group container and chooses what each widget size shows. It is
// Foundation-only and testable with `swift test`. The WidgetKit extension sources in `Extension/`
// are compiled into the `.appex` by `packages/desktop/scripts/build-widget-extension.mjs`; this
// package alone never registers a widget on the machine that builds or tests it.
import PackageDescription

let package = Package(
  name: "OrvletWidgets",
  platforms: [.macOS("14.0")],
  products: [
    .library(name: "OrvletWidgetsCore", targets: ["OrvletWidgetsCore"]),
  ],
  targets: [
    .target(name: "OrvletWidgetsCore", path: "Sources/OrvletWidgetsCore"),
    .testTarget(name: "OrvletWidgetsCoreTests", dependencies: ["OrvletWidgetsCore"], path: "Tests/OrvletWidgetsCoreTests"),
  ]
)

// swift-tools-version: 6.2
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Consolidated non-TCC macOS utility helper (`orvlet-mac-kit`, specs/macos-native-helper-consolidation.md).
// Unifies LocalAuthentication (`auth`), Quick Look thumbnail generation (`quicklook`), AppKit haptics
// (`haptics`), and Efficiency-core QoS telemetry (`system-qos`) into one Apple Silicon binary targeting
// macOS 15.0+, while keeping TCC-sensitive helpers (`orvlet-engine`, `orvlet-voice`, `orvlet-apple-data`,
// `orvlet-computer-use`) strictly separate.
import PackageDescription

let package = Package(
  name: "OrvletMacKit",
  platforms: [.macOS(.v15)],
  products: [
    .executable(name: "orvlet-mac-kit", targets: ["orvlet-mac-kit"]),
  ],
  targets: [
    .target(
      name: "OrvletMacKitCore",
      path: "Sources/OrvletMacKitCore"
    ),
    .executableTarget(
      name: "orvlet-mac-kit",
      dependencies: ["OrvletMacKitCore"],
      path: "Sources/orvlet-mac-kit"
    ),
    .testTarget(
      name: "OrvletMacKitTests",
      dependencies: ["OrvletMacKitCore"],
      path: "Tests/OrvletMacKitTests"
    ),
  ]
)

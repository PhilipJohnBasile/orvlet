// swift-tools-version: 6.2
// SPDX-License-Identifier: Apache-2.0
import PackageDescription

let package = Package(
  name: "OrvletEngineLanguageModel",
  platforms: [.macOS(.v15)],
  products: [
    .library(name: "OrvletEngineLanguageModel", targets: ["OrvletEngineLanguageModel"]),
  ],
  targets: [
    .target(name: "OrvletEngineLanguageModel"),
    .testTarget(
      name: "OrvletEngineLanguageModelTests",
      dependencies: ["OrvletEngineLanguageModel"]),
  ])

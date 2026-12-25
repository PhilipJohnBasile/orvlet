// swift-tools-version: 6.2
// SPDX-License-Identifier: Apache-2.0
//
// A minimal isolated tool that embeds the OrvletEngineClient library
// (specs/orvlet-engine-client-row-1193.md), consumed by local path as a tool outside this repository
// would.
import PackageDescription

let package = Package(
  name: "MinimalTool",
  platforms: [.macOS(.v14)],
  products: [.executable(name: "orvlet-engine-minimal-tool", targets: ["orvlet-engine-minimal-tool"])],
  dependencies: [.package(path: "../..")],
  targets: [
    .executableTarget(
      name: "orvlet-engine-minimal-tool",
      dependencies: [.product(name: "OrvletEngineClient", package: "orvlet-engine-client")]),
  ])

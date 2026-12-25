// swift-tools-version: 6.2
// SPDX-License-Identifier: Apache-2.0
//
// Orvlet Engine client for isolated tools (specs/orvlet-engine-client-row-1193.md): a typed library
// and a stdio command-line caller for the user's existing Orvlet Engine. No package dependencies:
// only the Swift standard library and Apple's Foundation from the macOS SDK.
import PackageDescription

let package = Package(
  name: "OrvletEngineClient",
  platforms: [.macOS(.v14)],
  products: [
    .library(name: "OrvletEngineClient", targets: ["OrvletEngineClient"]),
    .executable(name: "orvlet-engine-client", targets: ["orvlet-engine-client"]),
  ],
  targets: [
    .target(name: "OrvletEngineClient"),
    .executableTarget(name: "orvlet-engine-client", dependencies: ["OrvletEngineClient"]),
    .testTarget(name: "OrvletEngineClientTests", dependencies: ["OrvletEngineClient"]),
  ])

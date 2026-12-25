// swift-tools-version: 6.2
// SPDX-License-Identifier: Apache-2.0
//
// A separate sample Mac app that uses Orvlet Engine through Foundation Models'
// LanguageModelSession (specs/orvlet-engine-language-model-provider-v153-row-1412.md). It depends
// only on the public OrvletEngineLanguageModel product, consumed by local path the way an app
// outside this repository would.
import PackageDescription

let package = Package(
  name: "OrvletEngineFMSample",
  platforms: [.macOS("27.0")],
  products: [.executable(name: "orvlet-engine-fm-sample", targets: ["orvlet-engine-fm-sample"])],
  dependencies: [.package(path: "../..")],
  targets: [
    .executableTarget(
      name: "orvlet-engine-fm-sample",
      dependencies: [.product(name: "OrvletEngineLanguageModel", package: "orvlet-engine-language-model")]),
  ])

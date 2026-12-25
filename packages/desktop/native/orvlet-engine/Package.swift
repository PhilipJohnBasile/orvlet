// swift-tools-version: 6.2
// SPDX-License-Identifier: Apache-2.0
//
// Orvlet Engine: the bundled local inference helper (specs/orvlet-engine.md).
// Built by packages/desktop/scripts/build-orvlet-engine.mjs, which also builds the pinned
// llama.cpp static libraries this package links and passes their location in
// ORVLET_ENGINE_LLAMA_PREFIX / ORVLET_ENGINE_LLAMA_SOURCE. The same script builds the in-process
// inference library product, libOrvletInferenceFFI.dylib (specs/orvlet-engine-ffi-v153-row1220.md).
import Foundation
import PackageDescription

let environment = ProcessInfo.processInfo.environment
let packageRoot = URL(fileURLWithPath: #filePath).deletingLastPathComponent().path
let llamaPrefix = environment["ORVLET_ENGINE_LLAMA_PREFIX"] ?? "\(packageRoot)/.build/llama/install"
// Bare `swift test` (no build script) has no `.build/llama/source`: the pinned checkout lives
// under a hash-named directory. Fall back to the first checkout carrying `common/chat.h` so
// CLabGGUF's `-I <source>/common` resolves without ORVLET_ENGINE_LLAMA_SOURCE.
func defaultLlamaSource() -> String {
  let fallback = "\(packageRoot)/.build/llama/source"
  if FileManager.default.fileExists(atPath: "\(fallback)/common/chat.h") {
    return fallback
  }
  let llamaDir = URL(fileURLWithPath: "\(packageRoot)/.build/llama")
  let entries = (try? FileManager.default.contentsOfDirectory(atPath: llamaDir.path)) ?? []
  for entry in entries.sorted() where entry.hasPrefix("llama.cpp-") {
    if FileManager.default.fileExists(atPath: "\(llamaDir.path)/\(entry)/common/chat.h") {
      return "\(llamaDir.path)/\(entry)"
    }
  }
  return fallback
}
let llamaSource = environment["ORVLET_ENGINE_LLAMA_SOURCE"] ?? defaultLlamaSource()
let jpegPrefix = environment["ORVLET_ENGINE_JPEG_PREFIX"] ?? "\(packageRoot)/.build/jpeg/3.1.4.1/install"
let fimRetrieverLib = environment["ORVLET_ENGINE_FIM_RETRIEVER_LIB"]
  ?? "\(packageRoot)/rust/orvlet-fim-retriever/target/release/liborvlet_fim_retriever.a"

let llamaLinker: [LinkerSetting] = [
  .unsafeFlags(["-L", llamaPrefix + "/lib"]),
  .linkedLibrary("llama-common"), .linkedLibrary("llama-common-base"), .linkedLibrary("cpp-httplib"),
  .linkedLibrary("mtmd"), .linkedLibrary("vendor-hash"), .linkedLibrary("llama"), .linkedLibrary("ggml"),
  .linkedLibrary("ggml-cpu"), .linkedLibrary("ggml-metal"), .linkedLibrary("ggml-rpc"), .linkedLibrary("ggml-base"),
  .linkedFramework("Metal"), .linkedFramework("Foundation"), .linkedFramework("Accelerate"),
  .linkedLibrary("c++"),
]

let package = Package(
  name: "OrvletEngine", platforms: [.macOS(.v15)],
  products: [
    .executable(name: "orvlet-engine", targets: ["orvlet-engine"]),
    .library(name: "OrvletInferenceFFI", type: .dynamic, targets: ["OrvletInferenceFFI"]),
  ],
  dependencies: [
    // Pinned to the revisions the original engine was verified with (Package.resolved is checked in).
    .package(url: "https://github.com/ml-explore/mlx-swift-lm", revision: "3b339ad6e3b3f44c8121ecff5131c7fd55e075e6"),
    .package(url: "https://github.com/ml-explore/mlx-swift", revision: "dbce77f5973f9ac9a4039b18e437e9b6c35f8873"),
    .package(url: "https://github.com/huggingface/swift-transformers", exact: "1.3.4"),
    // Declared directly (already pinned in Package.resolved and already linked through
    // swift-transformers): the chat-template render corpus renders prompt text with the exact
    // Jinja the tokenizer path compiles, and keeps the JSON key order of the conversation it was
    // given (specs/chat-template-render-corpus-row-2255.md).
    .package(url: "https://github.com/huggingface/swift-jinja.git", exact: "2.5.1"),
    .package(url: "https://github.com/apple/swift-collections.git", exact: "1.7.0"),
    // Argmax's open-source TTSKit (MIT) runs Qwen3-TTS on Core ML for local neural speech
    // (specs/neural-voice-synthesis.md). SpeakerKit (same package and pin) diarizes speakers
    // (specs/speakerkit-voiceprint-diarization-v153-row-1190.md); WhisperKit is linked only as its dependency.
    .package(url: "https://github.com/argmaxinc/argmax-oss-swift", exact: "1.1.0"),
  ],
  targets: [
    .target(
      name: "COrvletFIMRetriever", path: "Sources/COrvletFIMRetriever", publicHeadersPath: "include",
      linkerSettings: [.unsafeFlags([fimRetrieverLib]), .linkedLibrary("c++")]),
    .target(
      name: "COrvletJPEG", path: "Sources/COrvletJPEG", publicHeadersPath: "include",
      cSettings: [.unsafeFlags(["-I", jpegPrefix + "/include"])],
      linkerSettings: [.unsafeFlags([jpegPrefix + "/lib/libjpeg.a"])]),
    .target(
      name: "CLabGGUF", path: "Sources/CLabGGUF", publicHeadersPath: "include",
      cxxSettings: [.unsafeFlags(["-I", llamaPrefix + "/include", "-I", llamaSource + "/common",
        // llama.cpp's key/value cell metadata for the GGUF page pool report (row 1206).
        "-I", llamaSource + "/src", "-std=c++17"])],
      linkerSettings: llamaLinker),
    .target(
      name: "OrvletEngine",
      dependencies: [
        "CLabGGUF",
        "COrvletJPEG",
        "COrvletFIMRetriever",
        .product(name: "MLX", package: "mlx-swift"),
        .product(name: "MLXNN", package: "mlx-swift"),
        .product(name: "MLXLLM", package: "mlx-swift-lm"),
        .product(name: "MLXVLM", package: "mlx-swift-lm"),
        .product(name: "MLXLMCommon", package: "mlx-swift-lm"),
        .product(name: "MLXEmbedders", package: "mlx-swift-lm"),
        .product(name: "Tokenizers", package: "swift-transformers"),
        .product(name: "Hub", package: "swift-transformers"),
        .product(name: "Jinja", package: "swift-jinja"),
        .product(name: "OrderedCollections", package: "swift-collections"),
        .product(name: "TTSKit", package: "argmax-oss-swift"),
        .product(name: "SpeakerKit", package: "argmax-oss-swift"),
      ],
      path: "Sources/OrvletEngine"),
    .executableTarget(name: "orvlet-engine", dependencies: ["OrvletEngine"], path: "Sources/orvlet-engine"),
    .target(name: "OrvletInferenceFFI", dependencies: ["OrvletEngine"], path: "Sources/OrvletInferenceFFI"),
    .testTarget(name: "OrvletEngineTests", dependencies: ["OrvletEngine"], path: "Tests/OrvletEngineTests"),
    .testTarget(name: "OrvletInferenceFFITests", dependencies: ["OrvletInferenceFFI"], path: "Tests/OrvletInferenceFFITests"),
  ])

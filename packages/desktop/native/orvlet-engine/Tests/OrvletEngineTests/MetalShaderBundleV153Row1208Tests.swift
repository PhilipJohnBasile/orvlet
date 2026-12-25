// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import Foundation
import Metal
import MLX
import Testing

/// Qualifies the already-bundled MLX Metal library and runtime pipeline archive.
/// This does not claim that model-specific pipelines are precompiled or persisted.
@Suite(.serialized) struct MetalShaderBundleV153Row1208Tests {
  /// Locates MLX's Metal library when this suite runs in its own test process.
  init() { MetalLibraryAnchor.register }

  @Test func standardMLXShaderExecutesAndSavesItsPipeline() throws {
    let input = MLXArray([Float(0), 1])
    let output = exp(input, stream: .gpu)
    eval(output)

    let values = output.asArray(Float.self)
    #expect(values.count == 2)
    #expect(abs(values[0] - 1) < 0.0001)
    #expect(abs(values[1] - Float(Foundation.exp(Double(1)))) < 0.0001)

    let device = try #require(MTLCreateSystemDefaultDevice())
    guard device.supportsFamily(.mac2) || device.supportsFamily(.apple3) else {
      Issue.record("This Metal device does not support binary archives.")
      return
    }
    let safeArchitecture = String(device.architecture.name.map { character in
      character.isASCII && (character.isLetter || character.isNumber || character == "-" || character == "_")
        ? character : "_"
    })
    var buildBytes = [CChar](repeating: 0, count: 64)
    var buildSize = buildBytes.count - 1
    #expect(sysctlbyname("kern.osversion", &buildBytes, &buildSize, nil, 0) == 0)
    let osBuild = String(cString: buildBytes)
    #expect(!osBuild.isEmpty)
    // MLX resolves the cache from $HOME, so an isolated HOME keeps the user's cache untouched.
    let home = ProcessInfo.processInfo.environment["HOME"].map { URL(fileURLWithPath: $0) }
      ?? FileManager.default.homeDirectoryForCurrentUser
    let archive = home
      .appending(path: "Library/Caches/com.orvlet.engine/mlx-swift-0.32.4/metal-binary-archives")
      .appending(path: "\(safeArchitecture)-\(device.registryID)-\(osBuild).metalarc")

    let attributes = try FileManager.default.attributesOfItem(atPath: archive.path)
    let archiveSize = try #require((attributes[.size] as? NSNumber)?.intValue)
    let archivePermissions = try #require((attributes[.posixPermissions] as? NSNumber)?.intValue)
    #expect(archiveSize > 0)
    #expect(archivePermissions == 0o600)
  }
}

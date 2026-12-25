// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 541 regression probe: real FLUX.1-schnell through the production route returned
// solid-black PNGs because the T5 encoder output was entirely NaN (the fused gated-GELU kernel's
// fast-math tanh overflow; see specs/orvlet-engine-hand-tuned-metal-kernels-v153-row-1212.md).
// This suite prints per-component statistics (weight loader, CLIP/T5 embeddings, one transformer
// prediction, VAE decode) and asserts every stage stays finite and prompt-sensitive, so a
// recurrence names the broken stage instead of a black image. Gated on
// ORVLET_ENGINE_TEST_FLUX_FOLDER naming a diffusers snapshot folder.

import Foundation
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct FluxBlackImageProbeRow541Tests {
  init() { MetalLibraryAnchor.register }

  static func stats(_ label: String, _ array: MLXArray) {
    let f = array.asType(.float32)
    eval(f)
    let nan = sum(isNaN(f).asType(.int32)).item(Int32.self)
    let inf = sum(isInf(f).asType(.int32)).item(Int32.self)
    let zeros = sum((f .== MLXArray(Float(0))).asType(.int32)).item(Int32.self)
    print("[flux-probe] \(label): shape=\(array.shape) dtype=\(array.dtype) nan=\(nan) inf=\(inf) zeros=\(zeros)/\(array.size) "
      + "mean=\(mean(f).item(Float.self)) maxabs=\(max(abs(f)).item(Float.self)) first=\(f.reshaped(-1)[0].item(Float.self))")
    #expect(nan == 0 && inf == 0, "\(label) must stay finite (nan=\(nan) inf=\(inf)).")
  }

  @Test func probeComponents() async throws {
    guard let folderPath = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLUX_FOLDER"] else {
      print("[flux-probe] skipped: no ORVLET_ENGINE_TEST_FLUX_FOLDER")
      return
    }
    let folder = URL(fileURLWithPath: folderPath, isDirectory: true)

    // 1. Weight loader stats per file (compare against python mlx reference in the row report).
    let files = ((try? FileManager.default.subpathsOfDirectory(atPath: folder.path)) ?? [])
      .filter { $0.hasSuffix(".safetensors") }.map { folder.appendingPathComponent($0) }
    for file in files.sorted(by: { $0.path < $1.path }) {
      let arrays = try MLX.loadArrays(url: file)
      var nan = 0, zeros = 0, elems = 0
      for (key, value) in arrays {
        let f = value.asType(.float32)
        eval(f)
        nan += Int(sum(isNaN(f).asType(.int32)).item(Int32.self))
        zeros += Int(sum((f .== MLXArray(Float(0))).asType(.int32)).item(Int32.self))
        elems += value.size
        _ = key
      }
      print("[flux-probe] loadArrays \(file.lastPathComponent): tensors=\(arrays.count) elems=\(elems) nan=\(nan) zeros=\(zeros)")
      for key in arrays.keys.sorted().prefix(2) { Self.stats("  \(key)", arrays[key]!) }
    }

    // 1b. Custom T5 gated-GELU kernel vs the upstream expression at T5-XXL FFN shape.
    do {
      let gate = (MLXRandom.normal([1, 256, 10_240], key: MLXRandom.key(3)) * 3).asType(.bfloat16)
      let up = (MLXRandom.normal([1, 256, 10_240], key: MLXRandom.key(4)) * 3).asType(.bfloat16)
      let fused = T5GatedGeluMetalKernel.apply(gate, up)
      let plain = geluApproximate(gate) * up
      Self.stats("t5 gated-gelu fused", fused)
      Self.stats("t5 gated-gelu plain", plain)
      print("[flux-probe] t5 gated-gelu maxdelta=\(max(abs(fused.asType(.float32) - plain.asType(.float32))).item(Float.self))")
    }

    // 1c. Value sweep through the fused kernel (up = 1, so output is gelu(gate)).
    do {
      let sweep: [Float] = [-30, -20, -15, -12, -11, -10.5, -10, -9, -8, -5, 0, 5, 8, 9, 10, 10.5, 11, 12, 15, 20, 30]
      let gateValues = (0 ..< 8_192).map { sweep[$0 % sweep.count] }
      let gate = MLXArray(gateValues).reshaped(1, 1, 8_192).asType(.bfloat16)
      let up = MLXArray.ones([1, 1, 8_192], dtype: .bfloat16)
      let fused = T5GatedGeluMetalKernel.apply(gate, up).asType(.float32).reshaped(-1)
      let plain = (geluApproximate(gate) * up).asType(.float32).reshaped(-1)
      eval(fused, plain)
      let fusedList = fused.asArray(Float.self), plainList = plain.asArray(Float.self)
      for (index, value) in sweep.enumerated() {
        print("[flux-probe] sweep x=\(value): fused=\(fusedList[index]) plain=\(plainList[index])")
      }
    }

    // 2. Pipeline component stats at 512x512.
    let pipeline = try await FluxImagePipeline(folder: folder)
    let upstream = await T5GatedGeluMetalKernel.$upstreamOnly.withValue(true) {
      pipeline.encode("a red fox standing in fresh snow, golden hour, detailed photograph")
    }
    Self.stats("t5 text A (upstream gated-gelu)", upstream.text)
    let (textA, pooledA) = pipeline.encode("a red fox standing in fresh snow, golden hour, detailed photograph")
    let (textB, pooledB) = pipeline.encode("a lighthouse on a rocky coast at dusk, watercolor")
    Self.stats("t5 text A", textA)
    Self.stats("t5 text B", textB)
    Self.stats("clip pooled A", pooledA)
    Self.stats("clip pooled B", pooledB)
    let textDelta = max(abs(textA.asType(.float32) - textB.asType(.float32))).item(Float.self)
    let pooledDelta = max(abs(pooledA.asType(.float32) - pooledB.asType(.float32))).item(Float.self)
    print("[flux-probe] prompt sensitivity: t5 maxdelta=\(textDelta) pooled maxdelta=\(pooledDelta)")
    #expect(textDelta > 0.1 && pooledDelta > 0.1, "Prompt embeddings must depend on the prompt.")

    let latentSide = 64  // 512 / 8
    let noise = MLXRandom.normal([1, 16, latentSide, latentSide], key: MLXRandom.key(1234))
    Self.stats("noise", noise)
    let packed = FluxImagePipeline.pack(noise).asType(.float32)
    let rope = FluxImagePipeline.rope(textLength: textA.dim(1), gridHeight: latentSide / 2, gridWidth: latentSide / 2,
      axes: pipeline.transformer.configuration.ropeAxes)
    Self.stats("rope cos", rope.cos)
    let prediction = pipeline.transformer(latents: packed, text: textA, pooled: pooledA,
      sigma: MLXArray([Float(1)]), guidance: nil, rope: rope)
    Self.stats("transformer prediction (step 0)", prediction)
    let predictionB = pipeline.transformer(latents: packed, text: textB, pooled: pooledB,
      sigma: MLXArray([Float(1)]), guidance: nil, rope: rope)
    let predictionDelta = max(abs(prediction.asType(.float32) - predictionB.asType(.float32))).item(Float.self)
    print("[flux-probe] prediction prompt maxdelta=\(predictionDelta)")
    #expect(predictionDelta > 0.01, "The transformer prediction must depend on the prompt.")

    // 3. VAE decode of known latents.
    let randomLatent = MLXRandom.normal([1, latentSide, latentSide, 16], key: MLXRandom.key(7)).asType(.float32)
    let decodedRandom = pipeline.vae.decode(randomLatent)
    Self.stats("vae decode(random latent, channels-last input)", decodedRandom)
  }
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN
import Testing
@testable import OrvletEngine

/// Opt-in float16 attention and feed-forward compute (specs/image-fp16-compute-row2631.md).
@Suite(.serialized) struct ImageComputePrecisionRow2631Tests {
  init() { MetalLibraryAnchor.register }

  /// A tiny attention-and-feed-forward block with one convolution-like layer that must stay untouched.
  private final class TinyBlock: Module {
    @ModuleInfo(key: "to_q") var toQ: ComputeLinear
    @ModuleInfo(key: "ff") var feedForward: ComputeLinear
    @ModuleInfo(key: "proj") var plain: Linear
    init(dtype: DType) {
      MLXRandom.seed(7)
      super.init()
      _toQ.wrappedValue = ComputeLinear(16, 16, bias: false)
      _feedForward.wrappedValue = ComputeLinear(16, 16)
      _plain.wrappedValue = Linear(16, 16)
      update(parameters: ModuleParameters.unflattened(Dictionary(uniqueKeysWithValues:
        parameters().flattened().map { ($0.0, $0.1.asType(dtype)) })))
      eval(self)
    }
    func callAsFunction(_ x: MLXArray) -> MLXArray { plain(feedForward(toQ(x))) }
  }

  @Test func requestParsesAndValidatesTheOption() throws {
    func body(_ extra: String) -> Data { Data("{\"prompt\":\"a cat\"\(extra)}".utf8) }
    let off = try ImageGenerationRequest(body: body(""))
    #expect(off.computePrecision == .default && !off.comparePrecision)
    let on = try ImageGenerationRequest(body: body(",\"compute_precision\":\"float16_attention_ffn\",\"compare_precision\":true"))
    #expect(on.computePrecision == .float16AttentionFeedForward && on.comparePrecision)
    #expect(throws: (any Error).self) { try ImageGenerationRequest(body: body(",\"compute_precision\":\"float8\"")) }
    #expect(throws: (any Error).self) { try ImageGenerationRequest(body: body(",\"compare_precision\":true")) }
    #expect(throws: (any Error).self) { try ImageGenerationRequest(body: body(",\"compute_precision\":\"default\",\"compare_precision\":true")) }
    #expect(throws: (any Error).self) { try ImageGenerationRequest(body: body(",\"compare_precision\":\"yes\",\"compute_precision\":\"float16_attention_ffn\"")) }
  }

  @Test func float16ModeSwitchesOnlyAttentionAndFeedForwardLayers() throws {
    let block = TinyBlock(dtype: .float32)
    let x = MLXRandom.normal([1, 4, 16], key: MLXRandom.key(3))
    let reference = block(x)
    eval(reference)
    let applied = ImageComputePrecision.apply(.float16AttentionFeedForward, to: block)
    #expect(applied == .init(layers: 2, changed: 2, baseDType: "\(DType.float32)"))
    let half = block(x)
    eval(half)
    #expect(half.dtype == .float32, "the output keeps the model's dtype")
    let difference = abs(half - reference).max().item(Float.self)
    #expect(difference > 0, "float16 arithmetic differs from float32")
    #expect(difference < 5e-2, "and stays close: \(difference)")
    // The plain layer was not switched: float32 weights stay float32 and no cast copy exists for it.
    #expect(block.plain.weight.dtype == .float32)
    ImageComputePrecision.apply(.default, to: block)
    let restored = block(x)
    eval(restored)
    #expect(abs(restored - reference).max().item(Float.self) == 0, "the default mode is bit-identical again")
  }

  @Test func alreadyFloat16LayersReportNoChange() throws {
    let block = TinyBlock(dtype: .float16)
    let x = MLXRandom.normal([1, 4, 16], key: MLXRandom.key(3)).asType(.float16)
    let reference = block(x)
    eval(reference)
    let applied = ImageComputePrecision.apply(.float16AttentionFeedForward, to: block)
    #expect(applied.layers == 2 && applied.changed == 0 && applied.baseDType == "\(DType.float16)")
    let same = block(x)
    eval(same)
    #expect(abs(same - reference).max().item(Float.self) == 0)
  }

  @Test func bfloat16LayersMultiplyInFloat16AndReturnBfloat16() throws {
    let block = TinyBlock(dtype: .bfloat16)
    let x = MLXRandom.normal([1, 4, 16], key: MLXRandom.key(3)).asType(.bfloat16)
    let reference = block(x)
    ImageComputePrecision.apply(.float16AttentionFeedForward, to: block)
    let half = block(x)
    eval(reference, half)
    #expect(half.dtype == .bfloat16)
    #expect(abs(half.asType(.float32) - reference.asType(.float32)).max().item(Float.self) < 0.2)
  }

  @Test func pixelDifferenceReportsPsnrAndMaxAbs() {
    let reference = [UInt8](repeating: 100, count: 300)
    #expect(ImageComputePrecision.PixelDifference(reference: reference, candidate: reference).identical)
    #expect(ImageComputePrecision.PixelDifference(reference: reference, candidate: reference).psnr == nil)
    var changed = reference
    changed[0] = 110
    changed[1] = 98
    let difference = ImageComputePrecision.PixelDifference(reference: reference, candidate: changed)
    #expect(difference.maxAbs == 10)
    #expect(abs(difference.meanAbs - 12.0 / 300) < 1e-9)
    let expected = 10 * log10(255.0 * 255.0 / (104.0 / 300))
    #expect(abs((difference.psnr ?? 0) - expected) < 1e-9)
  }

  @Test func reportJsonCarriesPrecisionSpeedAndDifference() throws {
    let difference = ImageComputePrecision.PixelDifference(reference: [0, 10], candidate: [1, 10])
    let report = ImageComputePrecisionReport(
      mode: .float16AttentionFeedForward, applied: .init(layers: 3, changed: 3, baseDType: "bfloat16"), seconds: 2,
      reference: (4, difference))
    let json = report.json
    #expect(json["mode"] as? String == "float16_attention_ffn")
    #expect(json["seconds"] as? Double == 2)
    let reference = try #require(json["reference"] as? [String: Any])
    #expect(reference["speedup"] as? Double == 2)
    #expect(reference["max_abs"] as? Int == 1)
    #expect(reference["psnr_db"] is Double)
  }

  /// Real run: `ORVLET_ENGINE_TEST_FP16_MODEL` (a diffusers folder), `ORVLET_ENGINE_TEST_FP16_FAMILY`
  /// (`flux2-klein`, `flux` or `stable-diffusion`) and `ORVLET_ENGINE_TEST_FP16_OUT` (a JSON file to write).
  @Test func realModelDefaultVersusFloat16SameSeed() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let path = environment["ORVLET_ENGINE_TEST_FP16_MODEL"], let familyName = environment["ORVLET_ENGINE_TEST_FP16_FAMILY"],
      let family = ImageModelFamily(rawValue: familyName), let out = environment["ORVLET_ENGINE_TEST_FP16_OUT"] else { return }
    let pipeline = try await ImagePipelineLoader.load(URL(fileURLWithPath: path), family: family)
    let denoiser = try #require(pipeline.computeDenoiser)
    let side = Int(environment["ORVLET_ENGINE_TEST_FP16_SIDE"] ?? "") ?? 512
    let steps = Int(environment["ORVLET_ENGINE_TEST_FP16_STEPS"] ?? "") ?? (family == .flux2Klein ? 4 : 20)
    let job = ImageJob(prompt: "a red fox sitting in a snowy forest, detailed photograph", negativePrompt: nil, width: side,
      height: side, steps: steps, seed: 1234, guidanceScale: pipeline.defaultGuidance)
    func run(_ mode: ImageComputePrecision) throws -> (pixels: [UInt8], seconds: Double, applied: ImageComputePrecision.Applied) {
      let applied = ImageComputePrecision.apply(mode, to: denoiser)
      let begun = Date()
      let pixels = try pipeline.generate(job, initialNoise: nil, progress: { _ in })
      Stream.gpu.synchronize()
      return (pixels, Date().timeIntervalSince(begun), applied)
    }
    // Warm-up of both kernel sets so the timed runs compare steady state.
    _ = try run(.default)
    _ = try run(.float16AttentionFeedForward)
    var defaults: [Double] = [], halves: [Double] = []
    var reference = try run(.default)
    defaults.append(reference.seconds)
    var half = try run(.float16AttentionFeedForward)
    halves.append(half.seconds)
    for _ in 0 ..< 2 {
      reference = try run(.default); defaults.append(reference.seconds)
      half = try run(.float16AttentionFeedForward); halves.append(half.seconds)
    }
    ImageComputePrecision.apply(.default, to: denoiser)
    let difference = ImageComputePrecision.PixelDifference(reference: reference.pixels, candidate: half.pixels)
    let defaultSeconds = defaults.sorted()[defaults.count / 2], halfSeconds = halves.sorted()[halves.count / 2]
    let record: [String: Any] = [
      "model": path, "family": familyName, "size": "\(side)x\(side)", "steps": steps, "seed": 1234,
      "base_dtype": half.applied.baseDType, "layers": half.applied.layers, "layers_changed": half.applied.changed,
      "default_seconds": defaults, "float16_seconds": halves,
      "default_median_seconds": defaultSeconds, "float16_median_seconds": halfSeconds, "speedup": defaultSeconds / halfSeconds,
      "psnr_db": difference.psnr.map { $0 as Any } ?? NSNull(), "max_abs": difference.maxAbs, "mean_abs": difference.meanAbs,
    ]
    try JSONSerialization.data(withJSONObject: record, options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: out))
    print("[fp16 compute] \(record)")
    #expect(half.applied.layers > 0)
  }
}

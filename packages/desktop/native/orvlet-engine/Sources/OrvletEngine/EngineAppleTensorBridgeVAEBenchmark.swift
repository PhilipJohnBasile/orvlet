// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN

extension EngineAppleTensorBridgeCommand {
  /// The real caller: a Stable Diffusion VAE decodes one latent with its decoder convolutions on
  /// MLX and through the bridge, alternating, with the same weights and input.
  static func vaeDecode(folder: URL, size: Int, runs: Int, dtype: DType) throws -> [String: Any] {
    guard size >= 64, size <= 1024, size % 8 == 0, runs >= 1, runs <= 20 else {
      throw CoreFailure(code: "invalid_input", message: "Use --size 64…1024 (a multiple of 8) and --runs 1…20.")
    }
    let configuration = try AutoencoderKLConfiguration(json: ImagePipelineLoader.config(folder, "vae"))
    let vae = AutoencoderKL(configuration)
    // A download with only the published fp16 variant is read through a temporary link with the
    // plain name; the receipt names the file used.
    var weightsDirectory = folder.appendingPathComponent("vae")
    var weightsFile = "diffusion_pytorch_model.safetensors"
    let variant = weightsDirectory.appendingPathComponent("diffusion_pytorch_model.fp16.safetensors")
    var staging: URL?
    if case .failure = ImageModelFiles.weightFiles(in: weightsDirectory), FileManager.default.fileExists(atPath: variant.path) {
      let temporary = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-tensor-bridge-\(UUID().uuidString)")
      try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: false)
      try FileManager.default.createSymbolicLink(at: temporary.appendingPathComponent(weightsFile), withDestinationURL: variant)
      weightsDirectory = temporary
      weightsFile = variant.lastPathComponent
      staging = temporary
    }
    defer { if let staging { try? FileManager.default.removeItem(at: staging) } }
    let loadStart = DispatchTime.now().uptimeNanoseconds
    try ImagePipelineLoader.loadWeights(vae, directory: weightsDirectory, dtype: dtype,
      keep: vae.keep, rename: AutoencoderKL.rename)
    let loadSeconds = Double(DispatchTime.now().uptimeNanoseconds - loadStart) / 1e9
    let weightBytes = vae.parameters().flattened().reduce(0) { $0 + $1.1.nbytes }
    let governor = EngineGovernor(observeSystem: false)
    var estimate = NativeMemoryEstimate()
    estimate.weightsBytes = UInt64(weightBytes)
    let ownerLease = try governor.reserveModelMemory(estimate, job: "tensor-bridge VAE weights")
    let owner = EngineAppleTensorBridge.Owner(label: "Stable Diffusion VAE")
    MLXRandom.seed(1287)
    let latents = MLXRandom.normal([1, size / 8, size / 8, configuration.latentChannels]) * configuration.scalingFactor
    eval(latents)

    func decode(_ statistics: EngineAppleTensorBridge.Statistics?) -> (MLXArray, Double) {
      let start = DispatchTime.now().uptimeNanoseconds
      let output: MLXArray
      if let statistics {
        let context = EngineAppleTensorBridge.Context(owner: owner, governor: governor, statistics: statistics,
          isCancelled: { false })
        output = EngineAppleTensorBridge.$requested.withValue(context) {
          EngineAppleTensorBridge.whileDecoding { vae.decode(latents) }
        }
      } else {
        output = vae.decode(latents)
      }
      eval(output)
      Stream.gpu.synchronize()
      return (output, Double(DispatchTime.now().uptimeNanoseconds - start) / 1e9)
    }
    // One warm-up of each path (kernel compilation, graph compilation), then alternating runs.
    _ = decode(nil)
    _ = decode(EngineAppleTensorBridge.Statistics())
    var mlxSeconds: [Double] = [], bridgeSeconds: [Double] = []
    var mlxOutput: MLXArray?, bridgeOutput: MLXArray?
    var lastStatistics = EngineAppleTensorBridge.Statistics()
    let reservedBefore = governor.reservedBytes
    for _ in 0 ..< runs {
      let (plain, plainSeconds) = decode(nil)
      mlxSeconds.append(plainSeconds); mlxOutput = plain
      let statistics = EngineAppleTensorBridge.Statistics()
      let (bridged, seconds) = decode(statistics)
      bridgeSeconds.append(seconds); bridgeOutput = bridged; lastStatistics = statistics
    }
    let reservedAfter = governor.reservedBytes
    var (maxAbsolute, _) = EngineAppleTensorBridge.difference(bridgeOutput!, mlxOutput!)
    var tolerance = pixelTolerance
    var float16Comparison: Any = NSNull()
    if dtype == .float16 {
      // Both float16 decodes against a float32 decode of the same weights and latent.
      let exactVAE = AutoencoderKL(configuration)
      try ImagePipelineLoader.loadWeights(exactVAE, directory: weightsDirectory, dtype: .float32,
        keep: exactVAE.keep, rename: AutoencoderKL.rename)
      let exact = exactVAE.decode(latents)
      eval(exact)
      let (bridgeError, _) = EngineAppleTensorBridge.difference(bridgeOutput!, exact)
      let (mlxError, _) = EngineAppleTensorBridge.difference(mlxOutput!, exact)
      float16Comparison = ["bridgeErrorVsFloat32": Double(bridgeError), "mlxFloat16ErrorVsFloat32": Double(mlxError),
        "bridgeVsMlxFloat16": Double(maxAbsolute)]
      maxAbsolute = bridgeError
      tolerance = float16Bound(mlxError: mlxError, magnitude: 1)
    }
    let (bridgedCalls, fallbacks, phases) = lastStatistics.snapshot
    let mlxMedian = mlxSeconds.sorted()[mlxSeconds.count / 2], bridgeMedian = bridgeSeconds.sorted()[bridgeSeconds.count / 2]
    return withExtendedLifetime(ownerLease) {
      [
        "model": folder.lastPathComponent, "imageSize": size, "dtype": "\(dtype)", "runs": runs,
        "weightBytes": weightBytes, "loadSeconds": loadSeconds, "weightsFile": weightsFile,
        "mlxDecodeSeconds": mlxSeconds, "bridgeDecodeSeconds": bridgeSeconds,
        "mlxDecodeSecondsMedian": mlxMedian, "bridgeDecodeSecondsMedian": bridgeMedian,
        "bridgeOverMlx": bridgeMedian / mlxMedian,
        "bridgeFaster": bridgeMedian < mlxMedian,
        "maxAbsolutePixelError": Double(maxAbsolute), "pixelTolerance": Double(tolerance),
        "withinTolerance": maxAbsolute <= tolerance, "float16Comparison": float16Comparison,
        "bridgedConvolutionsPerDecode": bridgedCalls, "fallbacksPerDecode": fallbacks,
        "phasesPerDecode": phasesObject(phases),
        "ownerReservationUnchanged": reservedBefore == reservedAfter && reservedAfter == ownerLease.bytes,
      ]
    }
  }
}

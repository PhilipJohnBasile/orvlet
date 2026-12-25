// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Serves `/v1/images/generations` (specs/orvlet-engine-images.md). The image model is a setting
// (`options.imageModel`, Settings → Model library → Use for images), never a request parameter: a
// request may name only that model, it loads on the first request, and an API request never
// loads, swaps or unloads anything else. A generation takes the engine turn but hands it to a
// waiting chat request between denoising steps (row 2648), so chat is not blocked for the job.

import Foundation
import MLX

/// One generated image, before it is encoded for the reply.
struct GeneratedImage: Sendable {
  let png: Data
  let seed: UInt64
  /// Set when the request asked for `response_format: url`.
  let file: URL?
}

struct ImageGenerationResult: Sendable {
  let model: String
  let images: [GeneratedImage]
  let width: Int
  let height: Int
  let steps: Int
  let guidanceScale: Float?
  let seconds: Double
  let loadSeconds: Double?
  /// The ControlNet that conditioned the images, when one did.
  var control: (model: String, type: ImageControlMode, scale: Float)? = nil
  /// Float16 attention and feed-forward compute metadata, when the request turned it on.
  var computePrecision: ImageComputePrecisionReport? = nil
}

/// What the HTTP layer streams while a request runs.
enum ImageGenerationEvent: Sendable {
  case loading(model: String)
  case progress(image: Int, images: Int, ImageProgress)
}

protocol LocalImageResponding: Sendable {
  /// The image model chosen in settings, or nil when none is chosen.
  func configuredImageModel() async -> String?
  /// The chosen image model when it is on this Mac and loadable, for `/v1/models`.
  func imageModelListing() async -> (id: String, family: ImageModelFamily, loaded: Bool)?
  func generate(_ request: ImageGenerationRequest, onEvent: @escaping @Sendable (ImageGenerationEvent) -> Void) async throws
    -> ImageGenerationResult
}

/// A pipeline and what keeps it admitted; handed to the detached task that runs it.
final class LoadedImagePipeline: @unchecked Sendable {
  let id: String
  let pipeline: any ImagePipeline
  let lease: NativeMemoryLease
  /// Detached generation retains this owner and therefore the process-pool lease.
  private let mlxPoolLease: EngineMLXMemoryPool.Lease
  let identity: [String]
  let variant: [String]
  let files: [URL]
  let loadSeconds: Double
  /// Owner of the pipeline's tensors for the Apple tensor bridge; expires when the model is dropped.
  let bridgeOwner: EngineAppleTensorBridge.Owner

  init(id: String, pipeline: any ImagePipeline, lease: NativeMemoryLease, identity: [String], variant: [String] = [], files: [URL], loadSeconds: Double, mlxPoolLease: EngineMLXMemoryPool.Lease) {
    self.id = id; self.pipeline = pipeline; self.lease = lease; self.identity = identity; self.files = files
    self.variant = variant
    self.loadSeconds = loadSeconds
    self.mlxPoolLease = mlxPoolLease
    bridgeOwner = EngineAppleTensorBridge.Owner(label: "image model \(id)")
  }
}

/// A loaded ControlNet and what keeps it admitted, next to the image pipeline it conditions.
final class LoadedControlNet: @unchecked Sendable {
  let id: String
  let mode: ImageControlMode
  let network: StableDiffusionControlNet
  let lease: NativeMemoryLease
  let identity: [String]
  let files: [URL]
  let loadSeconds: Double

  init(id: String, mode: ImageControlMode, network: StableDiffusionControlNet, lease: NativeMemoryLease,
    identity: [String], files: [URL], loadSeconds: Double) {
    self.id = id; self.mode = mode; self.network = network; self.lease = lease; self.identity = identity
    self.files = files; self.loadSeconds = loadSeconds
  }
}

actor EngineImageHost: LocalImageResponding {
  private let governor: EngineGovernor
  private let host: EngineModelHost
  private var options: EngineOptions
  private var loaded: LoadedImagePipeline?
  /// The ControlNet the last conditioned request used; released with the image model.
  private var loadedControl: LoadedControlNet?
  private var idleTask: Task<Void, Never>?
  /// Replaced in tests to run without MLX weights.
  private let loader: @Sendable (URL, ImageModelFamily, [ResolvedDiffusionLoRAV153]) async throws -> any ImagePipeline
  private let controlLoader: @Sendable (URL, StableDiffusionControlNetConfiguration) throws -> StableDiffusionControlNet

  init(governor: EngineGovernor, host: EngineModelHost, options: EngineOptions,
    loader: @escaping @Sendable (URL, ImageModelFamily, [ResolvedDiffusionLoRAV153]) async throws -> any ImagePipeline = { folder, family, loras in
      try await ImagePipelineLoader.load(folder, family: family, loras: loras)
    },
    controlLoader: @escaping @Sendable (URL, StableDiffusionControlNetConfiguration) throws -> StableDiffusionControlNet = { folder, configuration in
      let network = StableDiffusionControlNet(configuration)
      try ImagePipelineLoader.loadWeights(network, directory: folder, dtype: .float16, rename: StableDiffusionControlNet.rename)
      return network
    }) {
    self.governor = governor
    self.host = host
    self.options = options
    self.loader = loader
    self.controlLoader = controlLoader
  }

  func configure(_ next: EngineOptions) {
    let previous = options.imageModel
    let rootsChanged = options.libraryFolders != next.libraryFolders || options.home != next.home || options.modelsDirectory != next.modelsDirectory
    options = next
    if rootsChanged { drop(reason: "model library folders changed") }
    if previous != next.imageModel, loaded != nil, loaded?.id != next.imageModel {
      drop(reason: "another image model was chosen")
    }
  }

  func loadedModelID() -> String? { loaded?.id }

  /// Releases the image model (a chat load, `unload`, shutdown). A generation that is running keeps
  /// its own reference and lease until it ends, so it is never dropped under an active media job.
  func release(reason: String) async {
    guard loaded != nil, !(await host.mediaGenerationActive()) else { return }
    drop(reason: reason)
  }

  private func drop(reason: String) {
    loadedControl = nil
    guard let id = loaded?.id else { return }
    loaded?.bridgeOwner.expire()
    loaded = nil
    idleTask?.cancel(); idleTask = nil
    try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] released image model \(id) (\(reason))\n".utf8))
  }

  func configuredImageModel() -> String? {
    guard let id = options.imageModel?.trimmingCharacters(in: .whitespaces), !id.isEmpty else { return nil }
    return id
  }

  private func entry(_ id: String) async -> EngineCatalogEntry? {
    if let found = await host.models().first(where: { $0.id == id }) { return found }
    return await host.models(refresh: true).first(where: { $0.id == id })
  }

  func imageModelListing() async -> (id: String, family: ImageModelFamily, loaded: Bool)? {
    guard let id = configuredImageModel(), let entry = await entry(id), entry.kind == "image",
      let family = ImageModelFiles.inspect(entry.location).family else { return nil }
    return (id, family, loaded?.id == id)
  }

  func generate(_ request: ImageGenerationRequest, onEvent: @escaping @Sendable (ImageGenerationEvent) -> Void) async throws
    -> ImageGenerationResult {
    guard let configured = configuredImageModel() else {
      throw CoreFailure(code: "unavailable_capability",
        message: "No image model is chosen. Choose one in Orvlet: Settings → Model library → Use for images.")
    }
    if let named = request.model, named != configured {
      throw CoreFailure(code: "model_not_found",
        message: "This engine generates images with '\(configured)', the model chosen in Orvlet's settings, not '\(named)'.")
    }
    guard let entry = await entry(configured) else {
      throw CoreFailure(code: "model_not_found",
        message: "The image model '\(configured)' chosen in Orvlet's settings is not on this Mac. Choose another in Settings → Model library.")
    }
    let inspection = ImageModelFiles.inspect(entry.location)
    guard entry.kind == "image", let family = inspection.family else {
      throw CoreFailure(code: "unavailable_capability",
        message: "'\(configured)' cannot generate images with the Orvlet Engine: \(inspection.reason)")
    }
    if request.sourceImage != nil, family != .stableDiffusion {
      throw CoreFailure(code: "unavailable_capability",
        message: "'\(configured)' supports text-to-image generation only. Choose a Stable Diffusion 1.x/2.x image model to edit a source image.")
    }
    if request.sourceImage != nil, !ImageModelFiles.vaeSupportsImageEncoding(at: entry.location) {
      throw CoreFailure(code: "unavailable_capability",
        message: "'\(configured)' has a decode-only VAE and cannot encode source images for editing. Choose a Stable Diffusion model with VAE quant_conv weights.")
    }
    let control = try await resolveControl(request.control, base: entry, family: family)
    try Task.checkCancellation()
    try await host.beginImageTurn()
    do {
      try await host.admitModelSignature(entry)
      let result = try await generateHoldingTurn(
        request, configured: configured, entry: entry, family: family, inspection: inspection, control: control,
        onEvent: onEvent)
      await host.endImageTurn(counted: true)
      return result
    } catch {
      await host.endImageTurn(counted: false)
      if let loaded, ImageModelFiles.identity(loaded.files) != loaded.identity { drop(reason: "its files changed during generation") }
      if let loadedControl, ImageModelFiles.identity(loadedControl.files) != loadedControl.identity { self.loadedControl = nil }
      scheduleIdleRelease()
      throw error
    }
  }

  /// A requested ControlNet, checked against the catalog and the base model before anything loads.
  struct ResolvedControl: Sendable {
    let request: ImageGenerationControl
    let entry: EngineCatalogEntry
    let inspection: ImageControlNetInspection
    let configuration: StableDiffusionControlNetConfiguration
  }

  private func resolveControl(_ control: ImageGenerationControl?, base: EngineCatalogEntry, family: ImageModelFamily)
    async throws -> ResolvedControl? {
    guard let control else { return nil }
    guard family == .stableDiffusion else {
      throw CoreFailure(code: "unavailable_capability",
        message: "ControlNet conditioning needs a Stable Diffusion 1.x/2.x image model; '\(base.name)' is not one.")
    }
    let baseUNet = try StableDiffusionUNetConfiguration(json: ImagePipelineLoader.config(base.location, "unet"))
    guard let id = control.model else {
      // No model named: the one compatible local ControlNet for this condition, never a guess.
      var candidates: [ResolvedControl] = []
      for candidate in await host.models() where candidate.kind == ImageControlNetFiles.capability {
        let inspection = ImageControlNetFiles.inspect(candidate.location, names: ImageControlNetFiles.names(candidate))
        if let configuration = inspection.configuration, inspection.mode == control.mode, configuration.matches(baseUNet) {
          candidates.append(ResolvedControl(request: control, entry: candidate, inspection: inspection, configuration: configuration))
        }
      }
      guard candidates.count == 1 else {
        throw CoreFailure(code: "unavailable_capability", message: candidates.isEmpty
          ? "No local \(control.mode.rawValue) ControlNet that fits '\(base.name)' is in the model library."
          : "Several local \(control.mode.rawValue) ControlNets fit '\(base.name)' (\(candidates.map(\.entry.id).sorted().joined(separator: ", "))); name one in control.model.")
      }
      return candidates[0]
    }
    guard let controlEntry = await entry(id) else {
      throw CoreFailure(code: "model_not_found", message: "The ControlNet '\(id)' is not on this Mac.")
    }
    let inspection = ImageControlNetFiles.inspect(controlEntry.location, names: ImageControlNetFiles.names(controlEntry))
    guard controlEntry.kind == ImageControlNetFiles.capability, let configuration = inspection.configuration,
      let mode = inspection.mode else {
      throw CoreFailure(code: "unavailable_capability",
        message: "'\(id)' is not a usable ControlNet: \(inspection.reason)")
    }
    guard mode == control.mode else {
      throw LocalAPIInputError.invalid(
        "'\(id)' is a \(mode.rawValue) ControlNet; it cannot condition on a \(control.mode.rawValue) image.")
    }
    guard configuration.matches(baseUNet) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "'\(id)' is a ControlNet for \(configuration.baseDescription) with a different UNet layout than '\(base.name)'.")
    }
    return ResolvedControl(request: control, entry: controlEntry, inspection: inspection, configuration: configuration)
  }

  private func ensureControlLoaded(_ control: ResolvedControl, imageModel: String,
    onEvent: @escaping @Sendable (ImageGenerationEvent) -> Void) async throws -> LoadedControlNet {
    let files = control.inspection.weightFiles
    let identity = ImageModelFiles.identity(files)
    if let loadedControl, loadedControl.id == control.entry.id, loadedControl.identity == identity { return loadedControl }
    loadedControl = nil
    onEvent(.loading(model: control.entry.id))
    let weights = control.inspection.weightsBytes
    let (required, overflow) = weights.multipliedReportingOverflow(by: 2)
    guard !overflow else { throw CoreFailure(code: "resource_pressure", message: "The ControlNet is too large to load.") }
    try await admit(bytes: required, imageModel: "\(imageModel) with \(control.entry.name)")
    let resident = try governor.reserveModelMemory(NativeMemoryEstimate(weightsBytes: weights), job: UUID().uuidString)
    let transient = try governor.reserveModelMemory(NativeMemoryEstimate(scratchBytes: weights), job: UUID().uuidString)
    let started = Date()
    let controlLoader = self.controlLoader, location = control.entry.location, configuration = control.configuration
    let mlxPoolLease = EngineMLXMemoryPool.shared.acquire()
    defer { withExtendedLifetime((mlxPoolLease, transient)) {} }
    let network = try await Task.detached(priority: .userInitiated) {
      UncheckedControlNet(try controlLoader(location, configuration))
    }.valueCancellingOnCancel().network
    try Task.checkCancellation()
    guard ImageModelFiles.identity(files) == identity else {
      throw CoreFailure(code: "provider_changed", message: "The ControlNet's files changed while it loaded. Retry.")
    }
    let seconds = Date().timeIntervalSince(started)
    let next = LoadedControlNet(id: control.entry.id, mode: control.request.mode, network: network, lease: resident,
      identity: identity, files: files, loadSeconds: seconds)
    loadedControl = next
    FileHandle.standardError.write(Data(String(format: "[orvlet-engine] loaded ControlNet %@ in %.2f s\n", control.entry.id, seconds).utf8))
    return next
  }

  private func generateHoldingTurn(
    _ request: ImageGenerationRequest, configured: String, entry: EngineCatalogEntry, family: ImageModelFamily,
    inspection: ImageModelInspection, control: ResolvedControl? = nil,
    onEvent: @escaping @Sendable (ImageGenerationEvent) -> Void
  ) async throws -> ImageGenerationResult {
    idleTask?.cancel(); idleTask = nil
    // The setting may have changed while this request waited for its turn.
    guard configuredImageModel() == configured else {
      throw CoreFailure(code: "model_not_found", message: "The image model chosen in Orvlet's settings changed. Retry.")
    }
    guard let currentEntry = await self.entry(configured), currentEntry.location.resolvingSymlinksInPath() == entry.location.resolvingSymlinksInPath() else {
      throw CoreFailure(code: "model_not_found", message: "The image model library changed while the request waited. Retry.")
    }
    try Task.checkCancellation()
    if let loaded, loaded.id == configured, ImageModelFiles.identity(loaded.files) != loaded.identity {
      drop(reason: "its model or adapter files changed")
      throw CoreFailure(code: "provider_changed", message: "The image model or LoRA files changed on disk. Retry to load them again.")
    }
    let loras = try DiffusionLoRAsV153.resolve(request.loras)
    let variant = DiffusionLoRAsV153.variantIdentity(loras)
    let wasLoaded = loaded?.id == configured && loaded?.variant == variant
    let current = try await ensureLoaded(id: configured, entry: entry, family: family, inspection: inspection, loras: loras, onEvent: onEvent)
    guard configuredImageModel() == configured else {
      drop(reason: "the selection changed while loading")
      throw CoreFailure(code: "provider_changed", message: "The chosen image model changed while loading. Retry.")
    }
    guard ImageModelFiles.identity(current.files) == current.identity else {
      drop(reason: "its files changed")
      throw CoreFailure(code: "provider_changed", message: "The image model's files changed on disk. Retry to load them again.")
    }
    let baseSeed = request.seed ?? UInt64.random(in: 0 ... UInt64(UInt32.max))
    let firstJob = try request.job(for: current.pipeline, seed: baseSeed)
    // Working memory for the generation, next to whatever else is resident.
    let working = ImageMemoryPolicy.working(
      family: family,
      width: firstJob.width,
      height: firstJob.height,
      sourceImageBytes: UInt64(firstJob.sourceImage?.data.count ?? 0),
      maskImageBytes: UInt64(firstJob.maskImage?.data.count ?? 0),
      editsSource: firstJob.sourceImage != nil,
      hasMask: firstJob.maskImage != nil
    )
    // The ControlNet runs a second down path per step and holds the prepared condition.
    let controlWorking = control == nil ? 0
      : ImageMemoryPolicy.controlWorking(width: firstJob.width, height: firstJob.height,
        pngBytes: UInt64(control!.request.png.count))
    // The float16 copy of the attention and feed-forward weights is held next to the model's own.
    let computeCopyBytes = request.computePrecision == .default || family == .stableDiffusion ? 0 : inspection.weightsBytes
    try await admit(bytes: working + controlWorking + computeCopyBytes, imageModel: entry.name)
    let lease = try governor.reserveModelMemory(
      NativeMemoryEstimate(scratchBytes: working + controlWorking + computeCopyBytes), job: UUID().uuidString)
    var controlRuntime: UncheckedControlRuntime?
    if let control {
      let loadedNetwork = try await ensureControlLoaded(control, imageModel: entry.name, onEvent: onEvent)
      // The condition image is decoded and prepared in memory only; it is never written or logged.
      let pixels = try ImageControlCondition.prepare(png: control.request.png, width: firstJob.width,
        height: firstJob.height, mode: control.request.mode)
      try Task.checkCancellation()
      controlRuntime = UncheckedControlRuntime(loaded: loadedNetwork,
        runtime: ImageControlRuntime(network: loadedNetwork.network, pixels: pixels, scale: control.request.scale))
    }
    let outputs = request.responseFormat == "url" ? ImageOutputStore(stateDirectory: options.stateDirectory) : nil
    if request.responseFormat == "url", outputs == nil {
      throw LocalAPIInputError.invalid("This engine has no images folder; use response_format b64_json.")
    }
    let started = Date()
    let count = request.count
    let bridge = options.appleTensorBridgeImageDecoding
      ? EngineAppleTensorBridge.Context(owner: current.bridgeOwner, governor: governor) : nil
    let computeMode = request.computePrecision, compareCompute = request.comparePrecision
    let mediaYield = ImageTurnYield(host: host)
    let (images, computeReport): ([GeneratedImage], ImageComputePrecisionReport?) = try await Task.detached(priority: .userInitiated) {
      try EngineAppleTensorBridge.$requested.withValue(bridge) { try withExtendedLifetime((current, lease, controlRuntime)) {
        var results: [GeneratedImage] = []
        var computeReport: ImageComputePrecisionReport?
        let denoiser = computeMode == .default ? nil : current.pipeline.computeDenoiser
        defer { if let denoiser { ImageComputePrecision.apply(.default, to: denoiser) } }
        for index in 0 ..< count {
          try Task.checkCancellation()
          var job = firstJob
          job.seed = (baseSeed + UInt64(index)) & UInt64(UInt32.max)
          let report: (ImageProgress) -> Void = { progress in
            onEvent(.progress(image: index + 1, images: count, progress))
            // Row 2648: a chat request already waiting is answered between denoising steps.
            if progress.phase == "denoising" { mediaYield.yieldToWaitingRequest() }
          }
          let produce: () throws -> [UInt8] = {
            if let controlRuntime {
              guard let stableDiffusion = current.pipeline as? StableDiffusionImagePipeline else {
                throw CoreFailure(code: "unavailable_capability", message: "ControlNet conditioning needs a Stable Diffusion pipeline.")
              }
              let controlled = try stableDiffusion.generate(job, initialNoise: nil, control: controlRuntime.runtime, progress: report)
              guard ImageModelFiles.identity(controlRuntime.loaded.files) == controlRuntime.loaded.identity else {
                throw CoreFailure(code: "provider_changed", message: "The ControlNet's files changed during generation. Retry.")
              }
              return controlled
            }
            return try current.pipeline.generate(job, initialNoise: nil, progress: report)
          }
          let pixels: [UInt8]
          if computeMode != .default {
            guard let denoiser else {
              throw CoreFailure(code: "unavailable_capability", message: "\(family.displayName) has no attention or feed-forward layers to run in float16.")
            }
            var reference: (seconds: Double, pixels: [UInt8])?
            if compareCompute, index == 0 {
              ImageComputePrecision.apply(.default, to: denoiser)
              let begun = Date()
              let referencePixels = try produce()
              reference = (Date().timeIntervalSince(begun), referencePixels)
              Stream.gpu.synchronize()
            }
            let applied = ImageComputePrecision.apply(computeMode, to: denoiser)
            let begun = Date()
            pixels = try produce()
            let elapsed = Date().timeIntervalSince(begun)
            if index == 0 {
              computeReport = ImageComputePrecisionReport(
                mode: computeMode, applied: applied, seconds: elapsed,
                reference: reference.map { ($0.seconds, ImageComputePrecision.PixelDifference(reference: $0.pixels, candidate: pixels)) })
            }
          } else {
            pixels = try produce()
          }
          try Task.checkCancellation()
          guard ImageModelFiles.identity(current.files) == current.identity else {
            throw CoreFailure(code: "provider_changed", message: "The image model or LoRA files changed during generation. Retry.")
          }
          let png = try ImagePNG.encode(pixels, width: job.width, height: job.height)
          try Task.checkCancellation()
          let file = try outputs?.write(png)
          results.append(GeneratedImage(png: png, seed: job.seed, file: file))
          Stream.gpu.synchronize()
          EngineMLXMemoryPool.shared.clearIfUnused()
        }
        return (results, computeReport)
      } }
    }.valueCancellingOnCancel()
    if let bridge {
      let (bridged, fallbacks, phases) = bridge.statistics.snapshot
      FileHandle.standardError.write(Data(
        "[orvlet-engine] Apple tensor bridge: \(bridged) decoder convolutions bridged, fallbacks \(fallbacks), bridge \(String(format: "%.3f", phases.bridgeSeconds)) s\n".utf8))
    }
    scheduleIdleRelease()
    return ImageGenerationResult(
      model: configured, images: images, width: firstJob.width, height: firstJob.height, steps: firstJob.steps,
      guidanceScale: current.pipeline.acceptsGuidance ? firstJob.guidanceScale : nil,
      seconds: Date().timeIntervalSince(started), loadSeconds: wasLoaded ? nil : current.loadSeconds,
      control: control.map { ($0.entry.id, $0.request.mode, $0.request.scale) }, computePrecision: computeReport)
  }

  private func ensureLoaded(
    id: String, entry: EngineCatalogEntry, family: ImageModelFamily, inspection: ImageModelInspection,
    loras: [ResolvedDiffusionLoRAV153], onEvent: @escaping @Sendable (ImageGenerationEvent) -> Void
  ) async throws -> LoadedImagePipeline {
    let variant = DiffusionLoRAsV153.variantIdentity(loras)
    let files = inspection.weightFiles + loras.map(\.url)
    let identity = ImageModelFiles.identity(files)
    guard loras.allSatisfy({ ImageModelFiles.identity([$0.url]).first == $0.identity }) else {
      throw CoreFailure(code: "provider_changed", message: "The image LoRA files changed before loading. Retry.")
    }
    if let loaded, loaded.id == id, loaded.variant == variant, loaded.identity == ImageModelFiles.identity(files) { return loaded }
    if loaded != nil { drop(reason: "another image model was chosen") }
    onEvent(.loading(model: id))
    var largestFloat32WeightBytes: UInt64 = 0
    if !loras.isEmpty {
      try await admit(bytes: DiffusionLoRAsV153.metadataScratchBytes, imageModel: entry.name)
      var metadataLease: NativeMemoryLease? = try governor.reserveModelMemory(
        NativeMemoryEstimate(scratchBytes: DiffusionLoRAsV153.metadataScratchBytes), job: UUID().uuidString)
      defer { metadataLease = nil }
      let directory = entry.location.appendingPathComponent(family == .stableDiffusion ? "unet" : "transformer").standardizedFileURL
      let denoiserFiles = inspection.weightFiles.filter { $0.deletingLastPathComponent().standardizedFileURL.path == directory.path }
      let retainedMetadataLease = metadataLease
      largestFloat32WeightBytes = try await Task.detached(priority: .userInitiated) {
        defer { withExtendedLifetime(retainedMetadataLease) {} }
        return try DiffusionLoRAsV153.largestFloat32WeightBytes(in: denoiserFiles)
      }.valueCancellingOnCancel()
      metadataLease = nil
    }
    try Task.checkCancellation()
    guard configuredImageModel() == id, ImageModelFiles.identity(files) == identity else {
      throw CoreFailure(code: "provider_changed", message: "The chosen image model or adapter files changed before loading. Retry.")
    }
    let plan = ImageMemoryPolicy.plan(family: family, weightsBytes: inspection.weightsBytes, width: 0, height: 0,
      adapterBytes: loras.reduce(0) { $0 + $1.bytes }, largestFloat32WeightBytes: largestFloat32WeightBytes)
    let (required, overflow) = plan.residentBytes.addingReportingOverflow(plan.loadingBytes)
    guard !overflow else { throw CoreFailure(code: "resource_pressure", message: "The image LoRA loading estimate exceeds the memory budget.") }
    try await admit(bytes: required, imageModel: entry.name)
    let resident = try governor.reserveModelMemory(
      NativeMemoryEstimate(weightsBytes: inspection.weightsBytes, overheadBytes: ImageMemoryPolicy.overheadBytes), job: UUID().uuidString)
    let transient = try governor.reserveModelMemory(NativeMemoryEstimate(scratchBytes: plan.loadingBytes), job: UUID().uuidString)
    await host.setLoadingModel(id)
    let started = Date()
    let loader = self.loader, location = entry.location
    let mlxPoolLease = EngineMLXMemoryPool.shared.acquire()
    defer { withExtendedLifetime(mlxPoolLease) {} }
    do {
      let pipeline = try await Task.detached(priority: .userInitiated) {
        defer { withExtendedLifetime(mlxPoolLease) {} }
        return UncheckedPipeline(try await loader(location, family, loras))
      }.valueCancellingOnCancel().pipeline
      try Task.checkCancellation()
      try await host.admitModelSignature(entry)
      withExtendedLifetime(transient) {}
      guard ImageModelFiles.identity(files) == identity else {
        throw CoreFailure(code: "provider_changed", message: "The image model's files changed while it loaded. Retry.")
      }
      // The same buffer-cache bound as chat models: without it MLX keeps every freed buffer of a
      // generation (measured: 15 GB after one 512×512 Stable Diffusion image).
      let seconds = Date().timeIntervalSince(started)
      let next = LoadedImagePipeline(id: id, pipeline: pipeline, lease: resident, identity: identity, variant: variant,
        files: files, loadSeconds: seconds, mlxPoolLease: mlxPoolLease)
      loaded = next
      try? FileHandle.standardError.write(contentsOf: Data(String(format: "[orvlet-engine] loaded image model %@ in %.2f s\n", id, seconds).utf8))
      await host.setLoadingModel(nil)
      return next
    } catch {
      await host.setLoadingModel(nil)
      Stream.gpu.synchronize()
      EngineMLXMemoryPool.shared.clearIfUnused()
      throw error
    }
  }

  /// Explains a refusal before the governor would refuse it, naming a loaded chat model.
  private func admit(bytes: UInt64, imageModel: String) async throws {
    let status = governor.memoryStatus()
    if let failure = ImageMemoryPolicy.refusal(
      requiredBytes: bytes, availableBytes: status?.availableBytes ?? 0, budgetBytes: governor.budget.usableBytes,
      chatModel: await host.loadedChatModel(), criticalPressure: governor.systemConditions.memoryPressure >= 2,
      imageModel: imageModel) {
      throw failure
    }
  }

  private func scheduleIdleRelease() {
    idleTask?.cancel()
    let seconds = options.idleUnloadSeconds
    guard seconds > 0, loaded != nil else { idleTask = nil; return }
    idleTask = Task { [weak self] in
      try? await Task.sleep(for: .seconds(seconds))
      guard !Task.isCancelled else { return }
      await self?.releaseIfIdle()
    }
  }

  private func releaseIfIdle() async {
    guard loaded != nil, (try? await host.beginImageTurn()) != nil else { return }
    drop(reason: "idle for \(options.idleUnloadSeconds) s")
    await host.endImageTurn(counted: false)
    await host.publishStatus()
  }
}

/// Carries a non-Sendable ControlNet out of the detached task that built it.
private struct UncheckedControlNet: @unchecked Sendable {
  let network: StableDiffusionControlNet
  init(_ network: StableDiffusionControlNet) { self.network = network }
}

/// The ControlNet runtime of one request, handed to the detached generation task.
private struct UncheckedControlRuntime: @unchecked Sendable {
  let loaded: LoadedControlNet
  let runtime: ImageControlRuntime
}

/// Carries a non-Sendable pipeline out of the detached task that built it.
private struct UncheckedPipeline: @unchecked Sendable {
  let pipeline: any ImagePipeline
  init(_ pipeline: any ImagePipeline) { self.pipeline = pipeline }
}

extension Task where Failure == Error {
  /// Awaits the task, cancelling it when the awaiting task is cancelled (a client hung up).
  func valueCancellingOnCancel() async throws -> Success {
    try await withTaskCancellationHandler { try await value } onCancel: { cancel() }
  }
}


/// Lets a denoising step hand the engine turn to an already-waiting request (row 2648). The image
/// pipeline runs on a detached thread and reports each step synchronously, so the hand-off hops to
/// the model host on a Task and parks this thread until the media turn is taken back.
final class ImageTurnYield: @unchecked Sendable {
  private let host: EngineModelHost

  init(host: EngineModelHost) { self.host = host }

  func yieldToWaitingRequest() {
    let done = DispatchSemaphore(value: 0)
    Task {
      await host.yieldMediaTurnToWaitingRequest()
      done.signal()
    }
    done.wait()
  }
}

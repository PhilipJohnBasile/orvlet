// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLMCommon
import MLXNN

// The DFlash 2 draft model (specs/dflash2-speculation.md), following Splash
// (github.com/incoai/splash @ f91c91e21dda483f8c59a248a444d0989a560d31): runtime/model/DFlashDraft.cpp,
// runtime/model/DraftCheckpoint.cpp and runtime/metal/kernels/decode/draft.metal.

/// The target dimensions a DFlash 2 draft must match.
struct NativeDFlashTargetShape: Equatable, Sendable {
  let hiddenSize: Int
  let layers: Int
  let vocabularySize: Int
  /// Residual streams per tapped target layer (`1` for standard targets; `4` for Raon_mHC `raon1_mini`).
  let streamsPerLayer: Int

  init(hiddenSize: Int, layers: Int, vocabularySize: Int, streamsPerLayer: Int = 1) {
    self.hiddenSize = hiddenSize
    self.layers = layers
    self.vocabularySize = vocabularySize
    self.streamsPerLayer = streamsPerLayer
  }
}

/// A DFlash 2 draft's `config.json`, validated strictly. Anything this runtime does not implement
/// exactly is refused rather than approximated.
struct NativeDFlashDraftConfiguration: Equatable, Sendable {
  static let architecture = "DFlash2DraftModel"
  /// Splash's convolution: two stages (before and after each sublayer), two taps (a row and the row before).
  static let convolutionStages = 2, convolutionTaps = 2

  let layers, hiddenSize, attentionHeads, kvHeads, headDim, intermediateSize, vocabularySize: Int
  let rmsNormEps: Float
  let ropeTheta: Float
  /// The draft layers' context window; nil for a full-attention draft (Nanbeige's released package),
  /// which keeps every committed row instead of the last `slidingWindow - 1`.
  let slidingWindow: Int?
  /// Query rows of a block: the anchor and `blockSize - 1` proposals.
  let blockSize: Int
  let convGroupSize, maskTokenID, selectorRank, selectorTopK: Int
  let targetLayerIDs: [Int]
  let targetLayers: Int
  /// Residual streams concatenated per tapped target layer (`1` for single-stream targets; `4` for
  /// Raon-1 Mini's 4-stream Raon_mHC, producing `5 × 4 × 2,560 = 51,200`-width taps).
  var targetStreamsPerLayer: Int = 1
  /// MLX affine quantization of every projection, or nil for a floating-point checkpoint.
  var quantization: Quantization? = nil

  struct Quantization: Equatable, Sendable {
    static let supportedBits = [4, 8], supportedGroupSizes = [32, 64, 128]
    let groupSize: Int
    let bits: Int
  }

  var proposals: Int { blockSize - 1 }
  var dynamicSize: Int { Self.convolutionStages * Self.convolutionTaps * hiddenSize / convGroupSize }
  var featureWidth: Int { targetLayerIDs.count * targetStreamsPerLayer * hiddenSize }

  /// Strict maximum byte size when reading a DFlash 2 `config.json`.
  static let maximumConfigBytes = 256 * 1024

  enum BoundedRegularFileResult: Equatable, Sendable {
    case found(Data)
    case missing
    case rejected(String)
  }

  /// Whether `subdirectory` is a safe relative path without leading slash, backslashes, NUL bytes,
  /// empty components, or `.` / `..` traversal components.
  static func isSafeRelativeSubdirectory(_ subdirectory: String) -> Bool {
    guard !subdirectory.isEmpty,
      !subdirectory.hasPrefix("/"),
      !subdirectory.contains("\\"),
      !subdirectory.contains("\0")
    else { return false }
    let parts = subdirectory.split(separator: "/", omittingEmptySubsequences: false)
    return !parts.isEmpty && parts.allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." }
  }

  /// Whether `name` is a safe single filename component.
  static func isSafeFileName(_ name: String) -> Bool {
    !name.isEmpty && name != "." && name != ".."
      && !name.contains("/") && !name.contains("\\") && !name.contains("\0")
  }

  private static func fdPath(_ fd: Int32) -> String? {
    var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    guard fcntl(fd, F_GETPATH, &buffer) == 0 else { return nil }
    return buffer.withUnsafeBufferPointer { ptr in
      ptr.baseAddress.map { String(cString: $0) }
    }
  }

  private static func pathPrefix(_ path: String) -> String {
    path.hasSuffix("/") ? path : path + "/"
  }

  /// Opens `<modelDirectory>/<subdirectory>` anchored at `modelDirectory`, walking every
  /// component with `O_NOFOLLOW` and verifying realpath containment. Caller owns the returned fd.
  static func openContainedSubdirectory(
    in modelDirectory: URL,
    subdirectory: String = "dflash2"
  ) -> (fd: Int32, directory: URL)? {
    guard isSafeRelativeSubdirectory(subdirectory) else { return nil }
    let root = modelDirectory.standardizedFileURL.resolvingSymlinksInPath()
    var currentFD = Darwin.open(root.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
    guard currentFD >= 0 else { return nil }
    guard let rootRealPath = fdPath(currentFD) else {
      Darwin.close(currentFD)
      return nil
    }
    let parts = subdirectory.split(separator: "/").map(String.init)
    for part in parts {
      let nextFD = Darwin.openat(currentFD, part, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
      Darwin.close(currentFD)
      guard nextFD >= 0 else { return nil }
      currentFD = nextFD
    }
    guard let candidateRealPath = fdPath(currentFD),
      candidateRealPath.hasPrefix(pathPrefix(rootRealPath))
    else {
      Darwin.close(currentFD)
      return nil
    }
    let candidate = URL(fileURLWithPath: candidateRealPath, isDirectory: true).standardizedFileURL
    guard candidate.path.hasPrefix(pathPrefix(root.path)) else {
      Darwin.close(currentFD)
      return nil
    }
    return (currentFD, candidate)
  }

  /// Reads a regular file `fileName` inside an already-opened directory descriptor `directoryFD`
  /// without following symlinks (`O_NOFOLLOW | O_NONBLOCK`), verifying `S_IFREG`, realpath
  /// containment inside `directory`, and an exact byte cap `maxBytes`.
  static func readBoundedRegularFile(
    named fileName: String,
    in directoryFD: Int32,
    directory: URL,
    maxBytes: Int
  ) -> BoundedRegularFileResult {
    guard isSafeFileName(fileName), maxBytes >= 0 else {
      return .rejected("Unsafe filename or invalid byte bound for \(fileName).")
    }
    guard let dirRealPath = fdPath(directoryFD) else {
      return .rejected("Unable to verify directory containment for \(fileName).")
    }
    let fd = Darwin.openat(directoryFD, fileName, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
    if fd < 0 {
      let err = errno
      if err == ENOENT { return .missing }
      if err == ELOOP { return .rejected("\(fileName) must be a regular file, not a symbolic link.") }
      return .rejected("\(fileName) cannot be opened safely.")
    }
    defer { Darwin.close(fd) }

    var st = stat()
    guard fstat(fd, &st) == 0 else {
      return .rejected("\(fileName) metadata could not be inspected.")
    }
    guard (st.st_mode & S_IFMT) == S_IFREG else {
      return .rejected("\(fileName) must be a regular file.")
    }
    guard st.st_size >= 0, UInt64(st.st_size) <= UInt64(maxBytes) else {
      return .rejected("\(fileName) exceeds maximum size of \(maxBytes) bytes.")
    }
    guard let fileRealPath = fdPath(fd),
      fileRealPath.hasPrefix(pathPrefix(dirRealPath))
    else {
      return .rejected("\(fileName) escapes its validated directory.")
    }
    let expectedPrefix = pathPrefix(directory.standardizedFileURL.resolvingSymlinksInPath().path)
    let resolvedChild = directory.appendingPathComponent(fileName).standardizedFileURL.resolvingSymlinksInPath().path
    guard resolvedChild.hasPrefix(expectedPrefix) else {
      return .rejected("\(fileName) escapes its validated directory.")
    }

    var data = Data()
    data.reserveCapacity(min(Int(st.st_size), maxBytes))
    var chunk = [UInt8](repeating: 0, count: 16 * 1024)
    while true {
      let remaining = (maxBytes + 1) - data.count
      let toRead = min(chunk.count, remaining)
      let count = chunk.withUnsafeMutableBytes { buf in
        Darwin.read(fd, buf.baseAddress, toRead)
      }
      if count < 0 {
        if errno == EINTR { continue }
        return .rejected("\(fileName) could not be read.")
      }
      if count == 0 { break }
      data.append(contentsOf: chunk[0 ..< count])
      if data.count > maxBytes {
        return .rejected("\(fileName) exceeds maximum size of \(maxBytes) bytes.")
      }
    }
    return .found(data)
  }

  /// Whether a model directory holds a DFlash 2 draft package (it must never load as an ordinary model).
  /// Preserves symlink resolution for top-level library/cache folders while bounding `config.json` reads.
  static func isPackage(_ directory: URL) -> Bool {
    let configURL = directory.appendingPathComponent("config.json")
    guard let handle = try? FileHandle(forReadingFrom: configURL) else { return false }
    defer { try? handle.close() }
    guard let data = try? handle.read(upToCount: maximumConfigBytes + 1),
      data.count <= maximumConfigBytes,
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return false }
    return isDFlash(object)
  }

  /// Discovers a nested `<model_dir>/<subdirectory>/` DFlash 2 draft package (by default
  /// `<model_dir>/dflash2/`) safely within `modelDirectory` without mapping any weights,
  /// rejecting symlinks, directory escapes, non-regular files, and oversized `config.json` files.
  static func discoverNestedPackage(in modelDirectory: URL, subdirectory: String = "dflash2") -> URL? {
    guard let opened = openContainedSubdirectory(in: modelDirectory, subdirectory: subdirectory) else {
      return nil
    }
    defer { Darwin.close(opened.fd) }
    guard case .found(let data) = readBoundedRegularFile(
      named: "config.json",
      in: opened.fd,
      directory: opened.directory,
      maxBytes: maximumConfigBytes
    ),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      (object["architectures"] as? [String])?.contains(architecture) == true,
      object["dflash_config"] is [String: Any]
    else {
      return nil
    }
    return opened.directory
  }

  static func isDFlash(_ object: [String: Any]) -> Bool {
    (object["architectures"] as? [String])?.contains(where: { $0.lowercased().contains("dflash") }) == true
      || object["dflash_config"] != nil
  }

  static func parse(_ data: Data, target: NativeDFlashTargetShape) throws -> Self {
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw refusal("config.json is not a JSON object")
    }
    guard (object["architectures"] as? [String]) == [architecture] else {
      throw refusal("architectures must be [\"\(architecture)\"]; DFlash 1 and other draft formats are not supported")
    }
    guard object["model_type"] as? String == "qwen3" else { throw refusal("model_type must be qwen3") }
    guard let dflash = object["dflash_config"] as? [String: Any] else { throw refusal("dflash_config is missing") }
    func int(_ source: [String: Any], _ key: String) throws -> Int {
      guard let value = source[key] as? NSNumber, CFNumberIsFloatType(value) == false else { throw refusal("\(key) is missing or not an integer") }
      return value.intValue
    }
    func number(_ source: [String: Any], _ key: String) throws -> Float {
      guard let value = source[key] as? NSNumber else { throw refusal("\(key) is missing") }
      return value.floatValue
    }
    let layers = try int(object, "num_hidden_layers"), hidden = try int(object, "hidden_size")
    let heads = try int(object, "num_attention_heads"), kvHeads = try int(object, "num_key_value_heads")
    let headDim = try int(object, "head_dim"), intermediate = try int(object, "intermediate_size")
    let vocabulary = try int(object, "vocab_size")
    let targetLayers = try int(object, "num_target_layers")
    let trained = try int(dflash, "block_size"), kernel = try int(dflash, "conv_kernel_size")
    // Row 2166 (measurement only): `ORVLET_DFLASH_BLOCK_OVERRIDE=<2...16>` runs the drafter on a wider block than it was trained for
    // (more mask rows after the anchor). The weights are unchanged; the released packages are trained at 8.
    let block = ProcessInfo.processInfo.environment["ORVLET_DFLASH_BLOCK_OVERRIDE"].flatMap(Int.init).flatMap { (2 ... 16).contains($0) ? $0 : nil } ?? trained
    let group = try int(dflash, "conv_group_size"), mask = try int(dflash, "mask_token_id")
    let rank = try int(dflash, "selector_rank"), topK = try int(dflash, "selector_top_k")
    guard let ids = (dflash["target_layer_ids"] as? [NSNumber])?.map(\.intValue), !ids.isEmpty else {
      throw refusal("target_layer_ids is missing")
    }
    // Newer package fields with a non-default value describe a draft whose output scaling or
    // convolution tap order this runtime does not implement; refuse rather than run it as if default.
    if let multiplier = (dflash["output_multiplier"] as? NSNumber)?.floatValue, multiplier != 1 {
      throw refusal("output_multiplier \(multiplier) is not supported")
    }
    if let shift = (dflash["tap_shift"] as? NSNumber)?.intValue, shift != 0 {
      throw refusal("tap_shift \(shift) is not supported")
    }
    let rope = object["rope_parameters"] as? [String: Any]
    guard object["rope_scaling"] == nil || object["rope_scaling"] is NSNull,
      (rope?["rope_type"] as? String ?? "default") == "default" else { throw refusal("only default RoPE is supported") }
    let theta = try number(rope ?? object, "rope_theta")
    guard theta.isFinite, theta > 1 else { throw refusal("rope_theta must be finite and greater than 1") }
    let eps = try number(object, "rms_norm_eps")

    guard object["is_causal"] as? Bool == false else { throw refusal("is_causal must be false (block attention is bidirectional)") }
    guard object["attention_bias"] as? Bool ?? false == false else { throw refusal("attention_bias is not supported") }
    guard object["hidden_act"] as? String ?? "silu" == "silu" else { throw refusal("hidden_act must be silu") }
    guard object["tie_word_embeddings"] as? Bool ?? false == false else { throw refusal("the draft must share the target's head, not tie its own") }
    // Released DFlash 2 drafts are sliding_attention (Qwen-family and Raon-1 Mini packages) or full_attention
    // (kapitsaprime/Nanbeige4.3-33B-DFlash2, which declares no window). A checkpoint may not mix the
    // two: the context rule would then differ per layer and the mask below would silently pick one.
    guard let types = object["layer_types"] as? [String], types.count == layers, let layerKind = types.first,
      ["sliding_attention", "full_attention"].contains(layerKind),
      types.allSatisfy({ $0 == layerKind })
    else { throw refusal("every draft layer must be the same kind: sliding_attention or full_attention") }
    func optionalInt(_ source: [String: Any], _ key: String) throws -> Int? {
      guard let raw = source[key], !(raw is NSNull) else { return nil }
      guard let value = raw as? NSNumber, CFNumberIsFloatType(value) == false,
        CFGetTypeID(value) != CFBooleanGetTypeID() else {
        throw refusal("\(key) must be an integer")
      }
      return value.intValue
    }
    let window: Int?
    if layerKind == "full_attention" {
      guard object["use_sliding_window"] as? Bool ?? false == false,
        dflash["use_swa"] as? Bool ?? false == false else {
        throw refusal("full_attention draft layers must not enable sliding window attention")
      }
      guard (object["sliding_window"] == nil || object["sliding_window"] is NSNull),
        (dflash["swa_window_size"] == nil || dflash["swa_window_size"] is NSNull) else {
        throw refusal("full_attention draft layers must not declare a sliding_window or swa_window_size")
      }
      window = nil
    } else {
      guard object["use_sliding_window"] as? Bool ?? true,
        dflash["use_swa"] as? Bool ?? true else {
        throw refusal("sliding_attention draft layers must enable sliding window attention")
      }
      let topWindow = try optionalInt(object, "sliding_window")
      let swaWindow = try optionalInt(dflash, "swa_window_size")
      if let topWindow, let swaWindow, topWindow != swaWindow {
        throw refusal("sliding_window \(topWindow) disagrees with dflash_config.swa_window_size \(swaWindow)")
      }
      guard let resolvedWindow = topWindow ?? swaWindow else {
        throw refusal("sliding_window is missing or not an integer")
      }
      window = resolvedWindow
    }
    guard (2 ... 16).contains(block) else { throw refusal("block_size must be from 2 to 16") }
    guard kernel == convolutionTaps else { throw refusal("conv_kernel_size must be 2") }
    guard layers > 0, heads > 0, kvHeads > 0, heads % kvHeads == 0, headDim > 0, headDim % 2 == 0, intermediate > 0 else {
      throw refusal("the attention or MLP dimensions are invalid")
    }
    guard group > 0, hidden % group == 0 else { throw refusal("conv_group_size must divide hidden_size") }
    guard (1 ... 64).contains(topK), topK <= vocabulary, rank > 0 else { throw refusal("selector_top_k or selector_rank is invalid") }
    if let window, window <= block { throw refusal("sliding_window must exceed block_size") }
    guard hidden == target.hiddenSize else { throw refusal("hidden_size \(hidden) differs from the target's \(target.hiddenSize)") }
    guard vocabulary == target.vocabularySize else { throw refusal("vocab_size \(vocabulary) differs from the target's \(target.vocabularySize)") }
    guard targetLayers == target.layers else { throw refusal("num_target_layers \(targetLayers) differs from the target's \(target.layers)") }
    guard target.streamsPerLayer >= 1 else { throw refusal("target streamsPerLayer must be positive") }
    let streamsPerLayer = try optionalInt(dflash, "target_streams_per_layer") ?? 1
    guard streamsPerLayer >= 1, streamsPerLayer == target.streamsPerLayer else {
      throw refusal("target_streams_per_layer \(streamsPerLayer) differs from the target's \(target.streamsPerLayer)")
    }
    if let embeddingSize = try optionalInt(dflash, "target_embedding_size"), embeddingSize != target.hiddenSize {
      throw refusal("target_embedding_size \(embeddingSize) differs from the target's \(target.hiddenSize)")
    }
    let expectedFeatureWidth = ids.count * streamsPerLayer * hidden
    if let declaredFeatureWidth = try optionalInt(dflash, "target_feature_size"),
      declaredFeatureWidth != expectedFeatureWidth {
      throw refusal("target_feature_size \(declaredFeatureWidth) differs from expected \(expectedFeatureWidth)")
    }
    guard (0 ..< vocabulary).contains(mask) else { throw refusal("mask_token_id is outside the vocabulary") }
    let quantization = try parseQuantization(object)
    // A layer's output is captured at the next layer's input norm, so the last layer cannot be named.
    guard zip(ids, ids.dropFirst()).allSatisfy({ $0 < $1 }), ids.allSatisfy({ (0 ..< (targetLayers - 1)).contains($0) }) else {
      throw refusal("target_layer_ids must increase and name layers before the target's last")
    }
    let parsed = Self(layers: layers, hiddenSize: hidden, attentionHeads: heads, kvHeads: kvHeads, headDim: headDim,
      intermediateSize: intermediate, vocabularySize: vocabulary, rmsNormEps: eps, ropeTheta: theta,
      slidingWindow: window, blockSize: block, convGroupSize: group, maskTokenID: mask, selectorRank: rank,
      selectorTopK: topK, targetLayerIDs: ids, targetLayers: targetLayers,
      targetStreamsPerLayer: streamsPerLayer, quantization: quantization)
    if let quantization, let name = parsed.projections.first(where: { $0.value.inputs % quantization.groupSize != 0 })?.key {
      throw refusal("quantization group_size \(quantization.groupSize) does not divide the input width of \(name)")
    }
    return parsed
  }

  /// MLX's `quantization` (and its `quantization_config` copy): one uniform affine setting. Per-layer
  /// overrides, other modes and other widths are refused rather than guessed.
  static func parseQuantization(_ object: [String: Any]) throws -> Quantization? {
    func read(_ key: String) throws -> Quantization? {
      guard let value = object[key], !(value is NSNull) else { return nil }
      guard let settings = value as? [String: Any] else { throw refusal("\(key) must be an object") }
      if let extra = Set(settings.keys).subtracting(["group_size", "bits", "mode"]).sorted().first {
        throw refusal("\(key) has the unsupported entry \(extra); only uniform affine quantization is supported")
      }
      guard (settings["mode"] as? String ?? "affine") == "affine" else { throw refusal("\(key) mode must be affine") }
      guard let group = settings["group_size"] as? NSNumber, !CFNumberIsFloatType(group),
        let bits = settings["bits"] as? NSNumber, !CFNumberIsFloatType(bits) else {
        throw refusal("\(key) group_size and bits must be integers")
      }
      guard Quantization.supportedBits.contains(bits.intValue) else { throw refusal("\(key) bits must be 4 or 8") }
      guard Quantization.supportedGroupSizes.contains(group.intValue) else {
        throw refusal("\(key) group_size must be 32, 64 or 128")
      }
      return Quantization(groupSize: group.intValue, bits: bits.intValue)
    }
    let primary = try read("quantization"), copy = try read("quantization_config")
    if let primary, let copy, primary != copy { throw refusal("quantization and quantization_config disagree") }
    return primary ?? copy
  }

  static func refusal(_ reason: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: "This DFlash 2 draft package is not supported: \(reason).")
  }

  /// The projections (Splash quantizes exactly these), by module name: output and input widths.
  var projections: [String: (outputs: Int, inputs: Int)] {
    var result: [String: (outputs: Int, inputs: Int)] = [:]
    let h = hiddenSize, q = attentionHeads * headDim, kv = kvHeads * headDim
    for layer in 0 ..< layers {
      let prefix = "layers.\(layer)."
      for conv in ["attention_conv", "mlp_conv"] { result[prefix + conv + ".kernel_projection"] = (dynamicSize, h) }
      result[prefix + "self_attn.q_proj"] = (q, h)
      result[prefix + "self_attn.k_proj"] = (kv, h)
      result[prefix + "self_attn.v_proj"] = (kv, h)
      result[prefix + "self_attn.o_proj"] = (h, q)
      result[prefix + "mlp.gate_proj"] = (intermediateSize, h)
      result[prefix + "mlp.up_proj"] = (intermediateSize, h)
      result[prefix + "mlp.down_proj"] = (h, intermediateSize)
    }
    result["fc"] = (h, featureWidth)
    result["candidate_selector.hidden_projection"] = (selectorRank, h)
    return result
  }

  /// Every tensor of a DFlash 2 checkpoint (Splash DraftCheckpoint.cpp names) and its exact shape. A
  /// quantized projection stores MLX's packed `weight` and per-group `scales` and `biases`.
  var expectedShapes: [String: [Int]] {
    var shapes: [String: [Int]] = [:]
    let h = hiddenSize
    for layer in 0 ..< layers {
      let prefix = "layers.\(layer)."
      shapes[prefix + "input_layernorm.weight"] = [h]
      shapes[prefix + "post_attention_layernorm.weight"] = [h]
      for conv in ["attention_conv", "mlp_conv"] {
        shapes[prefix + conv + ".base_kernel"] = [Self.convolutionStages, Self.convolutionTaps, h]
      }
      shapes[prefix + "self_attn.q_norm.weight"] = [headDim]
      shapes[prefix + "self_attn.k_norm.weight"] = [headDim]
    }
    shapes["hidden_norm.weight"] = [h]
    shapes["norm.weight"] = [h]
    shapes["candidate_selector.predecessor_codebook"] = [vocabularySize, selectorRank]
    shapes["candidate_selector.successor_codebook"] = [vocabularySize, selectorRank]
    for (name, size) in projections {
      if let quantization {
        shapes[name + ".weight"] = [size.outputs, size.inputs * quantization.bits / 32]
        shapes[name + ".scales"] = [size.outputs, size.inputs / quantization.groupSize]
        shapes[name + ".biases"] = [size.outputs, size.inputs / quantization.groupSize]
      } else {
        shapes[name + ".weight"] = [size.outputs, size.inputs]
      }
    }
    return shapes
  }
}

/// A DFlash 2 checkpoint's tensors, checked against the configuration: the exact name set, shapes and
/// storage (floating point, or MLX affine `uint32` planes with floating-point scales and biases when the
/// configuration declares quantization). Renamed or partially quantized checkpoints are refused.
/// Projections are built once as MLXNN `Linear`/`QuantizedLinear`, with Splash's fusions: q/k/v as one
/// projection (`DraftCheckpoint.cpp`) and, here also, gate/up as one.
struct NativeDFlashDraftWeights: @unchecked Sendable {
  struct Layer {
    /// q, k and v rows in order; `kv` is a row view of the same storage for context commits.
    let qkv, kv, output, gateUp, down, attentionDynamic, mlpDynamic: Linear
  }

  let configuration: NativeDFlashDraftConfiguration
  /// The tensors that are not projections (norms, base kernels, codebooks).
  let arrays: [String: MLXArray]
  let layers: [Layer]
  let fc, selector: Linear

  static func validateRaw(_ arrays: [String: MLXArray], configuration: NativeDFlashDraftConfiguration) throws {
    let expected = configuration.expectedShapes
    if let unknown = Set(arrays.keys).subtracting(expected.keys).sorted().first {
      throw NativeDFlashDraftConfiguration.refusal("unexpected tensor \(unknown)")
    }
    let projections = configuration.projections
    for (name, shape) in expected.sorted(by: { $0.key < $1.key }) {
      guard let array = arrays[name] else { throw NativeDFlashDraftConfiguration.refusal("missing tensor \(name)") }
      guard array.shape == shape else {
        throw NativeDFlashDraftConfiguration.refusal("tensor \(name) has shape \(array.shape), expected \(shape)")
      }
      let packed = configuration.quantization != nil && name.hasSuffix(".weight")
        && projections[String(name.dropLast(".weight".count))] != nil
      if packed {
        guard array.dtype == .uint32 else {
          throw NativeDFlashDraftConfiguration.refusal("quantized tensor \(name) is not stored as uint32")
        }
      } else if ![.bfloat16, .float16, .float32].contains(array.dtype) {
        throw NativeDFlashDraftConfiguration.refusal("tensor \(name) is not stored as a floating-point tensor")
      }
    }
  }

  /// Every fused projection's `(outputs, inputs)` geometry as actually invoked by `NativeDFlashDraftRuntime`.
  static func fusedProjectionShapes(for configuration: NativeDFlashDraftConfiguration) -> [(outputs: Int, inputs: Int)] {
    let h = configuration.hiddenSize
    let q = configuration.attentionHeads * configuration.headDim
    let kv = configuration.kvHeads * configuration.headDim
    return [
      (q + 2 * kv, h),            // qkv
      (2 * kv, h),                // kv
      (h, q),                     // o_proj
      (2 * configuration.intermediateSize, h), // gateUp
      (h, configuration.intermediateSize),     // down_proj
      (configuration.dynamicSize, h),          // attention/mlp kernel_projection
      (h, configuration.featureWidth),         // fc
      (configuration.selectorRank, h),         // candidate_selector.hidden_projection
    ]
  }

  /// GPU-eligible on-load quantization for floating-point DFlash 2 checkpoints (default `af8g64`).
  /// Only enables when every fused projection satisfies `MLXRowExactQuantizedMatvec.supports`, so
  /// 8-row block passes read quantized weights once instead of falling back to per-row `qmv`.
  /// Defaults to 8-bit (`af8g64`) to preserve dynamic-convolution and selector hidden fidelity
  /// across multi-layer blocks; override with `ORVLET_DFLASH_DRAFT_QUANTIZE=4|8|off`.
  static func quantizeOnLoadSpec(
    for configuration: NativeDFlashDraftConfiguration,
    environment: [String: String] = ProcessInfo.processInfo.environment,
    deviceType: DeviceType = Device.defaultDevice().deviceType
  ) -> (bits: Int, groupSize: Int)? {
    guard configuration.quantization == nil, MLXRowExactQuantizedMatvec.enabled, deviceType == .gpu else { return nil }
    let raw = environment["ORVLET_DFLASH_DRAFT_QUANTIZE"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let bits: Int
    switch raw {
    case nil, "", "8": bits = 8
    case "4": bits = 4
    case "off", "0", "false": return nil
    default: return nil
    }
    let groupSize = 64
    guard configuration.projections.values.allSatisfy({ $0.inputs % groupSize == 0 }),
      fusedProjectionShapes(for: configuration).allSatisfy({
        MLXRowExactQuantizedMatvec.supports(inputWidth: $0.inputs, outputWidth: $0.outputs,
          groupSize: groupSize, bits: bits)
      }) else { return nil }
    return (bits, groupSize)
  }

  init(arrays: [String: MLXArray], configuration: NativeDFlashDraftConfiguration) throws {
    try Self.validateRaw(arrays, configuration: configuration)
    let projections = configuration.projections
    let rowExactMaxRows = Swift.max(configuration.blockSize, MLXRowExactQuantizedMatvec.maximumRows)
    func wrapQuantized(_ layer: QuantizedLinear) -> Linear {
      MLXRowExactQuantizedMatvec.enabled ? MLXRowExactQuantizedLinear(layer, maximumRows: rowExactMaxRows) : layer
    }
    func projection(_ names: [String]) -> Linear {
      func joined(_ suffix: String) -> MLXArray {
        names.count == 1 ? arrays[names[0] + suffix]! : concatenated(names.map { arrays[$0 + suffix]! }, axis: 0)
      }
      guard let quantization = configuration.quantization else { return Linear(weight: joined(".weight")) }
      return wrapQuantized(QuantizedLinear(weight: joined(".weight"), scales: joined(".scales"), biases: joined(".biases"),
        groupSize: quantization.groupSize, bits: quantization.bits))
    }
    let q = configuration.attentionHeads * configuration.headDim
    layers = (0 ..< configuration.layers).map { layer in
      let prefix = "layers.\(layer)."
      let qkv = projection(["q_proj", "k_proj", "v_proj"].map { prefix + "self_attn." + $0 })
      let kv: Linear
      if let quantized = qkv as? QuantizedLinear {
        kv = wrapQuantized(QuantizedLinear(weight: quantized.weight[q...], scales: quantized.scales[q...],
          biases: quantized.biases.map { $0[q...] }, groupSize: quantized.groupSize, bits: quantized.bits))
      } else {
        kv = Linear(weight: qkv.weight[q...])
      }
      return Layer(qkv: qkv, kv: kv, output: projection([prefix + "self_attn.o_proj"]),
        gateUp: projection([prefix + "mlp.gate_proj", prefix + "mlp.up_proj"]), down: projection([prefix + "mlp.down_proj"]),
        attentionDynamic: projection([prefix + "attention_conv.kernel_projection"]),
        mlpDynamic: projection([prefix + "mlp_conv.kernel_projection"]))
    }
    fc = projection(["fc"])
    selector = projection(["candidate_selector.hidden_projection"])
    self.configuration = configuration
    self.arrays = arrays.filter { name, _ in !projections.keys.contains { name.hasPrefix($0 + ".") } }
  }

  subscript(_ name: String) -> MLXArray { arrays[name]! }

  private var projectionArrays: [MLXArray] {
    (layers.flatMap { [$0.qkv, $0.output, $0.gateUp, $0.down, $0.attentionDynamic, $0.mlpDynamic] } + [fc, selector])
      .flatMap { layer in [layer.weight] + ((layer as? QuantizedLinear).map { [$0.scales] + ($0.biases.map { [$0] } ?? []) } ?? []) }
  }

  var bytes: Int { (Array(arrays.values) + projectionArrays).reduce(0) { $0 + $1.nbytes } }

  func evaluate() { eval(Array(arrays.values) + projectionArrays) }

  /// MLX's quantize-on-load conversion of a floating-point checkpoint: each projection becomes
  /// `quantized(weight)` planes; every other tensor is kept. Returns the arrays and configuration of the
  /// equivalent quantized package.
  static func quantizing(_ arrays: [String: MLXArray], configuration: NativeDFlashDraftConfiguration, bits: Int,
    groupSize: Int) throws -> (arrays: [String: MLXArray], configuration: NativeDFlashDraftConfiguration) {
    var quantizedConfiguration = configuration
    quantizedConfiguration.quantization = .init(groupSize: groupSize, bits: bits)
    guard configuration.quantization == nil,
      NativeDFlashDraftConfiguration.Quantization.supportedBits.contains(bits),
      NativeDFlashDraftConfiguration.Quantization.supportedGroupSizes.contains(groupSize),
      configuration.projections.values.allSatisfy({ $0.inputs % groupSize == 0 }) else {
      throw NativeDFlashDraftConfiguration.refusal("this checkpoint cannot be quantized to \(bits) bits with group size \(groupSize)")
    }
    var result = arrays
    for name in configuration.projections.keys {
      guard let weight = arrays[name + ".weight"] else { continue }
      let (packed, scales, biases) = MLX.quantized(weight, groupSize: groupSize, bits: bits, mode: .affine)
      result[name + ".weight"] = packed
      result[name + ".scales"] = scales
      result[name + ".biases"] = biases
    }
    return (result, quantizedConfiguration)
  }
}

/// Splash's fused draft kernels, ported to MLX custom Metal kernels.
enum NativeDFlashDraftKernels {
  /// Splash `draft_conv_phase` (runtime/metal/kernels/decode/draft.metal): one thread per element of
  /// the block computes both taps with their dynamic group value in fp32 and, when finishing, adds the
  /// residual; this replaces seven generic MLX operations per call.
  static let convolution = MLXFast.metalKernel(
    name: "orvlet_dflash2_draft_conv_v1",
    inputNames: ["input", "dynamic", "base", "residual"],
    outputNames: ["output"],
    source: """
      const uint element = thread_position_in_grid.x;
      if (element >= uint(Rows * Hidden)) { return; }
      const uint row = element / Hidden;
      const uint channel = element % Hidden;
      const uint group = channel / GroupSize;
      constexpr uint Groups = Hidden / GroupSize;
      constexpr uint Dynamic = 4 * Groups;
      float value = float(input[element])
        * (float(base[(Kind * 2) * Hidden + channel]) + float(dynamic[row * Dynamic + (Kind * 2) * Groups + group]));
      if (row > 0) {
        value += float(input[element - Hidden])
          * (float(base[(Kind * 2 + 1) * Hidden + channel]) + float(dynamic[row * Dynamic + (Kind * 2 + 1) * Groups + group]));
      }
      if (Kind == 1) { value += float(residual[element]); }
      output[element] = static_cast<T>(value);
      """)
}

/// One request's draft state: the per-layer context keys and values of the last `slidingWindow - 1`
/// verified positions (all a block can attend to), or every committed row for a full-attention
/// draft, computed only from committed target features.
final class NativeDFlashDraftRuntime: NativeDFlashDrafter {
  private let weights: NativeDFlashDraftWeights
  private let fusedKernels: Bool
  private var config: NativeDFlashDraftConfiguration { weights.configuration }
  private var keys: [MLXArray?]
  private var values: [MLXArray?]
  private var copyMatcher: NativeCoPyroSuffixMatcher?
  private(set) var copyStatistics: NativeCoPyroStatistics?
  private(set) var contextLength = 0
  var blockSize: Int { config.blockSize }
  /// Row 2978: a sliding-window draft can resume from the retained feature tail; a
  /// full-attention draft needs every row and never resumes.
  var reuseWindow: Int? { config.slidingWindow }
  func resumeContext(at position: Int) throws {
    guard contextLength == 0, keys.allSatisfy({ $0 == nil }), position >= 0 else {
      throw CoreFailure(code: "invalid_input", message: "DFlash 2 can resume only an empty draft context.")
    }
    contextLength = position
  }
  private static let fullAttentionCacheStep = 256
  /// Context rows currently retained (bounded by the sliding window, or all committed rows for a
  /// full-attention draft).
  var retainedContext: Int {
    guard let first = keys.first, let array = first else { return 0 }
    return config.slidingWindow == nil ? contextLength : array.dim(2)
  }

  /// `fusedKernels: false` runs the generic MLX reference convolution instead of the Metal kernel.
  init(weights: NativeDFlashDraftWeights, fusedKernels: Bool = true) {
    self.weights = weights
    self.fusedKernels = fusedKernels
    keys = Array(repeating: nil, count: weights.configuration.layers)
    values = Array(repeating: nil, count: weights.configuration.layers)
  }

  func configureCopyProposals(prompt: [Int], enabled: Bool) {
    guard enabled else { return }
    copyMatcher = NativeCoPyroSuffixMatcher(prompt: prompt)
    copyStatistics = NativeCoPyroStatistics()
  }

  func commit(_ features: MLXArray, tokens: [Int]) throws {
    let start = contextLength
    try commit(features)
    if let indexed = copyMatcher?.count {
      // The complete prompt was indexed before prefill, including any restored prefix.
      precondition(indexed >= start && tokens.count == contextLength - start)
      copyMatcher?.append(contentsOf: tokens.dropFirst(indexed - start))
    }
  }

  private var dtype: DType { weights["norm.weight"].dtype }

  private func norm(_ x: MLXArray, _ name: String) -> MLXArray {
    MLXFast.rmsNorm(x, weight: weights[name], eps: config.rmsNormEps)
  }

  private func rope(_ x: MLXArray, offset: Int) -> MLXArray {
    // Draft queries and keys always retain RoPE (e.g. theta = 10_000_000 for KRAFTON/Raon-1-mini-dflash2),
    // even when the paired target uses NoPE.
    MLXFast.RoPE(x, dimensions: config.headDim, traditional: false, base: config.ropeTheta, scale: 1, offset: offset)
  }

  /// Flattens captured target taps into `[tokens, featureWidth]` in layer order then stream order:
  /// - 1-stream targets: each tap has shape `[1, tokens, hidden]`.
  /// - Multi-stream targets (e.g. Raon_mHC 4 streams): each tap has shape `[1, tokens, streams, hidden]`,
  ///   flattened per layer to `[1, tokens, streams * hidden]` before layer concatenation (`5 × 4 × 2,560 = 51,200`).
  static func packTargetFeatures(_ captured: [MLXArray], streamsPerLayer: Int, tokenCount: Int) throws -> MLXArray {
    guard !captured.isEmpty, streamsPerLayer >= 1 else {
      throw CoreFailure(code: "provider_failure", message: "The DFlash 2 target did not expose the draft's hidden states.")
    }
    if streamsPerLayer == 1 {
      guard captured.allSatisfy({ $0.ndim == 3 && $0.dim(0) == 1 && $0.dim(1) == tokenCount }) else {
        throw CoreFailure(code: "provider_failure", message: "The DFlash 2 target did not expose the draft's hidden states.")
      }
      return concatenated(captured, axis: -1)[0]
    }
    guard let first = captured.first, first.ndim == 4,
      first.dim(0) == 1, first.dim(1) == tokenCount, first.dim(2) == streamsPerLayer,
      captured.allSatisfy({ $0.shape == first.shape }) else {
      throw CoreFailure(code: "provider_failure",
        message: "The DFlash 2 multi-stream target did not expose ordered \(streamsPerLayer)-stream hidden states.")
    }
    let hidden = first.dim(3)
    let perLayer = captured.map { $0.reshaped([1, tokenCount, streamsPerLayer * hidden]) }
    return concatenated(perLayer, axis: -1)[0]
  }

  func commit(_ features: MLXArray) throws {
    let rows = features.dim(0)
    guard features.ndim == 2, features.dim(1) == config.featureWidth else {
      throw CoreFailure(code: "provider_failure", message: "DFlash 2 target features have the wrong width.")
    }
    guard rows > 0 else { return }
    let context = norm(weights.fc(features.asType(dtype).reshaped(1, rows, config.featureWidth)), "hidden_norm.weight")
    let keep = config.slidingWindow.map { $0 - 1 }, kvWidth = config.kvHeads * config.headDim
    let n = contextLength
    var pending: [MLXArray] = []
    for layer in 0 ..< config.layers {
      let prefix = "layers.\(layer).self_attn."
      let kv = weights.layers[layer].kv(context)
      var k = kv[0..., 0..., ..<kvWidth].reshaped(1, rows, config.kvHeads, config.headDim)
      k = rope(norm(k, prefix + "k_norm.weight").transposed(0, 2, 1, 3), offset: n)
      let v = kv[0..., 0..., kvWidth...].reshaped(1, rows, config.kvHeads, config.headDim).transposed(0, 2, 1, 3)
      if let keep {
        var allKeys = keys[layer].map { concatenated([$0, k], axis: 2) } ?? k
        var allValues = values[layer].map { concatenated([$0, v], axis: 2) } ?? v
        let count = allKeys.dim(2)
        if count > keep {
          allKeys = allKeys[0..., 0..., (count - keep)...]
          allValues = allValues[0..., 0..., (count - keep)...]
        }
        keys[layer] = allKeys; values[layer] = allValues
        pending += [allKeys, allValues]
      } else {
        // Pre-allocate full-attention draft KV buffers in 256-row steps (leaving room for one
        // `blockSize` scratch tail) so neither `commit` nor `blockHidden` copies the prefix.
        let needed = n + rows + config.blockSize
        let currentCapacity = keys[layer]?.dim(2) ?? 0
        if currentCapacity < needed {
          let step = Self.fullAttentionCacheStep
          let nextCapacity = ((needed + step - 1) / step) * step
          let extra = nextCapacity - n
          let padK = MLXArray.zeros([1, config.kvHeads, extra, config.headDim], dtype: k.dtype)
          let padV = MLXArray.zeros([1, config.kvHeads, extra, config.headDim], dtype: v.dtype)
          if n > 0, let existingK = keys[layer], let existingV = values[layer] {
            keys[layer] = concatenated([existingK[0..., 0..., ..<n, 0...], padK], axis: 2)
            values[layer] = concatenated([existingV[0..., 0..., ..<n, 0...], padV], axis: 2)
          } else {
            keys[layer] = padK
            values[layer] = padV
          }
        }
        keys[layer]![0..., 0..., n ..< (n + rows), 0...] = k
        values[layer]![0..., 0..., n ..< (n + rows), 0...] = v
        pending += [keys[layer]!, values[layer]!]
      }
    }
    // Overlap context KV updates with CPU token delivery and next-round setup; MLX orders the
    // next `blockHidden` on the same stream automatically.
    asyncEval(pending)
    contextLength += rows
  }

  /// Splash's two-tap dynamic depthwise convolution (`draft_conv_phase`): kind 0 prepares a sublayer's
  /// input, kind 1 finishes its output and adds the residual. Row 0 (the anchor) has no predecessor.
  private func convolve(_ x: MLXArray, dynamic: MLXArray, base: String, kind: Int, residual: MLXArray? = nil) -> MLXArray {
    let rows = x.dim(1), hidden = config.hiddenSize
    if fusedKernels {
      return NativeDFlashDraftKernels.convolution([x, dynamic.asType(x.dtype), weights[base], residual ?? x],
        template: [("T", x.dtype), ("Rows", rows), ("Hidden", hidden), ("GroupSize", config.convGroupSize), ("Kind", kind)],
        grid: (rows * hidden, 1, 1), threadGroup: (Swift.min(256, rows * hidden), 1, 1),
        outputShapes: [x.shape], outputDTypes: [x.dtype])[0]
    }
    let groups = hidden / config.convGroupSize
    let taps = repeated(dynamic.reshaped(1, rows, NativeDFlashDraftConfiguration.convolutionStages,
      NativeDFlashDraftConfiguration.convolutionTaps, groups), count: config.convGroupSize, axis: -1)
    let kernel = weights[base]
    let current = kernel[kind, 0] + taps[0..., 0..., kind, 0]
    let previousTap = kernel[kind, 1] + taps[0..., 0..., kind, 1]
    let previous = concatenated([zeros([1, 1, hidden], dtype: x.dtype), x[0..., ..<(rows - 1)]], axis: 1)
    let value = x * current + previous * previousTap
    return residual.map { value + $0 } ?? value
  }

  /// The block's final hidden rows [1, blockSize, hidden]; never changes the committed context.
  func blockHidden(anchor: Int, target: NativeDFlashTarget, causalBlock: Bool = false,
    copyTokens: [Int] = []) -> MLXArray {
    let rows = config.blockSize, n = contextLength, window = config.slidingWindow
    let q = config.attentionHeads * config.headDim, kvWidth = config.kvHeads * config.headDim
    let ids = NativeCoPyroSuffixMatcher.block(anchor: anchor, proposals: copyTokens, size: rows, mask: config.maskTokenID)
    var h = target.embed(MLXArray(ids.map(Int32.init), [1, rows])).asType(dtype)
    let retained = retainedContext
    // Query row r (position n + r) sees context positions >= n + r - (window - 1) and the whole block.
    // A full-attention draft (or a sliding-window draft before its window wraps) sees every key, so
    // `.none` runs the unmasked SDPA kernel with zero mask tensor allocation.
    let maskMode: MLXFast.ScaledDotProductAttentionMaskMode
    if causalBlock {
      // Temporary row-2156 diagnostic: a triangular block mask (row r sees context and block rows through r).
      let columns = MLXArray(Array(0 ..< (retained + rows)).map(Int32.init)).reshaped(1, retained + rows)
      let rowIndex = MLXArray(Array(0 ..< rows).map(Int32.init)).reshaped(rows, 1)
      maskMode = .array(columns .<= (MLXArray(Int32(retained)) + rowIndex))
    } else if let window, retained + rows > window {
      let columns = MLXArray(Array(0 ..< (retained + rows)).map(Int32.init)).reshaped(1, retained + rows)
      let rowIndex = MLXArray(Array(0 ..< rows).map(Int32.init)).reshaped(rows, 1)
      let blockStart = MLXArray(Int32(retained))
      let firstVisible = MLXArray(Int32(retained - (window - 1))) + rowIndex
      maskMode = .array(logicalOr(columns .>= blockStart, columns .>= firstVisible))
    } else {
      maskMode = .none
    }
    for layer in 0 ..< config.layers {
      let prefix = "layers.\(layer).", projections = weights.layers[layer]
      let normalized = norm(h, prefix + "input_layernorm.weight")
      let dynamic = projections.attentionDynamic(normalized)
      let prepared = convolve(normalized, dynamic: dynamic, base: prefix + "attention_conv.base_kernel", kind: 0)
      let qkv = projections.qkv(prepared)
      var queries = qkv[0..., 0..., ..<q].reshaped(1, rows, config.attentionHeads, config.headDim)
      var k = qkv[0..., 0..., q ..< (q + kvWidth)].reshaped(1, rows, config.kvHeads, config.headDim)
      let v = qkv[0..., 0..., (q + kvWidth)...].reshaped(1, rows, config.kvHeads, config.headDim).transposed(0, 2, 1, 3)
      queries = rope(norm(queries, prefix + "self_attn.q_norm.weight").transposed(0, 2, 1, 3), offset: n)
      k = rope(norm(k, prefix + "self_attn.k_norm.weight").transposed(0, 2, 1, 3), offset: n)
      let allKeys: MLXArray
      let allValues: MLXArray
      if window == nil, n > 0, keys[layer] != nil, values[layer] != nil {
        keys[layer]![0..., 0..., n ..< (n + rows), 0...] = k
        values[layer]![0..., 0..., n ..< (n + rows), 0...] = v
        allKeys = keys[layer]![0..., 0..., ..<(n + rows), 0...]
        allValues = values[layer]![0..., 0..., ..<(n + rows), 0...]
      } else {
        allKeys = keys[layer].map { concatenated([$0, k], axis: 2) } ?? k
        allValues = values[layer].map { concatenated([$0, v], axis: 2) } ?? v
      }
      let attended = MLXFast.scaledDotProductAttention(queries: queries, keys: allKeys, values: allValues,
        scale: 1 / Float(config.headDim).squareRoot(), mask: maskMode)
        .transposed(0, 2, 1, 3).reshaped(1, rows, q)
      h = convolve(projections.output(attended), dynamic: dynamic,
        base: prefix + "attention_conv.base_kernel", kind: 1, residual: h)
      let normalizedMLP = norm(h, prefix + "post_attention_layernorm.weight")
      let dynamicMLP = projections.mlpDynamic(normalizedMLP)
      let preparedMLP = convolve(normalizedMLP, dynamic: dynamicMLP, base: prefix + "mlp_conv.base_kernel", kind: 0)
      let gateUp = projections.gateUp(preparedMLP), intermediate = config.intermediateSize
      let mlp = projections.down(silu(gateUp[0..., 0..., ..<intermediate]) * gateUp[0..., 0..., intermediate...])
      h = convolve(mlp, dynamic: dynamicMLP, base: prefix + "mlp_conv.base_kernel", kind: 1, residual: h)
    }
    return norm(h, "norm.weight")
  }

  func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDFlashProposalScores {
    try propose(anchor: anchor, target: target, positions: config.blockSize - 1)
  }

  /// Scores the first `positions` proposals only: the head, the selector and the candidate tables
  /// run on those rows, so a shallow round skips the work of positions it will not verify. The
  /// block pass itself always covers the full trained block.
  func propose(anchor: Int, target: NativeDFlashTarget, positions requested: Int) throws -> NativeDFlashProposalScores {
    let positions = Swift.max(1, Swift.min(requested, config.blockSize - 1))
    var copyTokens: [Int] = []
    if let copyMatcher {
      let started = ContinuousClock.now
      copyTokens = copyMatcher.proposed(after: anchor, limit: config.blockSize - 1)
      copyStatistics?.record(proposals: copyTokens.count, duration: started.duration(to: .now))
    }
    let final = blockHidden(anchor: anchor, target: target, copyTokens: copyTokens)
    // Proposal position p reads query row p + 1 (Splash `draft_select_edges`); the anchor row's
    // logits are never read, so the head runs on the proposal rows only.
    let proposalHidden = final[0..., 1 ... positions]
    // BF16/FP16 -> FP32 is strictly order-preserving; partitioning in the head's native dtype avoids
    // widening the entire [positions, vocabulary] matrix, and only the `width` kept values are cast.
    let rawLogits = target.head(proposalHidden)[0]
    let selector = weights.selector(proposalHidden)[0].asType(.float32)
    let width = config.selectorTopK
    let top = argPartition(-rawLogits, kth: width - 1, axis: -1)[0..., ..<width]
    let topValues = takeAlong(rawLogits, top, axis: -1).asType(.float32)
    // Gather only the selected rows from the codebooks *before* casting to float32 (224 rows
    // instead of the full 166,912-row vocabulary codebook), and compute both edge tables in the
    // same GPU graph so the entire propose pass needs only one host synchronization.
    let predecessorBook = weights["candidate_selector.predecessor_codebook"]
    let successorBook = weights["candidate_selector.successor_codebook"]
    let flatTop = top.reshaped(positions * width)
    let successors = successorBook.take(flatTop, axis: 0).asType(.float32)
      .reshaped(positions, width, config.selectorRank)
    let anchorRow = predecessorBook[anchor].asType(.float32) * selector[0]
    let firstEdges = matmul(successors[0], anchorRow.reshaped(config.selectorRank, 1)).reshaped(width)
    let table: MLXArray?
    if positions > 1 {
      let previousIDs = top[0 ..< (positions - 1)].reshaped((positions - 1) * width)
      let predecessors = predecessorBook.take(previousIDs, axis: 0).asType(.float32)
        .reshaped(positions - 1, width, config.selectorRank)
      let gated = predecessors * expandedDimensions(selector[1...], axis: 1)
      table = matmul(gated, successors[1...].transposed(0, 2, 1))
    } else {
      table = nil
    }
    if let table {
      eval(top, topValues, firstEdges, table)
    } else {
      eval(top, topValues, firstEdges)
    }
    let flatIDs = top.asArray(Int32.self), flatValues = topValues.asArray(Float.self)
    let rawFirstEdges = firstEdges.asArray(Float.self)
    let rawTable = table?.asArray(Float.self) ?? []
    var permutations: [[Int]] = []
    var candidates: [[Int]] = [], unary: [[Float]] = []
    permutations.reserveCapacity(positions)
    candidates.reserveCapacity(positions)
    unary.reserveCapacity(positions)
    for position in 0 ..< positions {
      // Best logit first; the lowest id among ties, as Splash's top-16 merge orders them.
      let base = position * width
      let order = (0 ..< width).sorted { a, b in
        let va = flatValues[base + a], vb = flatValues[base + b]
        return va != vb ? va > vb : flatIDs[base + a] < flatIDs[base + b]
      }
      permutations.append(order)
      candidates.append(order.map { Int(flatIDs[base + $0]) })
      unary.append(order.map { flatValues[base + $0] })
    }
    var edges: [[[Float]]] = []
    edges.reserveCapacity(positions)
    edges.append([permutations[0].map { rawFirstEdges[$0] }])
    if positions > 1 {
      for position in 0 ..< (positions - 1) {
        let previousOrder = permutations[position], currentOrder = permutations[position + 1]
        let sliceBase = position * width * width
        edges.append(previousOrder.map { a in
          let rowBase = sliceBase + a * width
          return currentOrder.map { b in rawTable[rowBase + b] }
        })
      }
    }
    return NativeDFlashProposalScores(candidates: candidates, unary: unary, edges: edges)
  }
}

/// A loaded DFlash 2 draft package beside its target, with its memory reserved for as long as it is
/// loaded. Each request builds its own `NativeDFlashDraftRuntime` context from these weights.
final class NativeDFlashDraftPackage: @unchecked Sendable {
  let id: String
  let selection: LocalMLXModel
  let weights: NativeDFlashDraftWeights
  let telemetry: NativeDraftTelemetry
  /// Proposals verified per round: the load's `draftTokens`, else the whole block.
  let proposals: Int
  /// The startup microbenchmark's verdict on this target and Mac (row 1976). Nil until measured;
  /// an unmeasured package is never served.
  let gate: NativeDFlashStartupGate?
  private let lease: NativeMemoryLease

  private init(id: String, selection: LocalMLXModel, weights: NativeDFlashDraftWeights, lease: NativeMemoryLease,
    proposals: Int, telemetry: NativeDraftTelemetry = NativeDraftTelemetry(),
    gate: NativeDFlashStartupGate? = nil) {
    self.id = id; self.selection = selection; self.weights = weights; self.lease = lease
    self.proposals = proposals; self.telemetry = telemetry; self.gate = gate
  }

  var configuration: NativeDFlashDraftConfiguration { weights.configuration }

  /// `draftTokens` checked against this package's block: 1 to `blockSize - 1`, or the whole block.
  static func proposals(_ requested: Int?, configuration: NativeDFlashDraftConfiguration) throws -> Int {
    guard let requested else { return configuration.proposals }
    guard (1 ... configuration.proposals).contains(requested) else {
      throw CoreFailure(code: "invalid_input",
        message: "draftTokens must be from 1 to \(configuration.proposals) for this DFlash 2 draft (block size \(configuration.blockSize)).")
    }
    return requested
  }

  /// The same loaded weights and reservation with another proposal count. The gate is cleared: a
  /// different verify width is a different measurement, so the caller re-runs it before serving.
  func with(proposals requested: Int?) throws -> NativeDFlashDraftPackage {
    let count = try Self.proposals(requested, configuration: configuration)
    return count == proposals ? self : NativeDFlashDraftPackage(id: id, selection: selection, weights: weights, lease: lease,
      proposals: count, telemetry: telemetry)
  }

  /// The same package with the startup benchmark's verdict attached.
  func gated(_ gate: NativeDFlashStartupGate) -> NativeDFlashDraftPackage {
    NativeDFlashDraftPackage(id: id, selection: selection, weights: weights, lease: lease,
      proposals: proposals, telemetry: telemetry, gate: gate)
  }

  /// The target dimensions from a target model directory's `config.json`.
  static func targetShape(_ directory: URL) throws -> NativeDFlashTargetShape {
    let data = try Data(contentsOf: directory.appendingPathComponent("config.json"))
    var object = (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    if let text = object["text_config"] as? [String: Any] { object.merge(text) { _, nested in nested } }
    guard let hidden = object["hidden_size"] as? Int, let layers = object["num_hidden_layers"] as? Int,
      let vocabulary = object["vocab_size"] as? Int else {
      throw NativeDFlashDraftConfiguration.refusal("the target's config.json lacks hidden_size, num_hidden_layers or vocab_size")
    }
    let streams: Int
    if let rawStreams = object["raon_mhc_streams"], !(rawStreams is NSNull) {
      guard let number = rawStreams as? NSNumber, !CFNumberIsFloatType(number),
        CFGetTypeID(number) != CFBooleanGetTypeID(), number.intValue >= 1 else {
        throw NativeDFlashDraftConfiguration.refusal("the target's raon_mhc_streams is invalid")
      }
      streams = number.intValue
    } else {
      streams = 1
    }
    return .init(hiddenSize: hidden, layers: layers, vocabularySize: vocabulary, streamsPerLayer: streams)
  }

  static func load(_ draft: LocalMLXModel, id: String, main: LocalMLXModel, core: EngineGovernor,
    proposals requested: Int? = nil) async throws -> NativeDFlashDraftPackage {
    try loadSync(draft, id: id, main: main, core: core, proposals: requested)
  }

  static func loadSync(_ draft: LocalMLXModel, id: String, main: LocalMLXModel, core: EngineGovernor,
    proposals requested: Int? = nil) throws -> NativeDFlashDraftPackage {
    let configuration = try NativeDFlashDraftConfiguration.parse(
      Data(contentsOf: draft.directory.appendingPathComponent("config.json")), target: try targetShape(main.directory))
    // A dense Llama target (Nanbeige) has its own geometry and block-size admission, checked before
    // any weight is mapped. Qwen-family targets keep the shape check the parse already made.
    try NativeNanbeigeDFlashAdmission.check(
      target: Data(contentsOf: main.directory.appendingPathComponent("config.json")), draft: configuration)
    let proposals = try Self.proposals(requested, configuration: configuration)
    // The context is bounded by the sliding window, or by the target's context for a full-attention
    // draft, whatever the served context length.
    let contextRows = configuration.slidingWindow ?? main.contextTokens
    let cacheBytes = UInt64(configuration.layers * 2 * configuration.kvHeads * configuration.headDim
      * contextRows * 2)
    let estimate = NativeMemoryEstimate(weightsBytes: draft.weightsBytes, cacheBytes: cacheBytes, overheadBytes: 256 << 20)
    let lease = try core.reserveModelMemory(estimate, job: UUID().uuidString,
      advice: "Load the model without the DFlash 2 draft, or free memory first.")
    try Task.checkCancellation()
    let files = try FileManager.default.contentsOfDirectory(at: draft.directory, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "safetensors" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
    guard !files.isEmpty else { throw NativeDFlashDraftConfiguration.refusal("the package has no safetensors weights") }
    var arrays: [String: MLXArray] = [:]
    for file in files {
      try Task.checkCancellation()
      for (name, array) in try loadArrays(url: file) {
        guard arrays.updateValue(array, forKey: name) == nil else {
          throw NativeDFlashDraftConfiguration.refusal("tensor \(name) appears in more than one file")
        }
      }
    }
    try NativeDFlashDraftWeights.validateRaw(arrays, configuration: configuration)
    let weights: NativeDFlashDraftWeights
    if let spec = NativeDFlashDraftWeights.quantizeOnLoadSpec(for: configuration) {
      let quantized = try NativeDFlashDraftWeights.quantizing(arrays, configuration: configuration,
        bits: spec.bits, groupSize: spec.groupSize)
      weights = try NativeDFlashDraftWeights(arrays: quantized.arrays, configuration: quantized.configuration)
    } else {
      weights = try NativeDFlashDraftWeights(arrays: arrays, configuration: configuration)
    }
    weights.evaluate()
    return NativeDFlashDraftPackage(id: id, selection: draft, weights: weights, lease: lease, proposals: proposals)
  }
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Per-shape launch-geometry autotuner for Orvlet-owned Metal kernels (row 2764,
// specs/orvlet-engine-kernel-shape-autotuner-row-2764.md). Stock MLX kernels are not touched.

import CryptoKit
import Foundation
import IOKit
import MLX

/// This Mac as the tuning cache sees it. A cached choice is only reused on the same chip, GPU core
/// count, OS and engine version.
struct KernelChipIdentity: Equatable, Sendable {
  var chip: String
  var gpuCores: Int
  var os: String
  var engineVersion: String

  static var current: KernelChipIdentity {
    KernelChipIdentity(chip: GPU.deviceInfo().architecture, gpuCores: gpuCoreCount(),
      os: ProcessInfo.processInfo.operatingSystemVersionString, engineVersion: OrvletEngineMain.version)
  }

  /// The GPU core count from the I/O registry, or 0 when the registry does not publish it.
  private static func gpuCoreCount() -> Int {
    var iterator: io_iterator_t = 0
    guard IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOAccelerator"), &iterator) == KERN_SUCCESS else { return 0 }
    defer { IOObjectRelease(iterator) }
    var cores = 0
    var service = IOIteratorNext(iterator)
    while service != 0 {
      if let value = IORegistryEntryCreateCFProperty(service, "gpu-core-count" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? Int {
        cores = max(cores, value)
      }
      IOObjectRelease(service)
      service = IOIteratorNext(iterator)
    }
    return cores
  }
}

/// What one tuning pass did, for the receipt.
struct KernelTuningReceipt: Codable, Equatable, Sendable {
  var shapesTuned = 0
  var cacheHits = 0
  var variantsTried = 0
  var variantsRejected = 0
  var shapesKeptDefault = 0
  var budgetExhausted = false
  var searchSeconds = 0.0
}

/// A cached choice for one (chip, op, quant, shape).
struct KernelTuningEntry: Codable, Equatable, Sendable {
  var op: String
  var quant: String
  var shape: String
  var variant: String
  var defaultSeconds: Double
  var variantSeconds: Double
  var rejected: [String]
  var chip: String
  var gpuCores: Int
  var os: String
  var engineVersion: String
}

/// Times legal variants of one kernel per shape, drops any whose output differs from the default
/// variant's, and caches the fastest. The default variant is always candidate zero, so a tuned
/// choice is never slower than the untuned default (a variant must win by `margin`).
final class KernelShapeAutotuner: @unchecked Sendable {
  let directory: URL
  let identity: KernelChipIdentity
  /// Total search budget in seconds, shared by every shape of one pass.
  let budgetSeconds: Double
  let warmups: Int
  let runs: Int
  /// A variant must beat the default by this fraction to be chosen; below it the default is kept.
  let margin: Double
  private let clock: @Sendable () -> Double
  private let lock = NSLock()
  private var receiptStorage = KernelTuningReceipt()
  private var started: Double?

  init(stateDirectory: URL, identity: KernelChipIdentity = .current, budgetSeconds: Double = 20, warmups: Int = 3,
    runs: Int = 9, margin: Double = 0.03,
    clock: @escaping @Sendable () -> Double = { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }) {
    directory = stateDirectory.appendingPathComponent("tuning", isDirectory: true).appendingPathComponent("kernels", isDirectory: true)
    self.identity = identity
    self.budgetSeconds = budgetSeconds
    self.warmups = max(0, warmups)
    self.runs = max(1, runs)
    self.margin = margin
    self.clock = clock
  }

  /// The engine host's state folder (set once at host start). Tuning is on by default wherever the
  /// engine has one; `ORVLET_ENGINE_KERNEL_AUTOTUNE=0` turns it off.
  private static let configured = NSLock()
  nonisolated(unsafe) private static var configuredStateDirectory: String?
  static func configure(stateDirectory: String?) {
    configured.withLock { configuredStateDirectory = stateDirectory.flatMap { $0.isEmpty ? nil : $0 } }
  }

  /// The production tuner: on unless `ORVLET_ENGINE_KERNEL_AUTOTUNE=0`, stored under
  /// `ORVLET_ENGINE_STATE_DIR` or the host's state folder. `ORVLET_ENGINE_KERNEL_AUTOTUNE_BUDGET`
  /// overrides the 20 s budget. Nil when off or when the engine has no state folder.
  static func fromEnvironment(_ environment: [String: String] = ProcessInfo.processInfo.environment) -> KernelShapeAutotuner? {
    guard environment["ORVLET_ENGINE_KERNEL_AUTOTUNE"] != "0" else { return nil }
    let state = environment["ORVLET_ENGINE_STATE_DIR"].flatMap { $0.isEmpty ? nil : $0 }
      ?? configured.withLock { configuredStateDirectory }
    guard let state else { return nil }
    let budget = environment["ORVLET_ENGINE_KERNEL_AUTOTUNE_BUDGET"].flatMap(Double.init) ?? 20
    return KernelShapeAutotuner(stateDirectory: URL(fileURLWithPath: state, isDirectory: true), budgetSeconds: budget)
  }

  var receipt: KernelTuningReceipt { lock.withLock { receiptStorage } }

  func cacheURL(op: String, quant: String, shape: String) -> URL {
    let text = "paired-noise-v1|\(margin)|\(identity.chip)|\(identity.gpuCores)|\(identity.os)|\(identity.engineVersion)|\(op)|\(quant)|\(shape)"
    let digest = SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    return directory.appendingPathComponent("\(digest).json")
  }

  /// A readable cached entry for this shape, or nil. An unreadable or stale file is ignored.
  func cached(op: String, quant: String, shape: String, legal: [String]) -> KernelTuningEntry? {
    guard let data = try? Data(contentsOf: cacheURL(op: op, quant: quant, shape: shape)),
      let entry = try? JSONDecoder().decode(KernelTuningEntry.self, from: data),
      entry.op == op, entry.quant == quant, entry.shape == shape, entry.chip == identity.chip,
      entry.gpuCores == identity.gpuCores, entry.os == identity.os, entry.engineVersion == identity.engineVersion,
      legal.contains(entry.variant) else { return nil }
    return entry
  }

  /// Chooses the variant for one shape. `variants[0]` is the default. `run(variant)` computes the
  /// kernel's output for that variant on fixed inputs and returns it (the tuner evaluates it).
  /// Output equality with the default is exact: `tolerance` 0 means bit-equal, otherwise the
  /// maximum absolute difference must stay at or below it.
  func select(op: String, quant: String, shape: String, variants: [String], tolerance: Float = 0,
    run: (String) throws -> MLXArray) rethrows -> String {
    guard let defaultVariant = variants.first else { return "" }
    if let hit = cached(op: op, quant: quant, shape: shape, legal: variants) {
      lock.withLock { receiptStorage.cacheHits += 1 }
      return hit.variant
    }
    guard variants.count > 1 else { return defaultVariant }
    let begin = lock.withLock { () -> Double in
      if started == nil { started = clock() }
      return started!
    }
    if clock() - begin >= budgetSeconds {
      lock.withLock { receiptStorage.budgetExhausted = true }
      return defaultVariant
    }
    let shapeStart = clock()
    let deadline = begin + budgetSeconds
    var rejected: [String] = []
    var tried = 0
    var completed = false
    defer {
      if !completed && clock() >= deadline {
        lock.withLock {
          receiptStorage.shapesTuned += 1
          receiptStorage.variantsTried += tried
          receiptStorage.variantsRejected += rejected.count
          receiptStorage.shapesKeptDefault += 1
          receiptStorage.budgetExhausted = true
          receiptStorage.searchSeconds += clock() - shapeStart
        }
      }
    }
    guard clock() < deadline else { return defaultVariant }
    let reference = try run(defaultVariant)
    guard clock() < deadline else { return defaultVariant }
    eval(reference)
    guard let defaultSeconds = try time(defaultVariant, before: deadline, run) else { return defaultVariant }
    var best = (variant: defaultVariant, seconds: defaultSeconds)
    for variant in variants.dropFirst() {
      guard clock() < deadline else { return defaultVariant }
      tried += 1
      let output = try run(variant)
      guard clock() < deadline else { return defaultVariant }
      eval(output)
      guard clock() < deadline else { return defaultVariant }
      if !Self.equal(output, reference, tolerance: tolerance) { rejected.append(variant); continue }
      guard let seconds = try time(variant, before: deadline, run) else { return defaultVariant }
      if seconds < best.seconds { best = (variant, seconds) }
    }
    // Ties and sub-margin wins keep the default. A candidate win is confirmed by interleaved pairs
    // (default, candidate, default, ...): it must win at least four of five and by the margin in
    // the median, so drift during the search cannot ship a slower kernel.
    var chosen: (variant: String, seconds: Double) = (defaultVariant, defaultSeconds)
    if best.variant != defaultVariant, best.seconds < defaultSeconds * (1 - margin) {
      var ratios: [Double] = []
      for _ in 0..<5 {
        guard let base = try sample(defaultVariant, before: deadline, run),
          let candidate = try sample(best.variant, before: deadline, run) else { return defaultVariant }
        ratios.append(candidate / max(base, 1e-12))
      }
      let wins = ratios.filter { $0 < 1 }.count
      if wins >= 4, let ratio = EngineModelTuner.median(ratios), ratio < 1 - max(margin, EngineModelTuner.noiseBand(ratios)) {
        chosen = (best.variant, defaultSeconds * ratio)
      }
    }
    let entry = KernelTuningEntry(op: op, quant: quant, shape: shape, variant: chosen.variant, defaultSeconds: defaultSeconds,
      variantSeconds: chosen.seconds, rejected: rejected, chip: identity.chip, gpuCores: identity.gpuCores, os: identity.os,
      engineVersion: identity.engineVersion)
    // Only a complete search and confirmation may publish an accepted cache entry.
    guard clock() < deadline else { return defaultVariant }
    save(entry, to: cacheURL(op: op, quant: quant, shape: shape))
    completed = true
    lock.withLock {
      receiptStorage.shapesTuned += 1
      receiptStorage.variantsTried += tried
      receiptStorage.variantsRejected += rejected.count
      if chosen.variant == defaultVariant { receiptStorage.shapesKeptDefault += 1 }
      receiptStorage.searchSeconds += clock() - shapeStart
    }
    return chosen.variant
  }

  /// Median seconds of `runs` evaluated runs after the warm-ups.
  private func time(_ variant: String, before deadline: Double,
    _ run: (String) throws -> MLXArray) rethrows -> Double? {
    for _ in 0..<warmups {
      guard try sample(variant, before: deadline, run) != nil else { return nil }
    }
    var samples: [Double] = []
    for _ in 0..<runs {
      guard let seconds = try sample(variant, before: deadline, run) else { return nil }
      samples.append(seconds)
    }
    return EngineModelTuner.median(samples)
  }

  /// One sample: `dispatchesPerSample` independent launches evaluated together, so the time is the
  /// kernels' own and not one launch and synchronization (a single projection runs in microseconds).
  static let dispatchesPerSample = 16
  private func sample(_ variant: String, before deadline: Double,
    _ run: (String) throws -> MLXArray) rethrows -> Double? {
    // Graph construction is timed equally; an incomplete batch contributes no timing sample.
    let start = clock()
    var outputs: [MLXArray] = []
    for _ in 0..<Self.dispatchesPerSample {
      guard clock() < deadline else { return nil }
      outputs.append(try run(variant))
    }
    guard clock() < deadline else { return nil }
    eval(outputs)
    let end = clock()
    guard end < deadline else { return nil }
    return (end - start) / Double(Self.dispatchesPerSample)
  }

  static func equal(_ a: MLXArray, _ b: MLXArray, tolerance: Float) -> Bool {
    guard a.shape == b.shape, a.dtype == b.dtype else { return false }
    if tolerance == 0 { return MLX.all(a .== b).item(Bool.self) }
    return abs(a.asType(.float32) - b.asType(.float32)).max().item(Float.self) <= tolerance
  }

  private func save(_ entry: KernelTuningEntry, to url: URL) {
    do {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
      try encoder.encode(entry).write(to: url, options: .atomic)
    } catch {
      // A cache that cannot be written only costs a re-search on the next load.
    }
  }
}

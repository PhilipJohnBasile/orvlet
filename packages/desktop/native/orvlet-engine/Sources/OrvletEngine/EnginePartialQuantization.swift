// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN

/// Quantizes a selected subset of a model's leaf layers without MLXNN's crashing root update.
///
/// `MLXNN.quantize(model:…)` collects every replacement into one unflattened tree and applies it with
/// the non-throwing `update(modules:)`, which wraps a `try!`. Under the pinned MLX 0.32.3 that update
/// rejects a partial selection over a module array: when the first entry of an array such as `layers`
/// gets no replacement (the tree starts with a gap) it raises `UpdateError.unexpectedStructure`, and
/// when a later entry gets none it raises `mismatchedContainers`. A checkpoint that leaves some layers
/// unquantized, a group-size filter that skips a layer's every projection, or a profile that keeps
/// some blocks in float therefore crashed the engine process instead of failing the request.
///
/// These entry points select layers exactly as `MLXNN.quantize` does (leaf modules, filter, then
/// `apply`), but replace each leaf through its own parent module with the throwing update, so a
/// partial selection touches exactly the selected leaves and any structural problem surfaces as a
/// `CoreFailure` (specs/orvlet-engine-partial-quantization.md).
enum EnginePartialQuantization {
  /// Quantizes the leaves for which `filter` returns parameters; returns how many were replaced.
  @discardableResult
  static func quantize(
    model: Module,
    filter: (String, Module) -> (groupSize: Int, bits: Int, mode: QuantizationMode)?,
    apply: (Module, Int, Int, QuantizationMode) -> Module? = quantizeSingle(layer:groupSize:bits:mode:)
  ) throws -> Int {
    let replacements = model.leafModules().flattened().compactMap { path, module -> (String, Module)? in
      guard let (groupSize, bits, mode) = filter(path, module),
        let quantized = apply(module, groupSize, bits, mode) else { return nil }
      return (path, quantized)
    }
    try replace(in: model, replacements)
    return replacements.count
  }

  /// Quantizes every leaf `filter` accepts with one group size, bit width and mode.
  @discardableResult
  static func quantize(
    model: Module, groupSize: Int, bits: Int, mode: QuantizationMode,
    filter: (String, Module) -> Bool
  ) throws -> Int {
    try quantize(model: model, filter: { path, module in
      filter(path, module) ? (groupSize: groupSize, bits: bits, mode: mode) : nil
    })
  }

  /// Replaces leaf modules by path, each through its parent module.
  ///
  /// A leaf held directly in a module array (`to_out.0`) is replaced by rewriting that whole array
  /// with its other entries unchanged, because MLXNN cannot update one array entry on its own.
  static func replace(in model: Module, _ replacements: [(String, Module)]) throws {
    guard !replacements.isEmpty else { return }
    let named = Dictionary(model.namedModules(), uniquingKeysWith: { first, _ in first })
    var byParent: [String: [(String, Module)]] = [:]
    var arrays: [String: [String: [Int: Module]]] = [:]
    for (path, module) in replacements {
      let parts = path.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
      guard let last = parts.last, !last.isEmpty else {
        throw CoreFailure(code: "invalid_input", message: "Cannot quantize the layer at an empty path.")
      }
      if let index = Int(last) {
        guard parts.count >= 2, Int(parts[parts.count - 2]) == nil else {
          throw CoreFailure(code: "invalid_input", message: "Cannot quantize the nested array-held layer \(path).")
        }
        let parent = parts.dropLast(2).joined(separator: ".")
        arrays[parent, default: [:]][parts[parts.count - 2], default: [:]][index] = module
      } else {
        byParent[parts.dropLast().joined(separator: "."), default: []].append((last, module))
      }
    }
    for (parentPath, keys) in arrays {
      for (key, entries) in keys {
        let prefix = (parentPath.isEmpty ? "" : parentPath + ".") + key + "."
        var current: [Int: Module] = [:]
        for (name, module) in named where name.hasPrefix(prefix) {
          if let index = Int(name.dropFirst(prefix.count)) { current[index] = module }
        }
        let count = current.count
        guard count > 0, (0..<count).allSatisfy({ current[$0] != nil }), entries.keys.allSatisfy({ $0 < count }) else {
          throw CoreFailure(code: "invalid_input", message: "Cannot quantize \(prefix)\(entries.keys.min() ?? 0): it is not an entry of a module array.")
        }
        for index in 0..<count {
          byParent[parentPath, default: []].append(("\(key).\(index)", entries[index] ?? current[index]!))
        }
      }
    }
    for (parentPath, children) in byParent.sorted(by: { $0.key < $1.key }) {
      guard let parent = named[parentPath] else {
        throw CoreFailure(code: "invalid_input", message: "Cannot find the parent module \(parentPath.isEmpty ? "(root)" : parentPath) of a layer to quantize.")
      }
      do {
        try parent.update(modules: ModuleChildren.unflattened(children), verify: .none)
      } catch {
        throw CoreFailure(code: "invalid_input", message: "Could not quantize the layers of \(parentPath.isEmpty ? "the model" : parentPath): \(error)")
      }
    }
  }
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MachO

/// What produced a key/value cache that the engine writes to disk (saved MLX slots and automatic cold
/// snapshots; specs/orvlet-engine-cache-and-reasoning.md, "Runtime identity of persisted caches").
///
/// Cached keys and values depend on more than the checkpoint: the mlx-swift, mlx-swift-lm and
/// tokenizer revisions, the local MLX patches and the engine's own model code. The identity is
/// therefore the bound dependency revisions (`NativeEmbeddingRuntime.mlx`) plus the Mach-O UUID of the
/// image that contains this engine code, which the linker derives from the linked content, so any
/// rebuild with other code or patches gets another value. A cache restores only under the exact
/// identity it was written with; the checkpoint's content hash is bound separately (`orvlet.model`).
enum NativePromptCacheRuntime {
  /// The metadata key of persisted MLX caches.
  static let metadataKey = "orvlet.runtime"

  static let identity: String = NativeEmbeddingRuntime.mlx + "/build-" + buildIdentity

  /// The image's LC_UUID. Without one (never expected) a random per-process value is used, so caches
  /// written by this process never restore in another one: unknown provenance fails closed.
  static let buildIdentity: String = imageUUID(#dsohandle) ?? "process-" + UUID().uuidString.lowercased()

  static func imageUUID(_ header: UnsafeRawPointer) -> String? {
    let mach = header.assumingMemoryBound(to: mach_header_64.self).pointee
    guard mach.magic == MH_MAGIC_64 else { return nil }
    var command = header + MemoryLayout<mach_header_64>.size
    for _ in 0..<mach.ncmds {
      let load = command.assumingMemoryBound(to: load_command.self).pointee
      if load.cmd == UInt32(LC_UUID) {
        let uuid = command.assumingMemoryBound(to: uuid_command.self).pointee.uuid
        return UUID(uuid: uuid).uuidString.lowercased()
      }
      guard load.cmdsize > 0 else { return nil }
      command += Int(load.cmdsize)
    }
    return nil
  }

  /// Refuses a saved slot from another runtime or build, or one written before caches recorded it.
  /// The slot file is never changed.
  static func requireCurrent(_ metadata: [String: String], slot name: String) throws {
    guard let stored = metadata[metadataKey] else {
      throw EngineAPIFailure.conflict("The slot \(name) was saved by an engine build that did not record its runtime and is preserved unchanged. Send the prompt and save a fresh slot.")
    }
    guard stored == identity else {
      throw EngineAPIFailure.conflict("The slot \(name) was saved by another engine build (\(stored)) and is preserved unchanged. Send the prompt and save a fresh slot.")
    }
  }
}

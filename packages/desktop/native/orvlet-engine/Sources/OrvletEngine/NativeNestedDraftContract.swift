// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU contract helpers for a model folder that carries its own draft model:
// - Static `LoRAModel` conformance witness for `NativeWisp21Qwen2TargetModel` (zero GPU/Metal calls).
// - Safe nested `<model_dir>/dflash2/` draft package discovery with optional `wisp_spec_receipt.json` gate.

import Darwin
import Foundation
import MLXLMCommon

public enum NativeNestedDraftContract {
  public static let maximumConfigBytes: Int = NativeDFlashDraftConfiguration.maximumConfigBytes
  public static let maximumSpecReceiptBytes: Int = 64 * 1024
  /// Compile-time and pure-CPU runtime witness proving `NativeWisp21Qwen2TargetModel` conforms to
  /// `MLXLMCommon.LoRAModel` without instantiating `Module` weights or touching Metal.
  public static func targetModelConformsToLoRAModel() -> Bool {
    func witness<M: LoRAModel>(_: M.Type) -> Bool { true }
    return witness(NativeWisp21Qwen2TargetModel.self)
  }

  public struct NestedDFlash2Discovery: Sendable, Equatable {
    public let directory: URL
    public let wispSpecReceiptVerified: Bool

    public init(directory: URL, wispSpecReceiptVerified: Bool) {
      self.directory = directory
      self.wispSpecReceiptVerified = wispSpecReceiptVerified
    }
  }

  /// Discovers `<model_dir>/<subdirectory>/` (`dflash2/` by default) on disk and validates its
  /// `DFlash2DraftModel` `config.json` and optional `wisp_spec_receipt.json` on pure CPU (`#3421`)
  /// using bounded regular-file reads without following symlinks.
  public static func discoverNestedDFlash2(
    in modelDirectory: URL,
    subdirectory: String = "dflash2",
    requireSpecReceipt: Bool = false
  ) throws -> NestedDFlash2Discovery {
    guard let opened = NativeDFlashDraftConfiguration.openContainedSubdirectory(
      in: modelDirectory,
      subdirectory: subdirectory
    ) else {
      throw CoreFailure(
        code: "invalid_model",
        message: "Nested <model_dir>/\(subdirectory)/ DFlash2DraftModel package was not discovered."
      )
    }
    defer { Darwin.close(opened.fd) }

    switch NativeDFlashDraftConfiguration.readBoundedRegularFile(
      named: "config.json",
      in: opened.fd,
      directory: opened.directory,
      maxBytes: maximumConfigBytes
    ) {
    case .missing:
      throw CoreFailure(
        code: "invalid_model",
        message: "Nested <model_dir>/\(subdirectory)/ DFlash2DraftModel package was not discovered."
      )
    case .rejected(let reason):
      throw CoreFailure(
        code: "invalid_model",
        message: "Invalid \(subdirectory)/config.json: \(reason)"
      )
    case .found(let configData):
      guard let configObject = (try? JSONSerialization.jsonObject(with: configData)) as? [String: Any],
        (configObject["architectures"] as? [String])?.contains(NativeDFlashDraftConfiguration.architecture) == true,
        configObject["dflash_config"] is [String: Any]
      else {
        throw CoreFailure(
          code: "invalid_model",
          message: "Nested <model_dir>/\(subdirectory)/ DFlash2DraftModel package was not discovered."
        )
      }
    }

    switch NativeDFlashDraftConfiguration.readBoundedRegularFile(
      named: "wisp_spec_receipt.json",
      in: opened.fd,
      directory: opened.directory,
      maxBytes: maximumSpecReceiptBytes
    ) {
    case .missing:
      if requireSpecReceipt {
        throw CoreFailure(
          code: "invalid_model",
          message: "Required \(subdirectory)/wisp_spec_receipt.json is missing."
        )
      }
      return NestedDFlash2Discovery(directory: opened.directory, wispSpecReceiptVerified: false)
    case .rejected(let reason):
      throw CoreFailure(
        code: "invalid_model",
        message: "Invalid \(subdirectory)/wisp_spec_receipt.json: \(reason)"
      )
    case .found(let receiptData):
      guard let obj = (try? JSONSerialization.jsonObject(with: receiptData)) as? [String: Any],
        let verifiedFlag = obj["verified"] as? NSNumber,
        CFGetTypeID(verifiedFlag) == CFBooleanGetTypeID(),
        verifiedFlag.boolValue
      else {
        throw CoreFailure(
          code: "invalid_model",
          message: "Invalid \(subdirectory)/wisp_spec_receipt.json (requires verified == true)."
        )
      }
      return NestedDFlash2Discovery(directory: opened.directory, wispSpecReceiptVerified: true)
    }
  }

  /// A nested draft companion kind, in discovery-precedence order (row 3371).
  public enum NestedDrafterKind: String, Sendable, Equatable {
    case dflash2
    case dspark
  }

  public struct NestedDrafterDiscovery: Sendable, Equatable {
    public let kind: NestedDrafterKind
    public let directory: URL
    public let wispSpecReceiptVerified: Bool

    public init(kind: NestedDrafterKind, directory: URL, wispSpecReceiptVerified: Bool) {
      self.kind = kind
      self.directory = directory
      self.wispSpecReceiptVerified = wispSpecReceiptVerified
    }
  }

  /// Discovers a nested `<model_dir>/dspark/` DSpark draft package on pure CPU (row 3371),
  /// using the same contained-subdirectory and bounded regular-file rules as
  /// `discoverNestedDFlash2`, validated by `NativeDSparkDraftConfiguration.isDSpark`.
  public static func discoverNestedDSpark(
    in modelDirectory: URL,
    subdirectory: String = "dspark"
  ) throws -> NestedDrafterDiscovery {
    guard let opened = NativeDFlashDraftConfiguration.openContainedSubdirectory(
      in: modelDirectory,
      subdirectory: subdirectory
    ) else {
      throw CoreFailure(
        code: "invalid_model",
        message: "Nested <model_dir>/\(subdirectory)/ DSpark package was not discovered."
      )
    }
    defer { Darwin.close(opened.fd) }

    switch NativeDFlashDraftConfiguration.readBoundedRegularFile(
      named: "config.json",
      in: opened.fd,
      directory: opened.directory,
      maxBytes: maximumConfigBytes
    ) {
    case .missing:
      throw CoreFailure(
        code: "invalid_model",
        message: "Nested <model_dir>/\(subdirectory)/ DSpark package was not discovered."
      )
    case .rejected(let reason):
      throw CoreFailure(
        code: "invalid_model",
        message: "Invalid \(subdirectory)/config.json: \(reason)"
      )
    case .found(let configData):
      guard let configObject = (try? JSONSerialization.jsonObject(with: configData)) as? [String: Any],
        NativeDSparkDraftConfiguration.isDSpark(configObject)
      else {
        throw CoreFailure(
          code: "invalid_model",
          message: "Nested <model_dir>/\(subdirectory)/ DSpark package was not discovered."
        )
      }
    }
    return NestedDrafterDiscovery(kind: .dspark, directory: opened.directory, wispSpecReceiptVerified: false)
  }

  /// Resolves a nested draft companion with strict precedence `dflash2/` > `dspark/` (row 3371).
  /// A present-but-invalid `dflash2/` fails closed instead of falling through; only an absent
  /// `dflash2/` falls through to `dspark/`. Throws `CoreFailure` when neither is present.
  public static func discoverNestedDrafter(in modelDirectory: URL) throws -> NestedDrafterDiscovery {
    do {
      let discovered = try discoverNestedDFlash2(in: modelDirectory)
      return NestedDrafterDiscovery(
        kind: .dflash2,
        directory: discovered.directory,
        wispSpecReceiptVerified: discovered.wispSpecReceiptVerified
      )
    } catch {
      // Fail closed on a present-but-invalid dflash2/ (tamper protection); fall through only
      // when the subdirectory itself is absent.
      if let opened = NativeDFlashDraftConfiguration.openContainedSubdirectory(
        in: modelDirectory,
        subdirectory: "dflash2"
      ) {
        Darwin.close(opened.fd)
        throw CoreFailure(
          code: "invalid_model",
          message: "Nested <model_dir>/dflash2/ DFlash2DraftModel package was not discovered."
        )
      }
      return try discoverNestedDSpark(in: modelDirectory)
    }
  }

}

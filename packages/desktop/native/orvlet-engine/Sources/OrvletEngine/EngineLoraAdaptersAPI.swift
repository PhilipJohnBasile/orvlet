// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import CoreFoundation
import Foundation

/// The public llama.cpp-style adapter identifier and scale. The HTTP adapter resolves numeric IDs
/// through `EngineModelHost`; they never name a filesystem path on their own.
struct EngineLoraAdapterScale: Codable, Sendable, Equatable, Hashable {
  let id: Int
  let scale: Double
}

/// A safe row returned by `GET /lora-adapters`. `path` is an Orvlet adapter-library ID, not a path.
struct EngineLoraAdapterListing: Codable, Sendable, Equatable {
  let id: Int
  let path: String
  let scale: Double
}

/// The model host is the only mutable owner of the adapter catalog and global API defaults.
protocol EngineLoraAdapterManaging: Sendable {
  func loraAdapterListings() async throws -> [EngineLoraAdapterListing]
  func replaceLoraAdapterDefaults(_ scales: [EngineLoraAdapterScale]) async throws -> [EngineLoraAdapterListing]
}

/// Marks work running on behalf of the local HTTP listener. Inference requests built inside it
/// inherit the process-wide `/lora-adapters` defaults (specs/orvlet-engine-lora-adapters.md).
enum EngineLoraAdapterScope {
  @TaskLocal static var localHTTP = false
}

enum EngineLoraAdapterInputError: Error, CustomStringConvertible {
  case invalid(String)

  var description: String {
    switch self { case .invalid(let message): message }
  }
}

/// The shared, side-effect-free part of llama.cpp's `/lora-adapters` and per-request `lora` input.
/// Mutable defaults and filesystem resolution stay in `EngineModelHost`.
enum EngineLoraAdaptersAPI {
  static let route = "/lora-adapters"
  static let maximumBodyBytes = 64 * 1024
  static let maximumEntries = 512
  static let maximumActiveAdapters = EngineAdapterStack.maximumCount
  static let scaleRange: ClosedRange<Double> = EngineAdapterStack.weightRange

  static func serve(
    _ client: Int32, method: String, body: Data, manager: (any EngineLoraAdapterManaging)?
  ) async -> EngineRouteOutcome {
    guard method == "GET" || method == "POST" else {
      return EngineWire.error(client, status: 405, "\(method) is not allowed on \(route).", anthropic: false)
    }
    guard let manager else {
      return EngineWire.error(client, status: 503, "The loaded model host does not manage LoRA adapters.", anthropic: false)
    }
    do {
      let listings: [EngineLoraAdapterListing]
      if method == "GET" {
        listings = try await manager.loraAdapterListings()
      } else {
        let scales: [EngineLoraAdapterScale]
        do { scales = try parse(body: body, field: "adapters") }
        catch let error as EngineLoraAdapterInputError {
          return EngineWire.error(client, status: 400, error.description, anthropic: false)
        }
        listings = try await manager.replaceLoraAdapterDefaults(scales)
      }
      return EngineWire.jsonArray(client, listings.map { [
        "id": $0.id,
        "path": $0.path,
        "scale": $0.scale,
      ] })
    } catch {
      return EngineWire.failure(client, error, anthropic: false)
    }
  }

  /// Parses either the route's JSON array or an inference body's `lora` member. `nil` means the
  /// field was absent; JSON null and every non-array value are invalid.
  static func parse(_ value: Any, field: String = "lora") throws -> [EngineLoraAdapterScale] {
    guard let entries = value as? [Any], entries.count <= maximumEntries else {
      throw EngineLoraAdapterInputError.invalid("\(field) must be an array of at most \(maximumEntries) adapter entries.")
    }
    var seen = Set<Int>()
    var result: [EngineLoraAdapterScale] = []
    var active = 0
    for (index, raw) in entries.enumerated() {
      guard let entry = raw as? [String: Any], Set(entry.keys) == ["id", "scale"] else {
        throw EngineLoraAdapterInputError.invalid("\(field)[\(index)] must contain only integer id and numeric scale fields.")
      }
      guard let idValue = entry["id"] as? NSNumber, CFGetTypeID(idValue) != CFBooleanGetTypeID(),
        idValue.doubleValue.isFinite, idValue.doubleValue.rounded(.towardZero) == idValue.doubleValue,
        idValue.doubleValue >= 0, idValue.doubleValue <= Double(Int32.max) else {
        throw EngineLoraAdapterInputError.invalid("\(field)[\(index)].id must be an integer from 0 to \(Int32.max).")
      }
      let id = idValue.intValue
      guard seen.insert(id).inserted else {
        throw EngineLoraAdapterInputError.invalid("\(field) must not name adapter id \(id) more than once.")
      }
      guard let scaleValue = entry["scale"] as? NSNumber, CFGetTypeID(scaleValue) != CFBooleanGetTypeID(),
        scaleValue.doubleValue.isFinite, scaleRange.contains(scaleValue.doubleValue) else {
        throw EngineLoraAdapterInputError.invalid("\(field)[\(index)].scale must be a finite number from -4 to 4.")
      }
      if scaleValue.doubleValue != 0 { active += 1 }
      result.append(.init(id: id, scale: scaleValue.doubleValue))
    }
    guard active <= maximumActiveAdapters else {
      throw EngineLoraAdapterInputError.invalid("\(field) may select at most \(maximumActiveAdapters) adapters with nonzero scales.")
    }
    return result.sorted { $0.id < $1.id }
  }

  static func parse(body: Data, field: String = "lora") throws -> [EngineLoraAdapterScale] {
    guard body.count <= maximumBodyBytes else {
      throw EngineLoraAdapterInputError.invalid("The \(field) request exceeds \(maximumBodyBytes) bytes.")
    }
    guard let value = try? JSONSerialization.jsonObject(with: body) else {
      throw EngineLoraAdapterInputError.invalid("\(field) must be a JSON array.")
    }
    return try parse(value, field: field)
  }

  /// `nil` preserves the distinction between an omitted request field and `lora: []`, which
  /// explicitly disables all adapters for that request.
  static func requestSelection(in object: [String: Any]) throws -> [EngineLoraAdapterScale]? {
    guard let value = object["lora"] else { return nil }
    do { return try parse(value) }
    catch let error as EngineLoraAdapterInputError { throw LocalAPIInputError.invalid(error.description) }
  }

  /// A stable nonnegative numeric identifier, independent of filesystem enumeration order and of
  /// other adapter IDs being installed later. The catalog checks collisions before publishing IDs.
  static func publicID(for adapterID: String) -> Int {
    let digest = SHA256.hash(data: Data(adapterID.utf8))
    let bytes = Array(digest.prefix(4))
    let value = bytes.reduce(UInt32(0)) { ($0 << 8) | UInt32($1) } & 0x7fff_ffff
    return Int(value)
  }

  /// Builds the public ID map once per catalog refresh. A collision is an error, never an alias to
  /// a different user's adapter.
  static func idMap(
    for adapterIDs: [String], publicID: (String) -> Int = EngineLoraAdaptersAPI.publicID(for:)
  ) throws -> [Int: String] {
    var result: [Int: String] = [:]
    for adapterID in Set(adapterIDs).sorted() {
      guard EngineResolvedAdapter.validID(adapterID) else { continue }
      let numericID = publicID(adapterID)
      if let previous = result[numericID], previous != adapterID {
        throw EngineLoraAdapterInputError.invalid("Two adapter IDs map to the same public adapter id; rename one adapter before using /lora-adapters.")
      }
      result[numericID] = adapterID
    }
    return result
  }

  /// Validates programmatic requests as well as parsed JSON, resolves only public IDs from the
  /// current adapter catalog and removes disabled entries before applying the existing 1–4 stack
  /// contract.
  static func weights(
    for scales: [EngineLoraAdapterScale], in idMap: [Int: String]
  ) throws -> [NativeAdapterWeight] {
    guard scales.count <= maximumEntries else {
      throw EngineLoraAdapterInputError.invalid("lora must contain at most \(maximumEntries) adapter entries.")
    }
    guard Set(scales.map(\.id)).count == scales.count else {
      throw EngineLoraAdapterInputError.invalid("lora must not name an adapter id more than once.")
    }
    guard scales.allSatisfy({ $0.id >= 0 && $0.id <= Int(Int32.max) && $0.scale.isFinite && scaleRange.contains($0.scale) }) else {
      throw EngineLoraAdapterInputError.invalid("Adapter IDs and scales are outside the supported range.")
    }
    let active = scales.filter { $0.scale != 0 }
    guard active.count <= maximumActiveAdapters else {
      throw EngineLoraAdapterInputError.invalid("lora may select at most \(maximumActiveAdapters) adapters with nonzero scales.")
    }
    let resolved = try scales.map { selection -> (String, Double) in
      guard let adapterID = idMap[selection.id] else {
        throw EngineLoraAdapterInputError.invalid("Unknown adapter id \(selection.id). Refresh GET /lora-adapters and retry.")
      }
      return (adapterID, selection.scale)
    }.filter { $0.1 != 0 }.sorted { $0.0 < $1.0 }
    let weights = resolved.map { NativeAdapterWeight(id: $0.0, weight: $0.1) }
    if !weights.isEmpty, let problem = NativeAdapterWeight.problem(weights) {
      throw EngineLoraAdapterInputError.invalid(problem)
    }
    return weights
  }
}

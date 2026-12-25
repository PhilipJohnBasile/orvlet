// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of row 3398 (long-context WAL, cache safety and
// vision sanitization) in
// `packages/shared/src/wave-a3/long-context-wal-and-cache-safety.ts`.
// No networking or I/O.

import CryptoKit
import Foundation

let residencyRefreshVariable3398 = "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS"

private func fail3398(_ message: String) -> CoreFailure {
  CoreFailure(code: "invalid_long_context_wal", message: message)
}

private func isCount3398(_ value: Int, _ minimum: Int = 0) -> Bool { value >= minimum }

private func isCountDouble3398(_ value: Double, _ minimum: Double = 0) -> Bool {
  value.isFinite && value.truncatingRemainder(dividingBy: 1) == 0 && value >= minimum
}

final class IdleResidency3398 {
  private var observedAt: Int
  private var refreshAt: Int
  private var idle = false
  private let interval: Int

  init(now: Int, override: String? = nil) throws {
    if let override {
      guard override.allSatisfy(\.isNumber), !override.isEmpty else {
        throw fail3398("Invalid residency refresh configuration")
      }
      guard let parsed = Int(override), isCount3398(parsed) else {
        throw fail3398("Invalid residency refresh configuration")
      }
      interval = parsed
    } else {
      interval = 1000
    }
    guard isCount3398(now) else { throw fail3398("Invalid residency refresh configuration") }
    observedAt = now
    refreshAt = now
  }

  func observe(now: Int, idle: Bool) throws -> Bool {
    guard isCount3398(now, observedAt) else { throw fail3398("Residency clock moved backwards") }
    observedAt = now
    if !idle || !self.idle { refreshAt = now }
    self.idle = idle
    if !idle || interval == 0 || now - refreshAt < interval { return false }
    refreshAt = now
    return true
  }
}

func admitPrefill3398(route: String, sparseKernelReady: Bool, sparseBytes: Int, denseBytes: Int,
                      availableBytes: Int, pendingReclaimBytes: Int, foreignDecodeReserveBytes: Int) throws -> Int {
  guard ([sparseBytes, denseBytes, availableBytes, pendingReclaimBytes, foreignDecodeReserveBytes]
    .allSatisfy { isCount3398($0) }) else { throw fail3398("Invalid prefill memory accounting") }
  guard route == "dense" || (route == "sparse" && sparseKernelReady) else {
    throw fail3398("Requested prefill kernel is unavailable")
  }
  let required = route == "sparse" ? sparseBytes : denseBytes
  guard required <= availableBytes - pendingReclaimBytes - foreignDecodeReserveBytes else {
    throw fail3398("Prefill exceeds available memory")
  }
  return required
}

func verifyWoADedup3398(_ weights: [(tensor: String, format: String, bytes: Int)]) throws -> Int {
  let matches = weights.filter { $0.tensor == "wo_a" }
  guard matches.count == 1, let weight = matches.first, weight.format == "MXFP8", isCount3398(weight.bytes, 1) else {
    throw fail3398("wo_a requires a single MXFP8 allocation")
  }
  return weight.bytes
}

func resourcesToReclaim3398(resident: Int, incoming: Int) throws -> Int {
  guard isCount3398(resident), isCount3398(incoming), incoming < 499_000 else {
    throw fail3398("Invalid or unadmittable resource count")
  }
  return max(0, resident - (498_999 - incoming))
}

func toolFinishReason3398(toolsDeclared: Bool, result: String) -> String {
  if result == "none" || !toolsDeclared { return "stop" }
  return result == "valid" ? "tool_calls" : "invalid_tool_call"
}

private func hasReferences3398(active: Int, queued: Int, checkpoints: Int) throws -> Bool {
  guard ([active, queued, checkpoints].allSatisfy { isCount3398($0) }) else {
    throw fail3398("Invalid cache reference count")
  }
  return [active, queued, checkpoints].contains { $0 > 0 }
}

func cacheDisposition3398(keepCacheInRam: String, defaultKeep: Bool, active: Int, queued: Int, checkpoints: Int) throws -> String {
  guard ["inherit", "on", "off"].contains(keepCacheInRam) else { throw fail3398("Invalid cache policy") }
  let referenced = try hasReferences3398(active: active, queued: queued, checkpoints: checkpoints)
  return referenced || keepCacheInRam == "on" || (keepCacheInRam == "inherit" && defaultKeep) ? "retain" : "spill"
}

struct CacheMember3398: Equatable, Sendable {
  let kind: String
  let rank: Int
  let length: Int
  let absoluteOffset: Int?
}

func cachedSequenceLength3398(_ members: [CacheMember3398], previousLength: Int = 0) throws -> Int {
  guard isCount3398(previousLength) else { throw fail3398("Invalid prior sequence length") }
  var lengths = Set<Int>()
  for member in members {
    guard isCount3398(member.length),
          member.absoluteOffset == nil || isCount3398(member.absoluteOffset!, member.length) else {
      throw fail3398("Invalid cache length or absolute offset")
    }
    switch member.kind {
    case "RotatingKVCache":
      if let offset = member.absoluteOffset { lengths.insert(offset) }
    case "KVCache", "BatchKVCache":
      if let offset = member.absoluteOffset, offset != member.length {
        throw fail3398("Full cache and absolute offset disagree")
      }
      lengths.insert(member.length)
    default:
      throw fail3398("Unknown cache member")
    }
  }
  guard let length = lengths.first, lengths.count == 1, length >= previousLength,
        members.allSatisfy({ $0.length <= length }) else {
    throw fail3398("Missing, inconsistent or regressed global sequence length")
  }
  return length
}

struct WriteSavings3398: Equatable, Sendable {
  let writtenBytes: Int
  let avoidedBytes: Int
  let avoidedFraction: Double
}

func writeSavings3398(baselineBytes: Int, writtenBytes: Int) throws -> WriteSavings3398 {
  guard isCount3398(baselineBytes), isCount3398(writtenBytes), writtenBytes <= baselineBytes else {
    throw fail3398("Invalid cache write accounting")
  }
  let avoided = baselineBytes - writtenBytes
  return .init(writtenBytes: writtenBytes, avoidedBytes: avoided,
               avoidedFraction: baselineBytes == 0 ? 0 : Double(avoided) / Double(baselineBytes))
}

struct BoundarySnapshot3398: Equatable, Sendable {
  let skip: Bool
  let writtenBytes: Int
  let avoidedBytes: Int
  let avoidedFraction: Double
}

func boundarySnapshot3398(members: [CacheMember3398], durableDeltas: Bool, snapshotBytes: Int, deltaBytes: Int) throws -> BoundarySnapshot3398 {
  _ = try cachedSequenceLength3398(members)
  let skip = durableDeltas && members.allSatisfy { $0.rank == 4 && ($0.kind == "KVCache" || $0.kind == "BatchKVCache") }
  guard isCount3398(snapshotBytes), isCount3398(deltaBytes) else {
    throw fail3398("Invalid snapshot or delta size")
  }
  let baseline = snapshotBytes + deltaBytes
  let savings = try writeSavings3398(baselineBytes: baseline, writtenBytes: skip ? deltaBytes : baseline)
  return .init(skip: skip, writtenBytes: savings.writtenBytes, avoidedBytes: savings.avoidedBytes,
               avoidedFraction: savings.avoidedFraction)
}

func engramReadAhead3398(_ verifyRows: [[Int]], start: Int, count: Int) throws -> [Int] {
  guard isCount3398(start), isCount3398(count, 1), count <= verifyRows.count - start else {
    throw fail3398("Invalid Engram verify window")
  }
  var rows = Set<Int>()
  for position in verifyRows[start..<(start + count)] {
    for row in position {
      guard isCount3398(row) else { throw fail3398("Invalid Engram row") }
      rows.insert(row)
    }
  }
  return rows.sorted()
}

private func sha256Hex3398(_ data: Data) -> String {
  SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

private func sha256Hex3398(_ string: String) -> String { sha256Hex3398(Data(string.utf8)) }

private func isDigest3398(_ value: String) -> Bool {
  value.count == 64 && value.allSatisfy { $0.isHexDigit && !$0.isUppercase }
}

struct Checkpoint3398: Equatable, Sendable {
  let context: String
  let tokens: Int
  let bytes: Int
  let contentHash: String
  let parent: String?
}

private func jsonString3398(_ value: String) -> String {
  var result = "\""
  for scalar in value.unicodeScalars {
    switch scalar {
    case "\"": result += "\\\""
    case "\\": result += "\\\\"
    case "\n": result += "\\n"
    case "\r": result += "\\r"
    case "\t": result += "\\t"
    default:
      if scalar.value < 0x20 { result += String(format: "\\u%04x", scalar.value) } else { result.unicodeScalars.append(scalar) }
    }
  }
  return result + "\""
}

private func manifest3398(_ checkpoint: Checkpoint3398) throws -> String {
  guard !checkpoint.context.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        isCount3398(checkpoint.tokens, 1), isCount3398(checkpoint.bytes, 1),
        isDigest3398(checkpoint.contentHash),
        checkpoint.parent == nil || isDigest3398(checkpoint.parent!) else {
    throw fail3398("Invalid cache checkpoint manifest")
  }
  let parent = checkpoint.parent.map { "\"\($0)\"" } ?? "null"
  return "{\"version\":1,\"context\":\(jsonString3398(checkpoint.context)),\"tokens\":\(checkpoint.tokens),\"bytes\":\(checkpoint.bytes),\"contentHash\":\"\(checkpoint.contentHash)\",\"parent\":\(parent)}"
}

struct EncodedCheckpoint3398: Equatable, Sendable {
  let id: String
  let checkpoint: Checkpoint3398
  let prepare: String
  let commit: String
}

func encodeCheckpoint3398(context: String, tokens: Int, data: Data, parent: String?) throws -> EncodedCheckpoint3398 {
  let checkpoint = Checkpoint3398(context: context, tokens: tokens, bytes: data.count,
                                  contentHash: sha256Hex3398(data), parent: parent)
  let body = try manifest3398(checkpoint)
  let id = sha256Hex3398(body)
  return .init(id: id, checkpoint: checkpoint, prepare: body + "\n", commit: "commit:\(id)\n")
}

struct RecoveredCheckpoints3398: Equatable, Sendable {
  let latest: Checkpoint3398?
  let latestId: String?
  let safeBytes: Int
  let damagedTail: Bool
}

func recoverCheckpoints3398(_ wal: String, context: String, read: (String) -> Data?) -> RecoveredCheckpoints3398 {
  let chars = Array(wal)
  var offset = 0
  var latest: Checkpoint3398?
  var latestId: String?
  while offset < chars.count {
    guard let manifestEnd = chars[offset...].firstIndex(of: "\n") else { break }
    guard let commitEnd = chars[(manifestEnd + 1)...].firstIndex(of: "\n") else { break }
    let body = String(chars[offset..<manifestEnd])
    let id = sha256Hex3398(body)
    guard String(chars[(manifestEnd + 1)..<commitEnd]) == "commit:\(id)" else { break }
    let checkpoint: Checkpoint3398
    do {
      guard let object = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
            let parsedContext = object["context"] as? String,
            let tokens = object["tokens"] as? Int, let bytes = object["bytes"] as? Int,
            let contentHash = object["contentHash"] as? String,
            let version = object["version"] as? Int, version == 1,
            let parentValue = object["parent"], parentValue is NSNull || parentValue is String,
            (try? manifest3398(Checkpoint3398(context: parsedContext, tokens: tokens, bytes: bytes,
                                              contentHash: contentHash,
                                              parent: parentValue is NSNull ? nil : parentValue as? String))) == body else {
        break
      }
      checkpoint = Checkpoint3398(context: parsedContext, tokens: tokens, bytes: bytes,
                                  contentHash: contentHash,
                                  parent: parentValue is NSNull ? nil : parentValue as? String)
    } catch { break }
    guard checkpoint.context == context, checkpoint.parent == latestId,
          checkpoint.tokens > (latest?.tokens ?? 0) else { break }
    guard let data = read(checkpoint.contentHash), data.count == checkpoint.bytes,
          sha256Hex3398(data) == checkpoint.contentHash else { break }
    latest = checkpoint
    latestId = id
    offset = commitEnd + 1
  }
  let safePrefix = String(chars.prefix(offset))
  return .init(latest: latest, latestId: latestId, safeBytes: safePrefix.utf8.count, damagedTail: offset != chars.count)
}

func releasableSwaBytes3398(bytes: Int, active: Int, queued: Int, checkpoints: Int) throws -> Int {
  guard isCount3398(bytes) else { throw fail3398("Invalid SWA allocation") }
  return try hasReferences3398(active: active, queued: queued, checkpoints: checkpoints) ? 0 : bytes
}

private func be32(_ bytes: [UInt8], _ offset: Int) -> Int {
  (Int(bytes[offset]) << 24) | (Int(bytes[offset + 1]) << 16) | (Int(bytes[offset + 2]) << 8) | Int(bytes[offset + 3])
}

private func be16(_ bytes: [UInt8], _ offset: Int) -> Int { (Int(bytes[offset]) << 8) | Int(bytes[offset + 1]) }

private func ascii(_ bytes: [UInt8], _ start: Int, _ end: Int) -> String {
  String(decoding: bytes[start..<end], as: UTF8.self)
}

private func pngSize3398(_ bytes: [UInt8]) throws -> (Int, Int) {
  let magic: [UInt8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  guard bytes.count >= 45, Array(bytes.prefix(8)) == magic, be32(bytes, 8) == 13,
        ascii(bytes, 12, 16) == "IHDR" else { throw fail3398("Invalid PNG signature or structure") }
  var offset = 33
  var data = false
  while offset + 12 <= bytes.count {
    let size = be32(bytes, offset)
    let kind = ascii(bytes, offset + 4, offset + 8)
    let end = offset + size + 12
    if end > bytes.count || kind == "IHDR" { break }
    if kind == "IDAT" && size > 0 { data = true }
    if kind == "IEND" && size == 0 && data && end == bytes.count {
      return (be32(bytes, 16), be32(bytes, 20))
    }
    offset = end
  }
  throw fail3398("Invalid PNG signature or structure")
}

private func jpegSize3398(_ bytes: [UInt8]) throws -> (Int, Int) {
  guard bytes.count >= 4, be16(bytes, 0) == 0xffd8, be16(bytes, bytes.count - 2) == 0xffd9 else {
    throw fail3398("Invalid JPEG signature")
  }
  var size: (Int, Int)?
  var offset = 2
  while offset + 4 < bytes.count {
    guard bytes[offset] == 0xff else { break }
    offset += 1
    while offset < bytes.count && bytes[offset] == 0xff { offset += 1 }
    guard offset < bytes.count else { break }
    let marker = bytes[offset]
    offset += 1
    guard offset + 2 <= bytes.count else { break }
    let length = be16(bytes, offset)
    guard length >= 2, offset + length <= bytes.count - 2 else { break }
    if marker == 0xc0 || marker == 0xc1 || marker == 0xc2 {
      guard size == nil, length >= 8 else { break }
      size = (be16(bytes, offset + 5), be16(bytes, offset + 3))
    }
    if marker == 0xda, let found = size, length >= 6, offset + length < bytes.count - 2 { return found }
    offset += length
  }
  throw fail3398("Invalid JPEG frame or scan")
}

struct SanitizedVision3398: Equatable, Sendable {
  let mime: String
  let width: Int
  let height: Int
  let bytes: Data
}

func sanitizeVision3398(mime: String, base64: String, maxBytes: Int, maxDimension: Int, maxPixels: Int) throws -> SanitizedVision3398 {
  guard mime == "image/png" || mime == "image/jpeg" else { throw fail3398("Unsupported vision MIME") }
  guard ([maxBytes, maxDimension, maxPixels].allSatisfy { isCount3398($0, 1) }) else {
    throw fail3398("Invalid vision limits")
  }
  let encoded = base64.filter { !"\t\n\r ".contains($0) }
  var unpadded = encoded
  while unpadded.hasSuffix("=") { unpadded.removeLast() }
  let padding = encoded.count - unpadded.count
  let charsetOK = unpadded.allSatisfy { $0.isLetter || $0.isNumber || $0 == "+" || $0 == "/" || $0 == "-" || $0 == "_" }
  let mixed = (unpadded.contains("+") || unpadded.contains("/")) && (unpadded.contains("-") || unpadded.contains("_"))
  guard charsetOK, !mixed, unpadded.count % 4 != 1, padding <= 2, !(padding > 0 && encoded.count % 4 != 0) else {
    throw fail3398("Malformed vision base64")
  }
  guard unpadded.count * 3 / 4 <= maxBytes else { throw fail3398("Vision payload exceeds decoded cap") }
  let normalized = unpadded.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
  var padded = normalized
  while padded.count % 4 != 0 { padded += "=" }
  guard let bytes = Data(base64Encoded: padded) else { throw fail3398("Noncanonical vision base64") }
  guard bytes.base64EncodedString().replacingOccurrences(of: "=", with: "") == normalized else {
    throw fail3398("Noncanonical vision base64")
  }
  let dimensions = try (mime == "image/png" ? pngSize3398([UInt8](bytes)) : jpegSize3398([UInt8](bytes)))
  guard isCount3398(dimensions.0, 1), isCount3398(dimensions.1, 1),
        dimensions.0 <= maxDimension, dimensions.1 <= maxDimension,
        dimensions.0 <= maxPixels / dimensions.1 else {
    throw fail3398("Vision dimensions exceed limits")
  }
  return .init(mime: mime, width: dimensions.0, height: dimensions.1, bytes: bytes)
}

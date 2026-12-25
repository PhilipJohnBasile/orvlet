// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon

/// Measurement only (rows 2311 and 2297, specs/orvlet-engine-mtp-speculation.md, "Plain-schedule
/// prompt forwards"): what one generation route computed, so two routes can be compared bit for
/// bit. A route reports its cache at the prompt's end and every logits row it sampled from. Nothing
/// is recorded unless a test installs a probe; a served request never has one.
final class NativeRouteIdentityProbe: @unchecked Sendable {
  struct Row: Sendable, Equatable {
    /// SHA-256 over the row's dtype, shape and raw bytes.
    let digest: String
    let token: Int
    let top: Float
    let second: Float
  }

  struct Record: Sendable {
    var route = ""
    var model = ""
    var promptTokens = 0
    /// The forward sizes the route planned for the prompt, when it planned them itself.
    var schedule: String?
    var prefillStep = 0
    var layerKinds: [String] = []
    var layerOffsets: [Int] = []
    /// One SHA-256 per cache layer over every state array's dtype, shape and raw bytes.
    var layerDigests: [String] = []
    var rows: [Row] = []
    var widths: [Int] = []
  }

  private static let installLock = NSLock()
  nonisolated(unsafe) private static var installed: NativeRouteIdentityProbe?
  static var current: NativeRouteIdentityProbe? { installLock.withLock { installed } }
  static func install(_ probe: NativeRouteIdentityProbe?) { installLock.withLock { installed = probe } }

  private let lock = NSLock()
  private var record = Record()
  private var finished: [Record] = []

  /// Starts a record for the request that is about to generate.
  func begin(route: String, model: any LanguageModel, promptTokens: Int, schedule: String?, prefillStep: Int) {
    lock.withLock {
      record = Record(route: route, model: String(describing: type(of: model)), promptTokens: promptTokens,
        schedule: schedule, prefillStep: prefillStep)
    }
  }

  /// The cache as the route left it after the prompt, before any generated token is fed back.
  func promptEnded(cache: [KVCache]) {
    let kinds = cache.map { String(describing: type(of: $0)) }
    let offsets = cache.map(\.offset)
    let digests = cache.map { Self.digest($0.state) }
    lock.withLock {
      record.layerKinds = kinds; record.layerOffsets = offsets; record.layerDigests = digests
    }
  }

  func roundWidth(_ width: Int) { lock.withLock { record.widths.append(width) } }

  /// Closes the record of the request that just finished and returns it.
  @discardableResult func end() -> Record {
    lock.withLock {
      finished.append(record)
      return record
    }
  }

  var records: [Record] { lock.withLock { finished } }

  /// The processor a route appends last: it reads every logits row the route samples from.
  func processor() -> Recorder { Recorder(probe: self) }

  fileprivate func sampled(_ row: Row) { lock.withLock { record.rows.append(row) } }

  static func digest(_ arrays: [MLXArray]) -> String {
    var hasher = SHA256()
    for array in arrays {
      hasher.update(data: Data("\(array.dtype)\(array.shape)".utf8))
      hasher.update(data: array.asData(access: .copy).data)
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  /// Pairs each processed row with the token sampled from it. A class, so the iterator's copies
  /// share one record.
  final class Recorder: LogitProcessor, @unchecked Sendable {
    private let probe: NativeRouteIdentityProbe
    private let lock = NSLock()
    private var pending: (digest: String, top: Float, second: Float)?

    fileprivate init(probe: NativeRouteIdentityProbe) { self.probe = probe }

    func prompt(_ prompt: MLXArray) {}

    func process(logits: MLXArray) -> MLXArray {
      let values = logits.asType(.float32).asArray(Float.self)
      var top = -Float.infinity, second = -Float.infinity
      for value in values {
        if value > top { second = top; top = value } else if value > second { second = value }
      }
      let digest = NativeRouteIdentityProbe.digest([logits])
      lock.withLock { pending = (digest, top, second) }
      return logits
    }

    func didSample(token: MLXArray) {
      let taken = lock.withLock { () -> (digest: String, top: Float, second: Float)? in
        defer { pending = nil }
        return pending
      }
      guard let taken else { return }
      probe.sampled(Row(digest: taken.digest, token: token.item(Int.self), top: taken.top, second: taken.second))
    }

    func copy() -> Recorder { self }
  }
}

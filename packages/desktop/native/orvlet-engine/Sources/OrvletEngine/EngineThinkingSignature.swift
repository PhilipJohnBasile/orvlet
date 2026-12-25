// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

/// Opaque carriers for Anthropic thinking blocks on `/v1/messages`
/// (specs/orvlet-engine.md, "Messages API thinking blocks", row 2204).
///
/// A thinking block carries an HMAC-SHA256 signature over its text with a key generated for this
/// engine process; a follow-up that resends the block is accepted only while the signature matches,
/// so a client cannot substitute reasoning text under an old signature. A redacted block carries the
/// text sealed with AES-256-GCM under the same process key, so resending it renders the same prompt
/// while the client only ever sees opaque bytes. Neither the key nor the reasoning is logged.
enum EngineThinkingSignature {
  private static let key = SymmetricKey(size: .bits256)

  static func signature(for text: String) -> String {
    let code = HMAC<SHA256>.authenticationCode(for: Data(text.utf8), using: key)
    return base64URL(Data(code))
  }

  static func verify(_ signature: String, for text: String) -> Bool {
    guard let received = data(base64URL: signature) else { return false }
    return HMAC<SHA256>.isValidAuthenticationCode(received, authenticating: Data(text.utf8), using: key)
  }

  /// The opaque `data` of a `redacted_thinking` block for this text.
  static func redactedData(for text: String) -> String {
    guard let sealed = try? AES.GCM.seal(Data(text.utf8), using: key) else { return "" }
    return sealed.combined.map { $0.base64EncodedString() } ?? ""
  }

  /// The text of a redacted block this process sealed; nil for a foreign or tampered block.
  static func openRedacted(_ data: String) -> String? {
    guard let raw = Data(base64Encoded: data), let box = try? AES.GCM.SealedBox(combined: raw),
      let opened = try? AES.GCM.open(box, using: key) else { return nil }
    return String(decoding: opened, as: UTF8.self)
  }

  private static func base64URL(_ data: Data) -> String {
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }

  private static func data(base64URL value: String) -> Data? {
    var text = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    text += String(repeating: "=", count: (4 - text.count % 4) % 4)
    return Data(base64Encoded: text)
  }
}

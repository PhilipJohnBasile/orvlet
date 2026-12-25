// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Modified by Orvlet: bounded Swift parser and throwing original character-map lookups.
// See third-party/t5-adapter-NOTICE.md for source and full license notices.
// Swift adaptation of the Apache-2.0 spm_precompiled 0.1.4 and Hugging Face tokenizers
// precompiled normalizer algorithms. Modified: bounded parsing and throwing lookups.

import Foundation

struct NativeT5Normalizer {
  private let trie: [UInt32]
  private let replacements: [UInt8]

  init(base64: String) throws {
    guard let bytes = Data(base64Encoded: base64), bytes.count >= 8, bytes.count <= 4 << 20 else { throw Self.invalid() }
    func word(_ at: Int) -> UInt32 {
      (0..<4).reduce(UInt32(0)) { $0 | UInt32(bytes[at + $1]) << ($1 * 8) }
    }
    let size = Int(word(0))
    guard size >= 4, size.isMultiple(of: 4), size < bytes.count - 4 else { throw Self.invalid() }
    trie = stride(from: 4, to: size + 4, by: 4).map(word)
    replacements = Array(bytes[(size + 4)...])
    guard String(bytes: replacements, encoding: .utf8) != nil, replacements.last == 0 else { throw Self.invalid() }
  }

  /// Mirrors the original fast tokenizer's grapheme-then-scalar normalization.
  func normalize(_ input: String) throws -> String {
    var output = ""
    for grapheme in input {
      let part = String(grapheme)
      if part.utf8.count < 6, let mapped = try transform(part) {
        output += mapped
      } else {
        for scalar in part.unicodeScalars {
          let text = String(scalar)
          output += try transform(text) ?? text
        }
      }
      guard output.utf8.count <= 131_072 else { throw Self.invalid() }
    }
    return output
  }

  private func transform(_ key: String) throws -> String? {
    func offset(_ unit: UInt32) -> Int { Int(unit >> 10) << Int((unit & (1 << 9)) >> 6) }
    var node = offset(trie[0])
    for byte in key.utf8 {
      if byte == 0 { break }
      node ^= Int(byte)
      guard trie.indices.contains(node) else { throw Self.invalid() }
      let unit = trie[node]
      guard unit & ((1 << 31) | 0xff) == UInt32(byte) else { return nil }
      node ^= offset(unit)
      if (unit >> 8) & 1 == 1 {
        guard trie.indices.contains(node) else { throw Self.invalid() }
        let start = Int(trie[node] & 0x7fff_ffff)
        guard replacements.indices.contains(start),
          let end = replacements[start...].firstIndex(of: 0),
          let value = String(bytes: replacements[start..<end], encoding: .utf8) else { throw Self.invalid() }
        // The reference deliberately uses its first common-prefix match.
        return value
      }
    }
    return nil
  }
  private static func invalid() -> HF2000T5Failure { .invalid("The original T5 character normalization map is invalid.") }
}

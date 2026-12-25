// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation

/// JSONSerialization loses object order. This bounded walk preserves wire order and rejects
/// duplicate keys before typed decisions run. JSON syntax is validated by Foundation first.
struct SystemOneKeyOrder {
  private let bytes: [UInt8]
  private var offset = 0
  private(set) var objects: [[String]: [String]] = [:]
  init(_ body: Data) throws {
    bytes = Array(body)
    try value([])
  }
  private mutating func whitespace() { while offset < bytes.count && [9, 10, 13, 32].contains(bytes[offset]) { offset += 1 } }
  private mutating func string() throws -> String {
    whitespace(); let start = offset; offset += 1
    while offset < bytes.count {
      let byte = bytes[offset]; offset += 1
      if byte == 92 { offset += 1 }
      else if byte == 34 { break }
    }
    return try JSONSerialization.jsonObject(with: Data(bytes[start..<offset]), options: [.fragmentsAllowed]) as! String
  }
  private mutating func value(_ path: [String]) throws {
    whitespace()
    guard offset < bytes.count, path.count <= 64 else { throw LocalAPIInputError.invalid("System One JSON nesting exceeds 64 levels.") }
    switch bytes[offset] {
    case 123:
      offset += 1; whitespace(); var keys: [String] = []
      if bytes[offset] != 125 {
        while true {
          let key = try string()
          guard !keys.contains(key) else { throw LocalAPIInputError.invalid("System One objects must not contain duplicate keys.") }
          keys.append(key); whitespace(); offset += 1
          try value(path + [key]); whitespace()
          if bytes[offset] == 125 { break }; offset += 1
        }
      }
      offset += 1; objects[path] = keys
    case 91:
      offset += 1; whitespace(); var index = 0
      if bytes[offset] != 93 {
        while true {
          try value(path + [String(index)]); index += 1; whitespace()
          if bytes[offset] == 93 { break }; offset += 1
        }
      }
      offset += 1
    case 34: _ = try string()
    default: while offset < bytes.count && ![9, 10, 13, 32, 44, 93, 125].contains(bytes[offset]) { offset += 1 }
    }
  }
}

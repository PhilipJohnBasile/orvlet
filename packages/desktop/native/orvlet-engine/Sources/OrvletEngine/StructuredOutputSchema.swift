// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// What a structured request asks the model to produce (specs/orvlet-engine-structured-output.md).
public enum LocalResponseFormat: Sendable, Equatable {
  /// Any JSON object (OpenAI `json_object`, Ollama `format: "json"`).
  case jsonObject
  /// A JSON value matching a schema in the supported subset. `schema` is the canonical JSON text of
  /// the client's schema (sorted keys), already compiled once to check it.
  case jsonSchema(schema: String)
  /// Text a regular expression matches completely (`guided_regex`; "Regular-expression output").
  case regex(pattern: String)

  /// The compiled JSON constraint. Compiling cannot fail for a value the request parser accepted.
  func compiled() throws -> StructuredSchema {
    switch self {
    case .jsonObject: return StructuredSchema.anyObject
    case .jsonSchema(let text): return try StructuredSchema(json: Data(text.utf8))
    case .regex: throw LocalAPIInputError.invalid("A regular expression is not a JSON schema.")
    }
  }

  /// The token-level matcher for this format.
  func matcher() throws -> StructuredOutputMatcher {
    if case .regex(let pattern) = self { return StructuredOutputMatcher(regex: try RegexGrammar.compiled(pattern)) }
    return StructuredOutputMatcher(schema: try compiled())
  }

  /// Whether a complete answer satisfies the format (the independent check after generation).
  func validate(text: String) -> Bool {
    if case .regex(let pattern) = self { return (try? RegexGrammar.compiled(pattern))?.matches(text) == true }
    return (try? compiled())?.validate(text: text) == true
  }

  /// The instruction added to the system message.
  var instruction: String { instruction(thinking: false) }

  func instruction(thinking: Bool) -> String {
    let lead = thinking ? "Think step by step first, and after thinking respond only with" : "Respond only with"
    return switch self {
    case .jsonObject: "\(lead) a JSON object."
    case .jsonSchema(let schema): "\(lead) a JSON value that matches this JSON Schema: \(schema)"
    case .regex(let pattern): "\(lead) text that matches this regular expression: \(pattern)"
    }
  }
}

/// A JSON Schema in the supported subset, compiled to a graph of nodes that both the token-level
/// matcher (`StructuredOutputMatcher`) and the independent validator below read.
/// Anything outside the subset is refused with the keyword and its location, never ignored.
struct StructuredSchema: Sendable, Equatable {
  struct Property: Sendable, Equatable {
    let name: String
    /// The key as the generator writes it: its JSON string encoding, quotes included.
    let encodedKey: [UInt8]
    let node: Int
    let required: Bool
  }

  enum Extra: Sendable, Equatable {
    case forbidden
    case schema(Int)
  }

  enum Node: Sendable, Equatable {
    case union([Int])
    /// `generatesExtra`: undeclared keys may be generated (an object without `properties`).
    case object(properties: [Property], extra: Extra, generatesExtra: Bool)
    case array(items: Int, minItems: Int, maxItems: Int?)
    case string(minLength: Int, maxLength: Int?)
    case number
    case integer(minimum: Int64?, maximum: Int64?)
    /// Canonical JSON encodings (`enum`, `const`, `true`/`false`, `null`).
    case literals([[UInt8]])
  }

  /// Fixed nodes every schema starts with, so "any JSON value" needs no special case.
  static let anyNode = 0, anyObjectNode = 1, anyArrayNode = 2
  static let maximumNodes = 2048
  static let maximumSchemaBytes = 64 * 1024
  static let maximumDepth = 32
  /// Integer bounds must be exact in a double and in the matcher's arithmetic.
  static let integerLimit: Int64 = 1 << 53

  private(set) var nodes: [Node]
  private(set) var root: Int

  static let supportedKeywords: Set<String> = [
    "type", "properties", "required", "additionalProperties", "items", "minItems", "maxItems",
    "minLength", "maxLength", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "enum",
    "const", "anyOf", "allOf", "$ref", "$defs", "definitions",
  ]
  static let annotationKeywords: Set<String> = [
    "title", "description", "default", "examples", "$schema", "$id", "$comment", "deprecated",
    "readOnly", "writeOnly",
  ]

  static let anyObject: StructuredSchema = {
    var schema = StructuredSchema(nodes: [], root: 0)
    schema.addFixedNodes()
    schema.root = anyObjectNode
    return schema
  }()

  private init(nodes: [Node], root: Int) { self.nodes = nodes; self.root = root }

  private mutating func addFixedNodes() {
    // 0 any, 1 object, 2 array, 3 string, 4 number, 5 booleans, 6 null
    nodes = [
      .union([1, 2, 3, 4, 5, 6]),
      .object(properties: [], extra: .schema(0), generatesExtra: true),
      .array(items: 0, minItems: 0, maxItems: nil),
      .string(minLength: 0, maxLength: nil),
      .number,
      .literals([Array("true".utf8), Array("false".utf8)]),
      .literals([Array("null".utf8)]),
    ]
  }

  /// Compiles a schema document (a JSON object or boolean).
  init(json: Data) throws {
    guard json.count <= Self.maximumSchemaBytes else {
      throw Self.refuse("The JSON Schema exceeds \(Self.maximumSchemaBytes / 1024) KiB.")
    }
    let document: Any
    do { document = try JSONSerialization.jsonObject(with: json, options: [.fragmentsAllowed]) }
    catch { throw Self.refuse("The JSON Schema is not valid JSON.") }
    try self.init(document: document)
  }

  init(document: Any) throws {
    nodes = []; root = 0
    addFixedNodes()
    var compiler = Compiler(document: document, nodes: nodes)
    root = try compiler.compile(document, path: "#", depth: 0)
    nodes = compiler.nodes
  }

  static func refuse(_ message: String) -> LocalAPIInputError { .invalid(message) }

  // MARK: Compiler

  private struct Compiler {
    let document: Any
    var nodes: [Node]
    var references: [String: Int] = [:]

    init(document: Any, nodes: [Node]) { self.document = document; self.nodes = nodes }

    mutating func allocate() throws -> Int {
      guard nodes.count < StructuredSchema.maximumNodes else {
        throw StructuredSchema.refuse("The JSON Schema has more than \(StructuredSchema.maximumNodes) subschemas.")
      }
      nodes.append(.union([]))
      return nodes.count - 1
    }

    mutating func compile(_ schema: Any, path: String, depth: Int) throws -> Int {
      guard depth <= StructuredSchema.maximumDepth else {
        throw StructuredSchema.refuse("The JSON Schema nests deeper than \(StructuredSchema.maximumDepth) levels at \(path).")
      }
      if let flag = schema as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID() {
        guard flag.boolValue else { throw StructuredSchema.refuse("The false schema at \(path) accepts nothing and cannot be generated.") }
        return StructuredSchema.anyNode
      }
      guard let object = schema as? [String: Any] else {
        throw StructuredSchema.refuse("The subschema at \(path) must be an object or a boolean.")
      }
      for key in object.keys where !StructuredSchema.supportedKeywords.contains(key) && !StructuredSchema.annotationKeywords.contains(key) {
        throw StructuredSchema.refuse("The JSON Schema keyword '\(key)' at \(path) is not supported for structured output. Supported: \(StructuredSchema.supportedKeywords.sorted().joined(separator: ", ")).")
      }
      let constraints = Set(object.keys).subtracting(StructuredSchema.annotationKeywords).subtracting(["$defs", "definitions"])
      if let reference = object["$ref"] {
        guard constraints == ["$ref"] else { throw combined("$ref", path) }
        guard let pointer = reference as? String else { throw StructuredSchema.refuse("$ref at \(path) must be a string.") }
        return try resolve(pointer, from: path, depth: depth)
      }
      if let anyOf = object["anyOf"] {
        guard constraints == ["anyOf"] else { throw combined("anyOf", path) }
        guard let list = anyOf as? [Any], !list.isEmpty else { throw StructuredSchema.refuse("anyOf at \(path) must be a non-empty list.") }
        let index = try allocate()
        let alternatives = try list.enumerated().map { try compile($1, path: "\(path)/anyOf/\($0)", depth: depth + 1) }
        nodes[index] = .union(alternatives)
        return index
      }
      if let allOf = object["allOf"] {
        guard constraints == ["allOf"] else { throw combined("allOf", path) }
        guard let list = allOf as? [Any], list.count == 1 else {
          throw StructuredSchema.refuse("allOf at \(path) is supported only with exactly one subschema.")
        }
        return try compile(list[0], path: "\(path)/allOf/0", depth: depth + 1)
      }
      let types = try declaredTypes(object, path: path)
      if object["const"] != nil || object["enum"] != nil {
        return try literals(object, types: types, path: path)
      }
      if types.isEmpty { return StructuredSchema.anyNode }
      if types.count == 1 { return try node(for: types[0], object, path: path, depth: depth) }
      let index = try allocate()
      let alternatives = try types.map { try node(for: $0, object, path: path, depth: depth) }
      nodes[index] = .union(alternatives)
      return index
    }

    func combined(_ keyword: String, _ path: String) -> LocalAPIInputError {
      StructuredSchema.refuse("\(keyword) at \(path) cannot be combined with other constraint keywords; put the constraints inside its subschemas.")
    }

    /// The listed types, or the type the constraint keywords imply when `type` is absent.
    func declaredTypes(_ object: [String: Any], path: String) throws -> [String] {
      let known = ["object", "array", "string", "number", "integer", "boolean", "null"]
      if let value = object["type"] {
        let list: [Any] = (value as? [Any]) ?? [value]
        guard !list.isEmpty else { throw StructuredSchema.refuse("type at \(path) must not be empty.") }
        var result: [String] = []
        for item in list {
          guard let name = item as? String, known.contains(name) else { throw StructuredSchema.refuse("type at \(path) must name JSON types (\(known.joined(separator: ", "))).") }
          if !result.contains(name) { result.append(name) }
        }
        return result
      }
      if ["properties", "required", "additionalProperties"].contains(where: { object[$0] != nil }) { return ["object"] }
      if ["items", "minItems", "maxItems"].contains(where: { object[$0] != nil }) { return ["array"] }
      if ["minLength", "maxLength"].contains(where: { object[$0] != nil }) { return ["string"] }
      if ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"].contains(where: { object[$0] != nil }) { return ["number"] }
      return []
    }

    mutating func literals(_ object: [String: Any], types: [String], path: String) throws -> Int {
      var values: [Any] = []
      if let constant = object["const"] { values.append(constant) }
      if let list = object["enum"] {
        guard let list = list as? [Any], !list.isEmpty else { throw StructuredSchema.refuse("enum at \(path) must be a non-empty list.") }
        values = object["const"] == nil ? list : values.filter { value in list.contains { StructuredSchema.equal($0, value) } }
      }
      var encoded: [[UInt8]] = []
      for value in values where types.isEmpty || types.contains(where: { StructuredSchema.matchesType($0, value) }) {
        let bytes = try StructuredSchema.canonical(value)
        if !encoded.contains(bytes) { encoded.append(bytes) }
      }
      guard !encoded.isEmpty else { throw StructuredSchema.refuse("enum/const at \(path) has no value its type allows.") }
      let index = try allocate()
      nodes[index] = .literals(encoded)
      return index
    }

    mutating func node(for type: String, _ object: [String: Any], path: String, depth: Int) throws -> Int {
      switch type {
      case "boolean": return 5
      case "null": return 6
      case "string":
        let minimum = try count(object, "minLength", path) ?? 0
        let maximum = try count(object, "maxLength", path)
        if let maximum, maximum < minimum { throw StructuredSchema.refuse("minLength exceeds maxLength at \(path).") }
        if minimum == 0, maximum == nil { return 3 }
        let index = try allocate()
        nodes[index] = .string(minLength: minimum, maxLength: maximum)
        return index
      case "number":
        for key in ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] where object[key] != nil {
          throw StructuredSchema.refuse("\(key) at \(path) is supported for type integer only, not number.")
        }
        return 4
      case "integer":
        var lower: Int64?, upper: Int64?
        if let value = try bound(object, "minimum", path) { lower = Int64(value.rounded(.up)) }
        if let value = try bound(object, "exclusiveMinimum", path) { lower = max(lower ?? .min, Int64(value.rounded(.down)) + 1) }
        if let value = try bound(object, "maximum", path) { upper = Int64(value.rounded(.down)) }
        if let value = try bound(object, "exclusiveMaximum", path) { upper = min(upper ?? .max, Int64(value.rounded(.up)) - 1) }
        if let lower, let upper, lower > upper { throw StructuredSchema.refuse("The integer bounds at \(path) admit no value.") }
        let index = try allocate()
        nodes[index] = .integer(minimum: lower, maximum: upper)
        return index
      case "array":
        if let items = object["items"], items is [Any] { throw StructuredSchema.refuse("Tuple-form items at \(path) are not supported; use one items schema.") }
        let minimum = try count(object, "minItems", path) ?? 0
        let maximum = try count(object, "maxItems", path)
        if let maximum, maximum < minimum { throw StructuredSchema.refuse("minItems exceeds maxItems at \(path).") }
        let index = try allocate()
        let items = try object["items"].map { try compile($0, path: "\(path)/items", depth: depth + 1) } ?? StructuredSchema.anyNode
        nodes[index] = .array(items: items, minItems: minimum, maxItems: maximum)
        return index
      default:
        let index = try allocate()
        guard let declared = (object["properties"] ?? [String: Any]()) as? [String: Any] else {
          throw StructuredSchema.refuse("properties at \(path) must be an object.")
        }
        let required: [String]
        if let value = object["required"] {
          guard let list = value as? [String] else { throw StructuredSchema.refuse("required at \(path) must be a list of strings.") }
          required = list
        } else { required = [] }
        for name in required where declared[name] == nil {
          throw StructuredSchema.refuse("The required property '\(name)' at \(path) is not declared in properties.")
        }
        var properties: [Property] = []
        for name in declared.keys.sorted() {
          let node = try compile(declared[name]!, path: "\(path)/properties/\(name)", depth: depth + 1)
          properties.append(.init(name: name, encodedKey: try StructuredSchema.canonical(name), node: node, required: required.contains(name)))
        }
        let extra: Extra
        switch object["additionalProperties"] {
        case nil: extra = .schema(StructuredSchema.anyNode)
        case let flag as NSNumber where CFGetTypeID(flag) == CFBooleanGetTypeID():
          extra = flag.boolValue ? .schema(StructuredSchema.anyNode) : .forbidden
        case let schema?: extra = .schema(try compile(schema, path: "\(path)/additionalProperties", depth: depth + 1))
        }
        nodes[index] = .object(properties: properties, extra: extra, generatesExtra: properties.isEmpty)
        return index
      }
    }

    func count(_ object: [String: Any], _ key: String, _ path: String) throws -> Int? {
      guard let value = object[key] else { return nil }
      guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue >= 0, number.doubleValue <= 1_000_000, number.doubleValue.rounded() == number.doubleValue
      else { throw StructuredSchema.refuse("\(key) at \(path) must be a non-negative integer.") }
      return number.intValue
    }

    func bound(_ object: [String: Any], _ key: String, _ path: String) throws -> Double? {
      guard let value = object[key] else { return nil }
      guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite,
        abs(number.doubleValue) <= Double(StructuredSchema.integerLimit)
      else { throw StructuredSchema.refuse("\(key) at \(path) must be a number within ±2^53.") }
      return number.doubleValue
    }

    /// A local JSON pointer (`#`, `#/$defs/Name`, …). Recursion is resolved through the index
    /// reserved before the target is compiled.
    mutating func resolve(_ pointer: String, from path: String, depth: Int) throws -> Int {
      if let index = references[pointer] { return index }
      guard pointer == "#" || pointer.hasPrefix("#/") else {
        throw StructuredSchema.refuse("Only local $ref pointers (#/…) are supported; \(path) refers to '\(pointer)'.")
      }
      var target: Any = document
      for raw in pointer.dropFirst(2).split(separator: "/", omittingEmptySubsequences: false) where pointer != "#" {
        let component = raw.replacingOccurrences(of: "~1", with: "/").replacingOccurrences(of: "~0", with: "~")
        if let object = target as? [String: Any], let next = object[component] { target = next }
        else if let array = target as? [Any], let offset = Int(component), array.indices.contains(offset) { target = array[offset] }
        else { throw StructuredSchema.refuse("$ref '\(pointer)' at \(path) does not resolve.") }
      }
      // A reference whose target is itself only a reference would alias forever.
      let index = try allocate()
      references[pointer] = index
      let compiled = try compile(target, path: pointer, depth: depth + 1)
      nodes[index] = .union([compiled])
      return index
    }
  }

  /// Unions nested this deep below a union are not followed (a chain of aliases, not a value).
  static let maximumUnionExpansion = 16

  /// The distinct non-union nodes a union stands for, found breadth first through nested unions
  /// (references, `anyOf`, type lists) at most `maximumUnionExpansion` levels deep. Every node is
  /// visited once, so the cost is bounded by the schema's size even when unions share subschemas.
  func unionLeaves(of start: Int) -> [Int] {
    var visited: Set<Int> = [start], frontier = [start], leaves: [Int] = []
    for _ in 0..<Self.maximumUnionExpansion {
      var next: [Int] = []
      for index in frontier {
        guard case .union(let alternatives) = nodes[index] else { continue }
        for alternative in alternatives where visited.insert(alternative).inserted {
          if case .union = nodes[alternative] { next.append(alternative) } else { leaves.append(alternative) }
        }
      }
      if next.isEmpty { break }
      frontier = next
    }
    return leaves
  }

  // MARK: JSON helpers

  /// The generator's encoding of a JSON value: sorted keys, no whitespace, `/` unescaped, and
  /// fractional numbers in their shortest round-trip form (`0.3`, where JSONSerialization writes
  /// `0.29999999999999999`, which a model would never write and a decision would be forced into).
  static func canonical(_ value: Any) throws -> [UInt8] {
    if containsFraction(value, depth: 0) {
      if let number = value as? NSNumber, !isBoolean(number) { return Array(shortest(number).utf8) }
      if let array = value as? [Any] {
        return Array("[".utf8) + (try array.map { try canonical($0) }.joined(separator: Array(",".utf8))) + Array("]".utf8)
      }
      if let object = value as? [String: Any] {
        let members = try object.keys.sorted().map { key in try canonical(key) + Array(":".utf8) + (try canonical(object[key]!)) }
        return Array("{".utf8) + members.joined(separator: Array(",".utf8)) + Array("}".utf8)
      }
    }
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes, .fragmentsAllowed])
    else { throw refuse("An enum or const value is not valid JSON.") }
    return Array(data)
  }

  /// Whether a value holds a finite, non-integral number anywhere (bounded like the schema).
  private static func containsFraction(_ value: Any, depth: Int) -> Bool {
    guard depth <= maximumDepth else { return false }
    if let number = value as? NSNumber, !isBoolean(number) {
      let double = number.doubleValue
      return double.isFinite && double.rounded() != double
    }
    if let array = value as? [Any] { return array.contains { containsFraction($0, depth: depth + 1) } }
    if let object = value as? [String: Any] { return object.values.contains { containsFraction($0, depth: depth + 1) } }
    return false
  }

  /// A number as JSON: integral values as JSONSerialization writes them, fractions in Swift's
  /// shortest round-trip form (`1e-07` is valid JSON).
  private static func shortest(_ number: NSNumber) -> String {
    let double = number.doubleValue
    guard double.isFinite, double.rounded() != double else {
      return (try? JSONSerialization.data(withJSONObject: number, options: [.fragmentsAllowed])).map { String(decoding: $0, as: UTF8.self) } ?? "\(double)"
    }
    return "\(double)"
  }

  static func isBoolean(_ value: Any) -> Bool {
    (value as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() } ?? false
  }

  static func matchesType(_ type: String, _ value: Any) -> Bool {
    switch type {
    case "object": return value is [String: Any]
    case "array": return value is [Any]
    case "string": return value is String
    case "boolean": return isBoolean(value)
    case "null": return value is NSNull
    case "number": return value is NSNumber && !isBoolean(value)
    case "integer":
      guard let number = value as? NSNumber, !isBoolean(value) else { return false }
      return number.doubleValue.isFinite && number.doubleValue.rounded() == number.doubleValue
    default: return false
    }
  }

  static func equal(_ a: Any, _ b: Any) -> Bool {
    (try? canonical(a)) == (try? canonical(b))
  }

  // MARK: Validator

  /// Parses `text` as JSON and checks it against the schema, independently of the matcher.
  func validate(text: String) -> Bool {
    guard let value = try? JSONSerialization.jsonObject(with: Data(text.utf8), options: [.fragmentsAllowed]) else { return false }
    return validate(value)
  }

  func validate(_ value: Any) -> Bool { validate(value, node: root, depth: 0) }

  private func validate(_ value: Any, node index: Int, depth: Int) -> Bool {
    guard depth <= 2 * Self.maximumDepth + 8 else { return false }
    switch nodes[index] {
    case .union:
      return unionLeaves(of: index).contains { validate(value, node: $0, depth: depth + 1) }
    case .literals(let encodings):
      guard let bytes = try? Self.canonical(value) else { return false }
      return encodings.contains(bytes)
    case .string(let minimum, let maximum):
      guard let text = value as? String else { return false }
      let length = text.unicodeScalars.count
      return length >= minimum && maximum.map { length <= $0 } ?? true
    case .number:
      return Self.matchesType("number", value)
    case .integer(let minimum, let maximum):
      guard Self.matchesType("integer", value), let number = value as? NSNumber else { return false }
      let exact = number.doubleValue
      if let minimum, exact < Double(minimum) { return false }
      if let maximum, exact > Double(maximum) { return false }
      return true
    case .array(let items, let minimum, let maximum):
      guard let array = value as? [Any], array.count >= minimum, maximum.map({ array.count <= $0 }) ?? true else { return false }
      return array.allSatisfy { validate($0, node: items, depth: depth + 1) }
    case .object(let properties, let extra, _):
      guard let object = value as? [String: Any] else { return false }
      for property in properties where property.required && object[property.name] == nil { return false }
      for (key, member) in object {
        if let property = properties.first(where: { $0.name == key }) {
          guard validate(member, node: property.node, depth: depth + 1) else { return false }
        } else {
          guard case .schema(let node) = extra, validate(member, node: node, depth: depth + 1) else { return false }
        }
      }
      return true
    }
  }
}

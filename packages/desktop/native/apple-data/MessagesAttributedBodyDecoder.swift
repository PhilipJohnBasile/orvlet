import Foundation

// This implementation adapts the typedstream parser algorithm from Madrid (MIT).
// See MessagesAttributedBodyDecoder-LICENSE.txt for the required notice.
// Parse Messages' NSArchiver typedstream as bytes; never instantiate classes from chat.db.
enum MessagesAttributedBodyDecoder {
    static let maximumArchiveBytes = 1_048_576
    private static let maximumStringBytes = 262_144, maximumObjects = 4096, maximumTypes = 2048
    private static let maximumSteps = 100_000, maximumDepth = 32, maximumTextChunks = 128

    static func decode(_ data: Data) -> String? {
        guard data.count >= 16, data.count <= maximumArchiveBytes else { return nil }
        do {
            var parser = Parser(bytes: Array(data))
            let roots = try parser.parse()
            var chunks: [String] = []
            collectText(in: roots, into: &chunks)
            let text = chunks.joined()
            return text.isEmpty ? nil : String(text.prefix(maximumBodyCharacters))
        } catch {
            return nil
        }
    }

    private static func collectText(in values: [Value], into chunks: inout [String]) {
        guard chunks.count < maximumTextChunks else { return }
        for value in values where chunks.count < maximumTextChunks {
            switch value {
            case .object(let className, let fields):
                if className == "NSString" || className == "NSMutableString",
                   let text = firstString(in: fields),
                   !isMetadata(text) {
                    chunks.append(text)
                }
                collectText(in: fields, into: &chunks)
            case .data(let fields):
                collectText(in: fields, into: &chunks)
            default:
                break
            }
        }
    }

    private static func firstString(in values: [Value]) -> String? {
        for value in values {
            switch value {
            case .string(let string): return string
            case .data(let nested):
                if let string = firstString(in: nested) { return string }
            default:
                continue
            }
        }
        return nil
    }

    private static func isMetadata(_ text: String) -> Bool {
        text.isEmpty
            || text.hasPrefix("__k")
            || text.contains("AttributeName")
            || ["NSObject", "NSString", "NSMutableString", "NSAttributedString", "NSMutableAttributedString",
                "NSDictionary", "NSMutableDictionary", "NSNumber", "NSValue", "NSFont", "NSColor"].contains(text)
    }

    private enum StreamType {
        case object, string, embeddedData, signedInteger, unsignedInteger, float, double
        case array(Int), unknown(UInt8), named(String)

        static func from(_ byte: UInt8) -> StreamType {
            switch byte {
            case 0x40: return .object
            case 0x2B: return .string
            case 0x2A: return .embeddedData
            case 0x66: return .float
            case 0x64: return .double
            case 0x63, 0x69, 0x6C, 0x71, 0x73: return .signedInteger
            case 0x43, 0x49, 0x4C, 0x51, 0x53: return .unsignedInteger
            default: return .unknown(byte)
            }
        }
    }

    private indirect enum Value {
        case object(String, [Value])
        case data([Value])
        case `class`(String)
        case placeholder
        case type([StreamType])
        case string(String)
        case integer(Int64)
        case bytes([UInt8])
        case scalar

        var className: String? {
            if case .class(let name) = self { return name }
            return nil
        }
    }

    private enum ClassResult {
        case reference(Int)
        case hierarchy([Value])
    }

    private struct Parser {
        private let bytes: [UInt8]
        private var index = 0
        private var steps = 0
        private var typesTable: [[StreamType]] = []
        private var objectTable: [Value] = []
        private var placeholder: Int?

        init(bytes: [UInt8]) {
            self.bytes = bytes
        }

        mutating func parse() throws -> [Value] {
            guard try readUnsignedInteger() == 4,
                  try readString() == "streamtyped",
                  try readSignedInteger() == 1000 else { throw DecodeError.malformed }

            var values: [Value] = []
            while index < bytes.count {
                try step()
                if try currentByte() == 0x86 {
                    index += 1
                    continue
                }
                if let types = try getType(embedded: false), let value = try readValues(types, depth: 0) {
                    values.append(value)
                }
            }
            return values
        }

        private mutating func step() throws {
            steps += 1
            guard steps <= MessagesAttributedBodyDecoder.maximumSteps else { throw DecodeError.limit }
        }

        private func checkedIndex(_ value: UInt64) throws -> Int {
            guard value <= UInt64(MessagesAttributedBodyDecoder.maximumArchiveBytes), let index = Int(exactly: value) else {
                throw DecodeError.limit
            }
            return index
        }

        private mutating func currentByte() throws -> UInt8 {
            guard index < bytes.count else { throw DecodeError.malformed }
            try step()
            return bytes[index]
        }

        private mutating func readByte() throws -> UInt8 {
            let byte = try currentByte()
            index += 1
            return byte
        }

        private mutating func readExact(_ count: Int) throws -> [UInt8] {
            guard count >= 0, count <= MessagesAttributedBodyDecoder.maximumArchiveBytes, index <= bytes.count - count else {
                throw DecodeError.malformed
            }
            let result = Array(bytes[index ..< index + count])
            index += count
            try step()
            return result
        }
        private mutating func readSignedInteger() throws -> Int64 {
            while true {
                switch try currentByte() {
                case 0x81:
                    index += 1
                    let value = try readExact(2)
                    return Int64(Int16(bitPattern: UInt16(value[0]) | (UInt16(value[1]) << 8)))
                case 0x82:
                    index += 1
                    let value = try readExact(4)
                    let bits = UInt32(value[0]) | (UInt32(value[1]) << 8) | (UInt32(value[2]) << 16) | (UInt32(value[3]) << 24)
                    return Int64(Int32(bitPattern: bits))
                default:
                    let byte = try currentByte()
                    if byte > 0x92, index + 1 < bytes.count, bytes[index + 1] != 0x86 {
                        index += 1
                        continue
                    }
                    index += 1
                    return Int64(Int8(bitPattern: byte))
                }
            }
        }
        private mutating func readUnsignedInteger() throws -> UInt64 {
            switch try currentByte() {
            case 0x81:
                index += 1
                let value = try readExact(2)
                return UInt64(value[0]) | (UInt64(value[1]) << 8)
            case 0x82:
                index += 1
                let value = try readExact(4)
                return UInt64(value[0]) | (UInt64(value[1]) << 8) | (UInt64(value[2]) << 16) | (UInt64(value[3]) << 24)
            default:
                return UInt64(try readByte())
            }
        }
        private mutating func readString() throws -> String {
            let count = try checkedIndex(readUnsignedInteger())
            guard count <= MessagesAttributedBodyDecoder.maximumStringBytes,
                  let string = String(bytes: try readExact(count), encoding: .utf8) else { throw DecodeError.malformed }
            return string
        }
        private mutating func readType() throws -> [StreamType] {
            let count = try checkedIndex(readUnsignedInteger())
            let raw = try readExact(count)
            if raw.first == UInt8(ascii: "[") {
                guard let end = raw.firstIndex(of: UInt8(ascii: "]")), end > 1,
                      let length = Int(String(bytes: raw[1 ..< end], encoding: .ascii) ?? ""), length <= MessagesAttributedBodyDecoder.maximumArchiveBytes else {
                    throw DecodeError.malformed
                }
                return [.array(length)]
            }
            return raw.map(StreamType.from)
        }
        private mutating func readPointer() throws -> Int {
            let byte = try readByte()
            guard byte < 0x80 || byte >= 0x92 else { throw DecodeError.malformed }
            return Int(byte &- 0x92)
        }
        private mutating func readClass(depth: Int) throws -> ClassResult {
            guard depth <= MessagesAttributedBodyDecoder.maximumDepth else { throw DecodeError.limit }
            if try currentByte() == 0x84 {
                while try currentByte() == 0x84 { index += 1 }
                let length = try readUnsignedInteger()
                if length >= 0x92 { return .reference(try checkedIndex(length - 0x92)) }
                let className = try readExactAsString(count: try checkedIndex(length))
                _ = try readUnsignedInteger() // Class version.
                guard typesTable.count < MessagesAttributedBodyDecoder.maximumTypes else { throw DecodeError.limit }
                typesTable.append([.named(className)])
                var hierarchy = [Value.class(className)]
                switch try readClass(depth: depth + 1) {
                case .reference:
                    break
                case .hierarchy(let parent):
                    hierarchy.append(contentsOf: parent)
                }
                return .hierarchy(hierarchy)
            }
            if try currentByte() == 0x85 {
                index += 1
                return .hierarchy([])
            }
            return .reference(try readPointer())
        }
        private mutating func readExactAsString(count: Int) throws -> String {
            guard count <= MessagesAttributedBodyDecoder.maximumStringBytes,
                  let value = String(bytes: try readExact(count), encoding: .utf8) else { throw DecodeError.malformed }
            return value
        }
        private mutating func readObject(depth: Int) throws -> Value? {
            guard depth <= MessagesAttributedBodyDecoder.maximumDepth else { throw DecodeError.limit }
            switch try currentByte() {
            case 0x84:
                switch try readClass(depth: depth + 1) {
                case .reference(let pointer): return objectTable[safe: pointer]
                case .hierarchy(let classes):
                    guard objectTable.count + classes.count <= MessagesAttributedBodyDecoder.maximumObjects else { throw DecodeError.limit }
                    objectTable.append(contentsOf: classes)
                    return nil
                }
            case 0x85:
                index += 1
                return nil
            default:
                return objectTable[safe: try readPointer()]
            }
        }

        private mutating func readArray(_ count: Int) throws -> [UInt8] {
            try readExact(count)
        }

        private mutating func readEmbedded(depth: Int) throws -> Value? {
            guard depth <= MessagesAttributedBodyDecoder.maximumDepth, try readByte() == 0x84 else { throw DecodeError.malformed }
            guard let types = try getType(embedded: true) else { return nil }
            return try readValues(types, depth: depth + 1)
        }

        private mutating func getType(embedded: Bool) throws -> [StreamType]? {
            switch try currentByte() {
            case 0x84:
                index += 1
                let types = try readType()
                guard typesTable.count < MessagesAttributedBodyDecoder.maximumTypes else { throw DecodeError.limit }
                if embedded {
                    guard objectTable.count < MessagesAttributedBodyDecoder.maximumObjects else { throw DecodeError.limit }
                    objectTable.append(.type(types))
                }
                typesTable.append(types)
                return types
            case 0x86:
                return nil
            default:
                while index + 1 < bytes.count, bytes[index] == bytes[index + 1] { index += 1 }
                let pointer = try readPointer()
                return typesTable[safe: pointer]
            }
        }

        private mutating func readValues(_ types: [StreamType], depth: Int) throws -> Value? {
            guard depth <= MessagesAttributedBodyDecoder.maximumDepth else { throw DecodeError.limit }
            var output: [Value] = []
            var isObject = false
            for type in types {
                try step()
                switch type {
                case .string:
                    output.append(.string(try readString()))
                case .embeddedData:
                    if let value = try readEmbedded(depth: depth + 1) { return value }
                case .object:
                    isObject = true
                    let slot = objectTable.count
                    guard slot < MessagesAttributedBodyDecoder.maximumObjects else { throw DecodeError.limit }
                    placeholder = slot
                    objectTable.append(.placeholder)
                    if let object = try readObject(depth: depth + 1) {
                        switch object {
                        case .object(_, let data) where !data.isEmpty:
                            placeholder = nil
                            objectTable.removeLast()
                            return object
                        case .object(_, let data): output.append(contentsOf: data)
                        case .class(let name): output.append(.class(name))
                        case .data(let data): output.append(contentsOf: data)
                        default: break
                        }
                    }
                case .signedInteger:
                    output.append(.integer(try readSignedInteger()))
                case .unsignedInteger:
                    let value = try readUnsignedInteger()
                    guard value <= UInt64(Int64.max) else { throw DecodeError.limit }
                    output.append(.integer(Int64(value)))
                case .float:
                    try skipNumber(byteCount: 4)
                    output.append(.scalar)
                case .double:
                    try skipNumber(byteCount: 8)
                    output.append(.scalar)
                case .array(let count): output.append(.bytes(try readArray(count)))
                case .unknown(let byte): output.append(.bytes([byte]))
                case .named(let name): output.append(.string(name))
                }
            }

            if let slot = placeholder, !output.isEmpty {
                if let name = output.last?.className {
                    objectTable[slot] = .object(name, [])
                } else if let name = objectTable[safe: slot + 1]?.className {
                    let object = Value.object(name, output)
                    objectTable[slot] = object
                    placeholder = nil
                    return object
                } else if case .object(let name, var fields)? = objectTable[safe: slot] {
                    fields.append(contentsOf: output)
                    let object = Value.object(name, fields)
                    objectTable[slot] = object
                    placeholder = nil
                    return object
                } else {
                    objectTable[slot] = .data(output)
                }
            }
            if !output.isEmpty, !isObject { return .data(output) }
            return nil
        }

        private mutating func skipNumber(byteCount: Int) throws {
            if try currentByte() == 0x83 {
                index += 1
                _ = try readExact(byteCount)
            } else {
                _ = try readSignedInteger()
            }
        }

        private enum DecodeError: Error {
            case malformed
            case limit
        }
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? {
        indices.contains(index) ? self[index] : nil
    }
}

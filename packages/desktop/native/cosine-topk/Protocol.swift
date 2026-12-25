import Foundation

/// Protocol and pure logic of the cosine top-k helper (specs/native-cosine-topk-row2836.md).
/// Messages are framed: u32 little-endian header length, a JSON header, then `payloadBytes` raw bytes.

let cosineMaxRows = 4_000_000
let cosineMaxDim = 8192
let cosineMaxCorpusBytes = 1 << 30
let cosineMaxTotalBytes = 2 << 30
let cosineMaxCorpora = 16
let cosineMaxKeyLength = 128
let cosineMaxHeaderBytes = 4096
let cosineMaxK = 100_000
let cosineMaxQueries = 64
let cosineMaxBatchScores = 16_000_000

enum CosineQoS: String {
    case userInitiated, utility, background
}

enum CosineEngineChoice: String { case auto, accelerate, metal }

struct CosineError: Error, Equatable {
    let message: String
}

struct CosineRequest: Equatable {
    var op: String
    var key: String = ""
    var count: Int = 0
    var dim: Int = 0
    var k: Int = 0
    var queryCount: Int = 1
    var qos: CosineQoS = .userInitiated
    var engine: CosineEngineChoice = .auto
    var payloadBytes: Int = 0
}

private func integer(_ object: [String: Any], _ name: String, range: ClosedRange<Int>, default fallback: Int? = nil) throws -> Int {
    guard let raw = object[name] else {
        if let fallback { return fallback }
        throw CosineError(message: "Missing \(name).")
    }
    let isBoolean = (raw as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() } ?? false
    guard let value = raw as? Int, !isBoolean, range.contains(value) else {
        throw CosineError(message: "\(name) must be an integer from \(range.lowerBound) to \(range.upperBound).")
    }
    return value
}

/// Validates one header. The payload size must be exactly what the op implies.
func parseCosineRequest(_ data: Data) throws -> CosineRequest {
    guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let op = object["op"] as? String else {
        throw CosineError(message: "The request is not a JSON object with an op.")
    }
    var request = CosineRequest(op: op)
    request.payloadBytes = try integer(object, "payloadBytes", range: 0...cosineMaxCorpusBytes, default: 0)
    func key() throws -> String {
        guard let value = object["key"] as? String, !value.isEmpty, value.utf8.count <= cosineMaxKeyLength else {
            throw CosineError(message: "key must be 1 to \(cosineMaxKeyLength) characters.")
        }
        return value
    }
    if op == "load" { request.qos = .utility }
    if let level = object["qos"] {
        guard ["load", "scores", "topk", "scoresBatch"].contains(op),
              let name = level as? String, let qos = CosineQoS(rawValue: name) else {
            throw CosineError(message: "qos must be userInitiated, utility or background on a compute request.")
        }
        request.qos = qos
    }
    var expected = 0
    switch op {
    case "hello", "clear":
        break
    case "drop":
        request.key = try key()
    case "load":
        request.key = try key()
        request.count = try integer(object, "count", range: 1...cosineMaxRows)
        request.dim = try integer(object, "dim", range: 1...cosineMaxDim)
        expected = request.count * request.dim * 4
        if expected > cosineMaxCorpusBytes { throw CosineError(message: "The corpus is larger than \(cosineMaxCorpusBytes) bytes.") }
    case "scores", "topk", "scoresBatch":
        request.key = try key()
        request.dim = try integer(object, "dim", range: 1...cosineMaxDim)
        if op == "topk" { request.k = try integer(object, "k", range: 1...cosineMaxK) }
        if let name = object["engine"] {
            guard let text = name as? String, let engine = CosineEngineChoice(rawValue: text) else {
                throw CosineError(message: "engine must be auto, accelerate or metal.")
            }
            request.engine = engine
        }
        if op == "scoresBatch" {
            guard request.engine != .metal else { throw CosineError(message: "Batch scoring uses Accelerate.") }
            request.queryCount = try integer(object, "queryCount", range: 1...cosineMaxQueries)
        }
        expected = request.dim * request.queryCount * 4
    default:
        throw CosineError(message: "Unknown op.")
    }
    if request.payloadBytes != expected { throw CosineError(message: "payloadBytes must be \(expected) for \(op).") }
    return request
}

/// Best `k` of `scores` by score descending, then lower index first. NaN counts as 0.
func selectTopK(_ scores: UnsafeBufferPointer<Float>, k: Int) -> [(index: Int, score: Float)] {
    let limit = min(k, scores.count)
    if limit <= 0 { return [] }
    func better(_ a: (index: Int, score: Float), _ b: (index: Int, score: Float)) -> Bool {
        a.score > b.score || (a.score == b.score && a.index < b.index)
    }
    // Min-heap whose root is the worst kept entry.
    var heap: [(index: Int, score: Float)] = []
    heap.reserveCapacity(limit)
    func siftDown(_ start: Int) {
        var i = start
        while true {
            let l = 2 * i + 1, r = l + 1
            var worst = i
            if l < heap.count, better(heap[worst], heap[l]) { worst = l }
            if r < heap.count, better(heap[worst], heap[r]) { worst = r }
            if worst == i { return }
            heap.swapAt(i, worst)
            i = worst
        }
    }
    func siftUp(_ start: Int) {
        var i = start
        while i > 0 {
            let parent = (i - 1) / 2
            if better(heap[parent], heap[i]) { heap.swapAt(parent, i); i = parent } else { return }
        }
    }
    for index in 0..<scores.count {
        let raw = scores[index]
        let entry = (index: index, score: raw.isNaN ? Float(0) : raw)
        if heap.count < limit {
            heap.append(entry)
            siftUp(heap.count - 1)
        } else if better(entry, heap[0]) {
            heap[0] = entry
            siftDown(0)
        }
    }
    return heap.sorted(by: better)
}

func le32(_ value: UInt32) -> [UInt8] {
    [UInt8(value & 255), UInt8((value >> 8) & 255), UInt8((value >> 16) & 255), UInt8((value >> 24) & 255)]
}

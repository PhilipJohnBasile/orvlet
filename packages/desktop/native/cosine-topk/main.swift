import Foundation

/// Orvlet cosine top-k helper (specs/native-cosine-topk-row2836.md). A persistent stdio process.
/// Corpora stay resident under a key; queries score them with Accelerate or Metal.

setvbuf(stdout, nil, _IOFBF, 1 << 16)
var metalMinElements = 50_000_000
if let text = ProcessInfo.processInfo.environment["ORVLET_COSINE_METAL_MIN_ELEMENTS"], let value = Int(text), value >= 0 { metalMinElements = value }

func readFully(_ pointer: UnsafeMutableRawPointer, _ count: Int) -> Bool {
    var done = 0
    while done < count {
        let n = read(0, pointer + done, count - done)
        if n > 0 { done += n } else if n < 0 && errno == EINTR { continue } else { return false }
    }
    return true
}

func writeFully(_ bytes: UnsafeRawPointer, _ count: Int) {
    var done = 0
    while done < count {
        let n = write(1, bytes + done, count - done)
        if n > 0 { done += n } else if n < 0 && errno == EINTR { continue } else { exit(0) }
    }
}

func respond(_ header: [String: Any], payload: Data = Data()) {
    var object = header
    object["payloadBytes"] = payload.count
    let json = (try? JSONSerialization.data(withJSONObject: object)) ?? Data(#"{"ok":false,"error":"encode"}"#.utf8)
    var frame = Data(le32(UInt32(json.count)))
    frame.append(json)
    frame.append(payload)
    frame.withUnsafeBytes { writeFully($0.baseAddress!, frame.count) }
    fflush(stdout)
}

func fail(_ message: String) { respond(["ok": false, "error": message]) }

var corpora: [String: Corpus] = [:]
func residentBytes() -> Int { corpora.values.reduce(0) { $0 + $1.bytes } }

while true {
    var lengthBytes = [UInt8](repeating: 0, count: 4)
    if !readFully(&lengthBytes, 4) { break }
    let headerLength = Int(lengthBytes[0]) | Int(lengthBytes[1]) << 8 | Int(lengthBytes[2]) << 16 | Int(lengthBytes[3]) << 24
    if headerLength <= 0 || headerLength > cosineMaxHeaderBytes { fail("The header length is invalid."); break }
    var headerBytes = [UInt8](repeating: 0, count: headerLength)
    if !readFully(&headerBytes, headerLength) { break }
    let request: CosineRequest
    do { request = try parseCosineRequest(Data(headerBytes)) } catch let error as CosineError {
        fail(error.message)
        break // The payload size is unknown, so the stream cannot be resynchronized.
    } catch { fail("The request is invalid."); break }

    switch request.op {
    case "hello":
        respond(["ok": true, "engine": metalContext == nil ? "accelerate" : "accelerate+metal", "metalMinElements": metalMinElements, "scoresBatch": true])
    case "clear":
        corpora.removeAll()
        respond(["ok": true])
    case "drop":
        corpora.removeValue(forKey: request.key)
        respond(["ok": true])
    case "load":
        let existing = corpora[request.key]?.bytes ?? 0
        let ok = corpora[request.key] != nil || corpora.count < cosineMaxCorpora
        let corpus: Corpus?
        if !ok || residentBytes() - existing + request.count * request.dim * 4 > cosineMaxTotalBytes {
            corpus = nil
        } else {
            corpus = try? Corpus(count: request.count, dim: request.dim)
        }
        guard let corpus else {
            // Drain the payload so the stream stays in step.
            var left = request.payloadBytes
            var scratch = [UInt8](repeating: 0, count: 1 << 16)
            while left > 0 { let n = min(left, scratch.count); if !readFully(&scratch, n) { exit(0) }; left -= n }
            fail("The corpus does not fit in the helper's limits.")
            continue
        }
        if !readFully(corpus.raw, request.payloadBytes) { exit(0) }
        cosineWork(qos: request.qos) { corpus.finish() }
        corpora[request.key] = corpus
        respond(["ok": true])
    case "scores", "topk", "scoresBatch":
        var query = [Float](repeating: 0, count: request.dim * request.queryCount)
        if !readFully(&query, request.payloadBytes) { exit(0) }
        guard let corpus = corpora[request.key] else { fail("No corpus is loaded under that key."); continue }
        guard corpus.dim == request.dim else { fail("The query has a different dimension than the corpus."); continue }
        if request.op == "scoresBatch" {
            guard corpus.count <= cosineMaxBatchScores / request.queryCount else {
                fail("The batch has too many scores.")
                continue
            }
            let scores = cosineWork(qos: request.qos) {
                cosineBatchScores(corpus: corpus, queries: query, queryCount: request.queryCount)
            }
            respond(["ok": true, "engine": "accelerate", "returned": corpus.count, "queryCount": request.queryCount],
                    payload: scores.withUnsafeBytes { Data($0) })
            continue
        }
        let threshold = metalMinElements
        let result = cosineWork(qos: request.qos) {
            Result {
                var scores = [Float](repeating: 0, count: corpus.count)
                let engine = try query.withUnsafeBufferPointer { q in
                    try scores.withUnsafeMutableBufferPointer { out in
                        try cosineScores(corpus: corpus, query: q.baseAddress!, out: out.baseAddress!,
                            choice: request.engine, metalMinElements: threshold)
                    }
                }
                return (engine, scores)
            }
        }
        do {
            let (engine, scores) = try result.get()
            if request.op == "scores" {
                let payload = scores.withUnsafeBytes { Data($0) }
                respond(["ok": true, "engine": engine, "returned": corpus.count], payload: payload)
            } else {
                let best = scores.withUnsafeBufferPointer { selectTopK($0, k: request.k) }
                var payload = Data()
                for entry in best { payload.append(contentsOf: le32(UInt32(entry.index))) }
                for entry in best { payload.append(contentsOf: le32(entry.score.bitPattern)) }
                respond(["ok": true, "engine": engine, "returned": best.count], payload: payload)
            }
        } catch let error as CosineError { fail(error.message) } catch { fail("The scoring failed.") }
    default:
        fail("Unknown op.")
    }
}

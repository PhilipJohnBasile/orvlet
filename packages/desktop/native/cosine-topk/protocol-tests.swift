import Foundation

/// Unit tests for the cosine top-k helper. Run with:
///   swiftc -O -parse-as-library -target arm64-apple-macos14.0 Protocol.swift Compute.swift protocol-tests.swift -o /tmp/cosine-topk-tests && /tmp/cosine-topk-tests

@main struct CosineTests {
    static func main() throws {
        var failures: [String] = []
        func check(_ name: String, _ condition: Bool) {
            print(condition ? "[OK] \(name)" : "[FAIL] \(name)")
            if !condition { failures.append(name) }
        }
        func parse(_ json: String) -> CosineRequest? { try? parseCosineRequest(Data(json.utf8)) }

        check("hello parses", parse(#"{"op":"hello"}"#)?.op == "hello")
        check("load parses", parse(#"{"op":"load","key":"a","count":2,"dim":3,"payloadBytes":24}"#)?.count == 2)
        check("load with a wrong payload size is refused", parse(#"{"op":"load","key":"a","count":2,"dim":3,"payloadBytes":23}"#) == nil)
        check("zero rows are refused", parse(#"{"op":"load","key":"a","count":0,"dim":3,"payloadBytes":0}"#) == nil)
        check("a fractional count is refused", parse(#"{"op":"load","key":"a","count":1.5,"dim":3,"payloadBytes":18}"#) == nil)
        check("an empty key is refused", parse(#"{"op":"drop","key":""}"#) == nil)
        check("an unknown op is refused", parse(#"{"op":"exec"}"#) == nil)
        check("an unknown engine is refused", parse(#"{"op":"scores","key":"a","dim":2,"engine":"cuda","payloadBytes":8}"#) == nil)
        check("topk needs k", parse(#"{"op":"topk","key":"a","dim":2,"payloadBytes":8}"#) == nil)
        check("a huge dimension is refused", parse(#"{"op":"scores","key":"a","dim":100000,"payloadBytes":400000}"#) == nil)
        check("not json is refused", parse("hello") == nil)

        let ties: [Float] = [0.5, 0.9, 0.9, 0.1, 0.9, Float.nan]
        let best = ties.withUnsafeBufferPointer { selectTopK($0, k: 4) }
        check("ties keep the lower index first", best.map { $0.index } == [1, 2, 4, 0])
        check("k above count returns everything", ties.withUnsafeBufferPointer { selectTopK($0, k: 50) }.count == 6)
        check("NaN counts as zero", ties.withUnsafeBufferPointer { selectTopK($0, k: 6) }.last?.index == 5)

        // Engines against a double precision reference.
        let count = 3000, dim = 77
        var generator = SystemRandomNumberGenerator()
        var rows = (0..<(count * dim)).map { _ in Float.random(in: -1...1, using: &generator) }
        for d in 0..<dim { rows[7 * dim + d] = 0; rows[9 * dim + d] = rows[8 * dim + d] } // a zero row; a duplicate pair
        let query = (0..<dim).map { _ in Float.random(in: -1...1, using: &generator) }
        let corpus = try Corpus(count: count, dim: dim)
        rows.withUnsafeBytes { memcpy(corpus.raw, $0.baseAddress!, count * dim * 4) }
        corpus.finish()
        func reference(_ row: Int) -> Double {
            var dot = 0.0, a = 0.0, b = 0.0
            for d in 0..<dim { let x = Double(rows[row * dim + d]), y = Double(query[d]); dot += x * y; a += x * x; b += y * y }
            return a > 0 && b > 0 ? dot / (a * b).squareRoot() : 0
        }
        var engines: [CosineEngineChoice] = [.accelerate]
        if metalContext != nil { engines.append(.metal) }
        for engine in engines {
            var out = [Float](repeating: 0, count: count)
            let used = try query.withUnsafeBufferPointer { q in try out.withUnsafeMutableBufferPointer { try cosineScores(corpus: corpus, query: q.baseAddress!, out: $0.baseAddress!, choice: engine, metalMinElements: 0) } }
            var worst = 0.0
            for row in 0..<count { worst = max(worst, abs(Double(out[row]) - reference(row))) }
            check("\(used) scores within 1e-5 of the reference (worst \(worst))", used == engine.rawValue && worst < 1e-5)
            check("\(used) zero row scores 0", out[7] == 0)
            check("\(used) duplicate rows score the same", out[8] == out[9])
        }
        if failures.isEmpty { print("All passed") } else { print("\(failures.count) failed"); exit(1) }
    }
}

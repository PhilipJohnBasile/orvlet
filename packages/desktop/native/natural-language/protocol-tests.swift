import Foundation

/// Unit tests for the NaturalLanguage helper protocol and engine (specs/natural-language-fallback.md).
/// Run with:
///   swiftc -O -parse-as-library -target arm64-apple-macos14.0 Protocol.swift NaturalLanguageEngine.swift protocol-tests.swift -o /tmp/nl-tests && /tmp/nl-tests

@main struct NaturalLanguageTests {
    static func main() {
        var failures: [String] = []
        func check(_ name: String, _ condition: Bool) {
            print(condition ? "[OK] \(name)" : "[FAIL] \(name)")
            if !condition { failures.append(name) }
        }

        // 1. Envelope parsing & ready line
        if let req = try? parseNaturalLanguageRequestLine(#"{"id":1,"method":"embed","params":{"texts":["hello"],"language":"en"}}"#) {
            check("parses numeric id", req.id == .int(1) && req.method == "embed")
        } else {
            check("parses numeric id", false)
        }
        if let reqStr = try? parseNaturalLanguageRequestLine(#"{"id":"req-1","method":"detectLanguage","params":{"text":"hello"}}"#) {
            check("parses string id", reqStr.id == .string("req-1"))
        } else {
            check("parses string id", false)
        }
        check("rejects boolean id", (try? parseNaturalLanguageRequestLine(#"{"id":true,"method":"status"}"#)) == nil)
        check("rejects empty method", (try? parseNaturalLanguageRequestLine(#"{"id":1,"method":""}"#)) == nil)
        let ready = naturalLanguageReadyLine(supportedLanguages: ["en"], dimensions: ["en": 512])
        check("ready carries protocolVersion 1", ready.contains(#""protocolVersion":1"#))

        // 2. Pure vector math
        let normalized = l2Normalize([3.0, 4.0])
        check("l2Normalize unit length", abs(normalized[0] - 0.6) < 1e-9 && abs(normalized[1] - 0.8) < 1e-9)
        check("l2Normalize zero vector safe", l2Normalize([0.0, 0.0]) == [0.0, 0.0])
        check("cosine identical is 1", abs(cosineSimilarityNormalized(normalized, normalized) - 1.0) < 1e-9)
        check("cosine orthogonal is 0", abs(cosineSimilarityNormalized([1, 0], [0, 1])) < 1e-9)

        // 3. Real NLLanguageRecognizer & NLEmbedding (macOS NaturalLanguage)
        let engine = NaturalLanguageEngine()
        let caps = engine.capabilities()
        check("english sentence embedding supported", caps.supportedLanguages.contains("en") && caps.dimensions["en"] == 512)

        let de = engine.detectLanguage(text: "Das ist eine wichtige Dokumentation fuer lokale Suche auf macOS.")
        check("detects german", de["language"] as? String == "de" && ((de["confidence"] as? Double) ?? 0) > 0.8)
        let en = engine.detectLanguage(text: "Local semantic search without GPU memory.")
        check("detects english", en["language"] as? String == "en" && ((en["confidence"] as? Double) ?? 0) > 0.8)
        let empty = engine.detectLanguage(text: "   ")
        check("empty text has nil language", empty["language"] is NSNull)

        if let embedded = try? engine.embed(texts: ["Quarterly lighthouse renovation budget", "Financial plan for repairing the coastal beacon", ""], requestedLanguage: "auto") {
            check("embed dims 512", embedded.dimensions == 512 && embedded.language == "en")
            check("empty string embeds nil", embedded.vectors.count == 3 && embedded.vectors[2] == nil)
            if let v0 = embedded.vectors[0] {
                let normSq = v0.reduce(0.0) { $0 + $1 * $1 }
                check("embed returns unit vectors", abs(normSq - 1.0) < 1e-6)
            } else {
                check("embed returns unit vectors", false)
            }
        } else {
            check("embed succeeds", false)
        }

        if let sim = try? engine.similarity(
            query: "Quarterly lighthouse renovation budget",
            candidates: ["Financial plan for repairing the coastal beacon", "Chocolate chip cookie baking recipe"],
            requestedLanguage: "en"
        ), let scores = sim["scores"] as? [Double], scores.count == 2 {
            check("semantic similarity ranks related doc higher", scores[0] > scores[1])
        } else {
            check("semantic similarity succeeds", false)
        }

        if failures.isEmpty {
            print("All natural-language helper tests passed.")
            exit(0)
        }
        print("\(failures.count) failed: \(failures.joined(separator: ", "))")
        exit(1)
    }
}

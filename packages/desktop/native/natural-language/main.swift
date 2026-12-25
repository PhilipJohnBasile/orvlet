// Orvlet NaturalLanguage helper executable: zero-VRAM offline NLEmbedding & NLLanguageRecognizer
// (specs/natural-language-fallback.md).

import Foundation

final class StdoutWriter: @unchecked Sendable {
    private let lock = NSLock()

    func writeLine(_ line: String) {
        let data = Data((line + "\n").utf8)
        lock.withLock {
            FileHandle.standardOutput.write(data)
        }
    }
}

let output = StdoutWriter()
let engine = NaturalLanguageEngine()

func handleRequest(_ request: NaturalLanguageRequest) -> [String: Any] {
    do {
        switch request.method {
        case "ping":
            return ["pong": true]
        case "status":
            let caps = engine.capabilities()
            return [
                "protocol": naturalLanguageProtocolVersion,
                "supportedLanguages": caps.supportedLanguages,
                "sentenceEmbeddingDimensions": caps.dimensions,
            ]
        case "detectLanguage":
            guard let text = request.params["text"] as? String else {
                throw NaturalLanguageHelperError.invalidRequest("detectLanguage needs a text string.")
            }
            let maxHyp = (request.params["maxHypotheses"] as? NSNumber)?.intValue ?? 5
            return engine.detectLanguage(text: text, maxHypotheses: maxHyp)
        case "embed":
            guard let rawTexts = request.params["texts"] as? [Any],
                  rawTexts.allSatisfy({ $0 is String })
            else {
                throw NaturalLanguageHelperError.invalidRequest("embed needs a texts array of strings.")
            }
            let texts = rawTexts.compactMap { $0 as? String }
            let lang = request.params["language"] as? String
            let embedded = try engine.embed(texts: texts, requestedLanguage: lang)
            let jsonVectors: [Any] = embedded.vectors.map { vec in
                if let vec { return vec }
                return NSNull()
            }
            return [
                "model": embedded.model,
                "language": embedded.language,
                "dimensions": embedded.dimensions,
                "vectors": jsonVectors,
            ]
        case "similarity":
            guard let query = request.params["query"] as? String,
                  let rawCandidates = request.params["candidates"] as? [Any],
                  rawCandidates.allSatisfy({ $0 is String })
            else {
                throw NaturalLanguageHelperError.invalidRequest("similarity needs query and candidates strings.")
            }
            let candidates = rawCandidates.compactMap { $0 as? String }
            let lang = request.params["language"] as? String
            return try engine.similarity(query: query, candidates: candidates, requestedLanguage: lang)
        default:
            throw NaturalLanguageHelperError.unknownMethod(request.method)
        }
    } catch let error as NaturalLanguageHelperError {
        return ["__error": error]
    } catch {
        return ["__error": NaturalLanguageHelperError(code: "internal", message: error.localizedDescription)]
    }
}

let caps = engine.capabilities()
output.writeLine(naturalLanguageReadyLine(supportedLanguages: caps.supportedLanguages, dimensions: caps.dimensions))

while let line = readLine(strippingNewline: true) {
    if line.trimmingCharacters(in: .whitespaces).isEmpty { continue }
    let request: NaturalLanguageRequest
    do {
        request = try parseNaturalLanguageRequestLine(line)
    } catch let error as NaturalLanguageHelperError {
        output.writeLine(naturalLanguageErrorLine(id: naturalLanguageRequestIdIfPresent(line), error: error))
        continue
    } catch {
        continue
    }
    let result = handleRequest(request)
    if let err = result["__error"] as? NaturalLanguageHelperError {
        output.writeLine(naturalLanguageErrorLine(id: request.id, error: err))
    } else {
        output.writeLine(naturalLanguageResponseLine(id: request.id, result: result))
    }
}

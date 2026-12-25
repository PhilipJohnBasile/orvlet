// Orvlet NaturalLanguage helper: wire protocol and pure vector math (specs/natural-language-fallback.md).
//
// Transport: Host/Main spawns the helper with piped stdio. Requests arrive on stdin, responses
// leave on stdout, one UTF-8 JSON object per line. No sockets, no network access, no logging of
// user/document text.

import Foundation

let naturalLanguageProtocolVersion = 1
let naturalLanguageHelperVersion = "1.0.0"
let naturalLanguageMaxTextChars = 65_536
let naturalLanguageMaxBatchTexts = 64
let naturalLanguageMaxHypotheses = 8

struct NaturalLanguageHelperError: Error, Equatable {
    let code: String
    let message: String

    static func invalidRequest(_ message: String) -> NaturalLanguageHelperError {
        NaturalLanguageHelperError(code: "invalid_request", message: message)
    }

    static func unknownMethod(_ method: String) -> NaturalLanguageHelperError {
        NaturalLanguageHelperError(code: "unknown_method", message: "Unknown method '\(method)'.")
    }

    static func languageUnsupported(_ tag: String) -> NaturalLanguageHelperError {
        NaturalLanguageHelperError(
            code: "language_unsupported",
            message: "Apple NLEmbedding sentence embeddings are unavailable for '\(tag)' on this Mac."
        )
    }
}

enum NaturalLanguageRequestId: Equatable {
    case int(Int)
    case string(String)

    var jsonValue: Any {
        switch self {
        case .int(let value): return value
        case .string(let value): return value
        }
    }
}

struct NaturalLanguageRequest {
    let id: NaturalLanguageRequestId
    let method: String
    let params: [String: Any]
}

func parseNaturalLanguageRequestLine(_ line: String) throws -> NaturalLanguageRequest {
    guard let data = line.data(using: .utf8),
          let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else {
        throw NaturalLanguageHelperError.invalidRequest("The request is not a JSON object.")
    }
    let requestId: NaturalLanguageRequestId
    if let number = object["id"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() {
        requestId = .int(number.intValue)
    } else if let text = object["id"] as? String, !text.isEmpty, text.count <= 128 {
        requestId = .string(text)
    } else {
        throw NaturalLanguageHelperError.invalidRequest("The request has no valid id.")
    }
    guard let method = object["method"] as? String, !method.isEmpty else {
        throw NaturalLanguageHelperError.invalidRequest("The request has no method.")
    }
    let params = object["params"] as? [String: Any] ?? [:]
    return NaturalLanguageRequest(id: requestId, method: method, params: params)
}

func naturalLanguageRequestIdIfPresent(_ line: String) -> NaturalLanguageRequestId? {
    guard let data = line.data(using: .utf8),
          let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else { return nil }
    if let number = object["id"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() {
        return .int(number.intValue)
    }
    if let text = object["id"] as? String, !text.isEmpty, text.count <= 128 {
        return .string(text)
    }
    return nil
}

func encodeNaturalLanguageLine(_ object: [String: Any]) -> String {
    guard JSONSerialization.isValidJSONObject(object),
          let data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes, .sortedKeys]),
          let text = String(data: data, encoding: .utf8)
    else {
        return #"{"type":"response","ok":false,"error":{"code":"internal","message":"Unencodable message."}}"#
    }
    return text
}

func naturalLanguageReadyLine(supportedLanguages: [String], dimensions: [String: Int]) -> String {
    encodeNaturalLanguageLine([
        "type": "ready",
        "protocolVersion": naturalLanguageProtocolVersion,
        "helperVersion": naturalLanguageHelperVersion,
        "supportedLanguages": supportedLanguages,
        "sentenceEmbeddingDimensions": dimensions,
    ])
}

func naturalLanguageResponseLine(id: NaturalLanguageRequestId, result: [String: Any]) -> String {
    encodeNaturalLanguageLine(["type": "response", "id": id.jsonValue, "ok": true, "result": result])
}

func naturalLanguageErrorLine(id: NaturalLanguageRequestId?, error: NaturalLanguageHelperError) -> String {
    var object: [String: Any] = [
        "type": "response",
        "ok": false,
        "error": ["code": error.code, "message": error.message],
    ]
    if let id { object["id"] = id.jsonValue }
    return encodeNaturalLanguageLine(object)
}

/// Normalizes `"auto"` or empty to `nil`, and cleans separators such as `en_US` -> `en-US` / `en`.
func normalizeNLLanguageTag(_ raw: String?) -> String? {
    guard let raw else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "_", with: "-")
    if trimmed.isEmpty || trimmed.caseInsensitiveCompare("auto") == .orderedSame { return nil }
    guard trimmed.count <= 35 else { return nil }
    return trimmed
}

func boundNLText(_ text: String, maxChars: Int = naturalLanguageMaxTextChars) -> String {
    text.count <= maxChars ? text : String(text.prefix(maxChars))
}

func l2Normalize(_ vector: [Double]) -> [Double] {
    guard !vector.isEmpty else { return [] }
    var sumSquares = 0.0
    for value in vector where value.isFinite {
        sumSquares += value * value
    }
    let norm = sqrt(sumSquares)
    guard norm.isFinite, norm > 0 else { return vector.map { _ in 0.0 } }
    return vector.map { $0.isFinite ? $0 / norm : 0.0 }
}

func cosineSimilarityNormalized(_ a: [Double], _ b: [Double]) -> Double {
    guard a.count == b.count, !a.isEmpty else { return 0 }
    var dot = 0.0
    for i in 0..<a.count { dot += a[i] * b[i] }
    guard dot.isFinite else { return 0 }
    return max(-1.0, min(1.0, dot))
}

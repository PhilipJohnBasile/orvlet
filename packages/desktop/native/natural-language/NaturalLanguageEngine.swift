// Offline, zero-VRAM NaturalLanguage wrapper around NLEmbedding and NLLanguageRecognizer
// (specs/natural-language-fallback.md). Never downloads models or logs text payloads.

import Foundation
import NaturalLanguage

final class NaturalLanguageEngine: @unchecked Sendable {
    private let lock = NSLock()
    private var embeddingCache: [String: NLEmbedding] = [:]

    private static let probeLanguages: [(tag: String, lang: NLLanguage)] = [
        ("en", .english),
        ("de", .german),
        ("it", .italian),
        ("pt", .portuguese),
        ("es", .spanish),
        ("fr", .french),
        ("zh-Hans", .simplifiedChinese),
        ("ja", .japanese),
        ("ko", .korean),
    ]

    private func nlLanguage(for tag: String) -> NLLanguage {
        let lower = tag.lowercased()
        if let known = Self.probeLanguages.first(where: { $0.tag.lowercased() == lower }) {
            return known.lang
        }
        let primary = String(lower.split(separator: "-").first ?? Substring(lower))
        if let base = Self.probeLanguages.first(where: { $0.tag.lowercased() == primary }) {
            return base.lang
        }
        return NLLanguage(rawValue: tag)
    }

    private func canonicalTag(for lang: NLLanguage) -> String {
        if let known = Self.probeLanguages.first(where: { $0.lang == lang }) {
            return known.tag
        }
        return lang.rawValue
    }

    private func sentenceEmbedding(for tag: String) -> (embedding: NLEmbedding, tag: String)? {
        let lang = nlLanguage(for: tag)
        let key = canonicalTag(for: lang)
        lock.lock()
        if let cached = embeddingCache[key] {
            lock.unlock()
            return (cached, key)
        }
        lock.unlock()
        guard let loaded = NLEmbedding.sentenceEmbedding(for: lang) else { return nil }
        lock.lock()
        embeddingCache[key] = loaded
        lock.unlock()
        return (loaded, key)
    }

    func capabilities() -> (supportedLanguages: [String], dimensions: [String: Int]) {
        var supported: [String] = []
        var dimensions: [String: Int] = [:]
        for candidate in Self.probeLanguages {
            if let loaded = sentenceEmbedding(for: candidate.tag) {
                supported.append(loaded.tag)
                dimensions[loaded.tag] = loaded.embedding.dimension
            }
        }
        return (supported, dimensions)
    }

    func detectLanguage(text: String, maxHypotheses: Int = 5) -> [String: Any] {
        let bounded = boundNLText(text)
        let trimmed = bounded.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return ["language": NSNull(), "confidence": 0.0, "hypotheses": [:] as [String: Double]]
        }
        let limit = max(1, min(naturalLanguageMaxHypotheses, maxHypotheses))
        let recognizer = NLLanguageRecognizer()
        recognizer.processString(trimmed)
        let rawHypotheses = recognizer.languageHypotheses(withMaximum: limit)
        var hypotheses: [String: Double] = [:]
        for (lang, prob) in rawHypotheses where prob.isFinite {
            hypotheses[lang.rawValue] = (prob * 1_000_000).rounded() / 1_000_000
        }
        if let dominant = recognizer.dominantLanguage {
            let conf = rawHypotheses[dominant] ?? 0.0
            return [
                "language": dominant.rawValue,
                "confidence": conf.isFinite ? (conf * 1_000_000).rounded() / 1_000_000 : 0.0,
                "hypotheses": hypotheses,
            ]
        }
        return ["language": NSNull(), "confidence": 0.0, "hypotheses": hypotheses]
    }

    private func resolveEmbeddingSpace(sampleText: String, requestedLanguage: String?) throws -> (embedding: NLEmbedding, tag: String) {
        if let explicitTag = normalizeNLLanguageTag(requestedLanguage) {
            if let resolved = sentenceEmbedding(for: explicitTag) { return resolved }
            throw NaturalLanguageHelperError.languageUnsupported(explicitTag)
        }
        let sampleTrimmed = sampleText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !sampleTrimmed.isEmpty {
            let recognizer = NLLanguageRecognizer()
            recognizer.processString(boundNLText(sampleTrimmed, maxChars: 8_192))
            if let detected = recognizer.dominantLanguage,
               let resolved = sentenceEmbedding(for: canonicalTag(for: detected)) {
                return resolved
            }
        }
        if let english = sentenceEmbedding(for: "en") { return english }
        throw NaturalLanguageHelperError.languageUnsupported("en")
    }

    func embed(texts: [String], requestedLanguage: String?) throws -> (model: String, language: String, dimensions: Int, vectors: [[Double]?]) {
        guard !texts.isEmpty, texts.count <= naturalLanguageMaxBatchTexts else {
            throw NaturalLanguageHelperError.invalidRequest("embed expects 1 to \(naturalLanguageMaxBatchTexts) strings.")
        }
        let sample = texts.prefix(8).joined(separator: " ")
        let space = try resolveEmbeddingSpace(sampleText: sample, requestedLanguage: requestedLanguage)
        var vectors: [[Double]?] = []
        vectors.reserveCapacity(texts.count)
        for text in texts {
            let bounded = boundNLText(text).trimmingCharacters(in: .whitespacesAndNewlines)
            if bounded.isEmpty {
                vectors.append(nil)
                continue
            }
            guard let rawVector = space.embedding.vector(for: bounded) else {
                vectors.append(nil)
                continue
            }
            vectors.append(l2Normalize(rawVector))
        }
        return (
            model: "apple-nlembedding-\(space.tag)-v1",
            language: space.tag,
            dimensions: space.embedding.dimension,
            vectors: vectors
        )
    }

    func similarity(query: String, candidates: [String], requestedLanguage: String?) throws -> [String: Any] {
        guard !candidates.isEmpty, candidates.count <= naturalLanguageMaxBatchTexts - 1 else {
            throw NaturalLanguageHelperError.invalidRequest("similarity expects 1 to \(naturalLanguageMaxBatchTexts - 1) candidate strings.")
        }
        let embedded = try embed(texts: [query] + candidates, requestedLanguage: requestedLanguage)
        guard let queryVec = embedded.vectors.first ?? nil else {
            return [
                "model": embedded.model,
                "language": embedded.language,
                "dimensions": embedded.dimensions,
                "scores": candidates.map { _ in 0.0 },
            ]
        }
        let scores = embedded.vectors.dropFirst().map { candidateVec -> Double in
            guard let candidateVec else { return 0.0 }
            let score = cosineSimilarityNormalized(queryVec, candidateVec)
            return (score * 1_000_000).rounded() / 1_000_000
        }
        return [
            "model": embedded.model,
            "language": embedded.language,
            "dimensions": embedded.dimensions,
            "scores": scores,
        ]
    }
}

import CoreGraphics
import Foundation
import ImageIO
import Vision

/// Text recognition for Chronicle (specs/chronicle-screen-memory.md): Apple's Vision framework on an
/// image the helper already holds in memory. Needs no permission; nothing is written to disk.

struct RecognizeTextParams: Decodable {
    /// Base64 JPEG or PNG.
    let data: String
    let languages: [String]?
}

struct RecognizedLine: Codable, Equatable {
    let text: String
    let confidence: Double
}

struct RecognizeTextResult: Codable, Equatable {
    let text: String
    let lines: [RecognizedLine]
}

let maxRecognizeImageBytes = 24 * 1024 * 1024

func decodeImage(base64: String) throws -> CGImage {
    guard let data = Data(base64Encoded: base64), !data.isEmpty else {
        throw HelperError.invalidRequest("`data` is not a base64 image.")
    }
    guard data.count <= maxRecognizeImageBytes else {
        throw HelperError.invalidRequest("The image is larger than \(maxRecognizeImageBytes) bytes.")
    }
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        throw HelperError.invalidRequest("The image could not be decoded (JPEG or PNG expected).")
    }
    return image
}

/// Recognized lines, top to bottom and left to right.
func recognizeText(in image: CGImage, languages: [String]?) throws -> RecognizeTextResult {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    if let languages, !languages.isEmpty { request.recognitionLanguages = languages }
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform([request])
    } catch {
        throw HelperError(code: "internal", message: "Text recognition failed: \(error.localizedDescription)")
    }
    let observations = (request.results ?? []).sorted { a, b in
        let dy = a.boundingBox.midY - b.boundingBox.midY
        // Vision's origin is bottom-left: a higher midY is higher on the page.
        if abs(dy) > 0.01 { return dy > 0 }
        return a.boundingBox.minX < b.boundingBox.minX
    }
    let lines = observations.compactMap { observation -> RecognizedLine? in
        guard let candidate = observation.topCandidates(1).first else { return nil }
        let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : RecognizedLine(text: text, confidence: Double(candidate.confidence))
    }
    return RecognizeTextResult(text: lines.map(\.text).joined(separator: "\n"), lines: lines)
}

func recognizeText(_ params: RecognizeTextParams) throws -> RecognizeTextResult {
    try recognizeText(in: try decodeImage(base64: params.data), languages: params.languages)
}

import Foundation

/// Protocol and pure logic of the Orvlet image helper (specs/native-image-helper-row2835.md).
///
/// One run handles one request: the whole of stdin is a JSON object, the answer is one JSON line on stdout.
///   {"op":"prepare","data":"<base64>","mediaType":"image/png","maxDimension":2000,"maxBase64Bytes":5000000,
///    "maxRawBytes":3700000,"maxTokens":1000,"tokenToBase64CharRatio":0.125}
///   {"op":"resize","data":"<base64>","mediaType":"image/jpeg","maxDimension":1024}
///   {"op":"removeBackground","data":"<base64 PNG/JPEG>"}
///   {"op":"capabilities"}
/// Answer: {"ok":true,...} or {"ok":false,"code":"empty|invalid_request|processing_failed|too_large|unsupported|no_foreground","error":"..."}.

let imageHelperMaxInputBytes = 256 * 1024 * 1024
let imageHelperMaxDimensionLimit = 65_536.0

enum ImageHelperError: Error, Equatable {
    case invalid(String)
    case empty
    case unsupported(String)
    case failed(String)
    case tooLarge(String)
    case noForeground

    var code: String {
        switch self {
        case .invalid: return "invalid_request"
        case .empty: return "empty"
        case .unsupported: return "unsupported"
        case .failed: return "processing_failed"
        case .tooLarge: return "too_large"
        case .noForeground: return "no_foreground"
        }
    }

    var message: String {
        switch self {
        case .invalid(let text), .unsupported(let text), .failed(let text), .tooLarge(let text): return text
        case .empty: return "Image file is empty (0 bytes)"
        case .noForeground: return "No foreground subject was found in the image."
        }
    }
}

struct ImageBudget: Equatable {
    var maxBase64Bytes: Int
    var maxRawBytes: Int
    var maxTokens: Int?
    var tokenToBase64CharRatio: Double

    /// Same rule as the TypeScript adapter's fitsImageBudget.
    func fits(byteCount: Int) -> Bool {
        let base64 = (byteCount + 2) / 3 * 4
        if byteCount > maxRawBytes { return false }
        if base64 > maxBase64Bytes { return false }
        guard let tokens = maxTokens else { return true }
        return Int((Double(base64) * tokenToBase64CharRatio).rounded(.up)) <= tokens
    }
}

struct PrepareRequest: Equatable {
    var data: Data
    var mediaType: String
    var maxDimension: Int
    var budget: ImageBudget
}

enum ImageRequest: Equatable {
    case prepare(PrepareRequest)
    case resize(data: Data, mediaType: String, maxDimension: Int)
    case removeBackground(Data)
    case capabilities
}

private func positiveNumber(_ object: [String: Any], _ key: String, max: Double) throws -> Double {
    guard let number = object[key] as? NSNumber, !(object[key] is Bool) else {
        throw ImageHelperError.invalid("\(key) must be a number")
    }
    let value = number.doubleValue
    guard value.isFinite, value > 0, value <= max else {
        throw ImageHelperError.invalid("\(key) must be a positive finite number")
    }
    return value
}

private func imageData(_ object: [String: Any]) throws -> Data {
    guard let text = object["data"] as? String else { throw ImageHelperError.invalid("data must be a base64 string") }
    guard let data = Data(base64Encoded: text) else { throw ImageHelperError.invalid("data is not valid base64") }
    if data.isEmpty { throw ImageHelperError.empty }
    if data.count > imageHelperMaxInputBytes { throw ImageHelperError.invalid("data is larger than the helper accepts") }
    return data
}

func normalizeMediaType(_ value: String) -> String {
    let lower = value.lowercased()
    if lower == "image/jpg" { return "image/jpeg" }
    if ["image/jpeg", "image/png", "image/gif", "image/webp"].contains(lower) { return lower }
    return "image/png"
}

func detectMediaType(_ data: Data) -> String? {
    let b = [UInt8](data.prefix(12))
    if b.count >= 8, b[0] == 0x89, b[1] == 0x50, b[2] == 0x4E, b[3] == 0x47 { return "image/png" }
    if b.count >= 3, b[0] == 0xFF, b[1] == 0xD8, b[2] == 0xFF { return "image/jpeg" }
    if b.count >= 6, b[0] == 0x47, b[1] == 0x49, b[2] == 0x46, b[3] == 0x38 { return "image/gif" }
    if b.count >= 12, b[0] == 0x52, b[1] == 0x49, b[2] == 0x46, b[3] == 0x46, b[8] == 0x57, b[9] == 0x45, b[10] == 0x42, b[11] == 0x50 { return "image/webp" }
    return nil
}

func parseImageRequest(_ text: String) throws -> ImageRequest {
    guard let raw = text.data(using: .utf8),
          let object = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
          let op = object["op"] as? String
    else { throw ImageHelperError.invalid("The request is not a JSON object with an op") }
    switch op {
    case "capabilities":
        return .capabilities
    case "removeBackground":
        return .removeBackground(try imageData(object))
    case "resize":
        let dimension = try positiveNumber(object, "maxDimension", max: imageHelperMaxDimensionLimit)
        let data = try imageData(object)
        let media = normalizeMediaType(detectMediaType(data) ?? (object["mediaType"] as? String ?? "image/png"))
        return .resize(data: data, mediaType: media, maxDimension: Int(dimension.rounded(.down)))
    case "prepare":
        let dimension = try positiveNumber(object, "maxDimension", max: imageHelperMaxDimensionLimit)
        let base64 = try positiveNumber(object, "maxBase64Bytes", max: 4e9)
        let raw = try positiveNumber(object, "maxRawBytes", max: 4e9)
        var tokens: Int?
        if let value = object["maxTokens"], !(value is NSNull) {
            guard let number = value as? NSNumber, number.doubleValue.isFinite, number.doubleValue > 0 else {
                throw ImageHelperError.invalid("maxTokens must be a positive finite number")
            }
            tokens = Int(number.doubleValue.rounded(.down))
        }
        var ratio = 0.125
        if let value = object["tokenToBase64CharRatio"], !(value is NSNull) {
            guard let number = value as? NSNumber, number.doubleValue.isFinite, number.doubleValue > 0 else {
                throw ImageHelperError.invalid("tokenToBase64CharRatio must be a positive finite number")
            }
            ratio = number.doubleValue
        }
        let data = try imageData(object)
        let media = normalizeMediaType(detectMediaType(data) ?? (object["mediaType"] as? String ?? "image/png"))
        return .prepare(PrepareRequest(
            data: data, mediaType: media, maxDimension: Int(dimension.rounded(.down)),
            budget: ImageBudget(maxBase64Bytes: Int(base64.rounded(.down)), maxRawBytes: Int(raw.rounded(.down)), maxTokens: tokens, tokenToBase64CharRatio: ratio)))
    default:
        throw ImageHelperError.invalid("Unknown op \(op)")
    }
}

func errorAnswer(_ error: ImageHelperError) -> String {
    jsonLine(["ok": false, "code": error.code, "error": error.message])
}

func jsonLine(_ object: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
          let text = String(data: data, encoding: .utf8) else { return "{\"ok\":false,\"code\":\"processing_failed\",\"error\":\"encode\"}" }
    return text
}

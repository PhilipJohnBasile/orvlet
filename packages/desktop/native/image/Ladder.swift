import Foundation

/// The compression ladder, a port of the TypeScript adapter's strategy order (jimp-compression.ts) with the
/// same limits. Generic over the image type so tests run it without ImageIO.

enum OutputFormat: Equatable { case png, jpeg, gif }

let jpegQualitySteps = [80, 60, 40, 20]
let progressiveScaleFactors = [0.75, 0.5, 0.25]
let aggressiveJpegMaxEdges = [1000, 800, 600, 400, 300, 200]
let defaultJpegQuality = 92

struct LadderOps<Img> {
    var size: (Img) -> (width: Int, height: Int)
    /// Longest edge becomes `maxEdge` (aspect kept); unchanged copy when already within.
    var resized: (Img, Int) throws -> Img
    var encode: (Img, OutputFormat, Int) throws -> Data
}

struct Candidate {
    var data: Data
    var format: OutputFormat
    var width: Int
    var height: Int
    var strategy: String
}

func mediaType(of format: OutputFormat) -> String {
    switch format {
    case .png: return "image/png"
    case .jpeg: return "image/jpeg"
    case .gif: return "image/gif"
    }
}

func outputFormat(forMediaType media: String) -> OutputFormat? {
    switch media {
    case "image/png": return .png
    case "image/jpeg": return .jpeg
    case "image/gif": return .gif
    default: return nil
    }
}

func longestEdge(_ size: (width: Int, height: Int)) -> Int { max(size.width, size.height) }

func findFirstFittingCandidate<Img>(image: Img, source: OutputFormat, maxDimension: Int, budget: ImageBudget, ops: LadderOps<Img>) throws -> Candidate? {
    func make(_ img: Img, _ format: OutputFormat, _ quality: Int, _ strategy: String) throws -> Candidate {
        let data = try ops.encode(img, format, quality)
        let s = ops.size(img)
        return Candidate(data: data, format: format, width: s.width, height: s.height, strategy: strategy)
    }
    func fit(_ c: Candidate) -> Candidate? { budget.fits(byteCount: c.data.count) ? c : nil }
    func jpegLoop(_ img: Img) throws -> Candidate? {
        for q in jpegQualitySteps {
            if let c = fit(try make(img, .jpeg, q, "jpeg-quality")) { return c }
        }
        return nil
    }
    func formatPreserving(_ img: Img) throws -> Candidate? {
        switch source {
        case .png: return fit(try make(img, .png, 0, "png-optimized"))
        case .jpeg: return try jpegLoop(img)
        case .gif: return fit(try make(img, .gif, 0, "preserve-format"))
        }
    }
    let originalSize = ops.size(image)
    let within = originalSize.width <= maxDimension && originalSize.height <= maxDimension
    let preserveAfterInitial = source != .png

    if within, let c = try formatPreserving(image) { return c }

    let bounded = try ops.resized(image, maxDimension)
    let boundedSize = ops.size(bounded)
    if preserveAfterInitial, boundedSize != originalSize {
        if let c = fit(try make(bounded, source, source == .jpeg ? defaultJpegQuality : 0, "resized")) { return c }
    }
    if !within, preserveAfterInitial, let c = try formatPreserving(bounded) { return c }
    if let c = try jpegLoop(bounded) { return c }

    for scale in progressiveScaleFactors {
        let edge = max(1, Int((Double(longestEdge(boundedSize)) * scale).rounded()))
        let scaled = try ops.resized(bounded, edge)
        if preserveAfterInitial, let c = try formatPreserving(scaled) { return c }
        if let c = try jpegLoop(scaled) { return c }
    }
    for edge in aggressiveJpegMaxEdges {
        let scaled = try ops.resized(image, min(edge, maxDimension))
        if let c = fit(try make(scaled, .jpeg, 20, "jpeg-fallback")) { return c }
    }
    return nil
}

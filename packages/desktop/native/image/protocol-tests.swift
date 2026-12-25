import Foundation

/// Unit tests for the image helper protocol, budget and ladder. Run with:
///   swiftc -O -parse-as-library -target arm64-apple-macos14.0 Protocol.swift Ladder.swift protocol-tests.swift -o /tmp/image-tests && /tmp/image-tests
/// No image is decoded; the ladder runs on a fake image whose encoded size is a function of its pixels and quality.

@main struct ProtocolTests {
    static func main() {
        var failures: [String] = []
        func check(_ name: String, _ condition: Bool) { if !condition { failures.append(name) } }
        func parseError(_ text: String) -> ImageHelperError? {
            do { _ = try parseImageRequest(text); return nil } catch { return error as? ImageHelperError }
        }
        let b64 = Data([0x89, 0x50, 0x4E, 0x47, 0, 0, 0, 0]).base64EncodedString()
        let base = "\"data\":\"\(b64)\",\"mediaType\":\"image/png\",\"maxDimension\":2000,\"maxBase64Bytes\":5000000,\"maxRawBytes\":3700000"

        check("prepare parses", { if case .prepare(let r)? = try? parseImageRequest("{\"op\":\"prepare\",\(base)}") { return r.maxDimension == 2000 && r.budget.maxRawBytes == 3_700_000 && r.budget.tokenToBase64CharRatio == 0.125 && r.mediaType == "image/png" }; return false }())
        check("unknown op", parseError("{\"op\":\"x\"}")?.code == "invalid_request")
        check("not json", parseError("hello")?.code == "invalid_request")
        check("zero dimension", parseError("{\"op\":\"resize\",\"data\":\"\(b64)\",\"maxDimension\":0}")?.code == "invalid_request")
        check("negative budget", parseError("{\"op\":\"prepare\",\"data\":\"\(b64)\",\"maxDimension\":9,\"maxBase64Bytes\":-1,\"maxRawBytes\":5}")?.code == "invalid_request")
        check("string dimension", parseError("{\"op\":\"resize\",\"data\":\"\(b64)\",\"maxDimension\":\"9\"}")?.code == "invalid_request")
        check("bool dimension", parseError("{\"op\":\"resize\",\"data\":\"\(b64)\",\"maxDimension\":true}")?.code == "invalid_request")
        check("bad base64", parseError("{\"op\":\"resize\",\"data\":\"***\",\"maxDimension\":9}")?.code == "invalid_request")
        check("empty data", parseError("{\"op\":\"removeBackground\",\"data\":\"\"}")?.code == "empty")
        check("bad tokens", parseError("{\"op\":\"prepare\",\(base),\"maxTokens\":-4}")?.code == "invalid_request")
        check("capabilities", (try? parseImageRequest("{\"op\":\"capabilities\"}")) == .capabilities)
        check("magic wins over declared type", normalizeMediaType(detectMediaType(Data([0xFF, 0xD8, 0xFF, 0xE0])) ?? "") == "image/jpeg")
        check("jpg alias", normalizeMediaType("IMAGE/JPG") == "image/jpeg")

        let budget = ImageBudget(maxBase64Bytes: 5_000_000, maxRawBytes: 3_700_000, maxTokens: nil, tokenToBase64CharRatio: 0.125)
        check("fits raw", budget.fits(byteCount: 3_700_000))
        check("raw over", !budget.fits(byteCount: 3_700_001))
        check("base64 over", !ImageBudget(maxBase64Bytes: 100, maxRawBytes: 1000, maxTokens: nil, tokenToBase64CharRatio: 0.125).fits(byteCount: 80))
        check("token cap", !ImageBudget(maxBase64Bytes: 1000, maxRawBytes: 1000, maxTokens: 10, tokenToBase64CharRatio: 0.125).fits(byteCount: 100))

        // Fake image: pixels w*h; encoded bytes = pixels * bytesPerPixel(format, quality) / 100.
        struct Fake { var w: Int; var h: Int }
        func ops(png: Int = 400, jpegPerQ: Int = 10) -> LadderOps<Fake> {
            LadderOps<Fake>(
                size: { ($0.w, $0.h) },
                resized: { img, edge in
                    let longest = max(img.w, img.h)
                    if longest <= edge { return img }
                    let s = Double(edge) / Double(longest)
                    return Fake(w: max(1, Int((Double(img.w) * s).rounded())), h: max(1, Int((Double(img.h) * s).rounded())))
                },
                encode: { img, format, q in
                    let px = img.w * img.h
                    switch format {
                    case .png: return Data(count: px * png / 100)
                    case .gif: return Data(count: px * 100 / 100)
                    case .jpeg: return Data(count: px * jpegPerQ * max(q, 1) / 10000)
                    }
                })
        }
        func run(_ img: Fake, _ source: OutputFormat, _ maxDim: Int, _ b: ImageBudget, _ o: LadderOps<Fake>) -> Candidate? {
            try? findFirstFittingCandidate(image: img, source: source, maxDimension: maxDim, budget: b, ops: o)
        }
        let big = Fake(w: 3000, h: 2000)
        if let c = run(big, .png, 2000, budget, ops()) {
            check("png over dimension ends bounded", max(c.width, c.height) <= 2000)
            check("png big -> within raw", c.data.count <= 3_700_000)
        } else { check("png big found a candidate", false) }
        if let c = run(Fake(w: 1000, h: 500), .png, 2000, budget, ops(png: 100)) {
            check("small png keeps png-optimized", c.strategy == "png-optimized" && c.format == .png && c.width == 1000)
        } else { check("small png candidate", false) }
        let tight = ImageBudget(maxBase64Bytes: 60_000, maxRawBytes: 40_000, maxTokens: nil, tokenToBase64CharRatio: 0.125)
        if let c = run(big, .png, 2000, tight, ops()) {
            check("tight budget respected", c.data.count <= 40_000 && tight.fits(byteCount: c.data.count))
            check("tight budget never exceeds maxDimension", max(c.width, c.height) <= 2000)
        } else { check("tight budget candidate", false) }
        check("impossible budget gives nothing", run(big, .png, 2000, ImageBudget(maxBase64Bytes: 4, maxRawBytes: 1, maxTokens: nil, tokenToBase64CharRatio: 0.125), ops()) == nil)
        if let c = run(Fake(w: 4000, h: 1000), .jpeg, 1000, budget, ops()) {
            check("jpeg source stays jpeg", c.format == .jpeg && c.width == 1000 && c.height == 250)
        } else { check("jpeg candidate", false) }
        if let c = run(Fake(w: 3000, h: 2000), .jpeg, 2000, budget, ops()) {
            check("aspect kept on resize", c.width == 2000 && c.height == 1333)
        } else { check("aspect candidate", false) }

        if failures.isEmpty { print("image helper protocol tests: all passed") } else { print("FAILED: \(failures.joined(separator: ", "))"); exit(1) }
    }
}

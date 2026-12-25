import AppKit
import Foundation

/// Text recognition test for Chronicle (specs/chronicle-screen-memory.md). Renders text into an
/// image in memory and recognizes it with Vision; needs no permission and no window. Run with:
///   swiftc -O -parse-as-library -target arm64-apple-macos14.0 Protocol.swift TextRecognition.swift ocr-tests.swift -o /tmp/cu-ocr && /tmp/cu-ocr

func renderPNG(lines: [String]) -> String {
    let size = NSSize(width: 900, height: 60 + 50 * lines.count)
    let image = NSImage(size: size)
    image.lockFocus()
    NSColor.white.setFill()
    NSRect(origin: .zero, size: size).fill()
    let attributes: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 32),
        .foregroundColor: NSColor.black,
    ]
    for (index, line) in lines.enumerated() {
        (line as NSString).draw(at: NSPoint(x: 30, y: size.height - 70 - CGFloat(index) * 50), withAttributes: attributes)
    }
    image.unlockFocus()
    let rep = NSBitmapImageRep(data: image.tiffRepresentation!)!
    return rep.representation(using: .png, properties: [:])!.base64EncodedString()
}

@main struct OcrTests {
    static func main() {
        var failures: [String] = []
        func check(_ name: String, _ condition: Bool) {
            print(condition ? "[OK] \(name)" : "[FAIL] \(name)")
            if !condition { failures.append(name) }
        }

        let png = renderPNG(lines: ["Build failed: missing semicolon", "Order 4217 shipped today"])
        do {
            let result = try recognizeText(RecognizeTextParams(data: png, languages: ["en-US"]))
            print("recognized: \(result.text.replacingOccurrences(of: "\n", with: " | "))")
            check("two lines recognized", result.lines.count == 2)
            check("first line first", result.lines.first?.text.lowercased().contains("build failed") == true)
            check("second line text", result.text.contains("4217"))
            check("confidence reported", result.lines.allSatisfy { $0.confidence > 0 })
        } catch {
            check("recognition ran: \(error)", false)
        }
        do {
            _ = try recognizeText(RecognizeTextParams(data: "not base64!", languages: nil))
            check("invalid data refused", false)
        } catch let error as HelperError {
            check("invalid data refused", error.code == "invalid_request")
        } catch {
            check("invalid data refused", false)
        }
        do {
            _ = try recognizeText(RecognizeTextParams(data: Data("hello".utf8).base64EncodedString(), languages: nil))
            check("non-image refused", false)
        } catch let error as HelperError {
            check("non-image refused", error.code == "invalid_request")
        } catch {
            check("non-image refused", false)
        }
        if failures.isEmpty {
            print("All OCR tests passed.")
            exit(0)
        }
        print("\(failures.count) OCR test(s) failed.")
        exit(1)
    }
}

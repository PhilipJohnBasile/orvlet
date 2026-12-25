// orvlet-pdf-text: extracts the text of a PDF page by page in reading order, or recognizes the text
// of an image, for knowledge collections (specs/knowledge-collections.md, "PDF text extraction") and
// the Read tool (specs/document-reading.md, "PDF text").
//
// Usage: orvlet-pdf-text <file.pdf> [--max-pages N] [--max-ocr-pages N] [--no-ocr] [--content-order]
//        orvlet-pdf-text --image <file.png|jpg|heic|tiff|gif|bmp|webp>
//        orvlet-pdf-text --scan-pdf <manifest.json> --output <file.pdf> --previews <dir>
//        orvlet-pdf-text --video-frames <file> --output-dir <dir> [--max-frames N] [--interval S]
//          (specs/local-file-search.md; implemented in VideoFrames.swift)
//          (specs/document-scan-pdf.md; implemented in ScanToPdf.swift)
// Prints one JSON object on stdout (an image is one page):
//   { "ok": true, "pageCount": N, "pages": [{ "page": 1, "text": "…", "method": "text" | "ocr" | "empty" }] }
//   { "ok": false, "code": "…", "message": "…" }
// PDFKit reads the text layer; a page without one is recognized with Vision on this Mac.
// No network access and no privacy permission is needed.

import CoreGraphics
import Foundation
import ImageIO
import PDFKit
import Vision

struct PageOutput: Encodable {
  let page: Int
  let text: String
  let method: String
}

struct SuccessOutput: Encodable {
  let ok: Bool
  let pageCount: Int
  let pages: [PageOutput]
}

struct FailureOutput: Encodable {
  let ok: Bool
  let code: String
  let message: String
}

func emit<Value: Encodable>(_ value: Value) {
  let encoder = JSONEncoder()
  guard let data = try? encoder.encode(value) else { exit(3) }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
}

func fail(_ code: String, _ message: String) -> Never {
  emit(FailureOutput(ok: false, code: code, message: message))
  exit(1)
}

/// Longest side of a page image given to text recognition.
let maximumImageDimension: CGFloat = 2_000

func renderPage(_ page: PDFPage) -> CGImage? {
  guard let reference = page.pageRef else { return nil }
  let box = reference.getBoxRect(.cropBox)
  guard box.width > 0, box.height > 0, box.width.isFinite, box.height.isFinite else { return nil }
  let quarterTurn = abs(reference.rotationAngle) % 180 == 90
  let width = quarterTurn ? box.height : box.width
  let height = quarterTurn ? box.width : box.height
  let scale = min(2, maximumImageDimension / max(width, height))
  let pixelWidth = max(1, Int((width * scale).rounded(.up)))
  let pixelHeight = max(1, Int((height * scale).rounded(.up)))
  guard let context = CGContext(
    data: nil, width: pixelWidth, height: pixelHeight, bitsPerComponent: 8, bytesPerRow: pixelWidth * 4,
    space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)
  else { return nil }
  let target = CGRect(x: 0, y: 0, width: pixelWidth, height: pixelHeight)
  context.setFillColor(CGColor(gray: 1, alpha: 1))
  context.fill(target)
  context.concatenate(reference.getDrawingTransform(.cropBox, rect: target, rotate: 0, preserveAspectRatio: true))
  context.drawPDFPage(reference)
  return context.makeImage()
}

/// Reads a page in visual reading order instead of the order the content stream draws it.
///
/// Flattened forms commonly draw labels and values out of order (a value appended after all
/// labels, a field appearance drawn last). PDFKit's `page.string` follows the content stream, so
/// its text can read "Amount 10.00 Total 10.00 Name Ada" when the page reads "Name Ada Amount
/// 10.00 Total 10.00". This walks every glyph's bounds, groups glyphs into visual lines from the
/// top of the page down, and orders each line left to right. Columns that share a baseline are
/// read left to right, which is the reading order of a flattened form row.
func readingOrderText(_ page: PDFPage) -> String {
  // Line selections keep the page's text and spaces; only their visual order is rebuilt. A glyph
  // walk would need to re-invent word spacing, which loses text in form fields drawn as fragments.
  guard let wholePage = page.selection(for: page.bounds(for: .cropBox)) else {
    return page.string ?? ""
  }
  let lines = wholePage.selectionsByLine()
  guard !lines.isEmpty else { return page.string ?? "" }
  let heights = lines.map { $0.bounds(for: page).height }.sorted()
  let tolerance = max(2, heights[heights.count / 2] * 0.45)
  let ordered = lines.sorted { left, right in
    let leftBounds = left.bounds(for: page)
    let rightBounds = right.bounds(for: page)
    if abs(leftBounds.midY - rightBounds.midY) > tolerance {
      return leftBounds.midY > rightBounds.midY
    }
    return leftBounds.minX < rightBounds.minX
  }
  var rows: [(midY: CGFloat, text: [String])] = []
  for line in ordered {
    let bounds = line.bounds(for: page)
    let text = (line.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { continue }
    if let last = rows.last, abs(last.midY - bounds.midY) <= tolerance {
      rows[rows.count - 1].text.append(text)
      rows[rows.count - 1].midY = (last.midY * CGFloat(last.text.count) + bounds.midY)
        / CGFloat(last.text.count + 1)
    } else {
      rows.append((bounds.midY, [text]))
    }
  }
  return rows
    .map { $0.text.joined(separator: "  ") }
    .joined(separator: "\n")
}

func recognizeLegacy(_ image: CGImage) throws -> String {
  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.usesLanguageCorrection = true
  try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
  return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
}

func recognize(_ image: CGImage, structured: Bool = false) async throws -> String {
  if structured, let markdown = try? await recognizeStructuredMarkdown(image), !markdown.isEmpty {
    return markdown
  }
  if #available(macOS 15.0, *) {
    var request = RecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    let observations = try await request.perform(on: image)
    return observations.compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
  }
  return try recognizeLegacy(image)
}

/// Decodes an image file at most twice `maximumImageDimension` on its longest side (a huge image
/// never needs its full-size bitmap in memory) and flattens it onto white, so text on a transparent
/// background is recognized like text on paper.
func loadImage(_ path: String) -> CGImage? {
  guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
    CGImageSourceGetCount(source) > 0
  else { return nil }
  let options: [CFString: Any] = [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: Int(maximumImageDimension * 2),
  ]
  guard let decoded = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
  guard let context = CGContext(
    data: nil, width: decoded.width, height: decoded.height, bitsPerComponent: 8, bytesPerRow: decoded.width * 4,
    space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)
  else { return decoded }
  let target = CGRect(x: 0, y: 0, width: decoded.width, height: decoded.height)
  context.setFillColor(CGColor(gray: 1, alpha: 1))
  context.fill(target)
  context.draw(decoded, in: target)
  return context.makeImage() ?? decoded
}

var arguments = Array(CommandLine.arguments.dropFirst())
if arguments.first == "--scan-pdf" { runScanToPdf(arguments) }
if arguments.first == "--video-frames" { runVideoFrames(arguments) }
if arguments.first == "--list-cameras" { runListCameras() }
if arguments.first == "--capture-camera" { runCaptureCamera(arguments) }
var maximumPages = 2_000
var maximumOcrPages = 50
var ocrEnabled = true
var imageMode = false
var structuredMode = false
/// Content-stream order, for callers that want the PDF's own text object sequence; visual reading
/// order is the default.
var contentOrder = false
var path: String?
while !arguments.isEmpty {
  let argument = arguments.removeFirst()
  switch argument {
  case "--max-pages":
    guard let value = arguments.first.flatMap(Int.init), value > 0 else { fail("usage", "--max-pages needs a positive number.") }
    maximumPages = value
    arguments.removeFirst()
  case "--max-ocr-pages":
    guard let value = arguments.first.flatMap(Int.init), value >= 0 else { fail("usage", "--max-ocr-pages needs a number.") }
    maximumOcrPages = value
    arguments.removeFirst()
  case "--no-ocr":
    ocrEnabled = false
  case "--content-order":
    contentOrder = true
  case "--reading-order":
    contentOrder = false
  case "--structured":
    structuredMode = true
  case "--image":
    imageMode = true
  default:
    guard path == nil else { fail("usage", "Pass exactly one PDF path.") }
    path = argument
  }
}
guard let path else { fail("usage", "Usage: orvlet-pdf-text <file.pdf> [--max-pages N] [--max-ocr-pages N] [--no-ocr] [--structured] | --image <file>") }

if imageMode {
  guard let image = loadImage(path) else { fail("unreadable", "This file could not be opened as an image.") }
  let recognized: String
  do {
    recognized = try await recognize(image, structured: structuredMode).trimmingCharacters(in: .whitespacesAndNewlines)
  } catch {
    fail("ocr_failed", "Text recognition failed: \(error.localizedDescription)")
  }
  emit(SuccessOutput(ok: true, pageCount: 1, pages: [PageOutput(page: 1, text: recognized, method: recognized.isEmpty ? "empty" : "ocr")]))
  exit(0)
}

guard let document = PDFDocument(url: URL(fileURLWithPath: path)) else {
  fail("unreadable", "PDFKit could not open this file as a PDF.")
}
if document.isLocked && !document.unlock(withPassword: "") {
  fail("locked", "This PDF is protected with a password.")
}
guard document.allowsCopying else { fail("copy_forbidden", "This PDF does not permit text extraction.") }
let pageCount = document.pageCount
guard pageCount <= maximumPages else { fail("too_many_pages", "This PDF has \(pageCount) pages; at most \(maximumPages) are indexed.") }

var pages: [PageOutput] = []
var ocrPages = 0
for index in 0..<pageCount {
  guard let page = document.page(at: index) else { continue }
  if structuredMode, ocrEnabled, ocrPages < maximumOcrPages, let image = renderPage(page) {
    ocrPages += 1
    let structured = ((try? await recognize(image, structured: true)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !structured.isEmpty {
      pages.append(PageOutput(page: index + 1, text: structured, method: "ocr"))
      continue
    }
  }
  let text = (contentOrder ? (page.string ?? "") : readingOrderText(page))
    .trimmingCharacters(in: .whitespacesAndNewlines)
  if !text.isEmpty {
    pages.append(PageOutput(page: index + 1, text: text, method: "text"))
    continue
  }
  guard ocrEnabled, ocrPages < maximumOcrPages, let image = renderPage(page) else {
    pages.append(PageOutput(page: index + 1, text: "", method: "empty"))
    continue
  }
  ocrPages += 1
  let recognized = ((try? await recognize(image, structured: structuredMode)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
  pages.append(PageOutput(page: index + 1, text: recognized, method: recognized.isEmpty ? "empty" : "ocr"))
}
emit(SuccessOutput(ok: true, pageCount: pageCount, pages: pages))

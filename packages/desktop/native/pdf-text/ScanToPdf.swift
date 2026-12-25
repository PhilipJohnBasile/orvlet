// `orvlet-pdf-text --scan-pdf <manifest.json> --output <file.pdf> --previews <dir>`: assembles chosen
// document images into one searchable PDF (specs/document-scan-pdf.md). Each page is decoded, rotated,
// cropped and recognized with Vision on this Mac; the PDF page is the image with every recognized line
// drawn in invisible text. The written PDF is then reopened with PDFKit and its text layer reported.
//
// Output: one JSON line per finished page, then one final JSON object:
//   {"event":"page","index":0,"page":1,"pageCount":3,"characters":42}
//   {"ok":true,"pageCount":3,"pages":[{"page":1,"recognizedText":"…","pdfText":"…","preview":"page-1.jpg",
//     "width":612,"height":792}]}
//   {"ok":false,"code":"ocr_failed","page":2,"message":"Text recognition failed on page 2."}

import CoreGraphics
import CoreText
import Foundation
import ImageIO
import PDFKit
import UniformTypeIdentifiers
import Vision

struct ScanCrop: Decodable {
  let top: Double
  let right: Double
  let bottom: Double
  let left: Double
}

struct ScanManifestPage: Decodable {
  let source: String
  let rotation: Int
  let crop: ScanCrop
  let autoDeskew: Bool?
}

struct ScanManifest: Decodable {
  let pages: [ScanManifestPage]
}

struct ScanProgress: Encodable {
  let event = "page"
  let index: Int
  let page: Int
  let pageCount: Int
  let characters: Int
}

struct ScanPageOutput: Encodable {
  let page: Int
  let recognizedText: String
  let pdfText: String
  let preview: String
  let width: Double
  let height: Double
  let structuredText: String?
  let barcodes: [ScanBarcode]
}

struct ScanSuccess: Encodable {
  let ok = true
  let pageCount: Int
  let pages: [ScanPageOutput]
}

struct ScanFailure: Encodable {
  let ok = false
  let code: String
  let page: Int?
  let message: String
}

struct ScanOptions {
  var manifestPath: String?
  var outputPath: String?
  var previewsPath: String?
  var failOcrPage: Int?
  var pageDelayMs = 0
  var autoDeskew = false
}

/// Longest side a scanned page is decoded at.
let scanMaximumDimension = 4_000
/// Longest side of a page preview image.
let scanPreviewDimension = 1_000
/// PDF page width in points; the height follows the cropped image's aspect ratio.
let scanPageWidth: CGFloat = 612

struct ScanLine {
  let text: String
  /// Normalized, bottom-left origin (Vision's convention, which is also PDF's).
  let box: CGRect
}

struct RecognitionFault: Error {}

func scanFail(_ code: String, _ message: String, page: Int? = nil) -> Never {
  emit(ScanFailure(code: code, page: page, message: message))
  exit(1)
}

func emitLine<Value: Encodable>(_ value: Value) {
  emit(value)
  fflush(stdout)
}

func makeRGBContext(width: Int, height: Int) -> CGContext? {
  CGContext(
    data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
    space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)
}

/// Decodes with the file's orientation applied and flattens onto white.
func decodeScanImage(_ path: String) -> CGImage? {
  guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
    CGImageSourceGetCount(source) > 0
  else { return nil }
  let options: [CFString: Any] = [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: scanMaximumDimension,
  ]
  guard let decoded = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
    let context = makeRGBContext(width: decoded.width, height: decoded.height)
  else { return nil }
  let target = CGRect(x: 0, y: 0, width: decoded.width, height: decoded.height)
  context.setFillColor(CGColor(gray: 1, alpha: 1))
  context.fill(target)
  context.draw(decoded, in: target)
  return context.makeImage()
}

/// Rotates clockwise by `degrees` (a multiple of 90).
func rotateScanImage(_ image: CGImage, degrees: Int) -> CGImage? {
  let turns = ((degrees / 90) % 4 + 4) % 4
  if turns == 0 { return image }
  let width = turns % 2 == 0 ? image.width : image.height
  let height = turns % 2 == 0 ? image.height : image.width
  guard let context = makeRGBContext(width: width, height: height) else { return nil }
  // Core Graphics has a bottom-left origin and positive angles turn counterclockwise.
  context.translateBy(x: CGFloat(width) / 2, y: CGFloat(height) / 2)
  context.rotate(by: -CGFloat(turns) * .pi / 2)
  context.draw(image, in: CGRect(
    x: -CGFloat(image.width) / 2, y: -CGFloat(image.height) / 2,
    width: CGFloat(image.width), height: CGFloat(image.height)))
  return context.makeImage()
}

/// Crops by insets (fractions of each side) of the already rotated image.
func cropScanImage(_ image: CGImage, crop: ScanCrop) -> CGImage? {
  let clamp = { (value: Double) in min(0.45, max(0, value.isFinite ? value : 0)) }
  let top = clamp(crop.top), right = clamp(crop.right), bottom = clamp(crop.bottom), left = clamp(crop.left)
  if top == 0 && right == 0 && bottom == 0 && left == 0 { return image }
  let width = Double(image.width), height = Double(image.height)
  // CGImage cropping uses a top-left origin.
  let rect = CGRect(
    x: (left * width).rounded(), y: (top * height).rounded(),
    width: max(1, ((1 - left - right) * width).rounded()), height: max(1, ((1 - top - bottom) * height).rounded()))
  return image.cropping(to: rect)
}

func recognizeScanLines(_ image: CGImage) throws -> [ScanLine] {
  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.usesLanguageCorrection = true
  try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
  return (request.results ?? []).compactMap { observation in
    guard let text = observation.topCandidates(1).first?.string,
      !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return nil }
    return ScanLine(text: text, box: observation.boundingBox)
  }
}

func writeScanPreview(_ image: CGImage, to url: URL) -> Bool {
  let scale = min(1, Double(scanPreviewDimension) / Double(max(image.width, image.height)))
  let width = max(1, Int((Double(image.width) * scale).rounded()))
  let height = max(1, Int((Double(image.height) * scale).rounded()))
  guard let context = makeRGBContext(width: width, height: height) else { return false }
  context.interpolationQuality = .high
  context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
  guard let scaled = context.makeImage(),
    let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.jpeg.identifier as CFString, 1, nil)
  else { return false }
  CGImageDestinationAddImage(destination, scaled, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
  return CGImageDestinationFinalize(destination)
}

/// Draws `lines` invisibly over the page, each scaled to its recognized box.
func drawInvisibleText(_ lines: [ScanLine], in context: CGContext, pageSize: CGSize) {
  context.saveGState()
  context.setTextDrawingMode(.invisible)
  for line in lines {
    let box = CGRect(
      x: line.box.minX * pageSize.width, y: line.box.minY * pageSize.height,
      width: line.box.width * pageSize.width, height: line.box.height * pageSize.height)
    guard box.width > 0, box.height > 0 else { continue }
    let fontSize = max(1, box.height * 0.85)
    let font = CTFontCreateWithName("Helvetica" as CFString, fontSize, nil)
    let attributed = NSAttributedString(string: line.text, attributes: [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
    ])
    let ctLine = CTLineCreateWithAttributedString(attributed)
    let natural = CGFloat(CTLineGetTypographicBounds(ctLine, nil, nil, nil))
    let horizontalScale = natural > 0 ? box.width / natural : 1
    context.textMatrix = CGAffineTransform(scaleX: horizontalScale, y: 1)
    context.textPosition = CGPoint(x: box.minX, y: box.minY + box.height * 0.15)
    CTLineDraw(ctLine, context)
  }
  context.restoreGState()
}

func parseScanOptions(_ arguments: [String]) -> ScanOptions {
  var options = ScanOptions()
  var rest = arguments
  while !rest.isEmpty {
    let argument = rest.removeFirst()
    func value() -> String {
      guard let next = rest.first else { scanFail("usage", "\(argument) needs a value.") }
      rest.removeFirst()
      return next
    }
    switch argument {
    case "--scan-pdf": options.manifestPath = value()
    case "--output": options.outputPath = value()
    case "--previews": options.previewsPath = value()
    case "--auto-deskew": options.autoDeskew = true
    case "--fail-ocr-page":
      guard let page = Int(value()), page > 0 else { scanFail("usage", "--fail-ocr-page needs a page number.") }
      options.failOcrPage = page
    case "--page-delay-ms":
      guard let delay = Int(value()), delay >= 0, delay <= 60_000 else { scanFail("usage", "--page-delay-ms needs 0–60000.") }
      options.pageDelayMs = delay
    default: scanFail("usage", "Unknown argument for --scan-pdf.")
    }
  }
  return options
}

func runScanToPdf(_ arguments: [String]) -> Never {
  let options = parseScanOptions(arguments)
  guard let manifestPath = options.manifestPath, let outputPath = options.outputPath,
    let previewsPath = options.previewsPath
  else { scanFail("usage", "Usage: orvlet-pdf-text --scan-pdf <manifest.json> --output <file.pdf> --previews <dir>") }
  guard let manifestData = FileManager.default.contents(atPath: manifestPath),
    let manifest = try? JSONDecoder().decode(ScanManifest.self, from: manifestData)
  else { scanFail("usage", "The scan manifest could not be read.") }
  guard (1...30).contains(manifest.pages.count) else { scanFail("usage", "A scan has 1 to 30 pages.") }
  if manifest.pages.contains(where: { $0.rotation % 90 != 0 }) {
    scanFail("usage", "Rotation must be a multiple of 90 degrees.")
  }

  let outputURL = URL(fileURLWithPath: outputPath)
  let previewsURL = URL(fileURLWithPath: previewsPath, isDirectory: true)
  do {
    try FileManager.default.createDirectory(at: previewsURL, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
  } catch {
    scanFail("write_failed", "The preview folder could not be created.")
  }
  var mediaBox = CGRect(x: 0, y: 0, width: scanPageWidth, height: 792)
  guard let pdf = CGContext(outputURL as CFURL, mediaBox: &mediaBox, [
    kCGPDFContextCreator: "Orvlet document scan",
  ] as CFDictionary) else { scanFail("write_failed", "The PDF could not be created.") }

  var recognized: [(text: String, structuredText: String?, barcodes: [ScanBarcode], preview: String, size: CGSize)] = []
  for (index, page) in manifest.pages.enumerated() {
    let number = index + 1
    if options.pageDelayMs > 0 { usleep(UInt32(options.pageDelayMs) * 1_000) }
    guard let decoded = decodeScanImage(page.source) else {
      scanFail("unreadable", "Page \(number) could not be read as an image.", page: number)
    }
    guard let rotated = rotateScanImage(decoded, degrees: page.rotation),
      let cropped = cropScanImage(rotated, crop: page.crop)
    else { scanFail("transform_failed", "Page \(number) could not be rotated or cropped.", page: number) }
    let processed = (page.autoDeskew ?? options.autoDeskew) ? autoDeskewScanImage(cropped) : cropped
    let lines: [ScanLine]
    do {
      if options.failOcrPage == number { throw RecognitionFault() }
      lines = try recognizeScanLines(processed)
    } catch {
      scanFail("ocr_failed", "Text recognition failed on page \(number).", page: number)
    }
    let structured = recognizeStructuredMarkdownSync(processed)
    let barcodes = detectScanBarcodes(processed)
    let pageSize = CGSize(
      width: scanPageWidth, height: (scanPageWidth * CGFloat(processed.height) / CGFloat(processed.width)).rounded())
    var box = CGRect(origin: .zero, size: pageSize)
    let pageInfo = [kCGPDFContextMediaBox as String: Data(bytes: &box, count: MemoryLayout<CGRect>.size)] as CFDictionary
    pdf.beginPDFPage(pageInfo)
    pdf.draw(processed, in: box)
    drawInvisibleText(lines, in: pdf, pageSize: pageSize)
    pdf.endPDFPage()
    let previewName = "page-\(number).jpg"
    guard writeScanPreview(processed, to: previewsURL.appendingPathComponent(previewName)) else {
      scanFail("write_failed", "The preview of page \(number) could not be written.", page: number)
    }
    let text = lines.map(\.text).joined(separator: "\n")
    recognized.append((text, structured, barcodes, previewName, pageSize))
    emitLine(ScanProgress(index: index, page: number, pageCount: manifest.pages.count, characters: text.count))
  }
  pdf.closePDF()

  guard let document = PDFDocument(url: outputURL), document.pageCount == recognized.count else {
    scanFail("write_failed", "The written PDF could not be reopened.")
  }
  let pages = recognized.enumerated().map { index, entry in
    ScanPageOutput(
      page: index + 1, recognizedText: entry.text,
      pdfText: (document.page(at: index)?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
      preview: entry.preview, width: Double(entry.size.width), height: Double(entry.size.height),
      structuredText: entry.structuredText, barcodes: entry.barcodes)
  }
  emitLine(ScanSuccess(pageCount: pages.count, pages: pages))
  exit(0)
}

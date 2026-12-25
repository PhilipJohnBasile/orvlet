// Vision document understanding, auto-deskew (DetectDocumentSegmentationRequest + CIPerspectiveCorrection),
// and barcode extraction (DetectBarcodesRequest) for orvlet-pdf-text (specs/document-reading.md,
// specs/document-scan-pdf.md).

import CoreGraphics
import CoreImage
import Foundation
import Vision

struct ScanBarcode: Encodable {
  let payload: String
  let symbology: String
  let confidence: Double
}

private let visionCIContext = CIContext(options: [.useSoftwareRenderer: false])

/// Extracts structured Markdown (tables, lists, headings, deduplicated paragraphs) using
/// `RecognizeDocumentsRequest` on macOS 26+ (Apple Neural Engine), falling back cleanly on earlier OS.
func recognizeStructuredMarkdown(_ image: CGImage) async throws -> String? {
  if #available(macOS 26.0, *) {
    let request = RecognizeDocumentsRequest()
    let observations = try await request.perform(on: image)
    guard let doc = observations.first?.document else { return nil }

    var sections: [(topY: CGFloat, text: String)] = []
    var coveredTexts = Set<String>()

    func recordCovered(_ raw: String) {
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty { coveredTexts.insert(trimmed) }
    }

    for table in doc.tables {
      let markdown = formatDocumentTableMarkdown(table)
      guard !markdown.isEmpty else { continue }
      for row in table.rows {
        for cell in row {
          recordCovered(cell.content.text.transcript)
        }
      }
      sections.append((table.boundingRegion.boundingBox.cgRect.maxY, markdown))
    }

    for list in doc.lists {
      var listLines: [String] = []
      for (index, item) in list.items.enumerated() {
        let content = item.content.text.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !content.isEmpty else { continue }
        recordCovered(content)
        let marker = item.markerString.trimmingCharacters(in: .whitespacesAndNewlines)
        let bullet = marker.contains(".") || marker.first?.isNumber == true ? "\(index + 1)." : "-"
        listLines.append("\(bullet) \(content)")
      }
      if !listLines.isEmpty {
        sections.append((list.boundingRegion.boundingBox.cgRect.maxY, listLines.joined(separator: "\n")))
      }
    }

    if let title = doc.title {
      let titleText = title.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
      if !titleText.isEmpty, !coveredTexts.contains(titleText) {
        recordCovered(titleText)
        sections.append((title.boundingRegion.boundingBox.cgRect.maxY, "# \(titleText)"))
      }
    }

    for paragraph in doc.paragraphs {
      let text = paragraph.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !text.isEmpty, !coveredTexts.contains(text) else { continue }
      // Check if every line of this paragraph is already captured in a list or table cell.
      let sublines = text.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      if sublines.allSatisfy({ coveredTexts.contains($0) }) { continue }
      recordCovered(text)
      sections.append((paragraph.boundingRegion.boundingBox.cgRect.maxY, text))
    }

    let ordered = sections.sorted { $0.topY > $1.topY }.map(\.text)
    if !ordered.isEmpty {
      return ordered.joined(separator: "\n\n")
    }
    let transcript = doc.text.transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    return transcript.isEmpty ? nil : transcript
  }
  return nil
}

/// Synchronous wrapper for `ScanToPdf` where page processing runs serially.
func recognizeStructuredMarkdownSync(_ image: CGImage) -> String? {
  guard #available(macOS 26.0, *) else { return nil }
  let semaphore = DispatchSemaphore(value: 0)
  nonisolated(unsafe) var markdown: String?
  Task {
    markdown = try? await recognizeStructuredMarkdown(image)
    semaphore.signal()
  }
  semaphore.wait()
  return markdown
}

@available(macOS 26.0, *)
private func formatDocumentTableMarkdown(_ table: DocumentObservation.Container.Table) -> String {
  let rows = table.rows
  guard !rows.isEmpty else { return "" }
  let columnCount = rows.map(\.count).max() ?? 0
  guard columnCount > 0 else { return "" }
  let sanitizeCell = { (value: String) -> String in
    value
      .replacingOccurrences(of: "\r\n", with: " ")
      .replacingOccurrences(of: "\n", with: " ")
      .replacingOccurrences(of: "|", with: "\\|")
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }
  var lines: [String] = []
  for (rowIndex, row) in rows.enumerated() {
    var cells = (0..<columnCount).map { col -> String in
      col < row.count ? sanitizeCell(row[col].content.text.transcript) : ""
    }
    while cells.count < columnCount { cells.append("") }
    lines.append("| " + cells.joined(separator: " | ") + " |")
    if rowIndex == 0 {
      lines.append("| " + Array(repeating: "---", count: columnCount).joined(separator: " | ") + " |")
    }
  }
  return lines.joined(separator: "\n")
}

/// Applies automatic document boundary detection (`DetectDocumentSegmentationRequest` on macOS 15+,
/// `VNDetectDocumentSegmentationRequest` on earlier macOS) and `CIPerspectiveCorrection`.
/// Returns the original image untouched if no page quad is detected confidently.
func autoDeskewScanImage(_ image: CGImage) -> CGImage {
  let corners: (tl: CGPoint, tr: CGPoint, br: CGPoint, bl: CGPoint)?
  if #available(macOS 15.0, *) {
    let semaphore = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var detected: (CGPoint, CGPoint, CGPoint, CGPoint)?
    Task {
      let request = DetectDocumentSegmentationRequest()
      if let quad = try? await request.perform(on: image) {
        detected = (
          CGPoint(x: quad.topLeft.x, y: quad.topLeft.y),
          CGPoint(x: quad.topRight.x, y: quad.topRight.y),
          CGPoint(x: quad.bottomRight.x, y: quad.bottomRight.y),
          CGPoint(x: quad.bottomLeft.x, y: quad.bottomLeft.y)
        )
      }
      semaphore.signal()
    }
    semaphore.wait()
    corners = detected
  } else {
    let request = VNDetectDocumentSegmentationRequest()
    try? VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
    if let quad = request.results?.first {
      corners = (quad.topLeft, quad.topRight, quad.bottomRight, quad.bottomLeft)
    } else {
      corners = nil
    }
  }
  guard let corners else { return image }

  let width = CGFloat(image.width)
  let height = CGFloat(image.height)
  let scalePoint = { (pt: CGPoint) in CIVector(x: pt.x * width, y: pt.y * height) }
  let inputImage = CIImage(cgImage: image)
  guard let filter = CIFilter(name: "CIPerspectiveCorrection") else { return image }
  filter.setValue(inputImage, forKey: kCIInputImageKey)
  filter.setValue(scalePoint(corners.tl), forKey: "inputTopLeft")
  filter.setValue(scalePoint(corners.tr), forKey: "inputTopRight")
  filter.setValue(scalePoint(corners.br), forKey: "inputBottomRight")
  filter.setValue(scalePoint(corners.bl), forKey: "inputBottomLeft")
  guard let output = filter.outputImage else { return image }
  let extent = output.extent.integral
  guard extent.width >= 32, extent.height >= 32 else { return image }
  return visionCIContext.createCGImage(output, from: extent) ?? image
}

/// Extracts QR codes and 1D/2D barcodes from a page image using `DetectBarcodesRequest`.
func detectScanBarcodes(_ image: CGImage) -> [ScanBarcode] {
  if #available(macOS 15.0, *) {
    let semaphore = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var results: [ScanBarcode] = []
    Task {
      let request = DetectBarcodesRequest()
      if let observations = try? await request.perform(on: image) {
        results = observations.compactMap { obs -> ScanBarcode? in
          guard let payload = obs.payloadString?.trimmingCharacters(in: .whitespacesAndNewlines),
            !payload.isEmpty
          else { return nil }
          return ScanBarcode(
            payload: payload,
            symbology: String(describing: obs.symbology),
            confidence: Double(obs.confidence)
          )
        }
      }
      semaphore.signal()
    }
    semaphore.wait()
    return results
  } else {
    let request = VNDetectBarcodesRequest()
    try? VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
    return (request.results ?? []).compactMap { obs in
      guard let payload = obs.payloadStringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
        !payload.isEmpty
      else { return nil }
      return ScanBarcode(
        payload: payload,
        symbology: obs.symbology.rawValue,
        confidence: Double(obs.confidence)
      )
    }
  }
}

/// Runs Apple Vision lens smudge inspection when available (macOS 26+).
func detectLensSmudgeHint(_ image: CGImage) -> (detected: Bool, confidence: Double)? {
  guard #available(macOS 26.0, *) else { return nil }
  let semaphore = DispatchSemaphore(value: 0)
  nonisolated(unsafe) var outcome: (Bool, Double)?
  Task {
    let request = DetectLensSmudgeRequest()
    if let observation = try? await request.perform(on: image) {
      let confidence = Double(observation.confidence)
      outcome = (confidence >= 0.5, (confidence * 1000).rounded() / 1000)
    }
    semaphore.signal()
  }
  semaphore.wait()
  return outcome
}

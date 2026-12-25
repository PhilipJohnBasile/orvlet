// Synthetic "scanned" document pages for specs/document-scan-pdf.md acceptance.
// Usage: make-pages <output-dir>
// Writes three PNGs, deliberately out of order and not upright, so a user must reorder, rotate and crop:
//   scan-c.png  page meant to be third; carries a dark scanner margin on the right with the word
//               MARGINJUNK that cropping 30 % from the right removes.
//   scan-a.png  page meant to be first; upright.
//   scan-b.png  page meant to be second; saved turned 90° counterclockwise (rotate right to read).
import CoreGraphics
import CoreText
import Foundation
import ImageIO
import UniformTypeIdentifiers

func page(lines: [String], width: Int = 1275, height: Int = 1650, margin: Bool = false) -> CGImage {
  let context = CGContext(
    data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
    space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)!
  context.setFillColor(CGColor(gray: 0.97, alpha: 1))
  context.fill(CGRect(x: 0, y: 0, width: width, height: height))
  if margin {
    context.setFillColor(CGColor(gray: 0.15, alpha: 1))
    context.fill(CGRect(x: CGFloat(width) * 0.72, y: 0, width: CGFloat(width) * 0.28, height: CGFloat(height)))
  }
  let font = CTFontCreateWithName("Helvetica-Bold" as CFString, 64, nil)
  var y = CGFloat(height) - 220
  for line in lines {
    let attributed = NSAttributedString(string: line, attributes: [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0.05, alpha: 1),
    ])
    let ctLine = CTLineCreateWithAttributedString(attributed)
    context.textPosition = CGPoint(x: 80, y: y)
    CTLineDraw(ctLine, context)
    y -= 130
  }
  if margin {
    let junk = NSAttributedString(string: "MARGINJUNK", attributes: [
      NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("Helvetica-Bold" as CFString, 48, nil),
      NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 1, alpha: 1),
    ])
    context.textPosition = CGPoint(x: CGFloat(width) * 0.74, y: CGFloat(height) / 2)
    CTLineDraw(CTLineCreateWithAttributedString(junk), context)
  }
  return context.makeImage()!
}

/// Turns the image 90° counterclockwise, as a page fed sideways into a scanner.
func turnedCounterclockwise(_ image: CGImage) -> CGImage {
  let context = CGContext(
    data: nil, width: image.height, height: image.width, bitsPerComponent: 8, bytesPerRow: image.height * 4,
    space: CGColorSpaceCreateDeviceRGB(),
    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)!
  context.translateBy(x: CGFloat(image.height) / 2, y: CGFloat(image.width) / 2)
  context.rotate(by: .pi / 2)
  context.draw(image, in: CGRect(x: -CGFloat(image.width) / 2, y: -CGFloat(image.height) / 2,
    width: CGFloat(image.width), height: CGFloat(image.height)))
  return context.makeImage()!
}

func write(_ image: CGImage, _ path: String) {
  let destination = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(destination, image, nil)
  guard CGImageDestinationFinalize(destination) else { fatalError("write failed: \(path)") }
}

let output = CommandLine.arguments.dropFirst().first ?? "."
write(page(lines: ["GAMMA THIRD PAGE", "Closing balance 3003"], margin: true), "\(output)/scan-c.png")
write(page(lines: ["ALPHA FIRST PAGE", "Invoice number 1001"]), "\(output)/scan-a.png")
write(turnedCounterclockwise(page(lines: ["BETA SECOND PAGE", "Payment due 2002"])), "\(output)/scan-b.png")
print("ok")

import Foundation
import Accelerate
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

/// ImageIO decode/encode and vImage resize (the CPU/SIMD path; Accelerate runs on the AMX units on Apple silicon).

final class Raster {
    var buffer: vImage_Buffer
    let opaque: Bool
    let colorSpace: CGColorSpace
    var width: Int { Int(buffer.width) }
    var height: Int { Int(buffer.height) }

    init(buffer: vImage_Buffer, opaque: Bool, colorSpace: CGColorSpace = Raster.sRGBColorSpace) {
        self.buffer = buffer
        self.opaque = opaque
        self.colorSpace = colorSpace
    }

    deinit { free(buffer.data) }

    static let sRGBColorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    static let displayP3ColorSpace = CGColorSpace(name: CGColorSpace.displayP3)!

    /// Preserves Display P3 when downscaling P3 attachments instead of clamping to sRGB;
    /// otherwise keeps an output-capable RGB source color space or falls back to sRGB.
    static func resolvedColorSpace(for sourceColorSpace: CGColorSpace?) -> CGColorSpace {
        guard let source = sourceColorSpace else { return sRGBColorSpace }
        if source.name == CGColorSpace.displayP3 {
            return displayP3ColorSpace
        }
        if source.model == .rgb, source.numberOfComponents == 3, source.supportsOutput {
            return source
        }
        return sRGBColorSpace
    }

    static func format(opaque: Bool, colorSpace: CGColorSpace = sRGBColorSpace) -> vImage_CGImageFormat {
        let alpha: CGImageAlphaInfo = opaque ? .noneSkipLast : .premultipliedLast
        return vImage_CGImageFormat(
            bitsPerComponent: 8, bitsPerPixel: 32, colorSpace: colorSpace,
            bitmapInfo: CGBitmapInfo(rawValue: alpha.rawValue), renderingIntent: .defaultIntent)!
    }

    static func decode(_ data: Data) throws -> Raster {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0
        else { throw ImageHelperError.failed("Unable to decode image data") }
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        let orientation = (properties?[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1
        let pixelWidth = (properties?[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
        let pixelHeight = (properties?[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
        let image: CGImage?
        if orientation != 1, pixelWidth > 0, pixelHeight > 0 {
            // The thumbnail path applies the EXIF orientation at full size.
            image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: max(pixelWidth, pixelHeight),
            ] as CFDictionary)
        } else {
            image = CGImageSourceCreateImageAtIndex(source, 0, nil)
        }
        guard let cg = image, cg.width > 0, cg.height > 0 else { throw ImageHelperError.failed("Unable to decode image data") }
        let alpha = cg.alphaInfo
        let opaque = alpha == .none || alpha == .noneSkipLast || alpha == .noneSkipFirst
        var targetColorSpace = resolvedColorSpace(for: cg.colorSpace)
        var format = format(opaque: opaque, colorSpace: targetColorSpace)
        var buffer = vImage_Buffer()
        var error = vImageBuffer_InitWithCGImage(&buffer, &format, nil, cg, vImage_Flags(kvImageNoFlags))
        if error != kvImageNoError, targetColorSpace.name != sRGBColorSpace.name {
            targetColorSpace = sRGBColorSpace
            format = Raster.format(opaque: opaque, colorSpace: targetColorSpace)
            buffer = vImage_Buffer()
            error = vImageBuffer_InitWithCGImage(&buffer, &format, nil, cg, vImage_Flags(kvImageNoFlags))
        }
        guard error == kvImageNoError else { throw ImageHelperError.failed("Unable to convert image pixels (\(error))") }
        return Raster(buffer: buffer, opaque: opaque, colorSpace: targetColorSpace)
    }

    /// High-quality (Lanczos) scale so the longest edge equals maxEdge; same dimensions rule as the jimp path.
    func resized(maxEdge: Int) throws -> Raster {
        let longest = max(width, height)
        if longest <= maxEdge { return self }
        let scale = Double(maxEdge) / Double(longest)
        let newWidth = max(1, Int((Double(width) * scale).rounded()))
        let newHeight = max(1, Int((Double(height) * scale).rounded()))
        var destination = vImage_Buffer()
        guard vImageBuffer_Init(&destination, vImagePixelCount(newHeight), vImagePixelCount(newWidth), 32, vImage_Flags(kvImageNoFlags)) == kvImageNoError else {
            throw ImageHelperError.failed("Unable to allocate the resized image")
        }
        let error = vImageScale_ARGB8888(&buffer, &destination, nil, vImage_Flags(kvImageHighQualityResampling))
        guard error == kvImageNoError else {
            free(destination.data)
            throw ImageHelperError.failed("Unable to resize the image (\(error))")
        }
        return Raster(buffer: destination, opaque: opaque, colorSpace: colorSpace)
    }

    private func flattenedOnWhite() throws -> Raster {
        if opaque { return self }
        var destination = vImage_Buffer()
        guard vImageBuffer_Init(&destination, buffer.height, buffer.width, 32, vImage_Flags(kvImageNoFlags)) == kvImageNoError else {
            throw ImageHelperError.failed("Unable to allocate the flattened image")
        }
        // Premultiplied RGBA over white: channel + (255 - alpha), clamped.
        for row in 0..<Int(buffer.height) {
            let src = buffer.data.advanced(by: row * buffer.rowBytes).assumingMemoryBound(to: UInt8.self)
            let dst = destination.data.advanced(by: row * destination.rowBytes).assumingMemoryBound(to: UInt8.self)
            for x in 0..<Int(buffer.width) {
                let inverse = 255 - Int(src[x * 4 + 3])
                dst[x * 4] = UInt8(min(255, Int(src[x * 4]) + inverse))
                dst[x * 4 + 1] = UInt8(min(255, Int(src[x * 4 + 1]) + inverse))
                dst[x * 4 + 2] = UInt8(min(255, Int(src[x * 4 + 2]) + inverse))
                dst[x * 4 + 3] = 255
            }
        }
        return Raster(buffer: destination, opaque: true, colorSpace: colorSpace)
    }

    func encode(_ format: OutputFormat, quality: Int) throws -> Data {
        let source = format == .jpeg ? try flattenedOnWhite() : self
        var imageFormat = Raster.format(opaque: source.opaque, colorSpace: source.colorSpace)
        var error = vImage_Error(kvImageNoError)
        guard let cg = vImageCreateCGImageFromBuffer(&source.buffer, &imageFormat, nil, nil, vImage_Flags(kvImageNoFlags), &error)?.takeRetainedValue(), error == kvImageNoError else {
            throw ImageHelperError.failed("Unable to build an image for encoding (\(error))")
        }
        let type: UTType = format == .png ? .png : format == .jpeg ? .jpeg : .gif
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, type.identifier as CFString, 1, nil) else {
            throw ImageHelperError.failed("Unable to create an image encoder")
        }
        var options: [CFString: Any] = [:]
        if format == .jpeg { options[kCGImageDestinationLossyCompressionQuality] = Double(quality) / 100.0 }
        CGImageDestinationAddImage(destination, cg, options as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw ImageHelperError.failed("Unable to encode the image") }
        return output as Data
    }
}

func rasterOps() -> LadderOps<Raster> {
    LadderOps<Raster>(
        size: { ($0.width, $0.height) },
        resized: { try $0.resized(maxEdge: $1) },
        encode: { try $0.encode($1, quality: $2) })
}

func handlePrepare(_ request: PrepareRequest) throws -> [String: Any] {
    guard let source = outputFormat(forMediaType: request.mediaType) else {
        throw ImageHelperError.unsupported("\(request.mediaType) is handled by the fallback processor")
    }
    let image = try Raster.decode(request.data)
    let width = image.width
    let height = image.height
    if width <= request.maxDimension, height <= request.maxDimension, request.budget.fits(byteCount: request.data.count) {
        return answer(data: request.data, media: request.mediaType, width: width, height: height, originalWidth: width, originalHeight: height,
                      originalSize: request.data.count, resized: false, compressed: false, strategy: "original")
    }
    guard let candidate = try findFirstFittingCandidate(image: image, source: source, maxDimension: request.maxDimension, budget: request.budget, ops: rasterOps()) else {
        throw ImageHelperError.tooLarge("Unable to compress image (\(request.data.count) bytes) within the requested model image budget")
    }
    let media = mediaType(of: candidate.format)
    return answer(data: candidate.data, media: media, width: candidate.width, height: candidate.height, originalWidth: width, originalHeight: height,
                  originalSize: request.data.count, resized: candidate.width != width || candidate.height != height,
                  compressed: candidate.data.count < request.data.count || media != request.mediaType, strategy: candidate.strategy)
}

func handleResize(data: Data, mediaType media: String, maxDimension: Int) throws -> [String: Any] {
    guard media != "image/webp" else { throw ImageHelperError.unsupported("image/webp is handled by the fallback processor") }
    let image = try Raster.decode(data)
    if image.width <= maxDimension, image.height <= maxDimension {
        return answer(data: data, media: media, width: image.width, height: image.height, originalWidth: image.width, originalHeight: image.height,
                      originalSize: data.count, resized: false, compressed: false, strategy: "original")
    }
    let format = outputFormat(forMediaType: media) ?? .png
    let scaled = try image.resized(maxEdge: maxDimension)
    let encoded = try scaled.encode(format, quality: defaultJpegQuality)
    return answer(data: encoded, media: mediaType(of: format), width: scaled.width, height: scaled.height, originalWidth: image.width, originalHeight: image.height,
                  originalSize: data.count, resized: true, compressed: false, strategy: "resized")
}

private func answer(data: Data, media: String, width: Int, height: Int, originalWidth: Int, originalHeight: Int, originalSize: Int,
                    resized: Bool, compressed: Bool, strategy: String) -> [String: Any] {
    [
        "ok": true, "data": data.base64EncodedString(), "mediaType": media, "width": width, "height": height,
        "originalWidth": originalWidth, "originalHeight": originalHeight, "originalSizeBytes": originalSize,
        "transformedSizeBytes": data.count, "resized": resized, "compressed": compressed, "strategy": strategy,
    ]
}

import Foundation
import CoreImage
import CoreGraphics
import Vision

/// Foreground cut-out with Vision (VNGenerateForegroundInstanceMaskRequest, which runs on the Neural Engine
/// where available); the masked image is composited and PNG-encoded with Core Image on the GPU.

func handleRemoveBackground(_ data: Data) throws -> [String: Any] {
    guard detectMediaType(data) == "image/png" || detectMediaType(data) == "image/jpeg" else {
        throw ImageHelperError.unsupported("Background removal accepts PNG or JPEG")
    }
    let request = VNGenerateForegroundInstanceMaskRequest()
    let handler = VNImageRequestHandler(data: data, options: [:])
    do { try handler.perform([request]) } catch { throw ImageHelperError.failed("Vision could not analyze the image: \(error.localizedDescription)") }
    guard let observation = request.results?.first, !observation.allInstances.isEmpty else { throw ImageHelperError.noForeground }
    let buffer: CVPixelBuffer
    do {
        buffer = try observation.generateMaskedImage(ofInstances: observation.allInstances, from: handler, croppedToInstancesExtent: false)
    } catch { throw ImageHelperError.failed("Vision could not build the cut-out: \(error.localizedDescription)") }
    let image = CIImage(cvPixelBuffer: buffer)
    let context = CIContext()
    guard let png = context.pngRepresentation(of: image, format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!, options: [:]) else {
        throw ImageHelperError.failed("Unable to encode the cut-out")
    }
    return [
        "ok": true, "data": png.base64EncodedString(), "mediaType": "image/png",
        "width": Int(image.extent.width), "height": Int(image.extent.height), "engine": "vision-foreground-instance-mask",
    ]
}

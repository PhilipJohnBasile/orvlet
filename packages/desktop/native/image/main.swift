import Foundation

// Orvlet image helper: ImageIO + vImage resize/compress and Vision background removal (specs/native-image-helper-row2835.md).

func run() -> String {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let text = String(data: input, encoding: .utf8) else { return errorAnswer(.invalid("The request is not UTF-8")) }
    do {
        switch try parseImageRequest(text) {
        case .capabilities:
            return jsonLine(["ok": true, "resize": true, "compress": true, "backgroundRemoval": true, "version": 1])
        case .prepare(let request):
            return jsonLine(try handlePrepare(request))
        case .resize(let data, let media, let maxDimension):
            return jsonLine(try handleResize(data: data, mediaType: media, maxDimension: maxDimension))
        case .removeBackground(let data):
            return jsonLine(try handleRemoveBackground(data))
        }
    } catch let error as ImageHelperError {
        return errorAnswer(error)
    } catch {
        return errorAnswer(.failed(error.localizedDescription))
    }
}

print(run())

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import CoreGraphics
import Darwin
import Foundation
import ImageIO
import QuickLookThumbnailing
import UniformTypeIdentifiers

public struct QuickLookOptions: Sendable, Equatable {
  public let inputPath: String
  public let size: Int
  public let scale: Double
  public let outputPath: String?

  public init(inputPath: String, size: Int, scale: Double, outputPath: String?) {
    self.inputPath = inputPath
    self.size = size
    self.scale = scale
    self.outputPath = outputPath
  }
}

public struct QuickLookValidationError: Error, Sendable, Equatable {
  public let code: String
  public let message: String

  public init(code: String, message: String) {
    self.code = code
    self.message = message
  }
}

private final class LockedThumbnailResult: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: Result<(cgImage: CGImage, width: Int, height: Int), QuickLookValidationError>?

  func set(_ value: Result<(cgImage: CGImage, width: Int, height: Int), QuickLookValidationError>) {
    lock.withLock {
      if stored == nil {
        stored = value
      }
    }
  }

  var value: Result<(cgImage: CGImage, width: Int, height: Int), QuickLookValidationError>? {
    lock.withLock { stored }
  }
}

public enum QuickLookCommand {
  public static let minDimension = 64
  public static let maxDimension = 2048
  public static let defaultDimension = 512
  public static let minScale = 1.0
  public static let maxScale = 3.0
  public static let defaultScale = 2.0
  public static let maxPngBytes = 16 * 1024 * 1024
  public static let generationTimeoutSeconds: Double = 20.0

  private static func hasRawTraversalOrNul(_ rawPath: String) -> Bool {
    if rawPath.isEmpty || rawPath.contains("\0") {
      return true
    }
    if !rawPath.hasPrefix("/") {
      return true
    }
    return rawPath.split(separator: "/").contains("..")
  }

  private static func resolveRealPath(_ rawPath: String) -> String? {
    guard let resolvedPointer = Darwin.realpath(rawPath, nil) else {
      return nil
    }
    defer { free(resolvedPointer) }
    return String(cString: resolvedPointer)
  }

  private static func isRegularReadableFile(_ resolvedPath: String) -> Bool {
    var st = stat()
    guard stat(resolvedPath, &st) == 0 else {
      return false
    }
    guard (st.st_mode & S_IFMT) == S_IFREG else {
      return false
    }
    return access(resolvedPath, R_OK) == 0
  }

  private static func validateOutputPath(_ rawOutput: String) -> Result<String, QuickLookValidationError> {
    if hasRawTraversalOrNul(rawOutput) {
      return .failure(QuickLookValidationError(
        code: "invalid-output-path",
        message: "Output path must be an absolute path without traversal segments."
      ))
    }
    let outputURL = URL(fileURLWithPath: rawOutput, isDirectory: false)
    let parentPath = outputURL.deletingLastPathComponent().path
    guard let resolvedParent = resolveRealPath(parentPath) else {
      return .failure(QuickLookValidationError(
        code: "invalid-output-path",
        message: "Output parent directory does not exist."
      ))
    }
    var parentStat = stat()
    guard stat(resolvedParent, &parentStat) == 0,
          (parentStat.st_mode & S_IFMT) == S_IFDIR
    else {
      return .failure(QuickLookValidationError(
        code: "invalid-output-path",
        message: "Output parent is not a directory."
      ))
    }

    let fileName = outputURL.lastPathComponent
    if fileName.isEmpty || fileName == "." || fileName == ".." {
      return .failure(QuickLookValidationError(
        code: "invalid-output-path",
        message: "Output path must name a file."
      ))
    }

    let candidatePath = URL(fileURLWithPath: resolvedParent, isDirectory: true)
      .appendingPathComponent(fileName, isDirectory: false).path

    var existingStat = stat()
    if lstat(candidatePath, &existingStat) == 0 {
      let fileType = existingStat.st_mode & S_IFMT
      if fileType == S_IFLNK || fileType == S_IFDIR {
        return .failure(QuickLookValidationError(
          code: "invalid-output-path",
          message: "Output path cannot target a symlink or directory."
        ))
      }
    }
    return .success(candidatePath)
  }

  public static func parseAndValidate(_ args: [String]) -> Result<QuickLookOptions, QuickLookValidationError> {
    var rawInput: String?
    var size = defaultDimension
    var scale = defaultScale
    var rawOutput: String?
    var requestedBase64 = false
    var index = 0

    while index < args.count {
      let token = args[index]
      switch token {
      case "--size":
        guard index + 1 < args.count, let parsed = Int(args[index + 1]) else {
          return .failure(QuickLookValidationError(
            code: "invalid-size",
            message: "Expected integer --size between \(minDimension) and \(maxDimension)."
          ))
        }
        size = parsed
        index += 2

      case "--scale":
        guard index + 1 < args.count, let parsed = Double(args[index + 1]), parsed.isFinite else {
          return .failure(QuickLookValidationError(
            code: "invalid-scale",
            message: "Expected finite --scale between \(minScale) and \(maxScale)."
          ))
        }
        scale = parsed
        index += 2

      case "--output":
        guard index + 1 < args.count else {
          return .failure(QuickLookValidationError(
            code: "invalid-output-path",
            message: "Missing value for --output."
          ))
        }
        rawOutput = args[index + 1]
        index += 2

      case "--base64":
        requestedBase64 = true
        index += 1

      default:
        if token.hasPrefix("-") {
          return .failure(QuickLookValidationError(
            code: "unknown-option",
            message: "Unsupported quicklook option: \(token)"
          ))
        }
        if rawInput != nil {
          return .failure(QuickLookValidationError(
            code: "unexpected-argument",
            message: "Only one input file path may be supplied."
          ))
        }
        rawInput = token
        index += 1
      }
    }

    if requestedBase64 && rawOutput != nil {
      return .failure(QuickLookValidationError(
        code: "conflicting-output-mode",
        message: "Cannot combine --output with --base64."
      ))
    }

    guard size >= minDimension && size <= maxDimension else {
      return .failure(QuickLookValidationError(
        code: "invalid-size",
        message: "Size \(size) is outside the allowed bounds \(minDimension)...\(maxDimension)."
      ))
    }

    guard scale >= minScale && scale <= maxScale else {
      return .failure(QuickLookValidationError(
        code: "invalid-scale",
        message: "Scale \(scale) is outside the allowed bounds \(minScale)...\(maxScale)."
      ))
    }

    guard let input = rawInput, !hasRawTraversalOrNul(input) else {
      return .failure(QuickLookValidationError(
        code: "invalid-path",
        message: "Input file path must be an absolute path without traversal segments."
      ))
    }

    guard let canonicalInput = resolveRealPath(input) else {
      return .failure(QuickLookValidationError(
        code: "file-not-found",
        message: "Input file could not be resolved."
      ))
    }

    guard isRegularReadableFile(canonicalInput) else {
      return .failure(QuickLookValidationError(
        code: "not-regular-file",
        message: "Input path must resolve to a readable regular file."
      ))
    }

    var validatedOutput: String?
    if let rawOutput {
      switch validateOutputPath(rawOutput) {
      case .failure(let error):
        return .failure(error)
      case .success(let resolved):
        validatedOutput = resolved
      }
    }

    return .success(QuickLookOptions(
      inputPath: canonicalInput,
      size: size,
      scale: scale,
      outputPath: validatedOutput
    ))
  }

  private static func encodePNG(_ cgImage: CGImage) -> Data? {
    guard let data = CFDataCreateMutable(nil, 0) else { return nil }
    guard let destination = CGImageDestinationCreateWithData(
      data,
      UTType.png.identifier as CFString,
      1,
      nil
    ) else {
      return nil
    }
    CGImageDestinationAddImage(destination, cgImage, nil)
    guard CGImageDestinationFinalize(destination) else {
      return nil
    }
    return data as Data
  }

  public static func run(_ args: [String]) -> CommandResult {
    let options: QuickLookOptions
    switch parseAndValidate(args) {
    case .failure(let error):
      return CommandResult(
        exitCode: 64,
        stdout: OrvletMacKitCLI.encodeJSONLine([
          "ok": false,
          "error": error.code,
          "message": error.message,
        ])
      )
    case .success(let parsed):
      options = parsed
    }

    let resultBox = LockedThumbnailResult()
    let semaphore = DispatchSemaphore(value: 0)
    let fileURL = URL(fileURLWithPath: options.inputPath, isDirectory: false)
    let targetSize = CGSize(width: options.size, height: options.size)
    let scale = CGFloat(options.scale)

    DispatchQueue.global(qos: .utility).async {
      let request = QLThumbnailGenerator.Request(
        fileAt: fileURL,
        size: targetSize,
        scale: scale,
        representationTypes: .thumbnail
      )
      QLThumbnailGenerator.shared.generateBestRepresentation(for: request) { representation, error in
        if let representation {
          let image = representation.cgImage
          resultBox.set(.success((cgImage: image, width: image.width, height: image.height)))
        } else {
          let reason = error?.localizedDescription ?? "Quick Look failed to render thumbnail."
          resultBox.set(.failure(QuickLookValidationError(code: "generation-failed", message: reason)))
        }
        semaphore.signal()
      }
    }

    if semaphore.wait(timeout: .now() + generationTimeoutSeconds) != .success {
      return CommandResult(
        exitCode: 1,
        stdout: OrvletMacKitCLI.encodeJSONLine([
          "ok": false,
          "error": "timeout",
          "message": "Quick Look thumbnail generation timed out.",
        ])
      )
    }

    switch resultBox.value {
    case .none:
      return CommandResult(
        exitCode: 1,
        stdout: OrvletMacKitCLI.encodeJSONLine([
          "ok": false,
          "error": "generation-failed",
          "message": "Quick Look returned no thumbnail representation.",
        ])
      )

    case .failure(let error):
      return CommandResult(
        exitCode: 1,
        stdout: OrvletMacKitCLI.encodeJSONLine([
          "ok": false,
          "error": error.code,
          "message": error.message,
        ])
      )

    case .success(let rendered):
      guard let pngData = encodePNG(rendered.cgImage) else {
        return CommandResult(
          exitCode: 1,
          stdout: OrvletMacKitCLI.encodeJSONLine([
            "ok": false,
            "error": "encode-failed",
            "message": "Failed to encode Quick Look thumbnail as PNG.",
          ])
        )
      }
      guard pngData.count <= maxPngBytes else {
        return CommandResult(
          exitCode: 1,
          stdout: OrvletMacKitCLI.encodeJSONLine([
            "ok": false,
            "error": "output-too-large",
            "message": "Rendered PNG exceeded maximum allowed size.",
          ])
        )
      }

      var payload: [String: Any] = [
        "ok": true,
        "width": rendered.width,
        "height": rendered.height,
        "bytes": pngData.count,
        "mimeType": "image/png",
        "qosClass": "utility",
      ]

      if let outputPath = options.outputPath {
        do {
          try pngData.write(to: URL(fileURLWithPath: outputPath), options: .atomic)
          payload["outputPath"] = outputPath
        } catch {
          return CommandResult(
            exitCode: 1,
            stdout: OrvletMacKitCLI.encodeJSONLine([
              "ok": false,
              "error": "write-failed",
              "message": "Failed to write PNG output file.",
            ])
          )
        }
      } else {
        payload["pngBase64"] = pngData.base64EncodedString()
      }

      return CommandResult(exitCode: 0, stdout: OrvletMacKitCLI.encodeJSONLine(payload))
    }
  }
}

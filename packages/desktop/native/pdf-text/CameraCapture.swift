// Continuity Camera, Desk View, and built-in camera discovery plus single-shot capture for
// Document Scan (`--list-cameras` / `--capture-camera`, specs/document-scan-pdf.md).
// Discovery never triggers a TCC prompt; capture checks authorization status and fails closed
// without invoking TCC dialogs if camera usage description or authorization is absent.

import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

struct CameraDeviceInfo: Encodable {
  let id: String
  let name: String
  let kind: String
  let deviceType: String
  let isConnected: Bool
  let isSuspended: Bool
}

struct CameraListOutput: Encodable {
  let ok: Bool
  let authorizationStatus: String
  let cameras: [CameraDeviceInfo]
}

struct LensSmudgeHint: Encodable {
  let detected: Bool
  let confidence: Double
}

struct CameraCaptureOutput: Encodable {
  let ok: Bool
  let deviceId: String
  let deviceName: String
  let kind: String
  let path: String
  let width: Int
  let height: Int
  let lensSmudge: LensSmudgeHint?
}

private func authorizationStatusString(_ status: AVAuthorizationStatus) -> String {
  switch status {
  case .authorized: return "authorized"
  case .denied: return "denied"
  case .restricted: return "restricted"
  case .notDetermined: return "not_determined"
  @unknown default: return "unknown"
  }
}

private func cameraKind(for deviceType: AVCaptureDevice.DeviceType) -> (kind: String, label: String) {
  if deviceType == .continuityCamera { return ("continuity", "continuityCamera") }
  if #available(macOS 13.0, *), deviceType == .deskViewCamera {
    return ("desk_view", "deskViewCamera")
  }
  return ("built_in", "builtInWideAngleCamera")
}

private func discoverAvailableCameras() -> [AVCaptureDevice] {
  var deviceTypes: [AVCaptureDevice.DeviceType] = [.continuityCamera, .builtInWideAngleCamera]
  if #available(macOS 13.0, *) {
    deviceTypes.insert(.deskViewCamera, at: 1)
  }
  let session = AVCaptureDevice.DiscoverySession(
    deviceTypes: deviceTypes,
    mediaType: .video,
    position: .unspecified
  )
  return session.devices
}

func runListCameras() -> Never {
  let status = AVCaptureDevice.authorizationStatus(for: .video)
  let cameras = discoverAvailableCameras().map { device in
    let classified = cameraKind(for: device.deviceType)
    return CameraDeviceInfo(
      id: device.uniqueID,
      name: device.localizedName,
      kind: classified.kind,
      deviceType: classified.label,
      isConnected: device.isConnected,
      isSuspended: device.isSuspended
    )
  }
  emit(CameraListOutput(ok: true, authorizationStatus: authorizationStatusString(status), cameras: cameras))
  exit(0)
}

private final class SingleShotPhotoDelegate: NSObject, AVCapturePhotoCaptureDelegate {
  private let semaphore = DispatchSemaphore(value: 0)
  private var capturedData: Data?
  private var captureError: Error?

  func photoOutput(
    _ output: AVCapturePhotoOutput,
    didFinishProcessingPhoto photo: AVCapturePhoto,
    error: Error?
  ) {
    if let error {
      captureError = error
    } else {
      capturedData = photo.fileDataRepresentation()
    }
    semaphore.signal()
  }

  func waitForData(timeoutSeconds: Double = 10) throws -> Data {
    if semaphore.wait(timeout: .now() + timeoutSeconds) == .timedOut {
      throw NSError(domain: "OrvletCameraCapture", code: 1, userInfo: [
        NSLocalizedDescriptionKey: "Timed out waiting for camera frame.",
      ])
    }
    if let captureError { throw captureError }
    guard let capturedData else {
      throw NSError(domain: "OrvletCameraCapture", code: 2, userInfo: [
        NSLocalizedDescriptionKey: "No image data was captured from the camera.",
      ])
    }
    return capturedData
  }
}

func runCaptureCamera(_ arguments: [String]) -> Never {
  var outputPath: String?
  var requestedDeviceId: String?
  var index = 1
  while index < arguments.count {
    let argument = arguments[index]
    switch argument {
    case "--output":
      index += 1
      outputPath = index < arguments.count ? arguments[index] : nil
    case "--device-id":
      index += 1
      requestedDeviceId = index < arguments.count ? arguments[index] : nil
    default:
      fail("usage", "Unexpected argument \(argument).")
    }
    index += 1
  }
  guard let outputPath, !outputPath.isEmpty else {
    fail("usage", "Usage: orvlet-pdf-text --capture-camera --output <file.jpg> [--device-id <id>]")
  }

  let authStatus = AVCaptureDevice.authorizationStatus(for: .video)
  guard authStatus == .authorized else {
    fail(
      "camera_permission_denied",
      "Camera access is not authorized (\(authorizationStatusString(authStatus))). Allow camera access in System Settings or pick an existing image instead."
    )
  }

  let devices = discoverAvailableCameras()
  let targetDevice: AVCaptureDevice?
  if let requestedDeviceId {
    targetDevice = devices.first(where: { $0.uniqueID == requestedDeviceId })
    if targetDevice == nil {
      fail("camera_unavailable", "The selected camera could not be found.")
    }
  } else {
    targetDevice = devices.first(where: { $0.deviceType == .continuityCamera }) ?? devices.first
  }
  guard let device = targetDevice else {
    fail("camera_unavailable", "No Continuity Camera, Desk View, or built-in camera is available.")
  }

  let session = AVCaptureSession()
  session.sessionPreset = .photo
  let input: AVCaptureDeviceInput
  do {
    input = try AVCaptureDeviceInput(device: device)
  } catch {
    fail("camera_unavailable", "Could not open camera input: \(error.localizedDescription)")
  }
  let photoOutput = AVCapturePhotoOutput()
  guard session.canAddInput(input), session.canAddOutput(photoOutput) else {
    fail("camera_unavailable", "Could not configure single-shot photo capture for this camera.")
  }
  session.addInput(input)
  session.addOutput(photoOutput)

  let delegate = SingleShotPhotoDelegate()
  session.startRunning()
  defer { session.stopRunning() }

  let settings = AVCapturePhotoSettings(format: [AVVideoCodecKey: AVVideoCodecType.jpeg])
  photoOutput.capturePhoto(with: settings, delegate: delegate)

  let imageData: Data
  do {
    imageData = try delegate.waitForData()
  } catch {
    fail("capture_failed", error.localizedDescription)
  }

  let outputURL = URL(fileURLWithPath: outputPath)
  do {
    try imageData.write(to: outputURL, options: .atomic)
  } catch {
    fail("write_failed", "The captured photo could not be written.")
  }

  guard let decoded = loadImage(outputPath) else {
    fail("unreadable", "The captured photo could not be decoded.")
  }
  let smudge = detectLensSmudgeHint(decoded)
  let classified = cameraKind(for: device.deviceType)
  emit(
    CameraCaptureOutput(
      ok: true,
      deviceId: device.uniqueID,
      deviceName: device.localizedName,
      kind: classified.kind,
      path: outputPath,
      width: decoded.width,
      height: decoded.height,
      lensSmudge: smudge.map { LensSmudgeHint(detected: $0.detected, confidence: $0.confidence) }
    )
  )
  exit(0)
}

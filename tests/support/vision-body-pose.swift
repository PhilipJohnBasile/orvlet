// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// An independent pose estimate for the pose-conditioning measurement (specs/media-conditioning-row1572.md,
// "Availability is not compliance"): Apple Vision's on-device human body-pose detector, which ships
// with macOS, reads a PNG and prints the joints of the most confident person as JSON in normalized
// image coordinates (origin top left). Reading an image file needs no privacy permission.
//   swift tests/support/vision-body-pose.swift <image.png>
import Foundation
import Vision

let path = CommandLine.arguments.dropFirst().first ?? ""
let url = URL(fileURLWithPath: path)
let request = VNDetectHumanBodyPoseRequest()
let handler = VNImageRequestHandler(url: url, options: [:])
do {
  try handler.perform([request])
} catch {
  FileHandle.standardError.write("Vision failed: \(error)\n".data(using: .utf8)!)
  exit(1)
}
let names: [(VNHumanBodyPoseObservation.JointName, String)] = [
  (.nose, "nose"), (.neck, "neck"), (.rightShoulder, "rightShoulder"), (.rightElbow, "rightElbow"),
  (.rightWrist, "rightWrist"), (.leftShoulder, "leftShoulder"), (.leftElbow, "leftElbow"), (.leftWrist, "leftWrist"),
  (.rightHip, "rightHip"), (.rightKnee, "rightKnee"), (.rightAnkle, "rightAnkle"), (.leftHip, "leftHip"),
  (.leftKnee, "leftKnee"), (.leftAnkle, "leftAnkle"), (.rightEye, "rightEye"), (.leftEye, "leftEye"),
  (.rightEar, "rightEar"), (.leftEar, "leftEar"),
]
let people = (request.results ?? []).sorted { $0.confidence > $1.confidence }
var output: [String: Any] = ["people": people.count]
if let best = people.first {
  var joints: [String: [String: Double]] = [:]
  for (joint, name) in names {
    if let point = try? best.recognizedPoint(joint), point.confidence > 0.1 {
      // Vision's origin is bottom left.
      joints[name] = ["x": Double(point.location.x), "y": 1 - Double(point.location.y), "confidence": Double(point.confidence)]
    }
  }
  output["joints"] = joints
}
let data = try JSONSerialization.data(withJSONObject: output, options: [.sortedKeys])
print(String(data: data, encoding: .utf8)!)

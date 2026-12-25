// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Bounded prompt-to-GLB generation (specs/orvlet-engine-row567-3d-generation.md).
struct Row5673DGenerationRequest: Sendable {
  static let maximumBodyBytes = 16 * 1024

  enum ResponseFormat: String, Sendable {
    case b64JSON = "b64_json"
    case url
  }

  let model: String
  let prompt: String
  let responseFormat: ResponseFormat

  init(body: Data) throws {
    guard body.count <= Self.maximumBodyBytes else { throw LocalAPIInputError.invalid("The 3D generation request exceeds 16 KiB.") }
    guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else {
      throw LocalAPIInputError.invalid("A JSON object is required.")
    }
    let allowed: Set<String> = ["model", "prompt", "response_format"]
    if let field = object.keys.sorted().first(where: { !allowed.contains($0) }) {
      throw LocalAPIInputError.invalid("Unknown 3D generation field '\(field)'.")
    }
    guard let model = object["model"] as? String else {
      throw LocalAPIInputError.invalid("model must be the id of a local model.")
    }
    let modelID = model.trimmingCharacters(in: .whitespacesAndNewlines)
    guard (1 ... 256).contains(modelID.count),
      !modelID.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else {
      throw LocalAPIInputError.invalid("model must be a non-empty local model id no longer than 256 characters.")
    }
    guard let prompt = object["prompt"] as? String, (1 ... 4_000).contains(prompt.count),
      !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw LocalAPIInputError.invalid("prompt must contain 1–4,000 non-blank characters.")
    }
    let responseFormat: ResponseFormat
    if let raw = object["response_format"] {
      guard let value = raw as? String, let parsed = ResponseFormat(rawValue: value) else {
        throw LocalAPIInputError.invalid("response_format must be 'b64_json' or 'url'.")
      }
      responseFormat = parsed
    } else {
      responseFormat = .b64JSON
    }
    self.model = modelID
    self.prompt = prompt
    self.responseFormat = responseFormat
  }
}

struct Row5673DGenerationResult: Sendable {
  let model: String
  let glb: Data
  let file: URL?
  let created: Int
  let seconds: Double
  let promptTokens: Int
  let outputTokens: Int

  var response: [String: Any] {
    let asset: [String: Any] = if let file {
      ["url": file.absoluteString, "path": file.path]
    } else {
      ["b64_json": glb.base64EncodedString()]
    }
    // Every 3D-producing step reports its mesh as this standard item (row 2690); a saved scene is also exportable.
    var item = EngineAssetExportAPI.threeDOutputItem(fileName: file?.lastPathComponent ?? "", bytes: glb.count)
    if file == nil { item["asset"] = nil; item["url"] = nil }
    return [
      "created": created,
      "model": model,
      "format": "glb",
      "output": item,
      "data": [asset],
      "timings": ["generation_seconds": seconds],
    ]
  }
}

enum Row5673DAPI {
  static func generate(
    request: Row5673DGenerationRequest,
    stateDirectory: String?,
    allowsModelLoad: Bool = true,
    complete: @escaping @Sendable (String, LocalInferenceRequest) async throws -> LocalChatCompletion
  ) async throws -> Row5673DGenerationResult {
    if request.responseFormat == .url && (stateDirectory == nil || stateDirectory?.isEmpty == true) {
      throw LocalAPIInputError.invalid("This engine has no 3D output folder; use response_format b64_json.")
    }
    let started = Date()
    var inference = Row5673DScene.inferenceRequest(modelPrompt: request.prompt)
    inference.allowsModelLoad = allowsModelLoad
    let completion = try await complete(request.model, inference)
    try Task.checkCancellation()
    guard completion.finishReason == "stop", completion.toolCalls.isEmpty else {
      throw CoreFailure(code: "provider_failure", message: "The local model did not complete a 3D scene response.")
    }
    let scene = try Row5673DScene.decode(completion.text)
    let glb = try Row5673DGLB.encode(scene)
    guard glb.count <= Row5673DScene.maximumGLBBytes else {
      throw CoreFailure(code: "provider_failure", message: "The generated 3D asset exceeds the 8 MiB output limit.")
    }
    try Task.checkCancellation()
    let file: URL?
    if request.responseFormat == .url {
      guard let output = Row5673DOutputStore(stateDirectory: stateDirectory) else {
        throw LocalAPIInputError.invalid("This engine has no 3D output folder; use response_format b64_json.")
      }
      file = try output.write(glb)
    } else {
      file = nil
    }
    return Row5673DGenerationResult(
      model: request.model, glb: glb, file: file,
      created: Int(Date().timeIntervalSince1970), seconds: Date().timeIntervalSince(started),
      promptTokens: completion.promptTokens, outputTokens: completion.outputTokens)
  }
}

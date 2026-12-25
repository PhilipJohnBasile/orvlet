// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// `/v1/audio/neural-speech` (specs/neural-voice-synthesis.md, "Engine API"): the neural speech
/// model's state, the user's Download action, cancellation and removal. Changing routes are
/// owner-only: a request forwarded by the API-key or LAN gateway is refused.
enum NeuralSpeechAPI {
  static let statusRoute = "/v1/audio/neural-speech"
  static let installRoute = "/v1/audio/neural-speech/install"
  static let cancelRoute = "/v1/audio/neural-speech/cancel"
  static let routes: Set<String> = [statusRoute, installRoute, cancelRoute]

  struct Reply {
    let status: Int
    let body: [String: Any]
  }

  static func refusal(_ status: Int, _ message: String, type: String = "invalid_request_error") -> Reply {
    Reply(status: status, body: ["error": ["type": type, "message": message]])
  }

  /// The install body's `acceptLicense`: the user's Download-action licence acceptance. An empty
  /// body accepts nothing; anything that is not a JSON object with a string `acceptLicense` is nil
  /// here in the second element's place — the caller refuses it instead of guessing.
  static func acceptLicense(in body: Data) -> (value: String?, valid: Bool) {
    guard !body.isEmpty else { return (nil, true) }
    guard let object = try? JSONSerialization.jsonObject(with: body), let fields = object as? [String: Any],
      Set(fields.keys).isSubset(of: ["acceptLicense"]) else { return (nil, false) }
    guard let raw = fields["acceptLicense"] else { return (nil, true) }
    guard let value = raw as? String, !value.isEmpty, value.utf8.count <= 256 else { return (nil, false) }
    return (value, true)
  }

  /// - Parameter caller: `EngineCallerScope.current`; nil is the owner (Main).
  static func serve(method: String, route: String, neural: EngineNeuralSpeech?, caller: String?, body: Data = Data()) async -> Reply {
    guard let neural else { return refusal(404, "This Orvlet Engine has no neural speech model.") }
    let changes = !(method == "GET" && route == statusRoute)
    if changes, caller != nil {
      return refusal(403, "Only Orvlet can download or remove the neural speech model.", type: "permission_error")
    }
    do {
      switch (method, route) {
      case ("GET", statusRoute):
        return Reply(status: 200, body: await neural.status().json)
      case ("DELETE", statusRoute):
        return Reply(status: 200, body: try await neural.remove().json)
      case ("POST", installRoute):
        let acceptance = acceptLicense(in: body)
        guard acceptance.valid else {
          return refusal(400, "The install request must be a JSON object with an optional acceptLicense string.")
        }
        return Reply(status: 202, body: try await neural.startInstall(acceptLicense: acceptance.value).json)
      case ("POST", cancelRoute):
        return Reply(status: 200, body: await neural.cancelInstall().json)
      default:
        return refusal(405, "\(method) is not allowed on \(route).")
      }
    } catch let failure as CoreFailure {
      switch failure.code {
      case "conflict": return refusal(409, failure.message)
      case "license_not_accepted": return refusal(400, failure.message)
      case "unavailable_capability": return refusal(503, failure.message, type: "server_error")
      default: return refusal(500, failure.message, type: "server_error")
      }
    } catch {
      return refusal(500, LocalModelServer.message(for: error), type: "server_error")
    }
  }
}

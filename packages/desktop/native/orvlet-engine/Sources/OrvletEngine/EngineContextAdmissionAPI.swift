// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import CoreFoundation

struct EngineContextAdmissionRequest: Sendable {
  let model: String
  let requiredContextTokens: Int

  static func parse(_ body: Data) throws -> Self {
    guard body.count <= 4096 else { throw EngineAPIFailure.invalid("Context admission accepts at most 4 KiB.") }
    let object = try EngineCacheAPI.object(body, allowed: ["model", "requiredContextTokens"])
    guard let model = object["model"] as? String, !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      model.count <= 2048,
      let value = object["requiredContextTokens"] as? NSNumber,
      CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.isFinite,
      value.doubleValue.rounded() == value.doubleValue, (1...1_048_576).contains(value.intValue)
    else { throw EngineAPIFailure.invalid("Name a model and an integer requiredContextTokens from 1 to 1048576.") }
    return .init(model: model, requiredContextTokens: value.intValue)
  }
}

struct EngineContextAdmissionResult: Codable, Sendable, Equatable {
  let model: String
  let outcome: String
  let previousContextTokens: Int
  let contextTokens: Int
  let trainedContextTokens: Int
  var reason: String? = nil
}

protocol EngineContextAdmitting: Sendable {
  func admitContext(_ request: EngineContextAdmissionRequest) async throws -> EngineContextAdmissionResult
}

enum EngineContextAdmissionPolicy {
  static func target(current: Int, required: Int, trained: Int, automatic: Bool) -> Int? {
    guard automatic, required > current, required <= trained else { return nil }
    var target = current
    while target < required { target = min(trained, target > trained / 2 ? trained : target * 2) }
    return target
  }
}

enum EngineContextAdmissionAPI {
  static let route = "/orvlet/context/admit"

  static func serve(method: String, body: Data, engine: (any EngineContextAdmitting)?) async -> EngineCacheAPI.Reply {
    do {
      guard EngineCallerScope.current == nil else {
        return .init(status: 403, body: ["error": ["message": "Only the Engine owner can expand context."]])
      }
      guard method == "POST" else { return .init(status: 405, body: ["error": ["message": "Use POST for context admission."]]) }
      guard let engine else { throw EngineAPIFailure.notFound("This engine does not support context admission.") }
      let result = try await engine.admitContext(try .parse(body))
      return .init(status: 200, body: EngineMonitor.json(result) ?? [:])
    } catch let failure as EngineAPIFailure {
      return .init(status: failure.status, body: ["error": [
        "type": failure.status == 400 ? "invalid_request_error" : failure.code,
        "code": failure.code, "message": failure.message]])
    } catch {
      return .init(status: LocalModelServer.status(for: error), body: ["error": [
        "code": LocalModelServer.errorCode(for: error), "message": LocalModelServer.message(for: error)]])
    }
  }
}

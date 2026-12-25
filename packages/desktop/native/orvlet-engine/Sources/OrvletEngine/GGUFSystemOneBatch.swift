// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import CLabGGUF
import Foundation

extension NativeGGUFModel {
  func scoreSystemOne(_ request: SystemOneRequest, contextLimit: Int, serialReference: Bool = false) async throws -> SystemOneBatchResult {
    let encoded = try JSONSerialization.data(withJSONObject: ["prompts": SystemOneBatchPrompt.prompts(request),
      "counts": request.questions.map { $0.keys.count }, "serial_reference": serialReference])
    let input = String(decoding: encoded, as: UTF8.self)
    let control = try GGUFControl()
    let observer = SystemOneBatchPrompt.onForward.map { SystemOneGGUFObserver($0) }
    if let observer {
      lab_gguf_control_set_progress(control.pointer, { done, _, user in
        guard let user else { return }
        Unmanaged<SystemOneGGUFObserver>.fromOpaque(user).takeUnretainedValue().report(Int(done))
      }, Unmanaged.passUnretained(observer).toOpaque())
    }
    let producer = Task.detached(priority: .userInitiated) { [self] in try await GGUFThreads.run { [self] in
      defer { withExtendedLifetime(observer) {} }
      var error = [CChar](repeating: 0, count: 2048), result = [CChar](repeating: 0, count: 128 * 1024)
      let status = input.withCString {
        lab_gguf_system_one(pointer, $0, UInt32(contextLimit), control.pointer, &result, result.count, &error, error.count)
      }
      let message = String(decoding: error.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
      switch status {
      case 1: throw CancellationError()
      case 2: throw LocalAPIInputError.invalid(message)
      case 3: throw SystemOneBatchPrompt.unsupported(message)
      case 0: break
      default: throw CoreFailure(code: "provider_failure", message: message)
      }
      let data = Data(result.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) })
      guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
        let logits = json["logits"] as? [[Double]], let prefix = json["shared_prefill_tokens"] as? Int,
        let tokens = json["question_tokens"] as? Int, let forwards = json["forward_calls"] as? Int,
        let width = json["batch_rows"] as? Int else {
        throw CoreFailure(code: "provider_failure", message: "Invalid native System One scoring receipt.")
      }
      return SystemOneBatchResult(logits: logits, sharedPrefillTokens: prefix, questionTokens: tokens,
        forwardCalls: forwards, batchRows: width)
    } }
    return try await withTaskCancellationHandler {
      let result = try await producer.value
      try Task.checkCancellation()
      return result
    } onCancel: { control.cancel() }
  }
}

private final class SystemOneGGUFObserver: @unchecked Sendable {
  let report: @Sendable (Int) -> Void
  init(_ report: @escaping @Sendable (Int) -> Void) { self.report = report }
}

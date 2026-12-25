// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The versioned C ABI of the in-process Orvlet inference library (specs/orvlet-engine-ffi-v153-row1220.md).
// Handles and operations are opaque integers checked against a process-wide table, so a stale,
// closed or invented handle is refused instead of dereferenced.

import Darwin
import Dispatch
import Foundation
import OrvletEngine

// Re-export the typed Swift facade through the FFI product so Swift clients can depend on one
// package product while C/Python/Rust/Node clients use the symbols from the same library.
public typealias OrvletInferenceConfiguration = OrvletEngine.OrvletInferenceConfiguration
public typealias OrvletInferenceModel = OrvletEngine.OrvletInferenceModel
public typealias OrvletInferenceMessage = OrvletEngine.OrvletInferenceMessage
public typealias OrvletInferenceCompletion = OrvletEngine.OrvletInferenceCompletion
public typealias OrvletInferenceToolDefinition = OrvletEngine.OrvletInferenceToolDefinition
public typealias OrvletInferenceToolCall = OrvletEngine.OrvletInferenceToolCall
public typealias OrvletInferenceTokenLogprob = OrvletEngine.OrvletInferenceTokenLogprob
public typealias OrvletInferenceError = OrvletEngine.OrvletInferenceError
public typealias OrvletInferenceStreamDelta = OrvletEngine.OrvletInferenceStreamDelta
public typealias OrvletInferenceRuntime = OrvletEngine.OrvletInferenceRuntime

/// `ORVLET_INFERENCE_ABI_VERSION` in `orvlet_inference_ffi.h`.
public let orvletInferenceABIVersion: UInt32 = 1

public typealias OrvletInferenceCallback = @convention(c) (UnsafeMutableRawPointer?, UInt64, UnsafeMutablePointer<CChar>?) -> Void
public typealias OrvletInferenceStreamCallback = @convention(c) (UnsafeMutableRawPointer?, UInt64, UnsafeMutablePointer<CChar>?) -> Void

// MARK: - Envelopes

private struct FFIError: Encodable {
  let code: String
  let message: String
}

private struct FFIResponse<Value: Encodable>: Encodable {
  let ok: Bool
  let result: Value?
  let error: FFIError?

  static func success(_ value: Value) -> Self { .init(ok: true, result: value, error: nil) }
}

private func ffiJSON<T: Encodable>(_ value: T) -> Data {
  // Model ids contain "/"; keep them as written so C clients can match them literally.
  let encoder = JSONEncoder()
  encoder.outputFormatting = [.withoutEscapingSlashes]
  return (try? encoder.encode(value))
    ?? Data(#"{"ok":false,"result":null,"error":{"code":"encoding_failed","message":"The inference response could not be encoded."}}"#.utf8)
}

private struct FFIResult: Sendable {
  let data: Data
  let wasCancelled: Bool

  init(_ data: Data, wasCancelled: Bool = false) {
    self.data = data
    self.wasCancelled = wasCancelled
  }
}

private func ffiFailure(_ code: String, _ message: String) -> Data {
  ffiJSON(FFIResponse<Bool>(ok: false, result: nil, error: FFIError(code: code, message: message)))
}

private func ffiFailureResult(_ error: Error, fallback: String) -> FFIResult {
  if let error = error as? OrvletInferenceError {
    return FFIResult(ffiFailure(error.code, error.message), wasCancelled: error.code == "cancelled")
  }
  if error is CancellationError {
    return FFIResult(cancelledResponse, wasCancelled: true)
  }
  return FFIResult(ffiFailure(fallback, "The local inference operation failed."))
}

private func ffiCString(_ data: Data) -> UnsafeMutablePointer<CChar>? {
  let count = data.count
  guard let buffer = malloc(count + 1)?.assumingMemoryBound(to: CChar.self) else { return nil }
  if count > 0 {
    data.withUnsafeBytes { raw in
      if let base = raw.baseAddress {
        memcpy(buffer, base, count)
      }
    }
  }
  buffer[count] = 0
  return buffer
}

private func ffiReadString(_ value: UnsafePointer<CChar>, maximumBytes: Int) -> String? {
  let length = strnlen(value, maximumBytes + 1)
  guard length <= maximumBytes else { return nil }
  let raw = UnsafeRawBufferPointer(start: value, count: length)
  return String(validating: raw.bindMemory(to: UInt8.self), as: UTF8.self)
}

private func ffiWithValidatedUTF8Data<T>(
  _ value: UnsafePointer<CChar>,
  maximumBytes: Int,
  _ body: (Data) throws -> T
) rethrows -> T? {
  let length = strnlen(value, maximumBytes + 1)
  guard length <= maximumBytes else { return nil }
  let raw = UnsafeRawBufferPointer(start: value, count: length)
  guard String(validating: raw.bindMemory(to: UInt8.self), as: UTF8.self) != nil else { return nil }
  let data = Data(bytesNoCopy: UnsafeMutableRawPointer(mutating: value), count: length, deallocator: .none)
  return try body(data)
}

private struct AnyFFIKey: CodingKey {
  let stringValue: String
  var intValue: Int? { nil }
  init?(stringValue: String) { self.stringValue = stringValue }
  init?(intValue: Int) { nil }
}

private struct FFIUnknownKeyError: Error {}

private struct StrictFFIConfiguration: Decodable {
  private static let allowedKeys: Set<String> = [
    "modelsDirectory", "homeDirectory", "stateDirectory", "idleUnloadSeconds", "promptReuse",
  ]
  let configuration: OrvletInferenceConfiguration

  init(from decoder: Decoder) throws {
    let raw: KeyedDecodingContainer<AnyFFIKey>
    do {
      raw = try decoder.container(keyedBy: AnyFFIKey.self)
    } catch {
      throw FFIUnknownKeyError()
    }
    for key in raw.allKeys where !Self.allowedKeys.contains(key.stringValue) {
      throw FFIUnknownKeyError()
    }
    configuration = try OrvletInferenceConfiguration(from: decoder)
  }
}

private let cancelledResponse = ffiFailure("cancelled", "The operation was cancelled.")
private let closedResponse = ffiFailure("closed", "The inference runtime was closed before this operation finished.")

// MARK: - Registry

/// The process-wide handle table. Ids only grow, so a closed handle's id never names a new runtime.
private final class FFIRegistry: @unchecked Sendable {
  static let shared = FFIRegistry()
  private let lock = NSLock()
  private var handles: [UInt64: FFIHandle] = [:]
  private var nextHandleID: UInt64 = 1
  private var nextOperationID: UInt64 = 1

  func register(_ runtime: OrvletInferenceRuntime) -> UInt64 {
    lock.withLock {
      let id = nextHandleID
      nextHandleID &+= 1
      handles[id] = FFIHandle(id: id, runtime: runtime)
      return id
    }
  }

  func handle(_ id: UInt64) -> FFIHandle? { lock.withLock { handles[id] } }

  func remove(_ id: UInt64) { lock.withLock { _ = handles.removeValue(forKey: id) } }

  func operationID() -> UInt64 {
    lock.withLock {
      let id = nextOperationID
      nextOperationID &+= 1
      return id
    }
  }

  var liveCount: Int { lock.withLock { handles.count } }
}

/// One accepted operation. The caller's context stays opaque and caller-owned until the callback.
private final class FFIOperation: @unchecked Sendable {
  let id: UInt64
  let callback: OrvletInferenceCallback
  let context: UnsafeMutableRawPointer?
  let run: @Sendable (OrvletInferenceRuntime) async -> FFIResult
  var task: Task<Void, Never>?
  var cancelledByClose = false

  init(
    id: UInt64 = FFIRegistry.shared.operationID(),
    callback: OrvletInferenceCallback,
    context: UnsafeMutableRawPointer?,
    run: @escaping @Sendable (OrvletInferenceRuntime) async -> FFIResult
  ) {
    self.id = id
    self.callback = callback
    self.context = context
    self.run = run
  }
}

/// Runs one handle's operations one at a time in submission order and delivers every callback,
/// exactly once and in order, on a private serial queue. The lock is never held during a callback.
private final class FFIHandle: @unchecked Sendable {
  let id: UInt64
  let runtime: OrvletInferenceRuntime
  private let lock = NSLock()
  private let delivery: DispatchQueue
  private var queued: [FFIOperation] = []
  private var running: FFIOperation?
  private var closing: FFIOperation?
  private var finalizing = false

  init(id: UInt64, runtime: OrvletInferenceRuntime) {
    self.id = id
    self.runtime = runtime
    delivery = DispatchQueue(label: "orvlet.inference.ffi.handle-\(id)")
  }

  func submit(_ operation: FFIOperation) -> UInt64 {
    lock.withLock {
      guard closing == nil else { return 0 }
      queued.append(operation)
      startNextLocked()
      return operation.id
    }
  }

  func cancel(_ operationID: UInt64) -> Bool {
    lock.withLock {
      if let index = queued.firstIndex(where: { $0.id == operationID }) {
        let operation = queued.remove(at: index)
        deliverLocked(operation, cancelledResponse)
        return true
      }
      guard let running, running.id == operationID else { return false }
      running.task?.cancel()
      return true
    }
  }

  func close(_ operation: FFIOperation) -> UInt64 {
    lock.withLock {
      guard closing == nil else { return 0 }
      closing = operation
      for queuedOperation in queued { deliverLocked(queuedOperation, closedResponse) }
      queued.removeAll()
      if let running {
        running.cancelledByClose = true
        running.task?.cancel()
      } else {
        finalizeLocked()
      }
      return operation.id
    }
  }

  private func startNextLocked() {
    guard running == nil, !queued.isEmpty else { return }
    let operation = queued.removeFirst()
    running = operation
    let runtime = runtime
    operation.task = Task.detached(priority: .userInitiated) { [self] in
      let result = await operation.run(runtime)
      finish(operation, result)
    }
  }

  private func finish(_ operation: FFIOperation, _ result: FFIResult) {
    lock.withLock {
      running = nil
      let response = (operation.cancelledByClose && result.wasCancelled) ? closedResponse : result.data
      deliverLocked(operation, response)
      if closing != nil {
        finalizeLocked()
      } else {
        startNextLocked()
      }
    }
  }

  /// Releases every model, drops the runtime from the table, then delivers the close callback last.
  private func finalizeLocked() {
    guard let closing, !finalizing else { return }
    finalizing = true
    let runtime = runtime
    let id = id
    Task.detached(priority: .userInitiated) { [self] in
      await runtime.shutdown()
      FFIRegistry.shared.remove(id)
      lock.withLock { deliverLocked(closing, ffiJSON(FFIResponse.success(true))) }
    }
  }

  private func deliverLocked(_ operation: FFIOperation, _ data: Data) {
    delivery.async { operation.callback(operation.context, operation.id, ffiCString(data)) }
  }

  func deliverDelta(
    operationID: UInt64,
    onDelta: OrvletInferenceStreamCallback,
    context: UnsafeMutableRawPointer?,
    data: Data
  ) {
    delivery.async { onDelta(context, operationID, ffiCString(data)) }
  }
}

// MARK: - Requests

private struct FFICompletionRequest: Decodable, Sendable {
  private static let allowedKeys: Set<String> = [
    "model", "messages", "maxTokens", "temperature", "topP", "stop", "seed",
    "responseSchema", "tools", "topLogprobs",
  ]

  enum CodingKeys: String, CodingKey {
    case model, messages, maxTokens, temperature, topP, stop, seed, responseSchema, tools, topLogprobs
  }

  let model: String
  let messages: [OrvletInferenceMessage]
  let maxTokens: Int?
  let temperature: Double?
  let topP: Double?
  let stop: [String]?
  let seed: UInt64?
  let responseSchema: String?
  let tools: [OrvletInferenceToolDefinition]?
  let topLogprobs: Int?

  init(from decoder: Decoder) throws {
    let raw = try decoder.container(keyedBy: AnyFFIKey.self)
    for key in raw.allKeys where !Self.allowedKeys.contains(key.stringValue) {
      throw DecodingError.dataCorrupted(.init(codingPath: [key], debugDescription: "Unknown request key \(key.stringValue)"))
    }
    let container = try decoder.container(keyedBy: CodingKeys.self)
    model = try container.decode(String.self, forKey: .model)
    messages = try container.decode([OrvletInferenceMessage].self, forKey: .messages)
    maxTokens = try container.decodeIfPresent(Int.self, forKey: .maxTokens)
    temperature = try container.decodeIfPresent(Double.self, forKey: .temperature)
    topP = try container.decodeIfPresent(Double.self, forKey: .topP)
    stop = try container.decodeIfPresent([String].self, forKey: .stop)
    seed = try container.decodeIfPresent(UInt64.self, forKey: .seed)
    responseSchema = try container.decodeIfPresent(String.self, forKey: .responseSchema)
    tools = try container.decodeIfPresent([OrvletInferenceToolDefinition].self, forKey: .tools)
    topLogprobs = try container.decodeIfPresent(Int.self, forKey: .topLogprobs)
  }
}

private func submit(
  _ handleID: UInt64, _ callback: OrvletInferenceCallback?, _ context: UnsafeMutableRawPointer?,
  _ run: @escaping @Sendable (OrvletInferenceRuntime) async -> FFIResult
) -> UInt64 {
  guard handleID != 0, let callback, let handle = FFIRegistry.shared.handle(handleID) else { return 0 }
  return handle.submit(FFIOperation(callback: callback, context: context, run: run))
}

// MARK: - Exported C ABI

/// The ABI version this library implements.
@_cdecl("orvlet_inference_abi_version")
public func orvlet_inference_abi_version() -> UInt32 { orvletInferenceABIVersion }

/// Creates one in-process runtime and returns its handle, or 0. `configurationJSON` uses
/// `OrvletInferenceConfiguration`'s fields. On failure `errorJSON` receives a caller-owned envelope.
@_cdecl("orvlet_inference_create")
public func orvlet_inference_create(
  _ abiVersion: UInt32,
  _ configurationJSON: UnsafePointer<CChar>?,
  _ errorJSON: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?
) -> UInt64 {
  if let errorJSON { errorJSON.pointee = nil }
  func fail(_ data: Data) -> UInt64 {
    if let errorJSON { errorJSON.pointee = ffiCString(data) }
    return 0
  }
  guard abiVersion == orvletInferenceABIVersion else {
    return fail(ffiFailure("abi_mismatch",
      "This client was built for inference ABI \(abiVersion), but the library implements ABI \(orvletInferenceABIVersion)."))
  }
  guard let configurationJSON else {
    return fail(ffiFailure("invalid_input", "Configuration must be UTF-8 JSON with only supported local runtime fields."))
  }
  do {
    guard let parsed = try ffiWithValidatedUTF8Data(configurationJSON, maximumBytes: 65_536, { data in
      try JSONDecoder().decode(StrictFFIConfiguration.self, from: data).configuration
    }) else {
      return fail(ffiFailure("invalid_input", "Configuration must be UTF-8 JSON with only supported local runtime fields."))
    }
    return FFIRegistry.shared.register(try OrvletInferenceRuntime(configuration: parsed))
  } catch let error as OrvletInferenceError {
    return fail(ffiFailure(error.code, error.message))
  } catch is FFIUnknownKeyError {
    return fail(ffiFailure("invalid_input", "Configuration must be UTF-8 JSON with only supported local runtime fields."))
  } catch DecodingError.dataCorrupted {
    return fail(ffiFailure("invalid_input", "Configuration must be UTF-8 JSON with only supported local runtime fields."))
  } catch {
    return fail(ffiFailure("invalid_configuration", "The inference configuration is invalid."))
  }
}

/// Lists already installed local models.
@_cdecl("orvlet_inference_models")
public func orvlet_inference_models(
  _ handle: UInt64, _ refresh: Int32, _ callback: OrvletInferenceCallback?, _ context: UnsafeMutableRawPointer?
) -> UInt64 {
  submit(handle, callback, context) { runtime in
    do {
      return FFIResult(ffiJSON(FFIResponse.success(try await runtime.models(refresh: refresh != 0))))
    } catch {
      return ffiFailureResult(error, fallback: "inference_failed")
    }
  }
}

/// Loads one local model through the handle's model host and memory governor.
@_cdecl("orvlet_inference_load")
public func orvlet_inference_load(
  _ handle: UInt64, _ model: UnsafePointer<CChar>?, _ callback: OrvletInferenceCallback?, _ context: UnsafeMutableRawPointer?
) -> UInt64 {
  guard let model, let identifier = ffiReadString(model, maximumBytes: 2048), !identifier.isEmpty else {
    return submit(handle, callback, context) { _ in
      FFIResult(ffiFailure("invalid_input", "model must be a non-empty UTF-8 identifier of at most 2048 bytes."))
    }
  }
  return submit(handle, callback, context) { runtime in
    do {
      try await runtime.load(model: identifier)
      return FFIResult(ffiJSON(FFIResponse.success(true)))
    } catch {
      return ffiFailureResult(error, fallback: "load_failed")
    }
  }
}

/// Runs one non-streaming text completion through the in-process native model host.
@_cdecl("orvlet_inference_complete")
public func orvlet_inference_complete(
  _ handle: UInt64, _ requestJSON: UnsafePointer<CChar>?, _ callback: OrvletInferenceCallback?,
  _ context: UnsafeMutableRawPointer?
) -> UInt64 {
  guard let requestJSON,
    let request = (try? ffiWithValidatedUTF8Data(requestJSON, maximumBytes: 1_048_576) { data in
      try JSONDecoder().decode(FFICompletionRequest.self, from: data)
    })
  else {
    return submit(handle, callback, context) { _ in
      FFIResult(ffiFailure("invalid_input", "A valid UTF-8 completion request JSON string is required."))
    }
  }
  return submit(handle, callback, context) { runtime in
    do {
      let completion = try await runtime.complete(
        model: request.model, messages: request.messages, maxTokens: request.maxTokens, temperature: request.temperature,
        topP: request.topP, stop: request.stop, seed: request.seed,
        responseSchema: request.responseSchema, tools: request.tools, topLogprobs: request.topLogprobs)
      return FFIResult(ffiJSON(FFIResponse.success(completion)))
    } catch {
      return ffiFailureResult(error, fallback: "inference_failed")
    }
  }
}

private struct FFIContextBox: @unchecked Sendable {
  let raw: UnsafeMutableRawPointer?
}

/// Runs one streaming text completion, delivering each JSON chunk to `onDelta` on the handle's
/// serial delivery queue before invoking `callback` once with the final completion envelope.
@_cdecl("orvlet_inference_complete_stream")
public func orvlet_inference_complete_stream(
  _ handle: UInt64,
  _ requestJSON: UnsafePointer<CChar>?,
  _ onDelta: OrvletInferenceStreamCallback?,
  _ callback: OrvletInferenceCallback?,
  _ context: UnsafeMutableRawPointer?
) -> UInt64 {
  guard handle != 0, let callback, let entry = FFIRegistry.shared.handle(handle) else { return 0 }
  guard let requestJSON,
    let request = (try? ffiWithValidatedUTF8Data(requestJSON, maximumBytes: 1_048_576) { data in
      try JSONDecoder().decode(FFICompletionRequest.self, from: data)
    })
  else {
    return entry.submit(FFIOperation(callback: callback, context: context) { _ in
      FFIResult(ffiFailure("invalid_input", "A valid UTF-8 completion request JSON string is required."))
    })
  }
  guard let onDelta else {
    return entry.submit(FFIOperation(callback: callback, context: context) { runtime in
      do {
        let completion = try await runtime.complete(
          model: request.model, messages: request.messages, maxTokens: request.maxTokens, temperature: request.temperature,
          topP: request.topP, stop: request.stop, seed: request.seed,
          responseSchema: request.responseSchema, tools: request.tools, topLogprobs: request.topLogprobs)
        return FFIResult(ffiJSON(FFIResponse.success(completion)))
      } catch {
        return ffiFailureResult(error, fallback: "inference_failed")
      }
    })
  }
  let contextBox = FFIContextBox(raw: context)
  let operationID = FFIRegistry.shared.operationID()
  let operation = FFIOperation(id: operationID, callback: callback, context: context) { runtime in
    do {
      let completion = try await runtime.completeStreaming(
        model: request.model, messages: request.messages, maxTokens: request.maxTokens, temperature: request.temperature,
        topP: request.topP, stop: request.stop, seed: request.seed,
        responseSchema: request.responseSchema, tools: request.tools, topLogprobs: request.topLogprobs
      ) { delta in
        entry.deliverDelta(operationID: operationID, onDelta: onDelta, context: contextBox.raw, data: ffiJSON(delta))
      }
      return FFIResult(ffiJSON(FFIResponse.success(completion)))
    } catch {
      return ffiFailureResult(error, fallback: "inference_failed")
    }
  }
  return entry.submit(operation)
}

/// Unloads every model the handle holds; the handle stays usable.
@_cdecl("orvlet_inference_unload")
public func orvlet_inference_unload(
  _ handle: UInt64, _ callback: OrvletInferenceCallback?, _ context: UnsafeMutableRawPointer?
) -> UInt64 {
  submit(handle, callback, context) { runtime in
    do {
      try await runtime.unload()
      return FFIResult(ffiJSON(FFIResponse.success(true)))
    } catch {
      return ffiFailureResult(error, fallback: "unload_failed")
    }
  }
}

/// Cancels a queued or running operation. Returns 1 when it was still pending, else 0.
@_cdecl("orvlet_inference_cancel")
public func orvlet_inference_cancel(_ handle: UInt64, _ operation: UInt64) -> Int32 {
  guard handle != 0, operation != 0, let entry = FFIRegistry.shared.handle(handle) else { return 0 }
  return entry.cancel(operation) ? 1 : 0
}

/// Shuts the runtime down: queued work reports `closed`, running work is cancelled, every model is
/// released, and the close callback runs last. Returns an operation id, or 0 when refused.
@_cdecl("orvlet_inference_close")
public func orvlet_inference_close(
  _ handle: UInt64, _ callback: OrvletInferenceCallback?, _ context: UnsafeMutableRawPointer?
) -> UInt64 {
  guard handle != 0, let callback, let entry = FFIRegistry.shared.handle(handle) else { return 0 }
  return entry.close(FFIOperation(callback: callback, context: context, run: { _ in FFIResult(Data()) }))
}

/// How many handles have not finished closing.
@_cdecl("orvlet_inference_live_handles")
public func orvlet_inference_live_handles() -> UInt64 { UInt64(FFIRegistry.shared.liveCount) }

/// Frees a string returned by `orvlet_inference_create` or passed to a callback.
@_cdecl("orvlet_inference_free_string")
public func orvlet_inference_free_string(_ value: UnsafeMutablePointer<CChar>?) {
  guard let value else { return }
  free(value)
}

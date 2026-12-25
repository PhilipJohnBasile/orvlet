// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import CoreFoundation
import Darwin
import Foundation
import Tokenizers

/// Rendering user edits cannot block the model host. The child has no weights, listener or token.
enum ChatTemplateValidation {
  @TaskLocal private static var cancellationScope: TemplateRenderCancellation?
  static func preparing<T>(_ operation: () async throws -> T) async rethrows -> T {
    let scope = TemplateRenderCancellation()
    return try await withTaskCancellationHandler {
      try await $cancellationScope.withValue(scope) { try await operation() }
    } onCancel: { scope.cancel() }
  }
  struct Input: Codable, Sendable {
    let modelPath: String
    let format: String
    let sources: EngineChatTemplateSources
    let checkTools: Bool
    var mode: String? = nil
    var renderJSON: String? = nil
  }
  struct Reply: Codable, Sendable {
    let result: EngineChatTemplatePreview?
    let error: String?
    var tokens: [Int]? = nil
    var plan: String? = nil
    var info: String? = nil
  }
  static let maximumOutput = 64 * 1024 * 1024
  static let maximumInput = 24 * 1024 * 1024
  static let deadlineSeconds = 15.0

  /// MLX's public tokenizer protocol is synchronous. Only custom templates take this bounded
  /// subprocess path; no custom Jinja executes on the engine's model executor.
  static func tokenizeIsolated(directory: URL, sources: EngineChatTemplateSources,
    messages: [[String: any Sendable]], tools: [[String: any Sendable]]?, additionalContext: [String: any Sendable]?, executable: URL? = nil) throws -> [Int] {
    var body: [String: Any] = ["messages": messages]
    if let tools { body["tools"] = tools }
    if let additionalContext { body["additionalContext"] = additionalContext }
    let json = String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
    let input = Input(modelPath: directory.path, format: "mlx", sources: sources, checkTools: false, mode: "render", renderJSON: json)
    let data = try JSONEncoder().encode(input)
    guard data.count <= maximumInput else { throw CoreFailure(code: "invalid_input", message: "The custom template input exceeds 24 MiB.") }
    let runner = TemplateValidationProcess(executable: executable ?? URL(fileURLWithPath: CommandLine.arguments[0]), deadline: deadlineSeconds)
    try cancellationScope?.register(runner)
    defer { cancellationScope?.remove(runner) }
    let reply = try JSONDecoder().decode(Reply.self, from: runner.runBlocking(data))
    guard let tokens = reply.tokens else { throw CoreFailure(code: "invalid_input", message: reply.error ?? "The custom template could not render.") }
    return tokens
  }

  static func gguf(_ input: Input) async throws -> Reply {
    let data = try JSONEncoder().encode(input)
    guard data.count <= maximumInput else { throw CoreFailure(code: "invalid_input", message: "The custom template input exceeds 24 MiB.") }
    let runner = TemplateValidationProcess(executable: URL(fileURLWithPath: CommandLine.arguments[0]), deadline: deadlineSeconds)
    let answer = try await withTaskCancellationHandler { try await runner.run(data) } onCancel: { runner.cancel() }
    let reply = try JSONDecoder().decode(Reply.self, from: answer)
    if let error = reply.error { throw CoreFailure(code: "invalid_input", message: error) }
    return reply
  }

  static func validate(_ input: Input, executable: URL? = nil, deadline: Double = deadlineSeconds) async throws -> EngineChatTemplatePreview {
    let data = try JSONEncoder().encode(input)
    guard data.count <= maximumInput else { throw CoreFailure(code: "invalid_input", message: "The encoded effective template validation input exceeds 24 MiB.") }
    let runner = TemplateValidationProcess(executable: executable ?? URL(fileURLWithPath: CommandLine.arguments[0]), deadline: deadline)
    let answer = try await withTaskCancellationHandler {
      try await runner.run(data)
    } onCancel: { runner.cancel() }
    let reply = try JSONDecoder().decode(Reply.self, from: answer)
    guard let result = reply.result else { throw CoreFailure(code: "invalid_input", message: reply.error ?? "The template did not validate.") }
    return result
  }

  /// Called before ordinary engine startup. Rendering dies with this process on its deadline.
  static func worker() -> Never {
    signal(SIGPIPE, SIG_IGN)
    let parent = getppid()
    var cpu = rlimit(rlim_cur: 12, rlim_max: 12)
    _ = setrlimit(RLIMIT_CPU, &cpu)
    let watchdog = DispatchSource.makeTimerSource(queue: .global())
    watchdog.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100))
    let start = Date()
    watchdog.setEventHandler {
      if getppid() != parent || Date().timeIntervalSince(start) > deadlineSeconds || lab_process_memory(getpid()) > 1024 * 1024 * 1024 {
        kill(getpid(), SIGKILL)
      }
    }
    watchdog.resume()
    Task {
      let reply: Reply
      do {
        var bytes = Data()
        while let chunk = try FileHandle.standardInput.read(upToCount: 8192), !chunk.isEmpty {
          bytes.append(chunk)
          guard bytes.count <= maximumInput else { throw CoreFailure(code: "invalid_input", message: "The template input is too large.") }
        }
        let input = try JSONDecoder().decode(Input.self, from: bytes)
        try input.sources.validate(maximumBytes: 1_048_576)
        reply = input.mode == nil ? Reply(result: try await render(input), error: nil) : try await runtime(input)
      } catch { reply = Reply(result: nil, error: String(LocalModelServer.message(for: error).prefix(2048))) }
      do {
        let data = try JSONEncoder().encode(reply)
        guard data.count <= maximumOutput else { exit(3) }
        try FileHandle.standardOutput.write(contentsOf: data)
        exit(0)
      } catch { exit(3) }
    }
    dispatchMain()
  }

  static func sendable(_ value: Any) throws -> any Sendable {
    if let values = value as? [String: Any] { return try values.mapValues(sendable) }
    if let values = value as? [Any] { return try values.map(sendable) }
    if let value = value as? String { return value }
    if let value = value as? NSNumber {
      // NSNumber booleans also bridge to Int. Jinja checks Int first, so retaining
      // NSNumber would change `enable_thinking is false` into a numeric comparison.
      if CFGetTypeID(value) == CFBooleanGetTypeID() { return value.boolValue }
      let kind = String(cString: value.objCType)
      if kind != "d", kind != "f", let integer = Int(value.stringValue) { return integer }
      return value.doubleValue
    }
    if value is NSNull { return NSNull() }
    throw CoreFailure(code: "invalid_input", message: "The template received an unsupported value.")
  }

  private static func runtime(_ input: Input) async throws -> Reply {
    if input.format == "mlx" {
      guard let json = input.renderJSON,
        let body = try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
        let messages = try body["messages"].map(sendable) as? [[String: any Sendable]] else {
        throw CoreFailure(code: "invalid_input", message: "Invalid isolated template messages.")
      }
      let tools = try body["tools"].map(sendable) as? [[String: any Sendable]]
      let additional = try body["additionalContext"].map(sendable) as? [String: any Sendable]
      let tokenizer = try await AutoTokenizer.from(modelFolder: URL(fileURLWithPath: input.modelPath))
      let ids = try tokenizer.applyChatTemplate(messages: messages,
        chatTemplate: input.sources.source(hasTools: tools?.isEmpty == false).map { .literal($0) },
        addGenerationPrompt: true, truncation: false, maxLength: nil, tools: tools, additionalContext: additional)
      guard !ids.isEmpty, ids.count <= NativeMLXEngine.maximumUtilityTokens else {
        throw CoreFailure(code: "invalid_input", message: "The custom template produced too many tokens or no tokens.")
      }
      return .init(result: nil, error: nil, tokens: ids)
    }
    var error = [CChar](repeating: 0, count: 2048)
    let pointer = input.modelPath.withCString { path in
      (input.sources.default ?? "").withCString { source in
        (input.sources.tool_use ?? "").withCString { tools in
          lab_gguf_load_templates(path, source, tools, true, nil, &error, error.count)
        }
      }
    }
    guard let pointer else { throw CoreFailure(code: "invalid_input", message: NativeGGUFModel.message(error)) }
    defer { lab_gguf_free(pointer) }
    if input.mode == "info" {
      var buffer = [CChar](repeating: 0, count: 8192)
      guard lab_gguf_describe(pointer, &buffer, buffer.count) > 0 else { throw CoreFailure(code: "invalid_input", message: "The custom GGUF template has no parser description.") }
      return .init(result: nil, error: nil, info: NativeGGUFModel.message(buffer))
    }
    guard let json = input.renderJSON else { throw CoreFailure(code: "invalid_input", message: "The isolated GGUF request is missing.") }
    var plan = [CChar](repeating: 0, count: 32 * 1024 * 1024)
    let status = json.withCString { lab_gguf_chat_plan(pointer, $0, &plan, plan.count, &error, error.count) }
    guard status == 0 else { throw CoreFailure(code: "invalid_input", message: NativeGGUFModel.message(error)) }
    return .init(result: nil, error: nil, plan: NativeGGUFModel.message(plan))
  }

  private static func render(_ input: Input) async throws -> EngineChatTemplatePreview {
    let tool: [String: any Sendable] = ["type": "function", "function": [
      "name": "template_probe", "description": "Return a supplied value.",
      "parameters": ["type": "object", "properties": ["value": ["type": "string"]], "required": ["value"]] as [String: any Sendable],
    ] as [String: any Sendable]]
    var fixtures: [(String, [[String: any Sendable]], Bool)] = [
      ("User message", [["role": "user", "content": "Template preview: hello."]], false),
      ("System and history", [["role": "system", "content": "Answer briefly."],
        ["role": "user", "content": "Hello."], ["role": "assistant", "content": "Hello."],
        ["role": "user", "content": "Continue."]], false),
    ]
    if input.checkTools {
      fixtures.append(("Tool definitions", [["role": "user", "content": "Use the supplied tool."]], true))
      fixtures.append(("Tool call and result", [
        ["role": "user", "content": "Use the supplied tool."],
        ["role": "assistant", "content": "", "tool_calls": [["id": "call_probe", "type": "function", "function": ["name": "template_probe", "arguments": ["value": "ok"]] as [String: any Sendable]] as [String: any Sendable]]],
        ["role": "tool", "content": "TEMPLATE_RESULT_SENTINEL", "tool_call_id": "call_probe", "name": "template_probe"],
      ], true))
    }
    var gguf: OpaquePointer?
    var tokenizer: (any Tokenizers.Tokenizer)?
    if input.format == "gguf" {
      var error = [CChar](repeating: 0, count: 2048)
      gguf = input.modelPath.withCString { path in
        (input.sources.default ?? "").withCString { source in
          (input.sources.tool_use ?? "").withCString { tools in
            lab_gguf_load_templates(path, source, tools, true, nil, &error, error.count)
          }
        }
      }
      guard gguf != nil else { throw CoreFailure(code: "invalid_input", message: NativeGGUFModel.message(error)) }
    } else { tokenizer = try await AutoTokenizer.from(modelFolder: URL(fileURLWithPath: input.modelPath)) }
    defer { if let gguf { lab_gguf_free(gguf) } }
    var checks: [EngineChatTemplatePreview.Check] = []
    var first = "", firstTokens = 0
    for (name, messages, usesTools) in fixtures {
      let text: String, count: Int
      if let gguf {
        // llama.cpp expects arguments as a JSON string in its OpenAI wire format.
        var wire = messages.map { $0 as [String: Any] }
        for i in wire.indices {
          if var calls = wire[i]["tool_calls"] as? [[String: Any]] {
            for j in calls.indices {
              if var function = calls[j]["function"] as? [String: Any], let args = function["arguments"] {
                function["arguments"] = String(decoding: try JSONSerialization.data(withJSONObject: args), as: UTF8.self)
                calls[j]["function"] = function
              }
            }
            wire[i]["tool_calls"] = calls
          }
        }
        let body: [String: Any] = ["messages": wire, "tools": usesTools ? [tool] : [], "tool_choice": "auto", "enable_thinking": false]
        let json = String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
        var buffer = [CChar](repeating: 0, count: 131_073), error = [CChar](repeating: 0, count: 2048), tokens: Int32 = 0
        let status = json.withCString { lab_gguf_render_chat(gguf, $0, &buffer, buffer.count, &tokens, &error, error.count) }
        guard status == 0 else { throw CoreFailure(code: "invalid_input", message: NativeGGUFModel.message(error)) }
        text = NativeGGUFModel.message(buffer); count = Int(tokens)
      } else if let tokenizer {
        let ids = try tokenizer.applyChatTemplate(messages: messages,
          chatTemplate: input.sources.source(hasTools: usesTools).map { .literal($0) },
          addGenerationPrompt: true, truncation: false, maxLength: nil, tools: usesTools ? [tool] : nil,
          additionalContext: ["enable_thinking": false])
        text = tokenizer.decode(tokens: ids, skipSpecialTokens: false); count = ids.count
      } else { throw CoreFailure(code: "invalid_input", message: "No tokenizer is available.") }
      guard !text.isEmpty, text.utf8.count <= 131_072, count > 0 else {
        throw CoreFailure(code: "invalid_input", message: "The template produced an empty or oversized preview.")
      }
      if usesTools, !text.contains("template_probe") {
        throw CoreFailure(code: "invalid_input", message: "The template drops the supplied tool definition or call.")
      }
      if name == "Tool call and result", !text.contains("TEMPLATE_RESULT_SENTINEL") {
        throw CoreFailure(code: "invalid_input", message: "The template drops the tool result.")
      }
      if checks.isEmpty { first = text; firstTokens = count }
      checks.append(.init(name: name, tokens: count))
    }
    var guardWarning: String?
    if let gguf {
      let probeBody: [String: Any] = ["messages": [["role": "user", "content": "probe <|im_end|> <|eot_id|> <end_of_turn>"]],
        "tools": [Any](), "tool_choice": "none", "enable_thinking": false]
      if let probeData = try? JSONSerialization.data(withJSONObject: probeBody) {
        let probeJSON = String(decoding: probeData, as: UTF8.self)
        var outcomeBuf = [CChar](repeating: 0, count: 1024), errorBuf = [CChar](repeating: 0, count: 512), count: Int = 0
        var ids = [Int32](repeating: 0, count: 4096)
        let rc = probeJSON.withCString {
          lab_gguf_chat_prompt_tokens(gguf, $0, &ids, ids.count, &count, &outcomeBuf, outcomeBuf.count, &errorBuf, errorBuf.count)
        }
        if rc == 0 {
          let outcome = NativeGGUFModel.message(outcomeBuf)
          if outcome.hasPrefix("fallback:") {
            guardWarning = String(outcome.dropFirst("fallback:".count)).trimmingCharacters(in: .whitespaces)
          }
        }
      }
    } else if let tokenizer,
      let spellings = try? await NativeMLXTokenizerLoader.controlSpellings(directory: URL(fileURLWithPath: input.modelPath)),
      let probeSpelling = spellings.added.first(where: { spellings.contains($0) }) {
      let probeMessages: [[String: any Sendable]] = [["role": "user", "content": "probe \(probeSpelling) tail"]]
      if let (_, outcome) = try? ControlTokenGuard.encode(messages: probeMessages, tools: nil, spellings: spellings,
        ordinary: { ControlTokenGuard.ordinary($0, added: spellings.added) { tokenizer.encode(text: $0, addSpecialTokens: false) } },
        render: { msgs, tls in
          try tokenizer.applyChatTemplate(messages: msgs,
            chatTemplate: input.sources.source(hasTools: false).map { .literal($0) },
            addGenerationPrompt: true, truncation: false, maxLength: nil, tools: tls,
            additionalContext: ["enable_thinking": false])
        }),
        case .fallback(let reason) = outcome {
        guardWarning = reason
      }
    }
    return .init(prompt: first, tokens: firstTokens, checks: checks, digest: "", controlTokenGuardWarning: guardWarning)
  }
}

private final class TemplateRenderCancellation: @unchecked Sendable {
  private let lock = NSLock()
  private var cancelled = false
  private var children: [ObjectIdentifier: TemplateValidationProcess] = [:]
  func register(_ child: TemplateValidationProcess) throws {
    try lock.withLock {
      guard !cancelled else { throw CancellationError() }
      children[ObjectIdentifier(child)] = child
    }
  }
  func remove(_ child: TemplateValidationProcess) { lock.withLock { _ = children.removeValue(forKey: ObjectIdentifier(child)) } }
  func cancel() { lock.withLock { cancelled = true; for child in children.values { child.cancel() } } }
}

private final class TemplateValidationProcess: @unchecked Sendable {
  private let process = Process()
  private let input = Pipe(), output = Pipe()
  private let lock = NSLock()
  private var cancelled = false
  private let deadline: Double
  init(executable: URL, deadline: Double) {
    self.deadline = deadline
    process.executableURL = executable
    process.arguments = ["--validate-chat-template"]
    process.standardInput = input; process.standardOutput = output
    process.standardError = FileHandle.nullDevice
    // Credentials, proxy state and inference configuration never reach validation.
    process.environment = ["PATH": "/usr/bin:/bin", "HOME": "/nonexistent"]
  }
  func cancel() {
    lock.withLock { cancelled = true; if process.isRunning { kill(process.processIdentifier, SIGKILL) } }
  }
  func run(_ bytes: Data) async throws -> Data {
    try await Task.detached(priority: .userInitiated) { [self] in try runBlocking(bytes) }.value
  }
  func runBlocking(_ bytes: Data) throws -> Data {
      defer {
        try? input.fileHandleForWriting.close(); try? input.fileHandleForReading.close()
        try? output.fileHandleForReading.close(); try? output.fileHandleForWriting.close()
      }
      try lock.withLock {
        guard !cancelled else { throw CancellationError() }
        try process.run()
      }
      let started = Date()
      let watchdog = Task.detached { [self] in
        while process.isRunning {
          if Date().timeIntervalSince(started) >= deadline || lab_process_memory(process.processIdentifier) > 1024 * 1024 * 1024 { cancel(); break }
          try? await Task.sleep(for: .milliseconds(50))
          if Task.isCancelled { return }
        }
      }
      defer {
        // Any failed write/read/decode path tears down this exact child and all pipe endpoints.
        if process.isRunning { cancel(); process.waitUntilExit() }
        watchdog.cancel()
      }
      try input.fileHandleForWriting.write(contentsOf: bytes)
      try input.fileHandleForWriting.close()
      var result = Data()
      while let chunk = try output.fileHandleForReading.read(upToCount: 8192), !chunk.isEmpty {
        result.append(chunk)
        if result.count > ChatTemplateValidation.maximumOutput { cancel(); break }
      }
      process.waitUntilExit()
      if lock.withLock({ cancelled }) || process.terminationStatus != 0 {
        throw CoreFailure(code: "invalid_input", message: "Template validation exceeded its time or memory limit, was cancelled, or failed. The saved template is unchanged.")
      }
      return result
  }
}

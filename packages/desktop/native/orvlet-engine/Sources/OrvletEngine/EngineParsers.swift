// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Parser diagnostics (`GET /orvlet/parsers`, the monitor's `parsers`;
/// specs/orvlet-engine-cache-and-reasoning.md, "Parser diagnostics"). Read from the loaded model's
/// configuration and template, never from request content.
struct EngineParsers: Codable, Sendable, Equatable {
  struct ToolCalls: Codable, Sendable, Equatable {
    let parser: String?
    let supported: Bool
  }
  struct Reasoning: Codable, Sendable, Equatable {
    let parser: String
    let start: String?
    let end: [String]
    let switchable: Bool
    let alwaysOn: Bool
    /// `budget-transition` (the model's declared closing text), `end-tag`, or `llama.cpp-budget`.
    let forcedEnd: String
  }
  struct StructuredOutput: Codable, Sendable, Equatable {
    /// `token-mask` (MLX) or `grammar` (GGUF).
    let method: String
    /// MLX: `byte-level`, `sentencepiece` or `unsupported`; nil when not read yet or for GGUF.
    let vocabulary: String?
    let formats: [String]
  }
  struct Loaded: Codable, Sendable, Equatable {
    var model: String
    let format: String
    let family: String?
    let toolCalls: ToolCalls
    let reasoning: Reasoning?
    var structuredOutput: StructuredOutput
    /// MLX only: the turn-ending markers the load's architecture rule added and the loaded
    /// configuration carries (specs/orvlet-engine-architecture-model-patches.md, "Record").
    var architecturePatch: ArchitectureModelPatch? = nil
  }
  struct Option: Codable, Sendable, Equatable {
    let value: String
    let label: String
    let families: [String]
  }
  struct Available: Codable, Sendable, Equatable {
    let toolCalls: [Option]
    let reasoning: [Option]
    let structuredOutput: [Option]
  }

  var loaded: Loaded?
  let available: Available

  /// `regex` is `guided_regex` (specs/orvlet-engine-structured-output.md, "Regular-expression output").
  static let responseFormats = ["text", "json_object", "json_schema", "regex"]

  /// What this engine build can parse, oMLX-style.
  static let available = Available(
    toolCalls: ToolCallFormat.allCases.map { Option(value: $0.rawValue, label: label($0), families: families($0)) }
      + [
        Option(value: DeepSeekV41Chat.parserName, label: "DeepSeek V4/V4.1 DSML parallel calls", families: ["deepseek_v4", "deepseek_v41"]),
        Option(value: "llama.cpp-template", label: "llama.cpp chat template (GGUF)", families: ["gguf"]),
      ],
    reasoning: [
      Option(value: "think-tags", label: "<think> … </think>, switchable (enable_thinking)", families: ["qwen3", "qwen3_moe", "qwen3_next", "qwen3_5", "bailing_hybrid", "bailing_moe_linear", "bailing_moe_v3", "nemotron_h", "nemotron_h_omni", "laguna", "lfm3"]),
      Option(value: "think-tags-always", label: "<think> … </think>, always on", families: ["deepseek-r1 distills"]),
      Option(value: "llama.cpp-auto", label: "llama.cpp reasoning parser (GGUF templates)", families: ["gguf"]),
      Option(value: "harmony", label: "Harmony analysis channel, effort low/medium/high", families: ["gpt_oss"]),
      Option(value: "onyx", label: "Onyx to=self frame, strength low/medium/high/xhigh", families: ["muse_glimmer"]),
    ],
    structuredOutput: [
      Option(value: "json_object", label: "Any JSON object (token mask / grammar)", families: ["mlx", "gguf"]),
      Option(value: "json_schema", label: "JSON Schema subset (token mask / grammar)", families: ["mlx", "gguf"]),
      Option(value: "ollama-format", label: "Ollama format: \"json\" or a schema", families: ["mlx", "gguf"]),
    ])

  private static func label(_ format: ToolCallFormat) -> String {
    switch format {
    case .json: "JSON in <tool_call> tags"
    case .lfm2: "LFM2 Pythonic calls"
    case .xmlFunction: "XML <function=…> calls"
    case .qwen35: "Qwen 3.5 XML with JSON fallback"
    case .glm4: "GLM4 arg_key/arg_value"
    case .gemma: "Gemma function calls"
    case .gemma4: "Gemma 4 function calls"
    case .kimiK2: "Kimi K2 functions"
    case .minimaxM2: "MiniMax M2 invoke tags"
    case .atem: "ATEM invoke tags"
    case .mistral: "Mistral [TOOL_CALLS]"
    case .llama3: "Llama 3 <|python_tag|> JSON"
    case .gptOSS: "GPT-OSS Harmony"
    }
  }

  private static func families(_ format: ToolCallFormat) -> [String] {
    switch format {
    case .json: ["qwen2", "qwen3", "llama", "most models"]
    case .lfm2: ["lfm2"]
    case .xmlFunction: ["qwen3_coder", "qwen3_next", "nemotron", "naive_n05_flash"]
    case .qwen35: ["qwen3_5", "lfm3"]
    case .glm4: ["glm4", "bailing_hybrid", "bailing_moe_linear", "bailing_moe_v3", "laguna"]
    case .gemma: ["gemma3"]
    case .gemma4: ["gemma4"]
    case .kimiK2: ["kimi_k2"]
    case .minimaxM2: ["minimax_m2"]
    case .atem: ["muse_glimmer"]
    case .mistral: ["mistral"]
    case .llama3: ["llama3"]
    case .gptOSS: ["gpt_oss"]
    }
  }

  /// An MLX model's parsers, from its resolved configuration and `config.json`. `architecturePatch`
  /// is the load's record; only markers the loaded configuration carries are reported.
  static func mlx(model: String, configuration: ModelConfiguration, directory: URL, supportsTools: Bool,
    architecturePatch: ArchitectureModelPatch? = nil) -> Loaded {
    let config = (try? Data(contentsOf: directory.appendingPathComponent("config.json")))
      .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    let family = config?["model_type"] as? String
    var reasoning: Reasoning?
    if OnyxPrompt.applies(toolCallFormat: configuration.toolCallFormat) {
      // Muse Glimmer (specs/meta-open-models.md): thinking off opens the answer frame directly.
      reasoning = Reasoning(parser: "onyx", start: OnyxPrompt.reasoning.startDelimiter, end: [OnyxPrompt.reasoning.endDelimiter],
        switchable: true, alwaysOn: false, forcedEnd: "end-tag")
    } else if let protocolConfig = configuration.reasoningConfig {
      let switchable: Bool, alwaysOn: Bool
      switch protocolConfig.promptStrategy {
      case .templateFlag: switchable = true; alwaysOn = false
      case .alwaysOn: switchable = false; alwaysOn = true
      case .none: switchable = false; alwaysOn = false
      }
      reasoning = Reasoning(parser: switchable ? "think-tags" : "think-tags-always", start: protocolConfig.startDelimiter,
        end: [protocolConfig.endDelimiter] + protocolConfig.implicitEndDelimiters, switchable: switchable, alwaysOn: alwaysOn,
        forcedEnd: protocolConfig.budgetTransition == nil ? "end-tag" : "budget-transition")
    }
    // Harmony (specs/orvlet-engine-harmony-and-tokenizer-repairs.md): the analysis channel is the
    // reasoning; the effort sets how much, and thinking off discards it.
    if reasoning == nil, HarmonyPrompt.applies(toolCallFormat: configuration.toolCallFormat, modelType: family) {
      reasoning = Reasoning(parser: "harmony", start: "<|channel|>analysis", end: ["<|end|>"], switchable: true,
        alwaysOn: false, forcedEnd: "end-tag")
    }
    let toolParser = DeepSeekV41Chat.usesDSMLToolParser(directory: directory, modelType: family)
      ? DeepSeekV41Chat.parserName
      : (configuration.toolCallFormat?.rawValue ?? ToolCallFormat.json.rawValue)
    return Loaded(model: model, format: "mlx", family: family,
      toolCalls: ToolCalls(parser: toolParser, supported: supportsTools),
      reasoning: reasoning,
      structuredOutput: StructuredOutput(method: "token-mask", vocabulary: nil, formats: responseFormats),
      architecturePatch: ArchitectureModelPatches.loadedRecord(architecturePatch, extraEOSTokens: configuration.extraEOSTokens))
  }

  /// A GGUF model's parsers, from `lab_gguf_describe`.
  static func gguf(model: String, description: [String: Any], supportsTools: Bool) -> Loaded {
    let thinking = description["supportsThinking"] as? Bool ?? false
    let stepAlwaysOn = description["architecture"] as? String == "step35"
    let ends = description["thinkingEnds"] as? [String] ?? []
    let start = description["thinkingStart"] as? String
    let reasoning = thinking || !(start ?? "").isEmpty
      ? Reasoning(parser: "llama.cpp-auto", start: start.flatMap { $0.isEmpty ? nil : $0 }, end: ends, switchable: thinking && !stepAlwaysOn,
        alwaysOn: stepAlwaysOn, forcedEnd: "llama.cpp-budget")
      : nil
    return Loaded(model: model, format: "gguf", family: description["architecture"] as? String,
      toolCalls: ToolCalls(parser: description["chatFormat"] as? String, supported: supportsTools),
      reasoning: reasoning,
      structuredOutput: StructuredOutput(method: "grammar", vocabulary: nil, formats: responseFormats))
  }
}

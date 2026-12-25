// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import Foundation
import Hub
import Jinja
import MLXLMCommon
import OrderedCollections
import Tokenizers

/// Explicit local adapter for the public tokenizer protocols. Always retains
/// the checkpoint's chat template and tokenizer files; it never downloads.
struct NativeMLXTokenizerLoader: MLXLMCommon.TokenizerLoader {
  var templates: EngineChatTemplateSources? = nil
  var isolated = false
  func load(from directory: URL) async throws -> any MLXLMCommon.Tokenizer {
    let modelType = Self.modelType(in: directory)
    // A custom chat template the user installed still wins over the Harmony renderer.
    let harmony = !isolated && HarmonyPrompt.applies(toolCallFormat: nil, modelType: modelType)
    // DeepSeek-V4.1 (and template-less DeepSeek-V4-Flash) ships no Jinja template: its prompt is built by the model's own encoder (row 2462).
    let deepseekV41 = !isolated && DeepSeekV41Chat.applies(directory: directory, modelType: modelType)
    let emptyBoundary = try await Self.emptySentenceBoundary(directory: directory, modelType: modelType)
    // A known published template swift-jinja cannot render as Jinja2 does is repaired in memory,
    // unless the user saved a template of their own (specs/meta-open-models.md, "Llama Guard").
    var templates = self.templates
    if templates == nil, !isolated, let repaired = ChatTemplateRepairs.repairedInstalled(directory) {
      templates = repaired.sources
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] chat template repair: \(repaired.applied.rawValue)\n".utf8))
    }
    let installedSources = NativeModelLoadConfiguration.installedTemplateSources(directory)
    return NativeMLXTokenizer(upstream: try await Self.upstream(directory: directory, modelType: modelType),
      templates: templates, isolatedDirectory: isolated ? directory : nil, harmony: harmony, deepseekV41: deepseekV41,
      emptySentenceBoundary: emptyBoundary, controlSpellings: try await Self.controlSpellings(directory: directory),
      installedTemplate: Self.installedTemplateNeedingNormalization(directory: directory),
      installedTemplateSources: installedSources,
      specialTokenContext: Self.specialTokenContext(directory: directory))
  }

  /// Extracts the eight special-token attributes `PreTrainedTokenizer.applyChatTemplate` adds to
  /// Jinja context so ordered-tools template rendering matches upstream token-for-token.
  static func specialTokenContext(directory: URL) -> [String: Jinja.Value] {
    guard let config = HubModelFiles.json(directory.appendingPathComponent("tokenizer_config.json")) else {
      return [:]
    }
    let attributes = [
      "bos_token", "eos_token", "unk_token", "sep_token",
      "pad_token", "cls_token", "mask_token", "additional_special_tokens",
    ]
    var context: [String: Jinja.Value] = [:]
    for key in attributes {
      guard let raw = config[key], !(raw is NSNull) else { continue }
      if let text = raw as? String {
        context[key] = .string(text)
      } else if let dict = raw as? [String: Any], let content = dict["content"] as? String {
        context[key] = .string(content)
      } else if let list = raw as? [String] {
        context[key] = .array(list.map { .string($0) })
      }
    }
    return context
  }

  /// The checkpoint's own template text, only when it uses a `tojson(separators=...)` call the pinned Jinja cannot
  /// run (specs/orvlet-engine-trending-architectures-20261024.md, "Template compatibility"); nil otherwise.
  static func installedTemplateNeedingNormalization(directory: URL) -> String? {
    var text: String?
    if let data = try? Data(contentsOf: directory.appendingPathComponent("chat_template.jinja")) {
      text = String(data: data, encoding: .utf8)
    } else if let data = try? Data(contentsOf: directory.appendingPathComponent("tokenizer_config.json")),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
      text = root["chat_template"] as? String
    }
    guard let text, TemplateCompatibility.needsNormalization(text) else { return nil }
    return text
  }

  /// The tokenizer's added tokens for the control-token guard (row 1694), or nil without any.
  static func controlSpellings(directory: URL) async throws -> ControlTokenSpellings? {
    let tokenizerJSON = directory.appendingPathComponent("tokenizer.json")
    if FileManager.default.fileExists(atPath: tokenizerJSON.path) {
      let data = try await LanguageModelConfigurationFromHub(modelFolder: directory).tokenizerData
      let tokens = data.addedTokens.array(or: []).compactMap { token -> (text: String, id: Int, special: Bool)? in
        guard let text = token.content.string(), let id = token.id.integer() else { return nil }
        return (text, id, token.special.boolean() ?? false)
      }
      let spellings = ControlTokenSpellings(tokens: tokens)
      return spellings.isEmpty ? nil : spellings
    }
    guard let config = HubModelFiles.json(directory.appendingPathComponent("tokenizer_config.json")),
      let decoder = config["added_tokens_decoder"] as? [String: [String: Any]] else { return nil }
    let tokens: [(text: String, id: Int, special: Bool)] = decoder.compactMap { key, entry in
      guard let id = Int(key), let text = entry["content"] as? String else { return nil }
      return (text, id, entry["special"] as? Bool ?? false)
    }
    let spellings = ControlTokenSpellings(tokens: tokens)
    return spellings.isEmpty ? nil : spellings
  }

  private static func emptySentenceBoundary(directory: URL, modelType: String?) async throws -> [Int]? {
    guard modelType == "bert" else { return nil }
    let files = LanguageModelConfigurationFromHub(modelFolder: directory)
    guard let config = try await files.tokenizerConfig,
      config.tokenizerClass.string() == "XLMRobertaTokenizer" else { return nil }
    return try NativeXLMRobertaSentenceTokenizer.emptyBoundary(config, data: try await files.tokenizerData)
  }

  /// The checkpoint's tokenizer, with a known conversion repair applied in memory when one matches
  /// (specs/orvlet-engine-harmony-and-tokenizer-repairs.md, section 3).
  static func upstream(directory: URL, modelType: String?) async throws -> any Tokenizers.Tokenizer {
    let tokenizerJSON = directory.appendingPathComponent("tokenizer.json")
    let sentencePieceModel = directory.appendingPathComponent("tokenizer.model")
    if !FileManager.default.fileExists(atPath: tokenizerJSON.path),
      FileManager.default.fileExists(atPath: sentencePieceModel.path) {
      return try NativeSentencePieceBPETokenizer(directory: directory)
    }
    if NativeDreamByteBPETokenizer.isEligible(directory: directory) {
      return try NativeDreamByteBPETokenizer(directory: directory)
    }
    let files = LanguageModelConfigurationFromHub(modelFolder: directory)
    if modelType == "mpnet" {
      guard let config = try await files.tokenizerConfig else { throw Tokenizers.TokenizerError.missingConfig }
      let data = try await files.tokenizerData
      let selected = try mpnetConfiguration(config, data: data)
      return try PreTrainedTokenizer(tokenizerConfig: selected, tokenizerData: mpnetTokenizerData(data))
    }
    if let config = try await files.tokenizerConfig,
      config.tokenizerClass.string() == "PreTrainedTokenizerFast" {
      let data = try await files.tokenizerData
      if data.model.type.string() == "Unigram" {
        try validateGenericUnigram(data)
        return try PreTrainedTokenizer(tokenizerConfig: genericUnigramConfiguration(config), tokenizerData: data)
      }
    }
    if let config = try await files.tokenizerConfig,
      ["GPTNeoXTokenizer", "GPTNeoXTokenizerFast"].contains(config.tokenizerClass.string() ?? "") {
      let data = try await files.tokenizerData
      return try PreTrainedTokenizer(tokenizerConfig: gptNeoXConfiguration(config, data: data), tokenizerData: data)
    }
    guard TokenizerRepairs.mayNeedRepair(modelType: modelType) else { return try await AutoTokenizer.from(modelFolder: directory) }
    // The steps of `AutoTokenizer.from(modelFolder:)`, with the repair check between them.
    guard let tokenizerConfig = try await files.tokenizerConfig else { throw Tokenizers.TokenizerError.missingConfig }
    let (tokenizerData, applied) = TokenizerRepairs.repair(tokenizerData: try await files.tokenizerData, modelType: modelType)
    if !applied.isEmpty {
      try? FileHandle.standardError.write(contentsOf: Data("[orvlet-engine] tokenizer repair: \(applied.map(\.rawValue).joined(separator: ", "))\n".utf8))
    }
    return try PreTrainedTokenizer(tokenizerConfig: tokenizerConfig, tokenizerData: tokenizerData)
  }

  /// MPNet uses the public WordPiece model with its original special-token postprocessor.
  static func mpnetConfiguration(_ config: Config, data: Config, vocabulary: Int? = nil) throws -> Config {
    func invalid() -> CoreFailure { .init(code: "invalid_input", message: "This MPNet tokenizer needs a native graph adapter. Choose its complete reviewed WordPiece tokenizer.") }
    guard config.dictionary()?["auto_map"] == nil,
      config.tokenizerClass.string() == nil || ["MPNetTokenizer", "MPNetTokenizerFast", "MpnetTokenizer"].contains(config.tokenizerClass.string() ?? ""),
      data.model.type.string() == "WordPiece", data.model.unkToken.string() == "[UNK]",
      data.model.continuingSubwordPrefix.string() == "##", data.model.maxInputCharsPerWord.integer() == 100,
      let words = data.model.vocab.dictionary(), (4...262_144).contains(words.count),
      vocabulary == nil || vocabulary == words.count,
      data.normalizer.type.string() == "BertNormalizer", data.normalizer.cleanText.boolean() == true,
      data.normalizer.handleChineseChars.boolean() == true, data.normalizer.lowercase.boolean() == true,
      data.normalizer.stripAccents.isNull() || data.normalizer.stripAccents.boolean() == true,
      data.preTokenizer.type.string() == "BertPreTokenizer", data.decoder.type.string() == "WordPiece",
      data.decoder.prefix.string() == "##" else { throw invalid() }
    var ids = Set<Int>()
    for value in words.values {
      guard let id = value.integer(), (0..<words.count).contains(id), ids.insert(id).inserted else { throw invalid() }
    }
    guard words["<s>"]?.integer() == 0, words["<pad>"]?.integer() == 1,
      words["</s>"]?.integer() == 2, words["<unk>"]?.integer() == 3,
      words["[UNK]"]?.integer() != nil else { throw invalid() }
    if data.postProcessor.type.string() == "RobertaProcessing" {
      guard let cls = data.postProcessor.cls.array(), let sep = data.postProcessor.sep.array(),
        cls.count == 2, sep.count == 2, cls[0].string() == "<s>", cls[1].integer() == 0,
        sep[0].string() == "</s>", sep[1].integer() == 2,
        data.postProcessor.addPrefixSpace.boolean() == false else { throw invalid() }
    } else {
      guard data.postProcessor.type.string() == "TemplateProcessing",
        let single = data.postProcessor.single.array(), let pair = data.postProcessor.pair.array(),
        single.count == 3, single[0].SpecialToken.id.string() == "<s>", single[1].Sequence.id.string() == "A",
        single[2].SpecialToken.id.string() == "</s>", pair.count == 6,
        pair[0].SpecialToken.id.string() == "<s>", pair[1].Sequence.id.string() == "A",
        pair[2].SpecialToken.id.string() == "</s>", pair[3].SpecialToken.id.string() == "</s>",
        pair[4].Sequence.id.string() == "B", pair[5].SpecialToken.id.string() == "</s>" else { throw invalid() }
      for (token, id) in [("<s>", 0), ("</s>", 2)] {
        guard let entry = data.postProcessor.specialTokens.dictionary()?[BinaryDistinctString(token)], entry.id.string() == token,
          entry.ids.array()?.compactMap({ $0.integer() }) == [id],
          entry.tokens.array()?.compactMap({ $0.string() }) == [token] else { throw invalid() }
      }
    }
    for token in data.addedTokens.array(or: []) {
      guard let content = token.content.string(), let id = token.id.integer(),
        (0..<words.count).contains(id), words[BinaryDistinctString(content)]?.integer() == id else { throw invalid() }
    }
    var selected = config.dictionary() ?? [:]
    selected["tokenizer_class"] = Config("BertTokenizer")
    return Config(selected)
  }

  /// The admitted MPNet markers expressed with the public processor that honors plain-token encoding.
  static func mpnetTokenizerData(_ data: Config) -> Config {
    guard data.postProcessor.type.string() == "RobertaProcessing" else { return data }
    let marker: (String) -> [String: Any] = { ["SpecialToken": ["id": $0, "type_id": 0]] }
    let sequence: (String) -> [String: Any] = { ["Sequence": ["id": $0, "type_id": 0]] }
    var graph = data.dictionary() ?? [:]
    graph["post_processor"] = Config([
      "type": "TemplateProcessing",
      "single": [marker("<s>"), sequence("A"), marker("</s>")],
      "pair": [marker("<s>"), sequence("A"), marker("</s>"), marker("</s>"), sequence("B"), marker("</s>")],
      "special_tokens": ["<s>": ["id": "<s>", "ids": [0], "tokens": ["<s>"]],
        "</s>": ["id": "</s>", "ids": [2], "tokens": ["</s>"]]],
    ] as [NSString: Any])
    return Config(graph)
  }

  /// A GPT-NeoX tokenizer (OLMoE, OLMo) is a plain byte-level BPE; select the library's registered
  /// byte-level BPE implementation (GPT-2's) in memory, without changing the checkpoint files
  /// (specs/orvlet-engine-harmony-and-tokenizer-repairs.md, section 3). Any other shape is refused.
  static func gptNeoXConfiguration(_ config: Config, data: Config) throws -> Config {
    func absentOrNull(_ value: Config) -> Bool { value.isNull() || value.string() == nil && value.dictionary() == nil }
    guard config.dictionary()?["auto_map"] == nil, data.model.type.string() == "BPE",
      data.model.byteFallback.boolean() != true,
      absentOrNull(data.model.continuingSubwordPrefix), absentOrNull(data.model.endOfWordSuffix),
      data.preTokenizer.type.string() == "ByteLevel", data.decoder.type.string() == "ByteLevel",
      data.model.vocab.dictionary()?.isEmpty == false
    else {
      throw CoreFailure(code: "invalid_input",
        message: "This GPT-NeoX tokenizer is not a plain byte-level BPE; it needs its own native adapter.")
    }
    var values = config.dictionary() ?? [:]
    values["tokenizer_class"] = Config("GPT2Tokenizer")
    return Config(values)
  }

  /// Select the registered public Unigram implementation without changing the checkpoint files.
  static func genericUnigramConfiguration(_ config: Config) throws -> Config {
    guard config.dictionary()?["auto_map"] == nil else {
      throw CoreFailure(code: "invalid_input", message: "Custom-code Unigram tokenizers require their own native adapter.")
    }
    var values = config.dictionary() ?? [:]
    values["tokenizer_class"] = Config("XLMRobertaTokenizer")
    return Config(values)
  }

  /// Bound the reviewed generic graph before public tokenizer constructors can assume its shape.
  static func validateGenericUnigram(_ data: Config) throws {
    func invalid() -> CoreFailure {
      .init(code: "invalid_input", message: "This generic Unigram tokenizer needs a native graph adapter. Choose a complete reviewed sentence encoder tokenizer.")
    }
    guard let vocabulary = data.model.vocab.array(), (2...262_144).contains(vocabulary.count),
      let unknown = data.model.unkId.integer(), vocabulary.indices.contains(unknown),
      data.normalizer.type.string() == "Precompiled",
      let map = data.normalizer.precompiledCharsmap.string(), Data(base64Encoded: map) != nil,
      data.preTokenizer.type.string() == "Sequence", let stages = data.preTokenizer.pretokenizers.array(),
      stages.count == 2, stages[0].type.string() == "WhitespaceSplit", stages[1].type.string() == "Metaspace",
      data.decoder.type.string() == "Metaspace", data.postProcessor.type.string() == "TemplateProcessing",
      let single = data.postProcessor.single.array(), let pair = data.postProcessor.pair.array(),
      !single.isEmpty, !pair.isEmpty else { throw invalid() }
    var names = Set<BinaryDistinctString>()
    for entry in vocabulary {
      guard let tuple = entry.array(), tuple.count == 2, let name = tuple[0].string(),
        let score = tuple[1].floating() ?? tuple[1].integer().map(Float.init), score.isFinite,
        names.insert(BinaryDistinctString(name)).inserted else { throw invalid() }
    }
    for (items, allowed) in [(single, ["A"]), (pair, ["A", "B"])] {
      for item in items {
        guard item.SpecialToken.id.string() != nil || allowed.contains(item.Sequence.id.string() ?? "") else { throw invalid() }
      }
    }
  }

  static func modelType(in directory: URL) -> String? {
    guard let data = try? Data(contentsOf: directory.appendingPathComponent("config.json")),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    return object["model_type"] as? String
  }
}
struct NativeMLXTokenizer: MLXLMCommon.Tokenizer {
  let upstream: any Tokenizers.Tokenizer
  var templates: EngineChatTemplateSources? = nil
  var isolatedDirectory: URL? = nil
  /// Render chats as Harmony conversations (gpt-oss; specs/orvlet-engine-harmony-and-tokenizer-repairs.md).
  var harmony = false
  /// Render chats with the DeepSeek-V4.1 encoder (row 2462).
  var deepseekV41 = false
  /// Only an admitted original sentence graph can omit Metaspace content for empty text.
  var emptySentenceBoundary: [Int]? = nil
  /// Control-token spellings for the injection guard (row 1694); nil disables it.
  var controlSpellings: ControlTokenSpellings? = nil
  /// The installed template, when it needs `TemplateCompatibility.normalize` before the pinned Jinja can run it.
  var installedTemplate: String? = nil
  /// Installed template sources (`default` / `tool_use`) for document-ordered tool rendering (row 2987).
  var installedTemplateSources = EngineChatTemplateSources()
  /// Special-token Jinja context attributes read from `tokenizer_config.json`.
  var specialTokenContext: [String: Jinja.Value] = [:]

  private static let compiledTemplateCache = OrderedJinjaTemplateCache()
  func encode(text: String, addSpecialTokens: Bool) -> [Int] {
    if text.isEmpty, let emptySentenceBoundary {
      return addSpecialTokens ? emptySentenceBoundary : []
    }
    return upstream.encode(text: text, addSpecialTokens: addSpecialTokens)
  }
  func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String {
    upstream.decode(tokens: tokenIds, skipSpecialTokens: skipSpecialTokens)
  }
  func convertTokenToId(_ token: String) -> Int? { upstream.convertTokenToId(token) }
  func convertIdToToken(_ id: Int) -> String? { upstream.convertIdToToken(id) }
  var bosToken: String? { upstream.bosToken }
  var eosToken: String? { upstream.eosToken }
  var unknownToken: String? { upstream.unknownToken }
  func applyChatTemplate(
    messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?
  ) throws -> [Int] {
    if harmony {
      let effort = (additionalContext?[HarmonyPrompt.effortKey] as? String).flatMap { HarmonyPrompt.Effort(rawValue: $0) } ?? .medium
      let date = additionalContext?[HarmonyPrompt.dateKey] as? String ?? HarmonyPrompt.conversationDate()
      let segments = HarmonyPrompt.render(messages: messages, tools: tools, effort: effort, date: date)
      // Harmony text segments are content or plain header text: never control tokens (row 1694).
      return try HarmonyPrompt.tokens(of: segments, specialID: { upstream.convertTokenToId($0.rawValue) },
        encode: { text in ordinaryTokens(text) })
    }
    if deepseekV41 {
      let text = try DeepSeekV41Chat.render(messages: messages, tools: tools, additionalContext: additionalContext,
        addedSpellings: controlSpellings?.added ?? [])
      return upstream.encode(text: text, addSpecialTokens: false)
    }
    guard let controlSpellings else {
      return try onyxAnswerPrefill(renderTemplate(messages: messages, tools: tools, additionalContext: additionalContext),
        additionalContext)
    }
    let (tokens, outcome) = try ControlTokenGuard.encode(messages: messages, tools: tools, spellings: controlSpellings,
      ordinary: ordinaryTokens) { messages, tools in
      try renderTemplate(messages: messages, tools: tools, additionalContext: additionalContext)
    }
    ControlTokenGuard.report(outcome, model: isolatedDirectory?.lastPathComponent ?? "an MLX model")
    return try onyxAnswerPrefill(tokens, additionalContext)
  }

  /// The rendered prompt, opening Muse Glimmer's answer frame when `NativeChatInput` asked for it
  /// (specs/meta-open-models.md, "Muse Glimmer").
  private func onyxAnswerPrefill(_ tokens: [Int], _ additionalContext: [String: any Sendable]?) throws -> [Int] {
    guard additionalContext?[OnyxPrompt.answerPrefillKey] as? Bool == true else { return tokens }
    guard let header = OnyxPrompt.answerHeaderTokens(encode: { upstream.encode(text: $0, addSpecialTokens: false) },
      tokenID: { upstream.convertTokenToId($0) }) else {
      throw CoreFailure(code: "invalid_input", message: "This Muse Glimmer tokenizer has no <|message|> token.")
    }
    return tokens + header
  }

  /// `text` as ordinary tokens: added-token spellings in it do not become their tokens (row 1694).
  func ordinaryTokens(_ text: String) -> [Int] {
    guard let controlSpellings, controlSpellings.added.contains(where: { text.contains($0) }) else {
      return upstream.encode(text: text, addSpecialTokens: false)
    }
    return ControlTokenGuard.ordinary(text, added: controlSpellings.added) { upstream.encode(text: $0, addSpecialTokens: false) }
  }

  private func renderTemplate(messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?) throws -> [Int] {
    do {
      if let isolatedDirectory, let templates {
        return try ChatTemplateValidation.tokenizeIsolated(directory: isolatedDirectory, sources: templates,
          messages: messages, tools: tools, additionalContext: additionalContext)
      }
      // Preserve document key order inside `tools` when rendering templates via `tojson` (row 2987),
      // and run templates that use `tojson(sort_keys=..., separators=...)` (such as Inkling-2-Mini)
      // through the custom Jinja environment that implements those kwargs natively.
      // Leaf string values still come from `tools` so `ControlTokenGuard` sentinel substitutions stay intact.
      let hasTools = tools?.isEmpty == false
      if let source = templates?.source(hasTools: hasTools) ?? installedTemplate ?? installedTemplateSources.source(hasTools: hasTools),
        hasTools || TemplateCompatibility.needsExtendedTojson(source) {
        return try renderWithCompiledTemplate(
          source: TemplateCompatibility.normalizeForCompiledEnvironment(source),
          messages: messages,
          tools: hasTools ? tools : nil,
          additionalContext: additionalContext
        )
      }
      if let source = templates?.source(hasTools: hasTools) ?? installedTemplate {
        return try upstream.applyChatTemplate(messages: messages, chatTemplate: .literal(TemplateCompatibility.normalize(source)),
          addGenerationPrompt: true, truncation: false, maxLength: nil, tools: tools,
          additionalContext: additionalContext)
      }
      return try upstream.applyChatTemplate(
        messages: messages, tools: tools, additionalContext: additionalContext)
    } catch Tokenizers.TokenizerError.missingChatTemplate {
      throw MLXLMCommon.TokenizerError.missingChatTemplate
    }
  }

  private func renderWithCompiledTemplate(
    source: String,
    messages: [[String: any Sendable]],
    tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?
  ) throws -> [Int] {
    let compiled = try Self.compiledTemplateCache.template(for: source)
    var context: [String: Jinja.Value] = [
      "messages": try .array(messages.map { try Jinja.Value(any: $0) }),
      "add_generation_prompt": .boolean(true),
    ]
    if let tools, !tools.isEmpty {
      context["tools"] = try Self.orderedToolsValue(tools, parameterGuides: NativeChatInput.orderedToolSchemas)
    }
    if let additionalContext {
      for (key, value) in additionalContext {
        context[key] = try Jinja.Value(any: value)
      }
    }
    for (key, value) in specialTokenContext {
      context[key] = value
    }
    let rendered = try compiled.render(context, environment: TemplateCompatibility.makeEnvironment())
    return upstream.encode(text: rendered, addSpecialTokens: false)
  }

  static func orderedToolsValue(
    _ tools: [[String: any Sendable]],
    parameterGuides: [ChatTemplateJSON]?
  ) throws -> Jinja.Value {
    let guidesMatch = parameterGuides?.count == tools.count
    var renderedTools: [Jinja.Value] = []
    renderedTools.reserveCapacity(tools.count)
    for (index, tool) in tools.enumerated() {
      let paramGuide = guidesMatch ? parameterGuides?[index] : nil
      var toolObject = OrderedDictionary<ObjectKey, Jinja.Value>()
      for key in orderedKeys(of: tool, preferred: ["type", "function"]) {
        guard let rawValue = tool[key] else { continue }
        if key == "function", let fnDict = rawValue as? [String: any Sendable] {
          var fnObject = OrderedDictionary<ObjectKey, Jinja.Value>()
          for fnKey in orderedKeys(of: fnDict, preferred: ["name", "description", "parameters"]) {
            guard let fnValue = fnDict[fnKey] else { continue }
            if fnKey == "parameters" {
              fnObject[.string(fnKey)] = try orderedJinjaValue(from: fnValue, guide: paramGuide)
            } else {
              fnObject[.string(fnKey)] = try Jinja.Value(any: fnValue)
            }
          }
          toolObject[.string(key)] = .object(fnObject)
        } else {
          toolObject[.string(key)] = try orderedJinjaValue(from: rawValue, guide: nil)
        }
      }
      renderedTools.append(.object(toolObject))
    }
    return .array(renderedTools)
  }

  private static let canonicalSchemaKeyOrder = [
    "type", "title", "description", "properties", "required",
    "items", "enum", "const", "default", "additionalProperties",
  ]

  private static func orderedKeys<V>(of dictionary: [String: V], preferred: [String]) -> [String] {
    var keys: [String] = []
    keys.reserveCapacity(dictionary.count)
    var seen = Set<String>()
    for key in preferred where dictionary[key] != nil {
      keys.append(key)
      seen.insert(key)
    }
    for key in dictionary.keys.sorted() where !seen.contains(key) {
      keys.append(key)
    }
    return keys
  }

  private static func orderedJinjaValue(from raw: Any, guide: ChatTemplateJSON?) throws -> Jinja.Value {
    if let dict = raw as? [String: any Sendable] {
      return try orderedJinjaObject(dict, guide: guide)
    }
    if let dict = raw as? [String: Any] {
      return try orderedJinjaObject(dict, guide: guide)
    }
    if let array = raw as? [any Sendable] {
      let guideItems: [ChatTemplateJSON]? = if case .array(let items) = guide { items } else { nil }
      return try .array(array.enumerated().map { index, item in
        let itemGuide = guideItems.flatMap { $0.indices.contains(index) ? $0[index] : nil }
        return try orderedJinjaValue(from: item, guide: itemGuide)
      })
    }
    if let array = raw as? [Any] {
      let guideItems: [ChatTemplateJSON]? = if case .array(let items) = guide { items } else { nil }
      return try .array(array.enumerated().map { index, item in
        let itemGuide = guideItems.flatMap { $0.indices.contains(index) ? $0[index] : nil }
        return try orderedJinjaValue(from: item, guide: itemGuide)
      })
    }
    return try Jinja.Value(any: raw)
  }

  private static func orderedJinjaObject<V>(_ dict: [String: V], guide: ChatTemplateJSON?) throws -> Jinja.Value {
    var object = OrderedDictionary<ObjectKey, Jinja.Value>(minimumCapacity: dict.count)
    if case .object(let guidePairs) = guide {
      var seen = Set<String>()
      for (key, childGuide) in guidePairs {
        guard let value = dict[key], seen.insert(key).inserted else { continue }
        object[.string(key)] = try orderedJinjaValue(from: value, guide: childGuide)
      }
      for key in dict.keys.sorted() where !seen.contains(key) {
        if let value = dict[key] {
          object[.string(key)] = try orderedJinjaValue(from: value, guide: nil)
        }
      }
      return .object(object)
    }
    for key in orderedKeys(of: dict, preferred: canonicalSchemaKeyOrder) {
      if let value = dict[key] {
        object[.string(key)] = try orderedJinjaValue(from: value, guide: nil)
      }
    }
    return .object(object)
  }
}

private final class OrderedJinjaTemplateCache: @unchecked Sendable {
  private let lock = NSLock()
  private var cache: [String: Template] = [:]

  func template(for source: String) throws -> Template {
    lock.lock()
    if let cached = cache[source] {
      lock.unlock()
      return cached
    }
    lock.unlock()
    let compiled = try Template(source, with: .init(lstripBlocks: true, trimBlocks: true))
    lock.lock()
    defer { lock.unlock() }
    if let cached = cache[source] { return cached }
    if cache.count >= 32 { cache.removeAll(keepingCapacity: true) }
    cache[source] = compiled
    return compiled
  }
}

/// Normalizes published Hugging Face Jinja templates for the pinned `swift-jinja` runtime:
/// 1. `tojson(sort_keys=..., separators=...)`: `swift-jinja`'s built-in `tojson` accepts `indent`
///    and `ensure_ascii` only (Spark-X2.6, Thinking Machines Inkling-2-Mini). `makeEnvironment()`
///    installs a Hugging Face / Python `json.dumps`-compatible `tojson` filter honoring `indent`,
///    `ensure_ascii`, `sort_keys`, and `separators` directly on `Jinja.JSON.dumps`; `normalize(_:)`
///    also strips `sort_keys`/`separators` kwargs for fallback paths that run through upstream
///    `swift-transformers` without a custom `Environment`.
/// 2. Single-argument Python literal `'<prefix{}suffix>'.format(expr)` (and double-quoted equivalents):
///    `swift-jinja` does not implement Python `str.format`, which `nace-ai/Hy4-flash-MLX-3.1bit`'s
///    `chat_template.jinja` uses to build special-token markers (`'<｜hy_start{}｜>'.format(HYTK)`).
enum TemplateCompatibility {
  private static let tojsonCallPattern = try! NSRegularExpression(
    pattern: #"tojson\(\s*([^()]*?(?:\([^()]*\)[^()]*?)*)\)"#)
  private static let singleQuoteFormatPattern = try! NSRegularExpression(
    pattern: #"'([^'{}]*)\{\}([^'{}]*)'\.format\(([^()]+)\)"#)
  private static let doubleQuoteFormatPattern = try! NSRegularExpression(
    pattern: #""([^"{}]*)\{\}([^"{}]*)"\.format\(([^()]+)\)"#)

  /// Returns a fresh `Jinja.Environment` whose `tojson` filter honors Python/Hugging Face
  /// `indent`, `ensure_ascii`, `sort_keys`, and `separators` keyword arguments.
  static func makeEnvironment() -> Jinja.Environment {
    let env = Jinja.Environment()
    env["tojson"] = .function(Self.tojsonFilter)
    return env
  }

  /// Hugging Face / Jinja2 `tojson` filter supporting `indent`, `ensure_ascii`, `sort_keys`, and `separators`.
  @Sendable static func tojsonFilter(
    _ args: [Jinja.Value],
    kwargs: [String: Jinja.Value] = [:],
    env: Jinja.Environment
  ) throws -> Jinja.Value {
    guard let value = args.first else { return .string("null") }
    let positional = Array(args.dropFirst())
    if positional.count > 1 {
      throw JinjaError.runtime("tojson accepts at most 1 positional argument (indent), got \(positional.count)")
    }
    var resolved: [String: Jinja.Value] = [:]
    if let firstPositional = positional.first {
      resolved["indent"] = firstPositional
    }
    let allowed: Set<String> = ["indent", "ensure_ascii", "sort_keys", "separators"]
    for (key, val) in kwargs {
      guard allowed.contains(key) else {
        throw JinjaError.runtime("tojson got an unexpected keyword argument '\(key)'")
      }
      if resolved[key] != nil {
        throw JinjaError.runtime("tojson got multiple values for argument '\(key)'")
      }
      resolved[key] = val
    }

    let policies = env.policies
    var options = policies.jsonDumpsOptions
    switch resolved["indent"] {
    case .int(let count):
      options.indent = count
    case .null, .undefined, nil:
      break
    default:
      throw JinjaError.runtime("tojson indent must be an integer or none")
    }
    if let ensureASCII = resolved["ensure_ascii"], ensureASCII != .null, ensureASCII != .undefined {
      options.ensureASCII = ensureASCII.isTruthy
    }
    if let sortKeys = resolved["sort_keys"], sortKeys != .null, sortKeys != .undefined {
      options.sortKeys = sortKeys.isTruthy
    }
    if let separators = resolved["separators"], separators != .null, separators != .undefined {
      guard case let .array(items) = separators, items.count == 2,
        case let .string(itemSeparator) = items[0],
        case let .string(keySeparator) = items[1]
      else {
        throw JinjaError.runtime("tojson separators must be a 2-tuple of strings")
      }
      options.separators = (item: itemSeparator, key: keySeparator)
    }

    return .string(try policies.jsonSerializer.dumps(value, options: options))
  }

  /// True when the template calls `tojson(...)` with `sort_keys` or `separators`.
  static func needsExtendedTojson(_ source: String) -> Bool {
    source.contains("tojson(") && (source.contains("sort_keys") || source.contains("separators"))
  }

  static func needsNormalization(_ source: String) -> Bool {
    needsExtendedTojson(source) || source.contains(".format(")
  }

  /// Normalization for templates rendered through `makeEnvironment()` (keeps `tojson` kwargs intact
  /// so `sort_keys` and `separators` execute faithfully).
  static func normalizeForCompiledEnvironment(_ source: String) -> String {
    guard source.contains(".format(") else { return source }
    var out = source
    out = singleQuoteFormatPattern.stringByReplacingMatches(
      in: out, range: NSRange(out.startIndex..., in: out), withTemplate: "('$1' ~ ($3) ~ '$2')")
    out = doubleQuoteFormatPattern.stringByReplacingMatches(
      in: out, range: NSRange(out.startIndex..., in: out), withTemplate: "(\"$1\" ~ ($3) ~ \"$2\")")
    return out
  }

  /// Normalization for upstream `swift-transformers` fallback rendering where `tojson` only accepts
  /// `indent` and `ensure_ascii`.
  static func normalize(_ source: String) -> String {
    guard needsNormalization(source) else { return source }
    var out = normalizeForCompiledEnvironment(source)
    if needsExtendedTojson(out) {
      out = stripExtendedTojsonArguments(in: out)
    }
    return out
  }

  private static func stripExtendedTojsonArguments(in source: String) -> String {
    let ns = source as NSString
    let matches = tojsonCallPattern.matches(in: source, range: NSRange(location: 0, length: ns.length))
    guard !matches.isEmpty else { return source }
    var out = source
    for match in matches.reversed() {
      guard match.numberOfRanges >= 2,
        let fullRange = Range(match.range(at: 0), in: out),
        let argsRange = Range(match.range(at: 1), in: out)
      else { continue }
      let rawArgs = String(out[argsRange])
      guard rawArgs.contains("sort_keys") || rawArgs.contains("separators") else { continue }
      let kept = splitTopLevelArguments(rawArgs).filter { part in
        let trimmed = part.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let key = trimmed.split(separator: "=", maxSplits: 1).first?
          .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return key != "sort_keys" && key != "separators"
      }
      let replacement = kept.isEmpty ? "tojson" : "tojson(\(kept.joined(separator: ", ")))"
      out.replaceSubrange(fullRange, with: replacement)
    }
    return out
  }

  private static func splitTopLevelArguments(_ text: String) -> [String] {
    var parts: [String] = []
    var current = ""
    var depth = 0
    var quote: Character?
    var escaped = false
    for ch in text {
      if let activeQuote = quote {
        current.append(ch)
        if escaped {
          escaped = false
        } else if ch == "\\" {
          escaped = true
        } else if ch == activeQuote {
          quote = nil
        }
        continue
      }
      if ch == "'" || ch == "\"" {
        quote = ch
        current.append(ch)
      } else if ch == "(" || ch == "[" || ch == "{" {
        depth += 1
        current.append(ch)
      } else if ch == ")" || ch == "]" || ch == "}" {
        depth = max(0, depth - 1)
        current.append(ch)
      } else if ch == "," && depth == 0 {
        parts.append(current)
        current = ""
      } else {
        current.append(ch)
      }
    }
    if !current.isEmpty { parts.append(current) }
    return parts
  }
}

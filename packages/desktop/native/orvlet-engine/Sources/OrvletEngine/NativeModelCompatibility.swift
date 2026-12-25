// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: vision checkpoints load with MLXVLM (specs/orvlet-engine-vision.md);
// The earlier project's managed speech pairs are not recognized.

import Foundation
import MLXLLM
import MLXLMCommon

enum NativeModelLoader: String, Hashable, Sendable {
  case language, vision, gguf
}

/// Preserve checkpoint-specific chat conventions when loading a Hub snapshot
/// from disk. Its directory name is a revision hash, not the model's identity.
/// This identity is separate from the engine's unique ownership/cache key.
struct NativeModelLoadConfiguration: Sendable {
  let resolved: ResolvedModelConfiguration
  let requiresReasoning: Bool
  /// A gpt-oss model: Harmony prompts and output channels
  /// (specs/orvlet-engine-harmony-and-tokenizer-repairs.md).
  let harmony: Bool
  /// A DeepSeek-V4.1 or template-less DeepSeek-V4-Flash model rendered by `DeepSeekV41Encoding`
  /// (specs/orvlet-engine-deepseek-v41-dsml-tools-row-2462.md).
  let deepseekV41: Bool
  /// What the architecture rule merged, or nil when none applied
  /// (specs/orvlet-engine-architecture-model-patches.md, "Record").
  let architecturePatch: ArchitectureModelPatch?
  /// The checkpoint's `model_type` (or GGUF architecture); the Gemma 4 assistant pair gate reads it
  /// (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md).
  let family: String
  private let isDocumentRecognizer: Bool
  /// The installed chat template renders tool definitions (specs/orvlet-engine.md, `supports_tools`).
  let templateRendersTools: Bool
  // R1 and GLM-OCR use tool-blind templates, and a template that never mentions tools (Gemma 3)
  // would drop them. Preserve their chat/image behavior without advertising tools they cannot see.
  var supportsTools: Bool { supportsTools(templateRendersTools: templateRendersTools) }

  /// Tool support with a saved custom template in place of the installed one.
  func supportsTools(template binding: EngineChatTemplateBinding?) -> Bool {
    guard let binding else { return supportsTools }
    return Self.supportsTools(requiresReasoning: requiresReasoning, documentRecognizer: isDocumentRecognizer,
      harmony: harmony, deepseekV41: false,
      templateRendersTools: binding.sources.source(hasTools: true).map(Self.rendersTools) == true)
  }

  private func supportsTools(templateRendersTools: Bool) -> Bool {
    Self.supportsTools(requiresReasoning: requiresReasoning, documentRecognizer: isDocumentRecognizer,
      harmony: harmony, deepseekV41: deepseekV41, templateRendersTools: templateRendersTools)
  }

  /// The one rule the loaded runtime and the catalog listing share (specs/orvlet-engine.md,
  /// `supports_tools`). gpt-oss is rendered by the engine's own Harmony prompt, and DeepSeek-V4.1 /
  /// template-less DeepSeek-V4-Flash by `DeepSeekV41Encoding`, both of which write the tools.
  static func supportsTools(requiresReasoning: Bool, documentRecognizer: Bool, harmony: Bool,
    deepseekV41: Bool = false, templateRendersTools: Bool) -> Bool {
    !requiresReasoning && !documentRecognizer && (harmony || deepseekV41 || templateRendersTools)
  }

  /// Tool support of an MLX folder that is not loaded, decided as a load would decide it, without
  /// reading anything a load needs beyond its chat template.
  static func supportsTools(directory: URL, label: String, family: String) -> Bool {
    supportsTools(requiresReasoning: requiresReasoning(label: label, family: family, directory: directory),
      documentRecognizer: ["glm_ocr", "deepseekocr"].contains(family),
      harmony: HarmonyPrompt.applies(toolCallFormat: nil, modelType: family),
      deepseekV41: DeepSeekV41Chat.applies(directory: directory, modelType: family),
      templateRendersTools: installedTemplateSources(directory).source(hasTools: true).map(rendersTools) == true)
  }

  static func rendersTools(_ template: String) -> Bool {
    HubCatalog.templateCapabilities(template).contains("tools")
  }

  /// The chat template a model folder installs, in the order the template editor reads it
  /// (`EngineChatTemplateBase.read`): `chat_template.jinja`, `chat_template.json`, then
  /// `tokenizer_config.json` (a string or `default`/`tool_use` variants). A GGUF path has none here.
  static func installedTemplateSources(_ directory: URL) -> EngineChatTemplateSources {
    if let jinja = try? String(contentsOf: directory.appendingPathComponent("chat_template.jinja"), encoding: .utf8) {
      return .init(default: jinja)
    }
    if let source = HubModelFiles.json(directory.appendingPathComponent("chat_template.json"))?["chat_template"] as? String {
      return .init(default: source)
    }
    let config = HubModelFiles.json(directory.appendingPathComponent("tokenizer_config.json"))
    if let source = config?["chat_template"] as? String { return .init(default: source) }
    var sources = EngineChatTemplateSources()
    for item in config?["chat_template"] as? [[String: Any]] ?? [] {
      if item["name"] as? String == "default" { sources.default = item["template"] as? String }
      if item["name"] as? String == "tool_use" { sources.tool_use = item["template"] as? String }
    }
    return sources
  }

  /// A reasoning protocol whose thinking cannot be turned off (R1-style), as the load resolves it.
  static func requiresReasoning(label: String, family: String, directory: URL? = nil) -> Bool {
    // Muse Glimmer's reasoning is switchable through its answer frame (OnyxPrompt).
    // Flint always reasons yet is a tool-using agent model whose template renders tools and tool results
    // (specs/orvlet-engine-flint-chat-protocol-row-2038.md), so its reasoning does not rule tools out.
    // Mistral's [THINK] models (Magistral, Ministral 3 Reasoning) are tool-using models too
    // (specs/model-family-mistral-row2911.md).
    guard family != "muse_glimmer", family != "flint", mistralThinkProtocol(directory: directory, family: family) == nil,
      let reasoning = reasoningConfig(label: label, family: family, directory: directory) else { return false }
    switch reasoning.promptStrategy {
    case .alwaysOn, .none: return true
    case .templateFlag: return false
    }
  }

  /// Mistral's reasoning checkpoints write their thinking between the `[THINK]` and `[/THINK]` special tokens, which
  /// their installed chat template names (Magistral 2507 and later, Ministral 3 Reasoning). The model cannot be told
  /// to stop thinking, but it still calls tools. nil for every other checkpoint.
  static func mistralThinkProtocol(directory: URL?, family: String) -> ReasoningConfig? {
    guard let directory, TokenizerRepairs.mistralFamilies.contains(family.lowercased()) else { return nil }
    let sources = installedTemplateSources(directory)
    guard [sources.default, sources.tool_use].contains(where: { $0?.contains("[THINK]") == true }) else { return nil }
    return ReasoningConfig(startDelimiter: "[THINK]", endDelimiter: "[/THINK]", promptStrategy: .alwaysOn, isSpecialToken: true,
      implicitEndDelimiters: ["[TOOL_CALLS]"])
  }

  /// Phi-4-reasoning and Phi-4-reasoning-plus (row 2913): a `phi3` checkpoint whose system prompt asks for a Thought and a
  /// Solution section inside `<think> ... </think>`. The model writes the tags itself on every turn, and its tokenizer
  /// declares them as dedicated tokens, so it is an always-on reasoning protocol like the R1 distills.
  static func isPhiReasoning(directory: URL, family: String) -> Bool {
    guard family.lowercased() == "phi3",
      installedTemplateSources(directory).default?.contains("{Thought section} </think> {Solution section}") == true,
      let tokens = ArchitectureModelPatches.addedTokens(in: directory) else { return false }
    return tokens.contains("<think>") && tokens.contains("</think>")
  }

  /// The reasoning protocol of a Phi-4-reasoning checkpoint (row 2913); nil for every other checkpoint.
  static func phiReasoningProtocol(directory: URL?, family: String) -> ReasoningConfig? {
    guard let directory, isPhiReasoning(directory: directory, family: family) else { return nil }
    return ReasoningConfig(startDelimiter: "<think>", endDelimiter: "</think>", promptStrategy: .alwaysOn, isSpecialToken: true)
  }

  /// Command A / North-Mini-Code (`cohere2`, `cohere2_moe`) checkpoints whose chat template renders
  /// `<|START_THINKING|>...<|END_THINKING|>` gated by the `reasoning` boolean flag (row 2987).
  static func cohere2ReasoningProtocol(directory: URL?, family: String) -> ReasoningConfig? {
    let lower = family.lowercased()
    guard lower == "cohere2" || lower == "cohere2_moe", let directory else { return nil }
    let sources = installedTemplateSources(directory)
    let templates = [sources.default, sources.tool_use].compactMap { $0 }
    guard let template = templates.first(where: {
      $0.contains("<|START_THINKING|>") && $0.contains("<|END_THINKING|>")
    }) else { return nil }
    let hasReasoningFlag = template.contains("if reasoning") || template.contains("reasoning is")
    return ReasoningConfig(
      startDelimiter: "<|START_THINKING|>",
      endDelimiter: "<|END_THINKING|>",
      promptStrategy: hasReasoningFlag ? .templateFlag(key: "reasoning", defaultOn: true) : .alwaysOn,
      isSpecialToken: true,
      implicitEndDelimiters: ["<|START_ACTION|>", "<|START_TEXT|>"]
    )
  }

  static func isR1AlwaysOnThinkTemplate(_ template: String?) -> Bool {
    guard let template else { return false }
    guard !template.contains("enable_thinking"), !template.contains("reasoning_effort") else { return false }
    return template.contains("<｜Assistant｜><think>")
  }

  /// Nemotron 3.5 Lightning & Super-VL (`nemotron_h`, `nemotron_h_omni`, rows 2009/2148/2669):
  /// checkpoints whose chat template renders `<think>...</think>` gated by the `enable_thinking`
  /// boolean flag (default on) and XML `<tool_call>` blocks. Older Nemotron-H checkpoints using
  /// `/no_think` stay untouched.
  static func nemotronReasoningProtocol(directory: URL?, family: String) -> ReasoningConfig? {
    let lower = family.lowercased()
    guard lower == "nemotron_h" || lower == "nemotron_h_omni", let directory else { return nil }
    let sources = installedTemplateSources(directory)
    let templates = [sources.default, sources.tool_use].compactMap { $0 }
    guard templates.contains(where: {
      $0.contains("enable_thinking") && $0.contains("<think>") && $0.contains("</think>")
    }) else { return nil }
    return ReasoningConfig(
      startDelimiter: "<think>",
      endDelimiter: "</think>",
      promptStrategy: .templateFlag(key: "enable_thinking", defaultOn: true),
      isSpecialToken: true,
      implicitEndDelimiters: ["<tool_call>"]
    )
  }

  /// DeepSeek-R1-Distill derivatives (including DeepCoder-14B-Preview, row 2987) whose model name
  /// may not contain `"deepseek-r1"` or `"r1-distill"`, yet whose installed chat template
  /// unconditionally opens `<think>` in the generation prompt with no `enable_thinking` toggle.
  static func r1AlwaysOnThinkProtocol(directory: URL?) -> ReasoningConfig? {
    guard let directory else { return nil }
    let sources = installedTemplateSources(directory)
    guard isR1AlwaysOnThinkTemplate(sources.default) else { return nil }
    return .alwaysOnThinking
  }

  /// Nanbeige 4.3 (`llama`, row 2156): unlike Nanbeige 4.2 (`model_type: "nanbeige"`, `NanbeigeModel`),
  /// Nanbeige 4.3 ships as a dense `LlamaForCausalLM` (`model_type: "llama"`, `vocab_size: 166912`)
  /// while retaining Nanbeige's `<|im_start|>`/`<|im_end|>` chat template with `enable_thinking`-gated
  /// `<think>...</think>` tags and XML `<tool_call><function=...>` tool calls.
  static func isNanbeigeLlama(directory: URL?, label: String, family: String) -> Bool {
    guard family.lowercased() == "llama" else { return false }
    if let directory {
      let sources = installedTemplateSources(directory)
      let templates = [sources.default, sources.tool_use].compactMap { $0 }
      if !templates.isEmpty {
        return templates.contains(where: {
          $0.contains("enable_thinking") && $0.contains("<think>") && $0.contains("</think>")
            && $0.contains("<|im_start|>")
            && ($0.contains("<function=") || $0.contains("tool_call_format") || $0.contains("preserve_thinking"))
        })
      }
    }
    return label.lowercased().contains("nanbeige")
  }

  static func reasoningConfig(label: String, family: String, directory: URL? = nil) -> ReasoningConfig? {
    if let mistral = mistralThinkProtocol(directory: directory, family: family) { return mistral }
    if let phi = phiReasoningProtocol(directory: directory, family: family) { return phi }
    if let cohere2 = cohere2ReasoningProtocol(directory: directory, family: family) { return cohere2 }
    if let nemotron = nemotronReasoningProtocol(directory: directory, family: family) { return nemotron }
    // MiniCPM5 uses Llama tensors but its reviewed template has an explicit
    // enable_thinking flag. Do not impose this protocol on ordinary Llama.
    if label == "openbmb/MiniCPM5-2B", family == "llama" { return .thinkTagsWithEnableThinking }
    if isNanbeigeLlama(directory: directory, label: label, family: family) {
      return ReasoningConfig(
        startDelimiter: "<think>",
        endDelimiter: "</think>",
        promptStrategy: .templateFlag(key: "enable_thinking", defaultOn: true),
        isSpecialToken: true,
        implicitEndDelimiters: ["<tool_call>"]
      )
    }
    // Tencent Hunyuan v1 (row 2917): `enable_thinking` is a template flag (false appends an empty think block); the
    // model answers `<think>...</think><answer>...</answer>`, so the engine splits the reasoning span.
    if family.hasPrefix("hunyuan_v1") || NativeHy4FlashContract.isHy4FlashModelType(family) { return .thinkTagsWithEnableThinking }
    if family == "glm4v" || family == "glm4v_moe" { return .thinkTagsWithEnableThinking }
    if NativeBailingConfiguration.supportedModelTypes.contains(family.lowercased()) {
      return .thinkTagsWithEnableThinking
    }
    if family.lowercased() == "laguna" { return LagunaChatConventions.reasoningConfig }
    // DeepSeek-V4.1 and template-less DeepSeek-V4-Flash toggle <think>...</think> via enable_thinking (row 2462).
    if let directory, DeepSeekV41Chat.applies(directory: directory, modelType: family) {
      return .thinkTagsWithEnableThinking
    }
    if directory == nil, DeepSeekV41Chat.applies(modelType: family, hasInstalledTemplate: true) {
      return .thinkTagsWithEnableThinking
    }
    if let resolved = ChatConventionsRegistry.shared.reasoningConfig(modelId: label, modelType: family) {
      return resolved
    }
    return r1AlwaysOnThinkProtocol(directory: directory)
  }

  init(directory: URL, label: String, family: String) {
    self.family = family
    isDocumentRecognizer = ["glm_ocr", "deepseekocr"].contains(family)
    templateRendersTools = Self.installedTemplateSources(directory).source(hasTools: true).map(Self.rendersTools) == true
    harmony = HarmonyPrompt.applies(toolCallFormat: nil, modelType: family)
    deepseekV41 = DeepSeekV41Chat.applies(directory: directory, modelType: family)
    var resolved = ResolvedModelConfiguration(directory: directory)
    resolved.name = label
    // Local directories bypass MLX's named model-registry configurations; retain the
    // pinned architecture-specific conversation end markers on the actual load config.
    architecturePatch = ArchitectureModelPatches.apply(to: &resolved, modelType: family,
      singleTokens: ArchitectureModelPatches.endOfTurnCandidates[family.lowercased()] == nil
        ? nil : ArchitectureModelPatches.addedTokens(in: directory))
    if Self.isNanbeigeLlama(directory: directory, label: label, family: family) {
      resolved.toolCallFormat = .xmlFunction
    }
    resolved.reasoningConfig = Self.reasoningConfig(label: label, family: family, directory: directory)
    requiresReasoning = Self.requiresReasoning(label: label, family: family, directory: directory)
    self.resolved = resolved
  }
}

/// A cheap metadata preflight, not an inference receipt. The loader repeats the
/// decision and validates all artifacts before reserving memory or replacing a model.
struct NativeModelReadiness: Hashable, Sendable {
  let loader: NativeModelLoader?
  let reason: String
  var embeddingCandidate = false
  var speechCandidate = false
  /// An embedding, scoring, classification or draft checkpoint: not a model
  /// that can hold a conversation, so not a chat choice even greyed out.
  var notForChat = false
  /// The checkpoint's `model_type` when no native runtime implements that family, so a load is
  /// refused naming it (specs/orvlet-engine.md, "Models on this Mac").
  var unimplementedFamily: String? = nil
  var canLoad: Bool { loader != nil }
  /// Whether this could be a chat model, loadable here or not.
  var canChat: Bool { !notForChat && !embeddingCandidate && !speechCandidate }

  static func inspect(_ directory: URL) async -> Self {
    if let decoder = await NativeDecoderEmbeddingSelection.readiness(directory) { return decoder }
    if let task = try? await NativeDecoderEmbeddingSelection.json(directory, "config_sentence_transformers.json") as? [String: Any],
      task["model_type"] as? String == "CrossEncoder" {
      return .init(loader: nil, reason: "Cross encoder reranker; select its task-specific native adapter.", notForChat: true)
    }
    if let modules = try? await NativeDecoderEmbeddingSelection.json(directory, "modules.json") as? [[String: Any]],
      modules.contains(where: { ($0["type"] as? String)?.hasSuffix(".LogitScore") == true }) {
      return .init(loader: nil, reason: "Logit scoring reranker; select its task-specific native adapter.", notForChat: true)
    }
    if let clip = NativeCLIPEmbeddingSelection.readiness(directory) { return clip }
    if let modules = try? await NativeDecoderEmbeddingSelection.json(directory, "modules.json") as? [[String: Any]],
      let config = try? await NativeDecoderEmbeddingSelection.json(directory, "config.json") as? [String: Any],
      let family = config["model_type"] as? String, !NativeEmbeddingSelection.families.contains(family),
      modules.contains(where: {
        guard let type = $0["type"] as? String else { return false }
        return type == "sentence_transformers.models.Pooling"
          || type == "sentence_transformers.sentence_transformer.modules.pooling.Pooling"
      }) {
      return .init(loader: nil, reason: "Sentence encoder; its declared task requires a compatible native embedding adapter.", notForChat: true)
    }
    if directory.pathExtension.lowercased() == "gguf" || directory.lastPathComponent.hasPrefix("sha256-") {
      do {
        let metadata = try GGUFModelMetadata.inspect(directory)
        return .init(loader: .gguf, reason: "llama.cpp Metal text model (\(metadata.architecture)). Tool support is checked against the embedded template when loading.")
      } catch {
        // Encoder-only GGUFs with sentence pooling serve embeddings (specs/orvlet-engine-runtime-parity.md).
        if (error as? CoreFailure)?.code == GGUFModelMetadata.notAChatModel, let encoder = GGUFEncoderInfo.readiness(directory) {
          return encoder
        }
        return .init(loader: nil, reason: error.localizedDescription,
          notForChat: (error as? CoreFailure)?.code == GGUFModelMetadata.notAChatModel)
      }
    }
    let url = directory.appendingPathComponent("config.json")
    // A ModelOpt export's quantization_config names every quantized module, so the real Nemotron 3.5
    // Lightning NVFP4 config.json is 1.34 MB. Keep the same 16 MiB ceiling HubModelFiles uses.
    guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 16 * 1024 * 1024,
      let data = try? Data(contentsOf: url) else {
      return .init(loader: nil, reason: "A complete config.json is required to identify this model's native runtime.")
    }
    // HF checkpoints use both spellings. The pinned VLM factory reads either;
    // ignoring processor_config.json silently selects text-only inference for
    // modern multimodal checkpoints that share an LLM architecture.
    let hasProcessor = ["preprocessor_config.json", "processor_config.json"].contains {
      FileManager.default.fileExists(atPath: directory.appendingPathComponent($0).path)
    }
    let sidecar = HubModelFiles.json(directory.appendingPathComponent("hf_quant_config.json"))
    return await assess(data, hasProcessor: hasProcessor, modelOptSidecar: sidecar)
  }

  static func assess(_ data: Data, hasProcessor: Bool, modelOptSidecar: [String: Any]? = nil) async -> Self {
    guard let config = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let family = config["model_type"] as? String else {
      return .init(loader: nil, reason: "This config.json does not declare a model_type.")
    }
    let architectures = config["architectures"] as? [String] ?? []
    if NativeEmbeddingSelection.isCandidate(family: family, architectures: architectures, config: config) {
      return .init(loader: nil, reason: "Sentence encoder, served by /v1/embeddings. Pooling and files are verified when it loads.", embeddingCandidate: true)
    }
    if family == "clip", architectures.contains("CLIPModel") {
      return .init(loader: nil, reason: "CLIP image/text dual encoder. Its local safetensors, tokenizer and image processor are verified when selected for embeddings.",
        embeddingCandidate: true, notForChat: true)
    }
    if architectures.contains(where: { $0.localizedCaseInsensitiveContains("draft") }) {
      return .init(loader: nil, reason: "This is a speculative draft model, which needs its paired target model. It cannot run as standalone chat.", notForChat: true)
    }
    if ["gemma4_assistant", "gemma4_unified_assistant"].contains(family) {
      return .init(
        loader: nil,
        reason: "This is a Gemma 4 speculative assistant drafter (\(family)), which must be paired with a Gemma 4 target via mtpAssistant and mtpDepth. It cannot run as standalone chat.",
        notForChat: true)
    }
    if architectures.contains(where: { name in
      ["Classification", "Embedding", "Ranking", "RewardModel", "MaskedLM", "AgentJevModel", "ForGuardModel"].contains { name.localizedCaseInsensitiveContains($0) }
    }) {
      return .init(loader: nil, reason: "This checkpoint has a classification, embedding or scoring head. It needs that task's adapter rather than the chat loader.", notForChat: true)
    }
    if architectures.contains("LightOnOCRForConditionalGeneration") {
      return .init(loader: nil, reason: "LightOnOCR needs its own projector and image processor. Its mistral3 label does not make it compatible with the native Mistral3 loader yet.")
    }
    if (config["_name_or_path"] as? String)?.localizedCaseInsensitiveContains("orpheus-tts") == true {
      return .init(
        loader: nil,
        reason: "This is an Orpheus text-to-speech audio-codec model, not a standalone chat model.",
        notForChat: true)
    }
    // Diffusion Gemma 4 (e.g. google/diffusiongemma-26B-A4B-it) uses bidirectional iterative
    // denoising rather than autoregressive Gemma 4 decoding; refuse honestly rather than
    // silently misrouting it into the autoregressive gemma4 loader (row 2988).
    if NativeDreamDiffusionContract.isDiffusionGemmaConfig(config) {
      return .init(
        loader: nil,
        reason: "Diffusion Gemma 4 requires its own iterative denoising diffusion adapter and cannot load through the autoregressive Gemma 4 decoder.",
        unimplementedFamily: family)
    }
    await NativeQwenArchitectureRegistration.register()
    await NativeNaiveN05ArchitectureRegistration.register()
    await NativeSpark25ArchitectureRegistration.register()
    await NativeDeepseekV4ArchitectureRegistration.register()
    await NativeQwen4ExpArchitectureRegistration.register()
    await NativeCloverMoeArchitectureRegistration.register()
    await NativeDreamDiffusionArchitectureRegistration.register()
    await NativeGlm5NextArchitectureRegistration.register()
    await NativePrismHadamardRegistration.register()
    await NativeDoryArchitectureRegistration.register()
    await NativeMiniMaxM2ArchitectureRegistration.register()
    await NativeLagunaArchitectureRegistration.register()
    await NativeHy4FlashArchitectureRegistration.register()
    await NativeRaon1Registration.register()
    await NativePopularModelFamiliesRegistration.registerAll()
    let llm = await LLMTypeRegistry.shared.contains(family)
    let vlm = NativeModelFamilies.vision.contains(family)
    guard llm || vlm else {
      // Orvlet's neural voice is the Core ML Qwen3-TTS 1.7B conversion (NeuralSpeechModel), not
      // a qwen3_tts safetensors checkpoint.
      let speech = family == "qwen3_tts"
        ? " Orvlet's neural voice uses its own Core ML Qwen3-TTS 1.7B download (Settings → Voice), not this checkpoint." : ""
      return .init(loader: nil, reason: "The native runtime does not yet implement '\(family)'. A matching architecture adapter is required; renaming it would produce incorrect output.\(speech)",
        unimplementedFamily: family)
    }
    // Memory is decided by the model's cache, not by a list of architectures:
    // a config that states its layers must state enough to price them
    // (ModelFit.swift), and the load then measures the caches it builds. A
    // provider's listing states no layers, so it is judged when downloaded.
    let inner = (config["text_config"] as? [String: Any])
      ?? (config["llm_config"] as? [String: Any])
      ?? (config["language_config"] as? [String: Any])
    if (inner?["num_hidden_layers"] ?? inner?["num_layers"] ?? inner?["n_layers"] ?? inner?["layers_block_type"]
      ?? config["num_hidden_layers"] ?? config["num_layers"] ?? config["n_layers"] ?? config["layers_block_type"]) != nil {
      do { _ = try KVCacheGeometry(config: config) }
      catch {
        return .init(loader: nil, reason: "This config.json does not state enough of the attention geometry to size its memory: \(error.localizedDescription)")
      }
    }
    if family == "nemotron_h_omni", config["vision_config"] != nil {
      do { _ = try NativeSuperVLVision.admit(config: config) }
      catch {
        return .init(loader: nil, reason: "This Nemotron Super-VL config has an invalid C-RADIO vision tower: \(error.localizedDescription)")
      }
    }
    // NVIDIA ModelOpt packs (quant_method modelopt/nvfp4/fp8) are a known foreign layout with a
    // declared one-time conversion (specs/modelopt-checkpoint-import-row-2016.md), so name the
    // command instead of the generic refusal.
    if NativeNemotronSuperVLModel.layout(config) != nil,
      let vision = await EngineVisionLoader.readiness(family: family, config: config, hasProcessor: hasProcessor, llm: llm) {
      return vision
    }
    if NativeNemotronSuperVLModel.languageLayout(config, sidecar: modelOptSidecar) != nil {
      return .init(loader: .language, reason: "MLX text model (direct packed ModelOpt NVFP4/FP8). Files and memory are checked when loading.")
    }
    // Official Thinking Machines Inkling-2 NVFP4/MXFP8 checkpoints, MLX oQ4e-mtp packs, and
    // KRAFTON Raon-1 Mini MXFP8 routed-expert checkpoints load natively in packed form
    // (`specs/orvlet-engine-inkling-family.md`, `specs/orvlet-engine-raon1-mini.md`), bypassing
    // generic foreign-quantization refusals.
    let directPacked = NativeInklingPackedAdmission.isDirectPackedCandidate(family: family, config: config)
      || RaonDirectPackedAdmission.isDirectPackedCandidate(family: family, config: config)
    if !directPacked {
      if let modelOpt = NativeModelOptImport.layout(config) {
        return .init(loader: nil, reason: "This is an NVIDIA ModelOpt \(modelOpt.algorithm.rawValue) checkpoint. Convert it once with `orvlet-engine import-modelopt --source <folder> --output <folder>`; the converter writes a bf16 MLX pack with a bounded per-layer error report.")
      }
      // These are foreign packed tensor layouts, not ordinary FP16/BF16 tensors
      // or MLX's own quantization metadata. Do not silently reinterpret the bytes.
      let quantBlock = (config["quantization_config"] as? [String: Any])
        ?? (inner?["quantization_config"] as? [String: Any])
      if let quant = quantBlock,
        let method = quant["quant_method"] as? String,
        config["quantization"] == nil, inner?["quantization"] == nil, !method.isEmpty {
        return .init(loader: nil, reason: "This checkpoint uses \(method) quantization. Select a validated MLX conversion with compatible tensors.")
      }
    }
    // Some text-only conversions retain a vision_config but omit the processor
    // and vision weights. Keep those on the supported LLM text path. VLM-only
    // families always use their real multimodal loader (which validates assets).
    // Vision families the linked MLXVLM implements load with the vision loader
    // (specs/orvlet-engine-vision.md).
    if let glm5Next = await NativeGlm5NextVisionRegistration.readiness(family: family, data: data, hasProcessor: hasProcessor) { return glm5Next }
    if let inklingVision = await NativeInkling2VisionRegistration.readiness(family: family, data: data, hasProcessor: hasProcessor) { return inklingVision }
    if let bonsaiVision = await NativePrismHadamardBonsai25VLM.readiness(family: family, data: data, hasProcessor: hasProcessor) { return bonsaiVision }
    if let vision = await EngineVisionLoader.readiness(family: family, config: config, hasProcessor: hasProcessor, llm: llm) {
      return vision
    }
    if NativeDreamDiffusionContract.isDreamModelType(family) {
      do { _ = try NativeDreamDiffusionContract(root: config) }
      catch {
        return .init(loader: nil, reason: error.localizedDescription)
      }
    }
    if NativeHy4FlashContract.isHy4FlashModelType(family) {
      do { _ = try NativeHy4FlashContract.decode(data) }
      catch {
        return .init(loader: nil, reason: error.localizedDescription)
      }
    }
    if NativeBailingConfiguration.supportedModelTypes.contains(family.lowercased()) {
      do { _ = try NativeBailingConfiguration.decode(config) }
      catch {
        return .init(loader: nil, reason: error.localizedDescription)
      }
    }
    if vlm && !llm {
      return .init(loader: nil, reason: "The linked MLX vision runtime does not implement '\(family)' yet.",
        unimplementedFamily: family)
    }
    if NativeDreamDiffusionContract.isDreamModelType(family) {
      return .init(loader: .language, reason: "MLX iterative denoising diffusion text model (Dream). Files and memory are checked when loading.")
    }
    return .init(loader: .language, reason: "MLX text model. Files and memory are checked when loading.")
  }
}

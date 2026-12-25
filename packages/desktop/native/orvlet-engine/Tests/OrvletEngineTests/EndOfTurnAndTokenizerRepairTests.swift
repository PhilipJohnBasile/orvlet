// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Hub
import MLXLLM
import MLXLMCommon
import Testing
import Tokenizers
@testable import OrvletEngine

/// specs/orvlet-engine-harmony-and-tokenizer-repairs.md, sections 2 and 3.
@Suite struct EndOfTurnTokenTests {
  private func configuration() -> ResolvedModelConfiguration {
    ResolvedModelConfiguration(directory: URL(fileURLWithPath: "/models/local"))
  }

  @Test func familyCandidatesNeedSingleTokenEvidence() {
    #expect(ArchitectureModelPatches.endOfTurnTokens(modelType: "llama", singleTokens: ["<|eot_id|>"]) == ["<|eot_id|>"])
    #expect(ArchitectureModelPatches.endOfTurnTokens(modelType: "llama", singleTokens: []).isEmpty)
    #expect(ArchitectureModelPatches.endOfTurnTokens(modelType: "llama", singleTokens: nil).isEmpty)
    #expect(ArchitectureModelPatches.endOfTurnTokens(modelType: "unknown", singleTokens: ["<|eot_id|>"]).isEmpty)
  }

  @Test func gptOSSStopsAtReturnAndCallNeverAtEnd() {
    var resolved = configuration()
    ArchitectureModelPatches.apply(to: &resolved, modelType: "gpt_oss",
      singleTokens: ["<|return|>", "<|call|>", "<|end|>", "<|start|>"])
    #expect(resolved.extraEOSTokens == ["<|return|>", "<|call|>"])
    #expect(resolved.stopStrings == ["<|return|>", "<|call|>"])
  }

  @Test func pinnedTableStillAppliesWithoutEvidenceAndValuesAreOnlyAdded() {
    var resolved = configuration()
    resolved.extraEOSTokens = ["</s>"]
    ArchitectureModelPatches.apply(to: &resolved, modelType: "qwen3", singleTokens: nil)
    #expect(resolved.extraEOSTokens == ["</s>", "<|im_end|>"])
    var glm = configuration()
    ArchitectureModelPatches.apply(to: &glm, modelType: "glm4", singleTokens: ["<|user|>"])
    #expect(glm.extraEOSTokens == ["<|user|>"])
  }

  @Test func addedTokensComeFromTokenizerConfigThenTokenizerJSON() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("eot-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    #expect(ArchitectureModelPatches.addedTokens(in: directory) == nil)
    try Data(#"{"added_tokens":[{"id":1,"content":"<|eot_id|>"}]}"#.utf8).write(to: directory.appendingPathComponent("tokenizer.json"))
    #expect(ArchitectureModelPatches.addedTokens(in: directory) == ["<|eot_id|>"])
    try Data(#"{"added_tokens_decoder":{"7":{"content":"<|eom_id|>","special":true}}}"#.utf8)
      .write(to: directory.appendingPathComponent("tokenizer_config.json"))
    #expect(ArchitectureModelPatches.addedTokens(in: directory) == ["<|eom_id|>"])
  }
}

@Suite struct TokenizerRepairTests {
  private let llama3Pattern = #"(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}{1,3}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+"#

  private func tekkenShaped(preTokenizer: [String: Any], decoder: String = "ByteLevel", lastID: Int = 131_071) -> [String: Any] {
    ["model": ["type": "BPE", "vocab": ["a": 0, "b": 1]] as [String: Any],
     "added_tokens": [["id": lastID, "content": "<SPECIAL_last>"]],
     "decoder": ["type": decoder],
     "pre_tokenizer": preTokenizer]
  }
  private func split(_ pattern: String) -> [String: Any] {
    ["type": "Sequence", "pretokenizers": [
      ["type": "Split", "pattern": ["Regex": pattern], "behavior": "Isolated", "invert": false],
      ["type": "ByteLevel", "add_prefix_space": false, "trim_offsets": true, "use_regex": false],
    ]]
  }

  @Test func wrongMistralSplitIsReplacedByTekken() throws {
    let (repaired, applied) = TokenizerRepairs.repair(tokenizer: tekkenShaped(preTokenizer: split(llama3Pattern)), modelType: "mistral")
    #expect(applied == [.mistralTekkenPreTokenizer])
    let sequence = try #require(repaired["pre_tokenizer"] as? [String: Any])
    let parts = try #require(sequence["pretokenizers"] as? [[String: Any]])
    #expect((parts[0]["pattern"] as? [String: Any])?["Regex"] as? String == TokenizerRepairs.tekkenPattern)
    #expect(parts[1]["use_regex"] as? Bool == false)
    #expect(TokenizerRepairs.repair(tokenizer: tekkenShaped(preTokenizer: ["type": "ByteLevel", "use_regex": true]), modelType: "mistral3").applied
      == [.mistralTekkenPreTokenizer])
  }

  @Test func repairNeedsTheExactFamilyAndShape() {
    #expect(TokenizerRepairs.repair(tokenizer: tekkenShaped(preTokenizer: split(TokenizerRepairs.tekkenPattern)), modelType: "mistral").applied.isEmpty)
    #expect(TokenizerRepairs.repair(tokenizer: tekkenShaped(preTokenizer: split(llama3Pattern)), modelType: "llama").applied.isEmpty)
    #expect(TokenizerRepairs.repair(tokenizer: tekkenShaped(preTokenizer: split(llama3Pattern), lastID: 32_767), modelType: "mistral").applied.isEmpty)
    #expect(TokenizerRepairs.repair(tokenizer: tekkenShaped(preTokenizer: ["type": "Metaspace"], decoder: "Metaspace"), modelType: "mistral").applied.isEmpty)
    #expect(TokenizerRepairs.repair(tokenizer: tekkenShaped(preTokenizer: split(llama3Pattern)), modelType: nil).applied.isEmpty)
    #expect(!TokenizerRepairs.mayNeedRepair(modelType: "qwen3"))
    #expect(TokenizerRepairs.mayNeedRepair(modelType: "Mistral"))
  }

  /// Through the real tokenizer library: the broken split lets the merge `1 2` fire inside "123";
  /// Tekken's single-digit split does not.
  @Test func repairedMistralTokenizerSplitsDigitsThroughTheTokenizerLibrary() throws {
    func data(_ pattern: String) -> Config {
      Config([
        "model": ["type": "BPE", "vocab": ["1": 0, "2": 1, "3": 2, "12": 3], "merges": ["1 2"]] as [String: Any],
        "decoder": ["type": "ByteLevel"],
        "added_tokens": [["id": 131_071, "content": "<SPECIAL_last>", "special": true] as [String: Any]],
        "pre_tokenizer": split(pattern),
      ] as [NSString: Any])
    }
    let tokenizerConfig = Config(["tokenizer_class": "GPT2Tokenizer"] as [NSString: Any])
    let broken = data(llama3Pattern)
    let before = try PreTrainedTokenizer(tokenizerConfig: tokenizerConfig, tokenizerData: broken)
    #expect(before.encode(text: "123", addSpecialTokens: false) == [3, 2])
    let (repaired, applied) = TokenizerRepairs.repair(tokenizerData: broken, modelType: "mistral")
    #expect(applied == [.mistralTekkenPreTokenizer])
    let after = try PreTrainedTokenizer(tokenizerConfig: tokenizerConfig, tokenizerData: repaired)
    #expect(after.encode(text: "123", addSpecialTokens: false) == [0, 1, 2])
    #expect(TokenizerRepairs.repair(tokenizerData: repaired, modelType: "mistral").applied.isEmpty)
    #expect(TokenizerRepairs.repair(tokenizerData: broken, modelType: "llama").applied.isEmpty)
  }

  @Test func tekkenPatternSplitsDigitsSinglyAndKeepsCaseRuns() throws {
    let regex = try NSRegularExpression(pattern: TokenizerRepairs.tekkenPattern)
    let text = "Hello World123 it's"
    let pieces = regex.matches(in: text, range: NSRange(text.startIndex..., in: text)).map { String(text[Range($0.range, in: text)!]) }
    #expect(pieces == ["Hello", " World", "1", "2", "3", " it", "'s"])
  }

  @Test func mixedMarkersAreDecidedByVocabularyEvidence() throws {
    let ernie = #"""
    {"model":{"type":"BPE","vocab":{"▁Hello":0,"▁world":1,"a":2}},
     "decoder":{"type":"Sequence","decoders":[{"type":"Replace","pattern":{"String":"▁"},"content":" "},{"type":"ByteFallback"}]},
     "pre_tokenizer":{"type":"ByteLevel"}}
    """#
    #expect(try StructuredOutputVocabulary(tokenizerJSON: Data(ernie.utf8)).kind == .sentencePiece)
    let byteLevel = #"""
    {"model":{"type":"BPE","vocab":{"ĠHello":0,"Ġworld":1,"a":2}},
     "decoder":{"type":"ByteLevel"},
     "pre_tokenizer":{"type":"Metaspace"}}
    """#
    #expect(try StructuredOutputVocabulary(tokenizerJSON: Data(byteLevel.utf8)).kind == .byteLevel)
    let plain = #"{"model":{"type":"BPE","vocab":{"▁x":0}},"decoder":{"type":"ByteLevel"}}"#
    #expect(try StructuredOutputVocabulary(tokenizerJSON: Data(plain.utf8)).kind == .byteLevel)
  }

  @Test func gemma3nAcceptsNestedAndFlatConfigurationLayouts() throws {
    let text: [String: Any] = [
      "model_type": "gemma3n_text", "hidden_size": 512, "num_hidden_layers": 4, "intermediate_size": 2048,
      "num_attention_heads": 8, "head_dim": 64, "rms_norm_eps": 1e-6, "vocab_size": 1000,
      "num_key_value_heads": 2, "num_kv_shared_layers": 0, "vocab_size_per_layer_input": 1000,
      "sliding_window": 512, "max_position_embeddings": 32768, "rope_local_base_freq": 10000,
      "rope_theta": 1_000_000, "final_logit_softcapping": 30,
      "layer_types": ["sliding_attention", "sliding_attention", "sliding_attention", "full_attention"],
      "hidden_size_per_layer_input": 256, "altup_num_inputs": 4, "altup_correct_scale": true,
      "altup_active_idx": 0, "laurel_rank": 64,
    ]
    let flat = try JSONSerialization.data(withJSONObject: text)
    let nested = try JSONSerialization.data(withJSONObject: ["model_type": "gemma3n", "text_config": text] as [String: Any])
    _ = try JSONDecoder().decode(Gemma3nTextConfiguration.self, from: flat)
    _ = try JSONDecoder().decode(Gemma3nTextConfiguration.self, from: nested)
  }
}

/// Real tokenizers already in the local Hugging Face cache; nothing is downloaded. Set
/// ORVLET_ENGINE_TEST_LLAMA3_TOKENIZER_FOLDER to a Llama 3 instruct folder and
/// ORVLET_ENGINE_TEST_MISTRAL_SP_TOKENIZER_FOLDER to a SentencePiece Mistral folder.
@Suite struct RealTokenizerEndOfTurnAndRepairTests {
  static let llama = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_LLAMA3_TOKENIZER_FOLDER"]
  static let mistral = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MISTRAL_SP_TOKENIZER_FOLDER"]

  @Test(.enabled(if: llama != nil, "needs ORVLET_ENGINE_TEST_LLAMA3_TOKENIZER_FOLDER"))
  func llama3EndOfTurnCandidatesAreSingleTokensOfTheRealTokenizer() async throws {
    let directory = URL(fileURLWithPath: Self.llama!)
    let added = try #require(ArchitectureModelPatches.addedTokens(in: directory))
    let tokens = ArchitectureModelPatches.endOfTurnTokens(modelType: "llama", singleTokens: added)
    #expect(tokens == ["<|eot_id|>", "<|eom_id|>"])
    let tokenizer = try await NativeMLXTokenizerLoader().load(from: directory)
    for token in tokens {
      let id = try #require(tokenizer.convertTokenToId(token))
      #expect(tokenizer.encode(text: token, addSpecialTokens: false) == [id])
    }
    let configuration = NativeModelLoadConfiguration(directory: directory, label: "llama-3", family: "llama")
    #expect(configuration.resolved.extraEOSTokens.isSuperset(of: tokens))
    #expect(configuration.resolved.stopStrings.isSuperset(of: tokens))
  }

  @Test(.enabled(if: mistral != nil, "needs ORVLET_ENGINE_TEST_MISTRAL_SP_TOKENIZER_FOLDER"))
  func sentencePieceMistralIsNotRepairedAndLoadsLikeThePlainPath() async throws {
    let directory = URL(fileURLWithPath: Self.mistral!)
    let data = try Data(contentsOf: directory.appendingPathComponent("tokenizer.json"))
    let root = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    #expect(TokenizerRepairs.repair(tokenizer: root, modelType: "mistral").applied.isEmpty)
    let checked = try await NativeMLXTokenizerLoader.upstream(directory: directory, modelType: "mistral")
    let plain = try await AutoTokenizer.from(modelFolder: directory)
    for text in ["Hello World123 it's a test.\nNew line", "[INST] Ünïcödé ✓ 42 [/INST]"] {
      #expect(checked.encode(text: text) == plain.encode(text: text))
    }
  }

  /// Row 1591 found OLMoE refused at load (`unsupportedTokenizer("GPTNeoXTokenizer")`): a plain
  /// byte-level GPT-NeoX BPE selects the library's byte-level BPE in memory; other shapes stay refused.
  @Test func gptNeoXByteLevelBPEIsAdmittedAndOtherShapesAreRefused() throws {
    let byteLevel: [String: Any] = ["type": "ByteLevel", "add_prefix_space": false, "trim_offsets": true, "use_regex": true]
    func data(model: [String: Any], pre: [String: Any] = byteLevel) -> Config {
      Config(["model": model, "pre_tokenizer": pre, "decoder": byteLevel, "normalizer": ["type": "NFC"]] as [NSString: Any])
    }
    let bpe: [String: Any] = ["type": "BPE", "byte_fallback": false, "vocab": ["a": 0, "b": 1, "ab": 2], "merges": ["a b"]]
    let config = Config(["tokenizer_class": "GPTNeoXTokenizer", "eos_token": "a"] as [NSString: Any])
    let selected = try NativeMLXTokenizerLoader.gptNeoXConfiguration(config, data: data(model: bpe))
    #expect(selected.tokenizerClass.string() == "GPT2Tokenizer")
    #expect(selected.eosToken.string() == "a", "the rest of the checkpoint's configuration is kept")
    let tokenizer = try PreTrainedTokenizer(tokenizerConfig: selected, tokenizerData: data(model: bpe))
    #expect(tokenizer.encode(text: "ab", addSpecialTokens: false) == [2])
    var fallback = bpe
    fallback["byte_fallback"] = true
    #expect(throws: CoreFailure.self) { try NativeMLXTokenizerLoader.gptNeoXConfiguration(config, data: data(model: fallback)) }
    #expect(throws: CoreFailure.self) {
      try NativeMLXTokenizerLoader.gptNeoXConfiguration(config, data: data(model: ["type": "WordPiece", "vocab": ["a": 0]]))
    }
    #expect(throws: CoreFailure.self) {
      try NativeMLXTokenizerLoader.gptNeoXConfiguration(config, data: data(model: bpe, pre: ["type": "Metaspace"]))
    }
    let custom = Config(["tokenizer_class": "GPTNeoXTokenizer", "auto_map": ["AutoTokenizer": "x.Tok"]] as [NSString: Any])
    #expect(throws: CoreFailure.self) { try NativeMLXTokenizerLoader.gptNeoXConfiguration(custom, data: data(model: bpe)) }
  }
}

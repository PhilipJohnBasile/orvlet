// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// `supports_tools` (specs/orvlet-engine.md): an MLX model accepts tools only when its effective chat
/// template renders them, so a template that never mentions tools (Gemma 3) is never sent tools it
/// would silently drop.
@Suite struct TemplateToolSupportTests {
  /// Templates written for this test, in the shape of the real ones.
  static let toolBlind = "{{ bos_token }}{% for message in messages %}<start_of_turn>{{ message['role'] }}\n{{ message['content'] }}<end_of_turn>\n{% endfor %}"
  static let toolAware = "{%- if tools %}<|im_start|>system\n# Tools\n{% for tool in tools %}{{ tool | tojson }}{% endfor %}<|im_end|>\n{%- endif %}{% for message in messages %}<|im_start|>{{ message.role }}\n{{ message.content }}<|im_end|>\n{% endfor %}"

  private func folder(_ files: [String: Any], modelType: String = "gemma3_text") throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-tool-support-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: ["model_type": modelType]).write(to: url.appendingPathComponent("config.json"))
    for (name, value) in files {
      let data = value is String ? Data((value as! String).utf8) : try JSONSerialization.data(withJSONObject: value)
      try data.write(to: url.appendingPathComponent(name))
    }
    return url
  }

  private func configuration(_ url: URL, family: String = "gemma3_text") -> NativeModelLoadConfiguration {
    NativeModelLoadConfiguration(directory: url, label: "test/model", family: family)
  }

  @Test func aToolBlindTemplateDoesNotSupportTools() throws {
    let url = try folder(["chat_template.jinja": Self.toolBlind]); defer { try? FileManager.default.removeItem(at: url) }
    let loaded = configuration(url)
    #expect(loaded.templateRendersTools == false)
    #expect(loaded.supportsTools == false)
  }

  @Test func everyInstalledTemplateLocationIsRead() throws {
    for files: [String: Any] in [
      ["chat_template.jinja": Self.toolAware],
      ["chat_template.json": ["chat_template": Self.toolAware]],
      ["tokenizer_config.json": ["chat_template": Self.toolAware]],
      ["tokenizer_config.json": ["chat_template": [["name": "default", "template": Self.toolBlind], ["name": "tool_use", "template": Self.toolAware]]]],
    ] {
      let url = try folder(files, modelType: "qwen3"); defer { try? FileManager.default.removeItem(at: url) }
      #expect(configuration(url, family: "qwen3").supportsTools, "\(files.keys)")
    }
    let none = try folder([:]); defer { try? FileManager.default.removeItem(at: none) }
    #expect(configuration(none).supportsTools == false, "no template, no tools")
  }

  @Test func aSavedCustomTemplateDecides() throws {
    let blind = try folder(["chat_template.jinja": Self.toolBlind]); defer { try? FileManager.default.removeItem(at: blind) }
    let aware = try folder(["chat_template.jinja": Self.toolAware], modelType: "qwen3"); defer { try? FileManager.default.removeItem(at: aware) }
    let addsTools = EngineChatTemplateBinding(sources: .init(default: Self.toolAware), digest: "a", custom: true)
    let dropsTools = EngineChatTemplateBinding(sources: .init(default: Self.toolBlind), digest: "b", custom: true)
    #expect(configuration(blind).supportsTools(template: addsTools))
    #expect(configuration(aware, family: "qwen3").supportsTools(template: dropsTools) == false)
    #expect(configuration(aware, family: "qwen3").supportsTools(template: nil))
    // A tool_use variant is the template a request with tools renders.
    let variant = EngineChatTemplateBinding(sources: .init(default: Self.toolBlind, tool_use: Self.toolAware), digest: "c", custom: true)
    #expect(configuration(blind).supportsTools(template: variant))
  }

  @Test func reasoningOnlyAndDocumentModelsStayWithoutTools() throws {
    let url = try folder(["chat_template.jinja": Self.toolAware], modelType: "glm_ocr"); defer { try? FileManager.default.removeItem(at: url) }
    #expect(configuration(url, family: "glm_ocr").supportsTools == false)
    // gpt-oss renders its tools with the engine's Harmony prompt, not a template.
    let harmony = try folder([:], modelType: "gpt_oss"); defer { try? FileManager.default.removeItem(at: harmony) }
    let gptOSS = configuration(harmony, family: "gpt_oss")
    #expect(gptOSS.supportsTools == !gptOSS.requiresReasoning)
  }
}

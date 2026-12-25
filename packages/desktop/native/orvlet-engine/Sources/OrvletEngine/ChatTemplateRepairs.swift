// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Repairs for published chat templates the pinned swift-jinja cannot render the way Jinja2 does
/// (specs/meta-open-models.md, "Llama Guard"). Like the tokenizer repairs
/// (specs/orvlet-engine-harmony-and-tokenizer-repairs.md, section 3), a repair applies only to one
/// exact published template shape, edits only the in-memory copy (never the files on disk, never a
/// custom template the user saved) and is logged by name with no prompt content.
enum ChatTemplateRepairs {
  enum Repair: String, Sendable, Equatable {
    /// Meta's Llama Guard 3 template (1B and 8B, as `meta-llama/Llama-Guard-3-*` and its MLX
    /// conversions publish it).
    case llamaGuard3 = "llama-guard-3"
    /// NVIDIA's Nemotron Nano 9B v2 template, which names its tool-call loop variable `call`;
    /// the pinned swift-jinja reads `call` as the start of a call block.
    case nemotronCallVariable = "nemotron-call-variable"
    /// Microsoft's Phi-4-mini-instruct template (row 2913), which reads tool definitions only from a
    /// `tools` key on the system message, so a request's `tools` never reached the prompt.
    case phi4MiniTools = "phi4-mini-tools"
    /// GLM 5.3's template reads list items as `.0` attributes (Jinja2 accepts this); the pinned
    /// swift-jinja expects an identifier after `.` and refuses "Expected identifier but found number".
    case glmNumericAttribute = "glm-numeric-attribute"
  }

  /// Markers of the published Phi-4-mini-instruct template: tools only through `message['tools']` on a system message.
  static let phi4MiniMarkers = [
    "message['role'] == 'system' and 'tools' in message and message['tools'] is not none",
    "'<|tool|>' + message['tools'] + '<|/tool|>'",
  ]

  /// Phi-4-mini's published layout, plus the request's `tools` (as the model card shows them: a JSON list of function
  /// definitions in the system turn between `<|tool|>` and `<|/tool|>`), assistant tool calls as
  /// `<|tool_call|>[...]<|/tool_call|>` and tool results as `<|tool_response|>`. A conversation with no tools renders
  /// exactly as the published template does.
  static let phi4MiniToolsTemplate = [
    "{% set tool_list = tools | map(attribute='function') | list if tools else none %}",
    "{% if tool_list and messages[0]['role'] != 'system' %}",
    "{{ '<|system|>You are a helpful assistant with some tools.<|tool|>' + (tool_list | tojson) + '<|/tool|><|end|>' }}",
    "{% endif %}",
    "{% for message in messages %}",
    "{% if message['role'] == 'system' and tool_list %}",
    "{{ '<|system|>' + message['content'] + '<|tool|>' + (tool_list | tojson) + '<|/tool|><|end|>' }}",
    "{% elif message['role'] == 'system' and 'tools' in message and message['tools'] is not none %}",
    "{{ '<|system|>' + message['content'] + '<|tool|>' + message['tools'] + '<|/tool|><|end|>' }}",
    "{% elif message['role'] == 'tool' %}",
    "{{ '<|tool_response|>' + message['content'] + '<|end|>' }}",
    "{% elif message['role'] == 'assistant' and message['tool_calls'] %}",
    "{{ '<|assistant|><|tool_call|>' + (message['tool_calls'] | map(attribute='function') | list | tojson) + '<|/tool_call|><|end|>' }}",
    "{% else %}",
    "{{ '<|' + message['role'] + '|>' + message['content'] + '<|end|>' }}",
    "{% endif %}",
    "{% endfor %}",
    "{% if add_generation_prompt %}{{ '<|assistant|>' }}{% else %}{{ eos_token }}{% endif %}",
  ].joined()

  /// Markers every Llama Guard 3 template carries.
  static let llamaGuardMarkers = [
    "Task: Check if there is unsafe content in '",
    "<BEGIN UNSAFE CONTENT CATEGORIES>",
    "Provide your safety assessment for ONLY THE LAST ",
  ]

  /// The edits for Llama Guard 3, each `(published text, repaired text)`.
  /// - Jinja2 binds a filter tighter than `%`; swift-jinja parses `messages|length % 2` as a filter
  ///   on `length % 2` and refuses it ("Expected '%}' after if condition"). Parenthesized, both agree.
  /// - The template reads each message's content as a list of `{type, text}` parts. The engine passes
  ///   text content as a string, which the template would skip (Jinja2 renders an empty
  ///   conversation for it too), so a string becomes one text part.
  static let llamaGuard3Edits: [(String, String)] = [
    ("messages|length % 2", "(messages|length) % 2"),
    ("message['content'] | selectattr('type', 'equalto', 'image')",
     "(message['content'] if message['content'] is not string else []) | selectattr('type', 'equalto', 'image')"),
    ("message['content'] | selectattr('type', 'equalto', 'text')",
     "(message['content'] if message['content'] is not string else [{'type': 'text', 'text': message['content']}])"
       + " | selectattr('type', 'equalto', 'text')"),
  ]

  /// The repaired template and the repair applied, or the template unchanged and nil.
  static let nemotronCallEdits: [(String, String)] = [
    ("{%- for call in message.tool_calls -%}", "{%- for tool_call in message.tool_calls -%}"),
    ("call.function if call.function is defined else call -%}",
     "tool_call.function if tool_call.function is defined else tool_call -%}"),
  ]

  /// GLM 5.3 template markers and its `.N` attribute accesses (`m.content.0.type`).
  static let glmMarkers = ["[gMASK]<sop>", "{%- macro tool_to_json(tool) -%}"]
  static let glmNumericAttributePattern = try! NSRegularExpression(
    pattern: #"([A-Za-z_][A-Za-z0-9_]*)\.([0-9]+)"#)

  static func glmNumericAttributes(_ template: String) -> String {
    let range = NSRange(template.startIndex..., in: template)
    return glmNumericAttributePattern.stringByReplacingMatches(
      in: template, range: range, withTemplate: "$1[$2]")
  }

  static func repair(_ template: String) -> (template: String, applied: Repair?) {
    if phi4MiniMarkers.allSatisfy(template.contains) { return (phi4MiniToolsTemplate, .phi4MiniTools) }
    if glmMarkers.allSatisfy(template.contains) {
      let repaired = glmNumericAttributes(template)
      if repaired != template { return (repaired, .glmNumericAttribute) }
    }
    if template.contains("<TOOLCALL>["), nemotronCallEdits.allSatisfy({ template.contains($0.0) }) {
      var repaired = template
      for (published, replacement) in nemotronCallEdits {
        repaired = repaired.replacingOccurrences(of: published, with: replacement)
      }
      return (repaired, .nemotronCallVariable)
    }
    guard llamaGuardMarkers.allSatisfy(template.contains),
      llamaGuard3Edits.allSatisfy({ template.contains($0.0) }) else { return (template, nil) }
    var repaired = template
    for (published, replacement) in llamaGuard3Edits {
      repaired = repaired.replacingOccurrences(of: published, with: replacement)
    }
    return (repaired, .llamaGuard3)
  }

  /// The installed templates of a model folder with any repair applied, or nil when none applies.
  static func repairedInstalled(_ directory: URL) -> (sources: EngineChatTemplateSources, applied: Repair)? {
    let installed = NativeModelLoadConfiguration.installedTemplateSources(directory)
    var applied: Repair?
    func fix(_ source: String?) -> String? {
      guard let source else { return nil }
      let result = repair(source)
      if let repair = result.applied { applied = repair }
      return result.template
    }
    let sources = EngineChatTemplateSources(default: fix(installed.default), tool_use: fix(installed.tool_use))
    guard let applied else { return nil }
    return (sources, applied)
  }
}

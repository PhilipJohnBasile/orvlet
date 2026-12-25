// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// What a model's chat template says about reasoning, as `/v1/models` advertises it
/// (specs/orvlet-engine-model-list-row-2022.md). Read from the template text alone.
struct EngineReasoningControls: Codable, Equatable, Sendable {
  /// Whether a request that sends no thinking switch reasons. The API keeps thinking off unless asked,
  /// so only a model without a switch (it always reasons) defaults on.
  var defaultEnabled: Bool
  var defaultEffort: String?
  /// Efforts the template names, then `none` when the template has a thinking switch.
  var supportedEfforts: [String]
  /// The template has a thinking switch (`enable_thinking`).
  var hasSwitch: Bool

  static let efforts = ["minimal", "low", "medium", "high", "xhigh", "max"]

  /// Nil when the template has no reasoning at all.
  static func read(template: String) -> EngineReasoningControls? {
    let cohereSwitch = template.contains("<|START_THINKING|>")
      && (template.contains("{% if reasoning %}") || template.contains("reasoning_effort"))
    let effortAllowsNone = template.contains("reasoning_effort")
      && !matches(#"['"](none)['"]"#, in: template).isEmpty
    let hasSwitch = template.contains("enable_thinking") || cohereSwitch || effortAllowsNone
    let alwaysOn = !hasSwitch && (template.contains("<think>") || template.contains("reasoning_content")
      || template.contains("reasoning_effort") || template.contains("[THINK]")
      || template.contains("<|START_THINKING|>"))
    guard hasSwitch || alwaysOn else { return nil }
    var supported: [String] = []
    if template.contains("reasoning_effort") {
      let quoted = Set(matches(#"['"](minimal|low|medium|high|xhigh|max)['"]"#, in: template))
      supported = efforts.filter(quoted.contains)
    }
    if hasSwitch { supported.append("none") }
    let harmony = !hasSwitch && template.contains("reasoning_effort") && supported.contains("low")
    return EngineReasoningControls(defaultEnabled: alwaysOn, defaultEffort: harmony ? "low" : nil,
      supportedEfforts: supported, hasSwitch: hasSwitch)
  }

  private static func matches(_ pattern: String, in text: String) -> [String] {
    guard let expression = try? NSRegularExpression(pattern: pattern) else { return [] }
    let whole = NSRange(text.startIndex..., in: text)
    return expression.matches(in: text, range: whole).compactMap {
      Range($0.range(at: 1), in: text).map { String(text[$0]) }
    }
  }

  var wire: [String: Any] {
    var object: [String: Any] = ["default_enabled": defaultEnabled, "supported_efforts": supportedEfforts]
    if let defaultEffort { object["default_effort"] = defaultEffort }
    return object
  }
}

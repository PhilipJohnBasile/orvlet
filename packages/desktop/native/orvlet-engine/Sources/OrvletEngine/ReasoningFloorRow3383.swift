// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the row 3383 reasoning-floor translation in
// `packages/shared/src/wave-a/concurrency-ledger-and-floor-translation.ts`
// (`translateReasoningFloor`). Payloads are plain string-keyed dictionaries;
// nested `chat_template_kwargs` / `extra_body` containers are floored the
// same way as the TypeScript reference. No networking or I/O.

import Foundation

private func options3383(_ value: Any?) throws -> [String: Any] {
  guard let value else { return [:] }
  guard let dictionary = value as? [String: Any] else {
    throw CoreFailure(code: "invalid_template_options", message: "Invalid template options.")
  }
  return dictionary
}

private func floor3383(_ node: [String: Any]) -> [String: Any] {
  var result = node
  if node["enable_thinking"] != nil { result["enable_thinking"] = false }
  result["reasoning_effort"] = "none"
  return result
}

func translateReasoningFloor3383(_ payload: [String: Any], autoNothink: Bool = false) throws -> [String: Any] {
  let extra = try options3383(payload["extra_body"])
  let directTemplate = try options3383(payload["chat_template_kwargs"])
  let extraTemplate = try options3383(extra["chat_template_kwargs"])
  let containers = [payload, extra, directTemplate, extraTemplate]
  let anyDisabled = containers.contains { ($0["enable_thinking"] as? Bool) == false }
  guard autoNothink || anyDisabled else { return payload }
  var result = floor3383(payload)
  if payload["chat_template_kwargs"] != nil {
    result["chat_template_kwargs"] = floor3383(directTemplate)
  }
  if payload["extra_body"] != nil {
    var flooredExtra = floor3383(extra)
    if extra["chat_template_kwargs"] != nil {
      flooredExtra["chat_template_kwargs"] = floor3383(extraTemplate)
    }
    result["extra_body"] = flooredExtra
  }
  return result
}

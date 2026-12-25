// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/** Pure `/doctor` classification and plain-English notes for a Nonian 1.0 server's health payload. */
export function inspectNonianHealth(
  healthBody: Record<string, unknown> | undefined,
  owners: readonly string[],
  redactModel: (raw: unknown) => string | undefined,
): { readonly kind: "nonian"; readonly version?: string; readonly notes: readonly string[] } | undefined {
  const trunkCtx = typeof healthBody?.trunk_context_tokens === "number" && Number.isInteger(healthBody.trunk_context_tokens) && healthBody.trunk_context_tokens > 0 ? healthBody.trunk_context_tokens : undefined;
  const maxOut = typeof healthBody?.chat_max_new_tokens === "number" && Number.isInteger(healthBody.chat_max_new_tokens) && healthBody.chat_max_new_tokens > 0 ? healthBody.chat_max_new_tokens : undefined;
  const isNonian = (healthBody?.status === "ok" && healthBody.mode === "serve" && trunkCtx !== undefined && maxOut !== undefined) || owners.includes("rook") || owners.includes("nonian");
  if (!isNonian) return undefined;
  const notes: string[] = [];
  const modelName = redactModel(healthBody?.model);
  if (modelName) notes.push(`Served model: ${modelName}.`);
  if (trunkCtx !== undefined && maxOut !== undefined) {
    notes.push(`Serving envelope: ${trunkCtx.toLocaleString("en-US")} context tokens, ${maxOut.toLocaleString("en-US")} max completion tokens.`);
  }
  const loraBanks = Array.isArray(healthBody?.domain_lora_banks)
    ? healthBody.domain_lora_banks.filter((b): b is string => typeof b === "string" && b.trim().length > 0).slice(0, 12)
    : [];
  if (loraBanks.length > 0) notes.push(`Specialist LoRA banks (${loraBanks.length}): ${loraBanks.join(", ")}.`);
  if (healthBody?.multimodal === true || healthBody?.video === true) notes.push("Modalities: text/code + native image + video.");
  return { kind: "nonian", notes };
}

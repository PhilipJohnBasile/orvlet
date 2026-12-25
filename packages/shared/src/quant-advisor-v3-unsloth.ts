// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unsloth Dynamic V3.1 (UD-*) token and per-layer override metadata parser (row 3274).
import { quantizationBitsPerWeight } from "./local-model-fit.js";

export const UNSLOTH_DYNAMIC_BPW: Readonly<Record<string, number>> = {
  UD_IQ1_S: 1.78,
  UD_IQ1_M: 1.98,
  UD_IQ2_XXS: 2.32,
  UD_IQ2_XS: 2.54,
  UD_IQ2_S: 2.71,
  UD_IQ2_M: 2.88,
  UD_Q2_K_XL: 3.08,
  UD_IQ3_XXS: 3.28,
  UD_IQ3_XS: 3.55,
  UD_IQ3_S: 3.78,
  UD_Q3_K_XL: 4.12,
  UD_IQ4_XS: 4.48,
  UD_Q4_K_XL: 4.98,
  UD_Q5_K_XL: 5.88,
  UD_Q6_K_XL: 6.72,
  UD_Q8_K_XL: 8.55,
};

export type DynamicLayerRole = "embedding" | "lm-head" | "attention" | "mlp" | "router" | "experts" | "norm" | "other";

export interface DynamicLayerOverride {
  readonly target: string;
  readonly role: DynamicLayerRole;
  readonly precision: string;
  readonly source: "metadata" | "card" | "profile-default";
}

export interface UnslothDynamicMetadata {
  readonly detected: true;
  readonly scheme: string;
  readonly baseQuant: string;
  readonly version: "v3.1" | "v2.0" | "dynamic";
  readonly badgeLabel: string;
  readonly effectiveBpw: number;
  readonly layerOverrides: readonly DynamicLayerOverride[];
  readonly highPrecisionOverrideCount: number;
  readonly hasExplicitOverrideMap: boolean;
  readonly summary: string;
}

export const UD_TOKEN_REGEX = /\b(UD[-_](?:IQ[1-4]_(?:XXS|XS|S|M|NL)|Q[2-8]_K(?:_(?:XL|L|M|S))?|Q[458]_0))\b/iu;
const VALID_GGUF_TYPE = /^(?:IQ[1-4]_(?:XXS|XS|S|M|NL)|Q[2-8]_K(?:_(?:XL|L|M|S))?|Q[458]_[01]|TQ[12]_0|BF16|F16|F32)$/iu;

export function canonicalizeUdKey(token: string): string {
  return token.trim().toUpperCase().replace(/-/gu, "_");
}

export function displayUdScheme(key: string): string {
  return key.replace(/^UD_/u, "UD-");
}

function classifyLayerRole(target: string): DynamicLayerRole {
  const lower = target.toLowerCase();
  if (/(?:token_embd|embed_tokens|wte)/u.test(lower)) return "embedding";
  if (/(?:^output\.|lm_head)/u.test(lower)) return "lm-head";
  if (/(?:ffn_gate_inp|router|mlp\.gate\b)/u.test(lower)) return "router";
  if (/(?:_exps|experts)/u.test(lower)) return "experts";
  if (/(?:attn_|self_attn|q_proj|k_proj|v_proj|o_proj)/u.test(lower)) return "attention";
  if (/(?:ffn_|mlp\.|down_proj|up_proj|gate_proj)/u.test(lower)) return "mlp";
  if (/(?:norm|ln_)/u.test(lower)) return "norm";
  return "other";
}

function quantBitsOrder(quant: string): number {
  const key = canonicalizeUdKey(quant);
  return UNSLOTH_DYNAMIC_BPW[key] ?? quantizationBitsPerWeight(key) ?? quantizationBitsPerWeight(key.replace(/_XL$/u, "_M")) ?? 4.5;
}

function parseOverrideObject(raw: unknown, source: "metadata" | "card"): DynamicLayerOverride[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const overrides: DynamicLayerOverride[] = [];
  for (const [target, value] of Object.entries(raw as Record<string, unknown>)) {
    const precision = typeof value === "string" ? value.trim().toUpperCase() : "";
    if (!target.trim() || !VALID_GGUF_TYPE.test(precision)) continue;
    overrides.push({ target: target.trim(), role: classifyLayerRole(target), precision, source });
  }
  return overrides;
}

function extractMetadataOverrides(metadata: Readonly<Record<string, unknown>> | null | undefined): DynamicLayerOverride[] {
  if (!metadata) return [];
  const overrides: DynamicLayerOverride[] = [];
  const seen = new Set<string>();
  const add = (items: readonly DynamicLayerOverride[]) => {
    for (const item of items) {
      const key = `${item.target}=${item.precision}`;
      if (seen.has(key)) continue;
      seen.add(key);
      overrides.push(item);
    }
  };
  for (const containerKey of ["unsloth.layer_overrides", "unsloth.tensor_overrides", "quantize.tensor_types", "layer_overrides"]) {
    const raw = metadata[containerKey];
    if (typeof raw === "string") {
      try {
        add(parseOverrideObject(JSON.parse(raw), "metadata"));
      } catch {
        // Ignore malformed override JSON gracefully.
      }
    } else if (raw && typeof raw === "object") {
      add(parseOverrideObject(raw, "metadata"));
    }
  }
  for (const [key, value] of Object.entries(metadata)) {
    if (typeof value !== "string") continue;
    const prefixMatch = /^(?:unsloth\.override|tensor_type|layer_precision)\.(.+)$/iu.exec(key);
    const target = prefixMatch ? prefixMatch[1]! : /\.(?:weight|bias)$/u.test(key) ? key : null;
    if (!target) continue;
    const precision = value.trim().toUpperCase();
    if (!VALID_GGUF_TYPE.test(precision)) continue;
    add([{ target, role: classifyLayerRole(target), precision, source: "metadata" }]);
  }
  return overrides;
}

function extractCardOverrides(card: string | null | undefined): DynamicLayerOverride[] {
  if (!card) return [];
  const overrides: DynamicLayerOverride[] = [];
  const seen = new Set<string>();
  const add = (target: string, precision: string) => {
    const cleanTarget = target.trim().replace(/^["'`]|["'`]$/gu, "");
    const cleanPrecision = precision.trim().toUpperCase();
    if (!cleanTarget || !VALID_GGUF_TYPE.test(cleanPrecision)) return;
    const key = `${cleanTarget}=${cleanPrecision}`;
    if (seen.has(key)) return;
    seen.add(key);
    overrides.push({ target: cleanTarget, role: classifyLayerRole(cleanTarget), precision: cleanPrecision, source: "card" });
  };
  const cliPattern = /(?:--tensor-type|-ot)\s+["']?([A-Za-z0-9_.*\\^$()|-]+)=([A-Za-z0-9_]+)["']?/gu;
  for (const match of card.matchAll(cliPattern)) add(match[1]!, match[2]!);
  const jsonPairPattern = /"((?:token_embd|output|blk\.[^"]+|model\.[^"]+)\.(?:weight|bias))"\s*:\s*"([A-Za-z0-9_]+)"/gu;
  for (const match of card.matchAll(jsonPairPattern)) add(match[1]!, match[2]!);
  return overrides;
}

function detectUnslothVersion(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  card: string | null | undefined,
  explicitOverrides: readonly DynamicLayerOverride[],
): "v3.1" | "v2.0" | "dynamic" {
  const versionFields = [
    metadata?.["unsloth.dynamic.version"],
    metadata?.["unsloth.version"],
    metadata?.["dynamic_quant_version"],
    metadata?.["general.quantization_version"],
  ]
    .filter((v): v is string | number => typeof v === "string" || typeof v === "number")
    .map((v) => String(v).toLowerCase());
  if (versionFields.some((v) => /3\.1|v3\.1/u.test(v))) return "v3.1";
  if (versionFields.some((v) => /2\.0|v2\.0/u.test(v))) return "v2.0";
  if (card) {
    if (/unsloth\s+dynamic\s*v?3\.1|dynamic\s*v?3\.1/iu.test(card)) return "v3.1";
    if (/unsloth\s+dynamic\s*v?2\.0|dynamic\s*v?2\.0/iu.test(card)) return "v2.0";
  }
  return explicitOverrides.length > 0 ? "v3.1" : "dynamic";
}

function defaultDynamicOverrides(baseQuant: string): DynamicLayerOverride[] {
  const isXl = baseQuant.endsWith("_XL");
  return [
    { target: "token_embd.weight", role: "embedding", precision: isXl ? "Q8_0" : "Q6_K", source: "profile-default" },
    { target: "output.weight", role: "lm-head", precision: isXl ? "Q8_0" : "Q6_K", source: "profile-default" },
    { target: "blk.*.ffn_down", role: "mlp", precision: isXl ? "Q6_K" : "Q4_K_M", source: "profile-default" },
  ];
}

export function parseUnslothDynamicMetadata(input: {
  readonly quantization?: string | null;
  readonly variantName?: string | null;
  readonly repositoryId?: string | null;
  readonly card?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}): UnslothDynamicMetadata | null {
  const haystack = [input.quantization ?? "", input.variantName ?? ""].join(" ");
  const tokenMatch = UD_TOKEN_REGEX.exec(haystack);
  const hasStaticQuant = !tokenMatch && /\b(?:IQ[1-4]_(?:XXS|XS|S|M|NL)|Q[2-8]_K(?:_(?:XL|L|M|S))?|Q[458]_[01]|TQ[12]_0|BF16|F16|F32)\b/iu.test(haystack);
  const metadataOverrides = extractMetadataOverrides(input.metadata);
  const cardOverrides = extractCardOverrides(input.card);
  const explicitOverrides = [...metadataOverrides, ...cardOverrides];
  const explicitMetadataV31 = /3\.1/u.test(String(input.metadata?.["unsloth.dynamic.version"] ?? ""));
  const explicitCardV31 = Boolean(input.card && /unsloth\s+dynamic\s*v?3\.1|dynamic\s*v?3\.1/iu.test(input.card));
  // Do not mis-badge a plain static GGUF variant (e.g. Q4_0) merely because the shared repo README mentions Dynamic V3.1.
  if (!tokenMatch && (hasStaticQuant ? !(explicitMetadataV31 && metadataOverrides.length > 0) : !((explicitMetadataV31 || explicitCardV31) && explicitOverrides.length > 0))) {
    return null;
  }

  const key = tokenMatch ? canonicalizeUdKey(tokenMatch[1]!) : "UD_Q4_K_XL";
  const scheme = displayUdScheme(key);
  const baseQuant = key.replace(/^UD_/u, "");
  const version = detectUnslothVersion(input.metadata, input.card, explicitOverrides);
  const effectiveBpw = UNSLOTH_DYNAMIC_BPW[key] ?? quantBitsOrder(baseQuant);
  const layerOverrides = explicitOverrides.length > 0 ? explicitOverrides : defaultDynamicOverrides(baseQuant);
  const baseOrder = quantBitsOrder(baseQuant);
  const highPrecisionOverrideCount = layerOverrides.filter((item) => quantBitsOrder(item.precision) > baseOrder - 0.1).length;
  const badgeLabel = version === "v3.1" ? "Dynamic V3.1" : version === "v2.0" ? "Dynamic V2.0" : "Unsloth Dynamic";
  const summary =
    explicitOverrides.length > 0
      ? `${badgeLabel} (${scheme}, ~${effectiveBpw.toFixed(2)} bpw) with ${explicitOverrides.length} parsed per-layer precision override${explicitOverrides.length === 1 ? "" : "s"}.`
      : `${badgeLabel} (${scheme}, ~${effectiveBpw.toFixed(2)} bpw) preserves sensitive embeddings, output, and projection layers above the base quant.`;
  return {
    detected: true,
    scheme,
    baseQuant,
    version,
    badgeLabel,
    effectiveBpw,
    layerOverrides,
    highPrecisionOverrideCount,
    hasExplicitOverrideMap: explicitOverrides.length > 0,
    summary,
  };
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Context-aware `--profile fast` vs. `strict` engine profile router and receipt provenance
// (`#3396`, specs/council-cpu-cli-proof-and-owner-preflight.md). Pure: no filesystem or clock side effects.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const ENGINE_EXECUTION_PROFILES = ["fast", "strict"] as const;
export type EngineExecutionProfile = (typeof ENGINE_EXECUTION_PROFILES)[number];

export const STRICT_LOCKED_WORKLOADS = [
  "verification",
  "benchmark_certification",
  "sealed_eval",
  "financial_deterministic",
  "tool_contract_test",
  "regression_comparison",
  "parity_receipt",
] as const;
export type StrictLockedWorkload = (typeof STRICT_LOCKED_WORKLOADS)[number];

export const INTERACTIVE_WORKLOADS = [
  "interactive_chat",
  "interactive_coding",
  "drafting",
  "fim_autocomplete",
] as const;
export type InteractiveWorkload = (typeof INTERACTIVE_WORKLOADS)[number];

export type EngineProfileWorkload = StrictLockedWorkload | InteractiveWorkload;

export const engineProfileWorkloadSchema = z.enum([
  ...STRICT_LOCKED_WORKLOADS,
  ...INTERACTIVE_WORKLOADS,
]);

export const engineProfileResolutionRequestSchema = z
  .object({
    workload: engineProfileWorkloadSchema,
    explicitOverride: z.enum(ENGINE_EXECUTION_PROFILES).optional(),
    overrideBy: z.string().trim().min(1).max(200).optional(),
    fastOptIn: z.boolean().optional(),
    allowStrictOverride: z.boolean().optional(),
    issuedAt: z.string().datetime().optional(),
    signingSecret: z.string().min(1).max(512).optional(),
  })
  .strict();

export type EngineProfileResolutionRequest = z.infer<typeof engineProfileResolutionRequestSchema>;

export const engineProfileReceiptSchema = z
  .object({
    schemaVersion: z.literal("engine_profile_receipt_v1"),
    profile: z.enum(ENGINE_EXECUTION_PROFILES),
    executionProfile: z.enum(ENGINE_EXECUTION_PROFILES),
    workload: engineProfileWorkloadSchema,
    autoSelected: z.boolean(),
    determinismLocked: z.boolean(),
    reason: z.string().min(1).max(500),
    overrideBy: z.string().min(1).max(200).nullable(),
    issuedAt: z.string().datetime(),
    receiptSha256: z.string().regex(/^[0-9a-f]{64}$/u),
    signatureHmacSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  })
  .strict();

export type EngineProfileReceipt = z.infer<typeof engineProfileReceiptSchema>;

export type EngineProfileResolutionResult =
  | {
      readonly ok: true;
      readonly profile: EngineExecutionProfile;
      readonly cliFlag: "--profile fast" | "--profile strict";
      readonly receipt: EngineProfileReceipt;
    }
  | {
      readonly ok: false;
      readonly code: "invalid_request" | "strict_profile_locked";
      readonly message: string;
    };

const STRICT_SET = new Set<string>(STRICT_LOCKED_WORKLOADS);

export function isStrictLockedWorkload(workload: EngineProfileWorkload): workload is StrictLockedWorkload {
  return STRICT_SET.has(workload);
}

function canonicalReceiptBody(
  body: Omit<EngineProfileReceipt, "receiptSha256" | "signatureHmacSha256">,
): string {
  return JSON.stringify({
    schemaVersion: body.schemaVersion,
    profile: body.profile,
    executionProfile: body.executionProfile,
    workload: body.workload,
    autoSelected: body.autoSelected,
    determinismLocked: body.determinismLocked,
    reason: body.reason,
    overrideBy: body.overrideBy,
    issuedAt: body.issuedAt,
  });
}

function signPayload(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

function createProvenanceReceipt(params: {
  profile: EngineExecutionProfile;
  workload: EngineProfileWorkload;
  autoSelected: boolean;
  determinismLocked: boolean;
  reason: string;
  overrideBy: string | null;
  issuedAt: string;
  signingSecret?: string;
}): EngineProfileReceipt {
  const base = {
    schemaVersion: "engine_profile_receipt_v1" as const,
    profile: params.profile,
    executionProfile: params.profile,
    workload: params.workload,
    autoSelected: params.autoSelected,
    determinismLocked: params.determinismLocked,
    reason: params.reason,
    overrideBy: params.overrideBy,
    issuedAt: params.issuedAt,
  };
  const canonical = canonicalReceiptBody(base);
  const receiptSha256 = createHash("sha256").update(canonical, "utf8").digest("hex");
  const signatureHmacSha256 = params.signingSecret
    ? signPayload(`${canonical}:${receiptSha256}`, params.signingSecret)
    : undefined;
  return {
    ...base,
    receiptSha256,
    ...(signatureHmacSha256 ? { signatureHmacSha256 } : {}),
  };
}

/**
 * Resolves `--profile fast` vs. `strict` deterministically based on workload context and explicit
 * overrides, refusing silent `fast` drift on strict-locked workloads.
 */
export function resolveEngineProfile(
  rawRequest: EngineProfileResolutionRequest,
): EngineProfileResolutionResult {
  const parsed = engineProfileResolutionRequestSchema.safeParse(rawRequest);
  if (!parsed.success) {
    return {
      ok: false,
      code: "invalid_request",
      message: parsed.error.issues.map((issue) => issue.message).join("; "),
    };
  }
  const req = parsed.data;
  const issuedAt = req.issuedAt ?? new Date(0).toISOString();
  const strictLocked = isStrictLockedWorkload(req.workload);

  if (strictLocked) {
    if (req.explicitOverride === "fast") {
      if (req.allowStrictOverride !== true || !req.overrideBy) {
        return {
          ok: false,
          code: "strict_profile_locked",
          message: `Workload '${req.workload}' locks bit-exact strict execution; overriding to fast requires allowStrictOverride=true and a non-empty overrideBy identity.`,
        };
      }
      const receipt = createProvenanceReceipt({
        profile: "fast",
        workload: req.workload,
        autoSelected: false,
        determinismLocked: false,
        reason: `Explicit strict-workload override to fast for '${req.workload}' by '${req.overrideBy}'.`,
        overrideBy: req.overrideBy,
        issuedAt,
        signingSecret: req.signingSecret,
      });
      return { ok: true, profile: "fast", cliFlag: "--profile fast", receipt };
    }

    const autoSelected = req.explicitOverride !== "strict";
    const receipt = createProvenanceReceipt({
      profile: "strict",
      workload: req.workload,
      autoSelected,
      determinismLocked: true,
      reason: autoSelected
        ? `Auto-selected bit-exact strict profile for '${req.workload}' workload.`
        : `Explicitly confirmed strict profile for '${req.workload}' workload.`,
      overrideBy: autoSelected ? null : (req.overrideBy ?? "explicit-flag"),
      issuedAt,
      signingSecret: req.signingSecret,
    });
    return { ok: true, profile: "strict", cliFlag: "--profile strict", receipt };
  }

  if (req.explicitOverride) {
    const receipt = createProvenanceReceipt({
      profile: req.explicitOverride,
      workload: req.workload,
      autoSelected: false,
      determinismLocked: req.explicitOverride === "strict",
      reason: `Explicitly selected '${req.explicitOverride}' profile for interactive workload '${req.workload}'.`,
      overrideBy: req.overrideBy ?? "explicit-flag",
      issuedAt,
      signingSecret: req.signingSecret,
    });
    return {
      ok: true,
      profile: req.explicitOverride,
      cliFlag: req.explicitOverride === "fast" ? "--profile fast" : "--profile strict",
      receipt,
    };
  }

  const useFast = req.fastOptIn !== false;
  const profile: EngineExecutionProfile = useFast ? "fast" : "strict";
  const receipt = createProvenanceReceipt({
    profile,
    workload: req.workload,
    autoSelected: true,
    determinismLocked: !useFast,
    reason: useFast
      ? `Auto-selected fast profile for interactive workload '${req.workload}'.`
      : `Auto-selected strict profile for '${req.workload}' because fastOptIn=false.`,
    overrideBy: null,
    issuedAt,
    signingSecret: req.signingSecret,
  });
  return {
    ok: true,
    profile,
    cliFlag: profile === "fast" ? "--profile fast" : "--profile strict",
    receipt,
  };
}

/** Verifies receipt integrity (SHA-256 digest and optional HMAC-SHA256 signature) fail-closed. */
export function verifyEngineProfileReceipt(
  rawReceipt: unknown,
  signingSecret?: string,
): { readonly valid: true; readonly receipt: EngineProfileReceipt } | { readonly valid: false; readonly reason: string } {
  const parsed = engineProfileReceiptSchema.safeParse(rawReceipt);
  if (!parsed.success) {
    return { valid: false, reason: "Malformed engine profile receipt schema." };
  }
  const receipt = parsed.data;
  if (receipt.profile !== receipt.executionProfile) {
    return { valid: false, reason: "Receipt profile and executionProfile disagree." };
  }
  const canonical = canonicalReceiptBody(receipt);
  const expectedSha = createHash("sha256").update(canonical, "utf8").digest("hex");
  if (expectedSha !== receipt.receiptSha256) {
    return { valid: false, reason: "Receipt SHA-256 digest mismatch." };
  }
  if (signingSecret !== undefined) {
    if (!receipt.signatureHmacSha256) {
      return { valid: false, reason: "Signed receipt required but signatureHmacSha256 is missing." };
    }
    const expectedSig = signPayload(`${canonical}:${receipt.receiptSha256}`, signingSecret);
    const actualBuf = Buffer.from(receipt.signatureHmacSha256, "hex");
    const expectedBuf = Buffer.from(expectedSig, "hex");
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      return { valid: false, reason: "Receipt HMAC-SHA256 signature mismatch." };
    }
  }
  return { valid: true, receipt };
}

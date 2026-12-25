// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Semantic `blockedKind` dialog status resolver for desktop approval/permission/question surfaces
// (row #3401, specs/council-cpu-cli-proof-and-owner-preflight.md).
import {
  normalizeBlockedKind,
  type BlockedDialogKind,
} from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";

export interface BlockedKindStatusPresentation {
  readonly blockedKind: BlockedDialogKind;
  readonly label: string;
  readonly statusText: string;
}

/**
 * Normalizes an explicit `blockedKind` (including Pi-style aliases `permission -> approval` and
 * `login -> credential`) via the shared fail-closed validator; returns `null` when absent or invalid.
 */
export function tryNormalizeBlockedKind(input: unknown): BlockedDialogKind | null {
  if (input === undefined || input === null) return null;
  try {
    return normalizeBlockedKind(input);
  } catch {
    return null;
  }
}

const BLOCKED_KIND_COPY: Record<BlockedDialogKind, { readonly label: string; readonly statusText: string }> = {
  approval: {
    label: "Approval required",
    statusText: "Blocked waiting for approval",
  },
  credential: {
    label: "Credential required",
    statusText: "Blocked waiting for credential",
  },
  sandbox: {
    label: "Sandbox approval",
    statusText: "Blocked waiting for sandbox approval",
  },
  network: {
    label: "Network access",
    statusText: "Blocked waiting for network access approval",
  },
  policy: {
    label: "Policy approval",
    statusText: "Blocked waiting for policy approval",
  },
  owner_prerequisite: {
    label: "Owner action required",
    statusText: "Blocked waiting for owner prerequisite",
  },
  question: {
    label: "Question",
    statusText: "Blocked waiting for your answer",
  },
};

/**
 * Resolves the canonical `blockedKind` and accessible status wording for a blocking dialog.
 * Explicit valid `blockedKind` (or Pi-style alias) always wins; unknown/invalid values fail closed
 * to the deterministic dialog fallback.
 */
export function resolveBlockedKindStatus(options: {
  blockedKind?: unknown;
  fallback: BlockedDialogKind;
  planApproval?: boolean;
}): BlockedKindStatusPresentation {
  const normalized = tryNormalizeBlockedKind(options.blockedKind);
  const blockedKind = normalized ?? options.fallback;
  if (options.planApproval && blockedKind === "approval") {
    return {
      blockedKind: "approval",
      label: "Plan approval",
      statusText: "Blocked waiting for plan approval",
    };
  }
  const copy = BLOCKED_KIND_COPY[blockedKind];
  return {
    blockedKind,
    label: copy.label,
    statusText: copy.statusText,
  };
}

/**
 * Infers a deterministic canonical `BlockedDialogKind` for a permission request that does not carry
 * an explicit `blockedKind` field.
 */
export function inferPermissionBlockedKind(params: {
  kind?: string;
  reason?: string;
  raw?: unknown;
}): BlockedDialogKind {
  const kind = (params.kind ?? "").trim().toLowerCase();
  const reason = (params.reason ?? "").trim().toLowerCase();
  const rawRecord =
    typeof params.raw === "object" && params.raw !== null && !Array.isArray(params.raw)
      ? (params.raw as Record<string, unknown>)
      : null;
  const rawActionKind =
    typeof rawRecord?.actionKind === "string" ? rawRecord.actionKind.toLowerCase() : "";

  if (
    kind.includes("secret") ||
    kind.includes("credential") ||
    kind.includes("account_connector") ||
    kind.includes("login") ||
    reason.includes("secret") ||
    reason.includes("credential") ||
    reason.includes("password") ||
    rawActionKind.includes("password") ||
    rawActionKind.includes("account")
  ) {
    return "credential";
  }

  if (
    kind === "webfetch" ||
    kind === "websearch" ||
    kind.includes("network") ||
    reason.includes("network access") ||
    reason.includes("external host")
  ) {
    return "network";
  }

  if (
    kind.includes("sandbox") ||
    reason.includes("sandbox") ||
    reason.includes("outside the project") ||
    reason.includes("outside project")
  ) {
    return "sandbox";
  }

  if (
    kind.includes("hook") ||
    kind.includes("policy") ||
    kind.includes("plugin") ||
    reason.includes("policy")
  ) {
    return "policy";
  }

  return "approval";
}

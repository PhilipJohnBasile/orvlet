// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { BlockedDialogKind } from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import { cn } from "@/components/lib/utils.js";
import { resolveBlockedKindStatus } from "@/lib/blockedKindStatus.js";

export interface BlockedKindStatusBadgeProps {
  /** Optional explicit blockedKind (canonical or Pi-style alias); falls back deterministically when absent or invalid. */
  blockedKind?: unknown;
  /** Deterministic semantic fallback for the dialog surface. */
  fallback: BlockedDialogKind;
  /** Renders "Plan approval" copy while retaining canonical `blockedKind="approval"`. */
  planApproval?: boolean;
  className?: string;
}

/**
 * Accessible status capsule identifying why a turn is blocked (`approval`, `credential`, `sandbox`,
 * `network`, `policy`, `owner_prerequisite`, or `question`). Uses DESIGN.md semantic blocking tokens.
 */
export function BlockedKindStatusBadge({
  blockedKind,
  fallback,
  planApproval = false,
  className,
}: BlockedKindStatusBadgeProps) {
  const presentation = resolveBlockedKindStatus({
    blockedKind,
    fallback,
    planApproval,
  });

  return (
    <span
      role="status"
      aria-label={presentation.statusText}
      title={presentation.statusText}
      data-testid="blocked-kind-status"
      data-blocked-kind={presentation.blockedKind}
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border border-transparent bg-interaction-confirmation-surface px-2 py-0.5 text-ui-xs font-medium leading-4 text-interaction-confirmation-foreground whitespace-nowrap",
        className,
      )}
    >
      {presentation.label}
    </span>
  );
}

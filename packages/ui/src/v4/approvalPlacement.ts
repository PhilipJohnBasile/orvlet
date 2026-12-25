// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { ConversationRow, PendingInteraction } from "@orvlet/shared/orvlet-protocol-v4";

/** Where a pending approval or question renders: under its tool call, or docked above the composer. */
export type ApprovalPlacement =
  | { mode: "inline"; toolCallId: string }
  | { mode: "docked"; reason: "no-anchor" | "anchor-offscreen" | "no-tool-call" };

export interface ApprovalPlacementInput {
  interaction: PendingInteraction;
  rows: readonly ConversationRow[];
  /** Tool call ids whose rows are currently inside the transcript viewport. */
  visibleToolCallIds: ReadonlySet<string>;
}

/** The tool call id a permission or user-input interaction is anchored to, if any. */
export function approvalToolCallId(interaction: PendingInteraction): string | undefined {
  const payload = interaction.payload;
  if (payload.kind !== "permission" && payload.kind !== "userInput") return undefined;
  const id = (payload as { toolCallId?: string }).toolCallId?.trim();
  return id ? id : undefined;
}

/**
 * Pure placement rule for specs/tool-approvals.md "Inline anchored approvals": inline under the owning
 * tool call's header while that call is on screen, docked above the composer otherwise.
 */
export function resolveApprovalPlacement(input: ApprovalPlacementInput): ApprovalPlacement {
  const toolCallId = approvalToolCallId(input.interaction);
  if (!toolCallId) return { mode: "docked", reason: "no-tool-call" };
  const anchored = input.rows.some((row) => row.kind === "toolCall" && row.toolCallId === toolCallId);
  if (!anchored) return { mode: "docked", reason: "no-anchor" };
  if (!input.visibleToolCallIds.has(toolCallId)) return { mode: "docked", reason: "anchor-offscreen" };
  return { mode: "inline", toolCallId };
}

/** Focus guard: an inline prompt may take focus only when nothing in the composer owns it. */
export function mayInlinePromptTakeFocus(active: Element | null, composerRoot: Element | null): boolean {
  if (!active || active === active.ownerDocument.body) return true;
  return !(composerRoot && composerRoot.contains(active));
}

/**
 * Row 2508: a pending question or permission prompt (inline or docked above the composer) never hides the
 * composer, so text can still be typed and queued while it waits. Kept as a function so the rule is testable.
 */
export function composerHiddenByPendingPrompt(_input: {
  blockingRequestId: string | null;
  promptIsInline: boolean;
}): boolean {
  return false;
}

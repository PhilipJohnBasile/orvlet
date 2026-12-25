// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Workspace-scoped persistent Decision Ledger (D-NN) contracts, Markdown export,
// and Wave 5B Claim Capsule bridge (specs/cross-lab-5x5-council.md).
import { z } from "zod";
import type { ClaimCapsule } from "./claim-capsule-types.js";
import { COUNCIL_MAX_SEATS, comparisonModelIdSchema } from "./model-council-config.js";
import {
  CROSS_LAB_MAX_MOTIONS,
  crossLabMotionTallySchema,
  crossLabSeatIdSchema,
} from "./model-council-cross-lab-schemas.js";
import {
  councilMinoritySentinelSchema,
  councilTelemetrySchema,
} from "./model-council-v2.js";

export const decisionIdSchema = z.string().regex(/^D-\d{2,6}$/u);
export type DecisionId = z.infer<typeof decisionIdSchema>;

export const decisionStatusSchema = z.enum([
  "ratified",
  "amended",
  "rejected",
  "deadlocked",
  "superseded",
]);
export type DecisionStatus = z.infer<typeof decisionStatusSchema>;

export const decisionLedgerRosterEntrySchema = z.object({
  seatId: crossLabSeatIdSchema,
  title: z.string().trim().min(1).max(120),
  configuredModel: comparisonModelIdSchema,
  resolvedModel: comparisonModelIdSchema,
  usedFallback: z.boolean().optional(),
  taskId: z.string().min(1).max(128).optional(),
}).strict();
export type DecisionLedgerRosterEntry = z.infer<typeof decisionLedgerRosterEntrySchema>;

export const decisionLedgerEntrySchema = z.object({
  decisionId: decisionIdSchema,
  workspacePath: z.string().min(1).max(4096),
  workspaceIdentity: z.string().max(4096).optional(),
  councilSessionId: z.string().min(1).max(64),
  turnId: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(160),
  status: decisionStatusSchema,
  chairModel: comparisonModelIdSchema,
  roster: z.array(decisionLedgerRosterEntrySchema).min(2).max(COUNCIL_MAX_SEATS),
  motions: z.array(crossLabMotionTallySchema).max(CROSS_LAB_MAX_MOTIONS),
  actionPlan: z.string().max(12_000),
  telemetry: councilTelemetrySchema.optional(),
  minoritySentinel: councilMinoritySentinelSchema.optional(),
  supersedesDecisionId: decisionIdSchema.optional(),
  supersededByDecisionId: decisionIdSchema.optional(),
  claimCapsuleId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
}).strict();
export type DecisionLedgerEntry = z.infer<typeof decisionLedgerEntrySchema>;

export const decisionLedgerFileSchema = z.object({
  version: z.literal(1),
  workspaceKey: z.string().min(1).max(4096),
  nextSequence: z.number().int().min(1),
  entries: z.array(decisionLedgerEntrySchema),
}).strict();
export type DecisionLedgerFile = z.infer<typeof decisionLedgerFileSchema>;

export function formatDecisionId(sequence: number): DecisionId {
  const safe = Math.max(1, Math.floor(sequence));
  return `D-${String(safe).padStart(2, "0")}`;
}

export function deriveDecisionStatus(
  tallies: readonly z.infer<typeof crossLabMotionTallySchema>[],
): Exclude<DecisionStatus, "superseded"> {
  if (tallies.length === 0) return "deadlocked";
  if (tallies.some((tally) => tally.outcome === "ratified_with_amendments")) return "amended";
  if (tallies.some((tally) => tally.outcome === "ratified")) return "ratified";
  if (tallies.every((tally) => tally.outcome === "rejected")) return "rejected";
  return "deadlocked";
}

function escapeCell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll(/\r?\n/gu, " ");
}

/** Deterministic Markdown export suitable for `docs/DECISION_LEDGER.md`. */
export function renderDecisionLedgerMarkdown(
  entries: readonly DecisionLedgerEntry[],
  workspaceLabel?: string,
): string {
  const heading = workspaceLabel
    ? `# Decision Ledger · ${workspaceLabel}`
    : "# Decision Ledger";
  if (entries.length === 0) {
    return `${heading}\n\nNo council decisions have been ratified for this workspace yet.\n`;
  }
  const summaryRows = [
    "| ID | Title | Status | Motions | Effective Votes | Date |",
    "| --- | --- | --- | --- | --- | --- |",
    ...entries.map((entry) => {
      const ratified = entry.motions.filter((m) => m.outcome === "ratified" || m.outcome === "ratified_with_amendments").length;
      const eff = entry.telemetry
        ? `${entry.telemetry.effectiveVotes.toFixed(1)}/${entry.telemetry.seatCount}`
        : "—";
      const isoDate = new Date(entry.createdAt).toISOString().slice(0, 10);
      return `| ${entry.decisionId} | ${escapeCell(entry.title)} | ${entry.status} | ${ratified}/${entry.motions.length} | ${eff} | ${isoDate} |`;
    }),
  ].join("\n");

  const sections = entries.map((entry) => {
    const motionLines = entry.motions.map((motion) => {
      const parts = [
        `- **${motion.motionId} — ${motion.title}** (${motion.outcome}, YES ${motion.yesCount} / AMEND ${motion.amendCount} / NO ${motion.noCount}): ${motion.proposal}`,
      ];
      if (motion.acceptedAmendments.length) {
        parts.push(`  - Amendments: ${motion.acceptedAmendments.join("; ")}`);
      }
      if (motion.mergedAcceptanceGates.length) {
        parts.push(`  - Acceptance gates: ${motion.mergedAcceptanceGates.join("; ")}`);
      }
      if (motion.mergedKillSwitches.length) {
        parts.push(`  - Kill-switches: ${motion.mergedKillSwitches.join("; ")}`);
      }
      return parts.join("\n");
    }).join("\n");
    const rosterLines = entry.roster.map((seat) =>
      `- ${seat.seatId} (${seat.title}): \`${seat.resolvedModel}\`${seat.usedFallback ? ` (fallback from \`${seat.configuredModel}\`)` : ""}${seat.taskId ? ` · transcript \`${seat.taskId}\`` : ""}`,
    ).join("\n");
    const supersedeNote = entry.supersededByDecisionId
      ? `\nSuperseded by: **${entry.supersededByDecisionId}**`
      : entry.supersedesDecisionId
        ? `\nSupersedes: **${entry.supersedesDecisionId}**`
        : "";
    return [
      `## ${entry.decisionId} — ${entry.title}`,
      `Status: **${entry.status}** · Chair: \`${entry.chairModel}\` · Council session: \`${entry.councilSessionId}\`${supersedeNote}`,
      `### Action plan\n\n${entry.actionPlan}`,
      `### Motions\n\n${motionLines || "No motions recorded."}`,
      `### Council seats & transcripts\n\n${rosterLines}`,
    ].join("\n\n");
  });

  return `${heading}\n\n${summaryRows}\n\n${sections.join("\n\n---\n\n")}\n`;
}

function slugifyCapsuleId(decisionId: string, title: string): string {
  const base = `${decisionId}-${title}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 63);
  return /^[a-z0-9]/u.test(base) ? base : `council-${decisionId.toLowerCase()}`;
}

/**
 * Exports a ratified Decision Ledger entry as a valid Wave 5B Pre-Registered Claim Capsule
 * (`packages/shared/src/claim-capsule.ts`). Defaults to `"registered"` when `registeredAt` is
 * supplied (or `entry.createdAt`), pre-filling decision rules, acceptance gates, and kill-switches.
 */
export function buildClaimCapsuleFromDecision(
  entry: DecisionLedgerEntry,
  options?: {
    candidateRevision?: string;
    rerunCommand?: string;
    registeredAtIso?: string;
    positiveControl?: string;
  },
): ClaimCapsule {
  const gates = [...new Set(entry.motions.flatMap((m) => m.mergedAcceptanceGates))];
  const killSwitches = [...new Set(entry.motions.flatMap((m) => m.mergedKillSwitches))];
  const decisionRule = [
    gates.length ? `Acceptance gates: ${gates.join("; ")}.` : "Verify all ratified motions pass end-to-end.",
    killSwitches.length ? `Kill-switches: ${killSwitches.join("; ")}.` : "",
  ].filter(Boolean).join(" ");
  const registeredAt = options?.registeredAtIso ?? new Date(entry.createdAt).toISOString();
  const positiveControl =
    options?.positiveControl?.trim() ||
    "Known failing baseline or synthetic mutant fails the pre-registered acceptance gate before candidate changes pass.";
  const rerunCommand =
    options?.rerunCommand?.trim() ||
    `pnpm typecheck && pnpm lint && pnpm architecture:check # Council ${entry.decisionId}`;
  return {
    version: 1,
    capsule: entry.claimCapsuleId ?? slugifyCapsuleId(entry.decisionId, entry.title),
    state: "registered",
    title: `${entry.decisionId}: ${entry.title}`,
    claim: entry.actionPlan.trim() || entry.motions.map((m) => `${m.motionId}: ${m.proposal}`).join(" "),
    registered: {
      decisionRule,
      registeredAt,
      positiveControl,
    },
    environment: {
      source: "orvlet-cross-lab-5x5-council",
      decisionId: entry.decisionId,
      councilSessionId: entry.councilSessionId,
      turnId: entry.turnId,
      chairModel: entry.chairModel,
      seatCount: entry.roster.length,
      ...(entry.telemetry
        ? {
            effectiveVotes: entry.telemetry.effectiveVotes,
            familyDiversityCount: entry.telemetry.familyDiversityCount,
          }
        : {}),
    },
    rerun: {
      command: rerunCommand,
      workingDirectory: entry.workspacePath,
      notes: `Generated from Decision Ledger ${entry.decisionId} (${entry.status}).`,
    },
    ...(options?.candidateRevision?.trim()
      ? {
          governance: {
            candidateRevision: options.candidateRevision.trim(),
            gateId: entry.decisionId,
          },
        }
      : {}),
  };
}

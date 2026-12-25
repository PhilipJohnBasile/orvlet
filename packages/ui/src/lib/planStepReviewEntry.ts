// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Plan-step reviews in the Review pane (specs/plan-step-review.md): turns the records the Local Host
// publishes into an entry of the change review store (the store the manual reviewer uses), with each
// finding anchored to the patch the reviewer read and tagged with its step. Pure.
import type { ChangeReviewFinding } from "@orvlet/shared/change-review";
import {
  planStepFindingToChangeReviewFinding,
  type PlanStepReviewRecord,
} from "@orvlet/shared/plan-step-review";
import { anchorChangeReviewFindings, type AnchoredChangeReviewFinding, type ReviewedFileRecord } from "@/lib/changeReview.js";
import type { ChangeReviewEntry } from "@/lib/changeReviewStore.js";

export const PLAN_STEP_REVIEW_OPERATION_ID = "plan-step-reviews";

/** Store key of a project's plan-step reviews: the workspace key plus a fixed source name. */
export function getPlanStepReviewKey(params: { workspacePath: string; workspaceIdentity?: string | null }): string {
  return `${params.workspaceIdentity?.trim() || params.workspacePath}\u0000plan-step`;
}

/** The job a record belongs to: records of one step share the id before the last colon. */
function jobOf(record: PlanStepReviewRecord): string {
  return record.id.slice(0, record.id.lastIndexOf(":"));
}

/** The newest record of each step's review, oldest step first. Earlier rounds are superseded. */
export function latestPlanStepRecords(records: readonly PlanStepReviewRecord[]): PlanStepReviewRecord[] {
  const latest = new Map<string, PlanStepReviewRecord>();
  for (const record of records) {
    const job = jobOf(record);
    const current = latest.get(job);
    if (!current || record.round >= current.round) latest.set(job, record);
  }
  return [...latest.values()].sort((a, b) => a.at - b.at);
}

export function buildPlanStepReviewEntry(input: {
  key: string;
  records: readonly PlanStepReviewRecord[];
  previous?: Pick<ChangeReviewEntry, "dismissedIds" | "sentIds"> | null;
  now: number;
}): ChangeReviewEntry {
  const latest = latestPlanStepRecords(input.records);
  const reviewed: ReviewedFileRecord[] = [];
  const findings: AnchoredChangeReviewFinding[] = [];
  let droppedCount = 0;
  let usageModel: ChangeReviewEntry["model"] = null;
  for (const record of latest) {
    const recordFiles: ReviewedFileRecord[] = (record.files ?? []).map((file) => ({
      changePath: `${record.id}\u0000${file.path}`,
      displayPath: file.path,
      patch: file.patch,
      fingerprint: `plan-step:${record.id}:${file.path}`,
    }));
    reviewed.push(...recordFiles);
    if (record.model) usageModel = record.model;
    if (!record.verdict || (record.status !== "changes-requested" && record.status !== "fix-rounds-exhausted" && record.status !== "approved")) continue;
    const mapped: ChangeReviewFinding[] = record.verdict.findings.map((finding) => planStepFindingToChangeReviewFinding(finding, record.step));
    const anchored = anchorChangeReviewFindings(mapped, recordFiles);
    droppedCount += anchored.droppedCount;
    anchored.findings.forEach((finding, index) => findings.push({ ...finding, id: `${record.id}#${index}` }));
  }
  // The guide rail follows the newest finished step review that gave a reading order (its summary comes with it).
  const guided = [...latest].reverse().find((record) => (record.verdict?.readingOrder?.length ?? 0) > 0);
  const running = latest.some((record) => record.status === "reviewing");
  const ids = new Set(findings.map((finding) => finding.id));
  return {
    key: input.key,
    operationId: PLAN_STEP_REVIEW_OPERATION_ID,
    status: running ? "running" : "done",
    startedAt: latest[0]?.at ?? input.now,
    finishedAt: running ? null : (latest[latest.length - 1]?.at ?? input.now),
    phase: "reviewing",
    detail: null,
    sourceLabel: "finished plan steps",
    reviewed,
    skipped: [],
    findings,
    droppedCount,
    dismissedIds: (input.previous?.dismissedIds ?? []).filter((id) => ids.has(id)),
    sentIds: (input.previous?.sentIds ?? []).filter((id) => ids.has(id)),
    usage: null,
    costUsd: undefined,
    model: usageModel,
    summary: guided?.verdict?.summary || null,
    readingOrder: guided?.verdict?.readingOrder ?? null,
    reviewers: null,
    consensus: null,
    reviewRules: null,
    simplifyEdits: [],
    editStates: {},
    error: null,
  };
}

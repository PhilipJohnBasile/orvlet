// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/**
 * The task evidence projection (specs/evidence-graph.md): builds the revision-bound evidence graph
 * of one task from what its owners already recorded — the Local Host task loop's repair receipts
 * (deterministic check receipts), the current Git observation of the workspace (verified source
 * object metadata) and the project's memory files (model-written assertions) — and evaluates
 * readiness for the current revision. Pure and derived: it stores nothing, admits nothing and
 * never changes what its sources recorded.
 */
import {
  buildEvidenceGraph,
  evaluateReadiness,
  workspaceKey,
  type EvidenceAuthority,
  type EvidenceEdge,
  type EvidenceGraphIssue,
  type EvidenceNode,
  type ReadinessResult,
} from "./evidence-graph.js";
import type { RepairReceipt, RepairSourceObservation, RepairStageObservation } from "./repair-receipts.js";

export interface EvidenceMemoryItem {
  /** Memory file name inside the project's memory folder. */
  name: string;
  updatedAt: number;
}

export interface TaskEvidenceInput {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** The task's repair receipts, oldest first, as the receipt owner returned them. */
  receipts: readonly RepairReceipt[];
  /** The workspace now. */
  source: RepairSourceObservation;
  /** Memory files of this project's memory folder (same workspace key). */
  memory: readonly EvidenceMemoryItem[];
  /** SHA-256 of a text (the caller's crypto; this module has none). */
  hashText: (text: string) => string;
}

/** A node as the evidence view shows it. */
export interface TaskEvidenceNodeView {
  id: string;
  kind: EvidenceNode["kind"];
  authority: EvidenceAuthority;
  label: string;
  observedAt: number;
  revision: string | null;
  check: string | null;
  status: EvidenceNode["status"] | null;
  executedSha: string | null;
  trustedValidatedSha: string | null;
  logHash: string | null;
  enumeration: { verified: boolean; complete: boolean } | null;
  supersededBy: string | null;
}

export interface TaskEvidenceResult {
  taskId: string;
  workspaceKey: string;
  currentRevision: string | null;
  dirty: boolean | null;
  /** The checks of the task's latest declared repair check (its stages). */
  requiredChecks: string[];
  nodes: TaskEvidenceNodeView[];
  edges: { from: string; to: string; relation: EvidenceEdge["relation"]; authority: EvidenceAuthority }[];
  issues: EvidenceGraphIssue[];
  readiness: ReadinessResult;
  /** Receipts of another workspace key were left out (never merged, even when paths match). */
  foreignReceipts: number;
  /** What the sources could not observe. */
  unavailable: string[];
}

const STATUS: Record<RepairStageObservation["status"], "passed" | "failed" | "unjudged"> = {
  passed: "passed",
  failed: "failed",
  "timed-out": "failed",
  "not-run": "unjudged",
};

/**
 * Executed and trusted validated revisions are separate: `executed` is the HEAD observed before and
 * after the check (only when both observations agree); `trustedValidated` is that revision only
 * when the tree was clean before and after, because HEAD does not describe uncommitted bytes.
 */
function checkedRevisions(receipt: Extract<RepairReceipt, { kind: "checked" }>) {
  const before = receipt.sourceBefore;
  const after = receipt.sourceAfter;
  const executed = before.revision !== null && before.revision === after.revision ? after.revision : null;
  const trusted = executed !== null && before.dirty === false && after.dirty === false ? executed : null;
  return { executed, trusted };
}

export function projectTaskEvidence(input: TaskEvidenceInput): TaskEvidenceResult {
  const key = workspaceKey(input) ?? input.workspacePath;
  const workspace = { workspacePath: input.workspacePath, ...(input.workspaceIdentity?.trim() ? { workspaceIdentity: input.workspaceIdentity.trim() } : {}) };
  const own = input.receipts.filter((receipt) => receipt.sessionId === input.taskId && receipt.workspace.workspaceKey === key);
  const foreignReceipts = input.receipts.length - own.length;
  const nodes: EvidenceNode[] = [];
  const edges: EvidenceEdge[] = [];
  const labels = new Map<string, string>();
  const workId = `work:${input.taskId}`;
  nodes.push({ id: workId, kind: "work", authority: "verified_source_object", observedAt: input.source.observedAt, ...workspace });
  labels.set(workId, `Task ${input.taskId}`);
  const sourceId = `source:${input.source.revision ?? "unknown"}`;
  nodes.push({ id: sourceId, kind: "source_snapshot", authority: "verified_source_object", observedAt: input.source.observedAt, ...(input.source.revision ? { revision: input.source.revision } : {}), ...workspace });
  labels.set(sourceId, input.source.revision ? `Workspace at ${input.source.revision.slice(0, 12)}${input.source.dirty ? " with uncommitted changes" : ""}` : "Workspace revision unavailable");
  edges.push({ from: workId, to: sourceId, relation: "depends_on", authority: "verified_source_object", observedAt: input.source.observedAt });
  if (input.source.dirty === true && input.source.revision) {
    // Uncommitted changes: no receipt can be trusted for the bytes on disk until they are committed.
    nodes.push({ id: "blocker:uncommitted", kind: "blocker", authority: "verified_source_object", observedAt: input.source.observedAt, revision: input.source.revision, resolved: false, ...workspace });
    labels.set("blocker:uncommitted", `${input.source.changes.length}${input.source.changesTruncated ? "+" : ""} uncommitted change(s) at the current revision`);
  }

  const latestByCheck = new Map<string, string>();
  for (const receipt of own) {
    if (receipt.kind !== "checked") continue;
    const { executed, trusted } = checkedRevisions(receipt);
    const verifiedEnumeration = receipt.sourceAfter.revision !== null && receipt.sourceAfter.dirty === false && !receipt.sourceAfter.changesTruncated;
    for (const stage of receipt.stages) {
      const id = `${receipt.id}#${stage.name}`;
      const earlier = latestByCheck.get(stage.name);
      latestByCheck.set(stage.name, id);
      const ran = stage.status !== "not-run";
      nodes.push({
        id,
        kind: "validation",
        authority: "deterministic_receipt",
        observedAt: receipt.observedAt,
        ...(receipt.sourceAfter.revision ? { revision: receipt.sourceAfter.revision } : {}),
        workspacePath: receipt.workspace.workspacePath,
        ...(receipt.workspace.workspaceIdentity ? { workspaceIdentity: receipt.workspace.workspaceIdentity } : {}),
        check: stage.name,
        status: STATUS[stage.status],
        sha: { ...(executed ? { executed } : {}), ...(trusted ? { trustedValidated: trusted } : {}) },
        ...(ran ? { logHash: `sha256:${input.hashText(stage.outputTail)}` } : {}),
        enumeration: { verified: verifiedEnumeration, complete: ran && !stage.outputTruncated },
        ...(earlier ? { supersedes: [earlier] } : {}),
      });
      labels.set(id, `${stage.name}: ${stage.status} (${receipt.phase === "initial" ? "before the first turn" : `after turn ${receipt.iteration}`})`);
      edges.push({ from: id, to: workId, relation: "validates", authority: "deterministic_receipt", observedAt: receipt.observedAt });
    }
  }
  for (const item of input.memory) {
    // Memory files are written by a model: assertions, never evidence, whatever they claim.
    const id = `memory:${item.name}`;
    nodes.push({ id, kind: "decision", authority: "model_assertion", observedAt: item.updatedAt, ...workspace });
    labels.set(id, `Project memory ${item.name}`);
    edges.push({ from: id, to: workId, relation: "derives_from", authority: "model_assertion", observedAt: item.updatedAt });
  }

  const started = [...own].reverse().find((receipt): receipt is Extract<RepairReceipt, { kind: "started" }> => receipt.kind === "started");
  const requiredChecks = started ? started.check.stages.map((stage) => stage.name) : [];
  const { graph, issues } = buildEvidenceGraph(nodes, edges);
  const readiness = evaluateReadiness(graph, { currentRevision: input.source.revision ?? "(unavailable)", requiredChecks });
  const supersededBy = new Map<string, string>();
  for (const node of nodes) for (const id of node.supersedes ?? []) supersededBy.set(id, node.id);
  return {
    taskId: input.taskId,
    workspaceKey: key,
    currentRevision: input.source.revision,
    dirty: input.source.dirty,
    requiredChecks,
    nodes: nodes.map((node) => ({
      id: node.id,
      kind: node.kind,
      authority: node.authority,
      label: labels.get(node.id) ?? node.id,
      observedAt: node.observedAt,
      revision: node.revision ?? null,
      check: node.check ?? null,
      status: node.status ?? null,
      executedSha: node.sha?.executed ?? null,
      trustedValidatedSha: node.sha?.trustedValidated ?? null,
      logHash: node.logHash ?? null,
      enumeration: node.enumeration ? { ...node.enumeration } : null,
      supersededBy: supersededBy.get(node.id) ?? null,
    })),
    edges: edges.map(({ from, to, relation, authority }) => ({ from, to, relation, authority })),
    issues,
    readiness,
    foreignReceipts,
    unavailable: [...input.source.unavailable],
  };
}

/** Plain-language reason for a readiness blocker, for the evidence view. */
export function describeReadinessBlocker(code: ReadinessResult["blockers"][number]["code"]): string {
  switch (code) {
    case "unverified_authority":
      return "Only a model assertion or source metadata answers this check; that is not evidence.";
    case "missing_receipt":
      return "No receipt answers this check.";
    case "stale_receipt":
      return "The receipts for this check are for another revision.";
    case "failed_receipt":
      return "The latest receipt for this check failed.";
    case "unjudged_receipt":
      return "The latest receipt for this check did not run.";
    case "untrusted_validation_sha":
      return "The checked revision cannot be trusted: HEAD changed during the check or the tree had uncommitted changes.";
    case "hash_gap":
      return "The receipt has no log hash.";
    case "partial_enumeration":
      return "The check's log was cut short.";
    case "unverified_enumeration":
      return "The workspace was not clean when the check ran, so what it checked is not fully known.";
    case "unresolved_blocker":
      return "A blocker for the current revision is unresolved.";
    case "no_required_checks":
      return "No check is declared for this task (run /repair with a check first).";
  }
}

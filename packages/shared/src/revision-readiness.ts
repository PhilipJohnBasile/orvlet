/**
 * Revision-fresh evidence and fail-closed readiness (row 2959, specs/revision-readiness.md). A claim that work is ready
 * for an exact revision needs (1) a complete, verified ingestion receipt for that exact revision, (2) a verified
 * successful run proving that exact revision, and (3) no current blocker. Evidence from another revision is stale and
 * never authorizes the current one; a model's own statements are unverified and never satisfy the gate. Ported by design
 * from an earlier project's `gates.py` (MIT, owner-authored); the code is Orvlet's. Pure over `GraphMemory`.
 */
import { createHash } from "node:crypto";
import { GraphMemory, type GraphEdge, type GraphNode } from "./graph-memory.js";

export const BLOCKER_RELATIONS: ReadonlySet<string> = new Set(["BLOCKED_BY", "AWAITING", "NEEDS"]);

/** Records what an ingestion read completely or not, as verified evidence. Only the Host calls this (system writer). */
export function recordIngestionReceipt(
  graph: GraphMemory,
  subjectId: string,
  sourceSha: string | null,
  completeness: { complete: boolean; endpoints?: Record<string, unknown> },
): GraphNode {
  const digest = createHash("sha256").update(JSON.stringify(completeness, Object.keys(completeness).sort())).digest("hex").slice(0, 16);
  const id = `ingestion:${digest}:${sourceSha ?? "unscoped"}`;
  const meta = { writer: "system" as const, verified: true, source: "revision-readiness", ...(sourceSha ? { sourceSha } : {}) };
  const receipt = graph.upsertNode(id, "IngestionReceipt", `Ingestion ${completeness.complete ? "complete" : "incomplete"}`, { ...completeness }, meta);
  if (graph.getNode(subjectId)) graph.addEdge(subjectId, "INGESTED_WITH", id, {}, meta);
  return receipt;
}

/** Ingestion receipts attached to the subject at exactly the current revision. */
export function currentIngestionReceipts(graph: GraphMemory, subjectId: string, currentSha: string): GraphNode[] {
  const near = graph.neighborhood(subjectId, 2);
  const connected = new Set(near.edges.filter((edge) => edge.src === subjectId && edge.rel === "INGESTED_WITH").map((edge) => edge.dst));
  return near.nodes.filter((node) => connected.has(node.id) && node.kind === "IngestionReceipt" && node.sourceSha === currentSha);
}

export interface ReadinessReport {
  subjectId: string;
  currentSha: string;
  blockers: GraphEdge[];
  staleEvidence: GraphNode[];
  currentValidation: GraphNode[];
  currentIngestionReceipts: GraphNode[];
  ingestionComplete: boolean;
  safeToClaimCurrentValidation: boolean;
  /** True only when every condition holds; anything missing, stale, unverified or blocked keeps it false. */
  ready: boolean;
  /** Why it is not ready, one short reason per missing condition. */
  reasons: string[];
  rule: string;
}

export function readinessReport(graph: GraphMemory, subjectId: string, currentSha: string): ReadinessReport {
  if (!graph.getNode(subjectId)) throw new Error(`subject not found: ${subjectId}`);
  const near = graph.neighborhood(subjectId, 3);
  const blockers = near.edges.filter((edge) => edge.src === subjectId && BLOCKER_RELATIONS.has(edge.rel));
  const staleEvidence = graph.staleEvidence(subjectId, currentSha);
  const currentValidation = graph.currentValidation(subjectId, currentSha);
  const receipts = currentIngestionReceipts(graph, subjectId, currentSha);
  const ingestionComplete = receipts.some((node) => node.verified && node.data.complete === true);
  const safe = currentValidation.length > 0 && ingestionComplete;
  const reasons: string[] = [];
  if (!ingestionComplete) reasons.push("no complete verified ingestion receipt for this exact revision");
  if (currentValidation.length === 0) reasons.push("no verified successful run for this exact revision");
  for (const blocker of blockers) reasons.push(`blocked by ${blocker.dst}`);
  if (staleEvidence.length > 0) reasons.push(`${staleEvidence.length} piece(s) of evidence belong to another revision`);
  return {
    subjectId, currentSha, blockers, staleEvidence, currentValidation, currentIngestionReceipts: receipts,
    ingestionComplete, safeToClaimCurrentValidation: safe, ready: safe && blockers.length === 0, reasons,
    rule: "Ready needs (1) a complete verified ingestion receipt for the exact current revision, (2) a successful verified run proving that exact revision and (3) no current blocker. Stale or unverified evidence never satisfies it.",
  };
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/**
 * Revision-bound evidence graph (row 1551; specs/local-project-opportunities.md, "row1551
 * implementation slice"). A pure derived projection: no IO, no persistence, no tool admission.
 *
 * Authority classes never upgrade each other:
 * - `model_assertion`: model-written nodes, relations and imported snapshots. Never evidence.
 * - `verified_source_object`: identity or metadata of a checked source object. Proves identity only.
 * - `deterministic_receipt`: a recorded check bound to an executed and a trusted validated revision.
 *
 * Readiness is a function of current-revision receipts. The graph cannot authorize tools.
 */

export type EvidenceAuthority = "model_assertion" | "verified_source_object" | "deterministic_receipt";

export type EvidenceNodeKind =
  | "work"
  | "source_snapshot"
  | "change"
  | "decision"
  | "validation"
  | "blocker";

export interface EvidenceEnumeration {
  /** True only when the enumeration was checked against the source object, not assumed. */
  readonly verified: boolean;
  /** True when every item of the enumeration was observed. */
  readonly complete: boolean;
}

export interface EvidenceNode {
  readonly id: string;
  readonly kind: EvidenceNodeKind;
  readonly authority: EvidenceAuthority;
  /** Source revision the node describes. Required for readiness-relevant nodes. */
  readonly revision?: string;
  /** Epoch milliseconds at which the node was observed or recorded. */
  readonly observedAt: number;
  readonly workspaceIdentity?: string;
  readonly workspacePath?: string;
  /** Node ids this node supersedes. Superseded nodes stay in the graph. */
  readonly supersedes?: readonly string[];
  /** For `validation` nodes: the check this receipt answers. */
  readonly check?: string;
  /** For `validation` nodes: the recorded status. */
  readonly status?: "passed" | "failed" | "unjudged";
  /** For `validation` nodes: the revision that was executed and the revision trusted as validated. */
  readonly sha?: { readonly executed?: string; readonly trustedValidated?: string };
  /** For `validation` nodes: hash of the log that backs the status. */
  readonly logHash?: string;
  /** For `validation` nodes: enumeration of the pages or logs that were checked. */
  readonly enumeration?: EvidenceEnumeration;
  /** For `blocker` nodes: whether the blocker has been resolved. */
  readonly resolved?: boolean;
}

export type EvidenceRelation = "depends_on" | "validates" | "decides" | "derives_from" | "blocks";

export interface EvidenceEdge {
  readonly from: string;
  readonly to: string;
  readonly relation: EvidenceRelation;
  readonly authority: EvidenceAuthority;
  readonly observedAt: number;
}

export interface EvidenceGraph {
  readonly nodes: readonly EvidenceNode[];
  readonly edges: readonly EvidenceEdge[];
}

export interface EvidenceGraphIssue {
  readonly code: "duplicate_node" | "dangling_edge" | "invalid_timestamp" | "missing_workspace";
  readonly id: string;
}

/**
 * Workspace identity is `workspaceIdentity?.trim() || workspacePath`. A path alone is not a remote
 * identity, and nodes with different keys are never merged. Returns null when neither is usable.
 */
export function workspaceKey(input: { workspaceIdentity?: string; workspacePath?: string }): string | null {
  const identity = input.workspaceIdentity?.trim();
  if (identity) return identity;
  const path = input.workspacePath;
  return path && path.length > 0 ? path : null;
}

/** Builds a graph and reports structural problems instead of throwing. Nothing is dropped. */
export function buildEvidenceGraph(
  nodes: readonly EvidenceNode[],
  edges: readonly EvidenceEdge[],
): { graph: EvidenceGraph; issues: EvidenceGraphIssue[] } {
  const issues: EvidenceGraphIssue[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    if (seen.has(node.id)) issues.push({ code: "duplicate_node", id: node.id });
    seen.add(node.id);
    if (!Number.isFinite(node.observedAt)) issues.push({ code: "invalid_timestamp", id: node.id });
    if (node.kind === "validation" && workspaceKey(node) === null) {
      issues.push({ code: "missing_workspace", id: node.id });
    }
  }
  for (const edge of edges) {
    if (!seen.has(edge.from) || !seen.has(edge.to)) {
      issues.push({ code: "dangling_edge", id: `${edge.from}->${edge.to}` });
    }
  }
  return { graph: { nodes: [...nodes], edges: [...edges] }, issues };
}

/** The projection as of time `t`: nodes and edges observed at or before `t`. Nothing is deleted. */
export function asOf(graph: EvidenceGraph, t: number): EvidenceGraph {
  return {
    nodes: graph.nodes.filter((node) => node.observedAt <= t),
    edges: graph.edges.filter((edge) => edge.observedAt <= t),
  };
}

/** Decision nodes that no other decision supersedes. Superseded decisions remain in the graph. */
export function activeDecisions(graph: EvidenceGraph): EvidenceNode[] {
  const superseded = new Set<string>();
  for (const node of graph.nodes) for (const id of node.supersedes ?? []) superseded.add(id);
  return graph.nodes.filter((node) => node.kind === "decision" && !superseded.has(node.id));
}

export type ReadinessBlockerCode =
  | "unverified_authority"
  | "missing_receipt"
  | "stale_receipt"
  | "failed_receipt"
  | "unjudged_receipt"
  | "untrusted_validation_sha"
  | "hash_gap"
  | "partial_enumeration"
  | "unverified_enumeration"
  | "unresolved_blocker"
  /** No check is required, so readiness cannot be shown (an empty requirement is never "ready"). */
  | "no_required_checks";

export interface ReadinessBlocker {
  readonly code: ReadinessBlockerCode;
  readonly check: string;
  readonly nodeId?: string;
}

export interface ReadinessResult {
  readonly ready: boolean;
  readonly blockers: readonly ReadinessBlocker[];
  /** Constant: a graph projection never authorizes tools, permissions or CommandInbox admission. */
  readonly authorizesTools: false;
}

/**
 * Readiness for `currentRevision` over `requiredChecks` (at least one). For each check the receipts
 * that answer it and that no later receipt supersedes are examined; model assertions and verified source objects are reported as `unverified_authority`
 * and cannot satisfy a check. Blocker nodes unresolved for the current revision block readiness.
 */
export function evaluateReadiness(
  graph: EvidenceGraph,
  input: { currentRevision: string; requiredChecks: readonly string[] },
): ReadinessResult {
  const blockers: ReadinessBlocker[] = [];
  const { currentRevision } = input;
  if (input.requiredChecks.length === 0) blockers.push({ code: "no_required_checks", check: "*" });
  // A receipt superseded by a later one for the same check stays in the graph but no longer counts.
  const superseded = new Set<string>();
  for (const node of graph.nodes) if (node.kind === "validation") for (const id of node.supersedes ?? []) superseded.add(id);

  for (const check of input.requiredChecks) {
    const candidates = graph.nodes.filter((node) => node.kind === "validation" && node.check === check && !superseded.has(node.id));
    const receipts = candidates.filter((node) => node.authority === "deterministic_receipt");
    for (const node of candidates) {
      if (node.authority !== "deterministic_receipt") {
        blockers.push({ code: "unverified_authority", check, nodeId: node.id });
      }
    }
    const current = receipts.filter((node) => node.revision === currentRevision);
    if (receipts.length > 0 && current.length === 0) {
      for (const node of receipts) blockers.push({ code: "stale_receipt", check, nodeId: node.id });
      continue;
    }
    if (current.length === 0) {
      blockers.push({ code: "missing_receipt", check });
      continue;
    }
    for (const node of current) {
      if (node.status === "failed") blockers.push({ code: "failed_receipt", check, nodeId: node.id });
      else if (node.status !== "passed") blockers.push({ code: "unjudged_receipt", check, nodeId: node.id });
      if (node.sha?.executed !== currentRevision || node.sha?.trustedValidated !== currentRevision) {
        blockers.push({ code: "untrusted_validation_sha", check, nodeId: node.id });
      }
      if (!node.logHash) blockers.push({ code: "hash_gap", check, nodeId: node.id });
      if (!node.enumeration?.verified) {
        blockers.push({ code: "unverified_enumeration", check, nodeId: node.id });
      } else if (!node.enumeration.complete) {
        blockers.push({ code: "partial_enumeration", check, nodeId: node.id });
      }
    }
  }

  for (const node of graph.nodes) {
    if (node.kind === "blocker" && node.resolved !== true && node.revision === currentRevision) {
      blockers.push({ code: "unresolved_blocker", check: "*", nodeId: node.id });
    }
  }

  return { ready: blockers.length === 0, blockers, authorizesTools: false };
}

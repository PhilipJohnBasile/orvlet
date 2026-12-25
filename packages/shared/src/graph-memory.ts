/**
 * Graph memory core (row 2966): typed nodes and edges that carry where they came from (source, source revision,
 * observed time, confidence, verified), supersession, stale-on-revision evidence, bounded evidence bundles and an
 * authority class derived from stored evidence. Ported by design from an earlier project by the same author
 * `graph-memory` (MIT, owner-authored); the code is Orvlet's. Pure and synchronous in memory: a caller persists with
 * `snapshot()` / `GraphMemory.restore()` through its own async storage.
 *
 * Trust rule: a model never verifies its own writes. A write by `writer: "model"` is stored with `verified: false`
 * and `downgraded: true` even when it asks for `verified: true`; only a `system` writer (ingestion of a receipt,
 * a run result, a source object read from a trusted source) or the `user` can mark evidence verified.
 */
export type NodeKind =
  | "PullRequest" | "Failure" | "WorkflowRun" | "WorkflowJob" | "Test" | "Benchmark" | "Artifact" | "ReviewThread" | "Claim"
  | "Decision" | "Commit" | "Revision" | "IngestionReceipt" | "Repository" | "Branch" | "Issue" | "Person" | "Platform" | "Memory"
  | "Project" | "Task" | "RepositorySnapshot" | "WorkSession" | "Checkpoint" | "SessionCheckpoint" | "Soul" | "SoulVersion"
  | "SoulEvaluation" | "File" | "Symbol";
export type Writer = "system" | "user" | "model";

/**
 * The provenance relations of the project graph: every edge from a project to what it owns is `HAS_*`, and every edge
 * to something it only points at is `REFERENCES_*`. The core keeps `addEdge` open for evidence relationships
 * (`VALIDATED_BY`, `BLOCKED_BY`, ...) while `link` below admits only these typed relations.
 */
export const PROVENANCE_RELATIONS = [
  "HAS_REPOSITORY", "HAS_BRANCH", "HAS_COMMIT", "HAS_FILE", "HAS_SYMBOL", "HAS_TASK", "HAS_DECISION",
  "HAS_WORK_SESSION", "HAS_CHECKPOINT", "HAS_PULL_REQUEST", "HAS_SOUL", "REFERENCES_FILE", "REFERENCES_SYMBOL",
  "REFERENCES_COMMIT", "REFERENCES_PULL_REQUEST", "REFERENCES_TASK", "REFERENCES_DECISION", "REFERENCES_SOUL",
] as const;
export type ProvenanceRelation = (typeof PROVENANCE_RELATIONS)[number];
const PROVENANCE = new Set<string>(PROVENANCE_RELATIONS);
export function isProvenanceRelation(value: string): value is ProvenanceRelation { return PROVENANCE.has(value); }

export interface GraphNode {
  id: string;
  kind: NodeKind;
  label: string;
  data: Record<string, unknown>;
  source: string | null;
  sourceSha: string | null;
  observedAt: string;
  confidence: number;
  verified: boolean;
  /** True when a model asked for verified and was refused. */
  downgraded: boolean;
  writer: Writer;
}
export interface GraphEdge {
  src: string; rel: string; dst: string; data: Record<string, unknown>; source: string | null; sourceSha: string;
  observedAt: string; confidence: number; verified: boolean; downgraded: boolean; writer: Writer;
}
export interface WriteMeta { source?: string; sourceSha?: string; confidence?: number; verified?: boolean; writer?: Writer; at?: string }

export const EVIDENCE_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(["WorkflowRun", "WorkflowJob", "Test", "Benchmark", "Artifact", "Claim", "ReviewThread", "Failure"]);
const KIND_PRIORITY: Partial<Record<NodeKind, number>> = { PullRequest: 0, Failure: 1, WorkflowRun: 2, WorkflowJob: 3, Test: 4, Benchmark: 5, Artifact: 6, ReviewThread: 7, Claim: 8 };
const SUPERSEDABLE: ReadonlySet<NodeKind> = new Set<NodeKind>(["Claim", "Decision", "Failure", "ReviewThread", "Artifact", "Benchmark", "Test"]);
const SUPPRESS_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(["Claim", "Decision"]);
const DETERMINISTIC_RECEIPT_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(["WorkflowRun", "WorkflowJob", "Test", "Benchmark", "Artifact", "IngestionReceipt", "Commit", "Revision"]);
const BLOCKER_RELS = new Set(["BLOCKED_BY", "AWAITING", "NEEDS"]);

export type Authority = "asserted" | "deterministic_receipt" | "verified_source_object" | "deterministic_status";
export function authorityClass(node: Pick<GraphNode, "verified" | "kind">): Authority {
  if (!node.verified) return "asserted";
  if (DETERMINISTIC_RECEIPT_KINDS.has(node.kind)) return "deterministic_receipt";
  if (node.kind === "Failure") return "deterministic_status";
  return "verified_source_object";
}
export function authorityScope(node: Pick<GraphNode, "verified" | "kind">): string {
  switch (authorityClass(node)) {
    case "asserted": return "Unverified assertion or context. It may guide retrieval but must not satisfy a verification or readiness gate.";
    case "deterministic_receipt": return "Verified deterministic receipt. It authorizes only what the recorded execution, artifact or revision directly establishes.";
    case "deterministic_status": return "Verified status or gate observation at its recorded source and revision, not unrelated conclusions.";
    default: return "Verified source object. Identity and metadata came from a trusted source; free-form statements inside are not independently proven.";
  }
}

export interface BundleNode {
  id: string; kind: NodeKind; label: string; verified: boolean; sourceSha: string | null; freshness: "stale" | "current" | "unscoped";
  semanticScore: number | null; data: Record<string, unknown>; source: string | null; authority: Authority;
}
export interface EvidenceBundle {
  subjectId: string; query: string; currentSha: string | null; maxChars: number; usedChars: number; truncated: boolean;
  nodes: BundleNode[]; edges: { src: string; rel: string; dst: string; verified: boolean; sourceSha: string | null }[];
  context: string; suppressedSuperseded: { id: string; activeId: string | null; chain: string[] }[]; policy: string;
}
export interface Resolved { requestedId: string; activeId: string | null; chain: string[]; superseded: boolean; ambiguous: boolean; cycle: boolean; activeNode: GraphNode | null }
export interface GraphMemorySnapshot { version: 1; nodes: GraphNode[]; edges: GraphEdge[]; vectors: { id: string; vector: number[] }[] }

const edgeKey = (src: string, rel: string, dst: string, sha: string) => `${src}\u0000${rel}\u0000${dst}\u0000${sha}`;
const tokens = (text: string) => text.toLowerCase().split(/[^a-z0-9_]+/u).filter((t) => t.length > 1);

export class GraphMemory {
  private readonly nodes = new Map<string, GraphNode>();
  private readonly edges = new Map<string, GraphEdge>();
  private readonly vectors = new Map<string, { dims: number; vector: number[] }>();
  private readonly now: () => string;

  constructor(options: { now?: () => string } = {}) { this.now = options.now ?? (() => new Date().toISOString()); }

  private trust(meta: WriteMeta): { verified: boolean; downgraded: boolean; writer: Writer } {
    const writer = meta.writer ?? "model";
    const asked = meta.verified === true;
    return writer === "model" ? { verified: false, downgraded: asked, writer } : { verified: asked, downgraded: false, writer };
  }

  upsertNode(id: string, kind: NodeKind, label: string, data: Record<string, unknown> = {}, meta: WriteMeta = {}): GraphNode {
    if (!id.trim()) throw new Error("node id must not be empty");
    const trust = this.trust(meta);
    const node: GraphNode = { id, kind, label, data, source: meta.source ?? null, sourceSha: meta.sourceSha ?? null, observedAt: meta.at ?? this.now(), confidence: meta.confidence ?? 1, ...trust };
    this.nodes.set(id, node);
    return node;
  }

  addEdge(src: string, rel: string, dst: string, data: Record<string, unknown> = {}, meta: WriteMeta = {}): GraphEdge {
    if (!this.nodes.has(src) || !this.nodes.has(dst)) throw new Error("both edge endpoints must exist");
    const trust = this.trust(meta);
    const sha = meta.sourceSha ?? "";
    const edge: GraphEdge = { src, rel, dst, data, source: meta.source ?? null, sourceSha: sha, observedAt: meta.at ?? this.now(), confidence: meta.confidence ?? 1, ...trust };
    this.edges.set(edgeKey(src, rel, dst, sha), edge);
    return edge;
  }

  /** Add one typed provenance edge (`HAS_*` / `REFERENCES_*`); other relationships use `addEdge`. */
  link(src: string, rel: ProvenanceRelation, dst: string, data: Record<string, unknown> = {}, meta: WriteMeta = {}): GraphEdge {
    if (!isProvenanceRelation(rel)) throw new Error(`not a provenance relation: ${rel}`);
    return this.addEdge(src, rel, dst, data, meta);
  }

  /** Every node, in insertion order, for a host-owned view. */
  allNodes(): GraphNode[] { return [...this.nodes.values()]; }
  /** Every edge, in insertion order, for a host-owned view. */
  allEdges(): GraphEdge[] { return [...this.edges.values()]; }

  deleteEdges(src: string, relations?: readonly string[]): number {
    let removed = 0;
    for (const [key, edge] of this.edges) if (edge.src === src && (!relations?.length || relations.includes(edge.rel))) { this.edges.delete(key); removed += 1; }
    return removed;
  }

  getNode(id: string): GraphNode | null { return this.nodes.get(id) ?? null; }
  get size(): { nodes: number; edges: number } { return { nodes: this.nodes.size, edges: this.edges.size }; }

  /** Lexical search: token overlap over label and data, ties broken by id. */
  search(query: string, limit = 10): GraphNode[] {
    const wanted = new Set(tokens(query));
    if (wanted.size === 0) return [];
    const scored: [number, GraphNode][] = [];
    for (const node of this.nodes.values()) {
      const have = new Set(tokens(`${node.label} ${JSON.stringify(node.data)}`));
      let hits = 0;
      for (const t of wanted) if (have.has(t)) hits += 1;
      if (hits > 0) scored.push([hits / wanted.size, node]);
    }
    return scored.sort((a, b) => b[0] - a[0] || a[1].id.localeCompare(b[1].id)).slice(0, limit).map(([, n]) => n);
  }

  upsertEmbedding(nodeId: string, vector: readonly number[]): void {
    if (!this.nodes.has(nodeId)) throw new Error("embedding node must exist");
    if (vector.length === 0 || vector.length > 65_536 || !vector.every(Number.isFinite)) throw new Error("embedding vector must be finite, non-empty and at most 65536 long");
    this.vectors.set(nodeId, { dims: vector.length, vector: [...vector] });
  }

  semanticSearch(vector: readonly number[], limit = 10): { node: GraphNode; score: number }[] {
    const norm = Math.hypot(...vector);
    if (!(norm > 0)) throw new Error("query embedding must have non-zero magnitude");
    const scored: { node: GraphNode; score: number }[] = [];
    for (const [id, entry] of this.vectors) {
      if (entry.dims !== vector.length) continue;
      const cn = Math.hypot(...entry.vector);
      const node = this.nodes.get(id);
      if (!(cn > 0) || !node) continue;
      scored.push({ node, score: vector.reduce((sum, v, i) => sum + v * entry.vector[i]!, 0) / (norm * cn) });
    }
    return scored.sort((a, b) => b.score - a.score || a.node.id.localeCompare(b.node.id)).slice(0, Math.max(1, Math.min(limit, 100)));
  }

  neighborhood(id: string, depth = 2, limit = 100): { nodes: GraphNode[]; edges: GraphEdge[] } {
    const seen = new Set([id]);
    let frontier = new Set([id]);
    const edges: GraphEdge[] = [];
    for (let hop = 0; hop < Math.max(0, Math.min(depth, 5)); hop += 1) {
      if (frontier.size === 0 || edges.length >= limit) break;
      const next = new Set<string>();
      for (const edge of this.edges.values()) {
        if (edges.length >= limit) break;
        if (!frontier.has(edge.src) && !frontier.has(edge.dst)) continue;
        if (edges.includes(edge)) continue;
        edges.push(edge);
        for (const end of [edge.src, edge.dst]) if (!seen.has(end)) next.add(end);
      }
      for (const n of next) seen.add(n);
      frontier = next;
    }
    return { nodes: [...seen].map((x) => this.nodes.get(x)).filter((n): n is GraphNode => n !== undefined), edges };
  }

  /** Evidence near the subject that was recorded at another revision than the current one. */
  staleEvidence(subjectId: string, currentSha: string): GraphNode[] {
    return this.neighborhood(subjectId, 2).nodes.filter((n) => n.sourceSha && n.sourceSha !== currentSha && EVIDENCE_KINDS.has(n.kind));
  }

  /** Runs that validate the subject at exactly the current revision, verified, with a success conclusion. */
  currentValidation(subjectId: string, currentSha: string): GraphNode[] {
    const graph = this.neighborhood(subjectId, 1, 500);
    const ids = new Set(graph.edges.filter((e) => e.src === subjectId && e.rel === "VALIDATED_BY" && e.verified && e.sourceSha === currentSha).map((e) => e.dst));
    return graph.nodes.filter((n) => ids.has(n.id) && n.kind === "WorkflowRun" && n.sourceSha === currentSha && n.verified && n.data.conclusion === "success");
  }

  supersede(oldId: string, newId: string, reason = "", meta: WriteMeta = {}): { edge: GraphEdge; active: Resolved } {
    const old = this.nodes.get(oldId);
    const next = this.nodes.get(newId);
    if (!old || !next) throw new Error("both supersession endpoints must exist");
    if (oldId === newId) throw new Error("a node cannot supersede itself");
    if (!SUPERSEDABLE.has(old.kind) || !SUPERSEDABLE.has(next.kind)) throw new Error("supersession is limited to temporal evidence and decision kinds");
    const existing = this.resolveActive(newId);
    if (existing.cycle || existing.activeId === oldId) throw new Error("supersession would create a cycle");
    const edge = this.addEdge(oldId, "SUPERSEDED_BY", newId, { reason }, meta);
    return { edge, active: this.resolveActive(oldId) };
  }

  resolveActive(nodeId: string, maxHops = 50): Resolved {
    if (!this.nodes.has(nodeId)) throw new Error(`unknown node: ${nodeId}`);
    const chain = [nodeId];
    const seen = new Set([nodeId]);
    let current = nodeId;
    let ambiguous = false;
    let cycle = false;
    for (let hop = 0; hop < Math.max(1, Math.min(maxHops, 500)); hop += 1) {
      const targets = [...new Set([...this.edges.values()].filter((e) => e.src === current && e.rel === "SUPERSEDED_BY").map((e) => e.dst))].sort();
      if (targets.length === 0) break;
      if (targets.length > 1) ambiguous = true;
      const nxt = targets[targets.length - 1]!;
      chain.push(nxt);
      if (seen.has(nxt)) { cycle = true; break; }
      seen.add(nxt);
      current = nxt;
    }
    return { requestedId: nodeId, activeId: cycle ? null : current, chain, superseded: chain.length > 1, ambiguous, cycle, activeNode: cycle ? null : this.nodes.get(current) ?? null };
  }

  /** Compact, provenance-bearing context: subject, current verified blockers and validation first, stale evidence last. */
  evidenceBundle(subjectId: string, options: { query?: string; currentSha?: string; maxChars?: number; depth?: number; queryVector?: readonly number[]; applyTemporal?: boolean } = {}): EvidenceBundle {
    const maxChars = Math.max(1000, Math.min(options.maxChars ?? 12_000, 100_000));
    const currentSha = options.currentSha ?? null;
    const graph = this.neighborhood(subjectId, options.depth ?? 3, 500);
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const semantic = new Map<string, number>();
    if (options.query?.trim()) for (const n of this.search(options.query, 30)) if (!byId.has(n.id)) byId.set(n.id, n);
    if (options.queryVector) for (const { node, score } of this.semanticSearch(options.queryVector, 30)) { semantic.set(node.id, score); if (!byId.has(node.id)) byId.set(node.id, node); }
    const blockers = new Set(graph.edges.filter((e) => e.src === subjectId && BLOCKER_RELS.has(e.rel)).map((e) => e.dst));
    const isStale = (n: GraphNode) => Boolean(currentSha && n.sourceSha && n.sourceSha !== currentSha && EVIDENCE_KINDS.has(n.kind));
    const rank = (n: GraphNode) => [n.id === subjectId ? 0 : 1, blockers.has(n.id) ? 0 : 1, currentSha && n.sourceSha === currentSha ? 0 : 1, n.verified ? 0 : 1, isStale(n) ? 1 : 0, -(semantic.get(n.id) ?? -1), KIND_PRIORITY[n.kind] ?? 50] as const;
    const ordered = [...byId.values()].sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      for (let i = 0; i < ra.length; i += 1) if (ra[i] !== rb[i]) return ra[i]! - rb[i]!;
      return a.id.localeCompare(b.id);
    });
    const suppressed: EvidenceBundle["suppressedSuperseded"] = [];
    const selected: BundleNode[] = [];
    const lines: string[] = [];
    let used = 0;
    for (const n of ordered) {
      if (options.applyTemporal !== false && n.id !== subjectId && SUPPRESS_KINDS.has(n.kind)) {
        const r = this.resolveActive(n.id);
        if (r.superseded && !r.cycle && !r.ambiguous) { suppressed.push({ id: n.id, activeId: r.activeId, chain: r.chain }); continue; }
      }
      const compact: BundleNode = { id: n.id, kind: n.kind, label: n.label, verified: n.verified, sourceSha: n.sourceSha, freshness: isStale(n) ? "stale" : currentSha && n.sourceSha === currentSha ? "current" : "unscoped", semanticScore: semantic.get(n.id) ?? null, data: n.data, source: n.source, authority: authorityClass(n) };
      let line = JSON.stringify(compact);
      if (selected.length > 0 && used + line.length + 1 > maxChars) continue;
      if (selected.length === 0 && line.length > maxChars) line = line.slice(0, maxChars);
      selected.push(compact);
      lines.push(line);
      used += line.length + 1;
      if (used >= maxChars) break;
    }
    const ids = new Set(selected.map((n) => n.id));
    return {
      subjectId, query: options.query ?? "", currentSha, maxChars, usedChars: used, truncated: selected.length + suppressed.length < byId.size, nodes: selected,
      edges: graph.edges.filter((e) => ids.has(e.src) && ids.has(e.dst)).map((e) => ({ src: e.src, rel: e.rel, dst: e.dst, verified: e.verified, sourceSha: e.sourceSha || null })),
      context: lines.join("\n"), suppressedSuperseded: suppressed,
      policy: "subject and current verified blockers or validation first; relevance next; stale revision-bound evidence last; superseded claims and decisions leave the default context",
    };
  }

  /** Where a memory came from and what its verification authorizes. */
  explain(nodeId: string): { node: GraphNode; authority: Authority; scope: string; incoming: GraphEdge[]; outgoing: GraphEdge[]; temporal: Resolved | null } {
    const node = this.nodes.get(nodeId);
    if (!node) throw new Error(`memory not found: ${nodeId}`);
    const graph = this.neighborhood(nodeId, 1, 200);
    return { node, authority: authorityClass(node), scope: authorityScope(node), incoming: graph.edges.filter((e) => e.dst === nodeId), outgoing: graph.edges.filter((e) => e.src === nodeId), temporal: node.kind === "Claim" || node.kind === "Decision" ? this.resolveActive(nodeId) : null };
  }

  /** Remove one memory and its edges and embedding. Verified evidence needs an explicit override (user or admin correction). */
  forget(nodeId: string, options: { allowVerified?: boolean } = {}): { deleted: boolean; reason?: string; removed?: { edges: number; embedding: boolean } } {
    const node = this.nodes.get(nodeId);
    if (!node) return { deleted: false, reason: "not_found" };
    if (node.verified && !options.allowVerified) throw new Error("refusing to delete verified source evidence without allowVerified");
    let edges = 0;
    for (const [key, edge] of this.edges) if (edge.src === nodeId || edge.dst === nodeId) { this.edges.delete(key); edges += 1; }
    const embedding = this.vectors.delete(nodeId);
    this.nodes.delete(nodeId);
    return { deleted: true, removed: { edges, embedding } };
  }

  snapshot(): GraphMemorySnapshot {
    return { version: 1, nodes: [...this.nodes.values()], edges: [...this.edges.values()], vectors: [...this.vectors].map(([id, v]) => ({ id, vector: v.vector })) };
  }

  static restore(data: GraphMemorySnapshot, options: { now?: () => string } = {}): GraphMemory {
    if (data.version !== 1) throw new Error("unsupported graph memory snapshot version");
    const graph = new GraphMemory(options);
    for (const n of data.nodes) graph.nodes.set(n.id, n);
    for (const e of data.edges) graph.edges.set(edgeKey(e.src, e.rel, e.dst, e.sourceSha), e);
    for (const v of data.vectors) graph.vectors.set(v.id, { dims: v.vector.length, vector: v.vector });
    return graph;
  }
}

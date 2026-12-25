/**
 * Deterministic workspace ingestion and the read view for graph memory (row 2958, specs/graph-memory.md). This module
 * is pure: the Local Host reads git, files, symbols and the project's task index, then hands one snapshot here. Every
 * fact ingested here is written by the `system` writer, so it is verified and carries the source, the source revision,
 * the observed time and a confidence. A fact a model writes goes through `GraphMemory.upsertNode` directly with
 * `writer: "model"` and can never become verified.
 */
import {
  authorityClass,
  authorityScope,
  GraphMemory,
  type Authority,
  type GraphEdge,
  type GraphNode as StoredNode,
  type GraphMemorySnapshot,
  type NodeKind,
  type ProvenanceRelation,
} from "./graph-memory.js";

export interface WorkspaceFileSnapshot { readonly path: string; readonly bytes: number; readonly language: string | null }
export interface WorkspaceSymbolSnapshot { readonly name: string; readonly kind: "function" | "class" | "constant" | "interface" | "type"; readonly file: string; readonly line: number }
export interface WorkspaceTaskSnapshot { readonly id: string; readonly title: string; readonly status: string; readonly updatedAt: string | null }
export interface WorkspaceDecisionSnapshot { readonly id: string; readonly title: string; readonly rationale: string; readonly status: string; readonly createdAt: string | null }

export interface WorkspaceSnapshot {
  readonly project: { readonly id: string; readonly label: string };
  readonly repository: { readonly path: string; readonly remote: string | null };
  readonly branch: string | null;
  readonly commit: string | null;
  readonly commitSubject: string | null;
  readonly observedAt: string;
  readonly files: readonly WorkspaceFileSnapshot[];
  readonly symbols: readonly WorkspaceSymbolSnapshot[];
  readonly tasks: readonly WorkspaceTaskSnapshot[];
  readonly decisions: readonly WorkspaceDecisionSnapshot[];
}

export interface IngestionSummary {
  readonly projectId: string;
  readonly repositoryId: string;
  readonly branchId: string | null;
  readonly commitId: string | null;
  readonly fileCount: number;
  readonly symbolCount: number;
  readonly taskCount: number;
  readonly decisionCount: number;
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly currentSha: string;
}

export interface GraphNodeView extends StoredNode { readonly authority: Authority; readonly scope: string }
export interface GraphEdgeView extends GraphEdge {}
export interface GraphView {
  readonly projectId: string;
  readonly updatedAt: string;
  readonly currentSha: string | null;
  readonly nodes: readonly GraphNodeView[];
  readonly edges: readonly GraphEdgeView[];
  readonly counts: { readonly nodes: number; readonly edges: number; readonly verified: number; readonly unverified: number; readonly kinds: Record<string, number> };
}

const INGEST_MARK = "workspace-snapshot";
const INGESTED_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
  "Project", "Repository", "Branch", "Commit", "File", "Symbol", "Task", "Decision",
]);

const hex = (value: string, length = 16): string => {
  // A stable, non-cryptographic id suffix: the host hashing is in node:crypto, this module stays browser-safe.
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ (code + index), 0x85ebca6b) >>> 0;
  }
  return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`.slice(0, length);
};

const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 48) || "item";

export const projectNodeId = (projectId: string): string => `project:${projectId}`;
export const repositoryNodeId = (repositoryPath: string): string => `repository:${hex(repositoryPath)}`;
export const branchNodeId = (repositoryPath: string, branch: string): string => `branch:${hex(repositoryPath)}:${slug(branch)}`;
export const commitNodeId = (sha: string): string => `commit:${sha}`;
export const fileNodeId = (path: string): string => `file:${hex(path)}:${slug(path.split("/").at(-1) ?? path)}`;
export const symbolNodeId = (file: string, name: string, line: number): string => `symbol:${hex(file)}:${slug(name)}:${line}`;
export const taskNodeId = (taskId: string): string => `task:${taskId}`;
export const decisionNodeId = (decisionId: string): string => `decision:${decisionId}`;

/**
 * Ingest one workspace snapshot into `graph` deterministically. Re-ingesting replaces the previous ingestion subset
 * (nodes marked as ingested here) and leaves model-written facts untouched.
 */
export function ingestWorkspaceSnapshot(graph: GraphMemory, snapshot: WorkspaceSnapshot): IngestionSummary {
  const currentSha = snapshot.commit ?? "workspace";
  const at = snapshot.observedAt;
  const source = (kind: string, extra?: string) => (extra ? `${kind}:${extra}` : kind);
  const meta = (sourceName: string) => ({ writer: "system" as const, verified: true, source: sourceName, sourceSha: currentSha, at, confidence: 1 });
  const link = (src: string, rel: ProvenanceRelation, dst: string) => graph.link(src, rel, dst, {}, { ...meta("workspace-graph"), confidence: 1 });
  const keep = new Set<string>();

  const project = graph.upsertNode(projectNodeId(snapshot.project.id), "Project", snapshot.project.label, { ingestedBy: INGEST_MARK }, meta("workspace:project"));
  keep.add(project.id);
  const repositoryId = repositoryNodeId(snapshot.repository.path);
  const repository = graph.upsertNode(repositoryId, "Repository", snapshot.repository.path.split("/").at(-1) || snapshot.repository.path, {
    path: snapshot.repository.path, remote: snapshot.repository.remote, ingestedBy: INGEST_MARK,
  }, meta(snapshot.repository.remote ? source("git:remote", snapshot.repository.remote) : "git:repository"));
  keep.add(repository.id);
  link(project.id, "HAS_REPOSITORY", repository.id);

  let branchId: string | null = null;
  if (snapshot.branch) {
    branchId = branchNodeId(snapshot.repository.path, snapshot.branch);
    const branch = graph.upsertNode(branchId, "Branch", snapshot.branch, { ingestedBy: INGEST_MARK }, meta(source("git:branch", snapshot.branch)));
    keep.add(branch.id);
    link(repository.id, "HAS_BRANCH", branch.id);
  }

  let commitId: string | null = null;
  if (snapshot.commit) {
    commitId = commitNodeId(snapshot.commit);
    const commit = graph.upsertNode(commitId, "Commit", snapshot.commitSubject ?? snapshot.commit.slice(0, 12), {
      sha: snapshot.commit, subject: snapshot.commitSubject, ingestedBy: INGEST_MARK,
    }, meta(source("git:commit", snapshot.commit)));
    keep.add(commit.id);
    link(repository.id, "HAS_COMMIT", commit.id);
    if (branchId) link(branchId, "REFERENCES_COMMIT", commit.id);
  }

  const fileIds = new Map<string, string>();
  for (const file of snapshot.files) {
    const id = fileNodeId(file.path);
    graph.upsertNode(id, "File", file.path, { path: file.path, bytes: file.bytes, language: file.language, ingestedBy: INGEST_MARK }, meta(source("workspace:file", file.path)));
    keep.add(id);
    fileIds.set(file.path, id);
    if (commitId) link(commitId, "HAS_FILE", id);
    else link(repository.id, "HAS_FILE", id);
  }

  for (const symbol of snapshot.symbols) {
    const fileId = fileIds.get(symbol.file);
    if (!fileId) continue;
    const id = symbolNodeId(symbol.file, symbol.name, symbol.line);
    graph.upsertNode(id, "Symbol", symbol.name, { name: symbol.name, symbolKind: symbol.kind, file: symbol.file, line: symbol.line, ingestedBy: INGEST_MARK }, meta(source("workspace:symbol", `${symbol.file}#${symbol.name}`)));
    keep.add(id);
    link(fileId, "HAS_SYMBOL", id);
  }

  for (const task of snapshot.tasks) {
    const id = taskNodeId(task.id);
    graph.upsertNode(id, "Task", task.title, { ...task, ingestedBy: INGEST_MARK }, meta(source("tasks-index", task.id)));
    keep.add(id);
    link(project.id, "HAS_TASK", id);
  }

  for (const decision of snapshot.decisions) {
    const id = decisionNodeId(decision.id);
    graph.upsertNode(id, "Decision", decision.title, { ...decision, ingestedBy: INGEST_MARK }, meta(source("project-memory", decision.id)));
    keep.add(id);
    link(project.id, "HAS_DECISION", id);
    if (commitId) link(id, "REFERENCES_COMMIT", commitId);
  }

  // Replace the previous deterministic subset; model-written facts and their edges stay.
  for (const node of graph.allNodes()) {
    if (INGESTED_KINDS.has(node.kind) && node.data.ingestedBy === INGEST_MARK && !keep.has(node.id)) {
      graph.forget(node.id, { allowVerified: true });
    }
  }

  return {
    projectId: snapshot.project.id, repositoryId, branchId, commitId,
    fileCount: snapshot.files.length, symbolCount: snapshot.symbols.length,
    taskCount: snapshot.tasks.length, decisionCount: snapshot.decisions.length,
    nodeCount: graph.size.nodes, edgeCount: graph.size.edges, currentSha,
  };
}

const KIND_ORDER: Partial<Record<NodeKind, number>> = {
  Project: 0, Repository: 1, Branch: 2, Commit: 3, Task: 4, Decision: 5, WorkSession: 6, Checkpoint: 7,
  File: 10, Symbol: 11, Claim: 20, Memory: 21, PullRequest: 22, Failure: 23, WorkflowRun: 24,
};

/** A stable read view: authority is derived from the stored evidence, never from a caller flag. */
export function graphView(projectId: string, updatedAt: string, currentSha: string | null, graph: GraphMemory): GraphView {
  const nodes = graph.allNodes()
    .map((node): GraphNodeView => ({ ...node, authority: authorityClass(node), scope: authorityScope(node) }))
    .sort((left, right) => (KIND_ORDER[left.kind] ?? 50) - (KIND_ORDER[right.kind] ?? 50) || left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
  const kinds: Record<string, number> = {};
  for (const node of nodes) kinds[node.kind] = (kinds[node.kind] ?? 0) + 1;
  return {
    projectId, updatedAt, currentSha, nodes,
    edges: graph.allEdges().sort((left, right) => left.rel.localeCompare(right.rel) || left.src.localeCompare(right.src) || left.dst.localeCompare(right.dst)),
    counts: {
      nodes: nodes.length, edges: graph.size.edges,
      verified: nodes.filter((node) => node.verified).length,
      unverified: nodes.filter((node) => !node.verified).length,
      kinds,
    },
  };
}

/** Parse a persisted snapshot after a version check; the Host store rejects a foreign shape instead of guessing. */
export function parseGraphMemorySnapshot(value: unknown): GraphMemorySnapshot | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<GraphMemorySnapshot>;
  if (candidate.version !== 1 || !Array.isArray(candidate.nodes) || !Array.isArray(candidate.edges) || !Array.isArray(candidate.vectors)) return null;
  const valid = candidate.nodes.every((node) => node && typeof node.id === "string" && typeof node.kind === "string" && typeof node.verified === "boolean");
  return valid ? (candidate as GraphMemorySnapshot) : null;
}

/** A small helper for the Host's symbol scan: a declaration worth putting in the graph, or null. */
export interface ScannedSymbol { readonly name: string; readonly kind: WorkspaceSymbolSnapshot["kind"]; readonly line: number }
export function scanSymbols(text: string, limit = 200): ScannedSymbol[] {
  const found: ScannedSymbol[] = [];
  const lines = text.split("\n");
  const patterns: readonly { readonly re: RegExp; readonly kind: ScannedSymbol["kind"] }[] = [
    { re: /^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/u, kind: "function" },
    { re: /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/u, kind: "constant" },
    { re: /^\s*export\s+(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/u, kind: "class" },
    { re: /^\s*export\s+interface\s+([A-Za-z_$][\w$]*)/u, kind: "interface" },
    { re: /^\s*export\s+type\s+([A-Za-z_$][\w$]*)/u, kind: "type" },
    { re: /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)/u, kind: "function" },
    { re: /^\s*class\s+([A-Za-z_][\w]*)/u, kind: "class" },
  ];
  for (const [index, line] of lines.entries()) {
    for (const pattern of patterns) {
      const match = pattern.re.exec(line);
      if (match?.[1]) {
        found.push({ name: match[1], kind: pattern.kind, line: index + 1 });
        break;
      }
    }
    if (found.length >= limit) break;
  }
  return found;
}

/** A simple, deterministic language label from the extension; unknown files stay null. */
export function languageOf(path: string): string | null {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return ({ ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", py: "Python", rs: "Rust", go: "Go", swift: "Swift", md: "Markdown", json: "JSON", yml: "YAML", yaml: "YAML" } as Record<string, string>)[extension] ?? null;
}

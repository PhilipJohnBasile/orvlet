/**
 * Durable agent work sessions with checkpoints (row 2961, specs/orvlet-brain-mcp.md, "Sessions"). A `WorkSession` has a
 * goal and a status; a `SessionCheckpoint` is a numbered, immutable record of where the work stands, chained to the
 * session and to the previous checkpoint. The handoff brief is rebuilt from the graph, so a new process or task
 * continues from the last checkpoint. Ported by design from an earlier project's `sessions.py` (MIT,
 * owner-authored); the code is Orvlet's. Pure over `GraphMemory`.
 */
import { createHash } from "node:crypto";
import { GraphMemory, type GraphNode, type Writer } from "./graph-memory.js";
import { projectBrief } from "./project-brain.js";
import { compareSnapshots, type SnapshotComparison, type WorkspaceSnapshot } from "./workspace-snapshot.js";

export const SESSION_STATUSES = ["active", "paused", "done"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];
const LIST_MAX = 20;
const TEXT_MAX = 1_000;
const clip = (text: string) => text.trim().slice(0, TEXT_MAX);
const clipList = (items: readonly string[] | undefined) => (items ?? []).map(clip).filter(Boolean).slice(0, LIST_MAX);
const sessionId = (projectId: string, goal: string, at: string) => `session:${createHash("sha256").update(`${projectId}\0${goal}\0${at}`).digest("hex").slice(0, 20)}`;

export interface WorkspaceMarker {
  snapshotId: string | null;
  digest: string;
  takenAt: string;
  complete: boolean;
  snapshot: WorkspaceSnapshot;
}

function markerFromSnapshot(snapshot: WorkspaceSnapshot | undefined, snapshotId: string | null = null): WorkspaceMarker | null {
  if (!snapshot) return null;
  return { snapshotId, digest: snapshot.digest, takenAt: snapshot.takenAt, complete: snapshot.incomplete.length === 0, snapshot };
}

function latestProjectSnapshot(graph: GraphMemory, projectId: string): { id: string; snapshot: WorkspaceSnapshot } | null {
  const snapshots = outgoing(graph, projectId, "HAS_SNAPSHOT")
    .filter((node) => node.kind === "RepositorySnapshot" && node.data.snapshot)
    .map((node) => ({ id: node.id, snapshot: node.data.snapshot as WorkspaceSnapshot }))
    .sort((left, right) => left.snapshot.takenAt.localeCompare(right.snapshot.takenAt));
  return snapshots.at(-1) ?? null;
}

function need(graph: GraphMemory, id: string, kind: GraphNode["kind"]): GraphNode {
  const node = graph.getNode(id);
  if (!node || node.kind !== kind) throw new Error(`${kind === "WorkSession" ? "work session" : kind.toLowerCase()} not found: ${id}`);
  return node;
}

function outgoing(graph: GraphMemory, src: string, rel: string): GraphNode[] {
  const ids = [...new Set(graph.explain(src).outgoing.filter((edge) => edge.rel === rel).map((edge) => edge.dst))];
  return ids.map((id) => graph.getNode(id)).filter((node): node is GraphNode => node !== null);
}

/** Starts a session on a project; any other active session of the project is paused. */
export function startSession(
  graph: GraphMemory,
  projectId: string,
  goal: string,
  options: { writer?: Writer; at?: string; workspaceSnapshot?: WorkspaceSnapshot; snapshotId?: string } = {},
): GraphNode {
  const project = graph.getNode(projectId);
  if (!project || project.kind !== "Project") throw new Error(`project not found: ${projectId}`);
  const text = clip(goal);
  if (!text) throw new Error("a work session needs a goal");
  for (const other of outgoing(graph, projectId, "HAS_SESSION")) {
    if (other.data.status === "active") setSessionStatus(graph, other.id, "paused", options.writer);
  }
  const at = options.at ?? new Date().toISOString();
  const id = sessionId(projectId, text, at);
  const fallbackSnap = options.workspaceSnapshot ? null : latestProjectSnapshot(graph, projectId);
  const workspaceMarker = markerFromSnapshot(options.workspaceSnapshot ?? fallbackSnap?.snapshot, options.snapshotId ?? fallbackSnap?.id ?? null);
  const meta = { writer: options.writer ?? "model", source: "agent-sessions", at };
  const session = graph.upsertNode(
    id,
    "WorkSession",
    text,
    { goal: text, status: "active", checkpoints: 0, ...(workspaceMarker ? { workspace_marker: workspaceMarker } : {}) },
    meta,
  );
  graph.addEdge(projectId, "HAS_SESSION", id, {}, meta);
  graph.deleteEdges(projectId, ["CURRENT_SESSION"]);
  graph.addEdge(projectId, "CURRENT_SESSION", id, {}, meta);
  return session;
}

export function setSessionStatus(graph: GraphMemory, id: string, status: SessionStatus, writer: Writer = "model"): GraphNode {
  const session = need(graph, id, "WorkSession");
  if (!SESSION_STATUSES.includes(status)) throw new Error(`invalid session status: ${status}`);
  return graph.upsertNode(id, "WorkSession", session.label, { ...session.data, status }, { writer, source: "agent-sessions", at: session.observedAt });
}

export interface CheckpointInput {
  summary: string;
  nextSteps?: readonly string[];
  files?: readonly string[];
  openQuestions?: readonly string[];
  workspaceSnapshot?: WorkspaceSnapshot;
  snapshotId?: string;
  writer?: Writer;
  at?: string;
}

/** Appends the next checkpoint of a session; earlier checkpoints are never changed. */
export function checkpointSession(graph: GraphMemory, id: string, input: CheckpointInput): { checkpoint: GraphNode; number: number } {
  const session = need(graph, id, "WorkSession");
  const summary = clip(input.summary);
  if (!summary) throw new Error("a checkpoint needs a summary");
  const number = Number(session.data.checkpoints ?? 0) + 1;
  const meta = { writer: input.writer ?? "model", source: "agent-sessions", ...(input.at ? { at: input.at } : {}) };
  const checkpointId = `${id}:checkpoint:${number}`;
  const owningProject = graph.explain(id).incoming.find((edge) => edge.rel === "HAS_SESSION")?.src ?? null;
  const fallbackSnap = !input.workspaceSnapshot && owningProject ? latestProjectSnapshot(graph, owningProject) : null;
  const workspaceMarker = markerFromSnapshot(input.workspaceSnapshot ?? fallbackSnap?.snapshot, input.snapshotId ?? fallbackSnap?.id ?? null);
  const checkpoint = graph.upsertNode(checkpointId, "SessionCheckpoint", `Checkpoint ${number}: ${summary.slice(0, 80)}`, {
    number, summary, next_steps: clipList(input.nextSteps), files: clipList(input.files), open_questions: clipList(input.openQuestions),
    ...(workspaceMarker ? { workspace_marker: workspaceMarker } : {}),
  }, meta);
  graph.addEdge(id, "HAS_CHECKPOINT", checkpointId, {}, meta);
  if (number > 1) graph.addEdge(checkpointId, "PREVIOUS", `${id}:checkpoint:${number - 1}`, {}, meta);
  graph.upsertNode(id, "WorkSession", session.label, { ...session.data, checkpoints: number }, { writer: session.writer, source: "agent-sessions", at: session.observedAt });
  return { checkpoint, number };
}

export type ResumeAction = "must_inspect_changed_state" | "inspect_unknown_workspace_state" | "resume_from_checkpoint";
export interface WorkspaceChangeReport {
  known: boolean;
  changed: boolean | null;
  refreshed: boolean;
  baselineDigest: string | null;
  currentDigest: string | null;
  reasons: string[];
  fileChanges: SnapshotComparison | null;
}

export interface HandoffBrief {
  session: GraphNode | null;
  checkpoint: GraphNode | null;
  nextSteps: string[];
  openQuestions: string[];
  files: string[];
  workspaceChange: WorkspaceChangeReport | null;
  recommendedAction: ResumeAction;
  context: string;
}

function compareMarkerToWorkspace(
  baseline: WorkspaceMarker | null,
  currentSnapshot: WorkspaceSnapshot | null,
  refreshed: boolean,
  maxFileChanges: number,
): { workspaceChange: WorkspaceChangeReport | null; recommendedAction: ResumeAction; lines: string[] } {
  if (!baseline || !currentSnapshot) return { workspaceChange: null, recommendedAction: "resume_from_checkpoint", lines: [] };
  const diff = compareSnapshots(baseline.snapshot, currentSnapshot);
  const cap = Math.max(1, Math.min(maxFileChanges, 500));
  const bounded: SnapshotComparison = {
    ...diff,
    added: diff.added.slice(0, cap),
    removed: diff.removed.slice(0, cap),
    changed: diff.changed.slice(0, cap),
    symbols: diff.symbols.slice(0, cap),
    symbolsUnknown: diff.symbolsUnknown.slice(0, cap),
    bodyOnly: diff.bodyOnly.slice(0, cap),
  };
  const anyDiff = diff.added.length + diff.removed.length + diff.changed.length > 0;
  const changed = anyDiff ? true : diff.noChange ? false : null;
  const known = changed !== null && diff.complete;
  const recommendedAction: ResumeAction = changed === true ? "must_inspect_changed_state" : changed === null ? "inspect_unknown_workspace_state" : "resume_from_checkpoint";
  const workspaceChange: WorkspaceChangeReport = {
    known, changed, refreshed, baselineDigest: baseline.digest, currentDigest: currentSnapshot.digest,
    reasons: diff.reasons, fileChanges: bounded,
  };
  const lines: string[] = [`WORKSPACE CHANGE: ${diff.summary}`];
  if (bounded.added.length) lines.push(`ADDED FILES: ${bounded.added.join(", ")}`);
  if (bounded.removed.length) lines.push(`REMOVED FILES: ${bounded.removed.join(", ")}`);
  for (const sym of bounded.symbols) {
    lines.push(`SYMBOLS ${sym.path}: +${sym.added.join(",") || "-"} -${sym.removed.join(",") || "-"} signature:${sym.signatureChanged.join(",") || "-"}`);
  }
  if (bounded.bodyOnly.length) lines.push(`BODY ONLY: ${bounded.bodyOnly.join(", ")}`);
  if (bounded.symbolsUnknown.length) lines.push(`SYMBOLS UNKNOWN: ${bounded.symbolsUnknown.join(", ")}`);
  lines.push(`RESUME ACTION: ${recommendedAction}`);
  if (recommendedAction === "must_inspect_changed_state") {
    lines.push("Instruction: Workspace files or symbols changed since the checkpoint marker; inspect the changed state before following old next steps.");
  } else if (recommendedAction === "inspect_unknown_workspace_state") {
    lines.push("Instruction: Workspace coverage is incomplete; inspect the workspace before assuming no changes.");
  }
  return { workspaceChange, recommendedAction, lines };
}

/** Where to continue: the current session's goal, its latest checkpoint, workspace drift since checkpoint, and the project's brief. */
export function handoffBrief(
  graph: GraphMemory,
  projectId: string,
  options: { currentSnapshot?: WorkspaceSnapshot; maxFileChanges?: number } = {},
): HandoffBrief {
  const brief = projectBrief(graph, projectId);
  const current = outgoing(graph, projectId, "CURRENT_SESSION")[0] ?? null;
  const session = current && current.kind === "WorkSession" ? graph.getNode(current.id) : null;
  const checkpoints = session ? outgoing(graph, session.id, "HAS_CHECKPOINT").sort((left, right) => Number(right.data.number) - Number(left.data.number)) : [];
  const checkpoint = checkpoints[0] ?? null;
  const list = (key: string) => (checkpoint && Array.isArray(checkpoint.data[key]) ? (checkpoint.data[key] as string[]) : []);
  const mark = (node: GraphNode) => (node.verified ? "" : " [unverified]");
  const baseline = (checkpoint?.data.workspace_marker as WorkspaceMarker | undefined)
    ?? (session?.data.workspace_marker as WorkspaceMarker | undefined)
    ?? null;
  const currentSnap = options.currentSnapshot ?? latestProjectSnapshot(graph, projectId)?.snapshot ?? null;
  const drift = compareMarkerToWorkspace(baseline, currentSnap, options.currentSnapshot !== undefined, options.maxFileChanges ?? 100);
  const lines: string[] = [];
  if (session) {
    lines.push(`SESSION ${String(session.data.goal)} (${String(session.data.status)}, ${Number(session.data.checkpoints ?? 0)} checkpoints)${mark(session)}`);
    if (checkpoint) {
      lines.push(`LAST CHECKPOINT ${Number(checkpoint.data.number)}: ${String(checkpoint.data.summary)}${mark(checkpoint)}`);
      if (list("next_steps").length > 0) lines.push("NEXT STEPS", ...list("next_steps").map((step) => `- ${step}`));
      if (list("open_questions").length > 0) lines.push("OPEN QUESTIONS", ...list("open_questions").map((question) => `- ${question}`));
      if (list("files").length > 0) lines.push(`FILES ${list("files").join(", ")}`);
    } else lines.push("No checkpoint yet.");
    lines.push(...drift.lines);
  } else lines.push("No work session yet.");
  lines.push(brief.context);
  return {
    session, checkpoint, nextSteps: list("next_steps"), openQuestions: list("open_questions"), files: list("files"),
    workspaceChange: drift.workspaceChange, recommendedAction: drift.recommendedAction, context: lines.join("\n"),
  };
}

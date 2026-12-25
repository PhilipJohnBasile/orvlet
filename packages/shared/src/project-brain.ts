/**
 * Project memory and briefs (row 2960, specs/project-brain.md): projects, tasks, blockers and decisions kept as graph
 * memory, and a bounded brief an agent can read instead of rereading the whole project. Ported by design from an earlier project's
 * `projects.py` (MIT, owner-authored); the code is Orvlet's. Pure over `GraphMemory`.
 *
 * Writes through this module are the agent's or the user's own statements, so they are stored with the writer the caller
 * names (default `model`, unverified). A verified node (one a source adapter ingested) is never overwritten here.
 */
import { createHash } from "node:crypto";
import { GraphMemory, type GraphNode, type Writer } from "./graph-memory.js";

export const TASK_STATUSES = ["backlog", "todo", "in_progress", "blocked", "done", "cancelled"] as const;
export const TASK_PRIORITIES = ["low", "normal", "high", "critical"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
const STATUS_ORDER: Record<string, number> = { in_progress: 0, todo: 1, backlog: 2, blocked: 3, done: 4, cancelled: 5 };
const PRIORITY_ORDER: Record<string, number> = { critical: 0, high: 1, normal: 2, low: 3 };
const BLOCKER_RELS = ["BLOCKED_BY", "AWAITING", "NEEDS"] as const;

const makeId = (prefix: string, ...parts: string[]) => `${prefix}:${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 20)}`;

function need(graph: GraphMemory, id: string, kind: GraphNode["kind"]): GraphNode {
  const node = graph.getNode(id);
  if (!node) throw new Error(`${kind.toLowerCase()} not found: ${id}`);
  if (node.kind !== kind) throw new Error(`expected ${kind}, found ${node.kind}: ${id}`);
  return node;
}

function linked(graph: GraphMemory, src: string, rel: string): GraphNode[] {
  const { outgoing } = graph.explain(src);
  const ids = [...new Set(outgoing.filter((edge) => edge.rel === rel).map((edge) => edge.dst))].sort();
  return ids.map((id) => graph.getNode(id)).filter((node): node is GraphNode => node !== null);
}

function refuseVerified(existing: GraphNode | null, what: string): void {
  if (existing?.verified) throw new Error(`verified ${what} must be updated by their source adapter`);
}

export function createProject(
  graph: GraphMemory,
  name: string,
  options: { projectId?: string; description?: string; repository?: string; writer?: Writer } = {},
): GraphNode {
  const label = name.trim();
  if (!label) throw new Error("project name must not be empty");
  const id = (options.projectId ?? makeId("project", label)).trim();
  const existing = graph.getNode(id);
  if (existing && existing.kind !== "Project") throw new Error(`project id is already used by ${existing.kind}: ${id}`);
  refuseVerified(existing, "projects");
  const data = { ...existing?.data, description: options.description ?? "", repository: options.repository ?? null, status: "active" };
  return graph.upsertNode(id, "Project", label, data, { writer: options.writer ?? "model", source: "project-brain" });
}

export interface TaskInput {
  taskId?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  owner?: string;
  dueAt?: string;
  blockedBy?: readonly string[];
  writer?: Writer;
}

export function rememberTask(graph: GraphMemory, projectId: string, title: string, input: TaskInput = {}): GraphNode {
  need(graph, projectId, "Project");
  const label = title.trim();
  if (!label) throw new Error("task title must not be empty");
  const status = input.status ?? "todo";
  const priority = input.priority ?? "normal";
  if (!TASK_STATUSES.includes(status)) throw new Error(`invalid task status: ${status}`);
  if (!TASK_PRIORITIES.includes(priority)) throw new Error(`invalid task priority: ${priority}`);
  const id = (input.taskId ?? makeId("task", projectId, label)).trim();
  const existing = graph.getNode(id);
  if (existing && existing.kind !== "Task") throw new Error(`task id is already used by ${existing.kind}: ${id}`);
  refuseVerified(existing, "tasks");
  const blockers = [...new Set(input.blockedBy ?? [])];
  for (const blocker of blockers) if (!graph.getNode(blocker)) throw new Error(`task blocker not found: ${blocker}`);
  const meta = { writer: input.writer ?? "model", source: "project-brain" };
  const data = { ...existing?.data, description: input.description ?? "", status, priority, owner: input.owner ?? null, due_at: input.dueAt ?? null };
  const task = graph.upsertNode(id, "Task", label, data, meta);
  graph.addEdge(projectId, "HAS_TASK", id, {}, meta);
  graph.deleteEdges(id, ["BLOCKED_BY"]);
  for (const blocker of blockers) graph.addEdge(id, "BLOCKED_BY", blocker, {}, meta);
  return task;
}

export function setTaskStatus(graph: GraphMemory, taskId: string, status: TaskStatus, note?: string, writer: Writer = "model"): GraphNode {
  const task = need(graph, taskId, "Task");
  refuseVerified(task, "tasks");
  if (!TASK_STATUSES.includes(status)) throw new Error(`invalid task status: ${status}`);
  const data = { ...task.data, status, ...(note === undefined ? {} : { status_note: note }) };
  return graph.upsertNode(taskId, "Task", task.label, data, { writer, source: "project-brain" });
}

export function recordDecision(
  graph: GraphMemory,
  projectId: string,
  title: string,
  rationale: string,
  options: { decisionId?: string; status?: "proposed" | "accepted" | "rejected"; supersedesId?: string; writer?: Writer } = {},
): GraphNode {
  need(graph, projectId, "Project");
  const label = title.trim();
  if (!label) throw new Error("decision title must not be empty");
  const status = options.status ?? "accepted";
  if (!["proposed", "accepted", "rejected"].includes(status)) throw new Error(`invalid decision status: ${status}`);
  const id = (options.decisionId ?? makeId("decision", projectId, label, rationale)).trim();
  const existing = graph.getNode(id);
  if (existing && existing.kind !== "Decision") throw new Error(`decision id is already used by ${existing.kind}: ${id}`);
  refuseVerified(existing, "decisions");
  if (options.supersedesId) need(graph, options.supersedesId, "Decision");
  const meta = { writer: options.writer ?? "model", source: "project-brain" };
  const decision = graph.upsertNode(id, "Decision", label, { rationale, status }, meta);
  graph.addEdge(projectId, "HAS_DECISION", id, {}, meta);
  if (options.supersedesId) graph.supersede(options.supersedesId, id, "project decision replaced", meta);
  return decision;
}

export interface BriefTask {
  id: string; title: string; status: string; priority: string; owner: unknown; dueAt: unknown;
  blockers: { id: string; label: string }[]; verified: boolean;
}
export interface ProjectBrief {
  project: GraphNode;
  taskCounts: Record<string, number>;
  nextActions: BriefTask[];
  blockedTasks: BriefTask[];
  activeDecisions: { id: string; title: string; status: unknown; rationale: unknown; verified: boolean }[];
  context: string;
}

const clamp = (value: number | undefined, fallback: number) => Math.max(1, Math.min(value ?? fallback, 100));

/** A bounded brief: what to do next, what is blocked and why, and the decisions in force (superseded ones leave). */
export function projectBrief(graph: GraphMemory, projectId: string, options: { maxNextActions?: number; maxBlocked?: number; maxDecisions?: number } = {}): ProjectBrief {
  const project = need(graph, projectId, "Project");
  const tasks: BriefTask[] = linked(graph, projectId, "HAS_TASK").map((task) => ({
    id: task.id,
    title: task.label,
    status: String(task.data.status ?? "todo"),
    priority: String(task.data.priority ?? "normal"),
    owner: task.data.owner ?? null,
    dueAt: task.data.due_at ?? null,
    verified: task.verified,
    blockers: BLOCKER_RELS.flatMap((rel) => linked(graph, task.id, rel)).map((item) => ({ id: item.id, label: item.label })),
  }));
  const key = (task: BriefTask) => [STATUS_ORDER[task.status] ?? 99, PRIORITY_ORDER[task.priority] ?? 99, String(task.dueAt ?? "9999-12-31"), task.id] as const;
  const byKey = (left: BriefTask, right: BriefTask) => {
    const a = key(left);
    const b = key(right);
    for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
    return 0;
  };
  const nextActions = tasks
    .filter((task) => ["in_progress", "todo", "backlog"].includes(task.status) && task.blockers.length === 0)
    .sort(byKey)
    .slice(0, clamp(options.maxNextActions, 10));
  const blockedTasks = tasks.filter((task) => task.status === "blocked" || task.blockers.length > 0).sort(byKey).slice(0, clamp(options.maxBlocked, 10));
  const seen = new Set<string>();
  const activeDecisions: ProjectBrief["activeDecisions"] = [];
  for (const decision of linked(graph, projectId, "HAS_DECISION")) {
    const resolved = graph.resolveActive(decision.id);
    if (!resolved.activeId || seen.has(resolved.activeId) || resolved.cycle || resolved.ambiguous) continue;
    const active = graph.getNode(resolved.activeId);
    if (!active || active.data.status === "rejected") continue;
    seen.add(resolved.activeId);
    activeDecisions.push({ id: active.id, title: active.label, status: active.data.status, rationale: active.data.rationale, verified: active.verified });
  }
  activeDecisions.sort((left, right) => left.id.localeCompare(right.id));
  activeDecisions.splice(clamp(options.maxDecisions, 10));
  const taskCounts: Record<string, number> = {};
  for (const task of tasks) taskCounts[task.status] = (taskCounts[task.status] ?? 0) + 1;
  const mark = (verified: boolean) => (verified ? "" : " [unverified]");
  const lines = [`PROJECT ${project.label} (${projectId})`, "NEXT ACTIONS"];
  for (const task of nextActions) lines.push(`- [${task.status}/${task.priority}] ${task.title} (${task.id})${mark(task.verified)}`);
  if (blockedTasks.length > 0) {
    lines.push("BLOCKED");
    for (const task of blockedTasks) lines.push(`- ${task.title}: ${task.blockers.map((blocker) => blocker.label).join(", ") || "marked blocked"}`);
  }
  if (activeDecisions.length > 0) {
    lines.push("ACTIVE DECISIONS");
    for (const decision of activeDecisions) lines.push(`- ${decision.title}: ${String(decision.rationale ?? "")}${mark(decision.verified)}`);
  }
  return { project, taskCounts: Object.fromEntries(Object.entries(taskCounts).sort()), nextActions, blockedTasks, activeDecisions, context: lines.join("\n") };
}

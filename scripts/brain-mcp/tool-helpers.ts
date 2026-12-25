// Shared argument parsers and workspace helpers for `scripts/brain-mcp/tools.ts`.
import { basename, relative, resolve, sep } from "node:path";
import { GraphMemory } from "@orvlet/shared/graph-memory";
import { createProject } from "@orvlet/shared/project-brain";
import type { SoulMountOverride } from "@orvlet/shared/soul-canons";
import { takeSnapshot } from "@orvlet/brain/workspace-walk";
import { buildSnapshot, type WorkspaceSnapshot } from "@orvlet/shared/workspace-snapshot";
import type { AuditEvent, RestorePoint } from "@orvlet/shared/memory-lifecycle";
import type { ScarEvidence } from "@orvlet/shared/scar-memory";

export interface ToolContext { graph: GraphMemory; cwd: string; audit: AuditEvent[]; restorePoints: RestorePoint[] }

export const text = (args: Record<string, unknown>, key: string, required = true): string => {
  const value = args[key];
  if (value === undefined || value === null) {
    if (required) throw new Error(`${key} is required`);
    return "";
  }
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value;
};
export const list = (args: Record<string, unknown>, key: string): string[] => {
  const value = args[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new Error(`${key} must be a list of strings`);
  return value as string[];
};
export const str = { type: "string" };
export const strings = { type: "array", items: { type: "string" } };
export const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

/** The workspace's project: the named one, else the folder's own project (created on first use). */
export function projectOf(args: Record<string, unknown>, { graph, cwd }: ToolContext): string {
  const named = text(args, "project", false).trim();
  if (named) {
    if (!graph.getNode(named)) throw new Error(`project not found: ${named}`);
    return named;
  }
  const id = `project:${basename(cwd) || "workspace"}`;
  if (!graph.getNode(id)) createProject(graph, basename(cwd) || "workspace", { projectId: id });
  return id;
}

export const EVIDENCE_KINDS = ["tool_failure", "test_failure", "user_correction", "review_comment"];
export function evidenceOf(args: Record<string, unknown>): ScarEvidence[] {
  const value = args.evidence;
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("evidence must be a list");
  return value.map((entry) => {
    const item = entry as Record<string, unknown>;
    if (!item || typeof item.ref !== "string" || typeof item.kind !== "string" || !EVIDENCE_KINDS.includes(item.kind)) {
      throw new Error(`each evidence entry needs a kind (${EVIDENCE_KINDS.join(", ")}) and a ref`);
    }
    return { kind: item.kind as ScarEvidence["kind"], ref: item.ref, ...(typeof item.sha === "string" ? { sha: item.sha } : {}) };
  });
}

export const SNAPSHOT_KEEP = 5;
/** Snapshot the workspace for session markers, excluding ORVLET_BRAIN_FILE if it resides inside cwd. */
export async function workspaceMarkerSnapshot(cwd: string): Promise<WorkspaceSnapshot> {
  const snap = await takeSnapshot(cwd);
  const brainEnv = process.env.ORVLET_BRAIN_FILE;
  if (!brainEnv) return snap;
  const rel = relative(resolve(cwd), resolve(brainEnv)).split(sep).join("/");
  if (!rel || rel.startsWith("..")) return snap;
  return buildSnapshot(snap.files.filter((f) => f.path !== rel), snap.incomplete, snap.takenAt);
}

export function parseOverrides(raw: unknown): SoulMountOverride[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error("session_overrides must be an array");
  return raw.map((item) => {
    const obj = item as Record<string, unknown>;
    if (!obj || typeof obj.soul !== "string") throw new Error("each session_override needs a soul slug");
    return {
      soul: obj.soul,
      ...(typeof obj.version === "string" ? { version: obj.version } : {}),
      ...(typeof obj.required === "boolean" ? { required: obj.required } : {}),
      ...(typeof obj.priority === "number" ? { priority: obj.priority } : {}),
    };
  });
}

export function stringOrList(args: Record<string, unknown>, key: string): string | string[] {
  const v = args[key];
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.length > 0 && v.every((item) => typeof item === "string")) return v as string[];
  throw new Error(`${key} must be an evaluation id or non-empty list of ids`);
}

/** The workspace snapshots kept in the brain, oldest first. */
export function storedSnapshots(graph: GraphMemory, projectId: string): { id: string; snapshot: WorkspaceSnapshot }[] {
  return graph.explain(projectId).outgoing.filter((edge) => edge.rel === "HAS_SNAPSHOT").map((edge) => graph.getNode(edge.dst))
    .filter((node): node is NonNullable<typeof node> => node !== null)
    .map((node) => ({ id: node.id, snapshot: node.data.snapshot as WorkspaceSnapshot }))
    .sort((left, right) => left.snapshot.takenAt.localeCompare(right.snapshot.takenAt));
}

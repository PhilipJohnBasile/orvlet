// Purge one project's stored state (specs/project-state-purge.md, ledger row 1859). The plan lists
// what is stored for exactly one project; the purge removes only that plan, only after the caller
// confirmed its digest, and never while the project has a running task.
import { createHash } from "node:crypto";
import { lstat, readdir, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { teamBoardDir } from "@orvlet/shared/team-board-node";
import { getWorkspaceHash } from "../paths.js";
import type {
  ProjectPurgeItem,
  ProjectPurgeItemKind,
  ProjectPurgePlan,
  ProjectPurgePorts,
  ProjectPurgeResult,
  ProjectPurgeTarget,
} from "./projectStatePurgeTypes.js";
import { workspaceOutputsKey } from "../task-outputs/taskOutputStore.js";

export class ProjectPurgeRefusal extends Error {}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function normalize(target: ProjectPurgeTarget): ProjectPurgeTarget {
  if (!target.workspacePath || !isAbsolute(target.workspacePath)) {
    throw new ProjectPurgeRefusal("The project path must be absolute.");
  }
  const workspacePath = resolve(target.workspacePath);
  const identity = target.workspaceIdentity?.trim();
  if (identity && identity !== target.workspacePath && identity !== workspacePath) {
    throw new ProjectPurgeRefusal("This project lives on another host; delete its data there.");
  }
  return { workspacePath };
}

async function measure(dir: string): Promise<{ exists: boolean; files: number; bytes: number }> {
  let info;
  try {
    info = await lstat(dir);
  } catch {
    return { exists: false, files: 0, bytes: 0 };
  }
  if (!info.isDirectory()) return { exists: true, files: 1, bytes: info.size };
  let files = 0;
  let bytes = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = await measure(full);
      files += inner.files;
      bytes += inner.bytes;
    } else {
      files += 1;
      bytes += (await lstat(full)).size;
    }
  }
  return { exists: true, files, bytes };
}

function folderTargets(
  dataRoot: string,
  workspacePath: string,
): Array<{ kind: ProjectPurgeItemKind; label: string; path: string }> {
  const key = workspacePath;
  return [
    { kind: "sessionSnapshots", label: "Session snapshots", path: join(dataRoot, "v2", "sessions", getWorkspaceHash(workspacePath)) },
    { kind: "fileHistory", label: "File history (checkpoints)", path: join(dataRoot, "v2", "checkpoints", getWorkspaceHash(workspacePath)) },
    { kind: "taskScratch", label: "Task scratch files", path: join(dataRoot, "task-scratch", "v1", workspaceOutputsKey(key)) },
    { kind: "taskOutputs", label: "Task outputs", path: join(dataRoot, "task-outputs", "v1", workspaceOutputsKey(key)) },
    { kind: "teamBoard", label: "Team board log", path: teamBoardDir(dataRoot, { workspacePath }) },
  ];
}

function assertSafe(dataRoot: string, workspacePath: string, path: string): void {
  const root = resolve(dataRoot);
  const candidate = resolve(path);
  const source = resolve(workspacePath);
  if (!inside(root, candidate) || candidate === source || inside(candidate, source) || inside(source, candidate)) {
    throw new ProjectPurgeRefusal("Refusing to remove a folder outside this project's stored state.");
  }
}

export async function previewProjectStatePurge(ports: ProjectPurgePorts, raw: ProjectPurgeTarget): Promise<ProjectPurgePlan> {
  const { workspacePath } = normalize(raw);
  const target = { workspacePath };
  const tasks = await ports.listTasks(target);
  const items: ProjectPurgeItem[] = [];
  if (tasks.length > 0) {
    items.push({ kind: "tasks", label: "Tasks and transcripts", files: 0, bytes: 0, taskCount: tasks.length });
  }
  for (const folder of folderTargets(ports.dataRoot, workspacePath)) {
    assertSafe(ports.dataRoot, workspacePath, folder.path);
    const size = await measure(folder.path);
    if (size.exists) items.push({ ...folder, files: size.files, bytes: size.bytes });
  }
  if (await ports.hasConfigEntry(workspacePath)) {
    items.push({ kind: "configEntry", label: "Recent projects entry", files: 0, bytes: 0 });
  }
  const planId = createHash("sha256")
    .update(JSON.stringify({ workspacePath, items, tasks: tasks.map((task) => task.taskId).sort() }))
    .digest("hex")
    .slice(0, 32);
  return {
    workspacePath,
    items,
    planId,
    runningTasks: tasks.filter((task) => task.status === "running"),
  };
}

export async function purgeProjectState(
  ports: ProjectPurgePorts,
  raw: ProjectPurgeTarget,
  confirmedPlanId: string,
): Promise<ProjectPurgeResult> {
  const plan = await previewProjectStatePurge(ports, raw);
  if (plan.runningTasks.length > 0) throw new ProjectPurgeRefusal("Stop the running tasks of this project first.");
  if (typeof confirmedPlanId !== "string" || confirmedPlanId !== plan.planId) {
    throw new ProjectPurgeRefusal("The project's stored data changed; review the list again.");
  }
  const target = { workspacePath: plan.workspacePath };
  for (const item of plan.items) {
    if (item.kind === "tasks") {
      for (const task of await ports.listTasks(target)) await ports.deleteTask(target, task.taskId);
    } else if (item.kind === "configEntry") {
      await ports.removeConfigEntry(plan.workspacePath);
    } else if (item.path) {
      assertSafe(ports.dataRoot, plan.workspacePath, item.path);
      await rm(item.path, { recursive: true, force: true });
    }
  }
  return { removed: plan.items };
}

export type { ProjectPurgeItem, ProjectPurgePlan, ProjectPurgePorts, ProjectPurgeResult, ProjectPurgeTarget, ProjectPurgeTask } from "./projectStatePurgeTypes.js";

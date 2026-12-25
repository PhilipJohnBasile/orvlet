import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { teamBoardDir } from "@orvlet/shared/team-board-node";
import { getWorkspaceHash } from "../src/paths.js";
import {
  previewProjectStatePurge,
  purgeProjectState,
  ProjectPurgeRefusal,
  type ProjectPurgePorts,
  type ProjectPurgeTask,
} from "../src/project-state-purge/projectStatePurge.js";
import { workspaceOutputsKey } from "../src/task-outputs/taskOutputStore.js";

async function put(path: string, text = "x"): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

interface Fixture {
  root: string;
  dataRoot: string;
  a: string;
  b: string;
  tasks: Map<string, ProjectPurgeTask[]>;
  recent: string[];
  ports: ProjectPurgePorts;
}

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-purge-"));
  const dataRoot = join(root, ".orvlet");
  const a = join(root, "proj-a");
  const b = join(root, "proj-b");
  await put(join(a, "src", "main.ts"), "source of a");
  await put(join(b, "src", "main.ts"), "source of b");
  for (const path of [a, b]) {
    await put(join(dataRoot, "v2", "sessions", getWorkspaceHash(path), "t1.json"), "snap");
    await put(join(dataRoot, "v2", "checkpoints", getWorkspaceHash(path), "c1.json"), "ckpt");
    await put(join(dataRoot, "task-scratch", "v1", workspaceOutputsKey(path), "t1", "n.md"), "note");
    await put(join(dataRoot, "task-outputs", "v1", workspaceOutputsKey(path), "t1.json"), "{}");
    await put(join(teamBoardDir(dataRoot, { workspacePath: path }), "board.jsonl"), "{}");
  }
  const tasks = new Map<string, ProjectPurgeTask[]>([
    [a, [{ taskId: "ta1", title: "one", status: "completed" }]],
    [b, [{ taskId: "tb1", title: "two", status: "completed" }]],
  ]);
  const recent = [a, b];
  const ports: ProjectPurgePorts = {
    dataRoot,
    listTasks: async (target) => tasks.get(target.workspacePath) ?? [],
    deleteTask: async (target, taskId) => {
      tasks.set(target.workspacePath, (tasks.get(target.workspacePath) ?? []).filter((t) => t.taskId !== taskId));
    },
    hasConfigEntry: async (path) => recent.includes(path),
    removeConfigEntry: async (path) => {
      recent.splice(recent.indexOf(path), 1);
    },
  };
  return { root, dataRoot, a, b, tasks, recent, ports };
}

async function snapshot(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else out.push(`${full}=${await readFile(full, "utf8")}`);
    }
  }
  await walk(dir);
  return out.sort();
}

const exists = (p: string) => stat(p).then(() => true, () => false);

test("preview lists only this project's state and deletes nothing", async () => {
  const f = await fixture();
  try {
    const before = await snapshot(f.root);
    const plan = await previewProjectStatePurge(f.ports, { workspacePath: f.a });
    assert.deepEqual(plan.items.map((i) => i.kind).sort(), ["configEntry", "fileHistory", "sessionSnapshots", "taskOutputs", "taskScratch", "tasks", "teamBoard"]);
    assert.ok(plan.items.every((i) => !i.path || i.path.includes(getWorkspaceHash(f.a)) || i.path.includes(workspaceOutputsKey(f.a)) || i.path.startsWith(teamBoardDir(f.dataRoot, { workspacePath: f.a }))));
    assert.deepEqual(await snapshot(f.root), before);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("purge needs the confirmed plan id", async () => {
  const f = await fixture();
  try {
    const before = await snapshot(f.root);
    await assert.rejects(purgeProjectState(f.ports, { workspacePath: f.a }, "wrong"), ProjectPurgeRefusal);
    assert.deepEqual(await snapshot(f.root), before);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("purge refuses while a task of the project runs", async () => {
  const f = await fixture();
  try {
    f.tasks.set(f.a, [{ taskId: "ta1", title: "one", status: "running" }]);
    const plan = await previewProjectStatePurge(f.ports, { workspacePath: f.a });
    const before = await snapshot(f.root);
    await assert.rejects(purgeProjectState(f.ports, { workspacePath: f.a }, plan.planId), /running tasks/);
    assert.deepEqual(await snapshot(f.root), before);
    assert.equal(f.tasks.get(f.a)?.length, 1);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("purge removes the project only; other projects and the source folder stay identical", async () => {
  const f = await fixture();
  try {
    const bBefore = await snapshot(join(f.root, "proj-b"));
    const aSource = await snapshot(f.a);
    const plan = await previewProjectStatePurge(f.ports, { workspacePath: f.a });
    await purgeProjectState(f.ports, { workspacePath: f.a }, plan.planId);
    assert.equal(await exists(join(f.dataRoot, "v2", "checkpoints", getWorkspaceHash(f.a))), false);
    assert.equal(await exists(join(f.dataRoot, "task-scratch", "v1", workspaceOutputsKey(f.a))), false);
    assert.equal(await exists(teamBoardDir(f.dataRoot, { workspacePath: f.a })), false);
    assert.deepEqual(f.tasks.get(f.a), []);
    assert.deepEqual(f.recent, [f.b]);
    assert.deepEqual(await snapshot(f.a), aSource);
    assert.deepEqual(await snapshot(join(f.root, "proj-b")), bBefore);
    assert.equal(await exists(join(f.dataRoot, "v2", "checkpoints", getWorkspaceHash(f.b), "c1.json")), true);
    assert.equal(await exists(join(f.dataRoot, "team")), true);
    assert.equal((await previewProjectStatePurge(f.ports, { workspacePath: f.a })).items.length, 0);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("a project folder inside the data root is never removed and remote identities are refused", async () => {
  const f = await fixture();
  try {
    const nested = join(f.dataRoot, "v2", "checkpoints");
    await assert.rejects(previewProjectStatePurge(f.ports, { workspacePath: nested }), ProjectPurgeRefusal);
    await assert.rejects(
      previewProjectStatePurge(f.ports, { workspacePath: f.a, workspaceIdentity: "ssh://host/proj-a" }),
      /another host/,
    );
    await assert.rejects(previewProjectStatePurge(f.ports, { workspacePath: "relative" }), /absolute/);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

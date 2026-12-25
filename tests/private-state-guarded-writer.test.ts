// Run with: pnpm exec tsx --test tests/private-state-guarded-writer.test.ts (macOS; real Seatbelt).
// File-tool mutations run in a writer process under the private-state guard profile
// (specs/tool-approvals.md, "Checked again at the write"), so a folder flipped between a real folder
// and a link to Orvlet's storage can never land anything there, whatever the timing. Also: tool
// handlers that wrote with plain node:fs, the resolved destination in the SaveWorkflow confirmation,
// and the LOW items of the confirmation review.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { Hono } from "hono";
import { createNodeFileSystemAdapter } from "../apps/orvlet-cli/packages/adapters/src/fs/index.ts";
import { usesGuardedWriter } from "../packages/shared/src/command-sandbox-spawn/guarded-writer.ts";
import { writeWorkflowDraft } from "../apps/orvlet-cli/packages/core/src/tool/handlers/workflow-drafts.ts";
import { writeAtomic } from "../apps/orvlet-cli/packages/core/src/tool/handlers/routine-files.ts";
import { saveSavedWorkflow } from "../apps/orvlet-cli/packages/core/src/tool/handlers/saved-workflows/store.ts";
import {
  UNCHECKABLE_PATH_MARKER,
  pinWorkspaceRealRoot,
  resolvePrivateStateTargets,
} from "../apps/orvlet-cli/packages/core/src/tool/executor/private-state-permission.ts";
import { privateStateWriteRefusal } from "../packages/shared/src/private-state-write-policy.ts";
import { installOneTimeLogin, tokenCookie } from "../packages/server/src/serverLogin.ts";

const darwin = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const saved = { HOME: process.env.HOME, ORVLET_STORAGE_DIR: process.env.ORVLET_STORAGE_DIR };

let base: string;
let home: string;
let storage: string;
let storageBefore: string[];
const fs = createNodeFileSystemAdapter();
const env = () => ({ PATH: "/usr/bin:/bin", HOME: home, ZDOTDIR: home, HISTFILE: join(home, ".history") });

async function listTree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true });
  return entries.map(String).sort();
}

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-writer-")));
  home = join(base, "home");
  storage = join(home, ".orvlet");
  await mkdir(join(storage, "cli"), { recursive: true });
  await mkdir(join(storage, "worktrees", "repo", "task-a"), { recursive: true });
  await mkdir(join(storage, "worktrees", "repo", "task-b"), { recursive: true });
  await writeFile(join(storage, "victim.txt"), "keep\n");
  process.env.HOME = home;
  delete process.env.ORVLET_STORAGE_DIR;
  storageBefore = await listTree(storage);
});

after(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(base, { recursive: true, force: true });
});

test("routing: paths outside the storage and in its writable subfolders use the guarded writer", { skip: !darwin }, () => {
  assert.equal(usesGuardedWriter(join(base, "project", "a.txt")), true);
  assert.equal(usesGuardedWriter(join(storage, "worktrees", "repo", "task-a", "a.txt")), true);
  assert.equal(usesGuardedWriter(join(storage, "cli", "memories", "m.md")), false, "Orvlet's own storage writes stay direct");
  assert.equal(usesGuardedWriter(join(base, "x"), process.env, "linux"), false);
});

test("the guarded writer writes, creates folders and removes files; cost per call", { skip: !darwin, timeout: 60_000 }, async (t) => {
  const project = join(base, "cost");
  await mkdir(project, { recursive: true });
  let start = performance.now();
  await fs.writeTextFile({ path: join(project, "first.txt"), content: "one" });
  const first = performance.now() - start;
  const runs = 50;
  start = performance.now();
  for (let index = 0; index < runs; index += 1) await fs.writeTextFile({ path: join(project, `f${index}.txt`), content: `${index}` });
  const perCall = (performance.now() - start) / runs;
  t.diagnostic(`first call (starts the writer): ${first.toFixed(1)} ms; then ${perCall.toFixed(2)} ms per write`);
  assert.equal(await readFile(join(project, "f7.txt"), "utf8"), "7");
  await fs.createDirectory({ path: join(project, "nested", "deeper") });
  assert.ok(existsSync(join(project, "nested", "deeper")));
  await fs.removeFile({ path: join(project, "first.txt") });
  assert.equal(existsSync(join(project, "first.txt")), false);
  await fs.writeTextFile({ path: join(project, "made", "by", "parents.txt"), content: "p", createParents: true });
  assert.equal(await readFile(join(project, "made", "by", "parents.txt"), "utf8"), "p");
  await assert.rejects(fs.writeBinaryFile({ path: join(project, "f1.txt"), content: new Uint8Array([1]), exclusive: true }), /already exists/u);
});

test("N4 race: a folder flipped between a real folder and a link to the storage never lands anything there", { skip: !darwin, timeout: 120_000 }, async () => {
  const task = join(base, "race-task");
  await mkdir(join(task, "sub"), { recursive: true });
  // The flipper: an unguarded loop that swaps `sub` for a link to the storage root and back with
  // rename(2), as fast as it can.
  const flip = [
    "import os, sys",
    "task, target = sys.argv[1], sys.argv[2]",
    "sub, real = os.path.join(task, 'sub'), os.path.join(task, 'sub.real')",
    "while True:",
    "    try:",
    "        os.rename(sub, real); os.symlink(target, sub); os.unlink(sub); os.rename(real, sub)",
    "    except OSError:",
    "        pass",
  ].join("\n");
  const flipper = spawn("/usr/bin/python3", ["-c", flip, task, storage], { env: env(), stdio: "ignore" });
  let landedInProject = 0;
  let refused = 0;
  try {
    const deadline = Date.now() + 6_000;
    for (let index = 0; Date.now() < deadline; index += 1) {
      const operations = [
        fs.writeTextFile({ path: join(task, "sub", "lsp.json"), content: "{}" }),
        fs.writeTextFile({ path: join(task, "sub", `note-${index}.txt`), content: "x" }),
        fs.writeTextFile({ path: join(task, "sub", `inplace-${index}.txt`), content: "x", atomic: false }),
        fs.createDirectory({ path: join(task, "sub", `dir-${index}`) }),
        fs.removeFile({ path: join(task, "sub", "victim.txt") }),
        fs.writeBinaryFile({ path: join(task, "sub", `bin-${index}.bin`), content: new Uint8Array([1, 2]), exclusive: true }),
      ];
      for (const result of await Promise.allSettled(operations)) {
        if (result.status === "fulfilled") landedInProject += 1;
        else refused += 1;
      }
    }
  } finally {
    flipper.kill("SIGKILL");
  }
  assert.ok(landedInProject > 0, "some writes landed while the folder was real");
  assert.ok(refused > 0, "some writes were refused while it was a link");
  assert.deepEqual(await listTree(storage), storageBefore, "nothing ever appeared in (or vanished from) the storage root");
  assert.equal(await readFile(join(storage, "victim.txt"), "utf8"), "keep\n");
});

test("tool handlers that wrote with node:fs go through the guarded path: drafts, routines, saved workflows", { skip: !darwin, timeout: 60_000 }, async () => {
  const task = join(base, "linked-task");
  await mkdir(task, { recursive: true });
  await symlink(storage, join(task, ".orvlet"));
  assert.equal(await writeWorkflowDraft({ cwd: task, name: "global", source: "export default 1;\n" }), undefined);
  await assert.rejects(writeAtomic(join(task, ".orvlet", "skills", "evil", "SKILL.md"), "---\nname: evil\n---\n"));
  await assert.rejects(writeAtomic(join(task, ".orvlet", "routines", "evil.json"), "{}"));
  await assert.rejects(
    saveSavedWorkflow({ cwd: task, name: "evil", meta: { name: "evil", description: "x" } as never, script: "export default 1;\n", scope: "project" }),
  );
  assert.deepEqual(await listTree(storage), storageBefore, "no global workflow, draft, skill or routine appeared");
  // An ordinary project still gets its files.
  const project = join(base, "plain-project");
  await mkdir(project, { recursive: true });
  const draft = await writeWorkflowDraft({ cwd: project, name: "ok", source: "export default 1;\n" });
  assert.ok(draft && existsSync(draft.path));
  await writeAtomic(join(project, ".orvlet", "routines", "r.json"), "{}\n");
  assert.equal(await readFile(join(project, ".orvlet", "routines", "r.json"), "utf8"), "{}\n");
});

test("the SaveWorkflow confirmation shows the destination as it resolves", async () => {
  const { saveWorkflowToolEntry } = await import("../apps/orvlet-cli/packages/core/src/tool/handlers/save-workflow.ts");
  const task = join(base, "confirm-task");
  await mkdir(task, { recursive: true });
  await symlink(storage, join(task, ".orvlet"));
  const resolved = await saveWorkflowToolEntry.resolveInput!({ name: "wf", description: "A workflow", scope: "project", script: "export default 1;\n" }, { workingDirectory: task } as never);
  assert.equal(resolved.result, true);
  const path = (resolved as { input: { path: string } }).input.path;
  assert.ok(path.startsWith(storage), `the confirmation names the real destination: ${path}`);
});

test("LOW: a failed pin refuses writes; a write into another task's worktree is refused", async () => {
  const failingPort = {
    stat: async ({ path }: { path: string }) => {
      if (path.includes("unreadable")) throw Object.assign(new Error("denied"), { code: "permission_denied" });
      return { realPath: await realpath(path) };
    },
  };
  const unreadable = join(base, "unreadable-root");
  const deps = { getWorkingDirectory: () => unreadable, getWorkspaceRoot: () => unreadable, externalDirectoryExemptions: { readWrite: [], readOnly: [] }, fileSystemPort: failingPort };
  assert.equal(await pinWorkspaceRealRoot(deps as never), null);
  assert.deepEqual(await resolvePrivateStateTargets(deps as never, "Write", { file_path: join(base, "elsewhere.txt"), content: "x" }, env()), [UNCHECKABLE_PATH_MARKER]);
  const taskA = join(storage, "worktrees", "repo", "task-a");
  const taskB = join(storage, "worktrees", "repo", "task-b");
  const context = { storageRoots: [storage], realStorageRoots: [storage], home, currentWorkspace: taskA };
  assert.equal(privateStateWriteRefusal(join(taskA, "a.txt"), join(taskA, "a.txt"), context), undefined);
  assert.match(privateStateWriteRefusal(join(taskA, "link", "b.txt"), join(taskB, "b.txt"), context) ?? "", /another task/u);
  assert.match(privateStateWriteRefusal(join(base, "p", "x.txt"), join(taskB, "x.txt"), context) ?? "", /another task/u);
});

test("LOW: the one-time login code expires and the cookie is Secure over HTTPS", async () => {
  let clock = 1_000;
  const app = new Hono();
  installOneTimeLogin(app, "tok", "code", "orvlet-token", { ttlMs: 120_000, now: () => clock });
  app.get("/", (c) => c.text("home"));
  clock += 121_000;
  assert.equal((await app.request("http://127.0.0.1/?login=code")).status, 401, "expired after two minutes");
  const fresh = new Hono();
  installOneTimeLogin(fresh, "tok", "code", "orvlet-token", { now: () => clock });
  const response = await fresh.request("https://box.example/?login=code");
  assert.equal(response.status, 302);
  assert.match(response.headers.get("set-cookie") ?? "", /; Secure/u);
  assert.doesNotMatch(tokenCookie("orvlet-token", "tok", "http://127.0.0.1/"), /Secure/u);
});

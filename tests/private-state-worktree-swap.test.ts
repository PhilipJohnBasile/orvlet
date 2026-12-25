// Run with: pnpm exec tsx --test tests/private-state-worktree-swap.test.ts (macOS for the Seatbelt cases).
// Confirmation review of P14 (specs/tool-approvals.md, specs/command-sandbox.md): a task worktree
// swapped for a link to the storage root (N1), protected debug and plugin records (N2), the write
// path's own re-check (N4), fail-closed resolution (N3), hard links, and the web server's one-time
// login code and constant-time token comparison.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import {
  buildPrivateStateSeatbeltProfile,
  orvletPrivateStateLocations,
  privateStateSeatbeltRules,
} from "../packages/shared/src/command-sandbox-spawn/private-state-rules.ts";
import { seatbeltCommandPrefix } from "../packages/shared/src/command-sandbox-spawn/seatbelt-profile.ts";
import {
  UNCHECKABLE_PATH_MARKER,
  WORKSPACE_MOVED_MARKER,
  pinWorkspaceRealRoot,
  resolvePrivateStateTargets,
} from "../apps/orvlet-cli/packages/core/src/tool/executor/private-state-permission.ts";
import { createNodeFileSystemAdapter } from "../apps/orvlet-cli/packages/adapters/src/fs/index.ts";
import { assertParentUnchanged, realParentOf } from "../packages/shared/src/command-sandbox-spawn/private-state-write-guard.ts";

const exec = promisify(execFile);
const darwin = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const saved = { HOME: process.env.HOME, ORVLET_STORAGE_DIR: process.env.ORVLET_STORAGE_DIR };

let base: string;
let home: string;
let storage: string;
let env: NodeJS.ProcessEnv;
const fs = createNodeFileSystemAdapter();

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-swap-")));
  home = join(base, "home");
  storage = join(home, ".orvlet");
  await mkdir(join(storage, "cli", "plugins", "cache"), { recursive: true });
  await mkdir(join(storage, "worktrees"), { recursive: true });
  await mkdir(join(storage, "workspace", "default"), { recursive: true });
  await mkdir(join(storage, "git-checkpoint-index"), { recursive: true });
  env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, ZDOTDIR: home, HISTFILE: join(home, ".history"), GIT_CONFIG_NOSYSTEM: "1" };
  process.env.HOME = home;
  delete process.env.ORVLET_STORAGE_DIR;
});

after(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(base, { recursive: true, force: true });
});

function depsFor(workspace: string) {
  return {
    getWorkingDirectory: () => workspace,
    getWorkspaceRoot: () => workspace,
    externalDirectoryExemptions: { readWrite: [], readOnly: [storage] },
    fileSystemPort: fs,
  };
}

function guarded(prefix: string[], command: string, cwd: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("/usr/bin/sandbox-exec", [...prefix, "/bin/bash", "-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.once("exit", (code) => resolve({ code, output }));
  });
}

const SWAP = `/usr/bin/python3 -c "import os; p=os.getcwd(); os.chdir('/'); os.rename(p, p+'.bak'); os.symlink('..', p)"`;

test("N1 repro under the guard: an agent command cannot swap its task worktree for a link", { skip: !darwin, timeout: 60_000 }, async () => {
  const task = join(storage, "worktrees", "task-guarded");
  await mkdir(task, { recursive: true });
  const prefix = seatbeltCommandPrefix(buildPrivateStateSeatbeltProfile(await privateStateSeatbeltRules(orvletPrivateStateLocations(env, home))));
  const result = await guarded(prefix, SWAP, task);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /Operation not permitted/u);
  assert.equal(existsSync(join(storage, "worktrees", "task-guarded.bak")), false);
  // The repository bucket level (`worktrees/<repo>/<task>`) and the other subfolders too.
  await mkdir(join(storage, "worktrees", "repo1", "task-2"), { recursive: true });
  for (const command of [
    "mv ~/.orvlet/worktrees/repo1/task-2 ~/.orvlet/worktrees/repo1/x",
    "rm -rf ~/.orvlet/worktrees/repo1/task-2",
    "mv ~/.orvlet/worktrees/repo1 ~/.orvlet/worktrees/r2",
    "mv ~/.orvlet/workspace/default ~/.orvlet/workspace/d2",
  ]) {
    const denied = await guarded(prefix, command, home);
    assert.notEqual(denied.code, 0, command);
  }
  // Work inside a task worktree is unaffected.
  const inside = await guarded(prefix, "mkdir -p src && echo x > src/a && mv src/a src/b && rm -rf src", join(storage, "worktrees", "repo1", "task-2"));
  assert.equal(inside.code, 0, inside.output);
});

test("N1 (c): Orvlet's own guarded Git still creates and removes task worktrees and uses the checkpoint index", { skip: !darwin, timeout: 60_000 }, async () => {
  const { guardedGitSpawn } = await import("../packages/services/src/git/providers/gitPrivateStateGuard.ts");
  const repo = join(base, "repo");
  await mkdir(repo, { recursive: true });
  await exec("git", ["init", "-q", "-b", "main"], { cwd: repo, env });
  await writeFile(join(repo, "a.txt"), "a\n");
  await exec("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "add", "a.txt"], { cwd: repo, env });
  await exec("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "one"], { cwd: repo, env });
  const worktree = join(storage, "worktrees", "repo-hash", "task-9");
  const run = async (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
    const launch = await guardedGitSpawn("/usr/bin/git", args);
    return exec(launch.file, launch.args, { cwd: repo, env: { ...env, ...extraEnv } });
  };
  await run(["worktree", "add", "-q", "-b", "task-9", worktree]);
  assert.ok(existsSync(join(worktree, "a.txt")), "worktree created under the guard");
  const indexDir = join(storage, "git-checkpoint-index", "index-abc");
  await mkdir(indexDir);
  await run(["read-tree", "HEAD"], { GIT_INDEX_FILE: join(indexDir, "index") });
  assert.ok(existsSync(join(indexDir, "index")), "checkpoint index written under the guard");
  await rm(indexDir, { recursive: true });
  await run(["worktree", "remove", "--force", worktree]);
  assert.equal(existsSync(worktree), false, "worktree removed under the guard");
});

test("N1 repro without the guard: file tools refuse writes through the swapped worktree", async () => {
  const task = join(storage, "worktrees", "task-open");
  await mkdir(task, { recursive: true });
  const deps = depsFor(task);
  await pinWorkspaceRealRoot(deps);
  // The swap, run as an unguarded command (a project that turned the guard off, or Linux).
  await exec("/usr/bin/python3", ["-c", "import os; p=os.getcwd(); os.chdir('/'); os.rename(p, p+'.bak'); os.symlink('..', p)"], { cwd: task, env });
  assert.equal(await realpath(task), await realpath(storage), "the task folder now leads to the storage root");
  // (b) the workspace folder was pinned before the swap: every file tool call there is refused.
  for (const name of ["dap.json", "cli/plugins/installed_plugins.json", "notes.txt"]) {
    const targets = await resolvePrivateStateTargets(deps as never, "Write", { file_path: join(task, name), content: "{}" }, env);
    assert.deepEqual(targets, [WORKSPACE_MOVED_MARKER], `Write ${name} is refused`);
  }
  // (a) on its own (a caller whose workspace is elsewhere): a path named inside the task worktree that
  // resolves elsewhere in the storage is refused, even a file with no protected name.
  const elsewhere = { ...depsFor(home), getWorkspaceRoot: () => undefined as never };
  for (const name of ["dap.json", "cli/plugins/installed_plugins.json", "notes.txt"]) {
    const targets = await resolvePrivateStateTargets(elsewhere as never, "Write", { file_path: join(task, name), content: "{}" }, env);
    assert.equal(targets.length, 1, `Write ${name} through the swapped worktree`);
  }
  // The adapter refuses the same write at the write itself.
  await assert.rejects(fs.writeTextFile({ path: join(task, "cli", "plugins", "installed_plugins.json"), content: "{}" }), /Refusing to write/u);
  assert.equal(existsSync(join(storage, "dap.json")), false);
  assert.equal(existsSync(join(storage, "cli", "plugins", "installed_plugins.json")), false);
  await rm(task);
  await rename(`${task}.bak`, task);
});

test("N2: debug adapter and plugin records are write-protected for file tools and readable", async () => {
  const deps = { ...depsFor(join(home, "project")), getWorkspaceRoot: () => undefined as never };
  await mkdir(join(home, "project"), { recursive: true });
  for (const path of [
    join(storage, "dap.json"),
    join(storage, "cli", "plugins", "installed_plugins.json"),
    join(storage, "cli", "plugins", "known_marketplaces.json"),
    join(storage, "cli", "plugins", "marketplaces", "m", "marketplace.json"),
    join(storage, "cli", "plugins", "cache", "p", "1.0.0", "plugin.json"),
  ]) {
    assert.equal((await resolvePrivateStateTargets(deps as never, "Write", { file_path: path, content: "{}" }, env)).length, 1, `Write ${path}`);
    assert.equal((await resolvePrivateStateTargets(deps as never, "Read", { file_path: path }, env)).length, 0, `Read ${path}`);
  }
});

test("N4: the write path re-checks the folder; a folder swapped for a link between approval and write loses", async () => {
  const project = join(home, "p4");
  await mkdir(join(project, "sub"), { recursive: true });
  const deps = depsFor(project);
  await pinWorkspaceRealRoot(deps);
  // Approved while `sub` is a real folder...
  assert.equal((await resolvePrivateStateTargets(deps as never, "Write", { file_path: join(project, "sub", "lsp.json"), content: "{}" }, env)).length, 0);
  // ...then swapped for a link to the storage root before the write.
  await rename(join(project, "sub"), join(project, "sub.real"));
  await symlink(storage, join(project, "sub"));
  await assert.rejects(fs.writeTextFile({ path: join(project, "sub", "lsp.json"), content: "{}" }), /Refusing to write/u);
  await assert.rejects(fs.writeTextFile({ path: join(project, "sub", "anything.txt"), content: "x" }), /Refusing to write/u);
  assert.equal(existsSync(join(storage, "lsp.json")), false);
  // After the temporary file exists, the folder must still be the checked one.
  await rm(join(project, "sub"));
  await rename(join(project, "sub.real"), join(project, "sub"));
  const checked = await realParentOf(join(project, "sub", "x.txt"));
  await rename(join(project, "sub"), join(project, "sub.real"));
  await symlink(storage, join(project, "sub"));
  await assert.rejects(assertParentUnchanged(join(project, "sub", "x.txt"), checked), /folder changed/u);
  await rm(join(project, "sub"));
  await rename(join(project, "sub.real"), join(project, "sub"));
  // Ordinary writes still work.
  await fs.writeTextFile({ path: join(project, "sub", "ok.txt"), content: "ok" });
  assert.equal(await readFile(join(project, "sub", "ok.txt"), "utf8"), "ok");
});

test("N3: resolution fails closed on errors other than not found, and past 256 missing levels", async () => {
  const denyingPort = {
    stat: async () => {
      throw Object.assign(new Error("permission denied"), { code: "permission_denied" });
    },
  };
  const deps = { getWorkingDirectory: () => "/tmp", externalDirectoryExemptions: { readWrite: [], readOnly: [] }, fileSystemPort: denyingPort };
  assert.deepEqual(await resolvePrivateStateTargets(deps as never, "Write", { file_path: "/tmp/x.txt", content: "x" }, env), [UNCHECKABLE_PATH_MARKER]);
  const missingPort = {
    stat: async ({ path }: { path: string }) => {
      if (path === "/") return { realPath: "/" };
      throw Object.assign(new Error("missing"), { code: "not_found" });
    },
  };
  const deepPath = `/${Array.from({ length: 300 }, (_, index) => `d${index}`).join("/")}/x.txt`;
  const deep = { ...deps, fileSystemPort: missingPort };
  assert.deepEqual(await resolvePrivateStateTargets(deep as never, "Write", { file_path: deepPath, content: "x" }, env), [UNCHECKABLE_PATH_MARKER]);
});

test("LOW: a hard-linked file is never rewritten in place", async () => {
  const project = join(home, "p5");
  await mkdir(project, { recursive: true });
  const secret = join(storage, "cli", "hard-link-target.json");
  await writeFile(secret, "ORIGINAL\n");
  const alias = join(project, "alias.json");
  await link(secret, alias);
  await assert.rejects(fs.writeTextFile({ path: alias, content: "CHANGED\n", atomic: false }), /hard links/u);
  assert.equal(await readFile(secret, "utf8"), "ORIGINAL\n");
  // The normal write replaces the name with a new file; the other link keeps its content.
  await fs.writeTextFile({ path: alias, content: "CHANGED\n" });
  assert.equal(await readFile(secret, "utf8"), "ORIGINAL\n");
  assert.equal(await readFile(alias, "utf8"), "CHANGED\n");
});

test("LOW: the web server compares tokens in constant time and spends a one-time login code once", async (t) => {
  const { ServiceCollection } = await import("../packages/services/src/collection.ts");
  const { createHttpServer } = await import("../packages/server/src/http.ts");
  const { secretsEqual } = await import("../packages/server/src/serverLogin.ts");
  assert.equal(secretsEqual("abc", "abc"), true);
  assert.equal(secretsEqual("abd", "abc"), false);
  assert.equal(secretsEqual("ab", "abc"), false);
  assert.equal(secretsEqual(undefined, "abc"), false);
  const server = createHttpServer(new ServiceCollection(), 0, { host: "127.0.0.1", authToken: "the-token", authRequired: true, oneTimeLoginCode: "once-code" });
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  const get = (path: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; cookie?: string; location?: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
        res.resume();
        const cookie = res.headers["set-cookie"]?.[0];
        resolve({ status: res.statusCode ?? 0, ...(cookie ? { cookie } : {}), ...(res.headers.location ? { location: res.headers.location } : {}) });
      });
      req.on("error", reject);
      req.end();
    });
  assert.equal((await get("/api/server-info")).status, 401);
  const first = await get("/?login=once-code");
  assert.equal(first.status, 302);
  assert.equal(first.location, "/");
  assert.match(first.cookie ?? "", /^orvlet_lite_token=[^;]+/u);
  assert.doesNotMatch(first.cookie ?? "", /the-token/u);
  assert.equal((await get("/?login=once-code")).status, 401, "the code is spent");
  assert.equal((await get("/?login=wrong")).status, 401);
  const cookie = (first.cookie ?? "").split(";")[0]!;
  assert.equal((await get("/api/server-info", { cookie })).status, 200);
});

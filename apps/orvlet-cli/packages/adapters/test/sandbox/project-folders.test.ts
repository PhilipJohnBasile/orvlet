// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/project-folders.test.ts
// Multi-folder projects (specs/multi-folder-projects.md): the folder rules, the project key (a
// remote identity never matches a path), the agent's store (real paths, links, missing folders,
// an unreadable file), the command sandbox path plan, and real sandbox-exec runs where a write in
// an additional folder succeeds while a write outside all project folders is still denied.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import type { ExecutionRequest } from "@orvlet/contracts";
import {
  checkProjectFolder,
  checkProjectFolderList,
  isPathInsideAnyProjectFolder,
  projectFoldersCandidateKeys,
  serializeProjectFoldersSettingsFile,
} from "@orvlet/shared/project-folders";
import { resolveBashSandboxEnforcement } from "../../../core/src/tool/handlers/bash-command-sandbox.ts";
import { NodeExecutionAdapter } from "../../src/exec/node-execution-adapter.ts";
import { ProjectFoldersStore } from "../../src/sandbox/project-folders-store.ts";
import { planCommandSandboxPaths } from "../../src/sandbox/sandbox-paths.ts";

const execFileAsync = promisify(execFile);
const HOME = "/Users/u";
const CONTEXT = { primaryFolder: "/Users/u/code/app", homeFolder: HOME };

test("rules: the disk, home, its parents, credential folders and the primary folder are refused", () => {
  assert.equal(checkProjectFolder("/Users/u/code/lib", CONTEXT), null);
  assert.equal(checkProjectFolder("/Volumes/data/shared", CONTEXT), null);
  assert.equal(checkProjectFolder("relative/path", CONTEXT), "not_absolute");
  assert.equal(checkProjectFolder("/", CONTEXT), "root");
  assert.equal(checkProjectFolder("/Users/u", CONTEXT), "home_or_parent");
  assert.equal(checkProjectFolder("/Users/u/", CONTEXT), "home_or_parent");
  assert.equal(checkProjectFolder("/Users", CONTEXT), "home_or_parent");
  assert.equal(checkProjectFolder("/Users/u/code/lib/../../../u", CONTEXT), "home_or_parent", "dot segments are resolved");
  assert.equal(checkProjectFolder("/Users/u/.ssh", CONTEXT), "sensitive");
  assert.equal(checkProjectFolder("/Users/u/.ssh/keys", CONTEXT), "sensitive");
  assert.equal(checkProjectFolder("/Users/u/.orvlet/cli", CONTEXT), "sensitive");
  assert.equal(checkProjectFolder("/Users/u/Library/Keychains", CONTEXT), "sensitive");
  assert.equal(checkProjectFolder("/Users/u/code/app", CONTEXT), "primary");
  assert.equal(checkProjectFolder("/Users/u/code/app/sub", CONTEXT), "inside_primary");
  assert.equal(checkProjectFolder("/Users/u/code", CONTEXT), "contains_primary");
  assert.equal(checkProjectFolder("/Users/u/code-other", CONTEXT), null, "a name prefix is not containment");
});

test("rules: duplicates, nested folders and too many folders are refused as a list", () => {
  assert.deepEqual(checkProjectFolderList(["/Users/u/a/", "/Users/u/b"], CONTEXT), {
    ok: true,
    folders: ["/Users/u/a", "/Users/u/b"],
  });
  assert.deepEqual(checkProjectFolderList(["/Users/u/a", "/Users/u/a/"], CONTEXT), {
    ok: false,
    folder: "/Users/u/a/",
    reason: "duplicate",
  });
  assert.equal((checkProjectFolderList(["/Users/u/a", "/Users/u/a/x"], CONTEXT) as { reason: string }).reason, "nested");
  const many = Array.from({ length: 17 }, (_, index) => `/Users/u/f${index}`);
  assert.equal((checkProjectFolderList(many, CONTEXT) as { reason: string }).reason, "too_many");
  assert.equal(isPathInsideAnyProjectFolder("/Users/u/a/x.ts", ["/Users/u/code/app", "/Users/u/a"]), true);
  assert.equal(isPathInsideAnyProjectFolder("/Users/u/ab/x.ts", ["/Users/u/code/app", "/Users/u/a"]), false);
  assert.equal(isPathInsideAnyProjectFolder("/Users/u/a/../b/x.ts", ["/Users/u/a"]), false);
});

test("project key: a remote identity never matches a path key, a local workspace tries its path", () => {
  assert.deepEqual(projectFoldersCandidateKeys({ workspacePath: "/w/app/" }), ["/w/app"]);
  assert.deepEqual(projectFoldersCandidateKeys({ workspacePath: "/w/app", workspaceIdentity: "/w/app" }), ["/w/app"]);
  assert.deepEqual(
    projectFoldersCandidateKeys({ workspacePath: "/w/app", workspaceIdentity: "remote:ssh:host:/w/app" }),
    ["remote:ssh:host:/w/app"],
  );
});

let base: string;
let home: string;
let primary: string;
let extra: string;
let outside: string;
let settingsPath: string;

before(async () => {
  // Outside the temporary folders on purpose: those are always writable in the sandbox, so a write
  // there would not show whether a project folder is writable because it is a project folder.
  const root = join(import.meta.dirname, ".project-folders-fixture");
  await mkdir(root, { recursive: true });
  base = await realpath(await mkdtemp(join(root, "run-")));
  home = join(base, "home");
  primary = join(base, "code", "app");
  extra = join(base, "code", "lib");
  outside = join(base, "code", "not-in-project");
  settingsPath = join(home, ".orvlet", "cli", "project-folders.json");
  for (const dir of [home, primary, extra, outside, join(home, ".ssh")]) await mkdir(dir, { recursive: true });
  await execFileAsync("git", ["init", "-q", extra]);
});

after(async () => {
  await rm(join(import.meta.dirname, ".project-folders-fixture"), { recursive: true, force: true });
});

async function writeSettings(projects: Record<string, { folders: string[] }>): Promise<void> {
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await writeFile(settingsPath, serializeProjectFoldersSettingsFile({ version: 1, projects }));
}

test("store: usable folders are real paths; links to home, missing folders and files are ignored", async () => {
  await symlink(home, join(base, "code", "home-link"));
  await writeFile(join(base, "code", "a-file"), "x");
  await writeSettings({
    [primary]: {
      folders: [extra, join(base, "code", "home-link"), join(base, "code", "missing"), join(base, "code", "a-file")],
    },
  });
  const store = new ProjectFoldersStore({ settingsPath, homeDir: home });
  const state = await store.resolve({ workspaceRoot: primary });
  assert.deepEqual(state.folders, [extra]);
  assert.deepEqual(
    state.ignored.map((entry) => entry.reason),
    [
      "Your home folder, or a folder that contains it, cannot be a project folder.",
      "The folder does not exist.",
      "This is not a folder.",
    ],
  );
  assert.deepEqual((await store.resolve({ workspaceRoot: primary, workspaceIdentity: primary })).folders, [extra]);
});

test("store: a remote identity does not pick up folders stored for the same path, and vice versa", async () => {
  await writeSettings({ [primary]: { folders: [extra] }, "remote:ssh:box:/srv/app": { folders: [outside] } });
  const store = new ProjectFoldersStore({ settingsPath, homeDir: home });
  assert.deepEqual((await store.resolve({ workspaceRoot: primary, workspaceIdentity: "remote:ssh:box:" + primary })).folders, []);
  assert.deepEqual((await store.resolve({ workspaceRoot: "/srv/app" })).folders, []);
  assert.deepEqual(
    (await store.resolve({ workspaceRoot: "/srv/app", workspaceIdentity: "remote:ssh:box:/srv/app" })).folders,
    [outside],
  );
});

test("store: an unreadable settings file widens nothing and reports the problem", async () => {
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await writeFile(settingsPath, "{ not json");
  const state = await new ProjectFoldersStore({ settingsPath, homeDir: home }).resolve({ workspaceRoot: primary });
  assert.deepEqual(state.folders, []);
  assert.match(state.settingsError ?? "", /not valid JSON/u);
});

test("sandbox plan: additional folders are writable with protected Git hooks and config, and read only protects them", async () => {
  const write = await planCommandSandboxPaths({
    mode: "workspace-write",
    workspaceRoot: primary,
    additionalWorkspaceRoots: [extra],
    homeDir: home,
    platform: "darwin",
  });
  assert.ok(write.writableRoots.includes(primary));
  assert.ok(write.writableRoots.includes(extra));
  assert.ok(write.writableRoots.includes(join(extra, ".git")));
  assert.ok(!write.writableRoots.includes(outside));
  assert.ok(write.protectedSubpaths.includes(join(extra, ".git", "hooks")));
  assert.ok(write.protectedLiterals.includes(join(extra, ".git", "config")));
  const readOnly = await planCommandSandboxPaths({
    mode: "read-only",
    workspaceRoot: primary,
    additionalWorkspaceRoots: [extra],
    homeDir: home,
    platform: "darwin",
  });
  assert.ok(readOnly.protectedSubpaths.includes(primary));
  assert.ok(readOnly.protectedSubpaths.includes(extra));
  assert.ok(!readOnly.writableRoots.includes(extra));
});

const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const skip = supported ? false : "macOS sandbox-exec is not available";

async function sandboxedRun(mode: "read-only" | "workspace-write", command: string) {
  await writeSettings({ [primary]: { folders: [extra] } });
  await writeFile(
    join(home, ".orvlet", "cli", "command-sandbox.json"),
    JSON.stringify({ version: 1, default: { mode, network: "off", autoApprove: false } }),
  );
  const adapter = new NodeExecutionAdapter({
    outputRootDir: join(base, "exec"),
    commandSandbox: { settingsPath: join(home, ".orvlet", "cli", "command-sandbox.json") },
    projectFolders: { settingsPath, homeDir: home },
  });
  try {
    const state = await adapter.resolveCommandSandbox({ workspaceRoot: primary });
    assert.deepEqual(state.projectFolders, [extra]);
    const enforcement = resolveBashSandboxEnforcement({}, { workspaceRoot: primary }, state);
    assert.deepEqual(enforcement?.additionalWorkspaceRoots, [extra]);
    const request: ExecutionRequest = {
      command: { mode: "shell", command, shellProfile: "posix-bash" },
      cwd: primary,
      timeoutMs: 60_000,
      outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
      sandbox: { enabled: true, ...(enforcement ? { enforcement } : {}) },
    };
    const result = await adapter.run(request);
    return { exitCode: result.exitCode, output: `${result.stdout.text}\n${result.stderr.text}` };
  } finally {
    await adapter.close?.();
  }
}

test("real sandbox, workspace write: a write in an additional folder succeeds", { skip }, async () => {
  const result = await sandboxedRun("workspace-write", `echo lib > '${join(extra, "made.txt")}'`);
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(await readFile(join(extra, "made.txt"), "utf8"), "lib\n");
});

test("real sandbox, workspace write: a write outside every project folder is denied", { skip }, async () => {
  const target = join(outside, "escaped.txt");
  const result = await sandboxedRun("workspace-write", `echo no > '${target}'`);
  assert.notEqual(result.exitCode, 0);
  assert.match(result.output, /Operation not permitted/iu);
  assert.equal(existsSync(target), false);
});

test("real sandbox, workspace write: the additional folder's Git hooks stay protected", { skip }, async () => {
  const hook = join(extra, ".git", "hooks", "pre-commit");
  const result = await sandboxedRun("workspace-write", `echo evil > '${hook}'`);
  assert.notEqual(result.exitCode, 0);
  assert.equal(existsSync(hook), false);
});

test("real sandbox, read only: an additional folder is not writable", { skip }, async () => {
  const target = join(extra, "read-only.txt");
  const result = await sandboxedRun("read-only", `echo no > '${target}'`);
  assert.notEqual(result.exitCode, 0);
  assert.equal(existsSync(target), false);
});

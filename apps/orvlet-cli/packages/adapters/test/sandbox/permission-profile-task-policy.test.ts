// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/permission-profile-task-policy.test.ts
// A task's permission profile in the agent (specs/permission-profiles.md): the snapshot policy
// replaces the project's sandbox fields (source "task") but keeps the project's environment policy
// and project folders; an unusable settings file does not remove it; the execution port wrapper
// answers every sandbox question with the snapshot and leaves the rest of the port untouched.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { ExecutionPort } from "@orvlet/contracts";
import type { CommandSandboxPolicy, CommandSandboxScope } from "@orvlet/shared/command-sandbox";
import { NodeExecutionAdapter } from "../../src/exec/node-execution-adapter.ts";
import { withTaskCommandSandboxPolicy } from "../../src/exec/task-sandbox-port.ts";
import { CommandSandboxSettingsStore } from "../../src/sandbox/settings-store.ts";

let root: string;
let workspace: string;
let settingsPath: string;
const TASK_POLICY: CommandSandboxPolicy = {
  mode: "read-only",
  network: "off",
  autoApprove: false,
  profile: "read-only",
};

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-task-policy-")));
  workspace = join(root, "project");
  await mkdir(workspace, { recursive: true });
  settingsPath = join(root, "command-sandbox.json");
  await writeFile(
    settingsPath,
    JSON.stringify({
      version: 1,
      projects: {
        [workspace]: {
          mode: "workspace-write",
          network: "on",
          autoApprove: true,
          extraWritableRoots: ["/opt/shared"],
          environment: { inherit: "core" },
        },
      },
    }),
  );
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("the task policy replaces the project's sandbox fields and keeps its environment policy", async () => {
  const store = new CommandSandboxSettingsStore({ settingsPath, enforcement: "seatbelt" });
  const project = await store.resolve({ workspaceRoot: workspace });
  assert.equal(project.source, "project");
  assert.equal(project.policy.autoApprove, true);
  const task = await store.resolve({ workspaceRoot: workspace, taskPolicy: TASK_POLICY });
  assert.equal(task.source, "task");
  assert.equal(task.enforced, true);
  assert.deepEqual(task.policy, { ...TASK_POLICY, environment: { inherit: "core" } });
  assert.equal(task.policy.extraWritableRoots, undefined, "the project's extra folders do not leak into the task");
  assert.deepEqual(await store.resolveEnvironmentPolicy({ workspaceRoot: workspace }), { inherit: "core" });
});

test("an unusable settings file keeps the task policy; the environment falls back to the default", async () => {
  const broken = join(root, "broken.json");
  await writeFile(broken, "{ not json");
  const store = new CommandSandboxSettingsStore({ settingsPath: broken, enforcement: "seatbelt" });
  const project = await store.resolve({ workspaceRoot: workspace });
  assert.equal(project.enforced, false);
  assert.ok(project.settingsError);
  const task = await store.resolve({ workspaceRoot: workspace, taskPolicy: TASK_POLICY });
  assert.equal(task.enforced, true, "the task's own confirmed choice still applies");
  assert.equal(task.settingsError, undefined);
  assert.deepEqual(await store.resolveEnvironmentPolicy({ workspaceRoot: workspace }), { inherit: "all" });
});

test("without enforcement a task policy is never reported as enforced", async () => {
  const store = new CommandSandboxSettingsStore({ settingsPath, enforcement: "none" });
  const task = await store.resolve({ workspaceRoot: workspace, taskPolicy: TASK_POLICY });
  assert.equal(task.enforced, false);
});

test("the port wrapper adds the snapshot to every sandbox question and nothing else", async () => {
  const seen: CommandSandboxScope[] = [];
  const port = {
    calls: 0,
    run(this: { calls: number }) {
      this.calls += 1;
      return Promise.resolve("ran" as never);
    },
    resolveCommandSandbox(scope: CommandSandboxScope) {
      seen.push(scope);
      return Promise.resolve({ scope } as never);
    },
  } as unknown as ExecutionPort & { calls: number };
  assert.equal(withTaskCommandSandboxPolicy(port, undefined), port, "no profile: the port is unchanged");
  const wrapped = withTaskCommandSandboxPolicy(port, TASK_POLICY);
  await wrapped.resolveCommandSandbox!({ workspaceRoot: workspace, workspaceIdentity: "id" });
  assert.deepEqual(seen, [{ workspaceRoot: workspace, workspaceIdentity: "id", taskPolicy: TASK_POLICY }]);
  await wrapped.run({ command: { mode: "shell", command: "true" } });
  assert.equal(port.calls, 1, "other methods keep their receiver");
});

test("a real adapter behind the wrapper resolves the task policy with the project's folders", async () => {
  const folder = join(root, "shared-lib");
  await mkdir(folder, { recursive: true });
  const foldersPath = join(root, "project-folders.json");
  await writeFile(foldersPath, JSON.stringify({ version: 1, projects: { [workspace]: { folders: [folder] } } }));
  const adapter = new NodeExecutionAdapter({
    outputRootDir: join(root, "exec"),
    commandSandbox: { settingsPath, enforcement: "seatbelt" },
    projectFolders: { settingsPath: foldersPath, homeDir: join(root, "home") },
  });
  try {
    const port = withTaskCommandSandboxPolicy(adapter, { ...TASK_POLICY, mode: "workspace-write" });
    const state = await port.resolveCommandSandbox!({ workspaceRoot: workspace });
    assert.equal(state.source, "task");
    assert.equal(state.policy.mode, "workspace-write");
    assert.equal(state.policy.autoApprove, false, "the project's automatic approval does not apply");
    assert.deepEqual(state.projectFolders, [folder]);
  } finally {
    await adapter.close();
  }
});

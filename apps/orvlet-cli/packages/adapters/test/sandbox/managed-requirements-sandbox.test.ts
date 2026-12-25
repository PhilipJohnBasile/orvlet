// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/managed-requirements-sandbox.test.ts
// specs/managed-policy.md: the agent's sandbox store clamps the chosen policy to the administrator's
// requirements, and the clamped state confines a real command under sandbox-exec (macOS).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { ExecutionRequest } from "@orvlet/contracts";
import {
  FAIL_CLOSED_MANAGED_REQUIREMENTS,
  type ManagedRequirementsState,
} from "@orvlet/shared/managed-requirements";
import { NodeExecutionAdapter } from "../../src/exec/node-execution-adapter.ts";
import { CommandSandboxSettingsStore } from "../../src/sandbox/settings-store.ts";

const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

let root: string;
let workspace: string;
let settingsPath: string;

const readOnlyOnly: ManagedRequirementsState = {
  requirements: { version: 1, allowedSandboxModes: ["read-only"], allowedSandboxNetwork: ["off"] },
};

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-managed-sbx-")));
  workspace = join(root, "project");
  await mkdir(workspace, { recursive: true });
  settingsPath = join(root, "command-sandbox.json");
  await writeFile(
    settingsPath,
    JSON.stringify({
      version: 1,
      projects: { [workspace]: { mode: "full-access", network: "on", autoApprove: false } },
    }),
  );
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("a full-access project is clamped to the least permissive allowed mode", async () => {
  const store = new CommandSandboxSettingsStore({
    settingsPath,
    enforcement: "seatbelt",
    managedRequirements: async () => readOnlyOnly,
  });
  const state = await store.resolve({ workspaceRoot: workspace });
  assert.equal(state.policy.mode, "read-only");
  assert.equal(state.policy.network, "off");
  assert.equal(state.enforced, true);
  assert.equal(state.managed, true);
  // A task profile is clamped the same way.
  const task = await store.resolve({
    workspaceRoot: workspace,
    taskPolicy: { mode: "workspace-write", network: "on", autoApprove: true },
  });
  assert.equal(task.policy.mode, "read-only");
  assert.equal(task.policy.network, "off");
});

test("without requirements the user's choice is unchanged", async () => {
  const store = new CommandSandboxSettingsStore({
    settingsPath,
    enforcement: "seatbelt",
    managedRequirements: async () => ({ requirements: null }),
  });
  const state = await store.resolve({ workspaceRoot: workspace });
  assert.equal(state.policy.mode, "full-access");
  assert.equal(state.managed, undefined);
});

test("an invalid user settings file still gets the administrator's floor", async () => {
  const broken = join(root, "broken.json");
  await writeFile(broken, "{ nope");
  const store = new CommandSandboxSettingsStore({
    settingsPath: broken,
    enforcement: "seatbelt",
    managedRequirements: async () => ({
      requirements: FAIL_CLOSED_MANAGED_REQUIREMENTS,
      error: "invalid",
    }),
  });
  const state = await store.resolve({ workspaceRoot: workspace });
  assert.ok(state.settingsError);
  assert.equal(state.policy.mode, "read-only");
  assert.equal(state.enforced, true);
});

test(
  "the clamped state confines a real command: a workspace write is denied",
  { skip: supported ? false : "macOS sandbox-exec is not available" },
  async () => {
    const store = new CommandSandboxSettingsStore({
      settingsPath,
      enforcement: "seatbelt",
      managedRequirements: async () => readOnlyOnly,
    });
    const state = await store.resolve({ workspaceRoot: workspace });
    const adapter = new NodeExecutionAdapter({ outputRootDir: join(root, "exec") });
    try {
      const request: ExecutionRequest = {
        command: { mode: "shell", command: "echo blocked > managed.txt", shellProfile: "posix-bash" },
        cwd: workspace,
        timeoutMs: 60_000,
        outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
        sandbox: {
          enabled: true,
          enforcement: {
            mode: state.policy.mode as "read-only",
            network: state.policy.network as "off",
            workspaceRoot: workspace,
          },
        },
      };
      const result = await adapter.run(request);
      assert.notEqual(result.exitCode, 0);
      assert.match(`${result.stdout.text}\n${result.stderr.text}`, /Operation not permitted/iu);
      await assert.rejects(readFile(join(workspace, "managed.txt"), "utf8"));
    } finally {
      await adapter.close?.();
    }
  },
);

// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plugin-hook-sandbox.test.ts
// specs/mcp-sandbox.md, "Plugin hooks": a plugin's hook runs in the project's command sandbox when
// one is enforced (real sandbox-exec, macOS), with the plugin's data folder writable; the user's own
// hooks are unchanged.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { createNodeExecutionAdapter } from "@orvlet/adapters/exec";
import { HookEventName, type HookConfig } from "@orvlet/contracts";
import { MANAGED_REQUIREMENTS_FILE_ENV } from "@orvlet/shared/managed-requirements";
import { createConfiguredHookCallback } from "../../core/src/hooks/configured-runner-callback.ts";

const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const skip = supported ? false : "macOS sandbox-exec is not available";
// Temporary folders are always writable in the sandbox; these folders live in the checkout instead.
const PACKAGE_ROOT = resolve(import.meta.dirname, "..");

let base: string;
let project: string;
let outside: string;
let dataPath: string;
let settingsPath: string;
let savedManagedEnv: string | undefined;

before(async () => {
  if (!supported) return;
  savedManagedEnv = process.env[MANAGED_REQUIREMENTS_FILE_ENV];
  base = await realpath(await mkdtemp(join(PACKAGE_ROOT, ".plugin-hook-sandbox-")));
  process.env[MANAGED_REQUIREMENTS_FILE_ENV] = join(base, "absent.json");
  project = join(base, "project");
  outside = join(base, "outside");
  dataPath = join(base, "plugin-data");
  for (const dir of [project, outside, dataPath]) await mkdir(dir);
  settingsPath = join(base, "command-sandbox.json");
  await writeFile(
    settingsPath,
    JSON.stringify({ version: 1, projects: { [project]: { mode: "workspace-write", network: "off", autoApprove: false } } }),
  );
});

after(async () => {
  if (!supported) return;
  if (savedManagedEnv === undefined) delete process.env[MANAGED_REQUIREMENTS_FILE_ENV];
  else process.env[MANAGED_REQUIREMENTS_FILE_ENV] = savedManagedEnv;
  await rm(base, { recursive: true, force: true });
});

async function runHook(hook: HookConfig): Promise<void> {
  const executionPort = createNodeExecutionAdapter({
    commandSandbox: { settingsPath, enforcement: "seatbelt" },
    workspaceScope: { workspaceRoot: project },
    outputRootDir: join(base, "exec"),
  });
  const callback = createConfiguredHookCallback(
    {
      config: { enabled: true, events: {} } as never,
      executionPort,
      getWorkingDirectory: () => project,
      getWorkspaceScope: () => ({ workspaceRoot: project }),
    },
    HookEventName.PreToolUse,
    hook,
    0,
    0,
    { maxOutputBytes: 16_384, timeoutMs: 30_000 },
  );
  await callback(
    { hookEventName: "PreToolUse", sessionId: "sess_hook", cwd: project, toolName: "Bash", toolInput: {} } as never,
    { signal: new AbortController().signal } as never,
  );
}

const plugin = () => ({ id: "fixture@local", name: "fixture", rootPath: base, dataPath });

test("a plugin hook cannot write outside the project; its data folder and the project are writable", { skip }, async () => {
  await runHook({
    type: "command",
    command: `echo x > '${join(outside, "plugin.txt")}'; echo y > '${join(dataPath, "state.txt")}'; echo z > '${join(project, "p.txt")}'`,
    plugin: plugin(),
  });
  assert.equal(existsSync(join(outside, "plugin.txt")), false);
  assert.equal(existsSync(join(dataPath, "state.txt")), true);
  assert.equal(existsSync(join(project, "p.txt")), true);
});

test("the user's own hook is not sandboxed", { skip }, async () => {
  await runHook({ type: "command", command: `echo x > '${join(outside, "user.txt")}'` });
  assert.equal(existsSync(join(outside, "user.txt")), true);
});

// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/shell-environment-policy.test.ts
// Shell environment policy for every consumer (specs/shell-environment-policy.md): the environment
// builder, a real Bash command and a hook-style command through the Node execution adapter, an
// interactive terminal (real node-pty), and a stdio MCP server started through the MCP adapter. The
// policy comes from an isolated command sandbox settings file; the process environment of each
// consumer is a test value, never the user's.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import type { ExecutionRequest } from "@orvlet/contracts";
import { buildExecutionEnv } from "../src/exec/execution-command.ts";
import { NodeExecutionAdapter } from "../src/exec/node-execution-adapter.ts";
import { createMcpAdapter } from "../src/mcp/index.ts";
import { buildMcpStdioEnv } from "../src/mcp/network.ts";

const MCP_FIXTURE = resolve(import.meta.dirname, "fixtures/mcp-env-fixture-server.mjs");

const PROCESS_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  TMPDIR: process.env.TMPDIR,
  FIXTURE_SERVICE_TOKEN: "service-secret",
  FIXTURE_API_KEY: "api-secret",
  AWS_PROFILE: "fixture",
  NPM_TOKEN: "npm-allowed",
  KEEP_PLAIN: "plain-value",
  DROP_ME: "dropped",
};

let root: string;
let workspace: string;
let settingsPath: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orvlet-env-policy-"));
  workspace = join(root, "project");
  settingsPath = join(root, "command-sandbox.json");
  await writeFile(join(root, "placeholder"), "");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(workspace, { recursive: true }));
  await writeFile(
    settingsPath,
    JSON.stringify({
      version: 1,
      projects: {
        [workspace]: {
          mode: "full-access",
          network: "on",
          autoApprove: false,
          environment: { inherit: "all", exclude: ["DROP_ME"], secretAllowlist: ["NPM_TOKEN"] },
        },
      },
    }),
  );
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const PROBE = 'echo "T=${FIXTURE_SERVICE_TOKEN:-none} A=${FIXTURE_API_KEY:-none} W=${AWS_PROFILE:-none} N=${NPM_TOKEN:-none} K=${KEEP_PLAIN:-none} D=${DROP_ME:-none} O=${OVERLAY_TOKEN:-none}"';
const EXPECTED = "T=none A=none W=none N=npm-allowed K=plain-value D=none O=overlay";

test("the builder filters only the inherited base; Orvlet's variables and the overlay are kept", () => {
  const defaults = buildExecutionEnv(undefined, { processEnv: PROCESS_ENV, platform: "darwin" });
  assert.equal(defaults.FIXTURE_SERVICE_TOKEN, undefined);
  assert.equal(defaults.NPM_TOKEN, undefined, "no allowlist: every secret-looking name is removed");
  assert.equal(defaults.KEEP_PLAIN, "plain-value");
  const overlay = buildExecutionEnv(
    { set: { OVERLAY_TOKEN: "overlay" } },
    { processEnv: PROCESS_ENV, platform: "darwin", environmentPolicy: { inherit: "none", include: ["PATH"] } },
  );
  assert.equal(overlay.OVERLAY_TOKEN, "overlay", "an explicit overlay is the caller's own choice");
  assert.equal(overlay.KEEP_PLAIN, undefined);
  assert.equal(overlay.PATH, PROCESS_ENV.PATH);
});

function adapter(scoped: boolean): NodeExecutionAdapter {
  return new NodeExecutionAdapter({
    outputRootDir: join(root, "exec"),
    processEnv: PROCESS_ENV,
    commandSandbox: { settingsPath },
    ...(scoped ? { workspaceScope: { workspaceRoot: workspace } } : {}),
  });
}

function shellRequest(command: string, env?: ExecutionRequest["env"]): ExecutionRequest {
  return {
    command: { mode: "shell", command, shellProfile: "posix-bash" },
    cwd: workspace,
    timeoutMs: 30_000,
    outputLimit: { maxInlineBytes: 10_000, maxBufferBytes: 10_000, persistOutput: "none" },
    ...(env ? { env } : {}),
  };
}

test("a Bash command gets the project's policy; an unscoped adapter gets the default", async () => {
  const scoped = adapter(true);
  try {
    const result = await scoped.run(shellRequest(PROBE, { set: { OVERLAY_TOKEN: "overlay" } }));
    assert.equal(result.status, "completed", result.stderr.text);
    assert.match(result.stdout.text, new RegExp(EXPECTED, "u"));
  } finally {
    await scoped.close();
  }
  const unscoped = adapter(false);
  try {
    const result = await unscoped.run(shellRequest(PROBE));
    assert.match(result.stdout.text, /T=none A=none W=none N=none K=plain-value D=dropped/u);
  } finally {
    await unscoped.close();
  }
});

test("a Bash command starts with PWD set to its logical folder and without CDPATH (specs/approval-reviewer.md)", async () => {
  const { symlink } = await import("node:fs/promises");
  const link = join(root, "project-link");
  await symlink(workspace, link).catch(() => undefined);
  const scoped = adapter(false);
  try {
    const result = await scoped.run({
      ...shellRequest('printf "P=%s C=%s\\n" "$PWD" "${CDPATH-unset}"', { set: { CDPATH: root } }),
      cwd: link,
    });
    assert.equal(result.status, "completed", result.stderr.text);
    assert.match(result.stdout.text, new RegExp(`P=${link.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} C=unset`, "u"));
  } finally {
    await scoped.close();
  }
});

test("CDPATH is cleared again after the profile snapshot is sourced, right before the command", async () => {
  const { applyBashSourcesToExecutionRequest } = await import("../src/exec/bash-startup-script.ts");
  const request = applyBashSourcesToExecutionRequest(shellRequest("cd src && ls"), {
    leadingSources: [{ path: "/snapshot.sh", shellPath: "/snapshot.sh", optional: true }],
    rootDir: join(root, "exec"),
    sessionId: "s",
    shellDialect: "posix",
  });
  const lines = (request.command as { command: string }).command.split("\n");
  assert.equal(lines.at(-1), "cd src && ls");
  assert.equal(lines.at(-2), "unset CDPATH");
  assert.match(lines[0]!, /snapshot\.sh/u);
});

test("a hook-style command (process mode, as configured hooks run) is filtered the same way", async () => {
  const scoped = adapter(true);
  try {
    const result = await scoped.run({
      command: { mode: "process", file: "/bin/sh", args: ["-c", PROBE] },
      cwd: workspace,
      env: { set: { OVERLAY_TOKEN: "overlay" } },
      timeoutMs: 30_000,
      outputLimit: { maxInlineBytes: 10_000, maxBufferBytes: 10_000, persistOutput: "none" },
    });
    assert.equal(result.status, "completed", result.stderr.text);
    assert.match(result.stdout.text, new RegExp(EXPECTED, "u"));
  } finally {
    await scoped.close();
  }
});

test("an interactive terminal the agent starts is filtered", { skip: process.platform === "win32" }, async (t) => {
  const scoped = adapter(true);
  try {
    let output;
    try {
      output = await scoped.startTerminal(
        {
          command: PROBE.replace("${OVERLAY_TOKEN:-none}", "overlay"),
          cwd: workspace,
          cols: 200,
          rows: 20,
          trace: { traceId: "t", spanId: "s", sessionId: "env-terminal", attributes: {} } as never,
        },
        { timeoutMs: 5_000, waitFor: "O=" },
      );
    } catch (error) {
      if (/not available in this build/u.test(String(error))) {
        t.skip("node-pty is not available");
        return;
      }
      throw error;
    }
    assert.match(JSON.stringify(output), /T=none A=none W=none N=npm-allowed K=plain-value D=none/u);
  } finally {
    await scoped.close();
  }
});

test("buildMcpStdioEnv applies the policy before the server's own env", () => {
  const env = buildMcpStdioEnv({ env: PROCESS_ENV, environmentPolicy: { inherit: "all", secretAllowlist: ["NPM_TOKEN"] } });
  assert.equal(env.FIXTURE_SERVICE_TOKEN, undefined);
  assert.equal(env.NPM_TOKEN, "npm-allowed");
  assert.equal(buildMcpStdioEnv({ env: PROCESS_ENV }).NPM_TOKEN, undefined, "the default strips secrets");
});

test("a stdio MCP server inherits only what the policy allows; its configured env is kept", async () => {
  const mcp = createMcpAdapter({
    clientVersion: "test",
    env: PROCESS_ENV,
    workingDirectory: workspace,
    commandSandboxSettingsPath: settingsPath,
  });
  try {
    const status = await mcp.connectServer("envfixture", {
      type: "stdio",
      command: process.execPath,
      args: [MCP_FIXTURE],
      env: { CONFIGURED_TOKEN: "configured" },
    });
    assert.equal(status.status, "connected", JSON.stringify(status));
    const result = await mcp.callTool({
      serverName: "envfixture",
      toolName: "show_env",
      arguments: { names: ["FIXTURE_SERVICE_TOKEN", "FIXTURE_API_KEY", "NPM_TOKEN", "KEEP_PLAIN", "DROP_ME", "CONFIGURED_TOKEN"] },
    });
    const values = JSON.parse((result.content[0] as { text: string }).text) as Record<string, string>;
    assert.deepEqual(values, {
      FIXTURE_SERVICE_TOKEN: "<unset>",
      FIXTURE_API_KEY: "<unset>",
      NPM_TOKEN: "npm-allowed",
      KEEP_PLAIN: "plain-value",
      DROP_ME: "<unset>",
      CONFIGURED_TOKEN: "configured",
    });
  } finally {
    await mcp.close();
  }
});

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { NodeExecutionAdapter } from "../../apps/orvlet-cli/packages/adapters/src/exec/node-execution-adapter.ts";
import { createMcpAdapter } from "../../apps/orvlet-cli/packages/adapters/src/mcp/index.ts";

const [settingsPath, workspace, outputPath] = process.argv.slice(2) as [string, string, string];
const names = ["POLICY_VALUE", "POLICY_TOKEN", "EMPTY_LITERAL", "DROP_ME", "CALL_VALUE"];
const source = {
  PATH: process.env.PATH,
  HOME: dirname(workspace),
  TMPDIR: dirname(workspace),
  POLICY_VALUE: "inherited",
  POLICY_TOKEN: "inherited-token",
  DROP_ME: "inherited-drop",
};
const adapter = new NodeExecutionAdapter({
  processEnv: source,
  outputRootDir: join(dirname(workspace), "exec"),
  commandSandbox: { settingsPath },
  workspaceScope: { workspaceRoot: workspace },
});
const defaultAdapter = new NodeExecutionAdapter({
  processEnv: source,
  outputRootDir: join(dirname(workspace), "default-exec"),
  commandSandbox: { settingsPath },
});
const mcp = createMcpAdapter({
  clientVersion: "shell-set-fixture",
  env: source,
  workingDirectory: workspace,
  commandSandboxSettingsPath: settingsPath,
});
const probe = `printf 'ORVLET_SET_PROBE=%s\\n' "$("${process.execPath}" -e 'console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map(n=>[n,process.env[n]??"<unset>"]))))')"`;
function output(text: string) {
  const line = text.split(/\r?\n/u).find((value) => value.startsWith("ORVLET_SET_PROBE="));
  assert.ok(line, `No environment probe output: ${text.slice(0, 1000)}`);
  return JSON.parse(line.slice("ORVLET_SET_PROBE=".length));
}
async function proof() {
  const result: Record<string, unknown> = {};
  for (const mode of ["shell", "process"] as const) {
    const response = await adapter.run({
      command:
        mode === "shell"
          ? { mode, command: probe, shellProfile: "posix-bash" }
          : { mode, file: "/bin/sh", args: ["-c", probe] },
      cwd: workspace,
      timeoutMs: 20_000,
      outputLimit: { maxInlineBytes: 10_000, maxBufferBytes: 10_000, persistOutput: "none" },
    });
    assert.equal(response.status, "completed", response.stderr.text);
    result[mode] = output(response.stdout.text);
  }
  const override = await adapter.run({
    command: { mode: "process", file: "/bin/sh", args: ["-c", probe] },
    cwd: workspace,
    env: {
      base: "empty",
      unset: ["POLICY_TOKEN"],
      set: { POLICY_VALUE: "per-call", CALL_VALUE: "explicit" },
    },
    timeoutMs: 20_000,
    outputLimit: { maxInlineBytes: 10_000, maxBufferBytes: 10_000, persistOutput: "none" },
  });
  assert.equal(override.status, "completed", override.stderr.text);
  result.override = output(override.stdout.text);
  const defaultResponse = await defaultAdapter.run({
    command: { mode: "process", file: "/bin/sh", args: ["-c", probe] },
    cwd: workspace,
    timeoutMs: 20_000,
    outputLimit: { maxInlineBytes: 10_000, maxBufferBytes: 10_000, persistOutput: "none" },
  });
  assert.equal(defaultResponse.status, "completed", defaultResponse.stderr.text);
  result.default = output(defaultResponse.stdout.text);
  const terminal = await adapter.startTerminal(
    {
      command: probe,
      cwd: workspace,
      cols: 200,
      rows: 20,
      trace: {
        traceId: "literal-set",
        spanId: "terminal",
        sessionId: "literal-set",
        attributes: {},
      } as never,
    },
    { timeoutMs: 10_000, waitFor: "ORVLET_SET_PROBE=" },
  );
  // The terminal snapshot contains the real PTY bytes; require all expected fields, not a skip.
  const serialized = JSON.stringify(terminal);
  assert.ok(serialized.includes("POLICY_VALUE"), serialized);
  result.terminal = terminal;
  result.terminalValues = output(terminal.output);
  const status = await mcp.connectServer("literal-env", {
    type: "stdio",
    command: process.execPath,
    args: [resolve("apps/orvlet-cli/packages/adapters/test/fixtures/mcp-env-fixture-server.mjs")],
    env: { CALL_VALUE: "mcp-explicit", POLICY_VALUE: "mcp-override" },
  });
  assert.equal(status.status, "connected", JSON.stringify(status));
  const response = await mcp.callTool({
    serverName: "literal-env",
    toolName: "show_env",
    arguments: { names },
  });
  result.mcp = JSON.parse((response.content[0] as { text: string }).text);
  await mcp.disconnectServer("literal-env");
  return result;
}
try {
  if (outputPath === "--resident") {
    let chain = Promise.resolve();
    await new Promise<void>((resolveDone, reject) => {
      process.on("message", (message: { output?: string; close?: boolean }) => {
        chain = chain.then(async () => {
          if (message.close) {
            resolveDone();
            return;
          }
          assert.ok(message.output);
          const result = await proof();
          await writeFile(message.output, JSON.stringify(result, null, 2) + "\n");
          process.send?.({ result });
        });
        chain.catch(reject);
      });
      process.once("disconnect", resolveDone);
    });
  } else {
    await writeFile(outputPath, JSON.stringify(await proof(), null, 2) + "\n");
  }
} finally {
  await mcp.close();
  await adapter.close();
  await defaultAdapter.close();
  process.disconnect?.();
}

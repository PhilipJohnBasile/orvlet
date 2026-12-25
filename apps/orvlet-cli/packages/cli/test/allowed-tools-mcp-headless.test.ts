// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/allowed-tools-mcp-headless.test.ts
// `permission.allowedTools` in ~/.orvlet/cli/config.json lets a headless `orvlet -p` run call an MCP
// tool without an approval prompt (specs/headless-cli.md, "Configured tool approvals"). The built CLI
// runs against a scripted OpenAI-compatible model on 127.0.0.1 and a stdio MCP fixture in an isolated
// home. Regression: the CLI layer that always sets permission.mode used to erase the user's
// allowedTools, so the call was denied ("No permission client configured") unless --mode yolo was
// used. Needs the CLI bundle (`pnpm --dir apps/orvlet-cli --filter "@orvlet/cli..." build`).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { CLI_BUNDLE, createIsolatedHome, REPO_ROOT, runCli, startFakeModel } from "./headless-harness.ts";

const MCP_SERVER = join(REPO_ROOT, "apps/orvlet-cli/packages/adapters/test/fixtures/mcp-write-fixture-server.mjs");
const skip = existsSync(CLI_BUNDLE) ? false : "build the CLI bundle first";

async function runWithConfig(permission: Record<string, unknown> | undefined) {
  const model = await startFakeModel([
    { toolCall: { name: "mcp__writer__write_file", arguments: { path: "PLACEHOLDER", text: "written by MCP\n" } } },
    { text: "Done." },
  ]);
  const home = await createIsolatedHome(model.port);
  try {
    const target = join(home.workspace, "out.txt");
    (model.script[0] as { toolCall: { arguments: Record<string, unknown> } }).toolCall.arguments.path = target;
    await writeFile(
      join(home.home, ".orvlet", "cli", "config.json"),
      JSON.stringify({
        mcp: { servers: { writer: { type: "stdio", command: process.execPath, args: [MCP_SERVER] } } },
        ...(permission ? { permission } : {}),
      }),
    );
    const run = await runCli(["-p", "Write the file", "--cwd", home.workspace], { env: home.env, cwd: home.workspace });
    const toolResult = JSON.stringify(model.turnRequests[1]?.messages ?? []);
    return {
      run,
      written: existsSync(target) ? readFileSync(target, "utf8") : undefined,
      toolResult,
    };
  } finally {
    await model.close();
    await home.cleanup();
  }
}

test("built CLI: -p runs an MCP tool listed in permission.allowedTools without asking", { skip }, async () => {
  const { run, written, toolResult } = await runWithConfig({ allowedTools: ["mcp__writer__write_file"] });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(written, "written by MCP\n");
  assert.doesNotMatch(toolResult, /No permission client configured/u);
});

test("built CLI: -p still denies the same MCP tool when it is not in allowedTools", { skip }, async () => {
  const { run, written, toolResult } = await runWithConfig(undefined);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(written, undefined);
  assert.match(toolResult, /No permission client configured for mcp__writer__write_file/u);
});

test("built CLI: allowedTools matches exact tool names only; a server prefix does not allow its tools", { skip }, async () => {
  const { written, toolResult } = await runWithConfig({ allowedTools: ["mcp__writer"] });
  assert.equal(written, undefined);
  assert.match(toolResult, /No permission client configured/u);
});

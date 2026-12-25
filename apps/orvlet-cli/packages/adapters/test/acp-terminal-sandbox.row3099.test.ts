// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/acp-terminal-sandbox.row3099.test.ts
// Row 3099: an external agent's client terminal runs its command through the task's sandbox hook: the wrapped program runs with the
// sandbox's own variables merged in and is released when it ends; a refusal runs nothing; no hook runs the command as it is.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AcpTerminals, type AcpTerminalOptions } from "../src/external-agent/acp-terminal.ts";

async function setup(t: test.TestContext, sandbox?: AcpTerminalOptions["sandbox"]) {
  const cwd = await mkdtemp(join(tmpdir(), "orvlet-acp-terminal-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const approvals: string[] = [];
  const terminals = new AcpTerminals({
    cwd,
    baseEnv: { PATH: process.env.PATH ?? "" },
    ...(sandbox ? { sandbox } : {}),
    approve: async (toolCall) => { approvals.push(toolCall.title); return true; },
    signal: new AbortController().signal,
  });
  t.after(() => terminals.dispose());
  return { cwd, terminals, approvals };
}
const run = async (terminals: AcpTerminals, command: string, args: string[]) => {
  const created = (await terminals.handle("terminal/create", { command, args })) as { terminalId: string };
  const exit = (await terminals.handle("terminal/wait_for_exit", { terminalId: created.terminalId })) as { exitCode: number | null };
  const out = (await terminals.handle("terminal/output", { terminalId: created.terminalId })) as { output: string };
  return { exit, output: out.output.trim() };
};

test("the sandbox hook's wrapper runs, its variables reach the command and release is called when it ends", async (t) => {
  const seen: Array<{ command: string; args: string[]; cwd: string }> = [];
  let released = 0;
  const { terminals, approvals, cwd } = await setup(t, async (input) => {
    seen.push(input);
    // A wrapper that is itself a program: node runs the requested command's text through the sandbox's env.
    return { command: process.execPath, args: ["-e", "console.log(process.env.ORVLET_COMMAND_SANDBOX + ':' + process.argv.slice(1).join(' '))", input.command, ...input.args], env: { ORVLET_COMMAND_SANDBOX: "workspace-write" }, release: () => { released += 1; } };
  });
  const result = await run(terminals, "echo", ["hello"]);
  assert.equal(result.exit.exitCode, 0);
  assert.equal(result.output, "workspace-write:echo hello", "the wrapped program ran with the sandbox's variable merged into the environment");
  assert.deepEqual(approvals, ["echo hello"], "the user was asked first, with the requested command line");
  assert.equal(seen[0]?.cwd, cwd);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(released, 1, "release ran once the command ended");
});

test("a refusal from the sandbox runs nothing and tells the agent", async (t) => {
  const { terminals } = await setup(t, async () => { throw new Error("The workspace's sandbox mode is read-only, but this system cannot enforce it. Nothing was run."); });
  await assert.rejects(terminals.handle("terminal/create", { command: "echo", args: ["x"] }), /cannot enforce it\. Nothing was run\./u);
});

test("without a sandbox hook the command runs as requested", async (t) => {
  const { terminals } = await setup(t);
  const result = await run(terminals, process.execPath, ["-e", "console.log('plain')"]);
  assert.equal(result.output, "plain");
});

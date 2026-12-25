// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/acp-terminal-visibility.row3099.test.ts
// Row 3099: an external agent's client-terminal command is visible in the task as a tool row. The terminal
// host reports the row running on spawn and completed or failed (with output and exit status) when the
// command ends; a denied command and a sandbox refusal fail the row and run nothing.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExternalAgentToolCallState } from "@orvlet/contracts";
import { AcpTerminals, type AcpTerminalOptions } from "../src/external-agent/acp-terminal.ts";

async function setup(t: test.TestContext, options: { approve?: boolean; sandbox?: AcpTerminalOptions["sandbox"] } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "orvlet-acp-terminal-visible-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const updates: ExternalAgentToolCallState[] = [];
  const terminals = new AcpTerminals({
    cwd,
    baseEnv: { PATH: process.env.PATH ?? "" },
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
    approve: async () => options.approve ?? true,
    onToolCall: (toolCall) => updates.push(toolCall),
    signal: new AbortController().signal,
  });
  t.after(() => terminals.dispose());
  return { terminals, updates };
}

const texts = (toolCall: ExternalAgentToolCallState): string =>
  toolCall.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");

test("an approved command reports its row running, then completed with output and exit code", async (t) => {
  const { terminals, updates } = await setup(t);
  const created = (await terminals.handle("terminal/create", {
    command: process.execPath,
    args: ["-e", "console.log('hello-from-orvlet')"],
  })) as { terminalId: string };
  const exit = (await terminals.handle("terminal/wait_for_exit", { terminalId: created.terminalId })) as { exitCode: number | null };
  assert.equal(exit.exitCode, 0);
  assert.equal(updates.length, 2, "running, then completed");
  assert.equal(updates[0]?.status, "in_progress");
  assert.equal(updates[0]?.kind, "execute");
  assert.match(updates[0]?.title ?? "", /hello-from-orvlet/u, "the row is titled with the command line");
  assert.equal(updates[1]?.status, "completed");
  assert.equal(updates[1]?.id, updates[0]?.id, "the same row completes");
  assert.match(texts(updates[1]!), /hello-from-orvlet/u);
  assert.match(texts(updates[1]!), /\[exit code 0\]/u);
});

test("a failing command fails its row with its output and exit code", async (t) => {
  const { terminals, updates } = await setup(t);
  const created = (await terminals.handle("terminal/create", {
    command: process.execPath,
    args: ["-e", "console.error('boom'); process.exit(3)"],
  })) as { terminalId: string };
  await terminals.handle("terminal/wait_for_exit", { terminalId: created.terminalId });
  assert.equal(updates.at(-1)?.status, "failed");
  assert.match(texts(updates.at(-1)!), /boom/u);
  assert.match(texts(updates.at(-1)!), /\[exit code 3\]/u);
});

test("a denied command fails its row, runs nothing and tells the agent", async (t) => {
  const { terminals, updates } = await setup(t, { approve: false });
  await assert.rejects(
    terminals.handle("terminal/create", { command: process.execPath, args: ["-e", "console.log('never')"] }),
    /denied/iu,
  );
  assert.equal(updates.length, 1);
  assert.equal(updates[0]?.status, "failed");
  assert.match(texts(updates[0]!), /denied this command\. Nothing was run\./u);
});

test("a sandbox refusal fails its row with the refusal reason and runs nothing", async (t) => {
  const reason = "The workspace's sandbox mode is read-only, but this system cannot enforce it. Nothing was run.";
  const { terminals, updates } = await setup(t, {
    sandbox: async () => {
      throw new Error(reason);
    },
  });
  await assert.rejects(terminals.handle("terminal/create", { command: "echo", args: ["x"] }), /cannot enforce it/u);
  assert.equal(updates.length, 1);
  assert.equal(updates[0]?.status, "failed");
  assert.equal(texts(updates[0]!), reason);
});

test("killing a running command fails its row with the signal", async (t) => {
  const { terminals, updates } = await setup(t);
  const created = (await terminals.handle("terminal/create", {
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 60000)"],
  })) as { terminalId: string };
  await terminals.handle("terminal/kill", { terminalId: created.terminalId });
  const exit = (await terminals.handle("terminal/wait_for_exit", { terminalId: created.terminalId })) as { signal: string | null };
  assert.equal(exit.signal, "SIGKILL");
  assert.equal(updates.at(-1)?.status, "failed");
  assert.match(texts(updates.at(-1)!), /\[killed by signal SIGKILL\]/u);
});

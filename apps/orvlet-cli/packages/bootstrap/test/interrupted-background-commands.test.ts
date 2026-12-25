// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/interrupted-background-commands.test.ts
// specs/interrupted-turns.md, "Background commands running when the agent ended": the live agent's
// background task state decides between "running" and left out; without a live agent the state is
// "unknown"; output tails are redacted.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { MessageWithParts } from "@orvlet/contracts";
import { describeInterruptedTurnFiles } from "../src/orvlet-protocol/interrupted-files.ts";

const SESSION = "sess_bg";

function message(id: string, role: "user" | "assistant", parts: unknown[]): MessageWithParts {
  return { info: { id, sessionID: SESSION, role, time: { created: 1 } }, parts } as unknown as MessageWithParts;
}

function background(callId: string, description: string) {
  return {
    id: `${callId}-p`,
    type: "tool",
    tool: "Bash",
    callID: callId,
    state: { status: "completed", input: { command: "npm run dev", description, run_in_background: true }, output: "", time: { start: 1, end: 2 } },
  };
}

const messages = [
  message("u1", "user", [{ type: "text", text: "Start the servers" }]),
  message("a1", "assistant", [background("call_running", "Dev server"), background("call_finished", "Build")]),
];
const interruption = { anchorMessageId: "u1", reason: "agentEnded", interruptedAt: 3, unknownToolCalls: [], pendingModelStep: false } as never;

async function withOutput(run: (env: NodeJS.ProcessEnv) => Promise<void>) {
  const storage = await mkdtemp(join(tmpdir(), "orvlet-bg-tail-"));
  const folder = join(storage, "cli", "exec", SESSION);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "call_running-stdout.log"), "listening on 3000\nexport OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz0123456789\n");
  try {
    await run({ ORVLET_STORAGE_DIR: storage, HOME: storage });
  } finally {
    await rm(storage, { recursive: true, force: true });
  }
}

test("with the live agent: a running command is listed as running and a finished one is left out", async () => {
  await withOutput(async (env) => {
    const runtime = {
      getProjection: async () => ({
        backgroundTasks: [
          { taskId: "t1", toolCallId: "call_running", status: "running" },
          { taskId: "t2", toolCallId: "call_finished", status: "completed" },
        ],
      }),
    };
    const context = { deps: { env }, sessions: new Map([[SESSION, { app: { runtime } }]]) } as never;
    const described = await describeInterruptedTurnFiles(context, SESSION, interruption, messages);
    const commands = described.backgroundCommands ?? [];
    assert.deepEqual(
      commands.map((call) => [call.toolCallId, call.state]),
      [["call_running", "running"]],
    );
    assert.match(commands[0]!.outputTail ?? "", /listening on 3000/u);
    assert.doesNotMatch(commands[0]!.outputTail ?? "", /sk-abcdefghijklmnopqrstuvwxyz/u, "the key is redacted");
  });
});

test("a task the live agent reports as lost is unknown, not left out", async () => {
  await withOutput(async (env) => {
    const runtime = {
      getProjection: async () => ({
        backgroundTasks: [
          { taskId: "t1", toolCallId: "call_running", status: "lost" },
          { taskId: "t2", toolCallId: "call_finished", status: "completed" },
        ],
      }),
    };
    const context = { deps: { env }, sessions: new Map([[SESSION, { app: { runtime } }]]) } as never;
    const described = await describeInterruptedTurnFiles(context, SESSION, interruption, messages);
    assert.deepEqual(
      (described.backgroundCommands ?? []).map((call) => [call.toolCallId, call.state]),
      [["call_running", "unknown"]],
    );
  });
});

test("without a live agent the outcome is unknown, never claimed to be running", async () => {
  await withOutput(async (env) => {
    const context = { deps: { env }, sessions: new Map() } as never;
    const described = await describeInterruptedTurnFiles(context, SESSION, interruption, messages);
    assert.deepEqual(
      (described.backgroundCommands ?? []).map((call) => [call.toolCallId, call.state]),
      [
        ["call_finished", "unknown"],
        ["call_running", "unknown"],
      ],
    );
  });
});

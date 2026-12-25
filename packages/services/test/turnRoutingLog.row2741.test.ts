// Run with: pnpm exec tsx --test packages/services/test/turnRoutingLog.row2741.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTurnRoutingLog, routingPathOf } from "../src/routing-log/turnRoutingLogService.ts";

test("row 2741: the path follows what the turn did", () => {
  assert.equal(routingPathOf({ kind: "turn.completed", replyParts: [{ type: "text" }] }), "model");
  assert.equal(routingPathOf({ kind: "turn.completed", replyParts: [{ type: "tool" }, { type: "text" }] }), "tool-agent-loop");
  assert.equal(routingPathOf({ kind: "turn.completed", replyParts: [] }), "deterministic");
  assert.equal(routingPathOf({ kind: "turn.failed", replyParts: [{ type: "text" }] }), "error");
  assert.equal(routingPathOf({ kind: "turn.completed", phase: "error", replyParts: [] }), "error");
});

test("row 2741: one local line per finished turn; remote tasks and failures to read never break anything", async () => {
  const dir = await mkdtemp(join(tmpdir(), "row2741-"));
  const listeners: Array<(event: never) => void> = [];
  const messages = [
    { info: { role: "user", time: { created: 1_000 } }, parts: [{ type: "text", text: "what is the plan?" }] },
    { info: { role: "assistant" }, parts: [{ type: "text", text: "the plan" }] },
  ];
  let readFails = false;
  const log = createTurnRoutingLog({
    file: join(dir, "logs", "routing-log.jsonl"),
    terminalEvents: ((listener: (event: never) => void) => { listeners.push(listener); return { dispose() {} }; }) as never,
    agent: { readSession: async () => { if (readFails) throw new Error("boom"); return { messages } as never; } } as never,
    now: () => 1_250,
    logger: { warn() {} },
  });
  try {
    const fire = (event: unknown) => listeners.forEach((listener) => listener(event as never));
    fire({ kind: "turn.completed", phase: "completedSuccess", target: { workspacePath: "/p", sessionId: "s1" } });
    fire({ kind: "turn.completed", target: { workspacePath: "/p", sessionId: "s2", remoteSessionId: "r1" } });
    readFails = true;
    fire({ kind: "turn.completed", target: { workspacePath: "/p", sessionId: "s3" } });
    await log.whenIdle();
    const lines = (await readFile(join(dir, "logs", "routing-log.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.length, 1);
    assert.deepEqual([lines[0].path, lines[0].latencyMs, lines[0].query, lines[0].sessionId], ["model", 250, "what is the plan?", "s1"]);
  } finally {
    log.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

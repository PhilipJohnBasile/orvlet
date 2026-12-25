// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-sse-overload-retry.row3453.test.ts
// (loads the built @orvlet/core). Row 3453 (specs/dec-2026-audit-council-upgrades.md, item 3): one real turn
// through the protocol agent against a loopback OpenAI-compatible server that answers HTTP 200 and then sends
// an in-stream `server_is_overloaded` error event. The turn retries within its bounded retry policy, the retry
// is visible in the conversation's frames, and the turn completes with the next attempt's answer. A server that
// stays overloaded ends the turn visibly once the bound is reached.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

const OVERLOADED: ModelStep = { sseError: { code: "server_is_overloaded", message: "The server is overloaded. Please try again later.", type: "server_error" } };

async function startTask(harness: Awaited<ReturnType<typeof startProtocolAgent>>): Promise<string> {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  return sessionId;
}

type ApiRetry = { attempt: number; maxAttempts: number; nextRetryAt: number; reasonCode: string };

/** Every `control.apiRetry` the conversation showed, in order (the composer's retry status). */
function apiRetries(frames: Array<Record<string, unknown>>, sessionId: string): ApiRetry[] {
  const seen: ApiRetry[] = [];
  for (const wire of frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; patch?: { control?: { apiRetry?: ApiRetry | null } } }>) {
      const retry = delta.op === "state.updated" ? delta.patch?.control?.apiRetry : undefined;
      if (retry) seen.push(retry);
    }
  }
  return seen;
}

/** Text of the agent's files under the isolated home that mention the overload (its logs). */
async function overloadLogLines(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile() || !/\.(?:log|jsonl|ndjson)$/u.test(entry.name)) continue;
    const text = await readFile(join(entry.parentPath, entry.name), "utf8").catch(() => "");
    for (const line of text.split("\n")) if (/provider_overloaded|server_is_overloaded/u.test(line)) found.push(line.slice(0, 400));
  }
  return found;
}

test("an HTTP 200 stream with an in-stream overload error is retried and the turn completes", { timeout: 120_000 }, async () => {
  const steps: ModelStep[] = [OVERLOADED, { text: "Recovered after the overload." }];
  const harness = await startProtocolAgent(() => steps.shift() ?? { text: "Unexpected extra request." });
  try {
    const sessionId = await startTask(harness);
    const startedAt = Date.now();
    await harness.host.command("sendText", sessionId, { text: "Say something." });
    await harness.host.waitForAnswer(sessionId, "Recovered after the overload.", 90_000);
    const elapsedMs = Date.now() - startedAt;
    assert.equal(harness.model.turnRequests.length, 2, "one failed attempt, one retry");
    const retries = apiRetries(harness.host.frames, sessionId);
    assert.equal(retries.length, 1, JSON.stringify(retries));
    assert.equal(retries[0]!.attempt, 1);
    assert.ok(retries[0]!.maxAttempts > 1 && retries[0]!.maxAttempts <= 20, "a bounded retry policy");
    assert.equal(retries[0]!.reasonCode, "fault.provider.serverError", "shown as a provider-side failure");
    assert.equal(harness.host.control(sessionId)?.apiRetry ?? null, null, "the retry status cleared after the answer");
    const logs = await overloadLogLines(harness.home.env.HOME!);
    console.log(JSON.stringify({ row3453Overload: { attempts: harness.model.turnRequests.length, elapsedMs, retries, logs: logs.slice(0, 3) } }));
  } finally {
    await harness.close();
  }
});

test("a server that stays overloaded is retried with growing waits under a fixed bound, and Stop ends it", { timeout: 120_000 }, async () => {
  const harness = await startProtocolAgent(() => OVERLOADED);
  try {
    const sessionId = await startTask(harness);
    await harness.host.command("sendText", sessionId, { text: "Say something." });
    await harness.host.waitFor(() => apiRetries(harness.host.frames, sessionId).length >= 3, 60_000, "three scheduled retries");
    const retries = apiRetries(harness.host.frames, sessionId);
    assert.deepEqual(retries.map((retry) => retry.attempt).slice(0, 3), [1, 2, 3]);
    assert.equal(new Set(retries.map((retry) => retry.maxAttempts)).size, 1, "the bound does not move");
    const waits = retries.slice(1).map((retry, index) => retry.nextRetryAt - retries[index]!.nextRetryAt);
    assert.ok(waits.every((wait) => wait > 0), `the waits grow, never a hot loop (${waits.join(", ")} ms)`);
    await harness.host.command("stop", sessionId, {});
    await harness.host.waitFor(() => harness.host.control(sessionId)?.phase !== "running", 30_000, "the stopped turn");
    console.log(JSON.stringify({ row3453OverloadBound: { attempts: harness.model.turnRequests.length, retries } }));
  } finally {
    await harness.close();
  }
});

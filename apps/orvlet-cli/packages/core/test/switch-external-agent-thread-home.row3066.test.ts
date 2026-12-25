// Rows 3066 and 3067: an existing task moves between instances of one integration only when their thread homes match.
import assert from "node:assert/strict";
import test from "node:test";
import { switchExternalAgent } from "../src/runtime/methods/switch-external-agent.ts";

const port = (agentId: string, accountHome: string | undefined, integration = "codex") => ({
  agentId,
  binding: () => ({ version: 1, agentId, title: agentId, integration, useWorktree: false, ...(accountHome === undefined ? {} : { accountHome }) }),
  close: async () => undefined,
}) as never;

const run = (previous: unknown, next: unknown) =>
  switchExternalAgent.call({ activeTurn: undefined, config: {}, externalAgent: previous } as never, next as never);

test("a different thread home is refused before anything is switched", async () => {
  await assert.rejects(run(port("codex-a", "/h/.codex"), port("codex-iso", "/h/.codex-iso")), /different folder from codex-a/);
});

test("the same thread home, an older task with none recorded, and another integration are not refused here", async () => {
  // These get past the guard and then fail on the missing runtime internals of this stub, not on the guard.
  for (const [from, to] of [
    [port("a", "/h/.codex"), port("b", "/h/.codex")],
    [port("a", undefined), port("b", "/h/.codex")],
    [port("a", "/h/.codex"), port("claude", "/h/.claude", "claude-code")],
  ]) {
    await assert.rejects(run(from, to), (error: Error) => !/different folder/.test(error.message));
  }
});

test("an unchanged id cannot hide a changed thread home or integration", async () => {
  await assert.rejects(run(port("work", "/h/work"), port("work", "/h/personal")), /different folder/u);
  await assert.rejects(run(port("work", "/h/work"), port("work", undefined)), /different folder/u);
  await assert.rejects(run(port("work", "/h/work"), port("work", "/h/work", "claude-code")));
  await run(port("work", "/h/work"), port("work", "/h/work"));
  await run(port("work", undefined), port("work", "/h/work"));
});

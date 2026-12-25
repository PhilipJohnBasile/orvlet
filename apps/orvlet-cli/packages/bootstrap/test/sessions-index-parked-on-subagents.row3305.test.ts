// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/sessions-index-parked-on-subagents.row3305.test.ts
// Row 3305: the sessions index carries an explicit parent-wait fact, produced only from runtime foreground subagent work.
import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { SessionsIndexProjection } from "../src/orvlet-protocol-v4/sessions-index-projection.ts";

const NOW = 1_800_000_000_000;

function snapshot(
  phase: "running" | "completedSuccess",
  activeWorks: Array<{ kind: string; startedAt: number }>,
  runningSubagents = 0,
): ConversationSnapshot {
  return {
    sessionId: "parent",
    meta: { title: "Parent", titleSource: "custom" },
    control: { phase, sessionEnded: false, canStop: phase === "running", stopState: "stoppable", stopTargetKind: "unknown", activeWorks, lastError: null, apiRetry: null },
    config: { provider: "local", model: "qwen3-4b", thought: "", thoughtLevels: [], followupMode: "queue", mode: "build" },
    usage: { contextWindow: null, cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    rows: { window: [], totalCount: 0, firstRowId: 0 },
    plan: { items: [], updatedAt: NOW },
    subagents: {
      revision: 0,
      childSessionIds: [],
      running: Array.from({ length: runningSubagents }, (_, index) => ({ childSessionId: `child-${index}`, subagentType: "explore", title: "t", status: "running", startedAt: NOW })),
      endedTotal: 0,
    },
    pendingInteractions: [],
    backgroundWorks: [],
    goal: null,
  } as unknown as ConversationSnapshot;
}

function summaryOf(projection: SessionsIndexProjection, input: ConversationSnapshot) {
  const [delta] = projection.upsertFromConversation(input, { createdAt: NOW - 1000, lastActivityAt: NOW });
  assert.equal(delta?.op, "session.upserted");
  return delta?.op === "session.upserted" ? delta.session : undefined;
}

test("a running parent with foreground subagent work is parked, with the count", () => {
  const projection = new SessionsIndexProjection("workspace", "epoch");
  const parked = summaryOf(projection, snapshot("running", [{ kind: "primaryTurn", startedAt: NOW }, { kind: "foregroundSubagent", startedAt: NOW }, { kind: "foregroundSubagent", startedAt: NOW }], 2));
  assert.equal(parked?.parkedOnSubagents, true);
  assert.equal(parked?.activeSubagentCount, 2);
});

test("children running beside the parent, or an idle thread, are not a parent wait; the flag clears when the child ends", () => {
  const projection = new SessionsIndexProjection("workspace", "epoch");
  const beside = summaryOf(projection, snapshot("running", [{ kind: "primaryTurn", startedAt: NOW }], 3));
  assert.equal(beside?.parkedOnSubagents, undefined);
  assert.equal(beside?.activeSubagentCount, undefined);
  const parked = summaryOf(projection, snapshot("running", [{ kind: "foregroundSubagent", startedAt: NOW }], 1));
  assert.equal(parked?.parkedOnSubagents, true);
  const cleared = summaryOf(projection, snapshot("running", [{ kind: "primaryTurn", startedAt: NOW }], 0));
  assert.equal(cleared?.parkedOnSubagents, undefined);
  const settled = summaryOf(projection, snapshot("completedSuccess", [{ kind: "foregroundSubagent", startedAt: NOW }], 0));
  assert.equal(settled?.parkedOnSubagents, undefined);
});

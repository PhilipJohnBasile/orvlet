// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/sessions-index-activity.test.ts
// specs/agent-manager.md: the sessions-index summary carries a bounded activity object derived from
// the conversation snapshot, and an unchanged activity produces no delta.
import assert from "node:assert/strict";
import test from "node:test";
import {
  SESSION_ACTIVITY_LIMITS,
  deriveSessionActivitySummary,
  type ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import { SessionsIndexProjection } from "../src/orvlet-protocol-v4/sessions-index-projection.ts";

const NOW = 1_800_000_000_000;

function snapshot(overrides: Record<string, unknown> = {}): ConversationSnapshot {
  return {
    sessionId: "s1",
    meta: { title: "Task", titleSource: "custom" },
    control: {
      phase: "running",
      sessionEnded: false,
      canStop: true,
      stopState: "stoppable",
      stopTargetKind: "tool",
      activeWorks: [{ kind: "primaryTurn", startedAt: NOW - 5_000 }],
      lastError: null,
      apiRetry: null,
    },
    config: { provider: "local", model: "qwen3-4b", thought: "", thoughtLevels: [], followupMode: "queue", mode: "build" },
    usage: { contextWindow: null, cumulative: { inputTokens: 1200.4, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    rows: {
      window: [
        { kind: "toolCall", toolName: "Read", status: "success" },
        { kind: "turnHeader" },
        { kind: "toolCall", toolName: "Bash", status: "running" },
      ],
      totalCount: 3,
      firstRowId: 0,
    },
    plan: { items: [{ id: "1", content: "Write the tests", status: "inProgress" }], updatedAt: NOW },
    subagents: {
      revision: 1,
      childSessionIds: [],
      running: Array.from({ length: 10 }, (_, index) => ({
        childSessionId: `c${index}`,
        subagentType: "Explore",
        title: "x".repeat(300),
        status: "running",
        startedAt: NOW - 1_000,
      })),
      endedTotal: 3,
    },
    pendingInteractions: [],
    backgroundWorks: [],
    goal: null,
    ...overrides,
  } as unknown as ConversationSnapshot;
}

test("activity: model, turn start, running tool of this turn, plan step, tokens and bounded subagents", () => {
  const activity = deriveSessionActivitySummary(snapshot());
  assert.equal(activity.provider, "local");
  assert.equal(activity.model, "qwen3-4b");
  assert.equal(activity.turnStartedAt, NOW - 5_000);
  assert.equal(activity.currentTool, "Bash");
  assert.equal(activity.currentStep, "Write the tests");
  assert.equal(activity.inputTokens, 1200);
  assert.equal(activity.outputTokens, 80);
  assert.equal(activity.subagents.length, SESSION_ACTIVITY_LIMITS.maxSubagents);
  assert.equal(activity.subagentsRunning, 10);
  assert.equal(activity.subagentsEnded, 3);
  assert.ok(activity.subagents.every((subagent) => subagent.title.length <= SESSION_ACTIVITY_LIMITS.maxText));
});

test("activity: a settled session has no turn start, tool or step, and a tool of an earlier turn is not current", () => {
  const settled = deriveSessionActivitySummary(
    snapshot({
      control: { ...snapshot().control, phase: "completedSuccess", activeWorks: [] },
    }),
  );
  assert.equal(settled.turnStartedAt, undefined);
  assert.equal(settled.currentTool, undefined);
  assert.equal(settled.currentStep, undefined);
  const earlier = deriveSessionActivitySummary(
    snapshot({
      rows: {
        window: [{ kind: "toolCall", toolName: "Bash", status: "running" }, { kind: "turnHeader" }],
        totalCount: 2,
        firstRowId: 0,
      },
    }),
  );
  assert.equal(earlier.currentTool, undefined);
});

test("projection: activity is published and an unchanged activity produces no delta", () => {
  const projection = new SessionsIndexProjection("w", "epoch");
  const extra = { createdAt: NOW - 60_000, lastActivityAt: NOW };
  const first = projection.upsertFromConversation(snapshot(), extra);
  assert.equal(first.length, 1);
  const published = first[0];
  assert.ok(published && published.op === "session.upserted");
  assert.equal(published.session.activity?.currentTool, "Bash");
  assert.deepEqual(projection.upsertFromConversation(snapshot(), extra), []);
  const changed = projection.upsertFromConversation(
    snapshot({ usage: { contextWindow: null, cumulative: { inputTokens: 5000, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 } } }),
    extra,
  );
  assert.equal(changed.length, 1);
});

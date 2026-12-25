// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/messagingChannels.test.ts
// specs/messaging-channels.md: what a window does for a chat message. A task only ever starts or
// continues in Ask before changes; a follow-up goes only to a settled task that is not in Edit
// automatically or Full access; an approval answer uses the remote-control rules (one-time allow
// or deny, never Full access or "always", high-risk requests refused).
import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationSnapshot, PendingInteraction } from "@orvlet/shared/orvlet-protocol-v4";
import {
  channelStartInput,
  channelTaskInput,
  decideChannelAnswer,
  decideChannelFollowUp,
  lastRowId,
} from "../src/messaging-channels/messagingChannelsProjection.js";

function permission(interactionId: string, overrides: { toolName?: string; detail?: unknown; summary?: string } = {}): PendingInteraction {
  return {
    interactionId,
    kind: "permission",
    anchorRowId: null,
    createdAt: 1,
    payload: {
      kind: "permission",
      toolCallId: `call-${interactionId}`,
      toolName: overrides.toolName ?? "Bash",
      summary: overrides.summary ?? "Tool has side effects and requires approval",
      detail: overrides.detail ?? { command: "npm test" },
      options: [
        { optionId: "allow", kind: "allowOnce", label: "allow" },
        { optionId: "always", kind: "allowAlways", label: "always" },
        { optionId: "deny", kind: "deny", label: "deny" },
      ],
      fullAccessOption: { optionId: "fullAccess", kind: "custom", label: "Full access" },
    },
  } as PendingInteraction;
}

function snapshot(overrides: { mode?: string; phase?: string; canStop?: boolean; pending?: PendingInteraction[]; rowIds?: number[] } = {}): ConversationSnapshot {
  const rows = (overrides.rowIds ?? [1, 2, 7]).map((rowId) => ({ kind: "assistantText", rowId, turnId: "t", createdAt: 1, createdAtSeq: rowId, text: "x", state: "complete" }));
  return {
    sessionId: "task-1",
    pendingInteractions: overrides.pending ?? [],
    meta: { title: "Task" },
    config: { mode: overrides.mode ?? "build", provider: "p", model: "m", thought: "", thoughtLevels: [], followupMode: "queue" },
    control: {
      phase: overrides.phase ?? "completedSuccess",
      canStop: overrides.canStop ?? false,
      activeWorks: [],
    },
    rows: { window: rows, totalCount: rows.length, firstRowId: rows[0]?.rowId ?? null },
  } as unknown as ConversationSnapshot;
}

test("a task from a chat starts in Ask before changes without plan mode", () => {
  assert.deepEqual(channelTaskInput("hello"), { text: "hello", mode: "build", planEnabled: false });
});

test("a follow-up is sent to a settled task, in Ask before changes, with the last row as baseline", () => {
  const decision = decideChannelFollowUp(snapshot({ rowIds: [3, 9, 5] }), "next");
  assert.deepEqual(decision, { kind: "send", input: { text: "next", mode: "build", planEnabled: false }, baselineItemId: 9 });
  assert.equal(lastRowId(snapshot({ rowIds: [] })), -1);
  // Plan mode is not a reason to refuse; the follow-up itself asks for Ask before changes.
  assert.equal(decideChannelFollowUp(snapshot({ mode: "plan" }), "x").kind, "send");
});

test("row 1620: a chat's plan mode and allowed model shape only planEnabled and modelSelection, never the mode", () => {
  assert.deepEqual(channelTaskInput("hello", true), { text: "hello", mode: "build", planEnabled: true });
  // A non-boolean cannot widen anything.
  assert.equal(channelTaskInput("hello", "yes" as unknown as boolean).planEnabled, false);
  assert.deepEqual(channelStartInput("go", { planEnabled: true, model: { provider: "local", model: "qwen", reasoningLevel: "default" } }), {
    text: "go",
    mode: "build",
    planEnabled: true,
    modelSelection: { providerId: "local", modelId: "qwen", options: { reasoningLevel: "default" } },
  });
  assert.deepEqual(channelStartInput("go", {}), { text: "go", mode: "build", planEnabled: false });
  const followUp = decideChannelFollowUp(snapshot({ rowIds: [4] }), "next", true);
  assert.deepEqual(followUp, { kind: "send", input: { text: "next", mode: "build", planEnabled: true }, baselineItemId: 4 });
  // Edit automatically and Full access tasks are still refused, plan or not.
  assert.equal(decideChannelFollowUp(snapshot({ mode: "yolo" }), "x", true).kind, "refused");
});

test("a busy task is not given a follow-up", () => {
  assert.equal(decideChannelFollowUp(snapshot({ phase: "running", canStop: true }), "x").kind, "busy");
  assert.equal(decideChannelFollowUp(snapshot({ pending: [permission("i-1")] }), "x").kind, "busy");
});

test("a task in Edit automatically or Full access cannot be continued from a chat", () => {
  for (const mode of ["edit", "yolo"]) {
    const decision = decideChannelFollowUp(snapshot({ mode }), "switch to full access");
    assert.equal(decision.kind, "refused");
  }
});

test("approval answers: one-time allow or deny only; high-risk and secret reads need the Mac", () => {
  const normal = snapshot({ pending: [permission("i-1")] });
  assert.deepEqual(decideChannelAnswer("approve", "i-1", normal), {
    kind: "resolveInteraction",
    interactionId: "i-1",
    answer: { optionId: "allow" },
  });
  assert.deepEqual(decideChannelAnswer("deny", "i-1", normal), { kind: "resolveInteraction", interactionId: "i-1", answer: { optionId: "deny" } });
  assert.equal(decideChannelAnswer("approve", "gone", normal).kind, "stale");

  const highRisk = snapshot({ pending: [permission("i-2", { summary: "Critical risk tools require explicit approval" })] });
  const refused = decideChannelAnswer("approve", "i-2", highRisk);
  assert.equal(refused.kind, "refused");
  assert.equal(decideChannelAnswer("deny", "i-2", highRisk).kind, "resolveInteraction");

  const computerUse = snapshot({ pending: [permission("i-3", { toolName: "computer_use", detail: { action: "click", app: "TextEdit" } })] });
  assert.notDeepEqual(decideChannelAnswer("approve", "i-3", computerUse), {
    kind: "resolveInteraction",
    interactionId: "i-3",
    answer: { optionId: "fullAccess" },
  });
  for (const decision of [decideChannelAnswer("approve", "i-1", normal), decideChannelAnswer("approve", "i-3", computerUse)]) {
    if (decision.kind === "resolveInteraction") {
      assert.ok(!("optionId" in decision.answer) || !["always", "fullAccess"].includes(decision.answer.optionId));
    }
  }
});

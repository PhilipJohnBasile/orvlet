// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-agent-profile-index.test.ts
// specs/dots.md: profile identity survives the bounded session-index projection for cross-project reports.
import assert from "node:assert/strict";
import test from "node:test";
import {
  sessionsIndexSnapshotSchema,
  type ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionsIndexProjection } from "../src/orvlet-protocol-v4/sessions-index-projection.ts";
import {
  withStoredAgentProfiles,
  writeSessionAgentProfile,
} from "../src/orvlet-protocol/session-agent-profile.ts";

const NOW = 1_800_000_000_000;

function snapshot(agentProfile?: { id: string; name: string }): ConversationSnapshot {
  return {
    sessionId: "dot-task",
    meta: { title: "Quarterly report", titleSource: "custom" },
    control: {
      phase: "completedSuccess",
      sessionEnded: true,
      canStop: false,
      stopState: "not-stoppable",
      stopTargetKind: "unknown",
      activeWorks: [],
      lastError: null,
      apiRetry: null,
    },
    config: {
      provider: "local",
      model: "qwen3-4b",
      thought: "",
      thoughtLevels: [],
      followupMode: "queue",
      mode: "build",
      ...(agentProfile ? { agentProfile } : {}),
    },
    usage: {
      contextWindow: null,
      cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
    rows: { window: [], totalCount: 0, firstRowId: 0 },
    plan: { items: [], updatedAt: NOW },
    subagents: { revision: 0, childSessionIds: [], running: [], endedTotal: 0 },
    pendingInteractions: [],
    backgroundWorks: [],
    goal: null,
  } as unknown as ConversationSnapshot;
}

test("session index publishes the dot identity and emits a delta only when it changes", () => {
  const projection = new SessionsIndexProjection("workspace", "epoch");
  const extra = { createdAt: NOW - 60_000, lastActivityAt: NOW };
  const first = projection.upsertFromConversation(snapshot({ id: "dot", name: "Juniper" }), extra);

  assert.equal(first.length, 1);
  assert.ok(first[0]?.op === "session.upserted");
  if (first[0]?.op !== "session.upserted") return;
  assert.deepEqual(first[0].session.agentProfile, { id: "dot", name: "Juniper" });
  assert.deepEqual(projection.upsertFromConversation(snapshot({ id: "dot", name: "Juniper" }), extra), []);
  assert.deepEqual(projection.upsertFromConversation(snapshot(), extra), []);

  const renamed = projection.upsertFromConversation(snapshot({ id: "dot", name: "Maple" }), extra);
  assert.ok(renamed[0]?.op === "session.upserted");
  if (renamed[0]?.op === "session.upserted") {
    assert.deepEqual(renamed[0].session.agentProfile, { id: "dot", name: "Maple" });
  }
});

test("stored summaries regain the profile identity from the task's snapshot after a restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-stored-profile-"));
  try {
    await writeSessionAgentProfile(root, "dot-task", {
      version: 1,
      id: "dot",
      name: "Juniper",
      instructions: "Keep reports short.",
      toolDisallowlist: [],
      readOnly: false,
      planOnStart: false,
    } as Parameters<typeof writeSessionAgentProfile>[2]);
    // An unreadable snapshot must not fail the task list.
    await writeFile(join(root, "session-agent-profiles", "broken-task.json"), "{not json");
    const result = await withStoredAgentProfiles(root, [
      { sessionId: "dot-task", title: "Report" },
      { sessionId: "plain-task", title: "Plain" },
      { sessionId: "broken-task", title: "Broken" },
    ]);
    assert.deepEqual(result, [
      { sessionId: "dot-task", title: "Report", agentProfile: { id: "dot", name: "Juniper" } },
      { sessionId: "plain-task", title: "Plain" },
      { sessionId: "broken-task", title: "Broken" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session-index profile identity is bounded and optional for older summaries", () => {
  const base = {
    sessionId: "task",
    workspaceId: "workspace",
    title: "Task",
    phase: "completedSuccess",
    sessionEnded: true,
    hasBackgroundWork: false,
    lastActivityAt: NOW,
    createdAt: NOW,
  };
  assert.equal(sessionsIndexSnapshotSchema.safeParse({ protocolVersion: 1, workspaceId: "workspace", logEpoch: "epoch", sessions: [base] }).success, true);
  assert.equal(
    sessionsIndexSnapshotSchema.safeParse({
      protocolVersion: 1,
      workspaceId: "workspace",
      logEpoch: "epoch",
      sessions: [{ ...base, agentProfile: { id: "dot", name: "J".repeat(65) } }],
    }).success,
    false,
  );
});

// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentOfficeModel.test.ts
// specs/agent-office.md: the pure state→scene projection — zone mapping, dedupe, local/cloud
// honesty, bubble sources, the seating cap, empty state, view selection and motion gating.
import assert from "node:assert/strict";
import test from "node:test";
import type { RoomSnapshot } from "@orvlet/shared/model-rooms";
import type { BackgroundWorkSummary, RunningSubagentSummary } from "@orvlet/shared/orvlet-protocol-v4";
import {
  AGENT_OFFICE_MAX_SEATED,
  agentOfficeMotionEnabled,
  buildAgentOfficeModel,
  selectAgentOfficeView,
  agentOfficePaneTooNarrow,
  type BuildAgentOfficeInput,
} from "../src/app-shell/agentOfficeModel.js";
import {
  agentOfficeSidePaneTabId,
  getVisibleSidePaneTabs,
  openAgentOfficeSidePane,
} from "../src/lib/workspaceSidePane.js";
import { isSidePaneTabKind } from "../src/lib/sidePaneRegions.js";

function input(overrides: Partial<BuildAgentOfficeInput> = {}): BuildAgentOfficeInput {
  return { backgroundWorks: [], runningSubagents: [], workflowRuns: [], rooms: [], ...overrides };
}

function running(partial: Partial<RunningSubagentSummary> & Pick<RunningSubagentSummary, "childSessionId">): RunningSubagentSummary {
  return { subagentType: "general-purpose", title: partial.childSessionId, status: "running", startedAt: 1_000, ...partial };
}

function work(partial: Partial<BackgroundWorkSummary> & Pick<BackgroundWorkSummary, "workId">): BackgroundWorkSummary {
  return { kind: "subagent", title: partial.workId, status: "running", startedAt: 1_000, anchorRowId: null, ...partial };
}

function room(overrides: Partial<RoomSnapshot> = {}): RoomSnapshot {
  return {
    version: 1,
    roomId: "room1",
    createdAt: 1,
    updatedAt: 5_000,
    config: {
      title: "Tabs debate",
      topic: "Tabs?",
      participants: [
        { id: "p1", name: "Nova", colorIndex: 0, selection: { providerId: "local", modelId: "nova" }, persona: "", role: "speaker" },
        { id: "p2", name: "Orion", colorIndex: 1, selection: { providerId: "cloud", modelId: "orion" }, persona: "", role: "speaker" },
      ],
      userParticipates: false,
      turnMode: "round-robin",
      debateRounds: 2,
      limits: { maxTurns: 12, stopOnConsensus: false, loopDetection: true },
      tools: { mode: "off", askEveryUse: true },
      scope: { kind: "global" },
    },
    messages: [],
    run: { status: "running", turnCount: 1, turnBudget: 12, repetitionStrikes: 0, localParticipantIds: ["p1"] },
    stats: [
      { participantId: "p1", turns: 1, inputTokens: 10, outputTokens: 5, costUsd: null, status: "speaking" },
      { participantId: "p2", turns: 0, inputTokens: 0, outputTokens: 0, costUsd: null, status: "waiting" },
    ],
    ...overrides,
  };
}

test("empty feeds project an empty office (no invented occupants)", () => {
  const model = buildAgentOfficeModel(input());
  assert.deepEqual(model.occupants, []);
  assert.deepEqual(model.seated, []);
  assert.equal(model.overflowCount, 0);
  assert.deepEqual(model.counts, { working: 0, waiting: 0, blocked: 0, idle: 0, done: 0 });
});

test("subagent statuses map to zones; the summary is the bubble text", () => {
  const model = buildAgentOfficeModel(input({
    runningSubagents: [
      running({ childSessionId: "a", title: "Fix parser", summary: "Reading tokenizer.ts" }),
      running({ childSessionId: "b", title: "Waiter", status: "waiting" }),
      running({ childSessionId: "c", title: "Stuck", status: "blocked" }),
    ],
    agentUsage: { a: { tokens: 10, model: "nova-1" } },
  }));
  const byKey = new Map(model.occupants.map((o) => [o.key, o]));
  assert.equal(byKey.get("subagent:a")?.zone, "working");
  assert.equal(byKey.get("subagent:a")?.statusText, "Reading tokenizer.ts");
  assert.ok(byKey.get("subagent:a")?.model, "model from the child session is shown");
  assert.equal(byKey.get("subagent:a")?.locality, undefined, "subagent locality is never guessed");
  assert.equal(byKey.get("subagent:b")?.zone, "waiting");
  assert.equal(byKey.get("subagent:c")?.zone, "blocked");
  assert.equal(byKey.get("subagent:a")?.target?.kind, "subagent-session");
});

test("a blocked background work stalls its running subagent; finished works map to done/blocked", () => {
  const model = buildAgentOfficeModel(input({
    runningSubagents: [running({ childSessionId: "a" })],
    backgroundWorks: [
      work({ workId: "w1", childSessionId: "a", blocked: true }),
      work({ workId: "w2", childSessionId: "done1", status: "resultPending", title: "Finished one" }),
      work({ workId: "w3", childSessionId: "fail1", status: "failed", title: "Failed one" }),
      work({ workId: "w4", childSessionId: "stop1", status: "cancelled", title: "Stopped one" }),
      work({ workId: "w5", kind: "bash", title: "npm test" }),
    ],
  }));
  const byKey = new Map(model.occupants.map((o) => [o.key, o]));
  assert.equal(byKey.get("subagent:a")?.zone, "blocked", "running entry wins, blocked flag stalls it");
  assert.equal([...byKey.keys()].filter((key) => key === "subagent:a").length, 1, "no duplicate seat for one child");
  assert.equal(byKey.get("subagent:done1")?.zone, "done");
  assert.equal(byKey.get("subagent:done1")?.statusText, "Done");
  assert.equal(byKey.get("subagent:fail1")?.zone, "blocked");
  assert.equal(byKey.get("subagent:fail1")?.statusText, "Failed");
  assert.equal(byKey.get("subagent:stop1")?.statusText, "Stopped");
  assert.equal(model.occupants.some((o) => o.name === "npm test"), false, "commands are not people");
});

test("room participants: zones, approval bubble, and local/cloud only from the Host's list", () => {
  const model = buildAgentOfficeModel(input({ rooms: [room()] }));
  const byKey = new Map(model.occupants.map((o) => [o.key, o]));
  assert.equal(byKey.get("room:room1:p1")?.zone, "working");
  assert.equal(byKey.get("room:room1:p1")?.locality, "local");
  assert.equal(byKey.get("room:room1:p2")?.zone, "idle");
  assert.equal(byKey.get("room:room1:p2")?.locality, "cloud");
  assert.equal(byKey.get("room:room1:p1")?.target?.kind, "room");

  const waiting = buildAgentOfficeModel(input({
    rooms: [room({
      run: {
        status: "waiting-for-approval", turnCount: 1, turnBudget: 12, repetitionStrikes: 0,
        pendingApprovals: [{ operationId: "op", requestId: "r", participantId: "p2", toolName: "Read", title: "Allow?" }],
      },
      stats: [
        { participantId: "p1", turns: 1, inputTokens: 1, outputTokens: 1, costUsd: null, status: "waiting" },
        { participantId: "p2", turns: 0, inputTokens: 0, outputTokens: 0, costUsd: null, status: "thinking" },
      ],
    })],
  }));
  const waitingByKey = new Map(waiting.occupants.map((o) => [o.key, o]));
  assert.equal(waitingByKey.get("room:room1:p2")?.zone, "waiting", "pending approval beats thinking");
  assert.equal(waitingByKey.get("room:room1:p2")?.statusText, "Waiting to use Read");
  assert.equal(waitingByKey.get("room:room1:p2")?.locality, undefined, "absent local list means no badge");
  assert.equal(waitingByKey.get("room:room1:p1")?.zone, "waiting", "the room waits for the user");
});

test("saved rooms without a live run seat nobody; a 12-person live room seats all twelve", () => {
  const finished = buildAgentOfficeModel(input({ rooms: [room({ run: { status: "finished", turnCount: 2, turnBudget: 12, repetitionStrikes: 0 } })] }));
  assert.equal(finished.occupants.length, 0);

  const big = room();
  big.config = {
    ...big.config,
    participants: Array.from({ length: 12 }, (_, index) => ({
      id: `p${index + 1}`,
      name: `Model ${index + 1}`,
      colorIndex: index % 9,
      selection: { providerId: "x", modelId: "m" },
      persona: "",
      role: "speaker" as const,
    })),
  };
  big.stats = big.config.participants.map((p) => ({ participantId: p.id, turns: 0, inputTokens: 0, outputTokens: 0, costUsd: null, status: "waiting" as const }));
  const model = buildAgentOfficeModel(input({ rooms: [big] }));
  assert.equal(model.occupants.length, 12, "no fake occupants, none dropped");
  assert.equal(new Set(model.occupants.map((o) => o.name)).size, 12);
});

test("the seating cap keeps busy zones and reports the overflow honestly", () => {
  const many = Array.from({ length: AGENT_OFFICE_MAX_SEATED + 6 }, (_, index) =>
    work({ workId: `w${index}`, childSessionId: `c${index}`, status: "resultPending", startedAt: index }),
  );
  const model = buildAgentOfficeModel(input({
    backgroundWorks: many,
    runningSubagents: [running({ childSessionId: "busy", startedAt: 0 })],
  }));
  assert.equal(model.seated.length, AGENT_OFFICE_MAX_SEATED);
  assert.equal(model.overflowCount, 7);
  assert.equal(model.seated[0]?.key, "subagent:busy", "working occupants seat before done ones");
  assert.equal(model.occupants.length, AGENT_OFFICE_MAX_SEATED + 7, "the roster keeps everyone");
});

test("view selection: a forced list wins, narrow falls back to the list, unknown width keeps the scene", () => {
  assert.equal(selectAgentOfficeView({ forced: "list", widthPx: 900 }), "list");
  assert.equal(selectAgentOfficeView({ forced: "list", widthPx: 200 }), "list");
  // "Office" clears the choice; it never keeps the scene in a pane too narrow for it.
  assert.equal(selectAgentOfficeView({ widthPx: 200 }), "list");
  assert.equal(agentOfficePaneTooNarrow(339), true);
  assert.equal(agentOfficePaneTooNarrow(340), false);
  assert.equal(agentOfficePaneTooNarrow(undefined), false);
  assert.equal(selectAgentOfficeView({ widthPx: 339 }), "list");
  assert.equal(selectAgentOfficeView({ widthPx: 340 }), "scene");
  assert.equal(selectAgentOfficeView({}), "scene");
});

test("the office tab is one per task, workspace-scoped, and a known tab kind", () => {
  assert.equal(isSidePaneTabKind("agent-office"), true);
  const target = { workspacePath: "/repo", rootSessionId: "task1" };
  const opened = openAgentOfficeSidePane(null, target);
  assert.equal(opened.tabs.length, 1);
  assert.equal(opened.activeTabId, agentOfficeSidePaneTabId(target));
  const reopened = openAgentOfficeSidePane(opened, target);
  assert.equal(reopened.tabs.length, 1, "reopening focuses the same tab");
  assert.notEqual(
    agentOfficeSidePaneTabId({ workspacePath: "/repo", workspaceIdentity: "remote:x", rootSessionId: "task1" }),
    agentOfficeSidePaneTabId(target),
    "workspace identity, not the path alone, scopes the tab",
  );
  const visibleOwn = getVisibleSidePaneTabs(opened.tabs, { workspaceKey: "/repo", ownerTaskId: "task1" });
  const visibleOther = getVisibleSidePaneTabs(opened.tabs, { workspaceKey: "/repo", ownerTaskId: "task2" });
  assert.equal(visibleOwn.length, 1);
  assert.equal(visibleOther.length, 0, "another task never sees this office");
});

test("motion needs visibility and both reduced-motion switches off", () => {
  assert.equal(agentOfficeMotionEnabled({ visible: true, prefersReducedMotion: false, appReduceMotion: false }), true);
  assert.equal(agentOfficeMotionEnabled({ visible: false, prefersReducedMotion: false, appReduceMotion: false }), false);
  assert.equal(agentOfficeMotionEnabled({ visible: true, prefersReducedMotion: true, appReduceMotion: false }), false);
  assert.equal(agentOfficeMotionEnabled({ visible: true, prefersReducedMotion: false, appReduceMotion: true }), false);
});

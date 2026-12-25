// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentBoard.test.ts
// specs/agent-manager.md "Board": column derivation for every fact combination, inclusion, ordering,
// scope filters, keyboard movement, drag eligibility, the layout preference, card labels, 200 tasks.
import assert from "node:assert/strict";
import test from "node:test";
import type { PullRequestWatchStatus, PullRequestWatchView } from "@orvlet/shared";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";
import enUS from "../src/i18n/locales/en-US.js";
import {
  AGENT_BOARD_COLUMNS,
  AGENT_BOARD_RECENT_MS,
  AGENT_MANAGER_LAYOUT_STORAGE_KEY,
  agentBoardPullRequestFacts,
  agentManagerScopeOptions,
  buildAgentBoard,
  canDropAgentBoardCard,
  deriveAgentBoardColumn,
  filterAgentManagerGroupsByScope,
  isAgentBoardCardDraggable,
  isAgentBoardPullRequestOpen,
  moveAgentBoardSelection,
  parseAgentManagerLayout,
  readAgentManagerLayout,
  writeAgentManagerLayout,
  type AgentBoardColumn,
  type AgentBoardColumnId,
  type AgentBoardPullRequestFacts,
} from "../src/agent-manager/agentBoardModel.js";
import { agentBoardCardLabel, agentBoardColumnLabel } from "../src/agent-manager/agentBoardText.js";
import {
  AGENT_MANAGER_LOCAL_HOST,
  buildAgentManagerGroups,
  type AgentManagerStatus,
  type AgentManagerTaskFacts,
} from "../src/agent-manager/agentManagerModel.js";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const messages = enUS as Record<string, string>;
const format = (id: string, values?: Record<string, string | number>) => {
  let message = messages[id] ?? id;
  for (const [key, value] of Object.entries(values ?? {})) message = message.replaceAll(`{${key}}`, String(value));
  return message;
};

const STATUSES: readonly AgentManagerStatus[] = ["approval", "question", "running", "failed", "stopped", "done"];
const PR_STATUSES: readonly PullRequestWatchStatus[] = [
  "unknown",
  "merged",
  "closed",
  "ci-failing",
  "conflicts",
  "changes-requested",
  "checks-pending",
  "mergeable",
  "approved",
  "review-pending",
];

/** The expected column, written as a table independent of the implementation's control flow. */
function expectedColumn(status: AgentManagerStatus, completed: boolean, pr: AgentBoardPullRequestFacts | null): AgentBoardColumnId {
  if (status === "approval" || status === "question") return "needsYou";
  if (status === "running") return "working";
  const outcome = pr ? (pr.ended ?? pr.status) : null;
  if (outcome === "merged") return "done";
  if (completed) return "done";
  if (status === "failed") return "failed";
  const byPr: Partial<Record<PullRequestWatchStatus, AgentBoardColumnId>> = {
    "ci-failing": "changes",
    conflicts: "changes",
    "changes-requested": "changes",
    mergeable: "ready",
    "checks-pending": "review",
    "review-pending": "review",
    approved: "review",
    unknown: "review",
  };
  return (outcome && byPr[outcome]) || "done";
}

test("column: every status × completed × pull request status (and ended watches)", () => {
  const prCases: (AgentBoardPullRequestFacts | null)[] = [
    null,
    ...PR_STATUSES.map((status) => ({ status })),
    { status: "unknown", ended: "merged" },
    { status: "unknown", ended: "closed" },
    { status: "ci-failing", ended: "merged" },
  ];
  let checked = 0;
  for (const status of STATUSES) {
    for (const completed of [false, true]) {
      for (const pullRequest of prCases) {
        const actual = deriveAgentBoardColumn({ status, completed, pullRequest });
        assert.equal(
          actual,
          expectedColumn(status, completed, pullRequest),
          `${status} completed=${completed} pr=${JSON.stringify(pullRequest)}`,
        );
        checked += 1;
      }
    }
  }
  assert.equal(checked, STATUSES.length * 2 * (PR_STATUSES.length + 4));
});

test("column: spot checks of the rules that matter most", () => {
  const col = (status: AgentManagerStatus, completed: boolean, pr: PullRequestWatchStatus | null) =>
    deriveAgentBoardColumn({ status, completed, pullRequest: pr ? { status: pr } : null });
  // A live task never sits in a pull request column.
  assert.equal(col("running", false, "mergeable"), "working");
  assert.equal(col("approval", true, "ci-failing"), "needsYou");
  assert.equal(col("question", false, "merged"), "needsYou");
  // Merged wins over failed; completed wins over an open pull request and over failed.
  assert.equal(col("failed", false, "merged"), "done");
  assert.equal(col("done", true, "ci-failing"), "done");
  assert.equal(col("failed", true, null), "done");
  // Failed beats an open pull request.
  assert.equal(col("failed", false, "mergeable"), "failed");
  // Pull request columns.
  assert.equal(col("done", false, "ci-failing"), "changes");
  assert.equal(col("stopped", false, "conflicts"), "changes");
  assert.equal(col("done", false, "changes-requested"), "changes");
  assert.equal(col("done", false, "mergeable"), "ready");
  assert.equal(col("done", false, "checks-pending"), "review");
  assert.equal(col("done", false, "review-pending"), "review");
  assert.equal(col("done", false, "approved"), "review");
  assert.equal(col("done", false, "unknown"), "review");
  // Closed without merge and no pull request: Done.
  assert.equal(col("done", false, "closed"), "done");
  assert.equal(col("stopped", false, null), "done");
});

function watch(overrides: Partial<PullRequestWatchView> & { taskId: string; status: PullRequestWatchStatus }): PullRequestWatchView {
  return {
    watchId: `w-${overrides.taskId}`,
    workspacePath: "/p/a",
    workspaceKey: "/p/a",
    repository: { host: "github.com", owner: "o", repo: "r" },
    number: 12,
    url: "https://github.com/o/r/pull/12",
    title: "PR",
    headRefName: "feature",
    baseRefName: "main",
    reactions: { ci: true, review: true, conflict: true },
    autoMerge: { enabled: false, method: "squash" },
    signals: {
      ci: { attempts: 0, sentSignatures: [], exhausted: false },
      conflict: { attempts: 0, sentSignatures: [], exhausted: false },
      review: { attempts: 0, sentSignatures: [], exhausted: false },
    },
    reviewCursor: 0,
    createdAt: NOW - DAY,
    updatedAt: NOW - DAY,
    facts: null,
    ownedByThisHost: true,
    leaseHeldElsewhere: false,
    ...overrides,
  } as PullRequestWatchView;
}

test("pull request facts: a paused merged or closed watch keeps its outcome; open means neither", () => {
  const merged = agentBoardPullRequestFacts(
    watch({ taskId: "t", status: "unknown", paused: { reason: "merged", at: NOW } as PullRequestWatchView["paused"] }),
  );
  assert.deepEqual(merged, { status: "unknown", ended: "merged" });
  assert.equal(isAgentBoardPullRequestOpen(merged), false);
  const errored = agentBoardPullRequestFacts(
    watch({ taskId: "t", status: "unknown", paused: { reason: "error", message: "x", at: NOW } as PullRequestWatchView["paused"] }),
  );
  assert.deepEqual(errored, { status: "unknown" });
  assert.equal(isAgentBoardPullRequestOpen(errored), true);
  assert.equal(isAgentBoardPullRequestOpen({ status: "closed" }), false);
  assert.equal(isAgentBoardPullRequestOpen(null), false);
});

function session(overrides: Partial<SessionSummary> & { sessionId: string }): SessionSummary {
  return {
    workspaceId: "w",
    title: overrides.sessionId,
    phase: "completedSuccess",
    sessionEnded: true,
    hasBackgroundWork: false,
    lastActivityAt: NOW - 60_000,
    createdAt: NOW - 3_600_000,
    ...overrides,
  };
}

const listed = (extra: Partial<AgentManagerTaskFacts> = {}): AgentManagerTaskFacts => ({
  listed: true,
  archived: false,
  ...extra,
});

test("inclusion: 7 days on the board; an open watched pull request is kept regardless of age", () => {
  const sessions = [
    session({ sessionId: "recent", lastActivityAt: NOW - 3 * DAY }),
    session({ sessionId: "old", lastActivityAt: NOW - 8 * DAY }),
    session({ sessionId: "old-pr", lastActivityAt: NOW - 30 * DAY }),
    session({ sessionId: "old-merged", lastActivityAt: NOW - 30 * DAY }),
  ];
  const open = new Set(["old-pr"]);
  const groups = buildAgentManagerGroups({
    projects: [{ workspacePath: "/p/a", label: "A", isNoProject: false }],
    indexes: [{ workspacePath: "/p/a", sessions }],
    lookupTask: () => listed(),
    now: NOW,
    recentMs: AGENT_BOARD_RECENT_MS,
    keepSettled: (scope) => open.has(scope.taskId),
  });
  assert.deepEqual(
    groups[0]!.entries.map((entry) => entry.taskId).sort(),
    ["old-pr", "recent"],
  );
  // The List keeps its 24 hours.
  const list = buildAgentManagerGroups({
    projects: [{ workspacePath: "/p/a", label: "A", isNoProject: false }],
    indexes: [{ workspacePath: "/p/a", sessions }],
    lookupTask: () => listed(),
    now: NOW,
  });
  assert.equal(list.length, 0);
});

function boardFrom(
  sessions: SessionSummary[],
  options: {
    facts?: (taskId: string) => AgentManagerTaskFacts;
    watches?: PullRequestWatchView[];
    remote?: boolean;
  } = {},
): AgentBoardColumn[] {
  const groups = buildAgentManagerGroups({
    projects: [
      {
        workspacePath: "/p/a",
        label: "A",
        isNoProject: false,
        ...(options.remote ? { endpointKey: "rs-1", hostLabel: "devbox" } : {}),
      },
    ],
    indexes: [{ workspacePath: "/p/a", ...(options.remote ? { endpointKey: "rs-1" } : {}), sessions }],
    lookupTask: ({ taskId }) => options.facts?.(taskId) ?? listed(),
    now: NOW,
    recentMs: AGENT_BOARD_RECENT_MS,
  });
  const byTask = new Map((options.watches ?? []).map((view) => [view.taskId, view]));
  return buildAgentBoard({
    groups,
    lookupPullRequest: (entry) => byTask.get(entry.taskId) ?? null,
    lookupAttempt: (entry) =>
      entry.taskId === "att" ? { setId: "s1", setTitle: "Fix login", index: 2, count: 3 } : null,
  });
}

const keysOf = (column: AgentBoardColumn | undefined) => column?.cards.map((card) => card.entry.taskId) ?? [];

test("board: all seven columns in order; entries placed from sessions, completion and watches", () => {
  const columns = boardFrom(
    [
      session({ sessionId: "run", phase: "running", sessionEnded: false }),
      session({ sessionId: "bg", hasBackgroundWork: true }),
      session({
        sessionId: "ask",
        phase: "running",
        pendingInteraction: { interactionId: "i1", kind: "permission", createdAt: NOW - 5_000 } as SessionSummary["pendingInteraction"],
      }),
      session({ sessionId: "err", phase: "error" }),
      session({ sessionId: "ci" }),
      session({ sessionId: "ready" }),
      session({ sessionId: "review" }),
      session({ sessionId: "merged" }),
      session({ sessionId: "marked" }),
      session({ sessionId: "plain" }),
      session({ sessionId: "att", phase: "running", sessionEnded: false }),
    ],
    {
      facts: (taskId) => listed(taskId === "marked" ? { completedAt: NOW - 1000 } : {}),
      watches: [
        watch({ taskId: "ci", status: "ci-failing" }),
        watch({ taskId: "ready", status: "mergeable" }),
        watch({ taskId: "review", status: "checks-pending" }),
        watch({ taskId: "merged", status: "merged" }),
        watch({ taskId: "marked", status: "ci-failing" }),
      ],
    },
  );
  assert.deepEqual(columns.map((column) => column.id), [...AGENT_BOARD_COLUMNS]);
  const byId = Object.fromEntries(columns.map((column) => [column.id, keysOf(column).sort()]));
  assert.deepEqual(byId, {
    working: ["att", "bg", "run"],
    needsYou: ["ask"],
    failed: ["err"],
    review: ["review"],
    changes: ["ci"],
    ready: ["ready"],
    done: ["marked", "merged", "plain"],
  });
  const attempt = columns[0]!.cards.find((card) => card.entry.taskId === "att")!;
  assert.deepEqual(attempt.attempt, { setId: "s1", setTitle: "Fix login", index: 2, count: 3 });
});

test("board: remote tasks never read a watch", () => {
  const columns = boardFrom([session({ sessionId: "ci" })], {
    remote: true,
    watches: [watch({ taskId: "ci", status: "ci-failing" })],
  });
  assert.deepEqual(keysOf(columns.find((column) => column.id === "done")), ["ci"]);
  assert.equal(columns.find((column) => column.id === "done")!.cards[0]!.pullRequest, null);
});

test("board ordering: approvals before questions, oldest request first; elsewhere most recent first", () => {
  const pending = (kind: "permission" | "userInput") =>
    ({ interactionId: `i-${kind}`, kind, createdAt: NOW }) as SessionSummary["pendingInteraction"];
  const columns = boardFrom([
    session({ sessionId: "q-old", phase: "running", pendingInteraction: pending("userInput"), lastActivityAt: NOW - 90_000 }),
    session({ sessionId: "a-new", phase: "running", pendingInteraction: pending("permission"), lastActivityAt: NOW - 10_000 }),
    session({ sessionId: "a-old", phase: "running", pendingInteraction: pending("permission"), lastActivityAt: NOW - 50_000 }),
    session({ sessionId: "d-old", lastActivityAt: NOW - 5 * DAY }),
    session({ sessionId: "d-new", lastActivityAt: NOW - DAY }),
  ]);
  assert.deepEqual(keysOf(columns[1]), ["a-old", "a-new", "q-old"]);
  assert.deepEqual(keysOf(columns[6]), ["d-new", "d-old"]);
});

test("signature: changes with visible facts, not with the clock", () => {
  const first = boardFrom([session({ sessionId: "t" })])[6]!.cards[0]!;
  const again = boardFrom([session({ sessionId: "t" })])[6]!.cards[0]!;
  assert.equal(first.signature, again.signature);
  const renamed = boardFrom([session({ sessionId: "t", title: "Renamed" })])[6]!.cards[0]!;
  assert.notEqual(first.signature, renamed.signature);
  const withPr = boardFrom([session({ sessionId: "t" })], { watches: [watch({ taskId: "t", status: "checks-pending" })] })[3]!
    .cards[0]!;
  const prChanged = boardFrom([session({ sessionId: "t" })], { watches: [watch({ taskId: "t", status: "approved" })] })[3]!
    .cards[0]!;
  assert.notEqual(withPr.signature, prChanged.signature);
});

test("scope filters: by project (identity + endpoint) and by host", () => {
  const groups = buildAgentManagerGroups({
    projects: [
      { workspacePath: "/p/a", label: "A", isNoProject: false },
      { workspacePath: "/p/a", endpointKey: "rs-1", hostLabel: "devbox", label: "A", isNoProject: false },
    ],
    indexes: [
      { workspacePath: "/p/a", sessions: [session({ sessionId: "local" })] },
      { workspacePath: "/p/a", endpointKey: "rs-1", sessions: [session({ sessionId: "remote" })] },
    ],
    lookupTask: () => listed(),
    now: NOW,
  });
  assert.equal(groups.length, 2);
  const options = agentManagerScopeOptions(groups, "This Mac");
  assert.deepEqual(options.hosts, [
    { key: AGENT_MANAGER_LOCAL_HOST, label: "This Mac" },
    { key: "rs-1", label: "devbox" },
  ]);
  assert.deepEqual(options.projects.map((option) => option.label), ["A", "A (devbox)"]);
  const remoteOnly = filterAgentManagerGroupsByScope(groups, { projectKey: null, hostKey: "rs-1" });
  assert.deepEqual(remoteOnly.flatMap((group) => group.entries.map((entry) => entry.taskId)), ["remote"]);
  const localProject = filterAgentManagerGroupsByScope(groups, { projectKey: groups[0]!.key, hostKey: null });
  assert.deepEqual(localProject.flatMap((group) => group.entries.map((entry) => entry.taskId)), ["local"]);
  assert.equal(filterAgentManagerGroupsByScope(groups, { projectKey: groups[0]!.key, hostKey: "rs-1" }).length, 0);
  assert.equal(filterAgentManagerGroupsByScope(groups, { projectKey: null, hostKey: null }).length, 2);
});

test("keyboard: up/down in a column, left/right to the nearest non-empty column, home/end", () => {
  const columns = boardFrom([
    session({ sessionId: "w1", phase: "running", lastActivityAt: NOW - 1_000 }),
    session({ sessionId: "w2", phase: "running", lastActivityAt: NOW - 2_000 }),
    session({ sessionId: "w3", phase: "running", lastActivityAt: NOW - 3_000 }),
    session({ sessionId: "f1", phase: "error", lastActivityAt: NOW - 1_000 }),
    session({ sessionId: "d1", lastActivityAt: NOW - 1_000 }),
    session({ sessionId: "d2", lastActivityAt: NOW - 2_000 }),
  ]);
  const key = (taskId: string) => columns.flatMap((column) => column.cards).find((card) => card.entry.taskId === taskId)!.entry.key;
  const id = (entryKey: string | null) => columns.flatMap((column) => column.cards).find((card) => card.entry.key === entryKey)?.entry.taskId;
  assert.equal(id(moveAgentBoardSelection(columns, null, "down")), "w1");
  assert.equal(id(moveAgentBoardSelection(columns, key("w1"), "down")), "w2");
  assert.equal(id(moveAgentBoardSelection(columns, key("w3"), "down")), "w3");
  assert.equal(id(moveAgentBoardSelection(columns, key("w1"), "up")), "w1");
  assert.equal(id(moveAgentBoardSelection(columns, key("w2"), "end")), "w3");
  assert.equal(id(moveAgentBoardSelection(columns, key("w3"), "home")), "w1");
  // Needs you is empty and skipped; the row is clamped to the shorter column.
  assert.equal(id(moveAgentBoardSelection(columns, key("w3"), "right")), "f1");
  // Review, Changes and Ready are empty; Done is next.
  assert.equal(id(moveAgentBoardSelection(columns, key("f1"), "right")), "d1");
  assert.equal(id(moveAgentBoardSelection(columns, key("d2"), "left")), "f1");
  assert.equal(id(moveAgentBoardSelection(columns, key("w2"), "left")), "w2");
  assert.equal(id(moveAgentBoardSelection(columns, key("d1"), "right")), "d1");
  assert.equal(id(moveAgentBoardSelection(columns, "missing", "down")), "w1");
  assert.equal(moveAgentBoardSelection(boardFrom([]), null, "down"), null);
});

test("drag: only settled, not completed cards in Failed and the pull request columns, only onto Done", () => {
  const columns = boardFrom(
    [
      session({ sessionId: "run", phase: "running" }),
      session({ sessionId: "err", phase: "error" }),
      session({ sessionId: "ci" }),
      session({ sessionId: "ready" }),
      session({ sessionId: "review" }),
      session({ sessionId: "plain" }),
    ],
    {
      watches: [
        watch({ taskId: "ci", status: "ci-failing" }),
        watch({ taskId: "ready", status: "mergeable" }),
        watch({ taskId: "review", status: "review-pending" }),
      ],
    },
  );
  const cards = columns.flatMap((column) => column.cards);
  const draggable = cards.filter((card) => isAgentBoardCardDraggable(card)).map((card) => card.entry.taskId).sort();
  assert.deepEqual(draggable, ["ci", "err", "ready", "review"]);
  const ci = cards.find((card) => card.entry.taskId === "ci")!;
  for (const target of AGENT_BOARD_COLUMNS) {
    assert.equal(canDropAgentBoardCard(ci, target), target === "done", target);
  }
  const plain = cards.find((card) => card.entry.taskId === "plain")!;
  assert.equal(canDropAgentBoardCard(plain, "done"), false);
  const run = cards.find((card) => card.entry.taskId === "run")!;
  assert.equal(canDropAgentBoardCard(run, "done"), false);
  // An already completed card is in Done and not draggable.
  const completed = boardFrom([session({ sessionId: "c", phase: "error" })], {
    facts: () => listed({ completedAt: NOW }),
  })[6]!.cards[0]!;
  assert.equal(isAgentBoardCardDraggable(completed), false);
});

test("layout preference: parse, read and write tolerate missing or failing storage", () => {
  assert.equal(parseAgentManagerLayout("board"), "board");
  assert.equal(parseAgentManagerLayout("list"), "list");
  assert.equal(parseAgentManagerLayout("grid"), "list");
  assert.equal(parseAgentManagerLayout(null), "list");
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  };
  assert.equal(readAgentManagerLayout(storage), "list");
  writeAgentManagerLayout(storage, "board");
  assert.equal(store.get(AGENT_MANAGER_LAYOUT_STORAGE_KEY), "board");
  assert.equal(readAgentManagerLayout(storage), "board");
  const failing = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("denied");
    },
  };
  assert.equal(readAgentManagerLayout(failing), "list");
  assert.doesNotThrow(() => writeAgentManagerLayout(failing, "board"));
  assert.equal(readAgentManagerLayout(null), "list");
});

test("labels: column names with counts; a card reads status, project, pull request, attempt and column", () => {
  assert.equal(agentBoardColumnLabel(format, "changes", 1), "Changes requested / CI failing, 1 task");
  assert.equal(agentBoardColumnLabel(format, "done", 3), "Done, 3 tasks");
  const columns = boardFrom([session({ sessionId: "att", title: "Fix login" })], {
    watches: [watch({ taskId: "att", status: "mergeable", number: 42, facts: {} as PullRequestWatchView["facts"] })],
  });
  const card = columns.find((column) => column.id === "ready")!.cards[0]!;
  const label = agentBoardCardLabel(format, card, NOW);
  assert.match(label, /^att|Fix login/);
  assert.match(label, /Done/); // entry status
  assert.match(label, /, A,/);
  assert.match(label, /Pull request #42: Ready to merge/);
  assert.match(label, /Attempt 2 of 3 · Fix login/);
  assert.match(label, /in Ready to merge$/);
  const remote = boardFrom([session({ sessionId: "r", phase: "error" })], { remote: true })[2]!.cards[0]!;
  assert.match(agentBoardCardLabel(format, remote, NOW), /A, Remote/);
  for (const column of AGENT_BOARD_COLUMNS) {
    assert.notEqual(format(`agentManager.board.column.${column}`), `agentManager.board.column.${column}`);
  }
});

test("performance: 200 tasks are grouped, placed and labelled well within a frame budget", () => {
  const sessions: SessionSummary[] = [];
  const watches: PullRequestWatchView[] = [];
  const phases: SessionSummary["phase"][] = ["running", "completedSuccess", "error", "completedInterrupted"];
  const prStatuses: PullRequestWatchStatus[] = ["ci-failing", "mergeable", "checks-pending", "merged"];
  for (let index = 0; index < 200; index += 1) {
    const sessionId = `t${index}`;
    sessions.push(session({ sessionId, phase: phases[index % phases.length]!, lastActivityAt: NOW - index * 60_000 }));
    if (index % 3 === 0) watches.push(watch({ taskId: sessionId, status: prStatuses[index % prStatuses.length]! }));
  }
  const started = performance.now();
  let columns: AgentBoardColumn[] = [];
  for (let round = 0; round < 10; round += 1) {
    columns = boardFrom(sessions, { watches });
    for (const column of columns) for (const card of column.cards) agentBoardCardLabel(format, card, NOW);
  }
  const perRound = (performance.now() - started) / 10;
  assert.equal(columns.reduce((sum, column) => sum + column.cards.length, 0), 200);
  assert.ok(perRound < 16, `building a 200-task board took ${perRound.toFixed(1)} ms`);
});

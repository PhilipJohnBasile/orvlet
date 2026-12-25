// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/backgroundTasksModel.test.ts
// specs/background-tasks.md: aggregation of the task's background work into pane rows.
import assert from "node:assert/strict";
import test from "node:test";
import type { EnvironmentRunSnapshot } from "@orvlet/shared";
import type { BackgroundWorkSummary, WorkflowRunState } from "@orvlet/shared/orvlet-protocol-v4";
import {
  backgroundAgentElapsedMs,
  backgroundTaskElapsedMs,
  buildBackgroundTasksModel,
  formatBackgroundTaskElapsed,
  formatBackgroundTaskTokens,
  rememberBackgroundCommands,
  RETAINED_BACKGROUND_COMMAND_LIMIT,
  tailOutputLines,
  type BuildBackgroundTasksModelInput,
} from "../src/app-shell/backgroundTasksModel.js";
import { readBackgroundCommandLaunch } from "../src/ToolCallBlocks/renderers/execute.js";
import enUS from "../src/i18n/locales/en-US.js";

function work(partial: Partial<BackgroundWorkSummary> & Pick<BackgroundWorkSummary, "workId">): BackgroundWorkSummary {
  return {
    kind: "bash",
    title: partial.workId,
    status: "running",
    startedAt: 1_000,
    anchorRowId: null,
    ...partial,
  };
}

function input(partial: Partial<BuildBackgroundTasksModelInput>): BuildBackgroundTasksModelInput {
  return {
    backgroundWorks: [],
    runningSubagents: [],
    workflowRuns: [],
    retainedCommands: [],
    retainedAgents: [],
    environmentRuns: [],
    pullRequest: null,
    ...partial,
  };
}

function environmentRun(partial: Partial<EnvironmentRunSnapshot> & Pick<EnvironmentRunSnapshot, "runId">): EnvironmentRunSnapshot {
  return {
    kind: "server",
    targetId: "web",
    name: "Web",
    command: "pnpm dev",
    cwd: "/w",
    workspaceKey: "/w",
    workspacePath: "/w",
    status: "running",
    exitCode: null,
    startedAt: 2_000,
    ...partial,
  };
}

test("no work gives an empty model", () => {
  const model = buildBackgroundTasksModel(input({}));
  assert.deepEqual(model, { running: [], finished: [] });
});

test("environment rows retain task and remote attribution for explicit Restart", () => {
  const actionOwner = { workspacePath: "/w", workspaceIdentity: "remote-project", remoteSessionId: "route-a",
    taskId: "task-a", turnId: "turn-a", turnSequence: 3, settled: false };
  const model = buildBackgroundTasksModel(input({ environmentRuns: [environmentRun({ runId: "owned",
    kind: "action", actionOwner, stopOnSettle: true })] }));
  assert.deepEqual(model.running[0]?.environment?.actionOwner, actionOwner);
  assert.notEqual(model.running[0]?.environment?.actionOwner, actionOwner, "projection does not alias the owner record");
});

test("running commands carry their command, stop target and the newest first", () => {
  const model = buildBackgroundTasksModel(
    input({
      backgroundWorks: [
        work({ workId: "a", command: "sleep 120", startedAt: 1_000 }),
        work({ workId: "b", startedAt: 5_000, cancellable: false }),
      ],
    }),
  );
  assert.deepEqual(
    model.running.map((item) => item.key),
    ["command:b", "command:a"],
  );
  const a = model.running.find((item) => item.key === "command:a")!;
  assert.equal(a.command, "sleep 120");
  assert.deepEqual(a.stop, { kind: "work", workId: "a" });
  const b = model.running.find((item) => item.key === "command:b")!;
  assert.equal(b.stop, undefined, "a work that cannot be cancelled has no Stop");
  assert.equal(b.command, undefined, "no command means no Copy command");
});

test("finished works map their status; stopped and failed stay listed", () => {
  const model = buildBackgroundTasksModel(
    input({
      backgroundWorks: [
        work({ workId: "done", status: "resultPending", endedAt: 3_000 }),
        work({ workId: "bad", status: "failed", endedAt: 4_000 }),
        work({ workId: "stopped", status: "cancelled", endedAt: 2_000 }),
      ],
    }),
  );
  assert.equal(model.running.length, 0);
  assert.deepEqual(
    model.finished.map((item) => [item.key, item.status]),
    [
      ["command:bad", "failed"],
      ["command:done", "completed"],
      ["command:stopped", "stopped"],
    ],
  );
  assert.ok(model.finished.every((item) => item.stop === undefined));
});

test("commands dropped from the snapshot stay as ended rows from the pane's memory", () => {
  const retained = rememberBackgroundCommands([], [work({ workId: "gone", command: "make" })]);
  assert.equal(rememberBackgroundCommands(retained, [work({ workId: "gone", command: "make" })]), retained);
  const model = buildBackgroundTasksModel(input({ retainedCommands: retained }));
  assert.equal(model.finished[0]?.status, "ended");
  assert.equal(model.finished[0]?.command, "make");
  const many = Array.from({ length: RETAINED_BACKGROUND_COMMAND_LIMIT + 5 }, (_, index) =>
    work({ workId: `w${index}`, startedAt: index }),
  );
  const limited = rememberBackgroundCommands([], many);
  assert.equal(limited.length, RETAINED_BACKGROUND_COMMAND_LIMIT);
  assert.equal(limited[0]?.workId, `w${RETAINED_BACKGROUND_COMMAND_LIMIT + 4}`);
});

test("agents and workflows use the status panel join and stop through their work id", () => {
  const runs: WorkflowRunState[] = [
    { runId: "run-1", toolCallId: "tc-1", status: "running", nodes: [] } as unknown as WorkflowRunState,
  ];
  const model = buildBackgroundTasksModel(
    input({
      backgroundWorks: [
        work({ workId: "agent-work", kind: "subagent", childSessionId: "child-1", title: "Reviewer" }),
        work({ workId: "run-1", kind: "workflow", title: "Deploy" }),
        work({ workId: "old-run", kind: "workflow", title: "old-run", status: "failed", endedAt: 9 }),
      ],
      runningSubagents: [
        { childSessionId: "child-1", subagentType: "reviewer", title: "Reviewer", status: "running", startedAt: 1_500 },
      ],
      workflowRuns: runs,
    }),
  );
  const agent = model.running.find((item) => item.kind === "agent")!;
  assert.deepEqual(agent.agent, { childSessionId: "child-1", subagentType: "reviewer" });
  assert.deepEqual(agent.stop, { kind: "work", workId: "agent-work" });
  const workflow = model.running.find((item) => item.kind === "workflow")!;
  assert.deepEqual(workflow.workflow, { runId: "run-1", toolCallId: "tc-1", workflowName: "Deploy" });
  assert.deepEqual(workflow.stop, { kind: "work", workId: "run-1" });
  const oldRun = model.finished.find((item) => item.key === "workflow:old-run")!;
  assert.equal(oldRun.title, "", "an unnamed run is titled by the pane");
  assert.equal(oldRun.status, "failed");
});

test("environment runs: running servers can stop and open; finished ones keep the exit code", () => {
  const model = buildBackgroundTasksModel(
    input({
      environmentRuns: [
        environmentRun({ runId: "srv", url: "http://localhost:5173/" }),
        environmentRun({ runId: "act", kind: "action", name: "Test", status: "failed", exitCode: 1, endedAt: 3_000 }),
      ],
    }),
  );
  const server = model.running[0]!;
  assert.deepEqual(server.stop, { kind: "environment", runId: "srv" });
  assert.equal(server.environment?.url, "http://localhost:5173/");
  assert.equal(server.command, "pnpm dev");
  const action = model.finished[0]!;
  assert.equal(action.status, "failed");
  assert.equal(action.environment?.exitCode, 1);
  assert.equal(action.stop, undefined);
});

test("pull request watch is an ongoing row until the pull request is finished", () => {
  const watching = buildBackgroundTasksModel(
    input({ pullRequest: { number: 7, url: "https://example.test/pr/7", label: "Checks pending", finished: false, paused: false } }),
  );
  assert.equal(watching.running[0]?.status, "watching");
  const merged = buildBackgroundTasksModel(
    input({ pullRequest: { number: 7, url: "https://example.test/pr/7", label: "Merged", finished: true, paused: false } }),
  );
  assert.equal(merged.finished[0]?.status, "completed");
});

test("Clear finished hides finished rows only", () => {
  const model = buildBackgroundTasksModel(
    input({
      backgroundWorks: [work({ workId: "run" }), work({ workId: "done", status: "resultPending" })],
      clearedKeys: new Set(["command:done", "command:run"]),
    }),
  );
  assert.equal(model.running.length, 1);
  assert.equal(model.finished.length, 0);
});

test("elapsed time and output tail", () => {
  assert.equal(formatBackgroundTaskElapsed(8_400), "8s");
  assert.equal(formatBackgroundTaskElapsed(65_000), "1m 05s");
  assert.equal(formatBackgroundTaskElapsed(3_780_000), "1h 03m");
  const running = buildBackgroundTasksModel(input({ backgroundWorks: [work({ workId: "a", startedAt: 1_000 })] }))
    .running[0]!;
  assert.equal(backgroundTaskElapsedMs(running, 11_000), 10_000);
  const finished = { ...running, status: "completed" as const, endedAt: 4_000 };
  assert.equal(backgroundTaskElapsedMs(finished, 99_000), 3_000);
  assert.equal(backgroundTaskElapsedMs({ ...running, startedAt: undefined }, 5), null);
  assert.equal(tailOutputLines("1\n2\n3\n4\n", 2), "3\n4");
});

test("a Bash card recognizes its background launch", () => {
  assert.deepEqual(
    readBackgroundCommandLaunch({ command: "sleep 5", run_in_background: true }, "Command running in background with ID: bg_12. You will be notified."),
    { workId: "bg_12" },
  );
  assert.deepEqual(readBackgroundCommandLaunch({ command: "sleep 5", run_in_background: true }, null), {});
  assert.equal(readBackgroundCommandLaunch({ command: "ls" }, "file.txt"), null);
});

test("a monitor is its own task, listed running then finished", () => {
  const running = buildBackgroundTasksModel(
    input({ backgroundWorks: [work({ workId: "monitor_1", kind: "monitor", title: "Monitor pnpm dev" })] }),
  );
  assert.equal(running.running[0]!.kind, "monitor");
  assert.equal(running.running[0]!.stop, undefined, "stopping the command ends the monitor");
  const done = buildBackgroundTasksModel(
    input({
      backgroundWorks: [
        work({ workId: "monitor_1", kind: "monitor", title: "Monitor pnpm dev", status: "resultPending", endedAt: 4_000 }),
      ],
    }),
  );
  assert.equal(done.finished[0]!.kind, "monitor");
  assert.equal(done.finished[0]!.status, "ended");
  assert.equal(backgroundTaskElapsedMs(done.finished[0]!, 99_999), 3_000);
});

test("an agent shows its own tokens and model once its session reports them", () => {
  const model = buildBackgroundTasksModel(
    input({
      runningSubagents: [
        {
          childSessionId: "child-1",
          subagentType: "explore",
          title: "Survey the repo",
          status: "running",
          startedAt: 1_500,
        },
      ],
      agentUsage: { "child-1": { tokens: 12_345, model: "qwen3-8b" } },
    }),
  );
  const agent = model.running.find((item) => item.kind === "agent")!;
  assert.equal(agent.tokens, 12_345);
  assert.equal(agent.model, "qwen3-8b");
  const unknown = buildBackgroundTasksModel(
    input({
      runningSubagents: [
        { childSessionId: "child-2", subagentType: "explore", title: "x", status: "running", startedAt: 1 },
      ],
    }),
  );
  assert.equal(unknown.running[0]!.tokens, undefined, "unknown usage is absent, not zero");
});

test("a workflow expands into phases and per-agent rows with model, tokens and time", () => {
  const run: WorkflowRunState = {
    runId: "run-9",
    toolCallId: "tc-9",
    status: "running",
    usage: { spentTokens: 4_200, nodesUsed: 3 },
    actors: [
      { siteId: "review", ordinal: 0, name: "Reviewer A", sessionId: "ses-a", status: "running" },
      { siteId: "review", ordinal: 1, name: "Reviewer B", status: "completed" },
    ],
    nodes: [
      {
        siteId: "review",
        ordinal: 0,
        kind: "ask",
        phase: "executing",
        actorSiteId: "review",
        actorOrdinal: 0,
        phaseName: "Review",
        startedAt: 10_000,
        tokens: 1_500,
        toolCalls: 4,
        lastTool: { name: "Read", target: "a.ts" },
      },
      {
        siteId: "review",
        ordinal: 1,
        kind: "ask",
        phase: "settled",
        outcome: "ok",
        actorSiteId: "review",
        actorOrdinal: 1,
        phaseName: "Plan",
        startedAt: 5_000,
        endedAt: 8_000,
        tokens: 2_700,
      },
      { siteId: "world", ordinal: 0, kind: "world-read", phase: "settled", outcome: "ok" },
    ],
    phaseNames: ["Plan", "Review", "Ship"],
    phases: [
      { name: "Plan", rounds: 1 },
      { name: "Review", rounds: 2 },
    ],
    currentPhase: "Review",
    subagentModel: "local/qwen3-8b",
    lastEventSequence: 9,
  };
  const model = buildBackgroundTasksModel(
    input({
      backgroundWorks: [work({ workId: "run-9", kind: "workflow", title: "Review flow" })],
      workflowRuns: [run],
      sessionModel: "local/main",
    }),
  );
  const workflow = model.running.find((item) => item.kind === "workflow")!;
  assert.equal(workflow.tokens, 4_200);
  assert.deepEqual(workflow.phases, [
    { name: "Plan", state: "done", rounds: 1 },
    { name: "Review", state: "current", rounds: 2 },
    { name: "Ship", state: "upcoming" },
  ]);
  assert.equal(workflow.agents?.length, 2, "world reads are not agents");
  const [running, settled] = workflow.agents!;
  assert.deepEqual(
    { name: running!.name, status: running!.status, model: running!.model, tokens: running!.tokens, tools: running!.toolCalls, last: running!.lastTool, session: running!.sessionId },
    { name: "Reviewer A", status: "running", model: "local/qwen3-8b", tokens: 1_500, tools: 4, last: "Read a.ts", session: "ses-a" },
  );
  assert.equal(backgroundAgentElapsedMs(running!, 15_000), 5_000);
  assert.equal(settled!.status, "completed");
  assert.equal(backgroundAgentElapsedMs(settled!, 99_000), 3_000);

  // A finished run keeps its breakdown, and a run that names no model uses the task's model.
  const finished = buildBackgroundTasksModel(
    input({
      backgroundWorks: [work({ workId: "run-9", kind: "workflow", title: "Review flow", status: "resultPending", endedAt: 20_000 })],
      workflowRuns: [{ ...run, status: "completed" }],
    }),
  );
  const done = finished.finished.find((item) => item.kind === "workflow")!;
  assert.equal(done.phases?.find((phase) => phase.name === "Review")?.state, "done");
  const inherited = buildBackgroundTasksModel(
    input({
      backgroundWorks: [work({ workId: "run-9", kind: "workflow", title: "Review flow" })],
      workflowRuns: [{ ...run, subagentModel: undefined }],
      sessionModel: "local/main",
    }),
  );
  assert.equal(inherited.running[0]!.agents![0]!.model, "local/main");
});

test("token counts read compactly", () => {
  assert.equal(formatBackgroundTaskTokens(0), "0 tokens");
  assert.equal(formatBackgroundTaskTokens(842), "842 tokens");
  assert.equal(formatBackgroundTaskTokens(1_234), "1.2k tokens");
  assert.equal(formatBackgroundTaskTokens(12_345), "12k tokens");
  assert.equal(formatBackgroundTaskTokens(2_500_000), "2.5M tokens");
});

test("every Background tasks string is English and present", () => {
  const ids = [
    "backgroundTasks.empty.title",
    "backgroundTasks.status.running",
    "backgroundTasks.status.timed_out",
    "backgroundTasks.status.spawn_error",
    "backgroundTasks.status.ended",
    "backgroundTasks.kind.server",
    "backgroundTasks.kind.monitor",
    "backgroundTasks.phase.current",
    "backgroundTasks.agent.toolCalls",
    "backgroundTasks.model",
    "backgroundTasks.kind.pull-request",
    "sidePane.region.moveToTop",
    "sidePane.region.moveToBottom",
    "chat.composer.backgroundWorks.countMany",
  ];
  for (const id of ids) assert.ok(enUS[id], id);
  assert.equal(enUS["backgroundTasks.empty.title"], "Background tasks appear here");
});

test("a running agent's tokens follow its session while it runs (row 1581)", () => {
  const running = {
    childSessionId: "child-live",
    subagentType: "general-purpose",
    title: "Long helper",
    status: "running" as const,
    startedAt: 1_000,
  };
  const first = buildBackgroundTasksModel(input({ runningSubagents: [running], agentUsage: { "child-live": { tokens: 15 } } }));
  const second = buildBackgroundTasksModel(input({ runningSubagents: [running], agentUsage: { "child-live": { tokens: 30 } } }));
  assert.equal(first.running[0]!.status, "running");
  assert.equal(first.running[0]!.tokens, 15);
  assert.equal(second.running[0]!.tokens, 30, "each completed model request of the agent adds to the row");
  const none = buildBackgroundTasksModel(input({ runningSubagents: [running], agentUsage: { "child-live": { tokens: 0 } } }));
  assert.equal(none.running[0]!.tokens, undefined, "no completed request yet: no figure rather than zero");
});

test("nested subagents are rows under their parent with the model and effort of each agent (row 1838)", () => {
  const model = buildBackgroundTasksModel(
    input({
      runningSubagents: [
        { childSessionId: "sess_a", subagentType: "general-purpose", title: "Plan the migration", status: "running", startedAt: 5_000 },
        { childSessionId: "sess_other", subagentType: "Explore", title: "Search the repo", status: "running", startedAt: 9_000 },
      ] as never,
      agentUsage: {
        sess_a: {
          tokens: 1200,
          model: "fixture/big",
          effort: "high",
          children: [{ childSessionId: "sess_b", subagentType: "general-purpose", title: "Write the script", startedAt: 6_000 }],
        },
        sess_b: {
          tokens: 300,
          model: "fixture/small",
          effort: "low",
          children: [{ childSessionId: "sess_c", subagentType: "Explore", title: "Read the schema", startedAt: 7_000 }],
        },
        sess_c: { tokens: 50, model: "fixture/small" },
        sess_other: { tokens: 10, model: "fixture/small" },
      },
    }),
  );
  assert.deepEqual(
    model.running.map((item) => [item.title, item.depth ?? 0, item.parentKey, item.model, item.effort]),
    [
      ["Search the repo", 0, undefined, "fixture/small", undefined],
      ["Plan the migration", 0, undefined, "fixture/big", "high"],
      ["Write the script", 1, "agent:sess_a", "fixture/small", "low"],
      ["Read the schema", 2, "agent:sess_b", "fixture/small", undefined],
    ],
    "children follow their parent, in tree order, with each agent's model and effort",
  );
  // An agent that is already a row of its own is not repeated under another.
  const repeated = buildBackgroundTasksModel(
    input({
      runningSubagents: [
        { childSessionId: "sess_a", subagentType: "general-purpose", title: "A", status: "running", startedAt: 5_000 },
        { childSessionId: "sess_b", subagentType: "general-purpose", title: "B", status: "running", startedAt: 6_000 },
      ] as never,
      agentUsage: { sess_a: { tokens: 1, children: [{ childSessionId: "sess_b", subagentType: "general-purpose", title: "B", startedAt: 6_000 }] } },
    }),
  );
  assert.equal(repeated.running.filter((item) => item.agent?.childSessionId === "sess_b").length, 1);
  assert.equal((enUS as Record<string, string>)["backgroundTasks.effort"], "Effort: {effort}");
});

test("row 2769: filter by title or command text, restart only for actions and dev servers", async () => {
  const { filterBackgroundTaskItems, backgroundTaskRestartable } = await import("@/app-shell/backgroundTasksModel.js");
  const base = { status: "completed" as const };
  const items = [
    { key: "a", kind: "command" as const, title: "Build docs", command: "pnpm docs:build", ...base },
    {
      key: "b",
      kind: "environment" as const,
      title: "web",
      command: "vite",
      ...base,
      environment: { runId: "r", runKind: "server" as const, targetId: "web", cwd: "/w" },
    },
  ];
  assert.deepEqual(filterBackgroundTaskItems(items, "docs").map((i) => i.key), ["a"]);
  assert.deepEqual(filterBackgroundTaskItems(items, "VITE").map((i) => i.key), ["b"]);
  assert.equal(filterBackgroundTaskItems(items, "").length, 2);
  assert.equal(backgroundTaskRestartable(items[0]!), false);
  assert.equal(backgroundTaskRestartable(items[1]!), true);
});

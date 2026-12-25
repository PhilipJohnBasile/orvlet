// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// specs/auto-commit.md, "Plan steps": the Host observes a running local turn's TodoWrite events with
// NO task view or subscriber attached, and the step is committed exactly once. Run with:
// pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/planStepCommitHost.row2026.test.ts
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { createAutoCommitStore } from "../src/git/autoCommitService.js";
import { bindPlanStepsToTaskIndex } from "../src/git/planStepBinding.js";
import { createPlanStepCommitEngine } from "../src/git/planStepCommitService.js";
import { testCheckSandbox } from "./fixtures/checkSandbox.js";
import { commitFiles, git, initRepo, log, makeTempDir, useFixtureGitEnvironment, writeRepoFile } from "./fixtures/gitRepoFixture.js";

type Syncer = Parameters<typeof bindPlanStepsToTaskIndex>[0];
type Agent = Parameters<typeof bindPlanStepsToTaskIndex>[1];

test("a running turn's TodoWrite events commit the step once, with no task view attached", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-plan-host-");
  try {
    const repo = await initRepo(join(temp.path, "repo"));
    await commitFiles(repo, "feat: initial", { "a.ts": "1\n" });
    const store = createAutoCommitStore(join(temp.path, "auto-commit.json"));
    const workspace = { workspacePath: repo };
    await store.setSettings(workspace, { enabled: false, commitPlanSteps: true });
    const engine = createPlanStepCommitEngine({ store, sandbox: testCheckSandbox() });

    const started = new Emitter<{ target: { workspacePath: string; sessionId: string } }>();
    const terminal = new Emitter<{ target: { workspacePath: string; sessionId: string }; kind: string }>();
    const sessionEvents = new Emitter<unknown>();
    let subscriptions = 0;
    let disposed = 0;
    const agent = {
      onDynamicSessionEvent: () => (listener: (event: unknown) => void) => {
        subscriptions += 1;
        const subscription = sessionEvents.event(listener);
        return { dispose: () => { disposed += 1; subscription.dispose(); } };
      },
    } as unknown as Agent;
    bindPlanStepsToTaskIndex(
      { onSessionTurnStarted: started.event, onSessionTerminalEvent: terminal.event } as unknown as Syncer,
      agent,
      engine,
      { enabled: async (w) => (await store.get(w)).settings.commitPlanSteps === true },
    );

    const target = { ...workspace, sessionId: "task-1" };
    started.fire({ target });
    started.fire({ target }); // a repeated start observation adds no second listener
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(subscriptions, 1);

    let eventId = 0;
    let previous: Array<{ content: string; status: string }> = [];
    const todoWrite = (todos: Array<{ content: string; status: string }>) => {
      const rows = todos.map((todo) => ({ ...todo, priority: "medium" }));
      sessionEvents.fire({
        type: "session.event",
        event: {
          type: "tool.updated",
          eventId: `e${(eventId += 1)}`,
          sessionId: "task-1",
          timestamp: Date.now(),
          payload: { toolCallId: `c${eventId}`, kind: "result", result: { success: true, content: JSON.stringify({ oldTodos: previous, todos: rows }) } },
        },
      });
      previous = rows;
    };
    todoWrite([{ content: "Add the feature", status: "in_progress" }]);
    await engine.idle(workspace);
    await writeRepoFile(repo, "b.ts", "new\n");
    todoWrite([{ content: "Add the feature", status: "completed" }]);
    todoWrite([{ content: "Add the feature", status: "completed" }]); // a duplicate delivery
    await engine.idle(workspace);

    const recent = (await store.get(workspace)).recent;
    assert.equal(recent.length, 1, JSON.stringify(recent));
    assert.equal(recent[0]?.status, "committed", recent[0]?.message);
    assert.equal(recent[0]?.message, "feat: add the feature");
    assert.deepEqual(await log(repo), ["feat: add the feature", "feat: initial"]);
    assert.equal(await git(repo, "status", "--porcelain=v1"), "");

    terminal.fire({ target, kind: "turn.completed" });
    assert.equal(disposed, 1, "the listener ends with the turn");
    // Remote identities and projects with the setting off are not observed.
    started.fire({ target: { workspacePath: repo, sessionId: "r", workspaceIdentity: "ssh://h/r" } as never });
    await store.setSettings(workspace, { enabled: false });
    started.fire({ target: { workspacePath: repo, sessionId: "off" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(subscriptions, 1);
  } finally {
    restore();
    await temp.cleanup();
  }
});

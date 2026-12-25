// Task annotations in the Host task index (specs/session-chapters.md, specs/suggested-tasks.md):
// pins and suggestions per workspace key and task, limits, idempotent tool calls, close transitions,
// delete cleanup and the Host handlers' change notifications.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CHAPTER_PIN_LIMIT, SUGGESTED_TASK_OPEN_LIMIT } from "@orvlet/shared";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createSuggestedTaskHostHandlers } from "../src/session/taskAnnotations.js";

const LOCAL = "/work/project";
const REMOTE = "remote:ssh:build-host:/work/project";

async function withRepo(run: (repo: TaskIndexRepo) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-task-annotations-"));
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  try {
    await run(repo);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const local = { workspacePath: LOCAL, taskId: "sess_a" };
const remote = { workspacePath: LOCAL, workspaceIdentity: REMOTE, taskId: "sess_a" };

test("pins are kept per workspace key: a remote identity never sees a same-path local pin", async () => {
  await withRepo(async (repo) => {
    assert.equal(await repo.setChapterPin({ ...local, rowKey: "ent_1", title: "Plan" }), true);
    assert.equal(await repo.setChapterPin({ ...local, rowKey: "ent_1", title: "Plan" }), false);
    assert.equal(await repo.setChapterPin({ ...local, rowKey: "ent_1", title: "Plan v2" }), true);
    assert.deepEqual(
      (await repo.listTaskAnnotations(local)).chapterPins.map((pin) => [pin.rowKey, pin.title]),
      [["ent_1", "Plan v2"]],
    );
    assert.deepEqual((await repo.listTaskAnnotations(remote)).chapterPins, []);
    assert.equal(await repo.setChapterPin({ ...local, rowKey: "ent_1", title: null }), true);
    assert.equal(await repo.setChapterPin({ ...local, rowKey: "ent_1", title: null }), false);
    assert.deepEqual((await repo.listTaskAnnotations(local)).chapterPins, []);
  });
});

test("a task holds at most the pin limit", async () => {
  await withRepo(async (repo) => {
    for (let index = 0; index < CHAPTER_PIN_LIMIT; index++) {
      await repo.setChapterPin({ ...local, rowKey: `row:${index}`, title: `T${index}` });
    }
    await assert.rejects(
      repo.setChapterPin({ ...local, rowKey: "row:extra", title: "One more" }),
      /at most/,
    );
  });
});

test("suggestions are idempotent per tool call, capped while open and close only once", async () => {
  await withRepo(async (repo) => {
    const input = { ...local, toolCallId: "call_1", title: "T", prompt: "P", reason: "R" };
    const first = await repo.addSuggestedTask(input);
    assert.equal(first.created, true);
    assert.match(first.suggestionId, /^sug_/);
    const replay = await repo.addSuggestedTask(input);
    assert.deepEqual(replay, { suggestionId: first.suggestionId, created: false });
    for (let index = 2; index <= SUGGESTED_TASK_OPEN_LIMIT; index++) {
      await repo.addSuggestedTask({ ...input, toolCallId: `call_${index}` });
    }
    await assert.rejects(repo.addSuggestedTask({ ...input, toolCallId: "call_x" }), /open suggestions/);

    const close = (status: "started" | "dismissed", closedBy: "user" | "agent") =>
      repo.closeSuggestedTask({ ...local, suggestionId: first.suggestionId, status, closedBy });
    assert.equal(await close("started", "user"), "closed");
    // A late agent withdrawal cannot undo the user's Start task.
    assert.equal(await close("dismissed", "agent"), "already_closed");
    assert.equal(
      await repo.closeSuggestedTask({ ...local, suggestionId: "sug_missing", status: "dismissed", closedBy: "user" }),
      "not_found",
    );
    const stored = (await repo.listTaskAnnotations(local)).suggestions.find(
      (entry) => entry.suggestionId === first.suggestionId,
    );
    assert.equal(stored?.status, "started");
    assert.equal(stored?.closedBy, "user");
    // Closing one frees a slot.
    assert.equal((await repo.addSuggestedTask({ ...input, toolCallId: "call_y" })).created, true);
    assert.deepEqual((await repo.listTaskAnnotations(remote)).suggestions, []);
  });
});

test("deleting a task deletes its annotations", async () => {
  await withRepo(async (repo) => {
    await repo.syncTaskMeta({
      meta: {
        taskId: "sess_a",
        traceId: "trace",
        title: "A",
        workspacePath: LOCAL,
        createdAt: 1,
        updatedAt: 2,
        mode: "build",
        provider: "orvlet",
      } as never,
    });
    await repo.setChapterPin({ ...local, rowKey: "ent_1", title: "Plan" });
    await repo.addSuggestedTask({ ...local, toolCallId: "c", title: "T", prompt: "P", reason: "R" });
    await repo.updateTaskState({ ...local, patch: { deleted: true } });
    const annotations = await repo.listTaskAnnotations(local);
    assert.deepEqual(annotations.chapterPins, []);
    assert.deepEqual(annotations.suggestions, []);
  });
});

test("Host handlers store with the runtime's own task and announce only real changes", async () => {
  await withRepo(async (repo) => {
    const events: unknown[] = [];
    const handlers = createSuggestedTaskHostHandlers(() => repo, (event) => events.push(event));
    const workspace = { workspacePath: LOCAL, workspaceIdentity: REMOTE };
    const created = await handlers.suggestTask({
      workspace,
      sessionId: "sess_a",
      toolCallId: "call_1",
      title: "T",
      prompt: "P",
      reason: "R",
    });
    assert.equal(created.ok, true);
    assert.deepEqual(events, [{ workspacePath: LOCAL, workspaceIdentity: REMOTE, taskId: "sess_a" }]);
    // The same tool call again: same id, no second announcement.
    const replay = await handlers.suggestTask({
      workspace,
      sessionId: "sess_a",
      toolCallId: "call_1",
      title: "T",
      prompt: "P",
      reason: "R",
    });
    assert.deepEqual(replay, created);
    assert.equal(events.length, 1);
    const id = created.ok ? created.suggestionId : "";
    assert.deepEqual(
      await handlers.dismissSuggestedTask({ workspace, sessionId: "sess_a", suggestionId: id }),
      { ok: true, status: "dismissed" },
    );
    assert.equal(events.length, 2);
    assert.deepEqual(
      await handlers.dismissSuggestedTask({ workspace, sessionId: "sess_a", suggestionId: id }),
      { ok: true, status: "already_closed" },
    );
    assert.equal(events.length, 2);
    // Stored under the remote identity, not the path.
    assert.equal((await repo.listTaskAnnotations(remote)).suggestions.length, 1);
    assert.equal((await repo.listTaskAnnotations(local)).suggestions.length, 0);
  });
});

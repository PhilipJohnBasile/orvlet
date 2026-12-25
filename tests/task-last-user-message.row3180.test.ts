// Run with: pnpm exec tsx --test tests/task-last-user-message.row3180.test.ts
// Row 3180 (specs/settle-snooze.md): the Host records when the user last wrote to a task, only moving forward,
// surviving a later snapshot sync (agent activity), and listed with the task. Real TaskIndexRepo on a temp sqlite.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskIndexRepo } from "../packages/services/src/session/taskIndexRepo.ts";

const WORKSPACE = "/example/project";
const meta = (updatedAt: number) => ({ taskId: "t1", traceId: "trace-t1", title: "t1", workspacePath: WORKSPACE, createdAt: 1, updatedAt, mode: "build", provider: "orvlet" }) as never;

test("lastUserMessageAt is recorded, monotonic, and untouched by agent updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-user-msg-"));
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  try {
    await repo.syncTaskMeta({ meta: meta(100) });
    const list = async () => (await repo.queryTaskList({ workspaceScopes: [{ workspacePath: WORKSPACE }], kind: "tasks", limit: 10 } as never)).items[0];
    assert.equal((await list())?.lastUserMessageAt, undefined, "a task with no user message has none");
    await repo.noteUserMessage({ workspacePath: WORKSPACE, taskId: "t1", at: 5000 });
    assert.equal((await list())?.lastUserMessageAt, 5000);
    await repo.noteUserMessage({ workspacePath: WORKSPACE, taskId: "t1", at: 3000 });
    assert.equal((await list())?.lastUserMessageAt, 5000, "never moves backward");
    await repo.syncTaskMeta({ meta: meta(9000) });
    const after = await list();
    assert.equal(after?.updatedAt, 9000, "agent activity moves updatedAt");
    assert.equal(after?.lastUserMessageAt, 5000, "but not the user's message time");
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

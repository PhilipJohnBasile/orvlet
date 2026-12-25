// Per-task provider account in the Host task index (specs/provider-account-switcher.md, "Per-task
// account"): one account id per task, workspace key and provider; same-path workspaces never share a
// choice; deleting the task deletes its rows; reopening the index keeps them; the task service
// refuses ids that are not accounts of the provider and announces real changes only.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";

const LOCAL = "/work/project";
const REMOTE = "remote:ssh:build-host:/work/project";
const PROVIDER = "accounts-example";
const WORK = "a-000000000002";
const PERSONAL = "a-000000000001";

const local = { workspacePath: LOCAL, taskId: "sess_a" };
const remote = { workspacePath: LOCAL, workspaceIdentity: REMOTE, taskId: "sess_a" };

async function withDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-task-provider-account-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("one account per task and provider, kept apart per workspace key and across reopening", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "tasks-index.sqlite");
    let repo = new TaskIndexRepo(path);
    try {
      assert.equal(await repo.getTaskProviderAccount({ ...local, providerId: PROVIDER }), null);
      assert.equal(await repo.setTaskProviderAccount({ ...local, providerId: PROVIDER, accountId: WORK }), true);
      assert.equal(await repo.setTaskProviderAccount({ ...local, providerId: PROVIDER, accountId: WORK }), false);
      assert.equal(await repo.getTaskProviderAccount({ ...local, providerId: PROVIDER }), WORK);
      // A remote workspace with the same path and task id never sees the local choice.
      assert.equal(await repo.getTaskProviderAccount({ ...remote, providerId: PROVIDER }), null);
      assert.equal(await repo.setTaskProviderAccount({ ...remote, providerId: PROVIDER, accountId: PERSONAL }), true);
      assert.equal(await repo.getTaskProviderAccount({ ...local, providerId: PROVIDER }), WORK);
      // Another provider of the same task is independent.
      assert.equal(await repo.getTaskProviderAccount({ ...local, providerId: "other" }), null);
    } finally {
      repo.close();
    }
    repo = new TaskIndexRepo(path);
    try {
      assert.equal(await repo.getTaskProviderAccount({ ...local, providerId: PROVIDER }), WORK, "survives reopening");
      assert.equal(await repo.getTaskProviderAccount({ ...remote, providerId: PROVIDER }), PERSONAL);
      assert.equal(await repo.setTaskProviderAccount({ ...local, providerId: PROVIDER, accountId: null }), true);
      assert.equal(await repo.getTaskProviderAccount({ ...local, providerId: PROVIDER }), null);
    } finally {
      repo.close();
    }
  });
});

test("deleting a task deletes its account choices", async () => {
  await withDir(async (dir) => {
    const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
    try {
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
      await repo.setTaskProviderAccount({ ...local, providerId: PROVIDER, accountId: WORK });
      await repo.updateTaskState({ ...local, patch: { deleted: true } });
      assert.equal(await repo.getTaskProviderAccount({ ...local, providerId: PROVIDER }), null);
    } finally {
      repo.close();
    }
  });
});

test("the task service lists names and hints only, refuses unknown ids and announces changes", async () => {
  await withDir(async (dir) => {
    const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
    const fired: unknown[] = [];
    const service = createOrvletTaskServiceAdapter({
      orvletAgentService: { disposeAll() {} } as never,
      taskIndexRepo: repo,
      // No live runtime events here: every other syncer method is a no-op subscription.
      taskIndexSyncer: new Proxy(
        {},
        {
          get: (_target, name) =>
            name === "getWorkspaceEmitter"
              ? () => ({ fire: (event: unknown) => fired.push(event) })
              : () => ({ dispose() {} }),
        },
      ) as never,
      readProviderAccounts: async (providerId) =>
        providerId === PROVIDER
          ? {
              activeId: PERSONAL,
              entries: [
                { id: PERSONAL, name: "Personal", hint: "…1a2b", credentialRef: "provider:secret-ref" } as never,
                { id: WORK, name: "Work", hint: null },
              ],
            }
          : null,
    });
    try {
      const initial = await service.getTaskProviderAccount({ ...local, providerId: PROVIDER });
      assert.deepEqual(initial, {
        providerId: PROVIDER,
        accounts: [
          { id: PERSONAL, name: "Personal", hint: "…1a2b" },
          { id: WORK, name: "Work" },
        ],
        activeAccountId: PERSONAL,
        taskAccountId: null,
      });
      assert.equal(JSON.stringify(initial).includes("provider:"), false, "no credential reference reaches the view");
      const chosen = await service.setTaskProviderAccount({ ...local, providerId: PROVIDER, accountId: WORK });
      assert.equal(chosen.taskAccountId, WORK);
      assert.deepEqual(fired, [{ type: "workspace_task_annotations_changed", ...local }]);
      await service.setTaskProviderAccount({ ...local, providerId: PROVIDER, accountId: WORK });
      assert.equal(fired.length, 1, "an unchanged choice is not announced");
      await assert.rejects(
        service.setTaskProviderAccount({ ...local, providerId: PROVIDER, accountId: "a-00000000ffff" }),
        /Choose one of this provider's accounts/,
      );
      await assert.rejects(
        service.setTaskProviderAccount({ ...local, providerId: PROVIDER, accountId: "not-an-id" }),
        /Choose one of this provider's accounts/,
      );
      await assert.rejects(
        service.setTaskProviderAccount({ ...local, providerId: "other", accountId: WORK }),
        /Choose one of this provider's accounts/,
      );
      assert.equal((await service.setTaskProviderAccount({ ...local, providerId: PROVIDER, accountId: null })).taskAccountId, null);
      assert.equal(fired.length, 2);
    } finally {
      service.disposeAll();
      repo.close();
    }
  });
});

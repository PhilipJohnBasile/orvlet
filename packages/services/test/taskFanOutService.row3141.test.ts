// Row 3141 (specs/task-fan-out-row3141.md): one ordinary task per selected model, managed
// worktrees, the base branch, identity and partial-failure retry without duplicates.
// Run: pnpm exec tsx --test packages/services/test/taskFanOutService.row3141.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TaskFanOutRequest, TaskFanOutResult } from "@orvlet/shared";
import {
  createTaskFanOutService,
  toPromptAttachments,
} from "../src/task-fan-out/taskFanOutService.js";
import { createTaskFanOutStore } from "../src/task-fan-out/taskFanOutStore.js";

function request(overrides: Partial<TaskFanOutRequest> = {}): TaskFanOutRequest {
  return {
    batchId: "batch-1234-abcd",
    workspacePath: "/tmp/project",
    prompt: "Fix the login redirect",
    mode: "build",
    entries: [
      { entryId: "m-opus", modelSelection: { providerId: "anthropic", modelId: "opus" } },
      { entryId: "m-gpt", modelSelection: { providerId: "openai", modelId: "gpt-5" } },
    ],
    ...overrides,
  };
}

function memoryStore() {
  const records = new Map<string, TaskFanOutResult>();
  return {
    records,
    async read(batchId: string) {
      const record = records.get(batchId);
      return record ? structuredClone(record) : null;
    },
    async write(result: TaskFanOutResult) {
      records.set(result.batchId, structuredClone(result));
    },
  };
}

function harness(options: { git?: boolean } = {}) {
  const worktreeCalls: any[] = [];
  const createdTasks: any[] = [];
  const sent: any[] = [];
  const acceptedTasks = new Map<string, any>();
  let worktrees = 0;
  let tasks = 0;
  let sendCount = 0;
  let failCreateTaskAt = 0;
  let failSendAt = 0;
  let unavailableModelId: string | null = null;

  const service = createTaskFanOutService({
    store: memoryStore(),
    git: {
      async repoRoot() {
        if (options.git === false) return null;
        return "/tmp/project";
      },
    },
    worktrees: {
      async create(params) {
        worktreeCalls.push(params);
        worktrees += 1;
        return {
          worktreePath: `/tmp/worktrees/${params.taskId}`,
          branch: `orvlet/${params.taskId}`,
          baseCommit: "abc123",
        } as never;
      },
    },
    tasks: {
      async createTask(params) {
        if (params.reconcileCreationOnly) {
          const found = acceptedTasks.get(params.creationOperationId!);
          if (found) return found;
          throw new Error("Task creation is uncertain: fixture has no exact owner receipt.");
        }
        createdTasks.push(params);
        tasks += 1;
        if (failCreateTaskAt === tasks) throw new Error("createTask failed");
        const created = { taskId: `task-${tasks}`, workspacePath: params.workspacePath } as never;
        acceptedTasks.set(params.creationOperationId!, created);
        return created;
      },
      async sendPrompt(params) {
        sent.push(params);
        sendCount += 1;
        if (failSendAt === sendCount) throw new Error("send failed");
      },
    },
    resolveModel: async (selection) =>
      selection.modelId === unavailableModelId ? undefined : selection,
    now: () => 100,
  });
  return {
    service,
    worktreeCalls,
    createdTasks,
    sent,
    get worktrees() {
      return worktrees;
    },
    get tasks() {
      return tasks;
    },
    failCreateTaskOnce(at: number) {
      failCreateTaskAt = at;
      tasks = 0;
    },
    failSendOnce(at: number) {
      failSendAt = at;
      sendCount = 0;
    },
    clearSendFailure() {
      failSendAt = 0;
      sendCount = 0;
    },
    unavailable(modelId: string) {
      unavailableModelId = modelId;
    },
  };
}

async function projectDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "orvlet-fanout-"));
}

test("starts one managed worktree and one task per model with the frozen prompt and base branch", async () => {
  const dir = await projectDir();
  try {
    const h = harness();
    const result = await h.service.startFanOut(
      request({
        workspacePath: dir,
        baseRef: "main",
        mode: "plan",
        agentProfile: "custom:reviewer",
        permissionProfile: { id: "read-only" },
        toolDenylist: ["Bash"],
        attachments: [{ ref: "/tmp/spec.pdf", fileName: "spec.pdf", mime: "application/pdf", bytes: 10 }],
      }),
    );
    assert.equal(result.status, "started");
    assert.equal(h.worktreeCalls.length, 2);
    assert.equal(h.createdTasks.length, 2);
    assert.equal(h.sent.length, 2);
    assert.deepEqual(
      h.worktreeCalls.map((call) => call.baseRef),
      ["main", "main"],
    );
    assert.ok(h.worktreeCalls.every((call) => call.createdBy === "user"));
    assert.ok(h.worktreeCalls.every((call) => call.copyIncludedFiles === true));
    assert.equal(new Set(h.worktreeCalls.map((call) => call.taskId)).size, 2);
    assert.deepEqual(
      h.createdTasks.map((task) => task.workspacePath),
      h.worktreeCalls.map((call) => `/tmp/worktrees/${call.taskId}`),
    );
    assert.ok(h.createdTasks.every((task) => task.mode === "plan"));
    assert.ok(h.createdTasks.every((task) => task.agentProfile === "custom:reviewer"));
    assert.ok(h.createdTasks.every((task) => task.permissionProfile.id === "read-only"));
    assert.ok(h.sent.every((send) => send.toolDenylist[0] === "Bash"));
    assert.ok(h.createdTasks.every((task) => task.deferPersistenceUntilFirstPrompt !== true && Boolean(task.creationOperationId)));
    assert.deepEqual(
      h.createdTasks.map((task) => task.modelSelection.modelId),
      ["opus", "gpt-5"],
    );
    assert.ok(h.sent.every((send) => send.content === "Fix the login redirect"));
    assert.deepEqual(
      h.sent.map((send) => send.traceId),
      result.entries.map((entry) => `fanout:${result.batchId}:${entry.entryId}`),
    );
    assert.equal(h.sent[0].attachments[0].kind, "pdf");
    assert.equal(h.sent[0].attachments[0].localPath, "/tmp/spec.pdf");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a retry reuses created entries and never creates a second worktree or task", async () => {
  const dir = await projectDir();
  try {
    const h = harness();
    h.failSendOnce(2);
    const first = await h.service.startFanOut(request({ workspacePath: dir }));
    assert.equal(first.status, "partial");
    assert.equal(first.entries[0]?.status, "created");
    assert.equal(first.entries[1]?.status, "failed");
    const createdTaskId = first.entries[1]?.taskId;
    const worktreePath = first.entries[1]?.worktreePath;
    assert.ok(createdTaskId);
    assert.ok(worktreePath);

    h.clearSendFailure();
    const second = await h.service.startFanOut(request({ workspacePath: dir }));
    assert.equal(second.status, "started");
    assert.equal(second.entries[0]?.taskId, first.entries[0]?.taskId);
    assert.equal(second.entries[1]?.taskId, createdTaskId);
    assert.equal(h.worktrees, 2, "no second worktree for an already created entry");
    assert.equal(h.tasks, 2, "no second task for an already created entry");
    assert.equal(h.sent.length, 3, "only the failed entry's prompt is retried");
    assert.equal(h.sent[2]?.taskId, createdTaskId);
    assert.equal(h.sent[2]?.traceId, `fanout:${first.batchId}:${first.entries[1]?.entryId}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an ambiguous task creation failure keeps its worktree and refuses duplicate creation", async () => {
  const dir = await projectDir();
  try {
    const h = harness();
    h.failCreateTaskOnce(2);
    const first = await h.service.startFanOut(request({ workspacePath: dir }));
    assert.equal(first.status, "partial");
    const failed = first.entries[1];
    assert.equal(failed?.status, "failed");
    assert.ok(failed?.worktreePath);
    assert.equal(h.worktrees, 2);

    const second = await h.service.startFanOut(request({ workspacePath: dir }));
    assert.equal(second.status, "partial");
    assert.equal(h.tasks, 2, "an unacknowledged create must not be repeated");
    assert.match(second.entries[1]!.error!, /uncertain/);
    assert.equal(h.worktrees, 2, "the recorded worktree is reused");
    assert.equal(second.entries[1]?.worktreePath, failed?.worktreePath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("two simultaneous Start presses share one run and create no duplicate worktrees", async () => {
  const dir = await projectDir();
  try {
    const h = harness();
    const [first, second] = await Promise.all([
      h.service.startFanOut(request({ workspacePath: dir })),
      h.service.startFanOut(request({ workspacePath: dir })),
    ]);
    assert.equal(first.status, "started");
    assert.equal(second.status, "started");
    assert.equal(h.worktreeCalls.length, 2);
    assert.equal(h.createdTasks.length, 2);
    assert.equal(h.sent.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a non-Git project starts ordinary tasks in the project under its workspace identity", async () => {
  const dir = await projectDir();
  try {
    const h = harness({ git: false });
    const result = await h.service.startFanOut(
      request({ workspacePath: dir, workspaceIdentity: "remote:ssh:box:/tmp/project" }),
    );
    assert.equal(result.status, "started");
    assert.equal(h.worktreeCalls.length, 0);
    assert.equal(h.createdTasks.length, 2);
    assert.ok(h.createdTasks.every((task) => task.workspacePath === dir));
    assert.ok(
      h.createdTasks.every(
        (task) => task.workspaceIdentity === "remote:ssh:box:/tmp/project",
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unavailable model fails only its entry and the other task still starts", async () => {
  const dir = await projectDir();
  try {
    const h = harness();
    h.unavailable("gpt-5");
    const result = await h.service.startFanOut(request({ workspacePath: dir }));
    assert.equal(result.status, "partial");
    assert.equal(result.entries[0]?.status, "created");
    assert.equal(result.entries[1]?.status, "failed");
    assert.match(result.entries[1]?.error ?? "", /not available/);
    assert.equal(h.createdTasks.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a relative project path is refused instead of resolved against the Host", async () => {
  const h = harness();
  await assert.rejects(
    () => h.service.startFanOut(request({ workspacePath: "relative/project" })),
    /absolute path/,
  );
  assert.equal(h.worktrees, 0);
});

test("a batch id cannot be reused for a different project", async () => {
  const first = await projectDir();
  const second = await projectDir();
  try {
    const store = memoryStore();
    const h = harness();
    const service = createTaskFanOutService({
      store,
      git: { repoRoot: async () => first },
      worktrees: {
        create: async (params) =>
          ({ worktreePath: `/tmp/wt/${params.taskId}`, branch: "b", baseCommit: "c" }) as never,
      },
      tasks: {
        createTask: async (params) => ({ taskId: `t-${params.workspacePath}`, workspacePath: params.workspacePath }) as never,
        sendPrompt: async () => {},
      },
    });
    await service.startFanOut(request({ workspacePath: first }));
    await assert.rejects(
      () => service.startFanOut(request({ workspacePath: second })),
      /different project/,
    );
    void h;
  } finally {
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
});

test("the attachment mapping keeps the prepared reference for every supported kind", () => {
  const mapped = toPromptAttachments([
    { ref: "/tmp/a.png", fileName: "a.png", mime: "image/png", bytes: 1 },
    { ref: "/tmp/a.m4a", fileName: "a.m4a", mime: "audio/mp4", bytes: 2 },
    { ref: "/tmp/a.mp4", fileName: "a.mp4", mime: "video/mp4", bytes: 3 },
    { ref: "/tmp/a.pdf", fileName: "a.pdf", mime: "application/pdf", bytes: 4 },
    { ref: "/tmp/a.txt", fileName: "a.txt", mime: "text/plain", bytes: 5 },
  ]);
  assert.deepEqual(
    mapped?.map((attachment) => attachment.kind),
    ["image", "audio", "video", "pdf", "file"],
  );
  assert.ok(mapped?.every((attachment) => attachment.localPath?.startsWith("/tmp/")));
});

test("the persisted record round-trips and a corrupt file stops retries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-fanout-store-"));
  try {
    const store = createTaskFanOutStore(() => dir, () => {});
    const result: TaskFanOutResult = {
      batchId: "batch-1234-abcd",
      workspacePath: "/tmp/project",
      status: "started",
      createdAt: 1,
      updatedAt: 2,
      entries: [
        { entryId: "m-a", providerId: "p", modelId: "a", status: "created", taskId: "t1" },
        { entryId: "m-b", providerId: "p", modelId: "b", status: "created", taskId: "t2" },
      ],
    };
    await store.write(result);
    assert.deepEqual(await store.read(result.batchId), result);
    await writeFile(join(dir, "corrupt.json"), "{not json", "utf8");
    await assert.rejects(store.read("corrupt"), /corrupt/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("frozen content conflicts are rejected, including concurrent requests", async () => {
  const dir = await projectDir();
  try {
    const h = harness();
    const original = request({ workspacePath: dir });
    const started = h.service.startFanOut(original);
    await assert.rejects(h.service.startFanOut({ ...original, prompt: "Different" }), /different frozen request/);
    await started;
    for (const changed of [
      { prompt: "Changed" }, { mode: "plan" as const }, { baseRef: "elsewhere" },
      { entries: [...original.entries].reverse() },
      { attachments: [{ ref: "/tmp/other", fileName: "other", mime: "text/plain", bytes: 1 }] },
    ]) {
      await assert.rejects(h.service.startFanOut({ ...original, ...changed }), /different frozen request/);
    }
    assert.equal(h.tasks, 2);
    assert.equal(h.sent.length, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a failed initial durable write prevents all creation and prompt admission", async () => {
  const dir = await projectDir();
  let effects = 0;
  try {
    const service = createTaskFanOutService({
      store: { read: async () => null, write: async () => { throw new Error("disk full"); } },
      git: { repoRoot: async () => dir },
      worktrees: { create: async () => { effects++; throw new Error("unexpected"); } },
      tasks: {
        createTask: async () => { effects++; throw new Error("unexpected"); },
        sendPrompt: async () => { effects++; },
      },
    });
    await assert.rejects(service.startFanOut(request({ workspacePath: dir })), /disk full/);
    assert.equal(effects, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a restarted Host retries an acknowledged task with the same inbox message id", async () => {
  const dir = await projectDir();
  const store = createTaskFanOutStore(() => join(dir, "records"));
  let tasks = 0;
  const inbox = new Set<string>();
  const taskReceipts = new Map<string, unknown>();
  let loseAck = true;
  const options = {
    store,
    git: { repoRoot: async () => null },
    worktrees: { create: async () => { throw new Error("not Git"); } },
    tasks: {
      createTask: async (params: any) => {
        const id = params.creationOperationId;
        if (!taskReceipts.has(id)) taskReceipts.set(id, { taskId: `t-${++tasks}`, workspacePath: params.workspacePath });
        return taskReceipts.get(id) as never;
      },
      sendPrompt: async (params: any) => {
        inbox.add(params.messageId);
        if (loseAck && inbox.size === 2) throw new Error("ack lost after admission");
      },
    },
  };
  try {
    const input = request({ workspacePath: dir, workspaceIdentity: "remote:ssh:host-a:project" });
    const first = await createTaskFanOutService(options).startFanOut(input);
    assert.equal(first.status, "partial");
    loseAck = false;
    const second = await createTaskFanOutService(options).startFanOut(input);
    assert.equal(second.status, "started");
    assert.equal(tasks, 2);
    assert.equal(inbox.size, 2);
    assert.equal(second.workspaceIdentity, input.workspaceIdentity);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test("an oversized request is refused before worktree, task or prompt effects", async () => {
  const h = harness();
  const input = request();
  input.entries[0]!.modelSelection.modelId = "é".repeat(2 * 1024 * 1024);
  await assert.rejects(h.service.startFanOut(input), /4 MiB/);
  assert.deepEqual(h.worktreeCalls, []);
  assert.deepEqual(h.createdTasks, []);
  assert.deepEqual(h.sent, []);
});

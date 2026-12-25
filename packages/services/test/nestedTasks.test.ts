// Run with: pnpm exec tsx --test packages/services/test/nestedTasks.test.ts
// Nested tasks (specs/nested-sessions-hierarchy.md) and agent-started tasks (specs/app-control-tools.md,
// "Starting a task"), through the real task service adapter and a real SQLite task index. The agent
// runtime behind the adapter is replaced by a recorder at its service boundary (createSession and the
// v4 sendText command), so the test sees exactly what the runtime would receive.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAppControlWorkerWorkflow,
  getOrvletAgentAvailableModes,
  ORVLET_PROTOCOL_NAME,
  ORVLET_PROTOCOL_VERSION,
  orvletSessionStateSnapshotSchema,
  type OrvletSessionStateSnapshot,
  type OrvletWorkspaceEvent,
} from "@orvlet/shared";
import { Emitter } from "@orvlet/rpc";
import { setDataBaseDir } from "../src/paths.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";
import { createAppControlHost } from "../src/session/appControlHost.js";

const LOCAL = "/example/project";
const REMOTE_ID = "remote:ssh:build-host:/example/project";

type Options = Parameters<typeof createOrvletTaskServiceAdapter>[0];
type CreateInput = Parameters<Options["orvletAgentService"]["createSession"]>[0];

function snapshotFor(input: CreateInput & { sessionId: string }, mode: string): OrvletSessionStateSnapshot {
  const workspaceKey = input.workspaceIdentity?.trim() || input.workspacePath;
  return orvletSessionStateSnapshotSchema.parse({
    protocol: { name: ORVLET_PROTOCOL_NAME, version: ORVLET_PROTOCOL_VERSION },
    session: {
      sessionId: input.sessionId,
      traceId: input.sessionTraceId,
      workspace: {
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        workspaceKey,
      },
      sessionKind: "interactive",
      title: "",
      mode,
      status: "idle",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    settings: {
      model: { available: [], current: input.model },
      thoughtLevel: { enabled: false, available: [] },
      mode: { current: mode },
    },
    projection: {
      sessionId: input.sessionId,
      status: "idle",
      mode,
      turnCount: 0,
      totalTokenCount: 0,
      contextUsed: 0,
      contextWindow: 200000,
      pendingPermissions: [],
      activeToolCalls: [],
      backgroundJobs: [],
    },
    runtime: { eventSeq: 0, stateRevision: 0, pendingRequestIds: [] },
    messages: [],
  });
}

async function withService(
  run: (ctx: {
    service: ReturnType<typeof createOrvletTaskServiceAdapter>;
    repo: TaskIndexRepo;
    created: CreateInput[];
    sent: Array<{ sessionId: string; text: string; workspaceKey: string }>;
    failSend: { value: boolean };
    events: Array<{ taskId?: string; reason: string }>;
  }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-nested-tasks-"));
  setDataBaseDir(dir);
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  const created: CreateInput[] = [];
  const sent: Array<{ sessionId: string; text: string; workspaceKey: string }> = [];
  const failSend = { value: false };
  const sessions = new Map<string, OrvletSessionStateSnapshot>();
  const disposable = () => ({ dispose() {} });
  const workspaceEvents = new Emitter<OrvletWorkspaceEvent>();
  const events: Array<{ taskId?: string; reason: string }> = [];
  const service = createOrvletTaskServiceAdapter({
    taskIndexRepo: repo,
    orvletAgentService: {
      async createSession(requested: CreateInput) {
        // The runtime chooses the session id when the Host does not.
        const input = { ...requested, sessionId: requested.sessionId ?? `session-${created.length + 1}` };
        created.push(input);
        const mode = typeof input.mode === "string" ? input.mode : "build";
        const snapshot = snapshotFor(input, mode);
        sessions.set(input.sessionId, snapshot);
        return snapshot;
      },
      async resumeSession(input: { sessionId: string }) {
        const snapshot = sessions.get(input.sessionId);
        if (!snapshot) throw new Error(`Session not found: ${input.sessionId}`);
        return snapshot;
      },
      async readSession(input: { sessionId: string }) {
        const snapshot = sessions.get(input.sessionId);
        if (!snapshot) throw new Error(`Session not found: ${input.sessionId}`);
        return snapshot;
      },
      async sendConversationCommandV4(input: {
        workspacePath: string;
        workspaceIdentity?: string;
        envelope: { type: string; sessionId: string; commandId: string; payload: { text: string } };
      }) {
        if (failSend.value) throw new Error("The runtime is not running.");
        if (input.envelope.type === "workerParentBranch") {
          return { status: "accepted", commandId: input.envelope.commandId, result: { type: "workerParentBranch", branchGeneration: 0 } };
        }
        if (input.envelope.type === "deliverWorkerCompletion") {
          return { status: "accepted", commandId: input.envelope.commandId, result: { type: "deliverWorkerCompletion", disposition: "pending" } };
        }
        sent.push({
          sessionId: input.envelope.sessionId,
          text: input.envelope.payload.text,
          workspaceKey: input.workspaceIdentity?.trim() || input.workspacePath,
        });
        return { status: "accepted", commandId: input.envelope.commandId };
      },
      disposeAll() {},
    } as unknown as Options["orvletAgentService"],
    // The syncer follows live runtime events, which this test has none of: every method is a no-op.
    // The test records task list changes; other workspace events go to one real emitter.
    taskIndexSyncer: new Proxy(
      {},
      {
        get: (_target, name) => {
          if (name === "getWorkspaceEmitter") return () => workspaceEvents;
          if (name === "emitWorkspaceTaskListChanged") {
            return (params: { taskId?: string }, _meta: unknown, reason: string) =>
              events.push({ taskId: params.taskId, reason });
          }
          return disposable;
        },
      },
    ) as unknown as Options["taskIndexSyncer"],
  });
  try {
    await run({ service, repo, created, sent, failSend, events });
  } finally {
    service.disposeAll();
    repo.close();
    setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  }
}

test("a task created by another task records its parent in the index, and a later snapshot keeps it", async () => {
  await withService(async ({ service, repo }) => {
    const parent = await service.createTask({ workspacePath: LOCAL, mode: "edit" });
    const child = await service.createTask({ workspacePath: LOCAL, mode: "edit", parentTaskId: parent.taskId });
    assert.equal(child.parentTaskId, parent.taskId);
    assert.equal(parent.parentTaskId, undefined);

    const workerWorkflow = createAppControlWorkerWorkflow();
    await repo.syncTaskMeta({ meta: { ...child, workerWorkflow } });
    // A run-state snapshot carries neither the parent nor app-control gate state; the index keeps both.
    await repo.syncTaskMeta({
      meta: { ...child, parentTaskId: undefined, workerWorkflow: undefined, title: "renamed by the agent" },
    });
    const listed = await repo.listTaskMetas({ workspacePath: LOCAL, archived: false });
    assert.equal(listed.find((task) => task.taskId === child.taskId)?.parentTaskId, parent.taskId);
    assert.deepEqual(listed.find((task) => task.taskId === child.taskId)?.workerWorkflow, workerWorkflow);

    // A task is never its own parent.
    const self = await service.createTask({ workspacePath: LOCAL, mode: "edit", parentTaskId: "  " });
    assert.equal(self.parentTaskId, undefined);
  });
});

test("archiving a task archives the tasks nested under it (all levels), and nothing else", async () => {
  await withService(async ({ service, repo, events }) => {
    const parent = await service.createTask({ workspacePath: LOCAL, mode: "edit" });
    const child = await service.createTask({ workspacePath: LOCAL, mode: "edit", parentTaskId: parent.taskId });
    const grandchild = await service.createTask({ workspacePath: LOCAL, mode: "edit", parentTaskId: child.taskId });
    const sibling = await service.createTask({ workspacePath: LOCAL, mode: "edit" });
    // Same path, remote identity: another workspace, never merged by path.
    const remote = await service.createTask({
      workspacePath: LOCAL,
      workspaceIdentity: REMOTE_ID,
      mode: "edit",
      parentTaskId: parent.taskId,
    });

    await service.archiveTask({ workspacePath: LOCAL, taskId: parent.taskId });

    const archived = new Set(
      (await repo.listTaskMetas({ workspacePath: LOCAL, archived: true })).map((task) => task.taskId),
    );
    assert.deepEqual(
      [parent.taskId, child.taskId, grandchild.taskId].map((id) => archived.has(id)),
      [true, true, true],
    );
    assert.equal(archived.has(sibling.taskId), false);
    // Every window's list hears about each archived task.
    assert.deepEqual(
      events.filter((event) => event.reason === "task_archived").map((event) => event.taskId),
      [parent.taskId, child.taskId, grandchild.taskId],
    );
    const remoteOpen = await repo.listTaskMetas({ workspacePath: LOCAL, workspaceIdentity: REMOTE_ID, archived: false });
    assert.deepEqual(
      remoteOpen.map((task) => task.taskId),
      [remote.taskId],
      "a same-path task of a remote identity is not archived",
    );

    // Unarchiving the parent (for example Undo) brings its nested tasks back.
    await service.unarchiveTask({ workspacePath: LOCAL, taskId: parent.taskId });
    const reopened = new Set((await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).map((task) => task.taskId));
    assert.deepEqual(
      [parent.taskId, child.taskId, grandchild.taskId, sibling.taskId].map((id) => reopened.has(id)),
      [true, true, true, true],
    );

    // Archiving a child archives only its own subtree.
    const parent2 = await service.createTask({ workspacePath: LOCAL, mode: "edit" });
    const child2 = await service.createTask({ workspacePath: LOCAL, mode: "edit", parentTaskId: parent2.taskId });
    await service.archiveTask({ workspacePath: LOCAL, taskId: child2.taskId });
    const open = (await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).map((task) => task.taskId);
    assert.ok(open.includes(parent2.taskId));
    assert.ok(!open.includes(child2.taskId));
  });
});

test("unarchiving a task restores only the tasks its own cascade archived", async () => {
  await withService(async ({ service, repo }) => {
    const parent = await service.createTask({ workspacePath: LOCAL, mode: "edit" });
    const kept = await service.createTask({ workspacePath: LOCAL, mode: "edit", parentTaskId: parent.taskId });
    const userArchived = await service.createTask({ workspacePath: LOCAL, mode: "edit", parentTaskId: parent.taskId });
    const grandchild = await service.createTask({ workspacePath: LOCAL, mode: "edit", parentTaskId: kept.taskId });
    // The user archives one child on its own first.
    await service.archiveTask({ workspacePath: LOCAL, taskId: userArchived.taskId });
    await service.archiveTask({ workspacePath: LOCAL, taskId: parent.taskId });
    await service.unarchiveTask({ workspacePath: LOCAL, taskId: parent.taskId });
    const open = new Set((await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).map((task) => task.taskId));
    assert.deepEqual(
      [parent.taskId, kept.taskId, grandchild.taskId, userArchived.taskId].map((id) => open.has(id)),
      [true, true, true, false],
      "the separately archived child stays archived",
    );
    // A later snapshot sync does not forget which cascade archived a task.
    await service.archiveTask({ workspacePath: LOCAL, taskId: parent.taskId });
    const archivedKept = (await repo.listTaskMetas({ workspacePath: LOCAL, archived: true })).find((t) => t.taskId === kept.taskId)!;
    assert.equal(archivedKept.archivedWithTaskId, parent.taskId);
    await repo.syncTaskMeta({ meta: { ...archivedKept, archivedWithTaskId: undefined, title: "renamed" } });
    await service.unarchiveTask({ workspacePath: LOCAL, taskId: parent.taskId });
    const reopened = new Set((await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).map((task) => task.taskId));
    assert.equal(reopened.has(kept.taskId), true);
    assert.equal(
      (await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).find((t) => t.taskId === kept.taskId)?.archivedWithTaskId,
      undefined,
      "the marker is cleared on unarchive",
    );
  });
});

test("app_start_task creates a nested task in Ask before changes and sends it the handoff message", async () => {
  await withService(async ({ service, created, sent, repo, failSend }) => {
    const parent = await service.createTask({ workspacePath: LOCAL, mode: "yolo" });
    const appControl = createAppControlHost({ tasks: () => service, emit: () => undefined, answerTimeoutMs: 50 });
    const handoff = "Goal: write the 2.4 release notes. Done so far: changelog collected in notes/2.4.md. Next: draft.";

    const result = await appControl.handle({
      workspace: { workspacePath: LOCAL, workspaceKey: LOCAL },
      sessionId: parent.taskId,
      operation: { kind: "start_task", prompt: handoff, open: false },
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    const childId = (result as { task: { taskId: string } }).task.taskId;
    assert.notEqual(childId, parent.taskId);
    // The child session exists, in Ask before changes even though the parent runs in Full access,
    // and its persistence waits for the first message's admission.
    const createdChild = created.find((input) => input.sessionId === childId);
    assert.ok(createdChild, "the child session was created");
    // "build" is Ask before changes: every file change asks (never Edit automatically).
    assert.equal(createdChild.mode, "build");
    assert.equal(getOrvletAgentAvailableModes().find((entry) => entry.id === createdChild.mode)?.name, "Ask before changes");
    assert.equal(createdChild.persistence, "deferred");
    // The handoff message is the child's first input, sent to the child and not to the parent.
    assert.deepEqual(sent, [{ sessionId: childId, text: handoff, workspaceKey: LOCAL }]);
    const child = (await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).find((task) => task.taskId === childId);
    assert.equal(child?.parentTaskId, parent.taskId);

    // When the first message cannot be sent, the tool fails and the empty task is removed from the list.
    failSend.value = true;
    const failed = await appControl.handle({
      workspace: { workspacePath: LOCAL, workspaceKey: LOCAL },
      sessionId: parent.taskId,
      operation: { kind: "start_task", prompt: "Another piece of work.", open: false },
    });
    assert.equal(failed.ok, false);
    assert.match((failed as { message: string }).message, /could not receive its first message/u);
    const visible = (await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).map((task) => task.taskId);
    assert.deepEqual(visible.sort(), [parent.taskId, childId].sort());
  });
});

test("app_start_worker persists its selected model and parent through the regular nested task service", async () => {
  await withService(async ({ service, created, sent, repo }) => {
    const parent = await service.createTask({ workspacePath: LOCAL, mode: "yolo" });
    service.getTaskConfigOptions = async () => [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "provider/model-a",
        options: [
          {
            value: "provider/model-a",
            name: "Model A",
            modelProviderId: "provider",
            modelProviderName: "Provider",
            modelThoughtLevels: ["low", "high"],
            modelDefaultThoughtLevel: "high",
          },
        ],
      },
    ];
    const appControl = createAppControlHost({ tasks: () => service, emit: () => undefined });
    const assignment = "Review the parser, run its focused tests, and report findings.";
    const result = await appControl.handle({
      workspace: { workspacePath: LOCAL, workspaceKey: LOCAL },
      sessionId: parent.taskId,
      operation: {
        kind: "start_worker",
        prompt: assignment,
        modelSelection: { providerId: "provider", modelId: "model-a", options: { reasoningLevel: "high" } },
        open: false,
      },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    const workerId = (result as { task: { taskId: string } }).task.taskId;
    const createInput = created.find((input) => input.sessionId === workerId)!;
    assert.equal(createInput.mode, "build");
    assert.deepEqual(createInput.model, { providerId: "provider", modelId: "model-a", options: { reasoningLevel: "high" } });
    assert.equal(createInput.thoughtLevel, "high");
    assert.equal(createInput.persistence, undefined, "worker creation persists before assignment");
    assert.deepEqual(sent[0], { sessionId: workerId, text: assignment, workspaceKey: LOCAL });
    const worker = (await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).find((task) => task.taskId === workerId);
    assert.equal(worker?.parentTaskId, parent.taskId);
    await repo.syncTaskMeta({ meta: { ...worker!, title: "Updated title" } });
    const refreshed = (await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).find((task) => task.taskId === workerId);
    assert.equal(refreshed?.parentTaskId, parent.taskId, "task index refresh keeps the durable relation");
  });
});

test("a recipe task is created with its extra MCP servers and tool list (specs/recipes.md)", async () => {
  await withService(async ({ service, created }) => {
    const extra = [{ name: "docs", command: "node", args: ["docs.mjs"], env: [] }];
    await service.createTask({ workspacePath: LOCAL, mode: "edit", extraMcpServers: extra, toolAllowlist: ["Read", "mcp__docs__search"] });
    const input = created[0] as CreateInput & { recipeLimits?: unknown; toolAllowlist?: unknown };
    // Sent as recipe limits, which the runtime keeps with the session and applies on every resume.
    assert.deepEqual(input.recipeLimits, { toolAllowlist: ["Read", "mcp__docs__search"], mcpServers: extra });
    assert.equal(input.toolAllowlist, undefined, "not the droppable compatibility field");
    await service.createTask({ workspacePath: LOCAL, mode: "edit" });
    const plain = created[1] as CreateInput & { recipeLimits?: unknown };
    assert.equal(plain.recipeLimits, undefined);
  });
});

// Row 2566 (specs/nested-sessions-hierarchy.md, "Nesting across folders").
const OTHER = "/example/other-project";

test("a task nests under a parent in another local folder, keeps its own folder, and the link survives a snapshot", async () => {
  await withService(async ({ service, repo }) => {
    const parent = await service.createTask({ workspacePath: OTHER, mode: "edit" });
    const child = await service.createTask({ workspacePath: LOCAL, mode: "edit" });
    const [nested] = await service.setTaskTree({
      workspacePath: LOCAL,
      updates: [{ taskId: child.taskId, parentTaskId: parent.taskId, siblingOrder: 0, parentWorkspace: { workspacePath: OTHER } }],
    });
    assert.equal(nested?.workspacePath, LOCAL, "the task keeps its own folder");
    assert.equal(nested?.parentTaskId, parent.taskId);
    assert.deepEqual(nested?.parentWorkspace, { workspacePath: OTHER });
    await repo.syncTaskMeta({ meta: { ...child, parentTaskId: undefined, parentWorkspace: undefined, title: "renamed by the agent" } });
    const listed = (await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).find((task) => task.taskId === child.taskId);
    assert.equal(listed?.parentTaskId, parent.taskId, "a run-state snapshot keeps the stored link");
    assert.equal(listed?.parentWorkspace?.workspacePath, OTHER);

    // Archiving the parent does not archive a task that lives in another folder.
    await service.archiveTask({ workspacePath: OTHER, taskId: parent.taskId });
    const after = (await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).find((task) => task.taskId === child.taskId);
    assert.ok(after, "the child stays unarchived in its own folder");

    // Promote to top level clears both fields.
    const [promoted] = await service.setTaskTree({ workspacePath: LOCAL, updates: [{ taskId: child.taskId, parentTaskId: null, siblingOrder: 0 }] });
    assert.equal(promoted?.parentTaskId, undefined);
    assert.equal(promoted?.parentWorkspace, undefined);
  });
});

test("cross-folder nesting refuses cycles, a missing parent, and any remote workspace", async () => {
  await withService(async ({ service }) => {
    const a = await service.createTask({ workspacePath: LOCAL, mode: "edit" });
    const b = await service.createTask({ workspacePath: OTHER, mode: "edit" });
    await service.setTaskTree({ workspacePath: LOCAL, updates: [{ taskId: a.taskId, parentTaskId: b.taskId, siblingOrder: 0, parentWorkspace: { workspacePath: OTHER } }] });
    await assert.rejects(
      service.setTaskTree({ workspacePath: OTHER, updates: [{ taskId: b.taskId, parentTaskId: a.taskId, siblingOrder: 0, parentWorkspace: { workspacePath: LOCAL } }] }),
      /own nested tasks/u,
      "b under a, with a already under b, is a cycle across folders",
    );
    await assert.rejects(
      service.setTaskTree({ workspacePath: LOCAL, updates: [{ taskId: a.taskId, parentTaskId: "missing", siblingOrder: 0, parentWorkspace: { workspacePath: OTHER } }] }),
      /no longer exists/u,
    );
    await assert.rejects(
      service.setTaskTree({ workspacePath: LOCAL, updates: [{ taskId: a.taskId, parentTaskId: b.taskId, siblingOrder: 0, parentWorkspace: { workspacePath: "/example/project", workspaceIdentity: REMOTE_ID } }] }),
      /local projects only/u,
      "a remote workspace never nests across folders",
    );
    // A same-path remote identity is not the local parent: the lookup is by workspace and id together.
    await assert.rejects(
      service.setTaskTree({ workspacePath: LOCAL, updates: [{ taskId: a.taskId, parentTaskId: b.taskId, siblingOrder: 0, parentWorkspace: { workspacePath: OTHER, workspaceIdentity: REMOTE_ID } }] }),
      /local projects only/u,
    );
  });
});

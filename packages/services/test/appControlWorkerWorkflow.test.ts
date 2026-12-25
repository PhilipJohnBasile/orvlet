// Run with: pnpm exec tsx --test packages/services/test/appControlWorkerWorkflow.test.ts
// Worker lifecycle acceptance through the regular Host task service and a real SQLite task index.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  ORVLET_PROTOCOL_NAME,
  ORVLET_PROTOCOL_VERSION,
  orvletSessionStateSnapshotSchema,
  parseModelPickerValue,
  createAppControlWorkerWorkflow,
  type OrvletTaskMeta,
  type OrvletSessionStateSnapshot,
  type OrvletWorkspaceEvent,
} from "@orvlet/shared";
import { Emitter } from "@orvlet/rpc";
import { setDataBaseDir } from "../src/paths.js";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createAppControlHost } from "../src/session/appControlHost.js";

const LOCAL = "/example/project";
const REMOTE_ID = "remote:ssh:build-host:/example/project";

type Options = Parameters<typeof createOrvletTaskServiceAdapter>[0];
type CreateInput = Parameters<Options["orvletAgentService"]["createSession"]>[0];

function snapshotFor(input: CreateInput & { sessionId: string }): OrvletSessionStateSnapshot {
  const workspaceKey = input.workspaceIdentity?.trim() || input.workspacePath;
  const selected = input.model;
  const reasoningLevel = input.thoughtLevel;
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
      mode: typeof input.mode === "string" ? input.mode : "build",
      status: "idle",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    settings: {
      model: { available: [], ...(selected ? { current: selected } : {}) },
      thoughtLevel: {
        enabled: Boolean(reasoningLevel),
        available: [],
        ...(reasoningLevel ? { current: reasoningLevel } : {}),
      },
      mode: { current: typeof input.mode === "string" ? input.mode : "build" },
    },
    projection: {
      sessionId: input.sessionId,
      status: "idle",
      mode: typeof input.mode === "string" ? input.mode : "build",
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

async function withWorkerService(
  run: (ctx: {
    service: ReturnType<typeof createOrvletTaskServiceAdapter>;
    repo: TaskIndexRepo;
    databasePath: string;
    runtimeAvailable(scope: {workspacePath: string; workspaceIdentity?: string}): void;
    created: CreateInput[];
    sent: Array<{ sessionId: string; text: string; workspaceKey: string }>;
    commandIds: string[];
    failNextDelivery: { value: boolean };
    published: Array<{ meta: OrvletTaskMeta | undefined; reason: string }>;
  }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-worker-workflow-"));
  setDataBaseDir(dir);
  const databasePath = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(databasePath);
  const created: CreateInput[] = [];
  const sent: Array<{ sessionId: string; text: string; workspaceKey: string }> = [];
  const commandIds: string[] = [];
  const failNextDelivery = { value: false };
  const published: Array<{ meta: OrvletTaskMeta | undefined; reason: string }> = [];
  const acceptedCommandIds = new Set<string>();
  const snapshots = new Map<string, OrvletSessionStateSnapshot>();
  const events = new Emitter<OrvletWorkspaceEvent>();
  const lifecycle = new Emitter<any>();
  const disposable = () => ({ dispose() {} });
  const service = createOrvletTaskServiceAdapter({
    taskIndexRepo: repo,
    orvletAgentService: {
      onAgentRuntimeLifecycle: lifecycle.event,
      async initialize() { return { available: true, protocolName: ORVLET_PROTOCOL_NAME }; },
      async createSession(requested: CreateInput) {
        const input = {
          ...requested,
          sessionId: requested.sessionId ?? `session-${created.length + 1}`,
        };
        created.push(input);
        const snapshot = snapshotFor(input);
        snapshots.set(input.sessionId, snapshot);
        return snapshot;
      },
      async resumeSession(input: { sessionId: string }) {
        const snapshot = snapshots.get(input.sessionId);
        if (!snapshot) throw new Error(`Session not found: ${input.sessionId}`);
        return snapshot;
      },
      async readSession(input: { sessionId: string }) {
        const snapshot = snapshots.get(input.sessionId);
        if (!snapshot) throw new Error(`Session not found: ${input.sessionId}`);
        return snapshot;
      },
      async sendConversationCommandV4(input: {
        workspacePath: string;
        workspaceIdentity?: string;
        envelope: { type?: string; sessionId: string; commandId: string; payload: { text: string } };
      }) {
        if (input.envelope.type === "workerParentBranch") return { status: "accepted", commandId: input.envelope.commandId, result: { type: "workerParentBranch", branchGeneration: 0 } };
        commandIds.push(input.envelope.commandId);
        if (failNextDelivery.value) {
          failNextDelivery.value = false;
          throw new Error("The runtime did not accept the command.");
        }
        if (!acceptedCommandIds.has(input.envelope.commandId)) {
          acceptedCommandIds.add(input.envelope.commandId);
          sent.push({
            sessionId: input.envelope.sessionId,
            text: input.envelope.payload.text,
            workspaceKey: input.workspaceIdentity?.trim() || input.workspacePath,
          });
        }
        return { status: "accepted", commandId: input.envelope.commandId };
      },
      disposeAll() {},
    } as unknown as Options["orvletAgentService"],
    taskIndexSyncer: new Proxy(
      {},
      {
        get: (_target, name) => {
          if (name === "getWorkspaceEmitter") return () => events;
          if (name === "emitWorkspaceTaskListChanged") {
            return (_scope: unknown, meta: OrvletTaskMeta | undefined, reason: string) => {
              published.push({ meta, reason });
            };
          }
          return disposable;
        },
      },
    ) as unknown as Options["taskIndexSyncer"],
  });
  try {
    await run({
      service,
      repo,
      databasePath,
      runtimeAvailable: scope => lifecycle.fire({...scope, workspaceKey: scope.workspaceIdentity || scope.workspacePath, state: "available"}),
      created,
      sent,
      commandIds,
      failNextDelivery,
      published,
    });
  } finally {
    (service as typeof service & { disposeAll(): void }).disposeAll();
    repo.close();
    setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  }
}

function modelOptions() {
  return [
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
}

test("worker start receipt survives restart and retry reuses the original CommandInbox id", async () => {
  await withWorkerService(async ({ service, repo, databasePath, created, sent, commandIds }) => {
    const parent = await service.createTask({ workspacePath: LOCAL, mode: "yolo" });
    service.getTaskConfigOptions = async () => modelOptions() as never;
    const workspace = { workspacePath: LOCAL, workspaceKey: LOCAL };
    const assignment = "Review the parser and report findings.";
    const request = {
      workspace,
      sessionId: parent.taskId,
      requestId: "start-request-1",
      operation: {
        kind: "start_worker" as const,
        prompt: assignment,
        modelSelection: { providerId: "provider", modelId: "model-a" },
        open: false,
      },
    };
    const firstHost = createAppControlHost({ tasks: () => service, emit: () => undefined });
    const started = await firstHost.handle(request);
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal((started as { task: { workerCanArchive?: boolean } }).task.workerCanArchive, true);
    const workerId = (started as { task: { taskId: string } }).task.taskId;
    const worker = (await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).find(
      (task) => task.taskId === workerId,
    )!;
    assert.equal(worker.parentTaskId, parent.taskId);
    assert.deepEqual(parseModelPickerValue(worker.model!), {
      providerId: "provider",
      modelId: "model-a",
      options: { reasoningLevel: "high" },
    });
    assert.equal(worker.thoughtLevel, "high");
    assert.deepEqual(worker.workerWorkflow, { version: 1, records: [] });
    assert.equal(worker.workerStartReceipt?.requestId, request.requestId);
    assert.equal(worker.workerStartReceipt?.traceId, commandIds[0]);
    assert.equal(created.find((input) => input.sessionId === workerId)?.mode, "build");

    const reopened = new TaskIndexRepo(databasePath);
    try {
      const afterRestart = (
        await reopened.listTaskMetas({ workspacePath: LOCAL, archived: false })
      ).find((task) => task.taskId === workerId)!;
      assert.equal(afterRestart.parentTaskId, parent.taskId);
      assert.equal(
        afterRestart.workerStartReceipt?.fingerprint,
        worker.workerStartReceipt?.fingerprint,
      );
      assert.equal(afterRestart.workerStartReceipt?.traceId, worker.workerStartReceipt?.traceId);
      assert.equal(afterRestart.thoughtLevel, "high");
      assert.deepEqual(afterRestart.workerWorkflow, { version: 1, records: [] });
    } finally {
      reopened.close();
    }

    // A new Host instance is a restart boundary for the app-control request handler.
    const restartedHost = createAppControlHost({ tasks: () => service, emit: () => undefined });
    const retried = await restartedHost.handle(request);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal((retried as { task: { taskId: string } }).task.taskId, workerId);
    assert.equal(created.filter((input) => input.sessionId === workerId).length, 1);
    assert.equal(
      sent.length,
      1,
      "the task service/CommandInbox deduplicates the repeated trace id",
    );
    assert.deepEqual(commandIds, [
      worker.workerStartReceipt!.traceId,
      worker.workerStartReceipt!.traceId,
    ]);

    const conflicting = await restartedHost.handle({
      ...request,
      operation: { ...request.operation, prompt: "Different assignment." },
    });
    assert.equal(conflicting.ok, false);
    assert.equal((conflicting as { code: string }).code, "refused");
    assert.equal(created.length, 2, "only the lead task and one worker were created");
  });
});

test("an interrupted first assignment recovers the persisted worker with the same command id", async () => {
  await withWorkerService(
    async ({ service, repo, created, sent, commandIds, failNextDelivery }) => {
      const parent = await service.createTask({ workspacePath: LOCAL, mode: "yolo" });
      service.getTaskConfigOptions = async () => modelOptions() as never;
      const workspace = { workspacePath: LOCAL, workspaceKey: LOCAL };
      const request = {
        workspace,
        sessionId: parent.taskId,
        requestId: "retry-after-interruption",
        operation: {
          kind: "start_worker" as const,
          prompt: "Inspect the migration and report results.",
          modelSelection: {
            providerId: "provider",
            modelId: "model-a",
            options: { reasoningLevel: "high" },
          },
          open: false,
        },
      };
      const host = createAppControlHost({ tasks: () => service, emit: () => undefined });
      failNextDelivery.value = true;
      const interrupted = await host.handle(request);
      assert.equal(interrupted.ok, false);
      assert.match((interrupted as { message: string }).message, /same request id/u);
      const childrenAfterFailure = (
        await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })
      ).filter((task) => task.parentTaskId === parent.taskId);
      assert.equal(childrenAfterFailure.length, 1);
      const originalTraceId = childrenAfterFailure[0]?.workerStartReceipt?.traceId;
      assert.ok(originalTraceId);

      const recovered = await host.handle(request);
      assert.equal(recovered.ok, true, JSON.stringify(recovered));
      assert.equal(created.filter((input) => input.sessionId !== parent.taskId).length, 1);
      assert.deepEqual(commandIds, [originalTraceId, originalTraceId]);
      assert.equal(sent.length, 1);
    },
  );
});

test("workflow gates persist in order, completion waits for the gates, and archive stays manual", async () => {
  await withWorkerService(async ({ service, repo, databasePath }) => {
    const parent = await service.createTask({ workspacePath: LOCAL, mode: "yolo" });
    service.getTaskConfigOptions = async () => modelOptions() as never;
    const workspace = { workspacePath: LOCAL, workspaceKey: LOCAL };
    const host = createAppControlHost({ tasks: () => service, emit: () => undefined });
    const started = await host.handle({
      workspace,
      sessionId: parent.taskId,
      requestId: "start-workflow-worker",
      operation: {
        kind: "start_worker",
        prompt: "Implement the requested change.",
        modelSelection: { providerId: "provider", modelId: "model-a" },
        open: false,
      },
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    const workerId = (started as { task: { taskId: string } }).task.taskId;
    const manualOnlyStart = await host.handle({
      workspace,
      sessionId: parent.taskId,
      requestId: "start-manual-archive-worker",
      operation: {
        kind: "start_worker",
        prompt: "Inspect this task and wait for review.",
        modelSelection: { providerId: "provider", modelId: "model-a" },
        open: false,
      },
    });
    assert.equal(manualOnlyStart.ok, true, JSON.stringify(manualOnlyStart));
    const manualOnlyWorkerId = (manualOnlyStart as { task: { taskId: string } }).task.taskId;
    assert.equal(
      (manualOnlyStart as { task: { workerCanArchive?: boolean } }).task.workerCanArchive,
      true,
    );
    const manualArchive = await host.handle({
      workspace,
      sessionId: parent.taskId,
      operation: { kind: "archive_worker", taskId: manualOnlyWorkerId },
    });
    assert.equal(
      manualArchive.ok,
      true,
      "archive is an explicit action even while gates are empty",
    );
    assert.equal(
      (await repo.listTaskMetas({ workspacePath: LOCAL, archived: true })).find(
        (task) => task.taskId === manualOnlyWorkerId,
      )?.workerWorkflow?.records.length,
      0,
    );
    await assert.rejects(
      repo.recordAppControlWorkerGate({
        workspacePath: LOCAL,
        taskId: manualOnlyWorkerId,
        expectedParentTaskId: parent.taskId,
        gate: "review",
        result: "passed",
        evidence: "Archived workers cannot advance their gates.",
        requestId: "gate-for-archived",
      }),
      /Archived worker/u,
    );
    await repo.applyAgentPatch({
      workspacePath: LOCAL,
      taskId: workerId,
      patch: { status: "completed", updatedAt: Date.now() },
    });

    const skipped = await host.handle({
      workspace,
      sessionId: parent.taskId,
      requestId: "tests-too-early",
      operation: {
        kind: "record_worker_gate",
        taskId: workerId,
        gate: "tests",
        result: "passed",
        evidence: "Tests passed.",
      },
    });
    assert.equal(skipped.ok, false);
    assert.equal((skipped as { code: string }).code, "refused");
    const incomplete = await host.handle({
      workspace,
      sessionId: parent.taskId,
      operation: { kind: "complete_worker", taskId: workerId },
    });
    assert.equal(
      incomplete.ok,
      false,
      "a terminal worker still needs every tracked gate before completion",
    );

    const gates = [
      ["review", "passed", "Independent review found no remaining findings."],
      ["fix", "not_required", "Review requested no changes."],
      ["tests", "passed", "Focused tests passed."],
      ["ledger", "passed", "The parity receipt is complete."],
      ["merge_to_main", "passed", "The explicitly approved merge completed."],
    ] as const;
    for (const [index, [gate, result, evidence]] of gates.entries()) {
      const response = await host.handle({
        workspace,
        sessionId: parent.taskId,
        requestId: `gate-${index}`,
        operation: { kind: "record_worker_gate", taskId: workerId, gate, result, evidence },
      });
      assert.equal(response.ok, true, JSON.stringify(response));
      if (index === 0) {
        const visible = (
          response as {
            task: {
              workerWorkflow: {
                records: Array<{
                  gate: string;
                  result: string;
                  evidence: string;
                  requestId: string;
                  verifiedAt: number;
                }>;
              };
            };
          }
        ).task.workerWorkflow.records;
        assert.equal(visible.length, 1, "the recorded stage is visible in the worker summary");
        assert.deepEqual(
          {
            gate: visible[0]?.gate,
            result: visible[0]?.result,
            evidence: visible[0]?.evidence,
            requestId: visible[0]?.requestId,
          },
          { gate, result, evidence, requestId: "gate-0" },
        );
        assert.equal(typeof visible[0]?.verifiedAt, "number");
        const replay = await host.handle({
          workspace,
          sessionId: parent.taskId,
          requestId: "gate-0",
          operation: { kind: "record_worker_gate", taskId: workerId, gate, result, evidence },
        });
        assert.equal(replay.ok, true, "an exact request replay is idempotent");
        const conflict = await host.handle({
          workspace,
          sessionId: parent.taskId,
          requestId: "gate-0",
          operation: {
            kind: "record_worker_gate",
            taskId: workerId,
            gate,
            result,
            evidence: "Different evidence.",
          },
        });
        assert.equal(conflict.ok, false, "a request id cannot be replayed with changed data");
      }
    }

    let worker = (await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).find(
      (task) => task.taskId === workerId,
    )!;
    assert.deepEqual(
      worker.workerWorkflow?.records.map((record) => record.gate),
      ["review", "fix", "tests", "ledger", "merge_to_main"],
    );
    const reopened = new TaskIndexRepo(databasePath);
    try {
      const afterRestart = (
        await reopened.listTaskMetas({ workspacePath: LOCAL, archived: false })
      ).find((task) => task.taskId === workerId)!;
      assert.equal(afterRestart.parentTaskId, parent.taskId);
      assert.deepEqual(afterRestart.workerWorkflow, worker.workerWorkflow);
      assert.equal(afterRestart.model, worker.model);
      assert.equal(afterRestart.thoughtLevel, worker.thoughtLevel);
    } finally {
      reopened.close();
    }
    const completed = await host.handle({
      workspace,
      sessionId: parent.taskId,
      operation: { kind: "complete_worker", taskId: workerId },
    });
    assert.equal(completed.ok, true, JSON.stringify(completed));
    worker = (await repo.listTaskMetas({ workspacePath: LOCAL, archived: false })).find(
      (task) => task.taskId === workerId,
    )!;
    assert.ok((worker.completedAt ?? 0) > 0);
    assert.equal(worker.archivedWithTaskId, undefined);

    const archived = await host.handle({
      workspace,
      sessionId: parent.taskId,
      operation: { kind: "archive_worker", taskId: workerId },
    });
    assert.equal(archived.ok, true, JSON.stringify(archived));
    assert.ok(
      (await repo.listTaskMetas({ workspacePath: LOCAL, archived: true })).some(
        (task) => task.taskId === workerId,
      ),
    );
  });
});

test("same-path workers in another remote identity are invisible and cannot receive gate writes", async () => {
  await withWorkerService(async ({ service, repo }) => {
    const remoteParent = await service.createTask({
      workspacePath: LOCAL,
      workspaceIdentity: REMOTE_ID,
      mode: "yolo",
    });
    service.getTaskConfigOptions = async () => modelOptions() as never;
    const remoteHost = createAppControlHost({ tasks: () => service, emit: () => undefined });
    const started = await remoteHost.handle({
      workspace: { workspacePath: LOCAL, workspaceIdentity: REMOTE_ID, workspaceKey: REMOTE_ID },
      sessionId: remoteParent.taskId,
      requestId: "remote-start",
      operation: {
        kind: "start_worker",
        prompt: "Inspect the remote workspace.",
        modelSelection: { providerId: "provider", modelId: "model-a" },
        open: false,
      },
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    const workerId = (started as { task: { taskId: string } }).task.taskId;
    await assert.rejects(
      repo.recordAppControlWorkerGate({
        workspacePath: LOCAL,
        workspaceIdentity: REMOTE_ID,
        taskId: workerId,
        expectedParentTaskId: "some-other-parent",
        gate: "review",
        result: "passed",
        evidence: "Wrong parent must not write.",
        requestId: "wrong-parent",
      }),
      /not a direct worker/u,
    );
    await assert.rejects(
      repo.recordAppControlWorkerGate({
        workspacePath: LOCAL,
        taskId: workerId,
        expectedParentTaskId: remoteParent.taskId,
        gate: "review",
        result: "passed",
        evidence: "Wrong workspace identity must not write.",
        requestId: "wrong-identity",
      }),
    );
    const localHost = createAppControlHost({ tasks: () => service, emit: () => undefined });
    const denied = await localHost.handle({
      workspace: { workspacePath: LOCAL, workspaceKey: LOCAL },
      sessionId: remoteParent.taskId,
      requestId: "local-gate",
      operation: {
        kind: "record_worker_gate",
        taskId: workerId,
        gate: "review",
        result: "passed",
        evidence: "Not applicable.",
      },
    });
    assert.equal(denied.ok, false);
    assert.equal((denied as { code: string }).code, "not_found");
    const wrongParentArchive = await remoteHost.handle({
      workspace: { workspacePath: LOCAL, workspaceIdentity: REMOTE_ID, workspaceKey: REMOTE_ID },
      sessionId: "some-other-parent",
      operation: { kind: "archive_worker", taskId: workerId },
    });
    assert.equal(wrongParentArchive.ok, false);
    assert.equal((wrongParentArchive as { code: string }).code, "not_found");
    const wrongIdentityArchive = await localHost.handle({
      workspace: { workspacePath: LOCAL, workspaceKey: LOCAL },
      sessionId: remoteParent.taskId,
      operation: { kind: "archive_worker", taskId: workerId },
    });
    assert.equal(wrongIdentityArchive.ok, false);
    assert.equal((wrongIdentityArchive as { code: string }).code, "not_found");
    assert.equal(
      (
        await repo.listTaskMetas({
          workspacePath: LOCAL,
          workspaceIdentity: REMOTE_ID,
          archived: true,
        })
      ).some((task) => task.taskId === workerId),
      false,
      "a wrong-parent or same-path local request cannot archive the remote child",
    );
    assert.deepEqual(await repo.listTaskMetas({ workspacePath: LOCAL, archived: false }), []);
    assert.equal(
      (
        await repo.listTaskMetas({
          workspacePath: LOCAL,
          workspaceIdentity: REMOTE_ID,
          archived: false,
        })
      ).find((task) => task.taskId === workerId)?.workerWorkflow?.records.length,
      0,
    );
  });
});

async function readyWorker(
  service: ReturnType<typeof createOrvletTaskServiceAdapter>,
  repo: TaskIndexRepo,
  workspaceIdentity?: string,
) {
  const scope = { workspacePath: LOCAL, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
  const parent = await service.createTask({ ...scope, mode: "yolo" });
  service.getTaskConfigOptions = async () => modelOptions() as never;
  const host = createAppControlHost({ tasks: () => service, emit: () => undefined });
  const workspace = { ...scope, workspaceKey: workspaceIdentity?.trim() || LOCAL };
  const started = await host.handle({
    workspace,
    sessionId: parent.taskId,
    requestId: "completion-race-start",
    operation: {
      kind: "start_worker",
      prompt: "Implement the requested change and wait for review.",
      modelSelection: { providerId: "provider", modelId: "model-a" },
      open: false,
    },
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const taskId = (started as { task: { taskId: string } }).task.taskId;
  const target = { ...scope, taskId };
  await repo.applyAgentPatch({ ...target, patch: { status: "completed", updatedAt: Date.now() } });
  for (const [index, gate] of ["review", "fix", "tests", "ledger", "merge_to_main"].entries()) {
    const result = await host.handle({
      workspace,
      sessionId: parent.taskId,
      requestId: `completion-race-gate-${index}`,
      operation: {
        kind: "record_worker_gate",
        taskId,
        gate: gate as "review" | "fix" | "tests" | "ledger" | "merge_to_main",
        result: gate === "fix" ? "not_required" : "passed",
        evidence: `Approved ${gate} evidence.`,
      },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  const request = { ...target, expectedParentTaskId: parent.taskId };
  const complete = () =>
    host.handle({
      workspace,
      sessionId: parent.taskId,
      operation: { kind: "complete_worker", taskId },
    });
  return { target, request, complete };
}

for (const change of [
  "resumed",
  "resumed replay",
  "archived",
  "deleted",
  "reparented",
  "gates reset",
] as const) {
  test(`worker completion refuses a ${change} worker after the Host snapshot`, async () => {
    await withWorkerService(async ({ service, repo, published }) => {
      const { target, request, complete } = await readyWorker(service, repo);
      if (change === "resumed replay") await service.completeAppControlWorker(request);
      const unread = await repo.updateTaskState({ ...target, patch: { unreadAt: Date.now() } });
      const before = await repo.getTaskMeta(target);
      assert.ok(before);
      const original = service.completeAppControlWorker.bind(service);
      let admitted = 0;
      service.completeAppControlWorker = async (params) => {
        admitted += 1;
        // The Host has observed a terminal direct child. Mutate the real SQLite owner before
        // admitting its completion so a stale snapshot cannot authorize the write or replay.
        if (change === "resumed" || change === "resumed replay") {
          await repo.applyAgentPatch({
            ...target,
            patch: { status: "running", updatedAt: Date.now() + 10 },
          });
        } else if (change === "archived") {
          await repo.updateTaskState({ ...target, patch: { archived: true } });
        } else if (change === "deleted") {
          await repo.updateTaskState({ ...target, patch: { deleted: true } });
        } else {
          await repo.syncTaskMeta({
            meta: {
              ...before,
              ...(change === "reparented"
                ? { parentTaskId: "different-parent" }
                : { workerWorkflow: createAppControlWorkerWorkflow() }),
            },
          });
        }
        return original(params);
      };
      const publicationsBefore = published.length;
      const response = await complete();
      assert.equal(admitted, 1, "even an already completed snapshot must enter the writer");
      assert.equal(response.ok, false, JSON.stringify(response));
      assert.equal((response as { code: string }).code, "refused");
      assert.equal(published.length, publicationsBefore, "refusal must not publish success");
      const stored = (
        await repo.listTaskMetas({ workspacePath: LOCAL, includeDeleted: true })
      ).find((task) => task.taskId === target.taskId)!;
      assert.ok(stored);
      assert.equal(stored.completedAt, before.completedAt, "refusal must not change the done flag");
      assert.equal(stored.unreadAt, unread.unreadAt, "refusal must not clear unread state");
      if (change.startsWith("resumed")) assert.equal(stored.status, "running");
      if (change === "gates reset") assert.equal(stored.workerWorkflow?.records.length, 0);
      if (change === "reparented") assert.equal(stored.parentTaskId, "different-parent");
    });
  });
}

test("worker completion queued behind a status write revalidates after the writer drains", async () => {
  await withWorkerService(async ({ service, repo, published }) => {
    const { target, request } = await readyWorker(service, repo);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writer = repo as unknown as {
      enqueueWrite<T>(scope: typeof target, operation: () => Promise<T> | T): Promise<T>;
    };
    const blocker = writer.enqueueWrite(target, () => held);
    const resume = repo.applyAgentPatch({
      ...target,
      patch: { status: "running", updatedAt: Date.now() + 10 },
    });
    const completion = service.completeAppControlWorker(request);
    const refused = assert.rejects(completion, /terminal and every review gate/u);
    const publicationsBefore = published.length;
    release();
    await Promise.all([blocker, resume, refused]);
    const current = await repo.getTaskMeta(target);
    assert.equal(current?.status, "running");
    assert.equal(current?.completedAt ?? 0, 0);
    assert.equal(published.length, publicationsBefore);
  });
});

test("a stopped worker stays stopped across reopen and is listed as stopped, not completed", async () => {
  await withWorkerService(async ({ service, repo, databasePath }) => {
    const { target, request } = await readyWorker(service, repo);
    const stoppedAt = Date.now();
    await repo.applyAgentPatch({ ...target, patch: { status: "stopped", updatedAt: stoppedAt } });
    assert.equal((await repo.getTaskMeta(target))?.status, "stopped");
    // A later run-state snapshot only knows "completed"; it does not overwrite the stop.
    const current = (await repo.getTaskMeta(target))!;
    await repo.syncTaskMeta({ meta: { ...current, status: "completed", updatedAt: stoppedAt + 1_000 }, searchableText: "" });
    assert.equal((await repo.getTaskMeta(target))?.status, "stopped");
    const reopened = new TaskIndexRepo(databasePath);
    assert.equal((await reopened.getTaskMeta(target))?.status, "stopped");
    // A later turn's terminal transition records its own result.
    await reopened.applyAgentPatch({ ...target, patch: { status: "completed", updatedAt: stoppedAt + 2_000 } });
    assert.equal((await reopened.getTaskMeta(target))?.status, "completed");
    await reopened.applyAgentPatch({ ...target, patch: { status: "stopped", updatedAt: stoppedAt + 3_000 } });
    const host = createAppControlHost({ tasks: () => service, emit: () => undefined });
    const listed = await host.handle({
      workspace: { workspacePath: LOCAL, workspaceKey: LOCAL },
      sessionId: request.expectedParentTaskId,
      operation: { kind: "list_workers" },
    });
    assert.match(JSON.stringify(listed), /"status":"stopped"/u);
    assert.doesNotMatch(JSON.stringify(listed), /"status":"completed"/u);
  });
});

test("worker completion enforces canonical workspace identity, parent and tracked current gates", async () => {
  await withWorkerService(async ({ service, repo, published }) => {
    const { target, request } = await readyWorker(service, repo, REMOTE_ID);
    const publicationsBefore = published.length;
    await assert.rejects(
      service.completeAppControlWorker({ ...request, workspaceIdentity: undefined }),
      /No worker task/u,
    );
    await assert.rejects(
      service.completeAppControlWorker({ ...request, workspaceIdentity: `${REMOTE_ID}-other` }),
      /No worker task/u,
    );
    await assert.rejects(
      service.completeAppControlWorker({ ...request, expectedParentTaskId: "another-lead" }),
      /not a direct worker/u,
    );
    const ordinary = await service.createTask({
      workspacePath: LOCAL,
      parentTaskId: request.expectedParentTaskId,
    });
    await repo.applyAgentPatch({
      workspacePath: LOCAL,
      taskId: ordinary.taskId,
      patch: { status: "completed" },
    });
    const ordinaryPublications = published.length;
    await assert.rejects(
      service.completeAppControlWorker({
        workspacePath: LOCAL,
        taskId: ordinary.taskId,
        expectedParentTaskId: request.expectedParentTaskId,
      }),
      /terminal and every review gate/u,
    );
    assert.equal(published.length, ordinaryPublications);
    assert.equal((await repo.getTaskMeta(target))?.completedAt ?? 0, 0);
    assert.equal(
      published.slice(publicationsBefore).filter((event) => event.meta?.completedAt).length,
      0,
    );
    const completed = await service.completeAppControlWorker({
      ...request,
      workspaceIdentity: `  ${REMOTE_ID}  `,
    });
    assert.ok(completed.completedAt, "canonical identity trims whitespace before lookup");
  });
});

test("worker completion commits unread clearing once and preserves task metadata across reopen", async () => {
  await withWorkerService(async ({ service, repo, databasePath, published }) => {
    const { target, request } = await readyWorker(service, repo);
    await repo.updateTaskState({
      ...target,
      patch: {
        pinned: true,
        title: "Reviewed worker",
        titleOverridden: true,
        unreadAt: Date.now(),
      },
    });
    const before = await repo.getTaskMeta(target);
    assert.ok(before?.unreadAt);
    const publicationCount = published.length;
    const completed = await service.completeAppControlWorker(request);
    assert.ok(completed.completedAt);
    assert.equal(completed.unreadAt, undefined);
    assert.deepEqual(completed.workerWorkflow, before.workerWorkflow);
    assert.deepEqual(completed.workerStartReceipt, before.workerStartReceipt);
    assert.equal(completed.parentTaskId, before.parentTaskId);
    assert.equal(completed.model, before.model);
    assert.equal(completed.title, "Reviewed worker");
    assert.equal(published.length, publicationCount + 1);
    assert.equal(published.at(-1)?.reason, "task_meta_changed");
    assert.deepEqual(published.at(-1)?.meta, completed);
    const replay = await service.completeAppControlWorker(request);
    assert.equal(replay.completedAt, completed.completedAt);
    assert.equal(replay.updatedAt, completed.updatedAt);
    const reopened = new TaskIndexRepo(databasePath);
    try {
      assert.deepEqual(await reopened.getTaskMeta(target), completed);
      assert.equal(
        (await reopened.listTaskMetas({ workspacePath: LOCAL, pinned: true })).some(
          (task) => task.taskId === target.taskId,
        ),
        true,
      );
    } finally {
      reopened.close();
    }
  });
});

test("manual task completion still permits a running ordinary task without worker gates", async () => {
  await withWorkerService(async ({ service, repo }) => {
    const ordinary = await service.createTask({ workspacePath: LOCAL });
    const target = { workspacePath: LOCAL, taskId: ordinary.taskId };
    await repo.applyAgentPatch({ ...target, patch: { status: "running" } });
    await repo.updateTaskState({ ...target, patch: { unreadAt: Date.now() } });
    const completed = await service.setTaskCompleted({ ...target, completed: true });
    assert.equal(completed.status, "running");
    assert.equal(completed.workerWorkflow, undefined);
    assert.ok(completed.completedAt);
    assert.equal(completed.unreadAt, undefined);
    assert.equal((await repo.getTaskMeta(target))?.completedAt, completed.completedAt);
  });
});

test("failed worker completion rolls back the flag and unread write before any publication", async () => {
  await withWorkerService(async ({ service, repo, databasePath, published }) => {
    const { target, request } = await readyWorker(service, repo);
    await repo.updateTaskState({ ...target, patch: { unreadAt: Date.now() } });
    const before = await repo.getTaskMeta(target);
    const publicationsBefore = published.length;
    const observer = new DatabaseSync(databasePath);
    try {
      const escapedId = target.taskId.replaceAll("'", "''");
      observer.exec(`CREATE TRIGGER reject_worker_completion BEFORE UPDATE ON tasks
        WHEN NEW.task_id = '${escapedId}' BEGIN SELECT RAISE(ABORT, 'injected completion write failure'); END`);
      await assert.rejects(
        service.completeAppControlWorker(request),
        /injected completion write failure/u,
      );
      assert.deepEqual(await repo.getTaskMeta(target), before);
      assert.equal(published.length, publicationsBefore);
      observer.exec("DROP TRIGGER reject_worker_completion");
      const completed = await service.completeAppControlWorker(request);
      assert.ok(
        completed.completedAt,
        "rollback releases the transaction for a later approved retry",
      );
      assert.equal(completed.unreadAt, undefined);
      assert.equal(published.length, publicationsBefore + 1);
    } finally {
      observer.close();
    }
  });
});

test("row3222: worker parent is forwarded to the runtime session owner, not only the sidebar", async () => {
  await withWorkerService(async ({ service, created }) => {
    const parent = await service.createTask({ workspacePath: LOCAL });
    await service.createTask({
      workspacePath: LOCAL, parentTaskId: parent.taskId,
      workerStartReceipt: { requestId: "child", fingerprint: "a".repeat(64), traceId: "first-input" },
      externalAgent: { agentId: "installed-pi", useWorktree: true },
    });
    assert.equal(created.at(-1)?.parentSessionId, parent.taskId);
    assert.deepEqual(created.at(-1)?.externalAgent, { agentId: "installed-pi", useWorktree: true });
  });
});


test("worker recovery initialization keeps the remote workspace identity at the index boundary", async () => {
  await withWorkerService(async ({ service, repo }) => {
    const list = repo.listTaskMetas.bind(repo);
    const selected: Array<Parameters<typeof repo.listTaskMetas>[0]> = [];
    repo.listTaskMetas = async params => { selected.push(params); return list(params); };
    await service.initialize({ workspacePath: LOCAL, workspaceIdentity: REMOTE_ID });
    assert.ok(selected.some(scope => scope.provider === "orvlet" && scope.archived === false));
    assert.ok(selected.every(scope => scope.workspaceIdentity === REMOTE_ID),
      "Opening a remote workspace must not recover local assignments at the same path");
  });
});


test("desktop runtime availability starts saved worker recovery without explicit initialize", async () => {
  await withWorkerService(async ({repo, runtimeAvailable}) => {
    const list = repo.listTaskMetas.bind(repo);
    const scopes: Array<Parameters<typeof repo.listTaskMetas>[0]> = [];
    repo.listTaskMetas = async scope => { scopes.push(scope); return list(scope); };
    runtimeAvailable({workspacePath: LOCAL, workspaceIdentity: REMOTE_ID});
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(scopes.some(scope => scope.workspaceIdentity === REMOTE_ID && scope.archived === false),
      "Desktop runtime availability must invoke the saved-assignment recovery owner");
  });
});

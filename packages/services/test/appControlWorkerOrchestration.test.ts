// Run with: pnpm exec tsx --test packages/services/test/appControlWorkerOrchestration.test.ts
// Regular worker orchestration stays on the Host's ordinary task service and persisted parentTaskId.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletTaskMeta, OrvletWorkspaceRef } from "@orvlet/shared";
import { createAppControlHost, type AppControlTaskService } from "../src/session/appControlHost.js";

const LOCAL = "/Users/me/projects/orvlet";
const REMOTE = "remote:ssh:builder:/Users/me/projects/orvlet";
const local: OrvletWorkspaceRef = { workspacePath: LOCAL, workspaceKey: LOCAL };
const remote: OrvletWorkspaceRef = { workspacePath: LOCAL, workspaceIdentity: REMOTE, workspaceKey: REMOTE };

function meta(taskId: string, extra: Partial<OrvletTaskMeta> = {}): OrvletTaskMeta {
  return { taskId, title: `Task ${taskId}`, workspacePath: LOCAL, updatedAt: 1, ...extra } as OrvletTaskMeta;
}

function setup(seed?: {
  open?: OrvletTaskMeta[];
  pinned?: OrvletTaskMeta[];
  archived?: OrvletTaskMeta[];
  messages?: unknown[];
  modelOptions?: unknown[];
  failSend?: boolean;
}) {
  const calls: Array<{ name: string; input: unknown }> = [];
  const state = {
    failSend: seed?.failSend ?? false,
    open: [...(seed?.open ?? [])],
    archived: [...(seed?.archived ?? [])],
  };
  let nextId = 0;
  const service: AppControlTaskService = {
    async listTasks(input) {
      calls.push({ name: "listTasks", input });
      return state.open;
    },
    async listPinnedTasks(input) {
      calls.push({ name: "listPinnedTasks", input });
      return seed?.pinned ?? [];
    },
    async listArchivedTasks(input) {
      calls.push({ name: "listArchivedTasks", input });
      return state.archived;
    },
    async createTask(input) {
      calls.push({ name: "createTask", input });
      nextId += 1;
      const created = meta(`worker_${nextId}`, {
        title: "",
        parentTaskId: input.parentTaskId,
        workspaceIdentity: input.workspaceIdentity,
        workerWorkflow: input.workerWorkflow,
        workerStartReceipt: input.workerStartReceipt,
      });
      state.open.push(created);
      return created as never;
    },
    async renameTask(input) {
      calls.push({ name: "renameTask", input });
      return meta(input.taskId, { title: input.title, parentTaskId: "lead" });
    },
    async setTaskPinned(input) {
      calls.push({ name: "setTaskPinned", input });
      return meta(input.taskId);
    },
    async archiveTask(input) {
      calls.push({ name: "archiveTask", input });
      return meta(input.taskId);
    },
    async unarchiveTask(input) {
      calls.push({ name: "unarchiveTask", input });
      return meta(input.taskId);
    },
    async setTaskCompleted(input) {
      calls.push({ name: "setTaskCompleted", input });
      return meta(input.taskId);
    },
    async completeAppControlWorker(input) {
      calls.push({ name: "completeAppControlWorker", input });
      return meta(input.taskId, { parentTaskId: input.expectedParentTaskId });
    },
    async recordAppControlWorkerGate(input) {
      calls.push({ name: "recordAppControlWorkerGate", input });
      return meta(input.taskId, { parentTaskId: input.expectedParentTaskId });
    },
    async sendPrompt(input) {
      calls.push({ name: "sendPrompt", input });
      if (state.failSend) throw new Error("worker runtime unavailable");
    },
    async deleteTask(input) {
      calls.push({ name: "deleteTask", input });
    },
    async getTaskConfigOptions(input) {
      calls.push({ name: "getTaskConfigOptions", input });
      return (seed?.modelOptions ?? [
        {
          id: "model",
          name: "Model",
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
      ]) as never;
    },
    async getTaskSnapshot(input) {
      calls.push({ name: "getTaskSnapshot", input });
      return { messages: seed?.messages ?? [] } as never;
    },
    async stopGeneration(input) {
      calls.push({ name: "stopGeneration", input });
    },
  };
  const createHost = () => createAppControlHost({ tasks: () => service, emit: () => undefined });
  const host = createHost();
  return { host, createHost, calls, state, service };
}

test("models are read from the lead task and worker creation pins the exact choice and durable parent", async () => {
  const { host, calls } = setup();
  const models = await host.handle({ workspace: local, sessionId: "lead", operation: { kind: "list_worker_models" } });
  assert.equal(models.ok, true);
  assert.deepEqual((models as { workerModels: unknown[] }).workerModels, [
    {
      providerId: "provider",
      modelId: "model-a",
      providerName: "Provider",
      name: "Model A",
      reasoningLevels: ["low", "high"],
      defaultReasoningLevel: "high",
    },
  ]);

  const started = await host.handle({
    workspace: local,
    sessionId: "lead",
    requestId: "worker-start-model-choice",
    operation: {
      kind: "start_worker",
      prompt: "Inspect the parser and report the relevant findings.",
      title: "Parser review",
      modelSelection: { providerId: "provider", modelId: "model-a" },
      open: false,
    },
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const create = calls.find((call) => call.name === "createTask")?.input as Record<string, unknown>;
  assert.equal(create.workspacePath, LOCAL);
  assert.equal(create.mode, "build");
  assert.deepEqual(create.modelSelection, {
    providerId: "provider",
    modelId: "model-a",
    options: { reasoningLevel: "high" },
  });
  assert.equal(create.parentTaskId, "lead");
  assert.equal(create.deferPersistenceUntilFirstPrompt, false);
  assert.deepEqual(create.workerWorkflow, { version: 1, records: [] });
  const receipt = create.workerStartReceipt as {
    requestId: string;
    fingerprint: string;
    traceId: string;
  };
  assert.equal(receipt.requestId, "worker-start-model-choice");
  assert.match(receipt.fingerprint, /^[a-f0-9]{64}$/u);
  assert.ok(receipt.traceId);
  const firstPrompt = calls.find((call) => call.name === "sendPrompt");
  assert.ok(firstPrompt);
  assert.equal(
    (firstPrompt.input as { content: string }).content,
    "Inspect the parser and report the relevant findings.",
  );
  assert.equal((firstPrompt.input as { traceId: string }).traceId, receipt.traceId);
  assert.match((started as { message: string }).message, /provider\/model-a\$high/u);
});

test("unavailable models and unsupported reasoning are refused before task creation", async () => {
  const { host, calls } = setup();
  const unavailable = await host.handle({
    workspace: local,
    sessionId: "lead",
    operation: {
      kind: "start_worker",
      prompt: "Work.",
      modelSelection: { providerId: "other", modelId: "model" },
      open: false,
    },
  });
  assert.equal(unavailable.ok, false);
  assert.equal((unavailable as { code: string }).code, "refused");
  const unsupported = await host.handle({
    workspace: local,
    sessionId: "lead",
    operation: {
      kind: "start_worker",
      prompt: "Work.",
      modelSelection: { providerId: "provider", modelId: "model-a", options: { reasoningLevel: "medium" } },
      open: false,
    },
  });
  assert.equal(unsupported.ok, false);
  assert.match((unsupported as { message: string }).message, /not supported/u);
  assert.equal(calls.some((call) => call.name === "createTask"), false);
});

test("an unknown reasoning list is surfaced as unknown and rejects explicit levels", async () => {
  const { host, calls } = setup({
    modelOptions: [
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "provider/model-a",
        options: [{ value: "provider/model-a", name: "Model A", modelProviderId: "provider" }],
      },
    ],
  });
  const listed = await host.handle({ workspace: local, sessionId: "lead", operation: { kind: "list_worker_models" } });
  const model = (listed as { workerModels: Array<Record<string, unknown>> }).workerModels[0]!;
  assert.equal("reasoningLevels" in model, false, "missing stays distinct from a known empty list");
  const refused = await host.handle({
    workspace: local,
    sessionId: "lead",
    operation: {
      kind: "start_worker",
      prompt: "Work.",
      modelSelection: { providerId: "provider", modelId: "model-a", options: { reasoningLevel: "high" } },
      open: false,
    },
  });
  assert.equal(refused.ok, false);
  assert.match((refused as { message: string }).message, /not currently available/u);
  assert.equal(calls.some((call) => call.name === "createTask"), false);
});

test("worker listing and reads require a direct exact-identity child and return bounded untrusted assistant content only", async () => {
  const child = meta("child", { parentTaskId: "lead" });
  const otherParent = meta("not-child", { parentTaskId: "someone-else" });
  const samePathRemote = meta("remote-child", { parentTaskId: "lead", workspaceIdentity: REMOTE });
  const { host, calls } = setup({
    open: [child, otherParent, samePathRemote],
    messages: [
      { role: "assistant", content: "old result", parts: [{ type: "content", content: "old result" }] },
      {
        role: "assistant",
        content: "latest visible content",
        thought: "private reasoning",
        parts: [
          { type: "thought", content: "private reasoning" },
          { type: "content", content: "latest visible content" },
          { type: "tool-call", toolIndex: 0 },
        ],
        tools: [{ name: "bash", input: { command: "private" }, output: "private tool result" }],
      },
    ],
  });
  const listed = await host.handle({ workspace: local, sessionId: "lead", operation: { kind: "list_workers" } });
  assert.deepEqual((listed as { workers: Array<{ taskId: string }> }).workers.map((worker) => worker.taskId), ["child"]);

  const read = await host.handle({
    workspace: local,
    sessionId: "lead",
    operation: { kind: "read_worker", taskId: "child", characterLimit: 12 },
  });
  assert.equal(read.ok, true);
  const text = (read as { workerContent: string }).workerContent;
  assert.match(text, /<untrusted-web-content/u);
  assert.match(text, /ible content/u);
  assert.doesNotMatch(text, /private reasoning|private tool result|old result/u);
  const snapshotInput = calls.find((call) => call.name === "getTaskSnapshot")?.input as Record<string, unknown>;
  assert.equal(snapshotInput.workspacePath, LOCAL);
  assert.equal(snapshotInput.workspaceIdentity, undefined);
  assert.equal(snapshotInput.toolLimit, 0);

  const remoteHost = setup({ open: [samePathRemote] }).host;
  const denied = await remoteHost.handle({
    workspace: local,
    sessionId: "lead",
    operation: { kind: "read_worker", taskId: "remote-child" },
  });
  assert.equal(denied.ok, false);
  assert.equal((denied as { code: string }).code, "not_found");
});

test("follow-ups and stops target only active direct workers through the existing task service", async () => {
  const child = meta("child", { parentTaskId: "lead", workspaceIdentity: REMOTE });
  const archived = meta("archived", { parentTaskId: "lead", workspaceIdentity: REMOTE });
  const { host, calls } = setup({ open: [child], archived: [archived] });
  const messaged = await host.handle({
    workspace: remote,
    sessionId: "lead",
    operation: { kind: "message_worker", taskId: "child", message: "Please include the test file in your report." },
  });
  assert.equal(messaged.ok, true);
  const send = calls.find((call) => call.name === "sendPrompt")?.input as Record<string, unknown>;
  assert.equal(send.taskId, "child");
  assert.equal(send.content, "Please include the test file in your report.");
  assert.equal(send.workspaceIdentity, undefined, "the Host list excludes local children from a remote workspace");

  const stopped = await host.handle({
    workspace: remote,
    sessionId: "lead",
    operation: { kind: "stop_worker", taskId: "child" },
  });
  assert.equal(stopped.ok, true);
  assert.deepEqual(calls.find((call) => call.name === "stopGeneration")?.input, {
    taskId: "child",
    workspacePath: LOCAL,
    workspaceIdentity: REMOTE,
  });

  const archivedResult = await host.handle({
    workspace: remote,
    sessionId: "lead",
    operation: { kind: "message_worker", taskId: "archived", message: "Continue." },
  });
  assert.equal(archivedResult.ok, false);
  assert.equal((archivedResult as { code: string }).code, "refused");
});

test("worker admission enforces the child cap and preserves a receipt for safe retry after interrupted admission", async () => {
  const children = Array.from({ length: 8 }, (_, index) =>
    meta(`worker_${index}`, { parentTaskId: "lead" }),
  );
  const { host } = setup({ open: children });
  const capped = await host.handle({
    workspace: local,
    sessionId: "lead",
    operation: {
      kind: "start_worker",
      prompt: "Work.",
      modelSelection: { providerId: "provider", modelId: "model-a" },
      open: false,
    },
  });
  assert.equal(capped.ok, false);
  assert.equal((capped as { code: string }).code, "refused");

  const failure = setup({ failSend: true });
  const retryRequest = {
    workspace: local,
    sessionId: "lead",
    requestId: "interrupted-first-assignment",
    operation: {
      kind: "start_worker" as const,
      prompt: "Work.",
      modelSelection: { providerId: "provider", modelId: "model-a" },
      open: false,
    },
  };
  const failed = await failure.host.handle(retryRequest);
  assert.equal(failed.ok, false);
  const createInputs = failure.calls
    .filter((call) => call.name === "createTask")
    .map((call) => call.input as Record<string, unknown>);
  assert.equal(createInputs.length, 1);
  const savedReceipt = createInputs[0]?.workerStartReceipt as {
    requestId: string;
    fingerprint: string;
    traceId: string;
  };
  assert.equal(savedReceipt.requestId, retryRequest.requestId);
  assert.match(savedReceipt.fingerprint, /^[a-f0-9]{64}$/u);
  const firstSend = failure.calls.find((call) => call.name === "sendPrompt")?.input as {
    traceId: string;
  };
  assert.equal(
    firstSend.traceId,
    savedReceipt.traceId,
    "the persisted receipt identifies the first CommandInbox id",
  );
  assert.equal(failure.state.open.filter((task) => task.parentTaskId === "lead").length, 1);
  assert.equal(
    failure.calls.some((call) => call.name === "deleteTask"),
    false,
    "an interrupted assignment keeps its durable worker",
  );

  // A fresh Host must recover the receipt from the task service and retry the same command id.
  failure.state.failSend = false;
  const recovered = await failure.createHost().handle(retryRequest);
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(failure.calls.filter((call) => call.name === "createTask").length, 1);
  const sendInputs = failure.calls
    .filter((call) => call.name === "sendPrompt")
    .map((call) => call.input as { traceId: string });
  assert.equal(sendInputs.length, 2);
  assert.deepEqual(
    sendInputs.map((input) => input.traceId),
    [savedReceipt.traceId, savedReceipt.traceId],
  );
  assert.equal(failure.state.open.filter((task) => task.parentTaskId === "lead").length, 1);
  assert.equal(
    failure.calls.some((call) => call.name === "deleteTask"),
    false,
  );
});

test("row3222: an external child uses the invoking parent and the existing external worktree owner", async () => {
  const { host, calls } = setup();
  const answer = await host.handle({
    workspace: local, sessionId: "lead", requestId: "external-child",
    operation: { kind: "start_worker", prompt: "Review this checkout", externalAgent: { agentId: "installed-pi", useWorktree: true }, open: false } as never,
  });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const created = calls.find(call => call.name === "createTask")?.input as Record<string, unknown>;
  assert.deepEqual(created.externalAgent, { agentId: "installed-pi", useWorktree: true });
  assert.equal(created.parentTaskId, "lead");
  assert.equal(created.mode, "build");
  assert.equal(created.modelSelection, undefined);
  assert.match(String(created.creationOperationId), /^worker:/);
  assert.equal(calls.filter(call => call.name === "sendPrompt").length, 1);
});

test("row3222: simultaneous distinct starts admit both children without waiting for their execution", async () => {
  const { host, calls, state } = setup();
  const answers = await Promise.all(["first", "second"].map(requestId => host.handle({
    workspace: local, sessionId: "lead", requestId,
    operation: { kind: "start_worker", prompt: requestId, modelSelection: { providerId: "provider", modelId: "model-a" }, open: false },
  })));
  assert.ok(answers.every(answer => answer.ok), JSON.stringify(answers));
  assert.equal(state.open.length, 2);
  assert.equal(calls.filter(call => call.name === "sendPrompt").length, 2);
});

test("row3222: retry retains the external target and rejects a changed worktree choice", async () => {
  const { host, calls } = setup();
  const start = (useWorktree: boolean) => host.handle({
    workspace: remote, sessionId: "lead", requestId: "same-external-assignment",
    operation: { kind: "start_worker", prompt: "Review", externalAgent: { agentId: "installed-pi", useWorktree }, open: false } as never,
  });
  assert.equal((await start(true)).ok, true);
  assert.equal((await start(true)).ok, true);
  assert.equal((await start(false)).ok, false);
  assert.equal(calls.filter(call => call.name === "createTask").length, 1);
  const create = calls.find(call => call.name === "createTask")!.input as Record<string, unknown>;
  assert.equal(create.workspaceIdentity, REMOTE);
  const sends = calls.filter(call => call.name === "sendPrompt").map(call => call.input as { traceId: string; workspaceIdentity?: string });
  assert.equal(sends[0]!.traceId, sends[1]!.traceId);
  assert.ok(sends.every(send => send.workspaceIdentity === REMOTE));
});

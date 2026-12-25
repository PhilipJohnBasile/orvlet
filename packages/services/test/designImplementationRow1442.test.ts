import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createArtifactStore } from "../src/artifacts/artifactStore.js";
import { withDesignDocuments } from "../src/artifacts/designDocuments.js";
import { validateDesignImplementationSelection } from "../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/commands/design-implementation.js";
import { V4CommandExecutor } from "../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/commands/executor.js";
import { createConversationV4Gateway } from "../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/v4-bridge.js";
import { CommandInbox } from "../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/command-inbox.js";
import { parseCommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildDesignImplementationPrompt,
  matchesDesignImplementationScope,
} from "@orvlet/shared/design-canvas";

async function fixture(t: test.TestContext, workspaceIdentity?: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-design-choice-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, "project");
  await mkdir(project);
  const store = withDesignDocuments(
    createArtifactStore({ rootDir: join(dir, "store") }),
    async (p) =>
      p.taskId === "task" &&
      p.workspacePath === project &&
      p.workspaceIdentity === workspaceIdentity,
  );
  const prototype = join(project, "alternative-b.html"),
    decision = join(project, "decision.md");
  await writeFile(prototype, "<!doctype html><h1>Alternative B</h1>");
  await writeFile(decision, "# Decision\nChoose B for its readable navigation.");
  const a = (await store.captureVersion({ taskId: "task", path: prototype })).artifact;
  const d = (await store.captureVersion({ taskId: "task", path: decision })).artifact;
  const params = {
    taskId: "task",
    workspacePath: project,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    artifactId: a.artifactId,
    versionHash: a.latestVersionHash,
    device: "phone" as const,
    decisionArtifactId: d.artifactId,
    decisionVersionHash: d.latestVersionHash,
  };
  const selection = await store.prepareDesignImplementation!(params);
  return { dir, project, store, prototype, decision, a, d, params, selection };
}

test("a task can prepare its exact saved HTML alternative and decision document", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-design-handoff-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = join(dir, "project");
  await mkdir(project);
  const store = withDesignDocuments(
    createArtifactStore({ rootDir: join(dir, "store") }),
    async ({ taskId, workspacePath }) => taskId === "task" && workspacePath === project,
  );
  const prototype = join(project, "alternative-b.html");
  const decision = join(project, "decision.md");
  await writeFile(prototype, "<!doctype html><h1>Alternative B</h1>");
  await writeFile(decision, "# Decision\nChoose B for its readable navigation.");
  const a = (await store.captureVersion({ taskId: "task", path: prototype })).artifact;
  const d = (await store.captureVersion({ taskId: "task", path: decision })).artifact;
  assert.equal(
    typeof store.prepareDesignImplementation,
    "function",
    "the owning artifact service must prepare the selected snapshot",
  );
  const selection = await store.prepareDesignImplementation!({
    taskId: "task",
    workspacePath: project,
    artifactId: a.artifactId,
    versionHash: a.latestVersionHash,
    device: "phone",
    decisionArtifactId: d.artifactId,
    decisionVersionHash: d.latestVersionHash,
  });
  assert.equal(selection.prototype.versionHash, a.latestVersionHash);
  assert.equal(selection.frame.id, "phone");
  assert.equal(selection.decision.versionHash, d.latestVersionHash);
});

for (const kind of [
  "prototype change",
  "decision change",
  "prototype removed",
  "decision removed",
  "symlink escape",
] as const) {
  test(`${kind} refuses a prepared handoff before Core admission`, async (t) => {
    const f = await fixture(t);
    if (kind === "prototype change")
      await writeFile(f.prototype, "<!doctype html><h1>New alternative</h1>");
    if (kind === "decision change") await writeFile(f.decision, "# New decision");
    if (kind === "prototype removed") await rm(f.prototype);
    if (kind === "decision removed") await rm(f.decision);
    if (kind === "symlink escape") {
      const outside = join(f.dir, "outside.html");
      await writeFile(outside, "<!doctype html><h1>Alternative B</h1>");
      await rm(f.prototype);
      await symlink(outside, f.prototype);
    }
    const calls: string[] = [];
    const record = {
      app: {
        sessionId: "task",
        sendInput: async () => {
          calls.push("input");
        },
      },
      workspace: { workspacePath: f.project },
      persistence: "immediate",
    };
    const executor = new V4CommandExecutor({
      getRecord: () => record,
      ensureModelReady: async () => {
        calls.push("model");
      },
    } as never);
    const envelope = {
      commandId: "c",
      clientId: "client",
      sessionId: "task",
      issuedAt: Date.now(),
      type: "sendDesignImplementation",
      payload: {
        text: "Implement B",
        selectedDesign: f.selection,
        requestedDelivery: "startNow",
        heldQueueDisposition: "clearQueueAndSend",
      },
    } as const;
    const inbox = new CommandInbox({ getRevision: () => 1, getLogEpoch: () => "epoch" });
    const admitted = await inbox.handle(envelope);
    assert.equal(admitted.kind, "execute");
    if (admitted.kind !== "execute") return;
    try {
      await assert.rejects(executor.execute(admitted.envelope), {
        reasonCode: "guard.designSelectionStale",
      });
      assert.deepEqual(calls, [], "no model, queue clear, preemption or input is reached");
    } finally {
      admitted.settle({ status: "rejected", reasonCode: "guard.designSelectionStale" });
    }
    const retry = await inbox.handle(envelope);
    assert.equal(retry.kind, "ack", "the existing command gate settles without a second admission");
  });
}

test("selection preparation refuses uncaptured edits and stale captured versions", async (t) => {
  const f = await fixture(t);
  await writeFile(f.prototype, "<!doctype html><h1>Changed</h1>");
  await assert.rejects(f.store.prepareDesignImplementation!(f.params), /changed/);
  await f.store.captureVersion({ taskId: "task", path: f.prototype });
  await assert.rejects(f.store.prepareDesignImplementation!(f.params), /version changed/);
});

test("same path with another remote owner and another task fail closed", async (t) => {
  const identity = "remote:ssh:owner-a:/project";
  const f = await fixture(t, identity);
  await validateDesignImplementationSelection(f.selection, {
    taskId: "task",
    workspacePath: f.project,
    workspaceIdentity: identity,
  });
  for (const owner of [
    { taskId: "other", workspacePath: f.project, workspaceIdentity: identity },
    { taskId: "task", workspacePath: f.project, workspaceIdentity: "remote:ssh:owner-b:/project" },
    { taskId: "task", workspacePath: f.project },
  ])
    await assert.rejects(validateDesignImplementationSelection(f.selection, owner), {
      reasonCode: "guard.designSelectionOwner",
    });
  await assert.rejects(
    f.store.prepareDesignImplementation!({
      ...f.params,
      workspaceIdentity: "remote:ssh:owner-b:/project",
    }),
    /does not belong/,
  );
  assert.equal(
    matchesDesignImplementationScope(
      { ...f.selection, remoteSessionId: "old" },
      {
        taskId: "task",
        workspacePath: f.project,
        workspaceIdentity: identity,
        remoteSessionId: "new",
      },
    ),
    false,
  );
});

test("valid selection passes immutable design and decision context to ordinary input", async (t) => {
  const f = await fixture(t);
  const accepted: Array<{ input: unknown; options: unknown }> = [];
  const permissions = { sentinel: "existing approvals" };
  const record = {
    app: {
      sessionId: "task",
      getModel: () => "test/model",
      permissionPolicy: permissions,
      sendInput: async (input: unknown, options: unknown) => {
        accepted.push({ input, options });
        return { kind: "queued" };
      },
    },
    workspace: { workspacePath: f.project },
    persistence: "immediate",
  };
  const executor = new V4CommandExecutor({ getRecord: () => record } as never);
  const envelope = {
    commandId: "accepted",
    clientId: "client",
    sessionId: "task",
    issuedAt: Date.now(),
    type: "sendDesignImplementation",
    payload: {
      text: "Implement B",
      selectedDesign: f.selection,
      modelSelection: { providerId: "synthetic", modelId: "synthetic" },
      requestedDelivery: "queue",
    },
  } as const;
  assert.equal(parseCommandEnvelope(envelope).ok, true);
  const result = await executor.execute(envelope);
  assert.equal(result?.type, "inputAccepted");
  assert.equal(accepted.length, 1);
  const expected = buildDesignImplementationPrompt("Implement B", f.selection);
  assert.equal((accepted[0]!.input as { text: string }).text, expected);
  assert.match(expected, /Alternative B/);
  assert.ok(
    expected.endsWith("Implement B"),
    "existing trailing composer contexts stay at the end",
  );
  assert.match(expected, /Phone 390×844/);
  assert.ok(expected.includes(f.a.latestVersionHash));
  assert.ok(expected.includes(f.d.latestVersionHash));
  assert.equal(record.app.permissionPolicy, permissions);
});

test("the handoff command requires a typed bounded reference", async (t) => {
  const f = await fixture(t);
  const envelope = {
    commandId: "c",
    clientId: "client",
    sessionId: "task",
    issuedAt: Date.now(),
    type: "sendDesignImplementation",
    payload: { text: "Implement B", selectedDesign: f.selection },
  };
  assert.equal(parseCommandEnvelope(envelope).ok, true);
  assert.equal(parseCommandEnvelope({ ...envelope, payload: { text: "Implement B" } }).ok, false);
  assert.equal(
    parseCommandEnvelope({
      ...envelope,
      payload: {
        ...envelope.payload,
        selectedDesign: { ...f.selection, frame: { id: "unknown" } },
      },
    }).ok,
    false,
  );
  await assert.rejects(
    validateDesignImplementationSelection(
      { ...f.selection, prototype: { ...f.selection.prototype, entryText: "Fabricated context" } },
      { taskId: "task", workspacePath: f.project },
    ),
    { reasonCode: "guard.designSelectionStale" },
  );
});

test("a file changed during model readiness is refused immediately before Core input", async (t) => {
  const f = await fixture(t);
  let inputs = 0;
  const record = {
    app: {
      sessionId: "task",
      getModel: () => "test/model",
      sendInput: async () => {
        inputs++;
        return { kind: "queued" };
      },
    },
    workspace: { workspacePath: f.project },
    persistence: "deferred",
  };
  const executor = new V4CommandExecutor({
    getRecord: () => record,
    ensureModelReady: async () => {
      await writeFile(f.prototype, "<!doctype html><h1>Changed during readiness</h1>");
    },
  } as never);
  await assert.rejects(
    executor.execute({
      commandId: "race",
      clientId: "client",
      sessionId: "task",
      issuedAt: Date.now(),
      type: "sendDesignImplementation",
      payload: {
        text: "Implement B",
        selectedDesign: f.selection,
        modelSelection: { providerId: "synthetic", modelId: "synthetic" },
      },
    }),
    { reasonCode: "guard.designSelectionStale" },
  );
  assert.equal(inputs, 0);
  assert.equal(record.persistence, "deferred");
});

for (const scenario of ["valid", "stale", "subagent"] as const) {
  test(`primary gateway ${scenario === "valid" ? "records immutable design text through ordinary ledger before input" : `refuses ${scenario} selection before ledger admission`}`, async (t) => {
    const f = await fixture(t);
    const calls: string[] = [];
    const saved: Array<{ payload: { text: string; sourceCommandType: string } }> = [];
    const app = {
      sessionId: "task",
      externalAgent: { id: "synthetic-acp", binding: () => ({ agentId: "synthetic-acp" }) },
      getModel: () => "",
      getMode: () => "build",
      listModels: () => [],
      runtime: { getSessionModelSelection: () => null, getPlanEnabled: () => false },
      sendInput: async () => {
        calls.push("input");
        return { kind: "queued" };
      },
    };
    const record = {
      app,
      workspace: { workspacePath: f.project, workspaceKey: f.project },
      persistence: "immediate",
      taskType: scenario === "subagent" ? "subagent_child" : "interactive",
    };
    const context = {
      sessions: new Map([["task", record]]),
      deps: {
        env: { HOME: f.dir, ORVLET_HOME: f.dir },
        sessionStore: {
          getSession: async () => null,
          messages: async () => [],
          sessionEntries: async () => [],
          getSessionInputs: async () => [],
          saveSessionInput: async (input: (typeof saved)[number]) => {
            calls.push("ledger");
            saved.push(input);
          },
        },
      },
      notify() {},
    };
    const gateway = createConversationV4Gateway(context as never);
    Object.assign(context, { v4Gateway: gateway });
    t.after(() => gateway.dispose());
    if (scenario === "stale")
      await writeFile(f.prototype, "<!doctype html><h1>Changed after choice</h1>");
    const ack = await gateway.handleCommand({
      commandId: "primary",
      clientId: "client",
      sessionId: "task",
      issuedAt: Date.now(),
      type: "sendDesignImplementation",
      payload: { text: "Implement B", selectedDesign: f.selection, requestedDelivery: "queue" },
    });
    if (scenario !== "valid") {
      assert.equal(
        ack.reasonCode,
        scenario === "subagent" ? "guard.subagentReadOnly" : "guard.designSelectionStale",
        JSON.stringify(ack),
      );
      assert.deepEqual(calls, [], "no durable input or model/Core admission is created");
    } else {
      assert.equal(ack.status, "accepted", JSON.stringify(ack));
      assert.deepEqual(calls, ["ledger", "input"]);
      assert.equal(saved[0]!.payload.sourceCommandType, "sendDesignImplementation");
      assert.equal(
        saved[0]!.payload.text,
        buildDesignImplementationPrompt("Implement B", f.selection),
      );
    }
  });
}

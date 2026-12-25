// Run with: pnpm exec tsx --test packages/services/test/computerUsePermissionGate.row1371.test.ts
// Row 1371 (specs/agent-computer-browser-v153-row1371.md, specs/computer-use.md "Settings"): the
// agent, the bot included, uses this Mac only with the user's permission. The Local Host's
// interaction/computerUseExecute route reads the user's Computer Use setting at request time and
// never forwards an action to Main while it is off or for a remote workspace. Per-app approvals
// are decided in the agent runtime before this route (tests/standalone-computer-use.test.ts).
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { ComputerUseExecuteResult, OrvletProtocolMessage } from "@orvlet/shared";
import {
  createOrvletAgentService,
  type OrvletComputerUseExecutor,
} from "../src/orvlet-agent/orvletAgentService.js";
import { OrvletAgentProcessManager } from "../src/orvlet-agent/orvletAgentProcessManager.js";
import { OrvletProtocolClient } from "../src/orvlet-agent/orvletProtocolClient.js";
import type {
  OrvletProtocolTransport,
  OrvletProtocolTransportClosedEvent,
} from "../src/orvlet-agent/orvletProtocolTransport.js";

const workspacePath = "/Users/example/.orvlet/workspace/default";
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function memoryClient() {
  const incoming = new Emitter<OrvletProtocolMessage>();
  const closed = new Emitter<OrvletProtocolTransportClosedEvent>();
  const sent: OrvletProtocolMessage[] = [];
  const transport: OrvletProtocolTransport = {
    kind: "memory",
    onMessage: incoming.event,
    onClose: closed.event,
    async send(message) {
      sent.push(message);
      if ("method" in message && "id" in message && message.method === "session/list") {
        queueMicrotask(() => incoming.fire({ id: message.id, result: { sessions: [] } }));
      }
    },
    dispose() {
      incoming.dispose();
      closed.dispose();
    },
  };
  return { client: new OrvletProtocolClient(transport), incoming, sent };
}

type Executed = Parameters<OrvletComputerUseExecutor["execute"]>[0];

function recordingExecutor() {
  const calls: Executed[] = [];
  const executor: OrvletComputerUseExecutor = {
    async execute(input) {
      calls.push(input);
      return { ok: true, result: { opened: input.command.method } };
    },
  };
  return { executor, calls };
}

async function harness(options: Parameters<typeof createOrvletAgentService>[0]) {
  const memory = memoryClient();
  const existing = mock.method(OrvletAgentProcessManager.prototype, "getExistingClient", () => memory.client);
  const service = createOrvletAgentService(options);
  await service.listSessions({ workspacePath, runtimePolicy: "existing-only" });
  let next = 0;
  /** Sends one agent → Host request and returns the Host's reply. */
  const execute = async (params: Record<string, unknown>): Promise<ComputerUseExecuteResult> => {
    const id = `wire-${++next}`;
    memory.incoming.fire({ id, method: "interaction/computerUseExecute", params });
    for (let attempt = 0; attempt < 100; attempt++) {
      const reply = memory.sent.find((message) => "id" in message && message.id === id && "result" in message);
      if (reply && "result" in reply) return reply.result as ComputerUseExecuteResult;
      await tick();
    }
    throw new Error(`no reply to ${id}`);
  };
  const dispose = async () => {
    existing.mock.restore();
    memory.client.dispose();
    await service.disposeAllAndWait();
  };
  return { execute, dispose };
}

const openTextEdit = {
  requestId: "cu-1",
  sessionId: "bot-task",
  workspaceKey: workspacePath,
  workspacePath,
  command: { method: "openApp", app: "TextEdit" },
};

test("while Computer Use is off the Host refuses every action and never reaches Main; Stop still does", async () => {
  const { executor, calls } = recordingExecutor();
  const policy = { enabled: false, allowedApps: [] as string[], readOnlyApps: [] as string[] };
  const host = await harness({ computerUseExecutor: executor, resolveComputerUsePolicy: async () => policy });
  try {
    const refused = await host.execute(openTextEdit);
    assert.deepEqual(refused, {
      ok: false,
      error: { code: "disabled", message: "Computer Use is turned off in Settings > Computer Use." },
      allowedApps: [],
      readOnlyApps: [],
      deniedApps: [],
    });
    assert.equal(calls.length, 0, "no action reaches Main while the setting is off");

    // Cancelling an earlier request is not an action on the Mac; it must reach Main so Stop works.
    const cancelled = await host.execute({
      requestId: "cu-2",
      sessionId: "bot-task",
      workspaceKey: workspacePath,
      command: { method: "cancelRequest", requestId: "cu-1" },
    });
    assert.equal(cancelled.ok, true);
    assert.deepEqual(calls.map((call) => call.command), [{ method: "cancelRequest", requestId: "cu-1" }]);

    // The setting is read at request time: turning it on applies to the next action.
    policy.enabled = true;
    policy.allowedApps = ["Notes"];
    const allowed = await host.execute(openTextEdit);
    assert.deepEqual(allowed, { ok: true, result: { opened: "openApp" }, allowedApps: ["Notes"], readOnlyApps: [], deniedApps: [] });
    assert.equal(calls.length, 2);
    assert.deepEqual(
      { sessionId: calls[1]!.sessionId, workspaceKey: calls[1]!.workspaceKey, workspacePath: calls[1]!.workspacePath, command: calls[1]!.command },
      { sessionId: "bot-task", workspaceKey: workspacePath, workspacePath, command: { method: "openApp", app: "TextEdit" } },
      "Main receives the acting task and its own workspace",
    );

    // Turning it off again refuses the next action at once.
    policy.enabled = false;
    const refusedAgain = await host.execute({ ...openTextEdit, requestId: "cu-3" });
    assert.equal(refusedAgain.ok, false);
    assert.equal(refusedAgain.ok === false && refusedAgain.error.code, "disabled");
    assert.equal(calls.length, 2);
  } finally {
    await host.dispose();
  }
});

test("a Host that cannot read the setting treats Computer Use as off", async () => {
  const { executor, calls } = recordingExecutor();
  const host = await harness({ computerUseExecutor: executor });
  try {
    const refused = await host.execute(openTextEdit);
    assert.equal(refused.ok === false && refused.error.code, "disabled");
    assert.equal(calls.length, 0);
  } finally {
    await host.dispose();
  }
});

test("remote workspaces and Hosts without the desktop bridge never control this Mac", async () => {
  const { executor, calls } = recordingExecutor();
  const remote = await harness({
    computerUseExecutor: executor,
    resolveComputerUsePolicy: async () => ({ enabled: true, allowedApps: [], readOnlyApps: [] }),
  });
  try {
    const refused = await remote.execute({ ...openTextEdit, remoteSessionId: "ssh:build-host" });
    assert.equal(refused.ok === false && refused.error.code, "not_supported");
    assert.equal(calls.length, 0, "a remote session's request is never forwarded to this Mac's helper");
  } finally {
    await remote.dispose();
  }

  const headless = await harness({ resolveComputerUsePolicy: async () => ({ enabled: true, allowedApps: [], readOnlyApps: [] }) });
  try {
    const refused = await headless.execute(openTextEdit);
    assert.equal(refused.ok === false && refused.error.code, "not_supported");
  } finally {
    await headless.dispose();
  }
});

// Run with: pnpm exec tsx --test packages/services/test/terminalHandoffRecovery.test.ts
// specs/terminal-handoff-after-quit.md, "Restore in a new Local Host": a failed inspect is retried on
// the next list, and whether a restored program still runs is decided by the terminal host's session
// list, not by a (possibly reused) process id.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createTerminalHandoffService,
  type DetachedHandoffSession,
  type TerminalHandoffPorts,
} from "../src/terminalHandoff/terminalHandoffService.js";

const session: DetachedHandoffSession = {
  hostSessionId: "host-1",
  pid: 4242,
  workspaceKey: "/work/project",
  taskId: "task-1",
  handoffId: "handoff-1",
  createdAt: 1,
};

function ports(overrides: Partial<TerminalHandoffPorts>): TerminalHandoffPorts {
  return {
    grant: async () => ({ token: "t".repeat(43) }),
    release: async () => ({ status: "released" }),
    resolveProgram: () => ({ file: "/bin/true", args: [], env: {} }),
    baseEnv: () => ({}),
    stopTerminal: async () => undefined,
    createId: () => "id",
    ...overrides,
  };
}

test("a transient inspect failure is retried on the next list", async () => {
  let inspects = 0;
  const service = createTerminalHandoffService(
    ports({
      listDetached: async () => [session],
      inspect: async () => {
        inspects += 1;
        if (inspects === 1) throw new Error("the runtime is still starting");
        return { status: "owned" };
      },
      isAlive: () => true,
    }),
  );
  assert.deepEqual(await service.list(), [], "nothing restored while inspect failed");
  const restored = await service.list();
  assert.deepEqual(restored.map((entry) => entry.handoffId), ["handoff-1"]);
  await service.list();
  assert.equal(inspects, 2, "a completed pass is final");
  service.disposeAll();
});

test("a failed listing is retried too", async () => {
  let lists = 0;
  const service = createTerminalHandoffService(
    ports({
      listDetached: async () => {
        lists += 1;
        if (lists === 1) throw new Error("terminal host busy");
        return [session];
      },
      inspect: async () => ({ status: "owned" }),
      isAlive: () => true,
    }),
  );
  assert.deepEqual(await service.list(), []);
  assert.equal((await service.list()).length, 1);
  service.disposeAll();
});

test("a restored program the terminal host no longer runs is handed back even if its pid is reused", async () => {
  let hostSessions: DetachedHandoffSession[] = [session];
  const released: string[] = [];
  const service = createTerminalHandoffService(
    ports({
      listDetached: async () => hostSessions,
      inspect: async () => ({ status: "owned" }),
      releaseRecovered: async (target) => {
        released.push(`${target.sessionId}:${target.handoffId}:${target.ownerPid}`);
        return { status: "released" };
      },
      // The pid now belongs to another process: alive, but not the handoff program.
      isAlive: () => true,
    }),
  );
  assert.equal((await service.list()).length, 1);
  hostSessions = [];
  assert.deepEqual(await service.list(), [], "handed back once the terminal host lists it no more");
  assert.deepEqual(released, ["task-1:handoff-1:4242"]);
  service.disposeAll();
});

test("Take back control waits on the terminal host's view of the session, not the pid", async () => {
  let hostSessions: DetachedHandoffSession[] = [session];
  const stopped: string[] = [];
  const service = createTerminalHandoffService(
    ports({
      listDetached: async () => hostSessions,
      inspect: async () => ({ status: "owned" }),
      stopDetached: async (id) => {
        stopped.push(id);
        hostSessions = [];
      },
      releaseRecovered: async () => ({ status: "released" }),
      isAlive: () => true,
    }),
  );
  await service.list();
  assert.equal(await service.takeBack({ workspacePath: "/work/project", taskId: "task-1" }), null);
  assert.deepEqual(stopped, ["host-1"]);
  assert.deepEqual(await service.list(), []);
  service.disposeAll();
});

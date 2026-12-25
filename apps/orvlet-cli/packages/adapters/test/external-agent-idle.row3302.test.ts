// Both live adapter classes, no executable, listener or model. Only time and the child handles are controlled.
import assert from "node:assert/strict";
import test from "node:test";
import { externalAgentCapabilities } from "@orvlet/shared/ai-participants";
import { AcpExternalAgent } from "../src/external-agent/acp-external-agent.ts";
import { NativeExternalAgent } from "../src/external-agent/native-agent.ts";
import type { AcpAgentConnection } from "../src/external-agent/acp-connection.ts";
import type { ExternalAgentTurnHandlers } from "@orvlet/contracts";

const handlers: ExternalAgentTurnHandlers = {
  onUpdate: () => {}, onNotice: () => {}, requestPermission: async () => "reject",
};
const options = {
  binding: { version: 1 as const, agentId: "fixture", title: "Fixture", useWorktree: false },
  workspacePath: "/fixture",
  directoryExists: async () => true,
  resolveLaunch: async () => ({ command: "unused", installHint: "", args: [], env: {} }),
  clientVersion: "fixture",
};
const turn = (agent: AcpExternalAgent | NativeExternalAgent) => agent.runTurn({
  cwd: "/fixture", signal: new AbortController().signal, handlers, prompt: [{ type: "text", text: "fixture" }],
});
const result = { stopReason: "end_turn" as const };

function pending() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

test("a native driver exiting between turns keeps its advertised resume support", async (t) => {
  let alive = true;
  const agent = new NativeExternalAgent({
    ...options,
    driver: async () => ({
      sessionId: "resumable",
      get isAlive() { return alive; },
      supportsNativeResume: true,
      prompt: async () => result,
      close: async () => {},
    }),
  });
  t.after(() => agent.close());
  await turn(agent);
  assert.equal(agent.capabilities().session.resume, true);
  alive = false;
  assert.equal(agent.capabilities().session.resume, true);
});

for (const resume of [true, false]) {
  test(`ACP uses ${resume ? "two" : "thirty"} idle minutes and preserves the binding`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1 });
    const closed: number[] = [];
    const loaded: string[] = [];
    let opened = 0;
    const agent = new AcpExternalAgent({
      ...options,
      startConnection: (async () => {
        const id = ++opened;
        return {
          isAlive: true, capabilities: { loadSession: resume },
          newSession: async () => `session-${id}`,
          loadSession: async (sessionId: string) => { loaded.push(sessionId); },
          prompt: async () => result,
          close: async () => { closed.push(id); },
        };
      }) as unknown as typeof AcpAgentConnection.start,
    });
    t.after(() => agent.close());
    await turn(agent);
    t.mock.timers.tick((resume ? 120_000 : 1_800_000) - 1);
    assert.deepEqual(closed, []);
    t.mock.timers.tick(1);
    assert.deepEqual(closed, [1]);
    assert.equal(agent.binding().acpSessionId, "session-1");
    await turn(agent);
    assert.equal(opened, 2);
    assert.deepEqual(loaded, resume ? ["session-1"] : []);
    assert.equal(agent.binding().acpSessionId, resume ? "session-1" : "session-2");
    await agent.close();
    t.mock.timers.tick(2_000_000);
    assert.deepEqual(closed, [1, 2]);
  });

  test(`native adapter restarts the ${resume ? "two" : "thirty"} minute clock after the last operation`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1 });
    const limit = resume ? 120_000 : 1_800_000;
    const closed: string[] = [];
    const resumeIds: Array<string | undefined> = [];
    const gate = pending();
    const longTurn = pending();
    let prompts = 0;
    const agent = new NativeExternalAgent({
      ...options,
      driver: async ({ resumeSessionId }) => {
        resumeIds.push(resumeSessionId);
        const sessionId = `native-${resumeIds.length}`;
        return {
          sessionId, isAlive: true, reportedCapabilities: () => externalAgentCapabilities("reported", { resume }),
          prompt: async () => { if (++prompts === 2) await longTurn.wait; return result; },
          forkSession: async () => { await gate.wait; return { sessionId: "branch", parentSessionId: sessionId }; },
          close: async () => { closed.push(sessionId); },
        };
      },
    });
    t.after(() => agent.close());
    await turn(agent);
    t.mock.timers.tick(limit - 1);
    const busy = turn(agent);
    t.mock.timers.tick(limit + 100);
    assert.deepEqual(closed, []);
    longTurn.release();
    await busy;
    t.mock.timers.tick(limit - 1);
    const fork = agent.forkSession("/fixture");
    t.mock.timers.tick(limit * 2);
    assert.deepEqual(closed, []);
    gate.release();
    await fork;
    t.mock.timers.tick(limit - 1);
    assert.deepEqual(closed, []);
    t.mock.timers.tick(1);
    assert.deepEqual(closed, ["native-1"]);
    await turn(agent);
    assert.deepEqual(resumeIds, [undefined, "native-1"]);
  });
}

test("an old ACP close resolving late cannot detach a replacement", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1 });
  const close = pending();
  const compact = pending();
  let opens = 0;
  const agent = new AcpExternalAgent({
    ...options,
    idleTimeoutMs: 3,
    startConnection: (async () => {
      const generation = ++opens;
      return {
        isAlive: true, capabilities: { loadSession: true },
        newSession: async () => "owner", loadSession: async () => {},
        prompt: async () => result,
        compact: async () => { await compact.wait; return { supported: true }; },
        close: () => generation === 1 ? close.wait : Promise.resolve(),
      };
    }) as unknown as typeof AcpAgentConnection.start,
  });
  t.after(() => agent.close());
  await turn(agent);
  const compacting = agent.compactContext();
  t.mock.timers.tick(100);
  compact.release();
  await compacting;
  await turn(agent);
  assert.equal(opens, 1);
  t.mock.timers.tick(3);
  await turn(agent);
  close.release();
  await turn(agent);
  assert.equal(opens, 2);
});

test("a driver with an explicit resume protocol needs no dynamic handshake", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1 });
  let closes = 0;
  const agent = new NativeExternalAgent({
    ...options,
    driver: async () => ({
      sessionId: "stored-id", isAlive: true, supportsNativeResume: true,
      prompt: async () => result, close: async () => { closes++; },
    }),
  });
  t.after(() => agent.close());
  await turn(agent);
  assert.equal(agent.capabilities().session.resume, true);
  t.mock.timers.tick(119_999);
  assert.equal(closes, 0);
  t.mock.timers.tick(1);
  assert.equal(closes, 1);
  assert.equal(agent.binding().acpSessionId, "stored-id");
  assert.equal(agent.capabilities().session.resume, true);
});

test("a rewind that drops the native id reclassifies the surviving ACP handle", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1 });
  let closes = 0;
  const agent = new AcpExternalAgent({
    ...options,
    startConnection: (async () => ({
      isAlive: true, capabilities: { loadSession: true },
      newSession: async () => "initial", prompt: async () => result,
      rewind: async () => ({ native: false, message: "unsupported" }),
      close: async () => { closes++; },
    })) as unknown as typeof AcpAgentConnection.start,
  });
  t.after(() => agent.close());
  await turn(agent);
  await agent.rollbackSession();
  assert.equal(agent.binding().acpSessionId, undefined);
  t.mock.timers.tick(1_799_999);
  assert.equal(closes, 0);
  t.mock.timers.tick(1);
  assert.equal(closes, 1);
});

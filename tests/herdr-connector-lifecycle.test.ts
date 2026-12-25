// herdr integration (specs/herdr-integration.md): a lost subscription cannot regain authority.
import assert from "node:assert/strict";
import test from "node:test";
import {
  HerdrConnector,
  type HerdrWatchState,
} from "../packages/services/src/herd/app/herdrConnector.ts";
import type { HerdrConnection, HerdrPorts } from "../packages/services/src/herd/app/ports.ts";
import type {
  HerdrMethod,
  HerdrPushedEvent,
  HerdrResult,
} from "../packages/shared/src/herdr-protocol.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function fixture() {
  const admitted = deferred<HerdrResult<"events.subscribe">>();
  const timers: Array<{ run(): void; cancelled: boolean }> = [];
  const states: HerdrWatchState[] = [];
  const closes: number[] = [];
  let status = "working";
  let connections = 0;
  let subscriptions = 0;
  let onClose: ((reason: { code: string; message: string }) => void) | undefined;
  let onEvent: ((event: HerdrPushedEvent) => void) | undefined;
  const connect = async (): Promise<HerdrConnection> => {
    const id = connections++;
    return {
      async request<M extends HerdrMethod>(method: M): Promise<HerdrResult<M>> {
        const pane = {
          pane_id: "w1:p1",
          workspace_id: "w1",
          tab_id: "w1:t1",
          focused: false,
          agent_status: status,
        };
        const responses: Record<string, unknown> = {
          "workspace.list": {
            type: "workspace_list",
            workspaces: [{ workspace_id: "w1", label: "api" }],
          },
          "tab.list": {
            type: "tab_list",
            tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "agents" }],
          },
          "pane.list": { type: "pane_list", panes: [pane] },
          "agent.list": { type: "agent_list", agents: [{ ...pane, agent: "claude" }] },
        };
        if (method === "events.subscribe") {
          subscriptions += 1;
          const result =
            subscriptions === 1 ? await admitted.promise : { type: "subscription_started" };
          return result as HerdrResult<M>;
        }
        return responses[method] as HerdrResult<M>;
      },
      onClose: (listener) => {
        onClose = listener;
      },
      onEvent: (listener) => {
        onEvent = listener;
      },
      close: () => {
        closes.push(id);
      },
    };
  };
  const ports: HerdrPorts = {
    listCandidates: async () => [],
    checkSocket: async () => ({ ok: true }),
    connect,
    setTimeout: (callback) => {
      const timer = { run: callback, cancelled: false };
      timers.push(timer);
      return {
        cancel: () => {
          timer.cancelled = true;
        },
      };
    },
  };
  const connector = new HerdrConnector(ports, {
    session: "default",
    socketPath: "/private/herdr.sock",
  });
  return {
    connector,
    ports,
    states,
    timers,
    admitted,
    closes,
    watch: () => connector.watch((state) => states.push(state)),
    get connections() {
      return connections;
    },
    get subscriptions() {
      return subscriptions;
    },
    setStatus(value: string) {
      status = value;
    },
    lose() {
      onClose?.({ code: "events_lost", message: "subscriber fell behind" });
    },
    deliver() {
      onEvent?.({
        event: "pane.agent_status_changed",
        data: { pane_id: "w1:p1", agent_status: "blocked" },
      });
    },
  };
}

test("subscription_started resolving after loss cannot restore the old view to live", async (t) => {
  const f = fixture();
  t.after(f.watch());
  await flush();
  assert.equal(f.subscriptions, 1);
  f.lose();
  f.admitted.resolve({ type: "subscription_started" });
  await flush();
  assert.equal(f.states.at(-1)?.status, "disconnected");
  assert.equal(f.timers.length, 1);
  assert.equal(f.closes.filter((id) => id === 1).length, 1);
});

test("close plus rejection of one subscription admission schedules a single retry", async (t) => {
  const f = fixture();
  t.after(f.watch());
  await flush();
  f.lose();
  f.admitted.reject(new Error("subscriber fell behind"));
  await flush();
  assert.equal(f.timers.length, 1, "one loss must not consume two backoff attempts");
  assert.equal(f.states.filter((state) => state.status === "disconnected").length, 1);
});

test("late events and repeated close from a lost subscription cannot publish or retry again", async (t) => {
  const f = fixture();
  t.after(f.watch());
  await flush();
  f.lose();
  const afterLoss = f.states.length;
  f.deliver();
  f.lose();
  assert.equal(f.states.length, afterLoss);
  assert.equal(f.timers.length, 1);
  f.admitted.resolve({ type: "subscription_started" });
  await flush();
  assert.equal(f.states.at(-1)?.status, "disconnected");
});

test("the one bounded retry reads a fresh snapshot before publishing the replacement subscription", async (t) => {
  const f = fixture();
  t.after(f.watch());
  await flush();
  f.lose();
  f.setStatus("done");
  f.admitted.resolve({ type: "subscription_started" });
  await flush();
  f.timers[0]!.run();
  await flush();
  const last = f.states.at(-1);
  assert.equal(last?.status, "live");
  assert.equal(last?.status === "live" ? last.panes[0]?.status : null, "done");
  assert.equal(f.connections, 4);
  assert.equal(f.timers.length, 1);
});

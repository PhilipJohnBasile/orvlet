// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/transcript-paging.test.ts
// Transcript paging ("load earlier"): the desktop's real SessionDataLayer and
// ConversationProjectionStore subscribe to a long conversation of the real protocol agent (fake Host
// stdio, scripted model on 127.0.0.1, isolated home). The snapshot holds only the tail window;
// loadOlder fetches the rows before it with v4/conversation/rowsRange and prepends them in order,
// until the first row is reached.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  conversationTopicFrameSchema,
  PROTOCOL_V4_LIMITS,
  TopicWireFrameAssembler,
} from "../packages/shared/src/orvlet-protocol-v4/index.ts";
import { startProtocolAgent } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import { hasOlderRows } from "../packages/ui/src/v4/conversationProjectionStore.ts";
import { SessionDataLayer } from "../packages/ui/src/v4/sessionDataLayer.ts";

type Wire = Record<string, unknown> & { topic?: string; subscriptionId?: string };

test("load earlier prepends older rows fetched from the agent until the first row", { timeout: 120_000 }, async () => {
  const harness = await startProtocolAgent((body) => {
    const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
    const last = JSON.stringify(messages.filter((message) => message.role === "user").at(-1)?.content ?? "");
    return { text: `Answer ${/turn (\d+)/u.exec(last)?.[1] ?? "?"}` };
  });
  try {
    const { host } = harness;
    const ack = await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    // Each plain turn projects three rows (turn header, prompt, answer): 30 turns exceed the
    // snapshot's tail window.
    const turns = 30;
    for (let index = 1; index <= turns; index += 1) {
      await host.command("sendText", sessionId, { text: `Question for turn ${index}` });
      await host.waitForAnswer(sessionId, `Answer ${index}`);
    }
    const everyRow = host.rows(sessionId).map((row) => Number(row.rowId));
    assert.ok(everyRow.length > PROTOCOL_V4_LIMITS.snapshotTailWindowRows, `${everyRow.length} rows`);

    // The desktop transport contract, carried over the same stdio connection: frames are assembled
    // like agentConversationTransport does and held until the store activates its subscription.
    const topic = `conversation/${sessionId}`;
    const connectionId = `store-${randomUUID()}`;
    const frameListeners = new Set<(frame: never, context: never) => void>();
    const active = new Set<string>();
    const pending: Wire[] = [];
    const assembler = new TopicWireFrameAssembler(conversationTopicFrameSchema);
    const deliver = (wire: Wire) => {
      if (wire.topic !== topic) return;
      if (!active.has(String(wire.subscriptionId))) {
        pending.push(wire);
        return;
      }
      for (const event of assembler.accept(wire as never)) {
        assert.equal(event.kind, "complete", JSON.stringify(event));
        if (event.kind !== "complete") continue;
        for (const listener of frameListeners) {
          listener(event.frame as never, { deliveryKind: event.deliveryKind } as never);
        }
      }
    };
    host.frameListeners.add(deliver);
    const call = async (method: string, params: unknown) => {
      const response = await host.call(method, params);
      if (response.error) throw new Error(JSON.stringify(response.error));
      return response.result as never;
    };
    const rowsRangeCalls: Array<{ beforeRowId?: number; limit: number }> = [];
    const transport = new Proxy(
      {
        subscribe: (params: Record<string, unknown>) =>
          call("v4/conversation/subscribe", { ...params, connectionId, clientMode: "desktop-continuous" }),
        activate: (subscriptionId: string) => {
          active.add(subscriptionId);
          for (const wire of pending.splice(0)) deliver(wire);
        },
        resync: (params: Record<string, unknown>) => call("v4/conversation/resync", { ...params, connectionId }),
        unsubscribe: (subscriptionId: string) => call("v4/conversation/unsubscribe", { topic, subscriptionId, connectionId }),
        rowsRange: (params: { sessionId: string; beforeRowId?: number; limit: number }) => {
          rowsRangeCalls.push({ beforeRowId: params.beforeRowId, limit: params.limit });
          return call("v4/conversation/rowsRange", params);
        },
        plans: (params: unknown) => call("v4/conversation/plans", params),
        onFrame: (listener: (frame: never, context: never) => void) => {
          frameListeners.add(listener);
          return () => frameListeners.delete(listener);
        },
        onAssemblyFault: () => () => undefined,
        onRuntimeRestart: () => () => undefined,
      },
      {
        get(target, key) {
          if (key in target) return target[key as keyof typeof target];
          if (key === "then" || key === "onRuntimeLifecycle" || typeof key === "symbol") return undefined;
          return async () => {
            throw new Error(`unexpected transport call: ${String(key)}`);
          };
        },
      },
    );
    // The pane's data layer owns the store and routes frames to it; acquiring subscribes.
    const layer = new SessionDataLayer({ transport: transport as never, keepWarmMs: 0 });
    const lease = layer.acquire(sessionId);
    const store = lease.store;
    try {
      await host.waitFor(() => store.getState().snapshot !== null, 10_000, "the store snapshot");
      const windowIds = () => store.getState().snapshot!.rows.window.map((row) => row.rowId);
      const initial = windowIds();
      assert.ok(initial.length <= PROTOCOL_V4_LIMITS.snapshotTailWindowRows, `${initial.length} rows in the tail window`);
      assert.deepEqual(initial, everyRow.slice(-initial.length), "the tail window is the newest rows");
      assert.equal(hasOlderRows(store.getState().snapshot), true);

      await store.loadOlder(20);
      const afterOne = windowIds();
      assert.equal(afterOne.length, initial.length + 20);
      assert.deepEqual(afterOne, everyRow.slice(-(initial.length + 20)), "older rows are prepended in order");
      assert.deepEqual(rowsRangeCalls[0], { beforeRowId: initial[0], limit: 20 });
      assert.equal(store.getState().loadingOlder, false);

      while (hasOlderRows(store.getState().snapshot)) await store.loadOlder(50);
      assert.deepEqual(windowIds(), everyRow, "the whole transcript is loaded, each row once");
      const first = store.getState().snapshot!.rows.window.find((row) => row.kind === "userInput");
      assert.equal((first as { text?: string } | undefined)?.text, "Question for turn 1");
    } finally {
      lease.release();
      layer.dispose();
      host.frameListeners.delete(deliver);
    }
  } finally {
    await harness.close();
  }
});

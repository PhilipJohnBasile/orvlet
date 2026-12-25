import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import type { ConversationDelta } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

class MeasuredProjection extends ProductProjection {
  summaryRowReads = 0;

  protected override materializeSubagentProjection(deltas: readonly ConversationDelta[]) {
    const window = this.snapshot.rows.window;
    this.snapshot.rows.window = new Proxy(window, {
      get: (rows, key, receiver) => {
        if (typeof key === "string" && /^\d+$/u.test(key)) this.summaryRowReads += 1;
        return Reflect.get(rows, key, receiver);
      },
    });
    try {
      return super.materializeSubagentProjection(deltas);
    } finally {
      this.snapshot.rows.window = window;
    }
  }
}

let sequence = 0;
function event(type: SessionEventType, payload: Record<string, unknown>, startedAt?: number): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`, sessionId: "sess_scale", turnId: "turn_1", type,
    timestamp: new Date(1_790_000_000_000 + (startedAt ?? sequence)),
    traceId: "trace", sequenceNumber: sequence, payload,
  } as unknown as SessionEvent;
}

function spawn(index: number, extra: Record<string, unknown> = {}, startedAt?: number) {
  return event(SessionEventType.SubagentSpawned, {
    agentId: `agent-${index}`, childSessionId: `child-${index}`, agentType: "explore",
    description: `Agent ${index}`, ...extra,
  }, startedAt);
}

function progress(index: number) {
  return event(SessionEventType.SubagentMessage, { agentId: `agent-${index}`, summaryText: " next" });
}

test("steady updates read only the touched row with 512 running subagents", () => {
  function measure(count: number) {
    const projection = new MeasuredProjection("sess_scale", "epoch");
    projection.beginHydrationReplay();
    for (let index = 0; index < count; index += 1) projection.applyHydrationEvent(spawn(index));
    const previous = projection.getSnapshot().subagents!;
    assert.equal(previous.running.length, count);
    projection.summaryRowReads = 0;
    for (let update = 0; update < 256; update += 1) {
      const deltas = projection.applyHydrationEvent(progress(update % count));
      assert.ok(deltas.some((delta) => delta.op === "row.delta"));
      assert.equal(projection.getSnapshot().subagents, previous);
    }
    assert.equal(projection.summaryRowReads, 256);
    projection.completeHydrationReplay();
    return projection;
  }
  measure(16);
  const projection = measure(512);
  const previous = projection.getSnapshot().subagents!;
  const stop = event(SessionEventType.SubagentStopped, { agentId: "agent-255", status: "completed" });
  assert.equal(projection.applyEventAtomically(stop, () => false), null);
  assert.equal(projection.getSnapshot().subagents, previous);
  assert.ok(projection.applyEventAtomically(stop, () => true));
  const next = projection.getSnapshot().subagents!;
  assert.equal(next.childSessionIds, previous.childSessionIds);
  assert.equal(next.running.length, 511);
  assert.equal(next.endedTotal, 1);
  assert.equal(previous.running.length, 512);
});

test("subagent order preserves first child appearance, latest duplicate row, and start-time ties", () => {
  const projection = new ProductProjection("sess_scale", "epoch");
  projection.applyEvent(spawn(1, {}, 10));
  projection.applyEvent(spawn(9, {}, 10));
  projection.applyEvent(spawn(2, { childSessionId: "child-1" }, 11));
  let state = projection.getSnapshot().subagents!;
  assert.deepEqual(state.childSessionIds, ["child-1", "child-9"]);
  assert.deepEqual(state.running.map((item) => item.agentId), ["agent-2", "agent-9"]);
  projection.applyEvent(event(SessionEventType.SubagentStopped, { agentId: "agent-1", status: "completed" }));
  assert.equal(projection.getSnapshot().subagents, state);
  projection.applyEvent(event(SessionEventType.SubagentStopped, { agentId: "agent-2", status: "completed" }));
  projection.applyEvent(spawn(3, {}, 10));
  state = projection.getSnapshot().subagents!;
  assert.deepEqual(state.childSessionIds, ["child-1", "child-9", "child-3"]);
  assert.deepEqual(state.running.map((item) => item.childSessionId), ["child-9", "child-3"]);
  assert.equal(state.endedTotal, 1);
});

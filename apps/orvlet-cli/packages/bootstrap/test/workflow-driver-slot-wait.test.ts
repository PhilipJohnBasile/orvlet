// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/workflow-driver-slot-wait.test.ts
// specs/local-model-agent-aids.md "Parallel request slots": a workflow actor that waits for a free
// slot of its provider shows `waiting` with cause `slot`; a memory wait keeps cause `memory`.
import assert from "node:assert/strict";
import test from "node:test";
import { executeActorTurn } from "../src/app/workflow-driver-memory.ts";

function actorState(admit: (options: Record<string, (status: never) => void>) => Promise<{ release(): void } | undefined>) {
  const instance = { id: "a", kind: "actor" } as never;
  const state = {
    currentInstance: instance,
    cancelled: false,
    accepted: false,
    runtime: {
      admitSessionModelMemory: admit,
      executeTurn: async () => ({ response: "done" }),
    },
  } as never;
  return { instance, state };
}

test("a slot wait is reported as cause slot and the ticket is released after the turn", async () => {
  const waits: string[] = [];
  let released = 0;
  const { instance, state } = actorState(async (options) => {
    options.onSlotWaiting?.({ providerKey: "ollama", limit: 1, running: 1, position: 1, waitedMs: 0 } as never);
    return { release: () => (released += 1) };
  });
  await executeActorTurn({
    deps: { runId: "run" },
    sink: { askWaiting: (_instance, info) => waits.push(info.cause) },
    state,
    instance,
    input: "go",
    epilogueStart: 0,
  });
  assert.deepEqual(waits, ["slot"]);
  assert.equal(released, 1);
});

test("a memory wait still reports cause memory", async () => {
  const waits: string[] = [];
  const { instance, state } = actorState(async (options) => {
    options.onWaiting?.({ modelKey: "p/m", estimateBytes: 1, freeBytes: 1, reserveBytes: 1, waitedMs: 0 } as never);
    return undefined;
  });
  await executeActorTurn({
    deps: { runId: "run" },
    sink: { askWaiting: (_instance, info) => waits.push(info.cause) },
    state,
    instance,
    input: "go",
    epilogueStart: 0,
  });
  assert.deepEqual(waits, ["memory"]);
});

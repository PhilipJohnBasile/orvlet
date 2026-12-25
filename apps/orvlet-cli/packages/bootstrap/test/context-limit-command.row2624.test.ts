// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/context-limit-command.row2624.test.ts
// switchContextLimit (row 2624): payload validation, the no-change acknowledgement, and ModelSelected.contextLimit in the snapshot config.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { COMMANDS_REQUIRING_BASE_REVISION, commandPayloadSchemas, sessionConfigStateSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { NATIVE_HANDLERS as handlers } from "../src/orvlet-protocol-v4/commands/handlers/index.ts";
import { V4CommandNoopError } from "../src/orvlet-protocol-v4/v4-gateway.ts";

let sequence = 0;
function modelSelected(extra: Record<string, unknown>): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: "sess_limit",
    type: SessionEventType.ModelSelected,
    timestamp: new Date(1_790_000_000_000 + sequence),
    traceId: "trace",
    sequenceNumber: sequence,
    payload: { modelSelection: { providerId: "local", modelId: "qwen" }, contextWindow: 32768, ...extra },
  } as unknown as SessionEvent;
}

test("the command takes whole tokens from 512 or null", () => {
  const schema = commandPayloadSchemas.switchContextLimit;
  assert.equal(schema.safeParse({ tokens: 8192 }).success, true);
  assert.equal(schema.safeParse({ tokens: null }).success, true);
  assert.equal(schema.safeParse({ tokens: 100 }).success, false);
  assert.equal(schema.safeParse({ tokens: 8192.5 }).success, false);
  assert.equal(schema.safeParse({}).success, false);
  assert.equal(COMMANDS_REQUIRING_BASE_REVISION.has("switchContextLimit"), false, "the runtime owns the value: no baseRevision");
});

test("the handler applies a change and acknowledges the same value as config.unchanged", async () => {
  const calls: unknown[] = [];
  let current: number | null = null;
  const record = {
    traceContext: { traceId: "trace" },
    app: {
      setContextLimit: async (tokens: number | null, options: unknown) => {
        calls.push([tokens, options]);
        const changed = tokens !== current;
        current = tokens;
        return { changed, tokens };
      },
    },
  };
  const host = { getRecord: (id: string) => (id === "s" ? record : undefined) };
  const send = (tokens: number | null) =>
    handlers.switchContextLimit(host as never, { sessionId: "s", type: "switchContextLimit", payload: { tokens } } as never);
  await send(8192);
  await assert.rejects(send(8192), (error) => error instanceof V4CommandNoopError && error.reasonCode === "config.unchanged");
  await send(null);
  assert.equal(calls.length, 3);
});

test("ModelSelected carries the limit into config.contextLimit and the window into the meter; older events leave it", () => {
  const projection = new ProductProjection("sess_limit", "epoch");
  projection.applyEvent(modelSelected({}));
  assert.equal(projection.getSnapshot().config.contextLimit, undefined);
  projection.applyEvent(modelSelected({ contextLimit: 8192, contextWindow: 8192 }));
  assert.equal(projection.getSnapshot().config.contextLimit, 8192);
  assert.equal(sessionConfigStateSchema.safeParse(projection.getSnapshot().config).success, true);
  projection.applyEvent(modelSelected({ contextWindow: 8192 }));
  assert.equal(projection.getSnapshot().config.contextLimit, 8192, "an event without the field keeps it");
  projection.applyEvent(modelSelected({ contextLimit: null, contextWindow: 32768 }));
  assert.equal("contextLimit" in projection.getSnapshot().config, false);
});

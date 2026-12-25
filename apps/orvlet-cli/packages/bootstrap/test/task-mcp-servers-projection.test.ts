// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/task-mcp-servers-projection.test.ts
// Connectors for this task (specs/composer-controls.md): TaskMcpServersChanged sets and clears
// config.disabledMcpServers in the conversation snapshot, and the command payload is validated.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { commandPayloadSchemas, sessionConfigStateSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { NATIVE_HANDLERS as sessionMgmtHandlers } from "../src/orvlet-protocol-v4/commands/handlers/index.ts";

let sequence = 0;
function changed(disabledServers: string[]): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: "sess_connectors",
    type: SessionEventType.TaskMcpServersChanged,
    timestamp: new Date(1_790_000_000_000 + sequence),
    traceId: "trace",
    sequenceNumber: sequence,
    payload: { disabledServers },
  } as unknown as SessionEvent;
}

test("the snapshot config follows the runtime's set of turned-off servers", () => {
  const projection = new ProductProjection("sess_connectors", "epoch");
  assert.equal(projection.getSnapshot().config.disabledMcpServers, undefined);
  projection.applyEvent(changed(["github", "notes"]));
  assert.deepEqual(projection.getSnapshot().config.disabledMcpServers, ["github", "notes"]);
  assert.equal(sessionConfigStateSchema.safeParse(projection.getSnapshot().config).success, true);
  projection.applyEvent(changed([]));
  assert.equal("disabledMcpServers" in projection.getSnapshot().config, false);
});

test("the command takes one server name and a switch, and calls the app", async () => {
  const schema = commandPayloadSchemas.setTaskMcpServerEnabled;
  assert.equal(schema.safeParse({ server: "github", enabled: false }).success, true);
  assert.equal(schema.safeParse({ server: "", enabled: false }).success, false);
  assert.equal(schema.safeParse({ server: "github" }).success, false);
  const calls: unknown[] = [];
  const record = {
    traceContext: { traceId: "trace" },
    app: {
      setTaskMcpServerEnabled: async (...args: unknown[]) => {
        calls.push(args);
        return ["github"];
      },
    },
  };
  const host = { getRecord: (sessionId: string) => (sessionId === "s" ? record : undefined) };
  await sessionMgmtHandlers.setTaskMcpServerEnabled(
    host as never,
    { sessionId: "s", type: "setTaskMcpServerEnabled", payload: { server: "github", enabled: false } } as never,
  );
  assert.deepEqual(calls, [["github", false, { traceContext: { traceId: "trace" } }]]);
  await assert.rejects(
    sessionMgmtHandlers.setTaskMcpServerEnabled(host as never, { sessionId: "other", payload: { server: "x", enabled: true } } as never),
    /session not found/u,
  );
});

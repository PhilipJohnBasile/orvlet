// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/task-fast-mode-contract.test.ts
// specs/session-fast-mode.md: per-task tier selections are additive; fastMode remains a compatibility alias.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import {
  commandPayloadSchemas,
  commandTypeSchema,
  sessionConfigStateSchema,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  applyTaskFastModeToRecord,
  applyTaskServiceTierToRecord,
} from "../src/orvlet-protocol-v4/commands/handlers/task-fast-mode.ts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

test("session snapshots and createSession accept the canonical tier plus the legacy boolean alias", () => {
  for (const selection of ["inherit", "priority", "default", "flex"] as const) {
    const config = sessionConfigStateSchema.safeParse({
      provider: "provider-a",
      model: "model-a",
      thought: "",
      followupMode: "queue",
      serviceTierSelection: selection,
    });
    assert.equal(config.success, true);
    if (config.success) assert.equal(config.data.serviceTierSelection, selection);
  }

  const createSession = commandPayloadSchemas.createSession.safeParse({
    workspaceId: "workspace-a",
    config: { fastMode: false, serviceTierSelection: "flex" },
  });
  assert.equal(createSession.success, true);
  if (createSession.success) {
    const parsedData = createSession.data as unknown as {
      config?: { fastMode?: boolean; serviceTierSelection?: string };
    };
    assert.equal(parsedData.config?.fastMode, false);
    assert.equal(parsedData.config?.serviceTierSelection, "flex");
  }
  assert.equal(
    commandPayloadSchemas.createSession.safeParse({
      workspaceId: "workspace-a",
      config: { serviceTierSelection: "economy" },
    }).success,
    false,
  );
});

test("tier and legacy boolean commands have strict typed payloads", () => {
  assert.equal(commandTypeSchema.safeParse("setTaskServiceTier").success, true);
  const tierSchema = commandPayloadSchemas.setTaskServiceTier;
  for (const selection of ["inherit", "priority", "default", "flex"] as const) {
    assert.equal(tierSchema.safeParse({ selection }).success, true);
  }
  assert.equal(tierSchema.safeParse({ selection: "economy" }).success, false);
  assert.equal(tierSchema.safeParse({ selection: "flex", enabled: true }).success, false);

  const legacySchema = commandPayloadSchemas.setTaskFastMode;
  assert.equal(legacySchema.safeParse({ enabled: true }).success, true);
  assert.equal(legacySchema.safeParse({ enabled: false }).success, true);
  assert.equal(legacySchema.safeParse({ enabled: "true" }).success, false);
});

test("tier and legacy events update only the owning session projection and beat a later seed", () => {
  let sequence = 0;
  const projection = new ProductProjection("sess_fast_mode_projection", "epoch");
  const applyTier = (selection: "inherit" | "priority" | "default" | "flex") => {
    sequence += 1;
    projection.applyEvent({
      id: `evt_task_tier_${sequence}`,
      sessionId: "sess_fast_mode_projection",
      type: SessionEventType.TaskServiceTierChanged,
      timestamp: new Date(1_790_000_000_000 + sequence),
      traceId: "trace_fast_mode",
      sequenceNumber: sequence,
      payload: { selection },
    } as unknown as SessionEvent);
  };

  applyTier("flex");
  assert.equal(projection.getSnapshot().config.serviceTierSelection, "flex");
  assert.equal(projection.getSnapshot().config.fastMode, false);
  projection.seedConfig({ fastMode: true, serviceTierSelection: "priority" } as never);
  assert.equal(projection.getSnapshot().config.serviceTierSelection, "flex");

  sequence += 1;
  projection.applyEvent({
    id: "evt_legacy_fast_mode",
    sessionId: "sess_fast_mode_projection",
    type: SessionEventType.FastModeChanged,
    timestamp: new Date(1_790_000_000_000 + sequence),
    traceId: "trace_fast_mode",
    sequenceNumber: sequence,
    payload: { enabled: true },
  } as unknown as SessionEvent);
  assert.equal(projection.getSnapshot().config.serviceTierSelection, "priority");
  assert.equal(projection.getSnapshot().config.fastMode, true);
});

test("the canonical handler persists through the target runtime before emitting its event", async () => {
  const runtimeCalls: string[] = [];
  const events: Array<{ type: string; payload: unknown; traceContext: unknown }> = [];
  const traceContext = { traceId: "trace_task_tier" };
  const record = {
    traceContext,
    app: {
      sessionId: "sess_task_tier_command",
      runtime: {
        setTaskServiceTier: async (selection: "inherit" | "priority" | "default" | "flex") => {
          runtimeCalls.push(selection);
          return { status: "applied", selection, changed: true } as const;
        },
        setTaskFastMode: async (enabled: boolean) => {
          runtimeCalls.push(enabled ? "priority" : "inherit");
          return { status: "applied", enabled, changed: true } as const;
        },
        appendEvent: async (event: { type: string; payload: unknown }, context: unknown) => {
          events.push({ ...event, traceContext: context });
        },
      },
    },
  };

  const result = await applyTaskServiceTierToRecord(record as never, "default");
  assert.deepEqual(runtimeCalls, ["default"]);
  assert.deepEqual(result, { status: "applied", selection: "default", changed: true });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, SessionEventType.TaskServiceTierChanged);
  assert.deepEqual(events[0]?.payload, { selection: "default" });
  assert.equal(events[0]?.traceContext, traceContext);

  await applyTaskFastModeToRecord(record as never, true);
  assert.deepEqual(runtimeCalls, ["default", "priority"]);
  assert.equal(events[1]?.type, SessionEventType.FastModeChanged);
  assert.deepEqual(events[1]?.payload, { enabled: true });
});

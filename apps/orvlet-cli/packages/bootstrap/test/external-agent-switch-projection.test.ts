// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/external-agent-switch-projection.test.ts
// Switching agents in a task (specs/external-agents.md): ExternalAgentChanged sets and removes
// config.externalAgent in the conversation snapshot; the switchAgent command is validated and calls
// the app.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { commandPayloadSchemas, sessionConfigStateSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { NATIVE_HANDLERS } from "../src/orvlet-protocol-v4/commands/handlers/index.ts";
import { parseExternalAgentBinding } from "../src/app/external-agent-binding.ts";

let sequence = 0;
function changed(externalAgent: unknown): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: "sess_switch",
    type: SessionEventType.ExternalAgentChanged,
    timestamp: new Date(1_790_000_000_000 + sequence),
    traceId: "trace",
    sequenceNumber: sequence,
    payload: { externalAgent },
  } as unknown as SessionEvent;
}

function commandsChanged(payload: unknown): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: "sess_switch",
    type: SessionEventType.ExternalAgentCommandsChanged,
    timestamp: new Date(1_790_000_000_000 + sequence),
    traceId: "trace",
    sequenceNumber: sequence,
    payload,
  } as unknown as SessionEvent;
}

test("config.externalAgent follows the runtime", () => {
  const projection = new ProductProjection("sess_switch", "epoch");
  projection.applyEvent(changed({ id: "codex", title: "Codex", worktree: { path: "/w", branch: "b" } }));
  assert.deepEqual(projection.getSnapshot().config.externalAgent, {
    id: "codex",
    title: "Codex",
    worktree: { path: "/w", branch: "b" },
  });
  assert.equal(sessionConfigStateSchema.safeParse(projection.getSnapshot().config).success, true);
  projection.applyEvent(
    changed({
      id: "codex",
      title: "Codex",
      worktree: { path: "/w", branch: "b" },
      idleCompactionMode: "before-cache-expires",
      lastPromptAt: 1_790_000_000_000,
      lastTurnEndedAt: 1_790_000_100_000,
      compactionHandledForPromptAt: 1_790_000_000_000,
    }),
  );
  assert.equal(projection.getSnapshot().config.externalAgent?.idleCompactionMode, "before-cache-expires");
  assert.equal(projection.getSnapshot().config.externalAgent?.lastPromptAt, 1_790_000_000_000);
  assert.equal(projection.getSnapshot().config.externalAgent?.lastTurnEndedAt, 1_790_000_100_000);
  assert.equal(
    projection.getSnapshot().config.externalAgent?.compactionHandledForPromptAt,
    1_790_000_000_000,
  );
  projection.applyEvent(changed(null));
  assert.equal("externalAgent" in projection.getSnapshot().config, false);
});

test("config.externalAgent.commands is fenced by the binding generation", () => {
  const projection = new ProductProjection("sess_switch", "epoch");
  projection.applyEvent(
    changed({
      id: "codex",
      title: "Codex",
      bindingGeneration: 1,
      commands: [{ name: "review", description: "Review the diff" }],
    }),
  );
  assert.deepEqual(projection.getSnapshot().config.externalAgent, {
    id: "codex",
    title: "Codex",
    bindingGeneration: 1,
    commands: [{ name: "review", description: "Review the diff" }],
  });

  projection.applyEvent(
    commandsChanged({
      agentId: "codex",
      title: "Codex",
      bindingGeneration: 1,
      commands: [
        { name: "review", description: "Review the diff" },
        { name: "$deploy", description: "Deploy skill", inputHint: "environment" },
      ],
    }),
  );
  assert.deepEqual(
    projection.getSnapshot().config.externalAgent?.commands?.map((command) => command.name),
    ["review", "$deploy"],
  );

  // A stale generation (including a same-agent-id A → B → A switch) never restores an older list.
  projection.applyEvent(
    commandsChanged({
      agentId: "codex",
      title: "Codex",
      bindingGeneration: 0,
      commands: [{ name: "stale", description: "Stale" }],
    }),
  );
  projection.applyEvent(
    commandsChanged({
      agentId: "other",
      title: "Other",
      bindingGeneration: 1,
      commands: [{ name: "foreign", description: "Foreign" }],
    }),
  );
  assert.deepEqual(
    projection.getSnapshot().config.externalAgent?.commands?.map((command) => command.name),
    ["review", "$deploy"],
  );

  // Installing a new generation clears the previous session's list before it announces again.
  projection.applyEvent(changed({ id: "codex", title: "Codex", bindingGeneration: 2, commands: [] }));
  assert.deepEqual(projection.getSnapshot().config.externalAgent, {
    id: "codex",
    title: "Codex",
    bindingGeneration: 2,
    commands: [],
  });
  projection.applyEvent(
    commandsChanged({
      agentId: "codex",
      title: "Codex",
      bindingGeneration: 2,
      commands: [{ name: "revised", description: "Revised" }],
    }),
  );
  assert.deepEqual(
    projection.getSnapshot().config.externalAgent?.commands?.map((command) => command.name),
    ["revised"],
  );
  assert.equal(sessionConfigStateSchema.safeParse(projection.getSnapshot().config).success, true);
});

test("switchAgent: payload validation and the app call", async () => {
  const schema = commandPayloadSchemas.switchAgent;
  assert.equal(schema.safeParse({ externalAgent: null }).success, true);
  assert.equal(schema.safeParse({ externalAgent: { id: "codex", worktree: true } }).success, true);
  assert.equal(schema.safeParse({ externalAgent: { id: "", worktree: true } }).success, false);
  assert.equal(schema.safeParse({ externalAgent: { id: "codex", worktree: true, command: "sh" } }).success, false);
  assert.equal(schema.safeParse({}).success, false);
  const calls: unknown[] = [];
  const record = { traceContext: { traceId: "t" }, app: { switchExternalAgent: async (request: unknown) => void calls.push(request) } };
  const host = { getRecord: (sessionId: string) => (sessionId === "s" ? record : undefined) };
  await NATIVE_HANDLERS.switchAgent(host as never, { sessionId: "s", payload: { externalAgent: { id: "codex", worktree: false } } } as never);
  await NATIVE_HANDLERS.switchAgent(host as never, { sessionId: "s", payload: { externalAgent: null } } as never);
  assert.deepEqual(calls, [{ agentId: "codex", useWorktree: false }, null]);
});

test("compactExternalAgent: closed payload and the app call", async () => {
  const schema = commandPayloadSchemas.compactExternalAgent;
  assert.equal(schema.safeParse({}).success, true);
  assert.equal(schema.safeParse({ sessionId: "other" }).success, false);
  const calls: string[] = [];
  const record = { traceContext: { traceId: "t" }, app: { compactExternalAgent: async () => void calls.push("compact") } };
  const host = { getRecord: (sessionId: string) => (sessionId === "s" ? record : undefined) };
  await NATIVE_HANDLERS.compactExternalAgent(host as never, { sessionId: "s", payload: {} } as never);
  assert.deepEqual(calls, ["compact"]);
  await assert.rejects(
    NATIVE_HANDLERS.compactExternalAgent(host as never, { sessionId: "missing", payload: {} } as never),
    /unknown session|not found/iu,
  );
});

test("dismissExternalAgentCompaction validates and forwards the prompt identity", async () => {
  const schema = commandPayloadSchemas.dismissExternalAgentCompaction;
  assert.equal(schema.safeParse({ lastPromptAt: 1_790_000_000_000 }).success, true);
  assert.equal(schema.safeParse({ lastPromptAt: 1_790_000_000_000, extra: true }).success, false);
  assert.equal(schema.safeParse({ lastPromptAt: -1 }).success, false);
  const calls: number[] = [];
  const record = {
    traceContext: { traceId: "t" },
    app: { dismissExternalAgentCompaction: async (lastPromptAt: number) => void calls.push(lastPromptAt) },
  };
  const host = { getRecord: (sessionId: string) => (sessionId === "s" ? record : undefined) };
  await NATIVE_HANDLERS.dismissExternalAgentCompaction(host as never, {
    sessionId: "s",
    payload: { lastPromptAt: 1_790_000_000_000 },
  } as never);
  assert.deepEqual(calls, [1_790_000_000_000]);
});

test("stored Claude binding retains idle and handled prompt timestamps", () => {
  const parsed = parseExternalAgentBinding({
    version: 1,
    agentId: "claude-code",
    title: "Claude Code",
    useWorktree: false,
    idleCompactionMode: "before-cache-expires",
    lastPromptAt: 1_790_000_000_000,
    lastTurnEndedAt: 1_790_000_100_000,
    compactionHandledForPromptAt: 1_790_000_000_000,
  });
  assert.equal(parsed?.idleCompactionMode, "before-cache-expires");
  assert.equal(parsed?.lastPromptAt, 1_790_000_000_000);
  assert.equal(parsed?.lastTurnEndedAt, 1_790_000_100_000);
  assert.equal(parsed?.compactionHandledForPromptAt, 1_790_000_000_000);
});

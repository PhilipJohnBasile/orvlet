import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationSnapshot, PendingInteraction, CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import type { RemoteControlAction } from "@orvlet/shared";
import { dispatchRemoteAction } from "@orvlet/shared/remote-control-policy/ownerAdapter";
import { permissionMessages } from "@orvlet/shared/remote-control-policy/englishMessages";
import enUS from "../src/i18n/locales/en-US.js";
function permission(
  interactionId: string,
  overrides: { toolName?: string; options?: Array<{ optionId: string; kind: string }>; detail?: unknown; summary?: string } = {},
): PendingInteraction {
  return {
    interactionId,
    kind: "permission",
    anchorRowId: null,
    createdAt: 1,
    payload: {
      kind: "permission",
      toolCallId: `call-${interactionId}`,
      toolName: overrides.toolName ?? "Bash",
      summary: overrides.summary ?? "Tool has side effects and requires approval",
      detail: overrides.detail ?? { command: "npm test" },
      options: (
        overrides.options ?? [
          { optionId: "allow", kind: "allowOnce" },
          { optionId: "always", kind: "allowAlways" },
          { optionId: "deny", kind: "deny" },
        ]
      ).map((option) => ({ ...option, label: option.optionId })),
      fullAccessOption: { optionId: "fullAccess", kind: "custom", label: "Full access" },
    },
  } as PendingInteraction;
}

function snapshot(
  overrides: {
    pending?: PendingInteraction[];
    phase?: string;
    canStop?: boolean;
    rows?: unknown[];
    firstRowId?: number | null;
  } = {},
): ConversationSnapshot {
  const rows = overrides.rows ?? [];
  return {
    sessionId: "task-1",
    pendingInteractions: overrides.pending ?? [],
    meta: { title: "Fix the build" },
    control: {
      phase: overrides.phase ?? "completedSuccess",
      canStop: overrides.canStop ?? false,
      activeWorks: overrides.canStop ? [{ kind: "primaryTurn", foregroundExecutionId: "exec-1", startedAt: 1 }] : [],
    },
    rows: { window: rows, totalCount: rows.length, firstRowId: overrides.firstRowId ?? ((rows[0] as { rowId?: number })?.rowId ?? null) },
  } as unknown as ConversationSnapshot;
}


function harness(value: ConversationSnapshot | null) {
  const commands: CommandEnvelope[] = [];
  const results: unknown[] = [];
  const listeners = new Set<() => void>();
  let releases = 0;
  const owner = {
    acquire: () => ({ store: { getState: () => ({ snapshot: value }), subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } }, release: () => { releases++; } }),
    createCommand: (input: Pick<CommandEnvelope, "type" | "sessionId" | "payload">) => ({ ...input, commandId: "fixture-command", clientId: "fixture-phone", issuedAt: 1 }) as CommandEnvelope,
    sendCommand: async (command: CommandEnvelope) => { commands.push(command); return { status: "accepted" } as const; },
  };
  return { commands, results, owner, releases: () => releases, set: (next: ConversationSnapshot) => { value = next; for (const fn of listeners) fn(); } };
}
function action(request: RemoteControlAction["request"]): RemoteControlAction {
  return { actionId: "fixture-action", taskId: "task-1", request, device: { id: "paired", name: "Fixture phone" } };
}
const tick = () => new Promise((done) => setImmediate(done));
test("projection does not answer an approval; explicit phone action submits once and releases the lease", async () => {
  const h = harness(snapshot({ pending: [permission("ask-1")] }));
  assert.equal(h.commands.length, 0);
  dispatchRemoteAction(h.owner, action({ action: "approve", interactionId: "ask-1" }), (r) => h.results.push(r));
  await tick();
  assert.equal(h.commands.length, 1);
  assert.deepEqual(h.commands[0]?.payload, { interactionId: "ask-1", answer: { optionId: "allow" } });
  assert.equal(h.releases(), 1);
});
test("high risk approval is refused but explicit denial reaches the same runtime command port", async () => {
  const value = snapshot({ pending: [permission("risk", { detail: { command: "example", dangerouslyDisableSandbox: true } })] });
  const h = harness(value);
  dispatchRemoteAction(h.owner, action({ action: "approve", interactionId: "risk" }), (r) => h.results.push(r));
  assert.equal(h.commands.length, 0);
  assert.equal((h.results[0] as { outcome: string }).outcome, "refused");
  dispatchRemoteAction(h.owner, action({ action: "deny", interactionId: "risk" }), (r) => h.results.push(r));
  await tick();
  assert.deepEqual(h.commands[0]?.payload, { interactionId: "risk", answer: { optionId: "deny" } });
});
test("disposal before a snapshot prevents late command submission and releases once", () => {
  const h = harness(null);
  const dispose = dispatchRemoteAction(h.owner, action({ action: "reply", text: "hello" }), (r) => h.results.push(r));
  dispose(); dispose(); h.set(snapshot());
  assert.equal(h.commands.length, 0); assert.equal(h.results.length, 0); assert.equal(h.releases(), 1);
});
test("stop carries the runtime foreground execution fence", async () => {
  const h = harness(snapshot({ canStop: true, phase: "running" }));
  dispatchRemoteAction(h.owner, action({ action: "stop" }), (r) => h.results.push(r));
  await tick(); assert.deepEqual(h.commands[0]?.payload, { expectedForegroundExecutionId: "exec-1" });
});
test("headless approval English matches current desktop messages", () => {
  for (const [key, value] of Object.entries(permissionMessages)) assert.equal(enUS[key], value, key);
});

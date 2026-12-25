// Synthetic command/app peers only: no provider, binary, account or Electron launch.
import assert from "node:assert/strict";
import test from "node:test";
import { commandPayloadSchemas } from "@orvlet/shared/orvlet-protocol-v4";
import { canStartFreshScheduledRun } from "../src/orvlet-protocol-v4/commands/handlers/session-turn-running.js";
import { startPromptTurn } from "../src/orvlet-protocol-v4/commands/prompt-turn.js";
import { createInputFacade } from "../src/app/input-facade.js";

test("fresh option is validated and rejects queued, active, external, join and unidentified delivery", () => {
  assert.equal(commandPayloadSchemas.sendText.safeParse({ text: "run", freshProviderSession: "true" }).success, false);
  const payload = commandPayloadSchemas.sendText.parse({ text: "run", automationId: "automation-fixture", freshProviderSession: true });
  for (const kind of ["idle", "queued", "active", "external", "join", "missing-id"]) {
    const record: any = { app: { sessionId: "s", externalAgent: kind === "external" ? {} : undefined, runtime: {} }, activeAbortController: kind === "active" ? {} : undefined };
    const host: any = { getQueueLength: () => kind === "queued" ? 1 : 0 };
    assert.equal(canStartFreshScheduledRun(host, record, { ...payload, ...(kind === "join" ? { sendNowMode: "join" } : {}), ...(kind === "missing-id" ? { automationId: undefined } : {}) }), kind === "idle");
  }
});
test("fresh flag and idle requirement survive prompt-turn and app preparation to Core admission", async () => {
  let calls = 0;
  const facade = createInputFacade({ sessionId: "s", traceContext: {}, logger: { warn() {} }, async prepareUserExecutionBoundary() {},
    runtime: { async admitPrompt(_text: string, _attachments: unknown, options: any) {
      calls++; assert.equal(options.freshProviderSession, true); assert.equal(options.requireIdle, true); assert.equal(options.verbatim, true);
      return { kind: "rejected", reason: "busy" };
    } } } as never);
  const record: any = { app: { sessionId: "s", ...facade, runtime: {} }, workspace: { workspacePath: "/synthetic" } };
  await assert.rejects(startPromptTurn({} as never, record, { content: "run", inputId: "automation-fixture:1", automationId: "automation-fixture", freshProviderSession: true }), /Core prompt admission rejected: busy/);
  assert.equal(calls, 1);
});

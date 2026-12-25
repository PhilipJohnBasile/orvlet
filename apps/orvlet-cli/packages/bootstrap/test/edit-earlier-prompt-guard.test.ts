// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/edit-earlier-prompt-guard.test.ts
// The editUserQuery handler's own guard (specs/conversation-actions.md, "Edit a sent prompt"): even
// when the projection still offers Edit on an earlier prompt, the handler refuses it with
// guard.latestQueryEditOnly while a turn of the task runs, before touching the runtime; the latest
// prompt stays editable (its edit stops the running turn first). The host is a minimal stand-in
// for the gateway views the handler reads.
import assert from "node:assert/strict";
import test from "node:test";
// Through the handler table, as the executor loads it (the module graph has a cycle through session-flow).
import { NATIVE_HANDLERS } from "../src/orvlet-protocol-v4/commands/handlers/index.ts";

const forkEditRetryHandlers = { editUserQuery: NATIVE_HANDLERS.editUserQuery };

function host(options: { laterTurns: boolean; running: boolean }) {
  const calls: string[] = [];
  const record = {
    app: {
      sessionId: "sess_guard",
      runtime: new Proxy({}, { get: (_target, key) => () => { calls.push(`runtime.${String(key)}`); throw new Error("stop here"); } }),
    },
    traceContext: {},
    workspace: { workspacePath: "/work" },
    persistence: "immediate",
    ...(options.running ? { activeAbortController: new AbortController() } : {}),
  };
  return {
    calls,
    host: {
      getRecord: () => record,
      resolveRowActionTarget: () => ({
        ok: true,
        action: "editUserQuery",
        row: { rowId: 3, turnId: "turn-1" },
        editTarget: { transcriptMessageId: "msg-1", intent: {}, attachments: [] },
      }),
      getMessageIdsForTurnRow: () => ["msg-1", "msg-2"],
      getMessageIdsFromTurnRow: () => (options.laterTurns ? ["msg-1", "msg-2", "msg-3", "msg-4"] : ["msg-1", "msg-2"]),
    },
  };
}

const envelope = {
  commandId: "cmd-1",
  clientId: "client",
  sessionId: "sess_guard",
  type: "editUserQuery",
  payload: { target: { rowId: 3, entityId: "entity-1" }, newText: "Rewritten" },
  issuedAt: 1,
};

test("an earlier prompt is refused while a turn runs, before the runtime is touched", async () => {
  const { host: fake, calls } = host({ laterTurns: true, running: true });
  await assert.rejects(
    forkEditRetryHandlers.editUserQuery(fake as never, envelope as never),
    (error: { reasonCode?: string }) => error.reasonCode === "guard.latestQueryEditOnly",
  );
  assert.deepEqual(calls, [], "nothing was stopped or rewound");
});

test("the same earlier prompt passes the guard when nothing runs, and the latest prompt passes while running", async () => {
  for (const options of [{ laterTurns: true, running: false }, { laterTurns: false, running: true }]) {
    const { host: fake } = host(options);
    await assert.rejects(forkEditRetryHandlers.editUserQuery(fake as never, envelope as never), (error: { reasonCode?: string }) => {
      assert.notEqual(error.reasonCode, "guard.latestQueryEditOnly", JSON.stringify(options));
      return true;
    });
  }
});

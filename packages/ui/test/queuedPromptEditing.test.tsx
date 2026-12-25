// Editing a queued prompt from the desktop queue panel (Hermes-style queue editing). The real
// ConversationQueuePanel offers Edit on each queued prompt (not on a queued /compact), locks the row
// while the edit is pending, and SessionPane restores the prompt's text, attachments and settings
// into the composer only after its delete was accepted. The runtime side (deleteQueueItem and
// editQueueItem on a running conversation) is covered by
// apps/orvlet-cli/packages/bootstrap/test/v4-queue-editing.test.ts.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/queuedPromptEditing.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationSnapshot, QueueState } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { ConversationQueuePanel } from "../src/v4/ConversationQueuePanel.js";
import {
  resolveQueuedComposerRestore,
  shouldRestoreQueuedComposerFromAck,
} from "../src/v4/queuedComposerRestore.js";

const modelSelection = { providerId: "local", modelId: "qwen", options: { reasoningLevel: "low" } };
function item(queueItemId: string, kind: "sendText" | "sendGoalCommand" | "compact", text: string) {
  return {
    queueItemId,
    kind,
    text,
    sourceCommandId: `cmd-${queueItemId}`,
    clientId: "client-1",
    attachments: kind === "sendText" ? [{ attachmentId: "att-1", kind: "file", name: "notes.md" }] : [],
    ...(kind === "compact" ? {} : { modelSelection, mode: "build", planEnabled: false }),
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: 1, queuePosition: 0 },
    steer: { state: "notRequested" },
    dispatch: { state: "queued" },
    admittedAt: 1,
  };
}
const queue = {
  autoDrain: true,
  items: [item("q1", "sendText", "Rename the parser"), item("q2", "compact", ""), item("q3", "sendGoalCommand", "ship the release")],
} as unknown as QueueState;

test("Edit is offered on queued prompts, reports the item and locks its row while pending", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const edited: string[] = [];
  const render = (pending: string | null) =>
    root.render(
      <OrvletIntlProvider>
        <TooltipProvider>
          <ConversationQueuePanel
            queue={queue}
            onEditItem={(id) => void edited.push(id)}
            onDeleteItem={() => {}}
            pendingEditQueueItemId={pending}
          />
        </TooltipProvider>
      </OrvletIntlProvider>,
    );
  await act(async () => render(null));
  try {
    const doc = container.ownerDocument;
    const anyEdit = [...doc.querySelectorAll<HTMLButtonElement>("button[aria-label='Edit']")];
    assert.equal(anyEdit.length, 2, "a queued /compact has no Edit");
    const first = anyEdit.find((button) => button.dataset.queueItemId === "q1")!;
    assert.ok(first);
    await act(async () => first.click());
    assert.deepEqual(edited, ["q1"]);

    await act(async () => render("q1"));
    const row = doc.querySelector<HTMLElement>("li[data-queue-item-id='q1']")!;
    assert.equal(row.dataset.editPending, "true");
    const locked = [...row.querySelectorAll<HTMLButtonElement>("button")];
    assert.ok(locked.every((button) => button.disabled), "every control of the pending row is locked");
  } finally {
    await act(async () => root.unmount());
  }
});

test("the composer gets back the prompt's text, attachments and settings; a no-op delete restores nothing", () => {
  const snapshot = { revision: 42, queue } as unknown as ConversationSnapshot;
  assert.deepEqual(resolveQueuedComposerRestore(snapshot, "q1"), {
    baseRevision: 42,
    queueItemId: "q1",
    sourceCommandId: "cmd-q1",
    inputKind: "sendText",
    text: "Rename the parser",
    attachments: [{ attachmentId: "att-1", kind: "file", name: "notes.md" }],
    config: { mode: "build", planEnabled: false, modelSelection },
  });
  // A queued goal comes back as the /goal command the user typed.
  assert.equal(resolveQueuedComposerRestore(snapshot, "q3")?.text, "/goal ship the release");
  assert.equal(resolveQueuedComposerRestore(snapshot, "q2"), null, "a queued /compact is not editable");
  assert.equal(resolveQueuedComposerRestore(snapshot, "gone"), null);

  assert.equal(shouldRestoreQueuedComposerFromAck("accepted"), true);
  assert.equal(shouldRestoreQueuedComposerFromAck("duplicate"), true);
  // The item already ran or was removed elsewhere: restoring would send it twice.
  assert.equal(shouldRestoreQueuedComposerFromAck("noop"), false);
  assert.equal(shouldRestoreQueuedComposerFromAck("stale"), false);
  assert.equal(shouldRestoreQueuedComposerFromAck("rejected"), false);
});

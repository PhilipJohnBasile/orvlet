// The queue row action names what it will do (specs/queued-prompts.md, "Send now: Interrupt or Join").
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/queueRowActions.conversationLoop.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { QueueState } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { ConversationQueuePanel } from "../src/v4/ConversationQueuePanel.js";

const modelSelection = { providerId: "local", modelId: "qwen" };
function item(queueItemId: string, kind: "sendText" | "sendGoalCommand" | "compact", text: string, extra: Record<string, unknown> = {}) {
  return {
    queueItemId,
    kind,
    text,
    sourceCommandId: `cmd-${queueItemId}`,
    clientId: "client-1",
    attachments: [],
    ...(kind === "compact" ? {} : { modelSelection, mode: "build", planEnabled: false }),
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: 1, queuePosition: 0 },
    steer: { state: "notRequested" },
    dispatch: { state: "queued" },
    admittedAt: 1,
    ...extra,
  };
}

async function renderPanel(queue: QueueState, props: Record<string, unknown> = {}) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <TooltipProvider>
          <ConversationQueuePanel queue={queue} onSendNow={() => {}} {...props} />
        </TooltipProvider>
      </OrvletIntlProvider>,
    ),
  );
  return { container, unmount: () => act(async () => root.unmount()) };
}

function sendNowButton(container: HTMLElement, id: string): HTMLButtonElement {
  const button = container.ownerDocument.querySelector<HTMLButtonElement>(
    `li[data-queue-item-id='${id}'] button[data-send-now-mode]`,
  );
  assert.ok(button, `send-now button for ${id}`);
  return button;
}

const queue = {
  autoDrain: true,
  items: [item("q1", "sendText", "Rename the parser"), item("q2", "compact", ""), item("q3", "sendGoalCommand", "ship it")],
} as unknown as QueueState;

test("interrupt mode (the default) labels the row Send now and says it stops the current turn", async () => {
  const { container, unmount } = await renderPanel(queue);
  try {
    const button = sendNowButton(container, "q1");
    assert.match(button.textContent ?? "", /Send now/u);
    assert.match(button.getAttribute("aria-description") ?? "", /Stops the current turn/u);
    assert.match(sendNowButton(container, "q2").textContent ?? "", /Run now/u, "/compact keeps Run now");
  } finally {
    await unmount();
  }
});

test("join mode labels an ordinary message Steer; /compact and /goal keep their interrupting labels", async () => {
  const { container, unmount } = await renderPanel(queue, { sendNowMode: "join" });
  try {
    assert.match(sendNowButton(container, "q1").textContent ?? "", /Steer/u);
    assert.match(sendNowButton(container, "q2").textContent ?? "", /Run now/u);
    assert.match(sendNowButton(container, "q3").textContent ?? "", /Send now/u);
  } finally {
    await unmount();
  }
});

test("an attachment-only row shows the placeholder and the attachment count", async () => {
  const attachmentQueue = {
    autoDrain: true,
    items: [item("a1", "sendText", "", { attachments: [{ kind: "image", path: "/tmp/a.png" }, { kind: "file", path: "/tmp/b.txt" }] })],
  } as unknown as QueueState;
  const { container, unmount } = await renderPanel(attachmentQueue, { currentModel: modelSelection });
  try {
    const row = container.ownerDocument.querySelector("li[data-queue-item-id='a1']")!;
    assert.match(row.textContent ?? "", /\(attachments only\)/u);
    assert.equal(row.querySelector("[data-testid='queue-item-chip-attachments']")?.textContent, "2");
    assert.equal(row.querySelector("[data-testid='queue-item-chip-model']"), null, "same model: no model chip");
  } finally {
    await unmount();
  }
});

test("a row with a different model shows its name, and Plan shows when planning", async () => {
  const modelQueue = {
    autoDrain: true,
    items: [item("m1", "sendText", "Plan the refactor", { modelSelection: { providerId: "local", modelId: "glm-4.7" }, planEnabled: true })],
  } as unknown as QueueState;
  const { container, unmount } = await renderPanel(modelQueue, { currentModel: modelSelection });
  try {
    const row = container.ownerDocument.querySelector("li[data-queue-item-id='m1']")!;
    assert.equal(row.querySelector("[data-testid='queue-item-chip-model']")?.textContent, "glm-4.7");
    assert.equal(row.querySelector("[data-testid='queue-item-chip-plan']")?.textContent, "Plan");
    assert.equal(row.querySelector("[data-testid='queue-item-chip-attachments']"), null);
    const list = container.ownerDocument.querySelector("[data-testid='v4-queue-list']")!;
    assert.match(list.className, /max-h-/u, "the list scrolls past a maximum height");
  } finally {
    await unmount();
  }
});

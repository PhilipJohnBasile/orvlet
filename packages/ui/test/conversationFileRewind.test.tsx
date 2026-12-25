// Exercise both consumers of applyFileRewind through their actual confirmation buttons.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  CommandAck,
  TurnHeaderRow,
  V4ConversationFileRewindPreviewResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AssistantRegenerateMenu } from "../src/v4/AssistantTurnActionMenus.js";
import { ConversationFileSummaryPanel } from "../src/v4/ConversationFileSummaryPanel.js";
import type { ConversationRowRenderContext } from "../src/v4/conversationRowContext.js";
import type { RetryTurnOptions } from "../src/v4/regenerateTurn.js";

const { document } = testDom.window;
const file = { operationCount: 1, path: "notes.txt", toolNames: ["Edit"] };
const safe: V4ConversationFileRewindPreviewResult = {
  canApply: true,
  safeFiles: [{ ...file, action: "restore" }],
  unsafeFiles: [],
  ignoredFiles: [],
};
const conflict: V4ConversationFileRewindPreviewResult = {
  canApply: false,
  safeFiles: [],
  unsafeFiles: [{ ...file, reason: "external_modified" }],
  ignoredFiles: [],
};
const header = {
  rowId: "header",
  entityId: "turn",
  actions: { canRewindFiles: true },
  state: "completed",
  fileChanges: { files: 1, additions: 1, deletions: 1 },
} as TurnHeaderRow;

function receipt(applied: boolean, status: CommandAck["status"] = "accepted"): CommandAck {
  return {
    status, commandId: "undo", revisionAtDecision: 4,
    result: { type: "applyFileRewind", applied, preview: applied ? safe : conflict, response: "" },
  };
}

function button(label: string) {
  const element = [...document.querySelectorAll("button")].find((el) => el.textContent === label);
  assert.ok(element, `Missing button ${label}`);
  return element;
}

async function click(selector: string) {
  const el = document.querySelector<HTMLElement>(selector);
  assert.ok(el, `Missing ${selector}`);
  await act(async () => { el.click(); });
}

async function mount(action: "undo" | "regenerate", apply: () => Promise<CommandAck>) {
  const root = createRoot(document.getElementById("root")!);
  const retries: Array<RetryTurnOptions | undefined> = [];
  const context = {
    workspacePath: "/project",
    previewFileRewind: async () => safe,
    applyFileRewind: apply,
  } as ConversationRowRenderContext;
  await act(async () => root.render(
    <OrvletIntlProvider>
      <TooltipProvider>
        {action === "undo" ? (
          <ConversationFileSummaryPanel header={header} context={context} />
        ) : (
          <AssistantRegenerateMenu
            header={header}
            target={{ rowId: "reply", entityId: "answer" }}
            context={context}
            onRetry={(_, options) => { retries.push(options); }}
          />
        )}
      </TooltipProvider>
    </OrvletIntlProvider>,
  ));
  return {
    retries,
    async confirm() {
      if (action === "undo") {
        await act(async () => { button("Undo").click(); });
      } else {
        const trigger = document.querySelector<HTMLElement>('[data-testid="v4-regenerate-reply"]')!;
        await act(async () => {
          trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        });
        await click('[data-testid="v4-regenerate-reply-same"]');
        await click('[data-testid="v4-regenerate-undo-files"]');
      }
      assert.equal(button("Undo files").disabled, false);
      await act(async () => { button("Undo files").click(); });
    },
    unmount: () => act(async () => root.unmount()),
  };
}

for (const action of ["undo", "regenerate"] as const) {
  test(`${action} keeps the updated conflict visible on an accepted but unapplied undo`, async () => {
    const view = await mount(action, async () => receipt(false));
    try {
      await view.confirm();
      assert.deepEqual(view.retries, []);
      assert.match(document.body.textContent!, /file changed externally/i);
      assert.match(document.querySelector('[role="alert"]')!.textContent!, /Undo stopped/);
      assert.equal(button("Undo files").disabled, true);
    } finally {
      await view.unmount();
    }
  });

  test(`${action} discards the stale preview when the write cannot be confirmed`, async () => {
    const ack = receipt(true);
    const outcomes: Array<() => Promise<CommandAck>> = [
      async () => ({ ...ack, result: undefined }),
      async () => ({ ...ack, status: "duplicate", result: undefined }),
      async () => ({ ...ack, status: "stale" }),
      async () => ({ ...ack, result: { type: "inputDisposition", delivery: "startNow" } }),
      async () => { throw new Error("disconnected"); },
      () => { throw new Error("session closed"); },
    ];
    for (const apply of outcomes) {
      const view = await mount(action, apply);
      try {
        await view.confirm();
        assert.deepEqual(view.retries, []);
        assert.match(document.querySelector('[role="alert"]')!.textContent!, /Check your files/);
        assert.doesNotMatch(document.body.textContent!, /Safe to undo 1/i);
        assert.equal(button("Undo files").disabled, true);
      } finally {
        await view.unmount();
      }
    }
  });

  test(`${action} accepts a confirmed rewind, including a cached result`, async () => {
    for (const status of ["accepted", "duplicate"] as const) {
      const view = await mount(action, async () => receipt(true, status));
      try {
        await view.confirm();
        assert.deepEqual(view.retries, action === "undo" ? [] : [{ followsFileRewind: true }]);
        assert.equal(document.querySelector('[role="dialog"]'), null);
      } finally {
        await view.unmount();
      }
    }
  });
}

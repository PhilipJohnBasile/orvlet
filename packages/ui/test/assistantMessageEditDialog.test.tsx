// specs/assistant-message-edit.md: the Edit message dialog and the rejection wording.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/assistantMessageEditDialog.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AssistantMessageEditDialog, type AssistantMessageEditHandler } from "../src/v4/AssistantMessageEditDialog.js";
import { describeAssistantEditRejection } from "../src/v4/assistantEditRejection.js";

const target = { rowId: 4, entityId: "a1" };

async function render(props: { reasoning: string | undefined; onSave: AssistantMessageEditHandler }) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <AssistantMessageEditDialog
          target={target}
          initialText="Answer"
          initialReasoning={props.reasoning}
          open
          onOpenChange={() => undefined}
          onSave={props.onSave}
        />
      </OrvletIntlProvider>,
    ),
  );
  const byId = (id: string) => testDom.window.document.body.querySelector(`[data-testid=${id}]`) as HTMLElement | null;
  return { byId, unmount: () => act(async () => root.unmount()) };
}

async function type(element: HTMLElement | null, value: string) {
  assert.ok(element);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

test("Save needs a change and non-empty fields, and sends only the changed fields", async () => {
  const calls: unknown[] = [];
  const view = await render({ reasoning: "Thinking", onSave: async (_target, edit) => (calls.push(edit), { ok: true }) });
  const save = view.byId("assistant-edit-save") as HTMLButtonElement;
  assert.equal(save.disabled, true, "nothing changed");
  await type(view.byId("assistant-edit-reasoning"), "   ");
  assert.equal(save.disabled, true, "blank thinking");
  await type(view.byId("assistant-edit-reasoning"), "New thinking");
  assert.equal(save.disabled, false);
  await act(async () => save.click());
  assert.deepEqual(calls, [{ reasoning: "New thinking" }]);
  await view.unmount();
});

test("a message without thinking shows only the answer field, and a rejection is shown", async () => {
  const view = await render({ reasoning: undefined, onSave: async () => ({ ok: false, message: "Wait for the running turn to finish." }) });
  assert.equal(view.byId("assistant-edit-reasoning"), null);
  await type(view.byId("assistant-edit-text"), "New answer");
  await act(async () => (view.byId("assistant-edit-save") as HTMLButtonElement).click());
  assert.match(view.byId("assistant-edit-error")?.textContent ?? "", /running turn/u);
  await view.unmount();
});

test("every rejection code has plain wording", () => {
  assert.match(describeAssistantEditRejection("guard.assistantEditTurnActive"), /running turn/u);
  assert.match(describeAssistantEditRejection("guard.assistantEditEmpty"), /empty/u);
  assert.match(describeAssistantEditRejection(undefined), /could not be edited/u);
});

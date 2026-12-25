// Run with: pnpm --dir packages/ui exec tsx --test test/conversationStateAcrossCodeFocus.row1609.test.tsx
// Row 1609 (specs/editor-workspace.md, "Chat and Code"): Code focus hides the conversation; when it is
// shown again its scroll offsets and its focus are restored.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { useConversationStateAcrossCodeFocus } from "../src/app-shell/useConversationStateAcrossCodeFocus.js";

function Group({ focusSidePane }: { focusSidePane: boolean }) {
  useConversationStateAcrossCodeFocus("group-under-test", focusSidePane);
  return (
    <div id="group-under-test">
      <div data-panel="" id="conversation-column">
        <div data-testid="scroller" style={{ overflowY: "auto" }} />
        <textarea data-testid="composer" />
      </div>
      <button type="button" data-testid="outside">Code</button>
    </div>
  );
}

const flush = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

test("scroll offset and focus in the conversation come back after Code focus", async () => {
  const document = testDom.window.document;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Group focusSidePane={false} />));
  const scroller = document.querySelector<HTMLElement>('[data-testid="scroller"]')!;
  const composer = document.querySelector<HTMLTextAreaElement>('[data-testid="composer"]')!;
  scroller.scrollTop = 135;
  scroller.dispatchEvent(new testDom.window.Event("scroll"));
  composer.focus();
  assert.equal(document.activeElement, composer);

  // Code focus: the column is hidden; its offset is clamped and its focus dropped.
  await act(async () => root.render(<Group focusSidePane />));
  scroller.scrollTop = 0;
  composer.blur();
  assert.equal(document.activeElement, document.body);

  await act(async () => root.render(<Group focusSidePane={false} />));
  await flush();
  assert.equal(scroller.scrollTop, 135, "scroll offset restored");
  assert.equal(document.activeElement, composer, "focus returned to the composer");

  // Focus moved to another element on purpose: it is not pulled back.
  const outside = document.querySelector<HTMLButtonElement>('[data-testid="outside"]')!;
  outside.focus();
  await act(async () => root.render(<Group focusSidePane />));
  await act(async () => root.render(<Group focusSidePane={false} />));
  await flush();
  assert.equal(document.activeElement, outside);
  await act(async () => root.unmount());
  container.remove();
});

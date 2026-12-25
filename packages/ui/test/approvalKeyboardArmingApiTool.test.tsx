// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/approvalKeyboardArmingApiTool.test.tsx
// specs/tool-approvals.md, "Keyboard arming after focus changes": the API tool approval dialog
// (ApiToolHost) guards its answer keys per request. Separate file: Radix portals need the DOM
// installed before React DOM loads (domGlobals).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { APPROVAL_KEYBOARD_ARMING_DELAY_MS } from "../src/lib/approvalKeyboardArming.js";
import { ApiToolHost } from "../src/api-tools/ApiToolHost.js";
import { apiToolApprovals } from "../src/api-tools/apiToolApprovals.js";
import { SettingsTestProviders } from "./settingsTestProviders.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const keyDown = (target: Element, key: string) => {
  const event = new testDom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, code: key });
  target.dispatchEvent(event);
  target.dispatchEvent(new testDom.window.KeyboardEvent("keyup", { bubbles: true, cancelable: true, key, code: key }));
  return event;
};

function approval(requestId: string) {
  return {
    title: "Use “search” from docs?",
    request: {
      requestId,
      keyName: "ci",
      tool: "search",
      server: "docs",
      arguments: { q: "x" },
      workspace: { name: "fixture", workspacePath: "/fixture" },
    } as never,
  };
}

test("API tool approval dialog: answer keys wait for the delay, again for the next request; clicks answer", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    apiToolApprovals.add(approval("api-1"));
    await act(async () =>
      root.render(
        <SettingsTestProviders>
          <OrvletIntlProvider>
            <TabStoreProvider>
              <ApiToolHost />
            </TabStoreProvider>
          </OrvletIntlProvider>
        </SettingsTestProviders>,
      ),
    );
    await wait(30);
    const doc = testDom.window.document;
    const guard = () => doc.querySelector("[data-testid='api-tool-approval'] [data-approval-keys]")!;
    assert.ok(guard(), "the dialog content is guarded");
    assert.equal(guard().getAttribute("data-approval-keys"), "paused");
    const hint = guard().querySelector("[data-testid='approval-keys-paused-hint']")!;
    assert.equal(hint.getAttribute("aria-live"), "polite");
    assert.match(hint.textContent ?? "", /Keys are paused/u);
    let deny = doc.querySelector("[data-testid='api-tool-deny']")!;
    let event!: KeyboardEvent;
    await act(async () => {
      event = keyDown(deny, "Enter");
    });
    assert.equal(event.defaultPrevented, true, "Enter on a choice is stopped during the delay");
    await wait(APPROVAL_KEYBOARD_ARMING_DELAY_MS + 150);
    assert.equal(guard().getAttribute("data-approval-keys"), "armed");
    await act(async () => {
      event = keyDown(deny, "Enter");
    });
    assert.equal(event.defaultPrevented, false, "after the delay Enter reaches the choice");

    // The next request in the same dialog resets the delay (current.request.requestId).
    await act(async () => {
      apiToolApprovals.remove("api-1");
      apiToolApprovals.add(approval("api-2"));
    });
    await wait(30);
    assert.equal(guard().getAttribute("data-approval-keys"), "paused");
    deny = doc.querySelector("[data-testid='api-tool-deny']")!;
    await act(async () => {
      event = keyDown(deny, "Enter");
    });
    assert.equal(event.defaultPrevented, true);

    // A click is not delayed by this guard (only by the dialog's older double-click settle).
    await wait(700);
    await act(async () => {
      (doc.querySelector("[data-testid='api-tool-deny']") as HTMLButtonElement).click();
    });
    assert.equal(apiToolApprovals.all().length, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

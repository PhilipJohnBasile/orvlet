import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { InlineApprovalHost } from "../src/v4/InlineApprovalHost.js";
const document = testDom.window.document;

test("renders inside the owning tool call's anchor when it exists, docked otherwise", async () => {
  const mount = document.getElementById("root")!;
  const anchorHost = document.createElement("div");
  anchorHost.innerHTML = '<div data-approval-anchor="call-1"></div>';
  document.body.appendChild(anchorHost);
  const root = createRoot(mount);
  try {
    await act(async () => root.render(<InlineApprovalHost toolCallId="call-1"><p id="prompt">Allow?</p></InlineApprovalHost>));
    const prompt = document.getElementById("prompt")!;
    assert.equal(prompt.closest("[data-approval-anchor='call-1']") !== null, true);
    await act(async () => root.render(<InlineApprovalHost toolCallId="missing"><p id="prompt">Allow?</p></InlineApprovalHost>));
    assert.equal(document.getElementById("prompt")!.closest("[data-approval-anchor]"), null);
    assert.ok(mount.contains(document.getElementById("prompt")));
    await act(async () => root.render(<InlineApprovalHost toolCallId={undefined}><p id="prompt">Allow?</p></InlineApprovalHost>));
    assert.ok(mount.contains(document.getElementById("prompt")));
  } finally {
    await act(async () => root.unmount());
    anchorHost.remove();
  }
});

for (const intent of ["pointerdown", "mousedown", "Tab"] as const) {
  test(`automatic focus stays in composer until deliberate ${intent}`, async () => {
    const root = createRoot(document.getElementById("root")!);
    const composer = document.createElement("textarea");
    composer.dataset.testid = "v4-composer";
    const anchor = document.createElement("div");
    anchor.setAttribute("data-approval-anchor", "focus-call");
    document.body.append(composer, anchor);
    composer.focus();
    try {
      await act(async () => root.render(<InlineApprovalHost toolCallId="focus-call"><textarea /></InlineApprovalHost>));
      const answer = anchor.querySelector("textarea")!;
      answer.focus();
      assert.equal(document.activeElement === composer, true, "automatic mount focus must not interrupt typing");
      composer.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "x", bubbles: true }));
      answer.focus();
      assert.equal(document.activeElement === composer, true, "ordinary typing must retain the guard");
      composer.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Tab", repeat: true, bubbles: true }));
      answer.focus();
      assert.equal(document.activeElement === composer, true, "a held navigation key is not fresh intent");
      if (intent === "Tab") composer.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      else answer.dispatchEvent(new testDom.window.MouseEvent(intent, { bubbles: true }));
      answer.focus();
      assert.equal(document.activeElement === answer, true, "user-directed focus must reach the answer field immediately");
    } finally {
      await act(async () => root.unmount());
      composer.remove();
      anchor.remove();
    }
  });
}

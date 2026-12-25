// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { MarkdownPreviewContent } from "../src/previewPaneMarkdownContent.js";

test("the trusted native Select All route follows focus, preserves page ranges and never copies by itself", async (t) => {
  const listen = t.mock.method(document, "addEventListener");
  const unlisten = t.mock.method(document, "removeEventListener");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const selection = document.getSelection()!;
  t.after(async () => {
    selection.removeAllRanges();
    await act(async () => root.unmount());
    host.remove();
  });
  const source = "---\r\ntitle: Test\r\n---\r\n\r\n# Heading\r\n\r\n" +
    ("## Section\r\n\r\n" + "words ".repeat(730) + "\r\n\r\n").repeat(25) + "Unmounted tail.\r\n";
  await act(async () => root.render(
    <OrvletIntlProvider>
      <button type="button">Outside</button>
      <MarkdownPreviewContent sourceKey="one" content={source} />
      <MarkdownPreviewContent sourceKey="two" content={source + "Other preview."} />
    </OrvletIntlProvider>,
  ));
  const [first, second] = Array.from(host.querySelectorAll<HTMLElement>("[data-markdown-preview]"));
  const chunks = first!.querySelector<HTMLElement>("[data-chunked-markdown]")!;
  const container = chunks.parentElement!;
  const outside = host.querySelector("button")!;
  assert.ok(!chunks.textContent?.includes("Unmounted tail."));
  const copies: string[] = [];
  function copy(target: Element) {
    const event = new window.Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: {
      setData(type: string, value: string) {
        assert.equal(type, "text/plain");
        copies.push(value);
      },
    } });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }

  // JSDOM does not synthesize a trusted native command. Invoke the actual registered listeners
  // with the native event shape. The Electron fixtures independently require Chromium's event.
  const listeners = () => listen.mock.calls
    .filter(({ arguments: args }) => args[0] === "selectstart" && typeof args[1] === "function")
    .map(({ arguments: args }) => args[1] as EventListener);
  const native = (target: Element = document.body, cancelable = true) => {
    const event = new window.Event("selectstart", { bubbles: true, cancelable });
    const command = {
      isTrusted: true, target, cancelable,
      get defaultPrevented() { return event.defaultPrevented; },
      preventDefault: () => event.preventDefault(),
    } as unknown as Event;
    for (const listener of listeners()) listener.call(document, command);
    return event.defaultPrevented;
  };

  first!.focus();
  assert.equal(native(), true);
  assert.equal(document.activeElement, first);
  assert.equal(selection.getRangeAt(0).startContainer, container);
  assert.equal(selection.getRangeAt(0).endOffset, container.childNodes.length);
  assert.deepEqual(copies, []);
  assert.equal(copy(chunks), true);
  assert.deepEqual(copies, [source]);

  selection.selectAllChildren(chunks.querySelector("h1")!);
  assert.equal(copy(chunks), false);
  assert.equal(native(document.documentElement), true);
  selection.selectAllChildren(document.body);
  assert.equal(native(), false);
  assert.equal(copy(chunks), false);
  assert.equal(selection.getRangeAt(0).startContainer, document.body);

  selection.removeAllRanges();
  outside.focus();
  assert.equal(native(), false);
  second!.focus();
  assert.equal(native(), true);
  assert.equal(selection.getRangeAt(0).startContainer, second!.querySelector("[data-chunked-markdown]")?.parentElement);
  selection.removeAllRanges();

  first!.focus();
  assert.equal(native(chunks), false);
  assert.equal(native(document.body, false), false);
  const untrusted = new window.Event("selectstart", { bubbles: true, cancelable: true });
  document.body.dispatchEvent(untrusted);
  assert.equal(untrusted.defaultPrevented, false);
  document.body.dispatchEvent(new window.MouseEvent("pointerdown", { button: 0, bubbles: true }));
  assert.equal(native(), false, "a pointer drag retains normal selection");
  document.body.dispatchEvent(new window.MouseEvent("pointerup", { button: 0, bubbles: true }));
  const shadowHost = document.createElement("div");
  container.appendChild(shadowHost);
  const shadowInput = document.createElement("input");
  shadowHost.attachShadow({ mode: "open" }).appendChild(shadowInput);
  shadowInput.focus();
  assert.equal(document.activeElement, shadowHost);
  assert.equal(native(), false, "a shadow input retains its own selection");
  shadowHost.remove();
  for (const tag of ["input", "textarea", "select", "div"]) {
    const control = document.createElement(tag);
    if (tag === "div") control.setAttribute("contenteditable", "true");
    control.tabIndex = 0;
    container.appendChild(control);
    control.focus();
    assert.equal(document.activeElement, control);
    assert.equal(native(), false, tag);
    const key = new window.KeyboardEvent("keydown", { key: "a", metaKey: true, bubbles: true, cancelable: true });
    control.dispatchEvent(key);
    assert.equal(key.defaultPrevented, false, tag);
    assert.equal(copy(control), false);
    control.remove();
  }
  assert.deepEqual(copies, [source]);
  const registered = listeners();
  assert.ok(registered.length > 0);
  await act(async () => root.render(null));
  for (const listener of registered) {
    assert.ok(unlisten.mock.calls.some(({ arguments: args }) => args[0] === "selectstart" && args[1] === listener));
  }
});

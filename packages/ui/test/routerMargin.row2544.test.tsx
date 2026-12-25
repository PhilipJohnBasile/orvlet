import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { createRequire } from "node:module";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { testDom } from "./domGlobals.js";
const contract = await import("../../shared/src/orvlet-engine.ts");
const sharedOrigin = createRequire(new URL("../package.json", import.meta.url)).resolve("@orvlet/shared/orvlet-engine");
mock.module(sharedOrigin, { namedExports: { ...contract } });
const { EngineRouterMarginView, parseRouterMarginDraft } = await import(
  "../src/settings/model-library/EngineRouterMarginRow2544.js"
);

const MiB = 1024 ** 2;
const button = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === text)!;

test("the MiB draft parser accepts blank/off/whole values and rejects the rest", () => {
  assert.equal(parseRouterMarginDraft(""), null);
  assert.equal(parseRouterMarginDraft("  "), null);
  assert.equal(parseRouterMarginDraft("0"), 0);
  assert.equal(parseRouterMarginDraft("8192"), 8192 * MiB);
  for (const text of ["-1", "1.5", "8 GiB", "abc", "1048577"]) {
    assert.throws(() => parseRouterMarginDraft(text), text);
  }
});

test("the card saves only on its action, keeps a rejected save, and shows the live margin", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  const savedValues: unknown[] = [];
  let refreshes = 0;
  const status = {
    freeMemoryMarginBytes: 4 * 1024 ** 3,
    marginEvictions: 2,
    lastMarginEviction: "Qwen3-8B-4bit",
  } as never;
  const props = {
    saved: undefined,
    ready: true,
    running: true,
    status,
    save: async (value: unknown) => {
      savedValues.push(value);
      throw Error("Rejected by the Engine");
    },
    onChanged: () => {
      refreshes++;
    },
  };
  try {
    await act(async () => root.render(<EngineRouterMarginView {...props} />));
    assert.equal(button(container, "Save margin").disabled, true);
    assert.match(container.textContent!, /unloaded 2 models/);
    const input = container.querySelector('input[aria-label="Router memory margin (MiB)"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, "8192");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
      input.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
    });
    assert.equal(savedValues.length, 0, "typing never saves");
    assert.equal(button(container, "Save margin").disabled, false);
    await act(async () => button(container, "Save margin").click());
    assert.deepEqual(savedValues, [8192 * MiB]);
    assert.match(container.textContent!, /Rejected by the Engine/);
    assert.equal(refreshes, 0);
    assert.equal(input.value, "8192");
    await act(async () => root.render(<EngineRouterMarginView {...props} status={null} running={false} />));
    assert.match(container.textContent!, /Saved values apply when the Engine is running/);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

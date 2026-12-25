// specs/loop-monitor.md: Settings → Agent behavior → Stream rules → Loop monitor. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/loopMonitorSettings.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { LoopMonitorSettings } from "@orvlet/shared/stream-rules";
import { LoopMonitorEditor } from "../src/settings/agent-behavior/StreamRulesSettings.js";

function Harness({ seen }: { seen: Array<LoopMonitorSettings> }) {
  const [value, setValue] = useState<LoopMonitorSettings | undefined>(undefined);
  return (
    <LoopMonitorEditor
      value={value}
      onChange={(next) => {
        seen.push(next);
        setValue(next);
      }}
    />
  );
}

function fire(element: Element | null, type: string) {
  assert.ok(element, "element exists");
  element.dispatchEvent(new testDom.window.Event(type, { bubbles: true }));
}

test("off by default; turning it on, choosing Stop and a threshold produce a valid setting", async () => {
  const seen: LoopMonitorSettings[] = [];
  // The Radix select scrolls its chosen option into view, which JSDOM does not implement.
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(<Harness seen={seen} />));
  const document = testDom.window.document;
  const toggle = document.querySelector<HTMLButtonElement>("[role='switch'][aria-label='Loop monitor']")!;
  const action = () => document.querySelector<HTMLButtonElement>("[role='combobox'][aria-label='When a loop is found']")!;
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  assert.equal(action().disabled, true, "options wait until it is on");

  await act(async () => toggle.click());
  assert.deepEqual(seen.at(-1), { enabled: true, action: "flag", threshold: 0.5 });
  assert.equal(action().disabled, false);

  await act(async () => {
    action().dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  const stop = [...document.querySelectorAll<HTMLElement>("[role='option']")].find((option) =>
    (option.textContent ?? "").includes("Stop the step"),
  );
  assert.ok(stop, "the Stop option is offered");
  await act(async () => {
    stop.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  assert.equal(seen.at(-1)?.action, "stop");

  const threshold = document.querySelector<HTMLInputElement>("[aria-label='Loop monitor confidence threshold']")!;
  const setInput = (value: string) => {
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(threshold, value);
    fire(threshold, "input");
  };
  const before = seen.length;
  await act(async () => setInput("2"));
  assert.equal(seen.length, before, "an out-of-range threshold is not applied");
  await act(async () => setInput("0.3"));
  assert.deepEqual(seen.at(-1), { enabled: true, action: "stop", threshold: 0.3 });
  await act(async () => root.unmount());
});

// specs/artifacts.md "Console": the pane listens to the webview's console-message event, batches
// updates and renders messages only while the drawer is open. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/artifactConsoleView.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ARTIFACT_CONSOLE_FLUSH_MS,
  ArtifactConsolePanel,
  ArtifactConsoleToggle,
  useArtifactConsole,
} from "../src/artifacts/ArtifactConsole.js";

const HASH = "c".repeat(64);
const HASH2 = "d".repeat(64);
let renders = 0;

function Harness(props: { url: string }) {
  const [open, setOpen] = useState(false);
  const handle = useArtifactConsole(props.url, open);
  renders += 1;
  return (
    <div>
      <div id="guest" ref={handle.attach} />
      <ArtifactConsoleToggle handle={handle} open={open} onToggle={() => setOpen((value) => !value)} />
      {open ? <ArtifactConsolePanel handle={handle} /> : null}
    </div>
  );
}

function consoleEvent(level: number, message: string, sourceId = "") {
  const event = new testDom.window.Event("console-message");
  Object.assign(event, { level, message, line: 4, sourceId });
  return event;
}

const waitFlush = () => act(async () => new Promise((resolve) => setTimeout(resolve, ARTIFACT_CONSOLE_FLUSH_MS + 50)));

test("console-message events from the guest element show in the drawer with a problem count", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(<Harness url={`orvlet-artifact://task-1/${HASH}/index.html`} />));
  const guest = container.querySelector("#guest")!;
  await act(async () => {
    guest.dispatchEvent(consoleEvent(1, "ready", `orvlet-artifact://task-1/${HASH}/main.js`));
    guest.dispatchEvent(consoleEvent(3, "Refused to connect to 'https://example.com/' because it violates the Content Security Policy"));
  });
  await waitFlush();
  const toggle = container.querySelector<HTMLButtonElement>("[data-testid=artifact-console-toggle]")!;
  assert.match(toggle.textContent ?? "", /Console1/);
  await act(async () => toggle.click());
  const drawer = container.querySelector("[data-testid=artifact-console]")!;
  assert.match(drawer.textContent ?? "", /ready \(main\.js:4\)/, "opening shows what arrived while closed");
  assert.equal(drawer.querySelectorAll("[data-level=error]").length, 1);

  // A new version keeps earlier messages and adds a separator.
  await act(async () => root.render(<Harness url={`orvlet-artifact://task-1/${HASH2}/index.html`} />));
  await waitFlush();
  assert.match(container.querySelector("[data-testid=artifact-console]")!.textContent ?? "", /Reloaded \(version dddddddd\)/);
  await act(async () => root.unmount());
});

test("a burst of messages causes a few renders, not one per message", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(<Harness url={`orvlet-artifact://task-2/${HASH}/index.html`} />));
  const guest = container.querySelector("#guest")!;
  renders = 0;
  await act(async () => {
    for (let index = 0; index < 1_000; index += 1) guest.dispatchEvent(consoleEvent(3, `error ${index}`));
  });
  await waitFlush();
  assert.ok(renders <= 3, `rendered ${renders} times`);
  assert.match(container.querySelector("[data-testid=artifact-console-toggle]")!.textContent ?? "", /Console1000/);
  await act(async () => root.unmount());
});

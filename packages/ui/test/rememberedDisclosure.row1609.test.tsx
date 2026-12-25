// Run with: pnpm --dir packages/ui exec tsx --test test/rememberedDisclosure.row1609.test.tsx
// Row 1609 (specs/editor-workspace.md, "Chat and Code"): a transcript disclosure keeps its open state
// when its virtualized row is re-rendered.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { resetRememberedDisclosures, useRememberedDisclosure } from "../src/v4/rememberedDisclosure.js";

function Disclosure({ id }: { id: string | null }) {
  const [open, setOpen] = useRememberedDisclosure(id, false);
  return <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>row</button>;
}

test("a remounted disclosure keeps its open state; another key and a null key do not share it", async () => {
  resetRememberedDisclosures();
  const document = testDom.window.document;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<Disclosure key="a" id="task-1:turn-1" />));
  await act(async () => container.querySelector("button")!.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
  assert.equal(container.querySelector("button")!.getAttribute("aria-expanded"), "true");
  await act(async () => root.render(<div />));
  await act(async () => root.render(<Disclosure key="b" id="task-1:turn-1" />));
  assert.equal(container.querySelector("button")!.getAttribute("aria-expanded"), "true", "remembered across a remount");
  await act(async () => root.render(<Disclosure key="c" id="task-2:turn-1" />));
  assert.equal(container.querySelector("button")!.getAttribute("aria-expanded"), "false");
  await act(async () => root.render(<Disclosure key="d" id={null} />));
  assert.equal(container.querySelector("button")!.getAttribute("aria-expanded"), "false");
  await act(async () => root.unmount());
  container.remove();
});

import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ExtensionResultDisplay } from "../src/ToolCallBlocks/ExtensionResultDisplay.js";

test("an extension table display renders plain-text cells and names the extension", async () => {
  const container = testDom.window.document.getElementById("root")!, root = createRoot(container);
  const output = { text: "two rows", display: { kind: "extension_result", extensionId: "user:report", format: "table", columns: ["name", "count"], rows: [["<b>a</b>", "1"], ["b", "2"]] } };
  try {
    await act(async () => root.render(<ExtensionResultDisplay output={output} />));
    const section = container.querySelector('[data-testid="extension-result-display"]')!;
    assert.match(section.textContent!, /Shown by extension user:report/u);
    assert.deepEqual(Array.from(section.querySelectorAll("th")).map((th) => th.textContent), ["name", "count"]);
    assert.equal(section.querySelectorAll("tbody tr").length, 2);
    assert.equal(section.querySelector("tbody td")!.textContent, "<b>a</b>", "cells are text, never markup");
    assert.equal(section.querySelector("tbody b"), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("other displays and malformed extension displays render nothing", async () => {
  const container = testDom.window.document.getElementById("root")!, root = createRoot(container);
  try {
    for (const display of [{ kind: "bash_output", output: "", truncated: false }, { kind: "extension_result", extensionId: "x", format: "table", columns: [], rows: [] }, undefined]) {
      await act(async () => root.render(<ExtensionResultDisplay output={{ text: "t", display }} />));
      assert.equal(container.querySelector('[data-testid="extension-result-display"]'), null);
    }
  } finally {
    await act(async () => root.unmount());
  }
});

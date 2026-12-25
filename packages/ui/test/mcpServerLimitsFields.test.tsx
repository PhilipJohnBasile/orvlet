import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { McpServerLimitsFields } from "../src/settings/McpServerLimitsFields.js";
import { EMPTY_FORM } from "../src/settings/mcpSettingsShared.js";
test("rendered limits show stored values and refuse invalid values visibly", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const updates: unknown[] = [];
  try {
    await act(async () => root.render(<McpServerLimitsFields form={{...EMPTY_FORM, optional: true, startupGraceMs: "0", maxOutputTokens: "400", toolMaxOutputTokens: '{"lookup":100}'}} update={(value) => updates.push(value)} />));
    assert.equal(container.querySelector<HTMLInputElement>('[aria-label="Startup grace (milliseconds)"]')?.value, "0");
    assert.equal(container.querySelector<HTMLInputElement>('[aria-label="Server output limit (tokens)"]')?.value, "400");
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Optional server"]')!.click());
    assert.deepEqual(updates, [{optional: false}]);
    await act(async () => root.render(<McpServerLimitsFields form={{...EMPTY_FORM, maxOutputTokens: "99"}} update={() => {}} />));
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /100 to 1000000/);
  } finally { await act(async () => root.unmount()); }
});

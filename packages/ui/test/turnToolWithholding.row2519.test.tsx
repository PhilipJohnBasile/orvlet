// Row 2519: the composer control that withholds chosen tools from one message, and the inspector
// section that lists what the turn withheld.
// Run with: TSX_TSCONFIG_PATH=./tsconfig.json pnpm exec tsx --test test/turnToolWithholding.row2519.test.ts
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { RequestWithheldTools, requestWithheldToolLines } from "../src/session-diagnostics/RequestWithheldTools.js";
import {
  clearTurnToolWithholding,
  parseWithholdCommand,
  readTurnToolWithholding,
  setTurnToolWithholding,
  takeTurnToolWithholding,
  useTurnToolWithholdingStore,
} from "../src/v4/composer/turnToolWithholdingStore.js";
import { TurnToolWithholdingChip } from "../src/v4/composer/TurnToolWithholdingChip.js";

test("`/withhold Read, Grep` withholds exactly those tools for one send, then offers them again", () => {
  useTurnToolWithholdingStore.setState({ byWorkspaceKey: {} });
  const parsed = parseWithholdCommand("/withhold Read, Grep");
  assert.deepEqual(parsed, { tools: ["Read", "Grep"] });
  assert.ok(parsed && "tools" in parsed);
  setTurnToolWithholding("/project", parsed.tools);
  assert.deepEqual(readTurnToolWithholding("/project"), ["Read", "Grep"]);
  assert.deepEqual(takeTurnToolWithholding("/project"), ["Read", "Grep"]);
  assert.deepEqual(readTurnToolWithholding("/project"), []);
});

test("`/withhold clear` and no arguments remove the list; another command is untouched", () => {
  useTurnToolWithholdingStore.setState({ byWorkspaceKey: {} });
  setTurnToolWithholding("/project", ["Bash"]);
  assert.deepEqual(parseWithholdCommand("/withhold clear"), { tools: [] });
  clearTurnToolWithholding("/project");
  assert.deepEqual(readTurnToolWithholding("/project"), []);
  assert.deepEqual(parseWithholdCommand("/withhold"), { tools: [] });
  assert.equal(parseWithholdCommand("/request"), null);
  assert.equal(parseWithholdCommand("hello /withhold Read"), null);
});

test("an invalid tool name keeps the command in the composer with a readable error", () => {
  const parsed = parseWithholdCommand("/withhold Read, ../../etc");
  assert.ok(parsed && "error" in parsed);
  assert.match(parsed.error, /is not a tool name/u);
});

test("the chip shows the withheld tools and clears them", async () => {
  useTurnToolWithholdingStore.setState({ byWorkspaceKey: { "/project": ["Read", "Grep"] } });
  const host = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<TurnToolWithholdingChip workspaceKey="/project" />));
  const chip = host.querySelector('[data-testid="turn-tool-withholding-chip"]');
  assert.ok(chip);
  assert.match(chip.textContent ?? "", /Withheld next turn:.*Read.*Grep/u);
  await act(async () => (host.querySelector('[data-testid="turn-tool-withholding-clear"]') as HTMLElement).click());
  assert.equal(host.querySelector('[data-testid="turn-tool-withholding-chip"]'), null);
  await act(async () => root.unmount());
  host.remove();
});

test("the inspector sections list each withheld tool with its reason", async () => {
  const withheld = [
    { name: "Bash", reason: "Withheld for this turn." },
    { name: "WebFetch", reason: "A skill loaded in this turn withheld it." },
  ];
  assert.deepEqual(requestWithheldToolLines(withheld), ["Bash — Withheld for this turn.", "WebFetch — A skill loaded in this turn withheld it."]);
  const host = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<RequestWithheldTools withheld={withheld} />));
  const section = host.querySelector('[data-request-withheld-tools=""]');
  assert.ok(section);
  assert.equal(section.querySelectorAll("[data-request-withheld-tool]").length, 2);
  assert.match(section.textContent ?? "", /2 tools were withheld for this turn and are not in the request/u);
  await act(async () => root.unmount());
  host.remove();
  // Nothing withheld: the section is absent rather than empty.
  const empty = createRoot(document.createElement("div"));
  const emptyHost = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(emptyHost);
  await act(async () => empty.render(<RequestWithheldTools withheld={undefined} />));
  assert.equal(emptyHost.querySelector('[data-request-withheld-tools=""]'), null);
  await act(async () => empty.unmount());
  emptyHost.remove();
});

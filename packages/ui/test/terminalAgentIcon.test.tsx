// Coding-agent icons on terminal tabs (specs/herd.md, rows 2650 and 2498).
import assert from "node:assert/strict";
import test from "node:test";
import { terminalAgentIconFor } from "../src/terminal/terminalAgentIcon.js";

test("kiro, muse and the other recognised agents have their own icon and label", () => {
  assert.equal(terminalAgentIconFor("kiro")?.label, "Kiro CLI");
  assert.equal(terminalAgentIconFor(" Muse ")?.label, "Muse Code");
  assert.equal(terminalAgentIconFor("antigravity")?.label, "Antigravity CLI");
  assert.notEqual(terminalAgentIconFor("kiro")?.id, terminalAgentIconFor("muse")?.id);
  assert.notEqual(terminalAgentIconFor("kiro")?.color, terminalAgentIconFor("antigravity")?.color);
  assert.equal(terminalAgentIconFor(""), null);
  assert.equal(terminalAgentIconFor("sh"), null);
});

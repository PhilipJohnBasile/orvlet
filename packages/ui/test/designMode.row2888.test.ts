import assert from "node:assert/strict";
import test from "node:test";
import { buildDesignModeBrief, parseDesignModeCommand } from "../src/design-canvas/designMode.js";

test("/design with a brief starts design mode and a bare /design does not", () => {
  assert.deepEqual(parseDesignModeCommand("/design a landing page for a bakery"), { brief: "a landing page for a bakery" });
  assert.deepEqual(parseDesignModeCommand("  /DESIGN   pricing page\nwith three tiers "), { brief: "pricing page\nwith three tiers" });
  assert.equal(parseDesignModeCommand("/design"), null);
  assert.equal(parseDesignModeCommand("/design   "), null);
  assert.equal(parseDesignModeCommand("design a page"), null);
  assert.equal(parseDesignModeCommand("/designer notes"), null);
});

test("the brief loads the design skill, asks briefly if needed, then names the file to change in place", () => {
  const text = buildDesignModeBrief({ brief: "a landing page", relativePath: "design/prototype-1.html" });
  assert.match(text, /design\/prototype-1\.html: a landing page/u);
  assert.match(text, /AskUserQuestion/u);
  assert.match(text, /at most three short questions/u);
  assert.match(text, /designing-interfaces/u);
  assert.match(text, /in place/u);
  assert.match(text, /orvlet-tweaks/u);
  assert.match(text, /three to six live adjustment controls/u);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  buildExternalAgentCatalog,
  parseExternalAgentDisabledBuiltIns,
  parseExternalAgentsConfig,
} from "../src/external-agents.js";

test("row 3108: only real built-in ids are kept, in catalog order, deduped", () => {
  assert.deepEqual(parseExternalAgentDisabledBuiltIns(["cursor", "antigravity", "cursor", "no-such", "my-custom"]), ["antigravity", "cursor"]);
  assert.deepEqual(parseExternalAgentDisabledBuiltIns(undefined), []);
  assert.deepEqual(parseExternalAgentDisabledBuiltIns("antigravity"), []);
  assert.deepEqual(parseExternalAgentDisabledBuiltIns([42]), []);
});

test("row 3108: the config parse carries disabledBuiltIns and the catalog marks the entry turned off", () => {
  const parsed = parseExternalAgentsConfig({ version: 1, agents: [], disabledBuiltIns: ["antigravity", "bogus"] });
  assert.deepEqual(parsed.disabledBuiltIns, ["antigravity"]);
  const catalog = buildExternalAgentCatalog(parsed.agents, parsed.disabledBuiltIns);
  const antigravity = catalog.find((entry) => entry.id === "antigravity");
  assert.equal(antigravity?.disabled, true);
  assert.equal(antigravity?.source, "builtIn");
  assert.equal(catalog.find((entry) => entry.id === "cursor")?.disabled, undefined);
  assert.equal(buildExternalAgentCatalog([]).find((entry) => entry.id === "antigravity")?.disabled, undefined, "no list, nothing turned off");
});

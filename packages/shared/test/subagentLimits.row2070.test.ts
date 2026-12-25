// Run with: pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/subagentLimits.row2070.test.ts
// specs/subagent-limits.md: file parsing, resolution (project, global, default), saves and the launch check.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applySubagentLimitsSave,
  checkSubagentLaunch,
  combineSubagentCaps,
  readSubagentEnvCap,
  emptySubagentLimitsFile,
  parseSubagentLimitsText,
  resolveSubagentPolicy,
  serializeSubagentLimitsFile,
  subagentProjectTag,
} from "../src/subagent-limits.js";

test("no file means subagents allowed with no cap, from the default", () => {
  const { file, invalid } = parseSubagentLimitsText(undefined);
  assert.equal(invalid, false);
  assert.deepEqual(resolveSubagentPolicy(file, "/p/a"), { allowed: true, source: { allowed: "default", maxConcurrent: "default" } });
});

test("a project value wins over the global one field by field", () => {
  const file = { version: 1 as const, global: { allowed: true, maxConcurrent: 4 }, projects: { "/p/a": { maxConcurrent: 2 }, "/p/b": { allowed: false } } };
  assert.deepEqual(resolveSubagentPolicy(file, "/p/a"), { allowed: true, maxConcurrent: 2, source: { allowed: "global", maxConcurrent: "project" } });
  assert.deepEqual(resolveSubagentPolicy(file, "/p/b"), { allowed: false, maxConcurrent: 4, source: { allowed: "project", maxConcurrent: "global" } });
  assert.deepEqual(resolveSubagentPolicy(file, "/p/other"), { allowed: true, maxConcurrent: 4, source: { allowed: "global", maxConcurrent: "global" } });
});

test("a remote identity is a different project from the same path", () => {
  const file = { version: 1 as const, global: {}, projects: { "ssh://h/p/a": { allowed: false } } };
  assert.equal(resolveSubagentPolicy(file, "/p/a").allowed, true);
  assert.equal(resolveSubagentPolicy(file, "ssh://h/p/a").allowed, false);
});

test("saving sets a scope; clearing a project returns it to the global default; the count is 1 to 16", () => {
  let file = emptySubagentLimitsFile();
  let result = applySubagentLimitsSave(file, { scope: "global", value: { allowed: true, maxConcurrent: 8 } });
  assert.ok(result.ok);
  file = result.ok ? result.file : file;
  result = applySubagentLimitsSave(file, { scope: "project", projectKey: "/p/a", value: { maxConcurrent: 16 } });
  assert.ok(result.ok);
  file = result.ok ? result.file : file;
  assert.equal(resolveSubagentPolicy(file, "/p/a").maxConcurrent, 16);
  const cleared = applySubagentLimitsSave(file, { scope: "project", projectKey: "/p/a", value: null });
  assert.ok(cleared.ok);
  assert.equal(resolveSubagentPolicy(cleared.ok ? cleared.file : file, "/p/a").maxConcurrent, 8);
  assert.equal(applySubagentLimitsSave(file, { scope: "global", value: { maxConcurrent: 0 } }).ok, false);
  assert.equal(applySubagentLimitsSave(file, { scope: "global", value: { maxConcurrent: 17 } }).ok, false);
  assert.equal(applySubagentLimitsSave(file, { scope: "global", value: { maxConcurrent: 2.5 } }).ok, false);
  assert.equal(applySubagentLimitsSave(file, { scope: "project", projectKey: " ", value: { allowed: false } }).ok, false);
});

test("invalid text is reported and invalid fields are dropped", () => {
  assert.equal(parseSubagentLimitsText("{nope").invalid, true);
  assert.equal(parseSubagentLimitsText(JSON.stringify({ version: 2 })).invalid, true);
  const { file } = parseSubagentLimitsText(JSON.stringify({ version: 1, global: { allowed: "yes", maxConcurrent: 99 }, projects: { "/p/a": { allowed: false, maxConcurrent: 3 }, "/p/b": {} } }));
  assert.deepEqual(file, { version: 1, global: {}, projects: { "/p/a": { allowed: false, maxConcurrent: 3 } } });
  assert.deepEqual(parseSubagentLimitsText(serializeSubagentLimitsFile(file)).file, file);
});

test("a launch is refused when subagents are off or the chat is at its cap", () => {
  assert.deepEqual(checkSubagentLaunch({ allowed: true }, 50), { ok: true });
  assert.deepEqual(checkSubagentLaunch({ allowed: true, maxConcurrent: 2 }, 1), { ok: true });
  const atCap = checkSubagentLaunch({ allowed: true, maxConcurrent: 2 }, 2);
  assert.equal(atCap.ok, false);
  assert.match(atCap.ok ? "" : atCap.message, /At most 2 subagents/);
  const off = checkSubagentLaunch({ allowed: false }, 0);
  assert.equal(off.ok ? "" : off.reason, "disabled");
});

test("a project shows Custom while it has its own value and Global after clearing", () => {
  const file = { version: 1 as const, global: { maxConcurrent: 4 }, projects: { "/p/a": { allowed: false } } };
  assert.equal(subagentProjectTag(file, "/p/a"), "Custom");
  assert.equal(subagentProjectTag(file, "/p/b"), "Global");
});

test("ORVLET_MAX_SUBAGENTS is a whole number from 1 to 16 and combines with the Settings cap as the smaller", () => {
  assert.equal(readSubagentEnvCap({ ORVLET_MAX_SUBAGENTS: "3" }), 3);
  assert.equal(readSubagentEnvCap({ ORVLET_MAX_SUBAGENTS: " 16 " }), 16);
  for (const bad of ["0", "17", "2.5", "-1", "many", ""]) assert.equal(readSubagentEnvCap({ ORVLET_MAX_SUBAGENTS: bad }), undefined, bad);
  assert.equal(readSubagentEnvCap({}), undefined);
  assert.equal(combineSubagentCaps(4, 2), 2);
  assert.equal(combineSubagentCaps(2, 4), 2);
  assert.equal(combineSubagentCaps(undefined, 3), 3);
  assert.equal(combineSubagentCaps(5, undefined), 5);
  assert.equal(combineSubagentCaps(undefined, undefined), undefined);
});

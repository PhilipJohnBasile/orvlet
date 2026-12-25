import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveLayeredSetting, summarizeTargets } from "@orvlet/shared/settings-scope";

test("row 3193: the nearest layer with a value wins and the chain names every layer", () => {
  assert.deepEqual(resolveLayeredSetting({ default: 10 }), { value: 10, source: "default", chain: [{ source: "project", value: undefined }, { source: "environment", value: undefined }, { source: "repository", value: undefined }, { source: "default", value: 10 }] });
  assert.equal(resolveLayeredSetting({ default: 10, environment: 20 }).source, "environment");
  assert.equal(resolveLayeredSetting({ default: 10, repository: 30 }).source, "repository");
  assert.equal(resolveLayeredSetting({ default: 10, repository: 30, environment: 20 }).source, "environment");
  const project = resolveLayeredSetting({ default: 10, environment: 20, project: 5 });
  assert.equal(project.value, 5);
  assert.equal(project.source, "project");
  assert.equal(project.chain.length, 4);
});

test("row 3193: several targets with different values read as Mixed", () => {
  const a = resolveLayeredSetting({ default: 10, environment: 20 });
  const b = resolveLayeredSetting({ default: 10, environment: 20, project: 5 });
  assert.equal(summarizeTargets([a, a]).mixed, false);
  assert.equal(summarizeTargets([a, b]).mixed, true);
  assert.deepEqual(summarizeTargets([]), { mixed: false, source: null, value: null });
});

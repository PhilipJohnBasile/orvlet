import assert from "node:assert/strict";
import test from "node:test";
import { titleInstructionsView } from "../src/settings/titleInstructionsLayers.ts";

test("row 3193: title instructions resolve from this device, one project, or Mixed for all", () => {
  assert.deepEqual(
    titleInstructionsView({ target: { kind: "device" }, projectKeys: ["a"], environment: "under six words", projectValues: {} }),
    { resolved: { value: "under six words", source: "environment", chain: [{ source: "project", value: undefined }, { source: "environment", value: "under six words" }, { source: "repository", value: undefined }, { source: "default", value: "" }] }, mixed: false, shown: "under six words", canReset: false },
  );
  const all = titleInstructionsView({
    target: { kind: "all" },
    projectKeys: ["a", "b"],
    environment: "under six words",
    projectValues: { a: "start with the ticket number" },
  });
  assert.equal(all.mixed, true);
  assert.equal(all.shown, "");
  assert.equal(all.canReset, true);

  const same = titleInstructionsView({
    target: { kind: "all" },
    projectKeys: ["a", "b"],
    environment: "under six words",
    projectValues: { a: "under six words", b: "under six words" },
  });
  assert.equal(same.mixed, false);
  assert.equal(same.shown, "under six words");

  const project = titleInstructionsView({
    target: { kind: "project", key: "a" },
    projectKeys: ["a", "b"],
    environment: "under six words",
    projectValues: { a: "start with the ticket number" },
  });
  assert.equal(project.resolved?.source, "project");
  assert.equal(project.canReset, true);
});

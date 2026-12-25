// Row 3209: Reset all clears only the layered image limit and leaves other project overrides.
// Run with: cd packages/ui && ../../node_modules/.bin/tsx --test test/imageAttachmentOverrides.row3209.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { clearImageAttachmentOverrides } from "../src/settings/imageAttachmentOverrides.ts";
import { resolveLayeredSetting, summarizeTargets } from "@orvlet/shared/settings-scope";

test("row 3209: Reset all removes the image limit from every project only", () => {
  const overrides = {
    "/work/a": { imageAttachmentMaxMb: 20, titleInstructions: "Ticket first" },
    "/work/b": { imageAttachmentMaxMb: 30 },
    "/work/c": { titleInstructions: "Short titles" },
  };
  assert.deepEqual(clearImageAttachmentOverrides(overrides), {
    "/work/a": { titleInstructions: "Ticket first" },
    "/work/c": { titleInstructions: "Short titles" },
  });
});

test("row 3209: the repository file sits below this device and a project's own choice", () => {
  const repository = resolveLayeredSetting<number>({ default: 10, repository: 25 });
  assert.deepEqual([repository.value, repository.source], [25, "repository"]);
  const device = resolveLayeredSetting<number>({ default: 10, repository: 25, environment: 30 });
  assert.deepEqual([device.value, device.source], [30, "environment"]);
  const project = resolveLayeredSetting<number>({ default: 10, repository: 25, environment: 30, project: 40 });
  assert.deepEqual([project.value, project.source], [40, "project"]);
  assert.equal(project.chain.map((entry) => entry.source).join(","), "project,environment,repository,default");
});

test("row 3209: two projects resolving differently read as Mixed", () => {
  const a = resolveLayeredSetting<number>({ default: 10, repository: 25 });
  const b = resolveLayeredSetting<number>({ default: 10, repository: 25, project: 40 });
  assert.equal(summarizeTargets([a, b]).mixed, true);
  assert.deepEqual(summarizeTargets([a, a]), { mixed: false, source: "repository", value: 25 });
});

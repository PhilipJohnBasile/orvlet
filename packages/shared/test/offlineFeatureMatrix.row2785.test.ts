// Run: pnpm exec tsx --test packages/shared/test/offlineFeatureMatrix.row2785.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { OFFLINE_FEATURES, offlineFeatureGroups } from "../src/offlineFeatureMatrix.ts";

test("ids are unique and both groups are non-empty", () => {
  assert.equal(new Set(OFFLINE_FEATURES.map((feature) => feature.id)).size, OFFLINE_FEATURES.length);
  const groups = offlineFeatureGroups();
  assert.ok(groups.works.length >= 5 && groups.unavailable.length >= 5);
  assert.equal(groups.works.length + groups.unavailable.length, OFFLINE_FEATURES.length);
});

test("cloud models, web tools and downloads are listed unavailable; local chat works", () => {
  const byId = new Map(OFFLINE_FEATURES.map((feature) => [feature.id, feature.availability]));
  assert.equal(byId.get("chat-local"), "works");
  for (const id of ["cloud-models", "web-tools", "model-downloads", "remote-projects", "lan-sharing"]) assert.equal(byId.get(id), "unavailable");
});

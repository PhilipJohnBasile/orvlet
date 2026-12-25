// Run with: cd packages/ui && ../../node_modules/.bin/tsx --test test/managedPolicyNotice.row3172.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { summarizeManagedPolicy } from "../src/settings/ManagedPolicyNotice.tsx";

test("row 3172: the notice lists every locked key and names the policy file", () => {
  assert.deepEqual(
    summarizeManagedPolicy({ automaticUpdateCheckEnabled: false, remoteControlEnabled: true }, "/Library/Application Support/Orvlet/managed-settings.json"),
    {
      keys: ["automaticUpdateCheckEnabled", "remoteControlEnabled"],
      source: "/Library/Application Support/Orvlet/managed-settings.json",
    },
  );
});

test("row 3172: no locked keys means no notice", () => {
  assert.equal(summarizeManagedPolicy({}), null);
  assert.equal(summarizeManagedPolicy(null, "/etc/orvlet/managed-settings.json"), null);
  assert.equal(summarizeManagedPolicy({ a: undefined }), null);
});

test("row 3172: the source is optional and trimmed", () => {
  assert.deepEqual(summarizeManagedPolicy({ a: 1 }), { keys: ["a"] });
  assert.deepEqual(summarizeManagedPolicy({ a: 1 }, "  /etc/orvlet/managed-settings.json  "), {
    keys: ["a"],
    source: "/etc/orvlet/managed-settings.json",
  });
});

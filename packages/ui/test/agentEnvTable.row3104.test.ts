// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentEnvTable.row3104.test.ts
// Row 3104: the environment table's payload keeps plain values for the file, sensitive NAMES apart, typed secret values separate, and refuses
// bad or repeated names; editing rows start masked-and-blank for sensitive entries that are already stored.
import assert from "node:assert/strict";
import test from "node:test";
import { envPayload, envRowsFromAgent } from "../src/settings/AgentEnvTable.js";

test("plain values go to the file, sensitive names apart, typed secrets separate", () => {
  const payload = envPayload([
    { name: "MODE", value: "fast", sensitive: false, stored: false },
    { name: "API_TOKEN", value: "s3cret", sensitive: true, stored: false },
    { name: "OLD_TOKEN", value: "", sensitive: true, stored: true },
    { name: "", value: "", sensitive: false, stored: false },
  ]);
  assert.equal(payload.error, undefined);
  assert.deepEqual(payload.envValues, { MODE: "fast" });
  assert.deepEqual(payload.sensitiveEnv, ["API_TOKEN", "OLD_TOKEN"]);
  assert.deepEqual(payload.sensitiveEnvValues, { API_TOKEN: "s3cret" }, "a stored sensitive value left blank is not resent, so the stored one is kept");
  assert.ok(!JSON.stringify(payload.envValues).includes("s3cret"));
});

test("a bad name or a repeated name is refused", () => {
  assert.match(envPayload([{ name: "1BAD", value: "x", sensitive: false, stored: false }]).error ?? "", /not an environment variable name/u);
  assert.match(envPayload([{ name: "A", value: "1", sensitive: false, stored: false }, { name: "A", value: "2", sensitive: true, stored: false }]).error ?? "", /listed twice/u);
});

test("editing starts with plain rows and blank stored sensitive rows (the value is never shown again)", () => {
  const rows = envRowsFromAgent({ envValues: { MODE: "fast" }, sensitiveEnv: ["API_TOKEN"] });
  assert.deepEqual(rows, [
    { name: "MODE", value: "fast", sensitive: false, stored: false },
    { name: "API_TOKEN", value: "", sensitive: true, stored: true },
  ]);
});

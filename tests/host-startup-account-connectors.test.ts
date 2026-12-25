// Regression: Local Host startup created the account connectors host, then called a disposal helper
// that reset it to null before its service was registered, so every desktop start failed with
// "Cannot read properties of null (reading 'service')" (packages/desktop/src/host/index.ts).
// Run: node --import tsx --test tests/host-startup-account-connectors.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../packages/desktop/src/host/index.ts", import.meta.url), "utf8");

/** Top-level functions whose own body resets the account connectors host. */
function resettingFunctions(): string[] {
  const names: string[] = [];
  for (const match of source.matchAll(/^function (\w+)\([^)]*\)[^{]*\{\n([\s\S]*?)\n\}/gmu)) {
    if (/accountConnectorsHost = null/u.test(match[2]!)) names.push(match[1]!);
  }
  return names;
}

test("startup does not reset the account connectors host between creating and registering it", () => {
  const created = source.indexOf("accountConnectorsHost = createAccountConnectorsHost(");
  const registered = source.indexOf("services.register(IAccountConnectorsService, accountConnectorsHost.service)");
  assert.ok(created > 0 && registered > created, "startup creates the host, then registers its service");
  const between = source.slice(created, registered);
  assert.doesNotMatch(between, /accountConnectorsHost = null/u);
  const resetting = resettingFunctions();
  assert.ok(resetting.length > 0, "teardown still disposes the account connectors host");
  for (const name of resetting) {
    assert.ok(!new RegExp(`\\b${name}\\(\\)`, "u").test(between), `${name}() resets the account connectors host during startup`);
  }
});

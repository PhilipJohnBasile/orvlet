// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/managed-browser-low-memory-row1995.test.ts
// Row 1995: the managed headless Chromium can launch with low-memory flags. No browser is started.
import assert from "node:assert/strict";
import test from "node:test";
import { managedChromiumArgs } from "../src/browser/index.ts";

test("plain launch keeps the two default flags", () => {
  assert.deepEqual(managedChromiumArgs({}), ["--no-first-run", "--no-default-browser-check"]);
  assert.deepEqual(managedChromiumArgs({ lowMemory: false }), ["--no-first-run", "--no-default-browser-check"]);
});

test("lowMemory adds a single renderer, no GPU and a script heap cap; dev-shm flag is Linux only", () => {
  const mac = managedChromiumArgs({ lowMemory: true, platform: "darwin" });
  for (const flag of ["--disable-gpu", "--renderer-process-limit=1", "--js-flags=--max-old-space-size=256", "--disable-extensions", "--disable-background-networking", "--no-first-run"]) {
    assert.ok(mac.includes(flag), flag);
  }
  assert.equal(mac.includes("--disable-dev-shm-usage"), false);
  assert.ok(managedChromiumArgs({ lowMemory: true, platform: "linux" }).includes("--disable-dev-shm-usage"));
});

// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/managed-browser-sandbox-row3059.test.ts
// Row 3059 (specs/browser-use.md): the managed headless Chromium runs with Chrome's sandbox by
// default, refuses to start that sandbox as root, and disables it only for
// ORVLET_MANAGED_BROWSER_SANDBOX=0 in the server environment. No real browser is started.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createManagedCdpBrowserRuntime,
  type PlaywrightChromiumModule,
} from "../src/browser/index.ts";
import {
  MANAGED_BROWSER_SANDBOX_ENV,
  managedBrowserRootRefusal,
  managedBrowserSandboxEnabled,
} from "../src/browser/launch-args.ts";

test("the sandbox is on unless the server environment sets the opt-out to 0", () => {
  assert.equal(managedBrowserSandboxEnabled(undefined), true);
  assert.equal(managedBrowserSandboxEnabled({}), true);
  assert.equal(managedBrowserSandboxEnabled({ [MANAGED_BROWSER_SANDBOX_ENV]: "1" }), true);
  assert.equal(managedBrowserSandboxEnabled({ [MANAGED_BROWSER_SANDBOX_ENV]: "false" }), true);
  assert.equal(managedBrowserSandboxEnabled({ [MANAGED_BROWSER_SANDBOX_ENV]: "0" }), false);
});

test("root is refused only with the sandbox on, and the message names both remedies", () => {
  const refusal = managedBrowserRootRefusal({ sandboxEnabled: true, uid: 0 });
  assert.ok(refusal?.includes("as root"), refusal);
  assert.ok(refusal?.includes("non-root"), refusal);
  assert.ok(refusal?.includes(`${MANAGED_BROWSER_SANDBOX_ENV}=0`), refusal);
  assert.equal(managedBrowserRootRefusal({ sandboxEnabled: false, uid: 0 }), undefined);
  assert.equal(managedBrowserRootRefusal({ sandboxEnabled: true, uid: 501 }), undefined);
  assert.equal(managedBrowserRootRefusal({ sandboxEnabled: true, uid: undefined }), undefined);
});

function fakePlaywright(launches: Array<Record<string, unknown>>): PlaywrightChromiumModule {
  const browser = {
    isConnected: () => true,
    on: () => undefined,
    close: async () => undefined,
  };
  return {
    chromium: {
      executablePath: () => process.execPath,
      launch: async (options: Record<string, unknown>) => {
        launches.push(options);
        return browser;
      },
    },
  } as unknown as PlaywrightChromiumModule;
}

test("launch passes chromiumSandbox on by default and off for the server opt-out", async () => {
  const launches: Array<Record<string, unknown>> = [];
  const sandboxed = createManagedCdpBrowserRuntime({
    executablePath: process.execPath,
    loadPlaywright: async () => fakePlaywright(launches),
    uid: 501,
  });
  await sandboxed.browserControlPort.list({ sessionId: "s1" });
  assert.equal(launches[0]?.chromiumSandbox, true);
  await sandboxed.close();

  const optedOut = createManagedCdpBrowserRuntime({
    env: { [MANAGED_BROWSER_SANDBOX_ENV]: "0" },
    executablePath: process.execPath,
    loadPlaywright: async () => fakePlaywright(launches),
    uid: 0,
  });
  await optedOut.browserControlPort.list({ sessionId: "s2" });
  assert.equal(launches[1]?.chromiumSandbox, false, "root may launch once the server opted out");
  await optedOut.close();
});

test("as root with the sandbox on, nothing is launched and the refusal is the error", async () => {
  const launches: Array<Record<string, unknown>> = [];
  const runtime = createManagedCdpBrowserRuntime({
    executablePath: process.execPath,
    loadPlaywright: async () => fakePlaywright(launches),
    uid: 0,
  });
  await assert.rejects(
    runtime.browserControlPort.list({ sessionId: "s3" }),
    /cannot start with Chrome's sandbox as root/,
  );
  assert.equal(launches.length, 0);
  await runtime.close();
});

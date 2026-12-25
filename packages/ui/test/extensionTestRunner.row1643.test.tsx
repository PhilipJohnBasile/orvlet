// Settings → Extensions: Run tests (specs/extension-test-harness.md; ledger row 1643).
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/extensionTestRunner.row1643.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletExtensionInfo, OrvletExtensionsTestResult } from "@orvlet/shared";
import { ExtensionTestRunner, extensionTestsBlockedReason } from "../src/settings/ExtensionTestRunner.js";

function extension(extra: Partial<OrvletExtensionInfo> = {}): OrvletExtensionInfo {
  return {
    id: "user:guard",
    name: "guard",
    source: "user",
    path: "/extensions/guard",
    status: "loaded",
    enabled: true,
    allowToolInterception: false,
    tools: [],
    commands: [],
    events: ["tool_call"],
    contextProviders: [],
    errors: [],
    ...extra,
  } as OrvletExtensionInfo;
}

test("Run tests shows each case and the totals", async () => {
  const asked: string[] = [];
  const result: OrvletExtensionsTestResult = {
    ok: true,
    report: {
      extension: "guard",
      files: ["tests/guard.test.json"],
      cases: [
        { file: "tests/guard.test.json", name: "blocks rm -rf", passed: false, message: "Expected the handler to block the call; it did not.", durationMs: 2 },
        { file: "tests/guard.test.json", name: "renders the widget", passed: true, durationMs: 1 },
      ],
      passed: 1,
      failed: 1,
      logs: [],
    },
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(<ExtensionTestRunner extension={extension()} runTests={async (id) => (asked.push(id), result)} />),
  );
  try {
    const button = container.querySelector("[data-testid='settings-extension-run-tests-user:guard']") as HTMLButtonElement;
    assert.equal(button.disabled, false);
    await act(async () => button.click());
    assert.deepEqual(asked, ["user:guard"]);
    const report = container.querySelector("[data-testid='settings-extension-test-report-user:guard']")!;
    assert.match(report.textContent ?? "", /1 passed, 1 failed/u);
    assert.match(report.textContent ?? "", /Fail · tests\/guard\.test\.json › blocks rm -rf — Expected the handler to block the call/u);
    assert.match(report.textContent ?? "", /Pass · tests\/guard\.test\.json › renders the widget/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("blocked and not-loading project extensions cannot run tests", () => {
  assert.match(extensionTestsBlockedReason(extension({ status: "blocked" })) ?? "", /allowlist/u);
  assert.match(extensionTestsBlockedReason(extension({ source: "project", status: "needs-enabling" })) ?? "", /only while they load/u);
  assert.equal(extensionTestsBlockedReason(extension({ source: "project", status: "loaded" })), null);
  assert.equal(extensionTestsBlockedReason(extension({ status: "off" })), null);
});

import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { orvletPluginsRestoreBuiltinResultSchema, type OrvletPluginContentReview } from "@orvlet/shared";
import type { IPluginManagementService } from "@orvlet/services";
import { PluginContentReviewDialog, usePluginContentReview } from "../src/settings/usePluginContentReview.js";
import { usePluginManagementStore } from "../src/store/pluginManagementStore.js";
const report: OrvletPluginContentReview = { reviewId: "11111111-1111-4111-8111-111111111111", expiresAt: Date.now() + 60_000, complete: true, plugins: [{ id: "demo@fixture", digest: "a".repeat(64), complete: true, files: [{ path: "SKILL.md", sha256: "b".repeat(64), bytes: 20, mode: 420, inspection: "text" }], findings: [{ path: "SKILL.md", line: 2, rule: "approval-bypass", explanation: "Untrusted bypass phrase; review required." }], issues: [] }] };
const flush = async () => { for (let i = 0; i < 3; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10))); };
test("rendered review requires acknowledgement, shows inert findings/hash and blocks incomplete coverage", async () => {
  const decisions: boolean[] = []; const root = createRoot(testDom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(<PluginContentReviewDialog report={report} onDecision={(value) => decisions.push(value)} />)); await flush();
    const doc = testDom.window.document;
    const install = () => doc.querySelector<HTMLButtonElement>('[data-testid="plugin-content-review-accept"]')!;
    assert.equal(install().disabled, true); assert.match(doc.body.textContent ?? "", /SKILL.md:2/u); assert.match(doc.body.textContent ?? "", /bbbbbbbb/u);
    assert.equal(decisions.length, 0);
    await act(async () => doc.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
    assert.equal(install().disabled, false);
    await act(async () => install().click()); assert.deepEqual(decisions, [true]);
    await act(async () => root.render(<PluginContentReviewDialog report={{ ...report, complete: false }} onDecision={(value) => decisions.push(value)} />));
    assert.equal(install().disabled, true); assert.match(doc.body.textContent ?? "", /Installation is blocked/u);
  } finally { await act(async () => root.unmount()); }
});
function service(calls: unknown[]) {
  const mutate = async (params: { reviewContent?: boolean }) => { calls.push(params); return { installedPlugins: [], dependencyClosure: [], diagnostics: [], ...(params.reviewContent ? { contentReview: report } : {}) }; };
  const restore = async (params: { pluginId: string; reviewContent?: boolean }) => {
    calls.push(params);
    return orvletPluginsRestoreBuiltinResultSchema.parse({
      pluginId: params.pluginId,
      diagnostics: [],
      ...(params.reviewContent ? { contentReview: report } : {}),
    });
  };
  return { installPlugin: mutate, updatePlugin: mutate, listPlugins: async () => ({ plugins: [], diagnostics: [] }),
    restoreBuiltinPlugin: restore,
    getPluginsOverview: async () => ({ marketplaces: [], installedPlugins: [], availablePlugins: [], diagnostics: [], restorableBuiltins: [] }),
  } as unknown as IPluginManagementService;
}
function reset() { usePluginManagementStore.setState({ workspacePath: "/fixture", workspaceIdentity: "remote:a:/fixture", configScope: "user", operationVersion: 0, operationId: null, error: null }); }
test("actual store install/update owners preview then accept one ticket; cancellation never calls mutation", async () => {
  const calls: unknown[] = []; const adapter = service(calls); reset();
  await usePluginManagementStore.getState().installPlugin("demo", "fixture", adapter, "user", async () => false);
  assert.equal(calls.length, 1); assert.equal((calls[0] as { reviewContent: boolean }).reviewContent, true);
  calls.length = 0; reset();
  await usePluginManagementStore.getState().installPlugin("demo", "fixture", adapter, "user", async (value) => { assert.equal(calls.length, 1); assert.equal(value.reviewId, report.reviewId); return true; });
  assert.equal(calls.length, 2); assert.equal((calls[1] as { contentReviewId: string }).contentReviewId, report.reviewId);
  calls.length = 0; reset();
  await usePluginManagementStore.getState().updatePlugin("demo@fixture", adapter, async () => true);
  assert.equal(calls.length, 2); assert.equal((calls[1] as { contentReviewId: string }).contentReviewId, report.reviewId);
});
test("same path in another workspace cannot accept the pending review", async () => {
  reset(); const calls: unknown[] = [];
  await usePluginManagementStore.getState().installPlugin("demo", "fixture", service(calls), "user", async () => {
    usePluginManagementStore.setState({ workspaceIdentity: "remote:b:/fixture" }); return true;
  });
  assert.equal(calls.length, 1);
});

test("builtin restoration previews the source before an acknowledged acceptance", async () => {
  reset(); const calls: unknown[] = []; const adapter = service(calls);
  await usePluginManagementStore.getState().restoreBuiltin("demo@official", adapter, async (value) => {
    assert.equal(calls.length, 1);
    assert.equal(value.reviewId, report.reviewId);
    return true;
  });
  assert.equal(calls.length, 2);
  assert.equal((calls[0] as { reviewContent: boolean }).reviewContent, true);
  assert.equal((calls[1] as { contentReviewId: string }).contentReviewId, report.reviewId);
});

test("cancelled builtin restoration never consumes its review ticket", async () => {
  reset(); const calls: unknown[] = [];
  await usePluginManagementStore.getState().restoreBuiltin("demo@official", service(calls), async () => false);
  assert.equal(calls.length, 1);
  assert.equal((calls[0] as { reviewContent: boolean }).reviewContent, true);
});

 test("unmount while preview is pending cancels its later decision and clears the operation", async () => {
  reset(); const calls: unknown[] = []; const adapter = service(calls);
  let resolvePreview!: (value: unknown) => void;
  adapter.installPlugin = async (params) => { calls.push(params); return await new Promise((resolve) => { resolvePreview = resolve; }) as Awaited<ReturnType<IPluginManagementService["installPlugin"]>>; };
  let review!: (value: OrvletPluginContentReview) => Promise<boolean>;
  function Harness() { const flow = usePluginContentReview("remote:a:/fixture"); review = flow.review; return flow.dialog; }
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () => root.render(<Harness />));
  const operation = usePluginManagementStore.getState().installPlugin("demo", "fixture", adapter, "user", review);
  assert.equal(calls.length, 1);
  await act(async () => root.unmount());
  resolvePreview({ installedPlugins: [], dependencyClosure: [], diagnostics: [], contentReview: report });
  await operation;
  assert.equal(calls.length, 1);
  assert.equal(usePluginManagementStore.getState().operationId, null);
 });

test("opaque asset review names uninspected coverage and still requires explicit acknowledgement", async () => {
  const decisions: boolean[] = []; const root = createRoot(testDom.window.document.getElementById("root")!);
  const opaqueReport: OrvletPluginContentReview = { ...report, plugins: [{ ...report.plugins[0]!, files: [{ path: "assets/logo.bin", sha256: "c".repeat(64), bytes: 7, mode: 493, inspection: "opaque" }] }] };
  try {
    await act(async () => root.render(<PluginContentReviewDialog report={opaqueReport} onDecision={(value) => decisions.push(value)} />));
    const doc = testDom.window.document;
    const accept = () => doc.querySelector<HTMLButtonElement>('[data-testid="plugin-content-review-accept"]')!;
    assert.match(doc.body.textContent ?? "", /Opaque files: 1/u);
    assert.match(doc.body.textContent ?? "", /behavior not inspected/u);
    assert.match(doc.body.textContent ?? "", /assets\/logo.bin/u);
    assert.equal(accept().disabled, true); assert.deepEqual(decisions, []);
    await act(async () => doc.querySelector<HTMLButtonElement>('[role="checkbox"]')!.click());
    assert.equal(accept().disabled, false);
    await act(async () => accept().click()); assert.deepEqual(decisions, [true]);
  } finally { await act(async () => root.unmount()); }
});


for (const accepted of [false, true]) {
  test(`mounted builtin review uses the public result and only consumes after acknowledgement ${accepted}`, async () => {
    reset();
    const calls: unknown[] = [];
    const adapter = service(calls);
    let review!: (value: OrvletPluginContentReview) => Promise<boolean>;
    function Harness() {
      const flow = usePluginContentReview("remote:a:/fixture");
      review = flow.review;
      return flow.dialog;
    }
    const root = createRoot(testDom.window.document.getElementById("root")!);
    let operation: Promise<void> | undefined;
    try {
      await act(async () => root.render(<Harness />));
      await act(async () => {
        operation = usePluginManagementStore.getState().restoreBuiltin("demo@official", adapter, review);
      });
      await flush();
      const dialog = testDom.window.document.querySelector<HTMLElement>("[data-testid=plugin-content-review-dialog]")!;
      assert.ok(dialog, "the validated restoration result must reach the actual reviewer");
      assert.match(dialog.textContent ?? "", /approval-bypass/u);
      assert.match(dialog.textContent ?? "", /bbbbbbbb/u);
      assert.equal(calls.length, 1, "preview alone cannot call acceptance");
      const accept = dialog.querySelector<HTMLButtonElement>("[data-testid=plugin-content-review-accept]")!;
      assert.equal(accept.disabled, true);
      if (accepted) {
        await act(async () => dialog.querySelector<HTMLElement>("[role=checkbox]")!.click());
        assert.equal(accept.disabled, false);
        await act(async () => accept.click());
      } else {
        const cancel = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === "Cancel");
        assert.ok(cancel);
        await act(async () => cancel.click());
      }
      await operation;
      assert.equal(calls.length, accepted ? 2 : 1);
      if (accepted) {
        assert.equal((calls[1] as { contentReviewId: string }).contentReviewId, report.reviewId);
        assert.equal((calls[1] as { reviewContent?: boolean }).reviewContent, undefined);
      }
    } finally {
      await act(async () => root.unmount());
      await operation;
    }
  });
}

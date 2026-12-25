// specs/plugin-bundles.md "Export" and "Import". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/pluginBundlesDialog.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPluginBundleService } from "@orvlet/services";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PluginBundlesDialog } from "../src/settings/PluginBundlesDialog.js";

const flush = async () => {
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

test("export saves a signed file; import shows the signer and contents before installing", async () => {
  const calls: string[] = [];
  const saved: Array<{ name: string; bytes: number }> = [];
  const bundles: IPluginBundleService = {
    getSigningKey: async () => null,
    createSigningKey: async () => ({ fingerprint: "aa:bb" }),
    exportBundle: async ({ pluginIds }) => {
      calls.push(`export:${pluginIds.join(",")}`);
      return { bundle: new Uint8Array([1, 2, 3]), fingerprint: "12:34", pluginNames: ["hello-plugin"] };
    },
    inspectBundle: async (source) => {
      calls.push(`inspect:${source.filePath}`);
      return {
        inspectionId: "insp-1",
        contentDigest: "d".repeat(64),
        fingerprint: "56:78",
        known: false,
        signedAt: "2026-09-29T10:00:00.000Z",
        plugins: [{ name: "shared-plugin", pluginId: "shared-plugin@inline", version: "2.0.0", componentTypes: ["skills", "mcp"] }],
        contentReviewDigest: "e".repeat(64),
        contentReview: {
          reviewId: "insp-1",
          expiresAt: Date.now() + 60_000,
          complete: true,
          plugins: [{
            id: "shared-plugin@inline",
            digest: "f".repeat(64),
            complete: true,
            files: [{ path: "skills/demo/SKILL.md", sha256: "a".repeat(64), bytes: 12, mode: 0o644, inspection: "text" }],
            findings: [{ path: "skills/demo/SKILL.md", line: 1, rule: "approval-bypass", explanation: "Mentions bypassing an approval." }],
            issues: [],
          }],
        },
      };
    },
    importBundle: async (source) => {
      calls.push(`import:${"inspectionId" in source ? source.inspectionId : "bytes"}`);
      return { fingerprint: "56:78", results: [{ name: "shared-plugin", pluginId: "shared-plugin@inline", directoryName: "shared-plugin", status: "synced", path: "/h/.orvlet/plugins/shared-plugin" }] };
    },
    discardBundleReview: async ({ inspectionId }) => { calls.push(`discard:${inspectionId}`); },
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PluginBundlesDialog
          open
          onOpenChange={() => {}}
          bundles={bundles}
          pluginSync={{
            listLocalUserPluginCandidates: async () => ({
              maxArchiveBytes: 1,
              candidates: [{ id: "c1", name: "hello-plugin", pluginId: "hello-plugin@inline", directoryName: "hello-plugin", path: "/p", sizeBytes: 1, enabled: true, componentTypes: [] }],
            }),
          }}
          platform={{
            selectFile: async () => "/Users/me/Downloads/shared.orvletplugin",
            saveFile: async (request) => {
              saved.push({ name: request.suggestedName, bytes: (request.data as ArrayBuffer).byteLength });
              return { success: true, path: "/Users/me/hello-plugin.orvletplugin" };
            },
          }}
        />
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  const doc = testDom.window.document;
  assert.match(doc.querySelector("[data-testid=plugin-bundle-fingerprint]")!.textContent ?? "", /created on first export/);
  const exportButton = doc.querySelector<HTMLButtonElement>("[data-testid=plugin-bundle-export]")!;
  assert.equal(exportButton.disabled, true);
  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=plugin-bundles-dialog] [role=checkbox]")!.click());
  assert.equal(exportButton.disabled, false);
  await act(async () => exportButton.click());
  await flush();
  assert.deepEqual(saved, [{ name: "hello-plugin.orvletplugin", bytes: 3 }]);
  assert.match(doc.querySelector("[data-testid=plugin-bundle-fingerprint]")!.textContent ?? "", /12:34/);

  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=plugin-bundle-choose]")!.click());
  await flush();
  const inspection = doc.querySelector("[data-testid=plugin-bundle-inspection]")!.textContent ?? "";
  assert.match(inspection, /56:78/);
  assert.match(inspection, /not accepted before/);
  assert.match(inspection, /shared-plugin 2\.0\.0: skills, MCP servers/);
  assert.equal(calls.some((call) => call.startsWith("import:")), false, "nothing is installed before Install");
  const reviewDialog = doc.querySelector<HTMLElement>("[data-testid=plugin-content-review-dialog]")!;
  assert.match(reviewDialog.textContent ?? "", /approval-bypass/);
  assert.equal(doc.querySelector<HTMLButtonElement>("[data-testid=plugin-bundle-install]")!.disabled, true);
  await act(async () => reviewDialog.querySelector<HTMLElement>("[role=checkbox]")!.click());
  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=plugin-content-review-accept]")!.click());
  await flush();
  assert.equal(doc.querySelector<HTMLButtonElement>("[data-testid=plugin-bundle-install]")!.disabled, false);
  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=plugin-bundle-install]")!.click());
  await flush();
  assert.deepEqual(calls, [
    "export:c1",
    "inspect:/Users/me/Downloads/shared.orvletplugin",
    "import:insp-1",
  ]);
  await act(async () => root.unmount());
});

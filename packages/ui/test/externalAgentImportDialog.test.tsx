import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { SettingsSyncDiscoveryResult, SettingsSyncImportResult } from "@orvlet/shared";
import type { ISettingsSyncService } from "@orvlet/services";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SkillsImportDialog } from "../src/settings/ExternalAgentImportDialog.js";

const review = {
  reviewId: "11111111-1111-4111-8111-111111111111",
  expiresAt: Date.now() + 60_000,
  complete: true,
  plugins: [{
    id: "claudeCode:skills:global:/external/skills/demo",
    digest: "a".repeat(64),
    complete: true,
    files: [{ path: "SKILL.md", sha256: "b".repeat(64), bytes: 12, mode: 420, inspection: "text" as const }],
    findings: [{ path: "SKILL.md", line: 2, rule: "approval-bypass", explanation: "Review before import." }],
    issues: [],
  }],
};

const discovery: SettingsSyncDiscoveryResult = {
  agents: [{
    agent: "claudeCode",
    discovered: true,
    categories: [{
      category: "skills",
      discoveredCount: 1,
      importableCount: 1,
      selectedByDefault: false,
      sourceRoots: [{
        scope: "global",
        path: "/external/skills",
        discoveredCount: 1,
        importableCount: 1,
        skills: [{ name: "demo", path: "/external/skills/demo", importable: true }],
      }],
    }],
  }],
};

async function flush() {
  for (let index = 0; index < 4; index += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  }
}

function makeService(calls: Array<{ method: string; request?: unknown }>) {
  const service = {
    async detect() {
      calls.push({ method: "detect" });
      return discovery;
    },
    async importSelected(request: { contentReviewId?: string }) {
      calls.push({ method: "importSelected", request });
      if (!request.contentReviewId) {
        return {
          successCount: 0,
          skippedCount: 0,
          failedCount: 0,
          taskResults: [],
          contentReview: review,
        } as SettingsSyncImportResult;
      }
      return { successCount: 1, skippedCount: 0, failedCount: 0, taskResults: [] };
    },
    async discardImportContentReview(request: { contentReviewId: string }) {
      calls.push({ method: "discardImportContentReview", request });
    },
  };
  return service as unknown as ISettingsSyncService;
}

async function renderDialog(service: ISettingsSyncService) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <TooltipProvider>
      <OrvletIntlProvider>
        <SkillsImportDialog
          open
          workspacePath="/workspace"
          workspaceIdentity="local:/workspace"
          settingsSyncService={service}
          onOpenChange={() => {}}
          onImported={() => {}}
        />
      </OrvletIntlProvider>
    </TooltipProvider>,
  ));
  await flush();
  return {
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

async function startReview() {
  const doc = testDom.window.document;
  const selectAll = doc.querySelector<HTMLButtonElement>('[aria-label="Select all"]');
  assert.ok(selectAll, "discovered resources expose the select-all control");
  await act(async () => selectAll.click());
  const importButton = [...doc.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.trim() === "Import to Global");
  assert.ok(importButton);
  await act(async () => importButton.click());
  await flush();
  const dialog = doc.querySelector<HTMLElement>('[data-testid="plugin-content-review-dialog"]');
  assert.ok(dialog, "import preview opens the shared content review");
  assert.match(dialog.textContent ?? "", /SKILL\.md:2/u);
  return dialog;
}

test("external skill import reviews retained content before accepted import", async () => {
  const calls: Array<{ method: string; request?: unknown }> = [];
  const root = await renderDialog(makeService(calls));
  try {
    const dialog = await startReview();
    const acknowledgement = dialog.querySelector<HTMLElement>('[role="checkbox"]');
    const accept = dialog.querySelector<HTMLButtonElement>('[data-testid="plugin-content-review-accept"]');
    assert.ok(acknowledgement);
    assert.ok(accept);
    assert.equal(accept.disabled, true);
    await act(async () => acknowledgement.click());
    assert.equal(accept.disabled, false);
    await act(async () => accept.click());
    await flush();

    const imports = calls.filter((call) => call.method === "importSelected");
    assert.equal(imports.length, 2);
    assert.ok(imports[0]);
    assert.ok(imports[1]);
    assert.equal((imports[0].request as { contentReviewId?: string }).contentReviewId, undefined);
    assert.equal((imports[1].request as { contentReviewId?: string }).contentReviewId, review.reviewId);
    assert.equal(calls.some((call) => call.method === "discardImportContentReview"), false);
    assert.match(testDom.window.document.body.textContent ?? "", /Imported/u);
  } finally {
    await root.unmount();
  }
});

test("cancelled external skill review discards the ticket and never imports", async () => {
  const calls: Array<{ method: string; request?: unknown }> = [];
  const root = await renderDialog(makeService(calls));
  try {
    const dialog = await startReview();
    const cancel = [...dialog.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Cancel");
    assert.ok(cancel);
    await act(async () => cancel.click());
    await flush();

    assert.equal(calls.filter((call) => call.method === "importSelected").length, 1);
    assert.deepEqual(
      calls.filter((call) => call.method === "discardImportContentReview").map((call) => call.request),
      [{
        workspacePath: "/workspace",
        workspaceIdentity: "local:/workspace",
        selections: [{
          agent: "claudeCode",
          category: "skills",
          sourceScope: "global",
          targetScope: "global",
          importMode: "symlink",
          skillPaths: ["/external/skills/demo"],
        }],
        contentReviewId: review.reviewId,
      }],
    );
    assert.doesNotMatch(testDom.window.document.body.textContent ?? "", /Imported\s*1/u);
  } finally {
    await root.unmount();
  }
});

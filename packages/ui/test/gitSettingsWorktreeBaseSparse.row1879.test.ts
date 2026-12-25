// Settings → Git: "Start new worktrees from" and "Sparse checkout paths" (row 1879, specs/worktrees.md
// "Worktree settings") are shown from the stored settings and saved field by field.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import type { AppSettingsPatch, GitWorkflowSettings } from "@orvlet/shared";
import type { IGitService } from "@orvlet/services";
import { mountWithGitService } from "./gitGraphDomHarness.js";

test("row 1879: the worktree base and sparse checkout settings are shown and saved", async () => {
  let stored: GitWorkflowSettings = { worktreeBaseRef: "remote-default", worktreeSparsePaths: ["packages/app"] };
  const updates: AppSettingsPatch[] = [];
  const settingService = {
    get: async () => ({ gitWorkflow: stored }),
    update: async (patch: AppSettingsPatch) => {
      updates.push(patch);
      if (patch.gitWorkflow) stored = patch.gitWorkflow;
    },
  };
  const ui = await mountWithGitService(
    { getWorktreeCleanupReports: async () => [] } as unknown as IGitService,
    async () => {
      const { GitSettingsSection } = await import("../src/settings/GitSettingsSection.js");
      return createElement(GitSettingsSection, {});
    },
    { services: { settingService }, platform: {} },
  );
  const { body, settle, setValue, clickElement } = ui;
  try {
    const sparse = () => body().querySelector('textarea[aria-label="Sparse checkout paths"]') as HTMLTextAreaElement | null;
    await settle(() => sparse()?.value === "packages/app", "stored sparse paths");
    assert.match(body().querySelector('[data-testid="settings-git-worktree-base"]')?.textContent ?? "", /Remote default branch/);
    const save = () => body().querySelector('[data-testid="settings-git-worktrees-save"]') as HTMLButtonElement;

    await setValue(sparse()!, "packages/app\n../outside");
    await settle(() => /not allowed/.test(body().textContent ?? ""), "validation message");
    assert.equal(save().disabled, true);

    await setValue(sparse()!, "packages/app/\npackages/shared\n");
    await settle(() => !save().disabled, "save enabled");
    await clickElement(save());
    await settle(() => updates.length === 1, "saved");
    assert.deepEqual(updates[0]?.gitWorkflow?.worktreeSparsePaths, ["packages/app", "packages/shared"]);
    assert.equal(updates[0]?.gitWorkflow?.worktreeBaseRef, "remote-default", "other fields are kept");
  } finally {
    // Toasts render outside act and close 3 s after they mount; flush and wait while the DOM exists.
    for (let i = 0; i < 40; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
    }
    await ui.unmount();
  }
});

test("row 1777: the /review delivery and review model settings are shown and saved", async () => {
  let stored: GitWorkflowSettings = { reviewDelivery: "inline" };
  const updates: AppSettingsPatch[] = [];
  const settingService = {
    get: async () => ({ gitWorkflow: stored }),
    update: async (patch: AppSettingsPatch) => {
      updates.push(patch);
      if (patch.gitWorkflow) stored = patch.gitWorkflow;
    },
  };
  const ui = await mountWithGitService(
    { getWorktreeCleanupReports: async () => [] } as unknown as IGitService,
    async () => {
      const { GitSettingsSection } = await import("../src/settings/GitSettingsSection.js");
      return createElement(GitSettingsSection, {});
    },
    { services: { settingService }, platform: {} },
  );
  const { body, settle, setValue, clickElement } = ui;
  try {
    await settle(() => /Inline, in the current task/.test(body().querySelector('[data-testid="settings-git-review-delivery"]')?.textContent ?? ""), "stored delivery");
    const model = () => body().querySelector('input[aria-label="Review model"]') as HTMLInputElement;
    const save = () => body().querySelector('[data-testid="settings-git-review-model-save"]') as HTMLButtonElement;
    await setValue(model(), "no-slash");
    await settle(() => /Write it as provider\/model/.test(body().textContent ?? ""), "validation");
    assert.equal(save().disabled, true);
    await setValue(model(), "ollama/qwen3-coder");
    await settle(() => !save().disabled, "save enabled");
    await clickElement(save());
    await settle(() => updates.length === 1, "saved");
    assert.equal(updates[0]?.gitWorkflow?.reviewModel, "ollama/qwen3-coder");
    assert.equal(updates[0]?.gitWorkflow?.reviewDelivery, "inline", "the delivery is kept");
  } finally {
    for (let i = 0; i < 40; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
    }
    await ui.unmount();
  }
});

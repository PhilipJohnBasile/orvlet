// Run with: pnpm exec tsx --test packages/ui/test/gitAgentRulesSettings.rows1865-1812.test.ts
// Settings → Git → Agent Git rules (specs/git-agent-policy.md; ledger rows 1865 and 1812): the force-push
// switch and the co-author trailer controls are shown from the stored settings and saved field by field.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import type { AppSettingsPatch, GitWorkflowSettings } from "@orvlet/shared";
import type { IGitService } from "@orvlet/services";
import { mountWithGitService } from "./gitGraphDomHarness.js";

async function mountSettings(initial: GitWorkflowSettings) {
  let stored = initial;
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
  return { ui, updates, current: () => stored };
}

async function finish(ui: Awaited<ReturnType<typeof mountSettings>>["ui"]) {
  // Toasts render outside act and close 3 s after they mount; flush and wait while the DOM exists.
  for (let i = 0; i < 40; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
  }
  await ui.unmount();
}

test("row 1865: the force-push switch is off by default and saves the setting, keeping other fields", async () => {
  const { ui, updates } = await mountSettings({ worktreeBranchPrefix: "feature/" });
  const { body, settle, clickElement } = ui;
  try {
    const toggle = () => body().querySelector('[data-testid="settings-git-agent-force-push"]') as HTMLElement | null;
    await settle(() => toggle() !== null, "switch rendered");
    assert.match(body().textContent ?? "", /Allow the agent to force-push/u);
    assert.equal(toggle()!.getAttribute("aria-checked"), "false");
    await clickElement(toggle()!);
    await settle(() => updates.length === 1, "saved");
    assert.equal(updates[0]?.gitWorkflow?.allowAgentForcePush, true);
    assert.equal(updates[0]?.gitWorkflow?.worktreeBranchPrefix, "feature/", "other fields are kept");
    await settle(() => toggle()!.getAttribute("aria-checked") === "true", "shown on");
  } finally {
    await finish(ui);
  }
});

test("row 1812: the co-author trailer shows the default label and no label field outside custom mode", async () => {
  const { ui } = await mountSettings({});
  const { body, settle } = ui;
  try {
    const mode = () => body().querySelector('[data-testid="settings-git-agent-coauthor-mode"]') as HTMLElement | null;
    await settle(() => /Default label/u.test(mode()?.textContent ?? ""), "default mode");
    assert.match(body().textContent ?? "", /Co-authored-by: Orvlet <noreply@orvlet\.invalid>/u);
    assert.equal(body().querySelector('[data-testid="settings-git-agent-coauthor-label"]'), null, "no label field outside custom mode");
  } finally {
    await finish(ui);
  }
});

test("row 1812: a stored custom label is shown, rejected when invalid and saved when valid", async () => {
  const { ui, updates } = await mountSettings({ agentCommitCoAuthor: { mode: "custom", label: "Review Bot" } });
  const { body, settle, setValue, clickElement } = ui;
  try {
    const label = () => body().querySelector('[data-testid="settings-git-agent-coauthor-label"]') as HTMLInputElement | null;
    const save = () => body().querySelector('[data-testid="settings-git-agent-coauthor-save"]') as HTMLButtonElement;
    await settle(() => label()?.value === "Review Bot", "stored label");
    assert.equal(save().disabled, true, "unchanged label: nothing to save");
    await setValue(label()!, "Name <not-an-address>");
    await settle(() => /Use Name or Name/u.test(body().textContent ?? ""), "validation message");
    assert.equal(save().disabled, true);
    await setValue(label()!, "Ada Lovelace <ada@example.com>");
    await settle(() => !save().disabled, "save enabled");
    await clickElement(save());
    await settle(() => updates.length === 1, "saved");
    assert.deepEqual(updates[0]?.gitWorkflow?.agentCommitCoAuthor, { mode: "custom", label: "Ada Lovelace <ada@example.com>" });
  } finally {
    await finish(ui);
  }
});

test("row 1783: the worktree tools switch is off by default and saves the setting", async () => {
  const { ui, updates } = await mountSettings({ allowAgentForcePush: true });
  const { body, settle, clickElement } = ui;
  try {
    const toggle = () => body().querySelector('[data-testid="settings-git-agent-worktree-tools"]') as HTMLElement | null;
    await settle(() => toggle() !== null, "switch rendered");
    assert.match(body().textContent ?? "", /Let the agent create and list worktrees/u);
    assert.equal(toggle()!.getAttribute("aria-checked"), "false");
    await clickElement(toggle()!);
    await settle(() => updates.length === 1, "saved");
    assert.equal(updates[0]?.gitWorkflow?.agentWorktreeTools, true);
    assert.equal(updates[0]?.gitWorkflow?.allowAgentForcePush, true, "other fields are kept");
  } finally {
    await finish(ui);
  }
});

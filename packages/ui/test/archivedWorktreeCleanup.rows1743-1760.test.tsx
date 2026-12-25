// Rows 1743 and 1760 (specs/worktrees.md, "Archived worktree cleanup"; specs/sidebar-organization.md,
// "Archive guards"): archiving a task with uncommitted worktree changes asks Archive anyway or Cancel
// and says the worktree stays; opening a task whose worktree was cleaned up records the open and
// offers Restore worktree, which restores it through the Host.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { WorktreeSetupStatus } from "../src/git-action-menu/WorktreeSetupStatus.js";
import { confirmArchiveRisks } from "../src/sidebar-tasks/useSidebarTaskActions.js";
import enUS from "../src/i18n/locales/en-US.js";

const messages = enUS as Record<string, string>;

const WORKTREE = "/data/.orvlet/worktrees/0123456789abcdef/paused";

test("row 1743: the archive guard offers Archive anyway and says the worktree and its changes stay", async () => {
  const task = { taskId: "t1", workspacePath: WORKTREE, title: "Paused", status: "completedSuccess" } as unknown as OrvletTaskMeta;
  let asked: { title: string; description: string; confirmLabel?: string } | null = null;
  const confirmed = await confirmArchiveRisks({
    tasks: [task],
    baseServices: {
      gitService: {
        listWorktrees: async () => ({
          repoRoot: "/repo",
          managedRoot: "/data/.orvlet/worktrees/0123456789abcdef",
          worktrees: [{ path: WORKTREE, isManaged: true, isDirty: true, isCurrent: true, isMain: false, metadata: { taskId: "paused" } }],
        }),
      },
    } as unknown as IServiceAccessor,
    intl: { formatMessage: ({ id }: { id: string }, values?: Record<string, string>) => Object.entries(values ?? {}).reduce((text, [key, value]) => text.replace(`{${key}}`, value), messages[id] ?? id) } as never,
    confirm: async (request: { title: string; description: string; confirmLabel?: string }) => {
      asked = request;
      return false;
    },
  } as never);
  assert.equal(confirmed, false, "Cancel keeps the task");
  assert.ok(asked);
  assert.equal(asked!.confirmLabel, "Archive anyway");
  assert.match(asked!.description, /1 with uncommitted changes/);
  assert.match(asked!.description, /The worktree and its uncommitted changes stay on disk; Unarchive in the Archived list brings the task back with them\./);
});

test("rows 1743/1760: opening a cleaned-up worktree task records the open and Restore worktree restores it", async () => {
  const calls: Array<[string, unknown]> = [];
  let parked = true;
  const gitService = {
    getWorktreeReadiness: async () => null,
    noteWorktreeUse: async (request: unknown) => {
      calls.push(["noteWorktreeUse", request]);
      return { recorded: true };
    },
    getParkedWorktree: async () =>
      parked
        ? { recoveryId: "6f1c1b7e-8a3e-4d39-9e0f-1f2a3b4c5d6e", parentWorkspacePath: "/repo", branch: "orvlet/paused", parkedAt: "2026-10-01T09:00:00.000Z", reason: "archived" }
        : null,
    restoreParkedWorktree: async (request: unknown) => {
      calls.push(["restoreParkedWorktree", request]);
      parked = false;
      return {};
    },
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={{ gitService } as unknown as IServiceAccessor}>
          <WorktreeSetupStatus workspacePath={WORKTREE} />
        </ServiceProvider>,
      ),
    );
    for (let i = 0; i < 20 && !container.querySelector('[data-testid="worktree-parked-banner"]'); i++) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    }
    const banner = container.querySelector('[data-testid="worktree-parked-banner"]');
    assert.ok(banner, "the restore offer is shown");
    assert.match(banner.textContent ?? "", /This worktree was cleaned up after its tasks were archived on .*Its changes were saved; restoring brings the checkout back on orvlet\/paused with them\./);
    assert.deepEqual(calls[0], ["noteWorktreeUse", { workspacePath: WORKTREE, event: "opened" }]);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="worktree-parked-restore"]')!.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    assert.deepEqual(calls.at(-1), ["restoreParkedWorktree", { workspacePath: "/repo", recoveryId: "6f1c1b7e-8a3e-4d39-9e0f-1f2a3b4c5d6e", confirm: true }]);
    assert.equal(container.querySelector('[data-testid="worktree-parked-banner"]'), null, "restored: the offer is gone");
  } finally {
    await act(async () => root.unmount());
  }
});

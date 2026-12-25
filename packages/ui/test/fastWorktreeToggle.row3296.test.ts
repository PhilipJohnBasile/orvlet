// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3296: Settings -> Git opt-in toggle for fastWorktreeCheckout (macOS APFS CoW checkout cache).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { resolveWorktreePreferences, type GitWorkflowSettings } from "@orvlet/shared";
import { createSettingService } from "../../services/src/setting/settingService.js";
import { createGitWorktreeService } from "../../services/src/git/worktreeService.js";
import { WorktreeFastCheckoutRow } from "../src/settings/WorktreeFastCheckoutRow.js";

test("row3296: fast worktree checkout switch defaults off, persists cleanly, and toggling true -> false deletes the APFS cache immediately", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-fast-wt-ui-"));
  const previousHome = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const settingDir = join(home, ".orvlet", "v2");
  const settingFile = join(settingDir, "setting.json");
  await mkdir(settingDir, { recursive: true });
  await writeFile(
    settingFile,
    JSON.stringify({
      recentProjects: ["/keep"],
      gitWorkflow: { worktreeBranchPrefix: "orvlet/" },
    }),
    "utf8",
  );

  const settingService = createSettingService();
  const cacheDir = join(home, "worktrees", ".apfs-cache");
  const worktreeService = createGitWorktreeService({
    managedRoot: () => join(home, "worktrees"),
    fastWorktreeCacheDir: () => cacheDir,
    preferences: async () => resolveWorktreePreferences((await settingService.get()).gitWorkflow),
  });

  const initial: GitWorkflowSettings = (await settingService.get()).gitWorkflow ?? {};
  let saves = 0;
  let lastMessage = "";

  function Harness() {
    const [value, setValue] = useState<GitWorkflowSettings>(initial);
    return createElement(WorktreeFastCheckoutRow, {
      stored: value,
      saving: false,
      save: async (patch, message) => {
        await settingService.update({ gitWorkflow: { ...value, ...patch } });
        const next = (await settingService.get()).gitWorkflow ?? {};
        await worktreeService.syncFastWorktreeCheckout(
          resolveWorktreePreferences(next).fastWorktreeCheckout,
        );
        setValue(next);
        lastMessage = message;
        saves += 1;
      },
    });
  }

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const waitForSaves = async (expected: number) => {
    for (let i = 0; i < 200 && saves < expected; i += 1) {
      await act(async () => {
        await new Promise((done) => setTimeout(done, 10));
      });
    }
    assert.equal(saves, expected, "settings save completed");
  };

  try {
    await act(async () => {
      root.render(createElement(Harness));
    });
    const toggle = () =>
      testDom.window.document.querySelector('[data-testid="settings-git-fast-worktree-checkout"]') as HTMLElement | null;
    assert.ok(toggle(), "switch rendered");
    assert.match(container.textContent ?? "", /Fast worktree checkout \(macOS APFS\)/u);
    assert.equal(toggle()!.getAttribute("aria-checked"), "false");

    // Toggle ON -> true
    await act(async () => {
      toggle()!.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
    });
    await waitForSaves(1);
    assert.equal(toggle()!.getAttribute("aria-checked"), "true");
    assert.match(lastMessage, /on/u);

    // Simulate populated cache directory on disk.
    await mkdir(join(cacheDir, "repo-bucket"), { recursive: true });
    await writeFile(join(cacheDir, "repo-bucket", "marker"), "cached\n", "utf8");
    assert.equal(await lstat(cacheDir).then(() => true, () => false), true);

    // Toggle OFF (true -> false) -> deletes cache directory immediately!
    await act(async () => {
      toggle()!.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
    });
    await waitForSaves(2);
    assert.equal(toggle()!.getAttribute("aria-checked"), "false");
    assert.match(lastMessage, /cleared/u);
    assert.equal(
      await lstat(cacheDir).then(() => true, () => false),
      false,
      "cache directory deleted immediately when toggled off",
    );

    const persisted = JSON.parse(await readFile(settingFile, "utf8")) as {
      recentProjects: string[];
      gitWorkflow: GitWorkflowSettings;
    };
    assert.deepEqual(persisted.recentProjects, ["/keep"]);
    assert.equal(persisted.gitWorkflow.worktreeBranchPrefix, "orvlet/");
    assert.equal(persisted.gitWorkflow.fastWorktreeCheckout, false);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

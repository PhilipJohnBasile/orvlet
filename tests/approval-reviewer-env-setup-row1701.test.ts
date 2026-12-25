// Run with: pnpm exec tsx --test tests/approval-reviewer-env-setup-row1701.test.ts
// specs/approval-reviewer.md (row 1701): one-minute environment setup for the auto-mode approval reviewer.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildApprovalReviewerMessages } from "../apps/orvlet-cli/packages/core/src/permission/reviewer/prompt.ts";
import { createApprovalReviewerSettingsAccess } from "../packages/services/src/system/approvalReviewerSettings.ts";
import {
  draftReviewerEnvironmentNotes,
  resolveReviewerWorkspaceKey,
  shouldShowReviewerEnvironmentSetupBanner,
} from "../packages/shared/src/approval-reviewer.ts";
import { scanWorkspaceEnvironmentForReviewer } from "../packages/shared/src/node/reviewerEnvironmentScanner.ts";

test("row 1701: scans project environment read-only, strips credentials and drafts plain-language notes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-env-setup-1701-"));
  try {
    await mkdir(join(dir, ".git", "refs", "remotes", "origin"), { recursive: true });
    await mkdir(join(dir, ".claude", "worktrees"), { recursive: true });
    await mkdir(join(dir, "dist"), { recursive: true });
    await writeFile(
      join(dir, ".git", "config"),
      '[remote "origin"]\n\turl = https://alice:ghp_secretToken1234567890@github.com/acme/orvlet.git\n',
    );
    await writeFile(
      join(dir, ".git", "refs", "remotes", "origin", "HEAD"),
      "ref: refs/remotes/origin/main\n",
    );
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "demo",
        packageManager: "pnpm@10.33.2",
        engines: { node: ">=26.12.0" },
        scripts: {
          build: "tsc -b",
          test: "tsx --test",
          lint: "oxlint",
          typecheck: "tsc --noEmit",
          dev: "vite --port 5173",
        },
      }),
    );

    const scanned = await scanWorkspaceEnvironmentForReviewer(dir, {
      workspaceIdentity: "remote:ssh:dev-host:22:alice:/workspace/demo",
      trustedFolders: [dir],
      allowedCommands: ["git status", "pnpm test"],
    });

    assert.equal(scanned.workspaceKey, "remote:ssh:dev-host:22:alice:/workspace/demo");
    assert.ok(scanned.draftedNotes.includes("origin (https://github.com/acme/orvlet.git)"));
    assert.ok(!scanned.draftedNotes.includes("ghp_secretToken"));
    assert.ok(!scanned.draftedNotes.includes("alice:"));
    assert.ok(scanned.draftedNotes.includes("default branch: main"));
    assert.ok(scanned.draftedNotes.includes("Package manager: pnpm"));
    assert.ok(scanned.draftedNotes.includes("`pnpm test`"));
    assert.ok(scanned.draftedNotes.includes("`pnpm build`"));
    assert.ok(scanned.draftedNotes.includes("`pnpm lint`"));
    assert.ok(scanned.draftedNotes.includes(".claude/worktrees"));
    assert.ok(scanned.draftedNotes.includes("localhost:5173"));
    assert.ok(scanned.draftedNotes.includes("node >=26.12.0"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("row 1701: banner visibility, dismissal, per-workspace persistence and reviewer prompt integration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-env-settings-1701-"));
  try {
    const settingsPath = join(dir, "approval-reviewer.json");
    const access = createApprovalReviewerSettingsAccess({ settingsPath });
    const wsA = resolveReviewerWorkspaceKey({ workspacePath: "/Users/test/proj-a" });
    const wsB = resolveReviewerWorkspaceKey({
      workspacePath: "/Users/test/proj-a",
      workspaceIdentity: "remote:ssh:box:22:u:/Users/test/proj-a",
    });
    assert.notEqual(wsA, wsB, "workspace identity must not merge with local path");

    // Off mode: banner is not shown
    let view = await access.get();
    assert.equal(shouldShowReviewerEnvironmentSetupBanner(view.settings, wsA), false);

    // Auto-review mode with no notes: banner is shown
    view = await access.set({ mode: "auto_review" });
    assert.equal(shouldShowReviewerEnvironmentSetupBanner(view.settings, wsA), true);
    assert.equal(shouldShowReviewerEnvironmentSetupBanner(view.settings, wsB), true);

    // Dismissing for wsA hides the banner for wsA only, and persists across reads
    view = await access.set({
      mode: "auto_review",
      dismissedEnvironmentSetupByWorkspace: { [wsA]: true },
    });
    assert.equal(shouldShowReviewerEnvironmentSetupBanner(view.settings, wsA), false);
    assert.equal(shouldShowReviewerEnvironmentSetupBanner(view.settings, wsB), true);

    // Saving reviewed notes for wsB hides the banner for wsB and feeds the reviewer prompt
    const notes = draftReviewerEnvironmentNotes({
      packageManager: "pnpm",
      scripts: { test: "test", lint: "lint" },
      generatedFolders: [".claude/worktrees"],
    });
    view = await access.set({
      mode: "auto_review",
      environmentNotesByWorkspace: { [wsB]: notes },
    });
    assert.equal(shouldShowReviewerEnvironmentSetupBanner(view.settings, wsB), false);
    assert.equal(view.settings.environmentNotesByWorkspace?.[wsB], notes);

    const messages = buildApprovalReviewerMessages({
      mode: "auto_review",
      toolName: "Bash",
      input: { command: "pnpm test" },
      riskLevel: "medium",
      workspacePath: "/Users/test/proj-a",
      goal: "Run unit tests",
      lastUserMessage: "Run the test suite",
      environmentNotes: view.settings.environmentNotesByWorkspace?.[wsB],
    });
    const userPrompt = String(messages[1]?.content ?? "");
    assert.match(userPrompt, /Environment notes for this workspace/);
    assert.match(userPrompt, /`pnpm test`/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("row 1701: a linked worktree's gitdir file, lock files, toolchain manifests and allow rules feed the drafted notes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-env-setup-1701-wt-"));
  try {
    const main = join(dir, "main");
    const wt = join(dir, "wt");
    await mkdir(join(main, ".git", "worktrees", "wt"), { recursive: true });
    await mkdir(wt, { recursive: true });
    await writeFile(join(main, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:acme/widget.git\n');
    await writeFile(join(main, ".git", "worktrees", "wt", "HEAD"), "ref: refs/heads/feature\n");
    await writeFile(join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
    await writeFile(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
    await writeFile(join(wt, "package.json"), JSON.stringify({ scripts: { test: "vitest", dev: "vite --port 5174" } }));
    await writeFile(join(wt, "yarn.lock"), "# yarn\n");
    await writeFile(join(wt, "Cargo.toml"), "[package]\nname='x'\n");
    await writeFile(join(wt, ".tool-versions"), "nodejs 22.11.0\n");
    const access = createApprovalReviewerSettingsAccess({ filePath: join(dir, "approval-reviewer.json") });
    const scan = await access.scanEnvironment(wt, { trustedFolders: [wt], allowedCommands: ["Bash(yarn test)"] });
    assert.deepEqual(scan.facts.remotes, ["origin (github.com:acme/widget.git)"]);
    assert.equal(scan.facts.defaultBranch, "feature");
    assert.equal(scan.facts.packageManager, "yarn");
    assert.ok(scan.facts.toolchains?.includes("Rust (cargo)"));
    assert.ok(scan.facts.toolchains?.includes("nodejs 22.11.0"));
    assert.deepEqual(scan.facts.localDevHostsAndPorts, ["localhost:5174"]);
    assert.match(scan.draftedNotes, /yarn/u);
    assert.match(scan.draftedNotes, /Bash\(yarn test\)/u);
    // Nothing is written by a scan.
    await assert.rejects(readFile(join(dir, "approval-reviewer.json"), "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

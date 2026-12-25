// W148: hovering branch badges and the workspace selector names the real checkout path
// (specs/worktrees.md "Worktree projects in the sidebar"). Source Electron, disposable profile, a
// real Git worktree opened as the project: the sidebar row, the header branch badge, the header
// workspace selector and the header worktree segment all carry the worktree path in title/aria
// description. The native tooltip itself is OS chrome and is not in the page screenshot; the
// attributes read here are what the tooltip and screen reader use.
// Run: lane.sh app w148 -- timeout 900 node --import tsx tests/fixtures/checkout-path-hover.w148.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { runRealApp, sendMessage } from "./trd-real-app-common.mjs";

const git = (cwd, ...args) =>
  execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", ...args],
    { cwd, encoding: "utf8" },
  );

await runRealApp({
  name: "checkout-path-hover-w148",
  scope: "Source Electron app, disposable profile, local Git worktree opened as the project",
  files: { "README.md": "# fixture\n" },
  settings: (fixture) => {
    const worktree = `${fixture.workspace}-wt-login`;
    return {
      lastWorkspaceSession: [{ kind: "local", workspacePath: worktree, workspacePurpose: "project" }],
      recentProjects: [worktree],
      appearancePreferences: { version: 1, worktreeList: "always" },
    };
  },
  beforeLaunch(fixture) {
    git(fixture.workspace, "init", "-q", "-b", "main");
    git(fixture.workspace, "commit", "-q", "--allow-empty", "-m", "initial");
    git(fixture.workspace, "worktree", "add", "-q", "-b", "feature/login", `${fixture.workspace}-wt-login`);
  },
  async run({ page, check, shot, fixture }) {
    const worktree = `${fixture.workspace}-wt-login`;
    const row = page.getByTestId(`workspace-item-${worktree}`);
    await row.waitFor({ timeout: 120_000 });
    await page
      .getByTestId("startup-shell")
      .waitFor({ state: "detached", timeout: 60_000 })
      .catch(() => undefined);

    const rowAria = await row.getAttribute("aria-description");
    const rowTitle = await row.locator("[title]").first().getAttribute("title");
    assert.equal(rowTitle, worktree, "the sidebar row's hover title is the checkout path");
    assert.equal(rowAria, worktree, "the sidebar row's aria description is the checkout path");
    await row.hover();
    await shot("01-sidebar-row-hover");
    await check("Hovering the sidebar project row names the real worktree checkout path", {
      title: rowTitle,
      ariaDescription: rowAria,
    });

    await sendMessage(page, "Open the checkout path fixture", "Done.");
    const branch = page.locator('[data-location-segment="branch"] [title]');
    await branch.waitFor({ timeout: 60_000 });
    const branchTitle = await branch.getAttribute("title");
    const branchAria = await branch.getAttribute("aria-description");
    assert.match(String(branchTitle), /feature\/login/u, String(branchTitle));
    assert.ok(String(branchTitle).includes(worktree), `branch badge title: ${branchTitle}`);
    assert.equal(branchAria, branchTitle, "the branch badge aria description matches its title");
    await branch.hover();
    await shot("02-branch-badge-hover");
    await check("Hovering the header branch badge names the branch and the real checkout path", {
      title: branchTitle,
    });

    const workspaceSegment = page.locator('[data-location-segment="workspace"] [title]');
    const workspaceSegmentTitle = await workspaceSegment.getAttribute("title");
    assert.equal(workspaceSegmentTitle, worktree, "the workspace segment names the checkout path");
    await check("Hovering the header workspace segment names the real worktree checkout path", {
      title: workspaceSegmentTitle,
    });

    const workspaceSelector = page.getByTestId("workspace-path");
    await workspaceSelector.waitFor({ timeout: 30_000 });
    const selectorTitle = await workspaceSelector.getAttribute("title");
    const selectorAria = await workspaceSelector.getAttribute("aria-label");
    assert.ok(String(selectorTitle).includes(worktree), `workspace selector title: ${selectorTitle}`);
    assert.ok(String(selectorAria).includes(worktree), `workspace selector aria-label: ${selectorAria}`);
    await workspaceSelector.hover();
    await shot("03-workspace-selector-hover");
    await check("Hovering the header workspace selector names the real worktree checkout path", {
      title: selectorTitle,
      ariaLabel: selectorAria,
    });

    const worktreeToggle = page.getByTestId("location-worktree-toggle");
    await worktreeToggle.waitFor({ timeout: 30_000 });
    const worktreeTitle = await worktreeToggle.getAttribute("title");
    assert.ok(String(worktreeTitle).includes(worktree), `worktree segment title: ${worktreeTitle}`);
    await worktreeToggle.hover();
    await shot("04-worktree-segment-hover");
    await check("Hovering the header worktree segment names the real checkout path", {
      title: worktreeTitle,
    });
  },
});

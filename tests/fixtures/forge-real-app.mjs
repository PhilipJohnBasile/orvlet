// Real desktop acceptance for forge flows (rows 1411, 1380, 1407, 1408): a disposable local Git
// repository per forge, fake `gh`/`glab` executables on PATH (loopback, no network), isolated HOME.
// Scope: local workspaces only. Live GitHub/GitLab and SSH hosts are not exercised.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, chmod, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, root, startScriptedModel } from "./desktop-session.mjs";

const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-forge-")));
const report = { base, checks: [], passed: false };
function makeRepo(name, remote) {
  const repo = join(base, name);
  execFileSync("mkdir", ["-p", repo]);
  const g = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.test");
  g("config", "user.name", "Tester");
  return { repo, g, remote };
}
const gh = makeRepo("widgets", "https://github.com/acme/widgets.git");
const gl = makeRepo("gadgets", "https://gitlab.example.test/team/gadgets.git");
for (const r of [gh, gl]) {
  await writeFile(join(r.repo, "a.txt"), "one\n");
  r.g("add", "a.txt");
  r.g("commit", "-qm", "init");
  r.g("remote", "add", "origin", r.remote);
}
const bin = join(base, "bin");
await mkdir(bin);
const ISSUE = { number: 12, title: "Crash when saving", state: "open", body: "Steps: open the app and save.", updated_at: "2026-10-01T10:00:00Z", user: { login: "octo" } };
await writeFile(join(base, "issue.json"), JSON.stringify(ISSUE));
await writeFile(join(base, "issues.json"), JSON.stringify([ISSUE]));
await writeFile(
  join(bin, "gh"),
  `#!/bin/sh
echo "$*" >> "${base}/gh.log"
case "$1" in
  --version) echo "gh version 2.50.0 (fake)";;
  auth) echo "Logged in (fake)";;
  api)
    case "$*" in
      *"repos/acme/widgets/issues/12"*) cat "${base}/issue.json";;
      *"repos/acme/widgets/issues"*) cat "${base}/issues.json";;
      *) echo '[]';;
    esac;;
  *) echo "unexpected: $*" >&2; exit 2;;
esac
`,
);
await chmod(join(bin, "gh"), 0o755);
// GitLab: an MR head commit on a side branch, and a feature branch the task row checks.
gl.g("switch", "-q", "-c", "mr-head");
await writeFile(join(gl.repo, "change.txt"), "merge request content\n");
gl.g("add", "change.txt");
gl.g("commit", "-qm", "merge request head");
const mrHead = gl.g("rev-parse", "HEAD").trim();
gl.g("switch", "-q", "main");
const MR_URL = "https://gitlab.example.test/team/gadgets/-/merge_requests/42";
const MR = { iid: 42, title: "Fix task startup", description: "Review this change.", state: "opened", draft: false, web_url: MR_URL, source_branch: "main", target_branch: "release", author: { username: "alice" }, updated_at: "2026-10-01T10:00:00Z", sha: mrHead };
await writeFile(join(base, "mr.json"), JSON.stringify(MR));
await writeFile(join(base, "mr-list.json"), JSON.stringify([MR]));
const GL_ISSUE = { iid: 7, title: "GitLab login loop", state: "opened", description: "Repro: sign in twice.", updated_at: "2026-10-01T10:00:00Z" };
await writeFile(join(base, "gl-issue.json"), JSON.stringify(GL_ISSUE));
await writeFile(join(base, "gl-issues.json"), JSON.stringify([GL_ISSUE]));
await writeFile(
  join(bin, "glab"),
  `#!/bin/sh
echo "$*" >> "${base}/glab.log"
case "$1 $2" in
  "--version "*|"version "*) echo "glab 1.40.0 (fake)";;
  "mr list") cat "${base}/mr-list.json";;
  "mr view") cat "${base}/mr.json";;
  "mr checkout")
    branch=""
    while [ "$#" -gt 0 ]; do if [ "$1" = "--branch" ]; then branch="$2"; shift 2; else shift; fi; done
    git checkout -q -b "$branch" ${mrHead} || exit 1;;
  "api "*)
    case "$*" in
      *"issues/7"*) cat "${base}/gl-issue.json";;
      *"issues"*) cat "${base}/gl-issues.json";;
      *) echo '[]';;
    esac;;
  *) echo "unexpected: $*" >&2; exit 2;;
esac
`,
);
await chmod(join(bin, "glab"), 0o755);
const model = await startScriptedModel(() => undefined);
let s = await launchDesktop({ modelPort: model.port, extraPathDir: bin, workspaces: [gh.repo], name: "forge" });
let { page } = s;
try {
  // Start a task so the Review (Git) pane is available.
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("hello");
  await page.keyboard.press("Enter");
  await delay(4000);
  await page.getByTestId("side-pane-toggle").click();
  // The empty side pane labels the Review launcher "Changes"; if that launcher is not shown,
  // the toolbar's Project tools menu carries the same toggle.
  const reviewItem = page.locator('[data-side-pane-open-tab-item="review"]').filter({ visible: true }).first();
  if (await reviewItem.isVisible().catch(() => false)) await reviewItem.click({ timeout: 30_000 });
  else if (await page.getByText("Review", { exact: true }).first().isVisible().catch(() => false)) {
    await page.getByText("Review", { exact: true }).first().click();
  } else {
    // Changes is a direct card in the side pane's Tools landing (specs/editor-workspace.md).
    if (!(await page.locator('[data-side-pane-open-tab-item="review"]').isVisible().catch(() => false))) {
      await page.getByTestId("side-pane-toggle").first().click({ timeout: 30_000 });
    }
    await page.locator('[data-side-pane-open-tab-item="review"]').click({ timeout: 30_000 });
  }
  await page.getByRole("button", { name: "Issue task" }).click();
  await page.getByTestId("issue-task-dialog").waitFor();
  await page.getByRole("button", { name: "Read repository" }).click();
  await page.getByText("acme/widgets").first().waitFor();
  await page.getByRole("button", { name: "Load issues" }).click();
  await page.screenshot({ path: join(base, "issue-1.png") });
  report.step = "repository read";
  await page.getByRole("button", { name: /Crash when saving/u }).first().click();
  await page.getByText("Untrusted issue content").waitFor();
  assert.match(await page.getByTestId("issue-task-dialog").innerText(), /Steps: open the app and save\./u);
  report.checks.push("1411: Issue task read the fake GitHub repository, listed the open issue and showed its untrusted-content review");
  await page.screenshot({ path: join(base, "issue-2.png") });
  const branch = page.locator("#issue-branch");
  if (!(await branch.inputValue()).trim()) await branch.fill("issue-12");
  await page.locator("#issue-instruction").fill("Fix the crash described in the issue.");
  await page.getByRole("button", { name: "Create worktree and start task" }).click();
  let worktrees = "";
  for (let i = 0; i < 90 && !/issue-12/u.test(worktrees); i++) {
    await delay(500);
    worktrees = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: gh.repo, encoding: "utf8" });
  }
  await page.getByTestId("composer-workspace-trigger").getByText("widgets · orvlet/issue-12").waitFor({ timeout: 30_000 });
  for (let i = 0; i < 60 && !model.requests.some((r) => r.offersTools && r.text.includes("untrusted_issue")); i++) await delay(500);
  const turn = model.requests.find((r) => r.offersTools && r.text.includes("untrusted_issue"));
  assert.ok(turn, "the new task's first turn reached the model");
  assert.match(turn.text, /Fix the crash described in the issue\./u);
  assert.match(turn.text, /Steps: open the app and save\./u);
  report.checks.push("1411: the new task opened under the worktree in the sidebar and its first turn carried the user's instruction plus the issue wrapped as untrusted reference data");
  report.worktrees = worktrees;
  assert.match(worktrees, /issue-12|branch refs\/heads\/[^\n]*12/u, "a managed worktree on the issue branch exists");
  assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: gh.repo, encoding: "utf8" }), "", "the original checkout is untouched");
  report.checks.push("1411: Create worktree and start task made a managed worktree on a new branch and kept the original checkout clean");
  await delay(3000);
  await page.screenshot({ path: join(base, "issue-3.png") });
  if (await page.getByTestId("issue-task-dialog").count()) await page.getByRole("button", { name: "Close" }).last().click().catch(() => {});
  await delay(1000);
  report.bodyAfter = (await page.locator("body").innerText()).slice(0, 1500);
  await page.screenshot({ path: join(base, "issue-4.png") });

  // ---- GitLab (rows 1380 and 1411 GitLab path) in the second project.
  report.step = "gitlab project";
  // The workspace picker lists only opened projects; the second project gets its own launch of the
  // same frozen candidate (one Electron at a time) instead of the native Open folder panel.
  await s.close();
  s = await launchDesktop({ modelPort: model.port, extraPathDir: bin, workspaces: [gl.repo], name: "forge-gitlab" });
  page = s.page;
  await page.getByTestId("composer-workspace-trigger").getByText(/gadgets/u).waitFor();
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("hello gitlab");
  await page.keyboard.press("Enter");
  await delay(4000);
  report.step = "gitlab mr check";
  // A user points at the task row (which reveals the row actions) and clicks the MR check there.
  const row = page.locator("li[data-testid^='task-item']").filter({ hasText: "Fixture title" }).first();
  await row.hover();
  const visibleCheck = row.locator("[data-testid='gitlab-mr-check']:visible").first();
  await visibleCheck.waitFor({ timeout: 10_000 });
  await visibleCheck.click();
  let labels = [];
  for (let i = 0; i < 40; i++) {
    labels = await page.locator("[data-testid='gitlab-mr-badge'] [aria-label]").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
    if (labels.some((l) => /!42/u.test(l))) break;
    await delay(500);
  }
  report.mrLabels = labels;
  assert.ok(labels.some((l) => /GitLab merge request !42: open; main into release/u.test(l)), `MR status shown: ${labels}`);
  assert.match(await readFile(join(base, "glab.log"), "utf8"), /mr list --all --source-branch main/u);
  report.checks.push("1380: hovering the task row and clicking its Check GitLab MR action ran glab mr list for the branch and showed !42 open, main into release (fixed: the action was hidden on hover/focus)");
  await page.screenshot({ path: join(base, "gl-1.png") });

  report.step = "gitlab mr checkout";
  await page.keyboard.press("Meta+K");
  await delay(500);
  await page.keyboard.type("Check out pull request");
  await delay(500);
  await page.keyboard.press("Enter");
  await page.getByTestId("checkout-pr-dialog").waitFor();
  await page.getByTestId("checkout-pr-reference").fill(MR_URL);
  await page.getByTestId("checkout-pr-submit").click();
  let glWorktrees = "";
  for (let i = 0; i < 90 && !glWorktrees.includes(mrHead); i++) {
    await delay(500);
    glWorktrees = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: gl.repo, encoding: "utf8" });
  }
  report.glWorktrees = glWorktrees;
  assert.ok(glWorktrees.includes(mrHead), "a managed worktree at the MR head exists");
  assert.equal(gl.g("rev-parse", "--abbrev-ref", "HEAD").trim(), "main", "the original checkout stays on main");
  await delay(2500);
  await page.screenshot({ path: join(base, "gl-2.png") });
  const glBody = await page.locator("body").innerText();
  report.mrDraftVisible = /Fix task startup/u.test(glBody);
  assert.ok(report.mrDraftVisible, "the new task shows the MR draft");
  report.checks.push("1380: Check out pull request with a GitLab MR URL ran glab mr view and glab mr checkout into a new managed worktree at the MR head, kept the original checkout, and opened a task with the MR draft");
  const glabLog = await readFile(join(base, "glab.log"), "utf8");
  report.glabLog = glabLog;
  assert.ok(!/mr (create|update|approve|merge|note)|--method (POST|PUT|PATCH|DELETE)/u.test(glabLog), "no GitLab write");

  // ---- GitHub review (rows 1407 and 1408) in a third project, with a Node-based fake gh.
  report.step = "review project";
  await s.close();
  const rv = makeRepo("reviewed", "https://github.com/acme/widgets.git");
  await mkdir(join(rv.repo, "src"));
  await writeFile(join(rv.repo, "src/example.ts"), "before()\n");
  rv.g("add", ".");
  rv.g("commit", "-qm", "base");
  rv.g("remote", "add", "origin", rv.remote);
  rv.g("switch", "-q", "-c", "feature");
  await writeFile(join(rv.repo, "src/example.ts"), "after()\n");
  rv.g("commit", "-qam", "change");
  const featureHead = rv.g("rev-parse", "HEAD").trim();
  const reviewBin = join(base, "review-bin");
  const reviewData = join(base, "review-data");
  await mkdir(reviewBin);
  await mkdir(reviewData);
  const pr = (number, title, head, baseRef, oid) => ({
    number, title, state: "OPEN", isDraft: false, url: `https://github.com/acme/widgets/pull/${number}`,
    baseRefName: baseRef, headRefName: head, headRefOid: oid, author: { login: "octo" },
    reviewDecision: "REVIEW_REQUIRED", mergeable: "MERGEABLE", updatedAt: "2026-10-01T10:00:00Z",
    baseRefOid: "b".repeat(40), mergeStateStatus: "CLEAN", headRepository: { nameWithOwner: "acme/widgets" },
  });
  await writeFile(join(reviewData, "data.json"), JSON.stringify({
    prs: [pr(7, "Rename example call", "feature", "main", featureHead)],
    inbox: [pr(31, "Base change", "feature-base", "main", "a".repeat(40)), pr(32, "Top change", "feature-top", "feature-base", "c".repeat(40))],
    viewedFiles: [{ path: "src/base.ts", viewerViewedState: "VIEWED" }, { path: "src/next.ts", viewerViewedState: "UNVIEWED" }],
    diffFiles: [{ filename: "src/example.ts", status: "modified", patch: "@@ -1 +1 @@\n-before()\n+after()" }],
  }));
  await writeFile(join(reviewBin, "gh"), `#!/bin/sh\nFAKE_GH_DIR="${reviewData}" exec "${process.execPath}" "${join(root, "tests/fixtures/fake-gh-review.cjs")}" "$@"\n`);
  await chmod(join(reviewBin, "gh"), 0o755);
  s = await launchDesktop({ modelPort: model.port, extraPathDir: reviewBin, workspaces: [rv.repo], name: "forge-review" });
  page = s.page;

  report.step = "review inbox";
  // The branch switcher (and its Git Graph entry) is on the new-task composer of the project.
  await page.getByRole("button", { name: "Switch Git branch" }).first().click();
  await page.getByRole("button", { name: "Git Graph" }).click();
  await page.getByRole("button", { name: "Pull requests", exact: true }).or(page.getByRole("tab", { name: "Pull requests", exact: true })).first().click();
  await page.getByRole("tab", { name: "Review inbox" }).or(page.getByRole("button", { name: "Review inbox" })).first().click();
  await page.getByText("Base change").waitFor();
  await page.getByText("Top change").waitFor();
  report.checks.push("1407: Git Graph, Pull requests, Review inbox listed the review-requested pull requests from gh api graphql");
  await page.getByRole("tab", { name: "Assigned to me" }).or(page.getByRole("button", { name: "Assigned to me" })).first().click();
  await page.getByText("Top change").waitFor({ state: "detached" });
  await page.getByRole("tab", { name: "Authored by me" }).or(page.getByRole("button", { name: "Authored by me" })).first().click();
  await page.getByText("No pull requests for authored by me").waitFor();
  const searches = await readFile(join(reviewData, "searches.log"), "utf8");
  report.searches = searches;
  for (const q of ["review-requested:@me", "assignee:@me", "author:@me"]) assert.ok(searches.includes(q), `inbox filter sent ${q}`);
  assert.match(searches, /repo:acme\/widgets is:pr is:open/u);
  report.checks.push("1407: the three inbox filters sent review-requested:@me, assignee:@me and author:@me for repo acme/widgets and the list followed each answer");
  await page.getByRole("tab", { name: "Review requested" }).or(page.getByRole("button", { name: "Review requested" })).first().click();
  await page.getByText("Base change").waitFor();
  await page.getByRole("button", { name: "Show changed files for pull request #31" }).click();
  const files = page.getByRole("list", { name: "Changed files for pull request #31" });
  await files.getByText("Viewed", { exact: true }).waitFor();
  await files.getByText("Unviewed", { exact: true }).waitFor();
  report.checks.push("1407: Show changed files read viewerViewedState and marked src/base.ts Viewed and src/next.ts Unviewed");
  await page.getByRole("button", { name: "Stacked view" }).click();
  const stack = page.locator("li[data-pull-request-stack='31']");
  await stack.getByText("Stacked from #31").waitFor();
  const order = await stack.locator("li[data-pull-request]").evaluateAll((els) => els.map((e) => e.getAttribute("data-pull-request")));
  assert.deepEqual(order, ["31", "32"], "the stack lists the base PR then the PR built on it");
  report.checks.push("1407: Stacked view grouped #31 then #32 under 'Stacked from #31' (#32's base is #31's head)");
  await page.screenshot({ path: join(base, "inbox.png") });
  await page.keyboard.press("Escape");
  await delay(800);

  report.step = "draft review";
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("hello review");
  await page.keyboard.press("Enter");
  await delay(4000);
  await page.getByTestId("side-pane-toggle").click();
  // The empty side pane labels the Review launcher "Changes"; if that launcher is not shown,
  // the toolbar's Project tools menu carries the same toggle.
  const reviewItemAgain = page.locator('[data-side-pane-open-tab-item="review"]').filter({ visible: true }).first();
  if (await reviewItemAgain.isVisible().catch(() => false)) await reviewItemAgain.click({ timeout: 30_000 });
  else if (await page.getByText("Review", { exact: true }).first().isVisible().catch(() => false)) {
    await page.getByText("Review", { exact: true }).first().click();
  } else {
    // Changes is a direct card in the side pane's Tools landing (specs/editor-workspace.md).
    if (!(await page.locator('[data-side-pane-open-tab-item="review"]').isVisible().catch(() => false))) {
      await page.getByTestId("side-pane-toggle").first().click({ timeout: 30_000 });
    }
    await page.locator('[data-side-pane-open-tab-item="review"]').click({ timeout: 30_000 });
  }
  const prSection = page.getByTestId("git-pane-section-pull-request");
  if ((await prSection.getAttribute("aria-expanded")) === "false") await prSection.click();
  await page.getByTestId("git-pr-review").click();
  const dialog = page.getByTestId("git-pr-review-dialog");
  await dialog.waitFor();
  await dialog.getByText("src/example.ts (modified)").click();
  await page.getByTestId("git-pr-review-add-line-1-right").click();
  await page.locator("#git-pr-inline-comment-draft").fill("Could we keep the old name?");
  await page.getByTestId("git-pr-review-stage-comment").click();
  await page.getByTestId("git-pr-review-drafts").getByText("Could we keep the old name?").waitFor();
  const postsBefore = await readFile(join(reviewData, "posts.log"), "utf8").catch(() => "");
  assert.equal(postsBefore, "", "staging a line comment writes nothing to GitHub");
  report.checks.push("1408: the Review dialog read the PR diff, offered the right-side line, and staged a private line comment with no GitHub write");
  await page.locator("#git-pr-review-body").fill("Two small notes.");
  await page.screenshot({ path: join(base, "review-dialog.png") });
  await page.getByTestId("git-pr-review-submit").click();
  await dialog.waitFor({ state: "detached", timeout: 30_000 });
  const posted = JSON.parse(await readFile(join(reviewData, "review-post.json"), "utf8"));
  report.posted = posted;
  assert.equal(posted.event, "COMMENT");
  assert.equal(posted.commit_id, featureHead);
  assert.equal(posted.body, "Two small notes.");
  assert.deepEqual(posted.comments, [{ path: "src/example.ts", line: 1, side: "RIGHT", body: "Could we keep the old name?" }]);
  assert.equal((await readFile(join(reviewData, "posts.log"), "utf8")).trim().split("\n").length, 1, "exactly one POST");
  report.checks.push("1408: Comment on pull request #7 sent one POST repos/acme/widgets/pulls/7/reviews with event COMMENT, the head commit, the body and the staged line comment");
  report.ghReviewLog = await readFile(join(reviewData, "gh.log"), "utf8");
  const ghLog = await readFile(join(base, "gh.log"), "utf8");
  assert.ok(!/(^| )(issue|pr) (create|edit|comment|close|merge)/mu.test(ghLog), "no write command was issued");
  report.ghLog = ghLog;
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await s.close();
  model.close();
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify(report, null, 1));
}
if (!report.passed) process.exitCode = 1;

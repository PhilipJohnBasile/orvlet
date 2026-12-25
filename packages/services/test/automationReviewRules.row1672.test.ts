// Scheduled pull-request reviews read the repository review rules (specs/change-review.md,
// "Repository review rules"; row 1672 with the row 941 path). A real scratch Git repository with an
// AGENTS.md chain and a real folder trust file: a trusted folder's rules reach the review task's
// context with their ids and sources, an untrusted or undecided folder adds none, a remote project
// is never read locally, and the next review sees an edited AGENTS.md.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { GitHubPullRequest, OrvletAutomation, OrvletAutomationEventState } from "@orvlet/shared";
import { FOLDER_TRUST_VERSION, serializeFolderTrustFile } from "@orvlet/shared/folder-trust";
import { createHostReviewRulesLoader } from "../src/session/automationReviewRules.js";
import { pollPullRequestOpened } from "../src/session/automationPullRequestTrigger.js";

const execFileAsync = promisify(execFile);

async function scratch() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-review-rules-")));
  const repo = join(base, "repo");
  const app = join(repo, "packages", "app");
  await mkdir(app, { recursive: true });
  await execFileAsync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  await writeFile(
    join(repo, "AGENTS.md"),
    "# Project\n\nBuild with pnpm.\n\n## Review rules\n\n- Every public function needs a test.\n- A missing input check is P1.\n",
  );
  await writeFile(join(app, "AGENTS.md"), "# App\n\n## Code review rules\n\n- Never log tokens.\n");
  const trustPath = join(base, "folder-trust.json");
  const trust = async (decision: "trusted" | "untrusted" | null, key = app) =>
    writeFile(
      trustPath,
      serializeFolderTrustFile({
        version: FOLDER_TRUST_VERSION,
        folders: decision ? { [key]: { decision, decidedAt: 1, source: "settings" } } : {},
      }),
    );
  return { base, repo, app, trustPath, trust, cleanup: () => rm(base, { recursive: true, force: true }) };
}

function automation(workspacePath: string, workspaceIdentity?: string): OrvletAutomation {
  return {
    automationId: "automation-1",
    title: "Review",
    cronExpr: "",
    prompt: "Review it.",
    mode: "build",
    workspaceKey: workspaceIdentity ?? workspacePath,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    locationKind: "local",
    recurring: true,
    eventTrigger: { kind: "pull-request-opened", pollSeconds: 60, includeUpdates: false, includeDrafts: false },
    runCount: 0,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "idle",
    dispatchAttempts: 0,
    createdAt: 1,
    updatedAt: 1,
  } as OrvletAutomation;
}

const pullRequest = (number: number): GitHubPullRequest =>
  ({
    number,
    title: `Change ${number}`,
    state: "open",
    isDraft: false,
    url: `https://github.com/acme/widgets/pull/${number}`,
    baseRefName: "main",
    headRefName: `feature-${number}`,
    headSha: "a".repeat(40),
    author: "dev",
  }) as GitHubPullRequest;

async function reviewContext(target: OrvletAutomation, loadReviewRules: ReturnType<typeof createHostReviewRulesLoader>) {
  const fires: string[] = [];
  const trigger = target.eventTrigger as Extract<NonNullable<OrvletAutomation["eventTrigger"]>, { kind: "pull-request-opened" }>;
  const state: OrvletAutomationEventState = { lastSignature: "prs:" };
  await pollPullRequestOpened(target, trigger, state, {
    listPullRequests: async () => ({ ok: true, value: [pullRequest(7)] }),
    now: () => 1,
    setEventState: async () => undefined,
    reportError: async () => undefined,
    fire: async (fire) => {
      fires.push(fire.context);
      return true;
    },
    loadReviewRules,
  });
  assert.equal(fires.length, 1, "one review task");
  return fires[0]!;
}

test("a trusted folder's review rules reach the scheduled review task; the next review sees edits", async () => {
  const fixture = await scratch();
  try {
    await fixture.trust("trusted");
    const loader = createHostReviewRulesLoader({ folderTrustPath: fixture.trustPath });
    const context = await reviewContext(automation(fixture.app), loader);
    assert.match(context, /Triggered by: pull request #7 was opened/u);
    assert.match(context, /Repository review rules \(3 from \.\.\/\.\.\/AGENTS\.md, AGENTS\.md\)/u);
    assert.match(context, /^R1 \(\.\.\/\.\.\/AGENTS\.md\): Every public function needs a test\.$/mu);
    assert.match(context, /^R2 \(\.\.\/\.\.\/AGENTS\.md\): A missing input check is P1\.$/mu);
    assert.match(context, /^R3 \(AGENTS\.md\): Never log tokens\.$/mu);
    assert.doesNotMatch(context, /Build with pnpm/u, "only review-rules sections count");

    await writeFile(join(fixture.app, "AGENTS.md"), "# App\n\n## Review guidelines\n\n- Prefer small functions.\n");
    const edited = await reviewContext(automation(fixture.app), loader);
    assert.match(edited, /^R3 \(AGENTS\.md\): Prefer small functions\.$/mu);
    assert.doesNotMatch(edited, /Never log tokens/u);
  } finally {
    await fixture.cleanup();
  }
});

test("an untrusted or undecided folder adds no rules, and a remote project is not read locally", async () => {
  const fixture = await scratch();
  try {
    const loader = createHostReviewRulesLoader({ folderTrustPath: fixture.trustPath });
    await fixture.trust("untrusted");
    const untrusted = await reviewContext(automation(fixture.app), loader);
    assert.match(untrusted, /Repository review rules: none\. This folder is not trusted/u);
    assert.doesNotMatch(untrusted, /Every public function/u);

    await fixture.trust(null);
    assert.match(await reviewContext(automation(fixture.app), loader), /This folder is not trusted/u);

    await fixture.trust("trusted", "ssh://box/srv/repo");
    const remote = await loader({ workspacePath: fixture.app, workspaceIdentity: "ssh://box/srv/repo" });
    assert.deepEqual(remote, { status: "unavailable", rules: [], sources: [], droppedCount: 0 });

    // Without a loader the context is unchanged (older callers).
    const fires: string[] = [];
    await pollPullRequestOpened(automation(fixture.app), automation(fixture.app).eventTrigger as never, { lastSignature: "prs:" }, {
      listPullRequests: async () => ({ ok: true, value: [pullRequest(8)] }),
      now: () => 1,
      setEventState: async () => undefined,
      reportError: async () => undefined,
      fire: async (fire) => {
        fires.push(fire.context);
        return true;
      },
    });
    assert.doesNotMatch(fires[0]!, /Repository review rules/u);
  } finally {
    await fixture.cleanup();
  }
});

test("a trusted folder without a rules section says so", async () => {
  const fixture = await scratch();
  try {
    await writeFile(join(fixture.repo, "AGENTS.md"), "# Project\n");
    await writeFile(join(fixture.app, "AGENTS.md"), "# App\n");
    await fixture.trust("trusted");
    const context = await reviewContext(automation(fixture.app), createHostReviewRulesLoader({ folderTrustPath: fixture.trustPath }));
    assert.match(context, /Repository review rules: none\. The project's AGENTS\.md files have no review rules section\./u);
  } finally {
    await fixture.cleanup();
  }
});

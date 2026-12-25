// Row 1752 (specs/pull-request-watch.md, "Fix in Checks"): the draft holds the failing check names,
// what each check reported and the failed-run logs; passing checks are left out and nothing is sent.
import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubCheck } from "@orvlet/shared";
import { buildFixChecksDraft, formatFixChecksDraft } from "../src/git/fixChecksDraft.js";
import { createGitService } from "../src/git/gitService.js";
import type { GitHubService } from "../src/git/githubService.js";

const check = (overrides: Partial<GitHubCheck>): GitHubCheck => ({
  name: "build",
  workflow: null,
  state: "pass",
  link: null,
  startedAt: null,
  completedAt: null,
  description: null,
  ...overrides,
});

const CHECKS: GitHubCheck[] = [
  check({ name: "lint", workflow: "CI", state: "pass", link: "https://github.com/o/r/actions/runs/11/job/1" }),
  check({ name: "unit", workflow: "CI", state: "fail", description: "3 tests failed", link: "https://github.com/o/r/actions/runs/22/job/2" }),
  check({ name: "e2e", workflow: "CI", state: "fail", link: "https://github.com/o/r/actions/runs/22/job/3" }),
  check({ name: "license/cla", state: "fail", description: "CLA not signed", link: "https://cla.example.invalid/x" }),
];

test("row 1752: the draft lists only failing checks with their reported output and the failed-run log", async () => {
  const runLogs: string[] = [];
  const result = await buildFixChecksDraft(
    {
      getChecks: async (request) => {
        assert.equal(request.number, 42);
        return { ok: true, value: CHECKS };
      },
      getFailedRunLog: async (request) => {
        runLogs.push(request.runId);
        return { ok: true, value: "\u001b[31mFAIL\u001b[0m test/parser.test.ts > parses empty input\nExpected 1, got 0" };
      },
    },
    { workspacePath: "/projects/r", number: 42 },
  );
  assert.ok(result.ok);
  // Run 22 holds both failing Actions checks; its log is read once. The CLA check has no Actions run.
  assert.deepEqual(runLogs, ["22"]);
  assert.deepEqual(result.value.failingChecks, ["CI / unit", "CI / e2e", "license/cla"]);
  assert.equal(result.value.logRuns, 1);
  const text = result.value.text;
  assert.match(text, /^Fix the failing checks on pull request #42\./);
  assert.match(text, /- CI \/ unit: 3 tests failed \(https:\/\/github\.com\/o\/r\/actions\/runs\/22\/job\/2\)/);
  assert.match(text, /- license\/cla: CLA not signed/);
  assert.doesNotMatch(text, /lint/);
  assert.match(text, /Failed log output for run 22:\n```\nFAIL test\/parser\.test\.ts > parses empty input\nExpected 1, got 0\n```/);
  assert.equal(text.includes("\u001b"), false, "ANSI codes are stripped");
});

test("row 1752: an unavailable log is named, and no failing check is an error", async () => {
  const unavailable = await buildFixChecksDraft(
    {
      getChecks: async () => ({ ok: true, value: CHECKS }),
      getFailedRunLog: async () => ({ ok: false, error: { code: "gh-not-installed", message: "GitHub CLI is not installed" } }),
    },
    { workspacePath: "/projects/r", number: 7 },
  );
  assert.ok(unavailable.ok);
  assert.equal(unavailable.value.logRuns, 0);
  assert.match(unavailable.value.text, /Log for run 22 is not available: GitHub CLI is not installed\./);

  const green = await buildFixChecksDraft(
    {
      getChecks: async () => ({ ok: true, value: [check({ state: "pass" })] }),
      getFailedRunLog: async () => assert.fail("no log is read without a failing check"),
    },
    { workspacePath: "/projects/r", number: 7 },
  );
  assert.equal(green.ok, false);
  const failedRead = await buildFixChecksDraft(
    {
      getChecks: async () => ({ ok: false, error: { code: "auth", message: "Sign in to GitHub CLI" } }),
      getFailedRunLog: async () => assert.fail("not reached"),
    },
    { workspacePath: "/projects/r", number: 7 },
  );
  assert.deepEqual(failedRead, { ok: false, error: { code: "auth", message: "Sign in to GitHub CLI" } });
  assert.match(formatFixChecksDraft(1, [check({ name: "x", state: "fail" })], []), /No failed-run log is available/);
});

test("row 1752: the Git service exposes the draft through its GitHub service", async () => {
  const github = {
    getChecks: async () => ({ ok: true, value: CHECKS }),
    getFailedRunLog: async () => ({ ok: true, value: "boom" }),
  } as unknown as GitHubService;
  const service = createGitService({ githubService: github });
  try {
    const result = await service.getFailingChecksDraft({ workspacePath: "/projects/r", number: 3 });
    assert.ok(result.ok);
    assert.match(result.value.text, /Failed log output for run 22:\n```\nboom\n```/);
  } finally {
    service.disposeAll();
  }
});

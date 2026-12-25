#!/usr/bin/env node
// Row 2970: run the graph memory benchmarks and record the results. The live pull request suite reads one real pull
// request through the GitHub CLI (`gh pr view --json`, read-only, the CLI's own login); when gh is not logged in it
// falls back to the public GitHub REST API for a public pull request and records which source ran.
// Usage: node --import tsx scripts/run-graph-memory-evals.mjs <out.json> [--repo OWNER/REPO --pr N]
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { contextEfficiencySuite, livePullRequestSuite, regressionSuite, soulEvaluationSuite, storageScaleSuite } from "../packages/shared/src/graph-memory-evals.ts";

const args = process.argv.slice(2);
const out = args[0];
if (!out) throw new Error("usage: run-graph-memory-evals.mjs <out.json> [--repo OWNER/REPO --pr N]");
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

async function publicPullRequest(repo, number) {
  const get = async (path) => {
    const response = await fetch(`https://api.github.com${path}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "Orvlet-graph-memory-evals" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`GitHub ${path}: HTTP ${response.status}`);
    return await response.json();
  };
  const pr = await get(`/repos/${repo}/pulls/${number}`);
  const [checks, statuses, reviews] = await Promise.all([
    get(`/repos/${repo}/commits/${pr.head.sha}/check-runs?per_page=100`).catch(() => ({ check_runs: [] })),
    get(`/repos/${repo}/commits/${pr.head.sha}/status`).catch(() => ({ statuses: [] })),
    get(`/repos/${repo}/pulls/${number}/reviews?per_page=100`).catch(() => []),
  ]);
  return {
    number, title: pr.title, headRefOid: pr.head.sha, state: pr.state.toUpperCase(),
    mergeStateStatus: pr.mergeable_state?.toUpperCase(),
    statusCheckRollup: [
      ...(checks.check_runs ?? []).map((run) => ({ name: run.name, workflowName: run.name, status: run.status?.toUpperCase(), conclusion: run.conclusion?.toUpperCase() ?? undefined, detailsUrl: run.html_url })),
      ...(statuses.statuses ?? []).map((status) => ({ name: status.context, workflowName: status.context, status: "COMPLETED", conclusion: status.state?.toUpperCase(), detailsUrl: status.target_url })),
    ],
    reviewDecision: reviews.some((review) => review.state === "APPROVED") ? "APPROVED" : null,
  };
}

const suites = [regressionSuite(), storageScaleSuite(1500), contextEfficiencySuite(0.9), soulEvaluationSuite()];
const repo = flag("--repo");
const pr = flag("--pr");
let liveSource = null;
if (repo && pr) {
  let snapshot = null;
  try {
    snapshot = JSON.parse(execFileSync("gh", ["pr", "view", pr, "--repo", repo, "--json", "number,title,headRefOid,state,mergeStateStatus,statusCheckRollup,reviewDecision"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
    liveSource = "gh";
  } catch {
    snapshot = await publicPullRequest(repo, Number(pr));
    liveSource = "public-rest";
  }
  suites.push(livePullRequestSuite(repo, snapshot, "0".repeat(40)));
}
const report = {
  when: new Date().toISOString(), node: process.version, passed: suites.every((s) => s.passed),
  skipped: repo && pr ? [] : ["live_pull_request (pass --repo OWNER/REPO --pr N)"],
  livePullRequestSource: liveSource, suites,
};
await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ passed: report.passed, skipped: report.skipped, liveSource, suites: suites.map((s) => ({ suite: s.suite, passed: s.passed, ...s.numbers })) }, null, 1));
process.exitCode = report.passed ? 0 : 1;

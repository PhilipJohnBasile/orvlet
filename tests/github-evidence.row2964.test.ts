// specs/github-evidence.md: payloads become verified evidence bound to the head revision; truncated reads never clear readiness.
import assert from "node:assert/strict";
import test from "node:test";
import { GraphMemory } from "../packages/shared/src/graph-memory.ts";
import { ingestPullRequest, type PullRequestRead } from "../packages/shared/src/github-evidence.ts";
import { readinessReport } from "../packages/shared/src/revision-readiness.ts";

const HEAD = "b".repeat(40);
const OLD = "a".repeat(40);
const ok = <T>(items: T[]) => ({ items, complete: true });
function read(overrides: Partial<PullRequestRead> = {}): PullRequestRead {
  return {
    repository: "orvlet/demo",
    pr: { number: 7, title: "Add nesting", state: "open", head: { sha: HEAD, ref: "feature" }, base: { sha: OLD }, html_url: "https://github.com/orvlet/demo/pull/7", requested_reviewers: [] },
    comments: ok([{ id: 1, user: { login: "dev" }, html_url: "https://github.com/c/1" }]),
    reviews: ok([{ id: 2, user: { login: "rev" }, state: "APPROVED", commit_id: HEAD }]),
    runs: ok([{ id: 100, name: "CI", status: "completed", conclusion: "success", head_sha: HEAD, event: "pull_request" }]),
    jobs: { "100": ok([{ id: 1000, name: "test", status: "completed", conclusion: "success" }]) },
    ...overrides,
  };
}

test("a complete read of a green head makes the pull request ready, with everything verified and bound to the head", () => {
  const graph = new GraphMemory();
  const result = ingestPullRequest(graph, read());
  assert.equal(result.complete, true);
  assert.deepEqual(result.counts, { comments: 1, reviews: 1, runs: 1, jobs: 1 });
  assert.equal(graph.getNode(result.prId)?.verified, true);
  assert.equal(graph.getNode(result.prId)?.sourceSha, HEAD);
  const report = readinessReport(graph, result.prId, HEAD);
  assert.equal(report.ready, true, report.reasons.join("; "));
  assert.equal(readinessReport(graph, result.prId, OLD).ready, false, "the same evidence never authorizes another revision");
});

test("a truncated endpoint, an unread jobs list, a failed run and changes requested each keep it closed", () => {
  const cases: [string, Partial<PullRequestRead>, RegExp][] = [
    ["comments truncated", { comments: { items: [], complete: false, reason: "page_limit" } }, /no complete verified ingestion receipt/u],
    ["jobs not read", { jobs: {} }, /no complete verified ingestion receipt/u],
    ["failed run", { runs: ok([{ id: 100, name: "CI", status: "completed", conclusion: "failure", head_sha: HEAD }]), jobs: { "100": ok([]) } }, /no verified successful run|blocked by failure:/u],
    ["changes requested", { reviews: ok([{ id: 2, user: { login: "rev" }, state: "CHANGES_REQUESTED", commit_id: HEAD }]) }, /blocked by review:/u],
    ["run still going", { runs: ok([{ id: 100, name: "CI", status: "in_progress", conclusion: null, head_sha: HEAD }]), jobs: { "100": ok([]) } }, /blocked by awaiting:/u],
  ];
  for (const [name, overrides, expected] of cases) {
    const graph = new GraphMemory();
    const result = ingestPullRequest(graph, read(overrides));
    const report = readinessReport(graph, result.prId, HEAD);
    assert.equal(report.ready, false, name);
    assert.match(report.reasons.join("; "), expected, name);
  }
});

test("a green run of an older head is stale evidence and does not validate the current head; an old review does not block it", () => {
  const graph = new GraphMemory();
  const result = ingestPullRequest(graph, read({
    runs: ok([{ id: 99, name: "CI", status: "completed", conclusion: "success", head_sha: OLD }]), jobs: { "99": ok([]) },
    reviews: ok([{ id: 2, user: { login: "rev" }, state: "CHANGES_REQUESTED", commit_id: OLD }]),
  }));
  const report = readinessReport(graph, result.prId, HEAD);
  assert.equal(report.ready, false);
  assert.match(report.reasons.join("; "), /no verified successful run for this exact revision/u);
  assert.match(report.reasons.join("; "), /another revision/u);
  assert.equal(report.blockers.length, 0, "an old review is not a current blocker");
});

test("requested reviewers await, and re-ingesting after a new push replaces old blockers", () => {
  const graph = new GraphMemory();
  const first = ingestPullRequest(graph, read({ pr: { ...read().pr, requested_reviewers: [{ login: "alice" }] } }));
  assert.match(readinessReport(graph, first.prId, HEAD).reasons.join("; "), /blocked by person:github:alice/u);
  const second = ingestPullRequest(graph, read());
  assert.equal(readinessReport(graph, second.prId, HEAD).ready, true, "the earlier wait is cleared by the fresh read");
  assert.throws(() => ingestPullRequest(graph, read({ repository: "bad" })), /not an owner\/repo/u);
  assert.throws(() => ingestPullRequest(graph, read({ pr: { ...read().pr, head: { sha: "xyz" } } })), /no valid head sha/u);
});

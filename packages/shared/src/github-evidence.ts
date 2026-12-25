/**
 * GitHub and CI evidence ingestion (row 2964, specs/github-evidence.md). Turns the payloads a read of one pull request
 * returned (the PR, its comments, reviews, commits' workflow runs and their jobs) into verified graph evidence bound to the
 * exact head revision, and records an ingestion receipt that says whether every endpoint was read completely. GitHub is
 * the source of the objects' existence and metadata: a comment is verified as a source object, not its statements. The
 * receipt is what `readinessReport` (`specs/revision-readiness.md`) needs, so a truncated read can never clear a gate.
 * Ported by design from an earlier project's `github_ingest.py` (MIT, owner-authored); the code is
 * Orvlet's. Pure over `GraphMemory`: fetching is the caller's (`scripts/brain-mcp/github-fetch.ts`).
 */
import { GraphMemory, type GraphNode } from "./graph-memory.js";
import { recordIngestionReceipt } from "./revision-readiness.js";

export interface EndpointRead<T> { items: readonly T[]; complete: boolean; reason?: string }
export interface GitHubPrPayload {
  number: number;
  title: string;
  state: string;
  draft?: boolean;
  html_url?: string;
  updated_at?: string;
  head: { sha: string; ref?: string };
  base?: { sha?: string };
  requested_reviewers?: readonly { login?: string; html_url?: string }[];
}
export interface GitHubComment { id: number; user?: { login?: string } | null; html_url?: string; body?: string; created_at?: string }
export interface GitHubReview { id: number; user?: { login?: string } | null; state?: string; html_url?: string; commit_id?: string; submitted_at?: string }
export interface GitHubJob { id: number; name: string; status?: string; conclusion?: string | null; html_url?: string }
export interface GitHubRun { id: number; name?: string; status?: string; conclusion?: string | null; head_sha: string; html_url?: string; event?: string }
export interface PullRequestRead {
  repository: string;
  pr: GitHubPrPayload;
  comments: EndpointRead<GitHubComment>;
  reviews: EndpointRead<GitHubReview>;
  runs: EndpointRead<GitHubRun>;
  /** Jobs per workflow run id. A run whose jobs were not read has no entry. */
  jobs: Readonly<Record<string, EndpointRead<GitHubJob>>>;
}

const SHA = /^[0-9a-f]{40,64}$/u;
const system = (sourceSha: string | undefined, source: string | undefined) => ({ writer: "system" as const, verified: true, ...(source ? { source } : {}), ...(sourceSha ? { sourceSha } : {}) });
const isSuccess = (conclusion: string | null | undefined) => conclusion === "success";

export interface IngestResult { prId: string; headSha: string; complete: boolean; receiptId: string; counts: { comments: number; reviews: number; runs: number; jobs: number }; endpoints: Record<string, { complete: boolean; reason?: string }> }

/** Writes the read into the graph as verified evidence at the head revision and records the ingestion receipt. */
export function ingestPullRequest(graph: GraphMemory, read: PullRequestRead): IngestResult {
  const { repository, pr } = read;
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repository)) throw new Error(`not an owner/repo: ${repository}`);
  const headSha = String(pr.head?.sha ?? "").toLowerCase();
  if (!SHA.test(headSha)) throw new Error("the pull request payload has no valid head sha");
  const prId = `pr:${repository}#${pr.number}`;
  const repoId = `repo:${repository}`;
  const source = pr.html_url ?? `https://github.com/${repository}/pull/${pr.number}`;
  const meta = system(headSha, source);
  graph.upsertNode(repoId, "Repository", repository, {}, { writer: "system", verified: true, source: `https://github.com/${repository}` });
  graph.upsertNode(prId, "PullRequest", `${repository}#${pr.number}: ${pr.title}`, {
    number: pr.number, state: pr.state, draft: pr.draft ?? false, head_ref: pr.head.ref ?? null, head_sha: headSha, base_sha: pr.base?.sha ?? null, updated_at: pr.updated_at ?? null,
  }, meta);
  graph.addEdge(repoId, "CONTAINS", prId, {}, meta);
  graph.deleteEdges(prId, ["BLOCKED_BY", "AWAITING", "VALIDATED_BY", "INGESTED_WITH"]);

  for (const comment of read.comments.items) {
    const id = `comment:${repository}#${pr.number}:${comment.id}`;
    graph.upsertNode(id, "ReviewThread", `Comment by ${comment.user?.login ?? "unknown"}`, { kind: "issue_comment", author: comment.user?.login ?? null, created_at: comment.created_at ?? null }, system(headSha, comment.html_url));
    graph.addEdge(prId, "HAS_COMMENT", id, {}, meta);
  }
  for (const review of read.reviews.items) {
    const id = `review:${repository}#${pr.number}:${review.id}`;
    const commitId = (review.commit_id ?? "").toLowerCase();
    graph.upsertNode(id, "ReviewThread", `${review.state ?? "REVIEWED"} by ${review.user?.login ?? "unknown"}`, { kind: "review", state: review.state ?? null, author: review.user?.login ?? null, commit_id: commitId || null }, system(commitId || headSha, review.html_url));
    graph.addEdge(prId, "HAS_REVIEW", id, {}, meta);
    // A review that asked for changes at the current head blocks it; one for an older commit is stale context only.
    if (review.state === "CHANGES_REQUESTED" && commitId === headSha) graph.addEdge(prId, "BLOCKED_BY", id, { reason: "changes_requested" }, meta);
  }
  let jobCount = 0;
  for (const run of read.runs.items) {
    const runSha = run.head_sha.toLowerCase();
    const id = `run:${repository}:${run.id}`;
    const done = run.status === "completed";
    graph.upsertNode(id, "WorkflowRun", run.name ?? `run ${run.id}`, { status: run.status ?? null, conclusion: run.conclusion ?? null, event: run.event ?? null, run_id: run.id }, system(runSha, run.html_url));
    // Only a successful run of exactly the head revision validates it; an older head's run stays attached as stale evidence.
    if (done && isSuccess(run.conclusion) && runSha === headSha) graph.addEdge(prId, "VALIDATED_BY", id, {}, system(headSha, run.html_url));
    else graph.addEdge(prId, "HAS_RUN", id, {}, system(runSha, run.html_url));
    if (done && !isSuccess(run.conclusion) && runSha === headSha) {
      const failureId = `failure:${repository}:${run.id}`;
      graph.upsertNode(failureId, "Failure", `${run.name ?? "run"} ${run.conclusion ?? "did not finish"}`, { run_id: run.id, conclusion: run.conclusion ?? null }, system(headSha, run.html_url));
      graph.addEdge(prId, "BLOCKED_BY", failureId, { reason: "failed_run" }, meta);
    } else if (!done && runSha === headSha) {
      const waitId = `awaiting:${repository}:${run.id}`;
      graph.upsertNode(waitId, "Failure", `${run.name ?? "run"} is ${run.status ?? "pending"}`, { run_id: run.id, status: run.status ?? null }, system(headSha, run.html_url));
      graph.addEdge(prId, "AWAITING", waitId, { reason: "run_not_finished" }, meta);
    }
    for (const job of read.jobs[String(run.id)]?.items ?? []) {
      const jobId = `job:${repository}:${job.id}`;
      graph.upsertNode(jobId, "WorkflowJob", job.name, { status: job.status ?? null, conclusion: job.conclusion ?? null }, system(runSha, job.html_url));
      graph.addEdge(id, "HAS_JOB", jobId, {}, system(runSha, job.html_url));
      jobCount += 1;
    }
  }
  for (const reviewer of pr.requested_reviewers ?? []) {
    if (!reviewer.login) continue;
    const personId = `person:github:${reviewer.login}`;
    graph.upsertNode(personId, "Person", reviewer.login, {}, { writer: "system", verified: true, ...(reviewer.html_url ? { source: reviewer.html_url } : {}) });
    graph.addEdge(prId, "AWAITING", personId, { reason: "requested_review" }, meta);
  }

  const endpoints: IngestResult["endpoints"] = {
    comments: { complete: read.comments.complete, ...(read.comments.reason ? { reason: read.comments.reason } : {}) },
    reviews: { complete: read.reviews.complete, ...(read.reviews.reason ? { reason: read.reviews.reason } : {}) },
    runs: { complete: read.runs.complete, ...(read.runs.reason ? { reason: read.runs.reason } : {}) },
  };
  for (const run of read.runs.items) {
    const jobs = read.jobs[String(run.id)];
    endpoints[`jobs:${run.id}`] = jobs ? { complete: jobs.complete, ...(jobs.reason ? { reason: jobs.reason } : {}) } : { complete: false, reason: "jobs_not_read" };
  }
  const complete = Object.values(endpoints).every((endpoint) => endpoint.complete);
  const receipt: GraphNode = recordIngestionReceipt(graph, prId, headSha, { complete, endpoints });
  return { prId, headSha, complete, receiptId: receipt.id, counts: { comments: read.comments.items.length, reviews: read.reviews.items.length, runs: read.runs.items.length, jobs: jobCount }, endpoints };
}

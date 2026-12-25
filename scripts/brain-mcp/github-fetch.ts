// Reads one pull request through the `gh` CLI (the user's own login, read-only GET calls only) into the payload shape
// `ingestPullRequest` takes (specs/github-evidence.md). Every list is capped and says so when it was cut: a cut list makes the
// ingestion receipt incomplete, so a truncated read can never clear a readiness gate. No credentials are read or stored here.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { EndpointRead, GitHubComment, GitHubJob, GitHubPrPayload, GitHubReview, GitHubRun, PullRequestRead } from "@orvlet/shared/github-evidence";

const run = promisify(execFile);
export const PAGE_SIZE = 100;
export const MAX_PAGES = 5;
export const MAX_RUNS_WITH_JOBS = 20;

type Gh = (path: string) => Promise<unknown>;
const ghBin = () => process.env.ORVLET_GH_BIN?.trim() || "gh";

/** One read-only GET; never a method other than GET, never a shell. */
export const ghGet: Gh = async (path) => {
  if (!/^[\w./?=&%-]+$/u.test(path) || path.startsWith("/") || path.includes("..")) throw new Error(`refusing an unusual GitHub path: ${path}`);
  const { stdout } = await run(ghBin(), ["api", "--method", "GET", "-H", "Accept: application/vnd.github+json", path], { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 });
  return JSON.parse(stdout) as unknown;
};

async function readList<T>(get: Gh, base: string, pick: (page: unknown) => { items: T[]; total?: number }): Promise<EndpointRead<T>> {
  const items: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const got = pick(await get(`${base}${base.includes("?") ? "&" : "?"}per_page=${PAGE_SIZE}&page=${page}`));
    items.push(...got.items);
    if (got.total !== undefined && items.length >= got.total) return { items, complete: true };
    if (got.items.length < PAGE_SIZE) return { items, complete: true };
  }
  return { items, complete: false, reason: "page_limit" };
}

const asArray = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

export async function fetchPullRequest(repository: string, number: number, get: Gh = ghGet): Promise<PullRequestRead> {
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repository)) throw new Error(`not an owner/repo: ${repository}`);
  if (!Number.isInteger(number) || number < 1) throw new Error("the pull request number must be a positive integer");
  const pr = (await get(`repos/${repository}/pulls/${number}`)) as GitHubPrPayload;
  const headSha = String(pr.head?.sha ?? "").toLowerCase();
  const comments = await readList<GitHubComment>(get, `repos/${repository}/issues/${number}/comments`, (page) => ({ items: asArray<GitHubComment>(page) }));
  const reviews = await readList<GitHubReview>(get, `repos/${repository}/pulls/${number}/reviews`, (page) => ({ items: asArray<GitHubReview>(page) }));
  const runs = await readList<GitHubRun>(get, `repos/${repository}/actions/runs?head_sha=${headSha}`, (page) => {
    const body = page as { workflow_runs?: GitHubRun[]; total_count?: number };
    return { items: body.workflow_runs ?? [], ...(typeof body.total_count === "number" ? { total: body.total_count } : {}) };
  });
  const jobs: Record<string, EndpointRead<GitHubJob>> = {};
  for (const item of runs.items.slice(0, MAX_RUNS_WITH_JOBS)) {
    jobs[String(item.id)] = await readList<GitHubJob>(get, `repos/${repository}/actions/runs/${item.id}/jobs`, (page) => {
      const body = page as { jobs?: GitHubJob[]; total_count?: number };
      return { items: body.jobs ?? [], ...(typeof body.total_count === "number" ? { total: body.total_count } : {}) };
    });
  }
  return { repository, pr, comments, reviews, runs: runs.items.length > MAX_RUNS_WITH_JOBS ? { ...runs, complete: false, reason: "jobs_limited_to_first_runs" } : runs, jobs };
}

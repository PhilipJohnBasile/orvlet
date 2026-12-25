import { createHash } from "node:crypto";
import { z } from "zod";
import {
  gitIssueListSchema, gitIssuePreviewSchema, gitIssueRepositorySchema, gitIssueTargetSchema,
  type GitIssueRepository, type GitIssueSummary, type IGitIssueService,
} from "./gitIssues.js";
import { parseGitHubRemoteUrl, runProcess } from "./githubService.js";
import { createGitCommandProvider, type GitCommandProvider } from "./providers/gitCommandProvider.js";

const text = z.string().max(1024);
const issueSchema = z.object({
  number: z.number().int().positive().optional(), iid: z.number().int().positive().optional(),
  title: text, body: z.string().nullable().optional(), description: z.string().nullable().optional(),
  state: z.string().max(40), updated_at: z.string().max(100).optional(),
  pull_request: z.unknown().optional(),
});

/** Parse GitLab namespaces without losing subgroup identity; remote selection remains explicit. */
function repositoryFromRemote(remote: string, forge: "github" | "gitlab"): GitIssueRepository {
  if (forge === "github") {
    const parsed = parseGitHubRemoteUrl(remote);
    if (parsed) return gitIssueRepositorySchema.parse({ host: parsed.host, path: `${parsed.owner}/${parsed.repo}` });
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):([^\s]+)$/.exec(remote);
    let host = scp?.[1];
    let path = scp?.[2];
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) {
      const url = new URL(remote);
      if (!["https:", "ssh:", "http:"].includes(url.protocol)) throw new Error("Unsupported Git remote URL.");
      host = url.hostname;
      path = url.pathname;
    }
    if (host && path) return gitIssueRepositorySchema.parse({ host: host.toLowerCase(), path: path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "") });
  }
  throw new Error("The selected remote is not a supported forge repository URL.");
}

export function createGitIssueService(options: {
  commandProvider?: GitCommandProvider;
  run?: typeof runProcess;
  env?: () => NodeJS.ProcessEnv;
} = {}): IGitIssueService {
  const git = options.commandProvider ?? createGitCommandProvider();
  const run = options.run ?? runProcess;
  async function resolve(request: { workspacePath: string; workspaceIdentity?: string; forge: "github" | "gitlab"; remoteName: string }) {
    const result = await git.run({ cwd: request.workspacePath, args: ["remote", "get-url", "--", request.remoteName], workspace: {
      workspacePath: request.workspacePath, ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
    } });
    if (result.exitCode !== 0 || result.outputTruncated || result.timedOut) throw new Error("Could not read the selected Git remote.");
    return repositoryFromRemote(result.stdout.trim(), request.forge);
  }
  async function read(request: { workspacePath: string; forge: "github" | "gitlab" }, repository: GitIssueRepository, suffix: string): Promise<unknown> {
    const github = request.forge === "github";
    const endpoint = github
      ? `repos/${repository.path}/issues${suffix}`
      : `projects/${encodeURIComponent(repository.path)}/issues${suffix}`;
    const result = await run(github ? "gh" : "glab", ["api", "--hostname", repository.host, "--method", "GET", endpoint], {
      cwd: request.workspacePath, timeoutMs: 30_000, maxBytes: 4 * 1024 * 1024,
      env: { ...(options.env?.() ?? process.env), GH_HOST: repository.host, GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1", GLAB_NO_PROMPT: "1",
        GLAB_CHECK_UPDATE: "false", NO_PROMPT: "1", NO_COLOR: "1", DO_NOT_TRACK: "1", GH_PAGER: "cat", PAGER: "cat" },
    });
    if (result.notFound) throw new Error(`${github ? "GitHub CLI (gh)" : "GitLab CLI (glab)"} is required on this workspace's Host.`);
    if (result.timedOut) throw new Error("The forge request timed out. Retry explicitly when ready.");
    if (result.exitCode !== 0) throw new Error("The forge request failed. Check this Host's CLI login, repository access and rate limit.");
    if (Buffer.byteLength(result.stdout) > 4 * 1024 * 1024) throw new Error("The forge response exceeds the preview limit.");
    try { return JSON.parse(result.stdout); } catch { throw new Error("The forge returned an invalid JSON response."); }
  }
  function summary(raw: unknown, repository: GitIssueRepository, forge: "github" | "gitlab"): GitIssueSummary {
    const issue = issueSchema.parse(raw);
    const number = forge === "github" ? issue.number : issue.iid;
    if (!number || !Number.isSafeInteger(number)) throw new Error("The forge returned an invalid issue number.");
    if (Buffer.byteLength(issue.title) > 1024) throw new Error("The issue title exceeds the 1 KiB review limit.");
    return { number, title: issue.title, state: issue.state,
      url: `https://${repository.host}/${repository.path}/${forge === "github" ? "issues" : "-/issues"}/${number}` };
  }
  return {
    async getIssueRepository(input) { return resolve(gitIssueTargetSchema.parse(input)); },
    async listIssues(input) {
      const request = gitIssueListSchema.parse(input);
      const repository = await resolve(request);
      if (repository.host !== request.repository.host || repository.path !== request.repository.path) throw new Error("The selected remote changed. Read the repository again before loading issues.");
      const raw = await read(request, repository, `?state=${request.forge === "github" ? "open" : "opened"}&per_page=50&page=${request.page}`);
      const rows = z.array(issueSchema).max(50).parse(raw);
      return { repository, issues: rows.filter((row) => !row.pull_request).map((row) => summary(row, repository, request.forge)),
        page: request.page, hasMore: rows.length === 50 && request.page < 100 };
    },
    async previewIssue(input) {
      const request = gitIssuePreviewSchema.parse(input);
      const repository = await resolve(request);
      if (repository.host !== request.repository.host || repository.path !== request.repository.path) throw new Error("The selected remote changed. Reload the issue list before continuing.");
      const raw = issueSchema.parse(await read(request, repository, `/${request.number}`));
      if (raw.pull_request) throw new Error("Select an issue, not a pull request.");
      const item = summary(raw, repository, request.forge);
      if (item.number !== request.number) throw new Error("The forge returned a different issue.");
      const body = (request.forge === "github" ? raw.body : raw.description) ?? "";
      if (Buffer.byteLength(body) > 128 * 1024) throw new Error("The issue body exceeds the 128 KiB review limit.");
      const value = { ...item, repository, body, updatedAt: raw.updated_at ?? "" };
      return { ...value, digest: createHash("sha256").update(JSON.stringify(value)).digest("hex") };
    },
  };
}

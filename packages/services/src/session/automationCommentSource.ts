// Reads issue and pull/merge request comments for comment-command triggers
// (specs/automation-triggers.md "Tasks from comments") with the user's own GitHub CLI (gh) or
// GitLab CLI (glab). Read requests only: nothing here can post, and the argument arrays never go
// through a shell.
import type { OrvletCommentCommandForge } from "@orvlet/shared";
import { classifyGhFailure, parseGitHubRemoteUrl, redactGitHubSecrets, runProcess } from "#src/git/githubService.js";
import {
  createGitCommandProvider,
  type GitCommandProvider,
} from "#src/git/providers/gitCommandProvider.js";

const CLI_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export interface ForgeComment {
  /** Decimal id of the comment (GitHub comment id, GitLab note id). */
  id: string;
  author: string;
  body: string;
  /** ISO time the comment was created. */
  createdAt: string;
  number: number;
  target: "issue" | "pull request" | "merge request";
  url?: string;
}

export type ForgeErrorCode = "cli-missing" | "auth" | "no-remote" | "rate-limited" | "network" | "failed";
export type ForgeResult<T> = { ok: true; value: T } | { ok: false; error: { code: ForgeErrorCode; message: string } };

export interface AutomationCommentSource {
  /** Comments created at or after `sinceIso`, oldest first. */
  listComments(input: {
    workspacePath: string;
    forge: OrvletCommentCommandForge;
    sinceIso: string;
  }): Promise<ForgeResult<ForgeComment[]>>;
  /** The login the CLI is signed in as for the project's host. */
  currentUser(input: { workspacePath: string; forge: OrvletCommentCommandForge }): Promise<ForgeResult<string>>;
}

export interface CliCommentSourceOptions {
  ghCommand?: string;
  glabCommand?: string;
  env?: () => NodeJS.ProcessEnv;
  gitCommandProvider?: GitCommandProvider;
}

export interface ForgeRepository {
  host: string;
  /** `owner/repo` on GitHub; `group/subgroup/project` on GitLab. */
  path: string;
}

export const COMMENT_TRIGGER_GH_ERROR = "Comment triggers need GitHub CLI (gh) signed in for this host.";
export const COMMENT_TRIGGER_GLAB_ERROR = "Comment triggers need GitLab CLI (glab) signed in for this host.";

/** Parses a GitLab remote (https, ssh or scp-style), allowing nested groups. */
export function parseGitLabRemoteUrl(url: string): ForgeRepository | null {
  const trimmed = url.trim();
  let host: string | null = null;
  let path: string | null = null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!["https:", "http:", "ssh:"].includes(parsed.protocol)) return null;
      host = parsed.hostname;
      path = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(trimmed);
    if (scp) {
      host = scp[1] ?? null;
      path = scp[2] ?? null;
    }
  }
  if (!host || !path) return null;
  const segments = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (segments.length < 2 || segments.some((segment) => !/^[A-Za-z0-9_.-]+$/.test(segment))) return null;
  return { host: host.toLowerCase(), path: segments.join("/") };
}

function glabEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...base,
    GLAB_NO_PROMPT: "1",
    NO_PROMPT: "1",
    GLAB_CHECK_UPDATE: "false",
    NO_COLOR: "1",
    CLICOLOR: "0",
    DO_NOT_TRACK: "1",
    PAGER: "cat",
  };
}

function ghEnv(base: NodeJS.ProcessEnv, host: string): NodeJS.ProcessEnv {
  return {
    ...base,
    GH_HOST: host,
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    GH_SPINNER_DISABLED: "1",
    NO_COLOR: "1",
    CLICOLOR: "0",
    DO_NOT_TRACK: "1",
    GH_PAGER: "cat",
    PAGER: "cat",
  };
}

function classifyGlabFailure(stderr: string, exitCode: number | null): { code: ForgeErrorCode; message: string } {
  const text = redactGitHubSecrets(stderr.trim()).replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[redacted]");
  const lower = text.toLowerCase();
  if (lower.includes("rate limit") || lower.includes("429")) {
    return { code: "rate-limited", message: "GitLab rate limit reached. Try again later." };
  }
  if (lower.includes("401") || lower.includes("unauthorized") || lower.includes("glab auth login") || lower.includes("not logged in")) {
    return { code: "auth", message: COMMENT_TRIGGER_GLAB_ERROR };
  }
  if (lower.includes("could not resolve host") || lower.includes("no such host") || lower.includes("timeout") || lower.includes("dial tcp")) {
    return { code: "network", message: "Could not reach GitLab. Check your network connection." };
  }
  return { code: "failed", message: text || `GitLab CLI exited with code ${String(exitCode)}.` };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function decimalId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && /^\d{1,20}$/.test(value)) return value;
  return null;
}

/** GitHub `issues/comments` items (issue and pull request conversation comments). */
export function mapGitHubIssueComments(raw: unknown): ForgeComment[] {
  if (!Array.isArray(raw)) return [];
  const comments: ForgeComment[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const user = asRecord(record?.user);
    const id = decimalId(record?.id);
    const issueNumber = /\/issues\/(\d+)$/.exec(typeof record?.issue_url === "string" ? record.issue_url : "")?.[1];
    if (!record || !id || !issueNumber || typeof user?.login !== "string" || typeof record.body !== "string") continue;
    if (typeof record.created_at !== "string" || Number.isNaN(Date.parse(record.created_at))) continue;
    const url = typeof record.html_url === "string" && record.html_url.startsWith("https://") ? record.html_url : undefined;
    comments.push({
      id,
      author: user.login,
      body: record.body,
      createdAt: new Date(Date.parse(record.created_at)).toISOString(),
      number: Number(issueNumber),
      target: url?.includes("/pull/") ? "pull request" : "issue",
      ...(url ? { url } : {}),
    });
  }
  return comments;
}

/** GitLab project `events?action=commented` items on issues and merge requests. */
export function mapGitLabCommentEvents(raw: unknown, repository: ForgeRepository): ForgeComment[] {
  if (!Array.isArray(raw)) return [];
  const comments: ForgeComment[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const note = asRecord(record?.note);
    const author = asRecord(note?.author) ?? asRecord(record?.author);
    const id = decimalId(note?.id);
    const iid = typeof note?.noteable_iid === "number" && Number.isSafeInteger(note.noteable_iid) ? note.noteable_iid : null;
    const type = note?.noteable_type;
    if (!note || !id || iid === null || typeof author?.username !== "string" || typeof note.body !== "string") continue;
    if (type !== "Issue" && type !== "MergeRequest") continue;
    const created = typeof note.created_at === "string" ? note.created_at : record?.created_at;
    if (typeof created !== "string" || Number.isNaN(Date.parse(created))) continue;
    const segment = type === "Issue" ? "issues" : "merge_requests";
    comments.push({
      id,
      author: author.username,
      body: note.body,
      createdAt: new Date(Date.parse(created)).toISOString(),
      number: iid,
      target: type === "Issue" ? "issue" : "merge request",
      url: `https://${repository.host}/${repository.path}/-/${segment}/${iid}#note_${id}`,
    });
  }
  return comments;
}

export function compareForgeComments(a: Pick<ForgeComment, "createdAt" | "id">, b: Pick<ForgeComment, "createdAt" | "id">): number {
  const time = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (time !== 0) return time;
  if (a.id.length !== b.id.length) return a.id.length - b.id.length;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function createCliCommentSource(options: CliCommentSourceOptions = {}): AutomationCommentSource {
  const git = options.gitCommandProvider ?? createGitCommandProvider();
  const readEnv = options.env ?? (() => process.env);
  const ghCommand = options.ghCommand ?? "gh";
  const glabCommand = options.glabCommand ?? "glab";

  async function resolveRepository(
    workspacePath: string,
    forge: OrvletCommentCommandForge,
  ): Promise<ForgeResult<{ repository: ForgeRepository; cwd: string }>> {
    const top = await git.run({ cwd: workspacePath, args: ["rev-parse", "--show-toplevel"] });
    const cwd = top.exitCode === 0 && top.stdout.trim() ? top.stdout.trim() : null;
    if (!cwd) return { ok: false, error: { code: "no-remote", message: "This folder is not inside a Git repository." } };
    const remote = await git.run({ cwd, args: ["remote", "get-url", "--", "origin"] });
    const url = remote.exitCode === 0 ? remote.stdout.trim() : "";
    const github = forge === "github" ? parseGitHubRemoteUrl(url) : null;
    const repository: ForgeRepository | null = github
      ? { host: github.host, path: `${github.owner}/${github.repo}` }
      : forge === "gitlab"
        ? parseGitLabRemoteUrl(url)
        : null;
    if (!repository) {
      return {
        ok: false,
        error: {
          code: "no-remote",
          message: `This repository has no ${forge === "gitlab" ? "GitLab" : "GitHub"} remote named origin.`,
        },
      };
    }
    return { ok: true, value: { repository, cwd } };
  }

  async function run(
    forge: OrvletCommentCommandForge,
    host: string,
    cwd: string,
    args: string[],
  ): Promise<ForgeResult<unknown>> {
    const command = forge === "github" ? ghCommand : glabCommand;
    const result = await runProcess(command, args, {
      cwd,
      env: forge === "github" ? ghEnv(readEnv(), host) : glabEnv(readEnv()),
      timeoutMs: CLI_TIMEOUT_MS,
      maxBytes: MAX_OUTPUT_BYTES,
    });
    const missing = forge === "github" ? COMMENT_TRIGGER_GH_ERROR : COMMENT_TRIGGER_GLAB_ERROR;
    if (result.notFound) return { ok: false, error: { code: "cli-missing", message: missing } };
    if (result.timedOut) {
      return { ok: false, error: { code: "network", message: `${forge === "github" ? "GitHub" : "GitLab"} CLI did not respond in time.` } };
    }
    if (result.exitCode !== 0) {
      if (forge === "gitlab") return { ok: false, error: classifyGlabFailure(result.stderr || result.stdout, result.exitCode) };
      const failure = classifyGhFailure(result.stderr || result.stdout, result.exitCode);
      const code: ForgeErrorCode =
        failure.code === "auth" ? "auth" : failure.code === "rate-limited" ? "rate-limited" : failure.code === "network" ? "network" : "failed";
      return { ok: false, error: { code, message: code === "auth" ? missing : failure.message } };
    }
    try {
      return { ok: true, value: JSON.parse(result.stdout) as unknown };
    } catch {
      return { ok: false, error: { code: "failed", message: "The CLI did not return JSON." } };
    }
  }

  return {
    async listComments({ workspacePath, forge, sinceIso }) {
      const resolved = await resolveRepository(workspacePath, forge);
      if (!resolved.ok) return resolved;
      const { repository, cwd } = resolved.value;
      if (forge === "github") {
        const response = await run(forge, repository.host, cwd, [
          "api",
          "--hostname",
          repository.host,
          "-X",
          "GET",
          `repos/${repository.path}/issues/comments`,
          "-f",
          `since=${sinceIso}`,
          "-f",
          "sort=created",
          "-f",
          "direction=asc",
          "-f",
          "per_page=100",
        ]);
        return response.ok ? { ok: true, value: mapGitHubIssueComments(response.value) } : response;
      }
      // GitLab's `after` is a date and exclusive; the day before the cursor covers the cursor's day.
      const after = new Date(Date.parse(sinceIso) - 86_400_000).toISOString().slice(0, 10);
      const response = await run(forge, repository.host, cwd, [
        "api",
        "--hostname",
        repository.host,
        `projects/${encodeURIComponent(repository.path)}/events?action=commented&sort=asc&per_page=100&after=${after}`,
      ]);
      return response.ok ? { ok: true, value: mapGitLabCommentEvents(response.value, repository) } : response;
    },
    async currentUser({ workspacePath, forge }) {
      const resolved = await resolveRepository(workspacePath, forge);
      if (!resolved.ok) return resolved;
      const { repository, cwd } = resolved.value;
      const response = await run(forge, repository.host, cwd, ["api", "--hostname", repository.host, "user"]);
      if (!response.ok) return response;
      const record = asRecord(response.value);
      const login = forge === "github" ? record?.login : record?.username;
      return typeof login === "string" && login
        ? { ok: true, value: login }
        : { ok: false, error: { code: "auth", message: forge === "github" ? COMMENT_TRIGGER_GH_ERROR : COMMENT_TRIGGER_GLAB_ERROR } };
    },
  };
}

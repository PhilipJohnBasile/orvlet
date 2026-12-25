// Forgejo and Gitea pull requests (specs/source-control-forges.md, row 3032).
// Token and environment-token calls go to <origin><subpath>/api/v1. CLI calls prefer `fj` for what it can do
// non-interactively and use `tea api` (the user's own tea login) for the rest, including URL-subpath servers.
import type {
  ForgeAcknowledgement, ForgeCapability, ForgeCheck, ForgeCreateRequest, ForgeLineCommentRequest,
  ForgePullRequest, ForgeReviewRequest,
} from "@orvlet/shared";
import {
  ForgeFailure, forgeJson, parseJson, requireCli, stateOf,
  type ForgeContext, type ForgeMergeOptions, type ForgeProvider,
} from "./forgeProvider.js";
import { forgeRepositoryPath } from "./forgeRemote.js";

interface RawUser { login?: string }
interface RawPull {
  number: number; title: string; body?: string; state?: string; draft?: boolean; html_url?: string; url?: string;
  head?: { ref?: string; sha?: string }; base?: { ref?: string }; user?: RawUser; requested_reviewers?: RawUser[] | null;
  mergeable?: boolean | null; merged?: boolean; updated_at?: string;
}

function mapPull(ctx: ForgeContext, raw: RawPull): ForgePullRequest {
  const title = raw.title ?? "";
  return {
    kind: ctx.kind, host: ctx.remote.host, number: raw.number, title, body: raw.body ?? "",
    state: stateOf(raw.state, raw.merged === true), draft: raw.draft === true || /^(?:wip|\[wip\]|draft:)\s*/iu.test(title),
    url: raw.html_url ?? raw.url ?? "", sourceBranch: raw.head?.ref ?? "", targetBranch: raw.base?.ref ?? "",
    author: raw.user?.login ?? null, reviewers: (raw.requested_reviewers ?? []).map((u) => u.login ?? "").filter(Boolean),
    mergeable: raw.mergeable ?? null, headSha: raw.head?.sha ?? null, updatedAt: raw.updated_at ?? null,
  };
}

function apiBase(ctx: ForgeContext): string {
  return `${ctx.remote.scheme}://${ctx.remote.authority}${ctx.remote.subPath}/api/v1`;
}

function repoPath(ctx: ForgeContext): string {
  return `/repos/${encodeURIComponent(ctx.remote.owner)}/${encodeURIComponent(ctx.remote.repo)}`;
}

/** One REST call, over the saved/env token or over `tea api` with the user's tea login. */
async function api<T>(ctx: ForgeContext, method: string, path: string, body?: unknown): Promise<T> {
  const { auth } = ctx;
  if (auth.token && (auth.status.method === "saved-token" || auth.status.method === "env-token")) {
    return forgeJson<T>(ctx, `${apiBase(ctx)}${path}`, { method, headers: { Authorization: `token ${auth.token}` }, ...(body === undefined ? {} : { body }) });
  }
  if (auth.status.method !== "cli") throw new ForgeFailure("not-configured", "Install fj or tea and sign in, or paste a token for this host.");
  const login = await teaLogin(ctx);
  if (!login) throw new ForgeFailure("cli-missing", `Sign in to this host with ${ctx.kind === "forgejo" ? "fj or tea" : "tea"}, or paste a token.`);
  const args = ["api", "--login", login, "-X", method];
  if (body !== undefined) args.push("-d", "@-");
  args.push(`/api/v1${path}`);
  const result = requireCli(await ctx.run(ctx.authService.command("tea"), args, {
    cwd: ctx.cwd, env: ctx.authService.cliEnv(), ...(body === undefined ? {} : { input: JSON.stringify(body) }),
  }), "tea");
  const text = result.stdout.trim();
  if (!text) return undefined as T;
  const parsed = parseJson<unknown>(text, "tea");
  // tea prints the server's error body and still exits 0: a `{message, url: .../api/swagger}` object is a refusal.
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
    && typeof (parsed as { message?: unknown }).message === "string"
    && String((parsed as { url?: unknown }).url ?? "").includes("/api/swagger")) {
    const message = String((parsed as { message: string }).message);
    throw new ForgeFailure("failed", /try again later/iu.test(message) ? "The server is still working on this pull request. Try again in a moment." : message);
  }
  return parsed as T;
}

/** The tea login that matches this server's origin and sub-path, honouring the user's account pick. */
async function teaLogin(ctx: ForgeContext): Promise<string | null> {
  const result = await ctx.run(ctx.authService.command("tea"), ["login", "list", "-o", "json"], { cwd: ctx.cwd, env: ctx.authService.cliEnv() });
  if (result.notFound || result.exitCode !== 0) return null;
  let rows: Array<{ name?: string; url?: string; user?: string }>;
  try { rows = JSON.parse(result.stdout) as typeof rows; } catch { return null; }
  const matching = rows.filter((row) => {
    try {
      const url = new URL(row.url ?? "");
      return url.host.toLowerCase() === ctx.remote.authority.toLowerCase()
        && url.pathname.replace(/\/+$/u, "") === ctx.remote.subPath;
    } catch { return false; }
  });
  const picked = matching.find((row) => row.user === ctx.auth.status.account) ?? matching[0];
  return picked?.name ?? null;
}

function fjHost(ctx: ForgeContext): string {
  return ctx.remote.scheme === "http" ? `http://${ctx.remote.authority}` : ctx.remote.authority;
}

async function fjSignedIn(ctx: ForgeContext): Promise<boolean> {
  if (ctx.kind !== "forgejo" || ctx.auth.status.method !== "cli") return false;
  const result = await ctx.run(ctx.authService.command("fj"), ["-H", fjHost(ctx), "whoami"], { cwd: ctx.cwd, env: ctx.authService.cliEnv() });
  return !result.notFound && /signed into/u.test(`${result.stdout}\n${result.stderr}`);
}

async function fj(ctx: ForgeContext, args: string[], input?: string): Promise<string> {
  const result = requireCli(await ctx.run(ctx.authService.command("fj"), ["-H", fjHost(ctx), ...args], {
    cwd: ctx.cwd, env: ctx.authService.cliEnv(), timeoutMs: 30_000, ...(input === undefined ? {} : { input }),
  }), "fj");
  return result.stdout;
}

function fjRepo(ctx: ForgeContext): string {
  return forgeRepositoryPath(ctx.remote);
}

export function createForgejoProvider(): ForgeProvider {
  async function allowedMerge(ctx: ForgeContext): Promise<Array<"merge" | "squash" | "rebase">> {
    const repo = await api<{ allow_merge_commits?: boolean; allow_squash_merge?: boolean; allow_rebase?: boolean }>(ctx, "GET", repoPath(ctx));
    const out: Array<"merge" | "squash" | "rebase"> = [];
    if (repo.allow_merge_commits !== false) out.push("merge");
    if (repo.allow_squash_merge !== false) out.push("squash");
    if (repo.allow_rebase !== false) out.push("rebase");
    return out;
  }

  return {
    capabilities(ctx): ForgeCapability[] {
      const base: ForgeCapability[] = ["read", "create", "edit", "approve", "request-changes", "request-reviewers", "merge", "checks", "line-comment", "reopen"];
      return ctx.auth.status.method === "none" || ctx.auth.status.method === "off" ? [] : base;
    },

    async list(ctx, state) {
      if (state !== "merged" && state !== "all" && await fjSignedIn(ctx)) {
        const text = await fj(ctx, ["pr", "search", "-r", fjRepo(ctx), "--state", state, "--all"]);
        return [...text.matchAll(/^#(\d+):\s+(.*?)\s+\(by ([^)]+)\)\s*$/gmu)].map((m) => ({
          kind: ctx.kind, host: ctx.remote.host, number: Number(m[1]), title: m[2]!, body: "", state: state === "closed" ? "closed" as const : "open" as const,
          draft: /^(?:wip|\[wip\]|draft:)\s*/iu.test(m[2]!),
          url: `${ctx.remote.scheme}://${ctx.remote.authority}${ctx.remote.subPath}/${ctx.remote.owner}/${ctx.remote.repo}/pulls/${m[1]}`,
          sourceBranch: "", targetBranch: "", author: m[3]!, reviewers: [], mergeable: null, headSha: null, updatedAt: null,
        }));
      }
      const query = state === "open" ? "open" : state === "all" || state === "merged" ? "all" : "closed";
      const raw = await api<RawPull[]>(ctx, "GET", `${repoPath(ctx)}/pulls?state=${query}&limit=50&sort=recentupdate`);
      const items = raw.map((item) => mapPull(ctx, item));
      return state === "merged" ? items.filter((item) => item.state === "merged") : state === "closed" ? items.filter((item) => item.state !== "open") : items;
    },

    async get(ctx, number) {
      return mapPull(ctx, await api<RawPull>(ctx, "GET", `${repoPath(ctx)}/pulls/${number}`));
    },

    async create(ctx, request: ForgeCreateRequest) {
      const body = typeof request.body === "string" ? request.body : "";
      const title = request.draft ? `WIP: ${request.title}` : request.title;
      if (await fjSignedIn(ctx)) {
        await fj(ctx, ["pr", "create", "-r", fjRepo(ctx), "--base", request.targetBranch, "--head", request.sourceBranch, "--body", body, title]);
        const found = (await this.list(ctx, "open")).find((pr) => pr.title === title);
        if (found) return this.get(ctx, found.number);
        throw new ForgeFailure("failed", "fj created the pull request but it could not be read back.");
      }
      return mapPull(ctx, await api<RawPull>(ctx, "POST", `${repoPath(ctx)}/pulls`, {
        title, body, head: request.sourceBranch, base: request.targetBranch,
      }));
    },

    async edit(ctx, number, title, body): Promise<ForgeAcknowledgement> {
      const updated = await api<RawPull>(ctx, "PATCH", `${repoPath(ctx)}/pulls/${number}`, { title, body });
      return { url: updated.html_url ?? null, message: `Updated pull request #${number}.` };
    },

    async review(ctx, request: ForgeReviewRequest): Promise<ForgeAcknowledgement> {
      const event = request.decision === "approve" ? "APPROVED" : request.decision === "request-changes" ? "REQUEST_CHANGES" : "COMMENT";
      const body = typeof request.body === "string" ? request.body : "";
      if (request.decision !== "approve" && !body.trim()) throw new ForgeFailure("invalid", "This review needs a comment.");
      await api(ctx, "POST", `${repoPath(ctx)}/pulls/${request.number}/reviews`, { event, body });
      return { url: null, message: request.decision === "approve" ? "Approved." : request.decision === "request-changes" ? "Requested changes." : "Commented." };
    },

    async lineComment(ctx, request: ForgeLineCommentRequest): Promise<ForgeAcknowledgement> {
      await api(ctx, "POST", `${repoPath(ctx)}/pulls/${request.number}/reviews`, {
        event: "COMMENT", body: "", commit_id: request.headSha,
        comments: [{ path: request.path, body: request.body, new_position: request.line }],
      });
      return { url: null, message: `Commented on ${request.path}:${request.line}.` };
    },

    async requestReviewers(ctx, number, reviewers): Promise<ForgeAcknowledgement> {
      await api(ctx, "POST", `${repoPath(ctx)}/pulls/${number}/requested_reviewers`, { reviewers });
      return { url: null, message: `Requested ${reviewers.join(", ")}.` };
    },

    async merge(ctx, options: ForgeMergeOptions): Promise<ForgeAcknowledgement> {
      const allowed = await allowedMerge(ctx);
      const method = options.method ?? allowed[0];
      if (!method || !allowed.includes(method)) {
        throw new ForgeFailure("invalid", `This repository does not allow the ${options.method ?? "chosen"} merge method. Allowed: ${allowed.join(", ") || "none"}.`);
      }
      const pull = await api<RawPull>(ctx, "GET", `${repoPath(ctx)}/pulls/${options.number}`);
      if (options.headSha && pull.head?.sha !== options.headSha) {
        throw new ForgeFailure("invalid", "The pull request changed since you opened it. Refresh and review the new commits.");
      }
      if (await fjSignedIn(ctx)) {
        await fj(ctx, ["pr", "merge", "-M", method === "rebase" ? "rebase" : method, String(options.number)]);
      } else {
        await api(ctx, "POST", `${repoPath(ctx)}/pulls/${options.number}/merge`, {
          Do: method, ...(options.headSha ? { head_commit_id: options.headSha } : {}),
        });
      }
      return { url: pull.html_url ?? null, message: `Merged pull request #${options.number} (${method}).` };
    },

    async reopen(ctx, number): Promise<ForgeAcknowledgement> {
      await api(ctx, "PATCH", `${repoPath(ctx)}/pulls/${number}`, { state: "open" });
      return { url: null, message: `Reopened pull request #${number}.` };
    },

    async checks(ctx, number): Promise<ForgeCheck[]> {
      const pull = await api<RawPull>(ctx, "GET", `${repoPath(ctx)}/pulls/${number}`);
      const sha = pull.head?.sha;
      if (!sha) return [];
      const status = await api<{ statuses?: Array<{ context?: string; status?: string; target_url?: string }> }>(ctx, "GET", `${repoPath(ctx)}/commits/${sha}/status`);
      return (status.statuses ?? []).map((item) => ({
        name: item.context ?? "check",
        state: item.status === "success" ? "pass" as const : item.status === "pending" ? "pending" as const
          : item.status === "skipped" ? "skipping" as const : "fail" as const,
        url: item.target_url || null,
      }));
    },
  };
}

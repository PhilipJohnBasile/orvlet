// Atomic GitCafe merges over the REST API (specs/source-control-forges.md, rows 3035 and 3290).
// The expected head, base and pull request version travel inside the merge request itself, so GitCafe refuses the
// merge when anything moved after the read; there is no read-then-merge window on Orvlet's side.
import { randomUUID } from "node:crypto";
import type { ForgeAcknowledgement } from "@orvlet/shared";
import { classifyHttpStatus, ForgeFailure, requireCli, type ForgeContext, type ForgeMergeOptions } from "./forgeProvider.js";

type Loose = Record<string, unknown>;

export interface GitCafeApiTarget {
  /** API base such as https://git.cafe/api (no trailing slash). */
  base: string;
  /** Whether a saved or environment token may be sent to this base. */
  trusted: boolean;
  cliEnv: NodeJS.ProcessEnv;
}

async function bearer(ctx: ForgeContext, target: GitCafeApiTarget): Promise<string> {
  const method = ctx.auth.status.method;
  if (ctx.auth.token && (method === "saved-token" || method === "env-token")) {
    return ctx.auth.token;
  }
  // The cafe login answers like a git credential helper; the password line is the API token.
  const host = new URL(target.base).host;
  const result = requireCli(await ctx.run(ctx.authService.command("cafe"), ["auth", "http", "credential", "--host", target.base, "get"], {
    cwd: ctx.cwd, env: { ...target.cliEnv, CAFE_NO_UPDATE_CHECK: "1" }, timeoutMs: 30_000, input: `protocol=https\nhost=${host}\n\n`,
  }), "cafe");
  const line = result.stdout.split(/\r?\n/u).find((entry) => entry.startsWith("password="));
  const token = line?.slice("password=".length).trim();
  if (!token) throw new ForgeFailure("auth", "cafe is not signed in for this host.");
  return token;
}

async function call(ctx: ForgeContext, target: GitCafeApiTarget, token: string, path: string, body?: unknown): Promise<Loose> {
  let response: Response;
  try {
    response = await ctx.fetch(`${target.base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Accept: "application/json", "User-Agent": "Orvlet", Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // The bearer token must never follow a redirect to another URL.
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new ForgeFailure("network", "GitCafe did not confirm the operation. Refresh the pull request before trying again.");
  }
  const text = await response.text();
  if (response.status >= 300 && response.status < 400) throw new ForgeFailure("failed", "GitCafe returned a redirect. Check the pull request before trying again.");
  if (!response.ok) throw classifyHttpStatus(response.status, text);
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Loose;
  } catch { /* fall through */ }
  throw new ForgeFailure("failed", "GitCafe returned an unreadable response.");
}

const oid = (value: unknown): string | null =>
  typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value) ? value : null;

export async function mergeGitCafePullRequest(
  ctx: ForgeContext, target: GitCafeApiTarget, options: ForgeMergeOptions,
): Promise<ForgeAcknowledgement> {
  if (!target.trusted || !URL.canParse(target.base))
    throw new ForgeFailure("auth", "Choose the GitCafe API host before merging.");
  const api = new URL(target.base);
  const loopback = ["127.0.0.1", "[::1]"].includes(api.hostname);
  if ((api.protocol !== "https:" && !(loopback && api.protocol === "http:")) ||
      api.username || api.password || api.hash || api.search) {
    throw new ForgeFailure("auth", "Choose a GitCafe HTTPS API address without credentials, a query or a fragment.");
  }
  const token = await bearer(ctx, target);
  const repo = `/repos/${encodeURIComponent(ctx.remote.owner)}/${encodeURIComponent(ctx.remote.repo)}`;
  const pullPath = `${repo}/pulls/${options.number}`;
  const pull = await call(ctx, target, token, pullPath);
  if (pull.number !== options.number)
    throw new ForgeFailure("invalid", "GitCafe returned a different pull request. Refresh and try again.");
  const state = String(pull.state ?? "").toLowerCase();
  if (state === "merged") return { url: typeof pull.url === "string" ? pull.url : null, message: `Pull request #${options.number} is already merged.` };
  if (state !== "open") throw new ForgeFailure("invalid", "Only an open pull request can be merged.");
  if (pull.mergeRoute !== "native" && pull.mergeRoute !== "provider") throw new ForgeFailure("invalid", "This GitCafe pull request has no supported merge route.");
  const version = pull.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
    throw new ForgeFailure("failed", "GitCafe did not report the pull request's version. Refresh and try again.");
  }
  const readHead = oid(pull.headOid);
  if (options.headSha) {
    // Refuse a known mismatch before attempting the server-side comparison.
    if (!readHead) throw new ForgeFailure("invalid", "GitCafe did not report the pull request's head commit. Refresh and try again.");
    if (readHead !== options.headSha) throw new ForgeFailure("invalid", "The pull request changed since you opened it. Refresh and review the new commits.");
  }
  const headOid = options.headSha ?? readHead;
  if (!headOid) throw new ForgeFailure("invalid", "GitCafe did not report the pull request's head commit. Refresh and try again.");
  let baseOid: string | null;
  if (pull.mergeRoute === "provider") baseOid = oid(pull.observedBaseOid);
  else {
    const branch = typeof pull.targetBranch === "string" ? pull.targetBranch : "";
    if (!branch) throw new ForgeFailure("failed", "GitCafe did not report the pull request's target branch.");
    baseOid = oid((await call(ctx, target, token, `${repo}/commit?ref=${encodeURIComponent(`refs/heads/${branch}`)}`)).oid);
  }
  if (!baseOid) {
    throw new ForgeFailure("invalid", "GitCafe has not reported the pull request's head and base yet. Refresh and try again.");
  }
  const outcome = await call(ctx, target, token, `${pullPath}/merge`, {
    requestId: randomUUID(), expectedVersion: version, headOid, baseOid, strategy: options.method ?? "merge",
  });
  if (outcome.state === "failed") {
    const reason = typeof outcome.reason === "string" && outcome.reason.trim() ? outcome.reason.trim().slice(0, 300) : "GitCafe could not merge the pull request.";
    throw new ForgeFailure("failed", reason);
  }
  if (outcome.state !== "accepted" && outcome.state !== "completed") throw new ForgeFailure("failed", "GitCafe returned an unreadable merge outcome.");
  const url = typeof pull.url === "string" ? pull.url : null;
  return { url, message: outcome.state === "completed" ? `Merged pull request #${options.number}.` : `GitCafe accepted the merge of pull request #${options.number}.` };
}

// Shared provider contract and HTTP helpers for source-control forges (specs/source-control-forges.md).
import type {
  ForgeAcknowledgement, ForgeCapability, ForgeCheck, ForgeCreateRequest, ForgeErrorCode, ForgeKind,
  ForgeLineCommentRequest, ForgePullRequest, ForgeReviewRequest,
} from "@orvlet/shared";
import { redactGitHubSecrets, type ProcessResult } from "../githubService.js";
import type { ForgeAuth, ForgeAuthResolution } from "./forgeAuth.js";
import type { ForgeRemote } from "./forgeRemote.js";

export class ForgeFailure extends Error {
  constructor(readonly code: ForgeErrorCode, message: string) {
    super(redactForgeSecrets(message));
  }
}

export function redactForgeSecrets(text: string): string {
  return redactGitHubSecrets(text)
    .replace(/\bgl[a-z0-9]{1,6}-[A-Za-z0-9_-]{16,}\b/giu, "[redacted]")
    .replace(/((?:authorization|private-token):\s*(?:bearer |basic |token )?)[^\s"']+/giu, "$1[redacted]")
    .slice(0, 4_000);
}

export interface ForgeContext {
  remote: ForgeRemote;
  /** Local repository root, used as the working directory for CLIs. */
  cwd: string;
  kind: ForgeKind;
  auth: ForgeAuthResolution;
  authService: ForgeAuth;
  fetch: typeof fetch;
  run: (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: string }) => Promise<ProcessResult>;
}

export interface ForgeMergeOptions { number: number; method?: "merge" | "squash" | "rebase"; headSha?: string }

export interface ForgeProvider {
  capabilities(ctx: ForgeContext): ForgeCapability[];
  list(ctx: ForgeContext, state: "open" | "closed" | "merged" | "all"): Promise<ForgePullRequest[]>;
  get(ctx: ForgeContext, number: number): Promise<ForgePullRequest>;
  create(ctx: ForgeContext, request: ForgeCreateRequest): Promise<ForgePullRequest>;
  edit(ctx: ForgeContext, number: number, title: string, body: string): Promise<ForgeAcknowledgement>;
  review(ctx: ForgeContext, request: ForgeReviewRequest): Promise<ForgeAcknowledgement>;
  lineComment(ctx: ForgeContext, request: ForgeLineCommentRequest): Promise<ForgeAcknowledgement>;
  requestReviewers(ctx: ForgeContext, number: number, reviewers: string[]): Promise<ForgeAcknowledgement>;
  merge(ctx: ForgeContext, options: ForgeMergeOptions): Promise<ForgeAcknowledgement>;
  checks(ctx: ForgeContext, number: number): Promise<ForgeCheck[]>;
  /** Absent when the forge has no reopen action (Bitbucket never reopens). */
  reopen?(ctx: ForgeContext, number: number): Promise<ForgeAcknowledgement>;
  /** Absent when the forge has no revert action (GitLab merged MR revert). */
  revert?(ctx: ForgeContext, number: number, options?: { branch?: string }): Promise<ForgeAcknowledgement>;
  /** Resolves or unresolves an overview or diff discussion thread on the forge. */
  resolveDiscussion?(ctx: ForgeContext, number: number, discussionId: string, resolved: boolean): Promise<ForgeAcknowledgement>;
  /** Toggles fork maintainer edits (`allow_collaboration` on GitLab). */
  setAllowCollaboration?(ctx: ForgeContext, number: number, allowCollaboration: boolean): Promise<ForgeAcknowledgement>;
}

export function unsupported(what: string): never {
  throw new ForgeFailure("unsupported", what);
}

export function classifyHttpStatus(status: number, body: string): ForgeFailure {
  const message = redactForgeSecrets(body.trim()).slice(0, 300);
  if (status === 401) return new ForgeFailure("auth", "The host rejected the saved credentials. Check the token and its scopes.");
  if (status === 403) return new ForgeFailure("auth", `The host refused this action for this account.${message ? ` ${message}` : ""}`);
  if (status === 404) return new ForgeFailure("not-found", "The repository or pull request was not found, or this account cannot see it.");
  if (status === 429) return new ForgeFailure("rate-limited", "The host's rate limit was reached. Try again later.");
  return new ForgeFailure("failed", `The host answered ${status}.${message ? ` ${message}` : ""}`);
}

export async function forgeJson<T>(
  ctx: ForgeContext,
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: unknown },
  timeoutMs = 20_000,
): Promise<T> {
  let response: Response;
  try {
    response = await ctx.fetch(url, {
      method: init.method ?? "GET",
      headers: { Accept: "application/json", "User-Agent": "Orvlet", ...(init.body === undefined ? {} : { "Content-Type": "application/json" }), ...init.headers },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new ForgeFailure("network", `Could not reach ${ctx.remote.host}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text();
  if (!response.ok) throw classifyHttpStatus(response.status, text);
  if (!text.trim()) return undefined as T;
  try { return JSON.parse(text) as T; } catch { throw new ForgeFailure("failed", "The host returned data in an unsupported format."); }
}

export function requireCli(result: ProcessResult, cli: string): ProcessResult {
  if (result.notFound) throw new ForgeFailure("cli-missing", `This action needs ${cli}. Install it and sign in, or paste a token.`);
  if (result.timedOut) throw new ForgeFailure("network", `${cli} did not finish in time.`);
  if (result.exitCode !== 0) {
    const text = redactForgeSecrets(`${result.stderr}\n${result.stdout}`.trim());
    const lower = text.toLowerCase();
    if (lower.includes("401") || lower.includes("unauthorized") || lower.includes("not logged in") || lower.includes("no login") || lower.includes("token is required")) {
      throw new ForgeFailure("auth", `${cli} is not signed in for this host.`);
    }
    if (lower.includes("404") || lower.includes("not found")) throw new ForgeFailure("not-found", "The repository or pull request was not found.");
    if (lower.includes("try again later")) throw new ForgeFailure("failed", "The server is still working on this pull request. Try again in a moment.");
    throw new ForgeFailure("failed", text || `${cli} exited with code ${String(result.exitCode)}.`);
  }
  return result;
}

export function parseJson<T>(text: string, what: string): T {
  try { return JSON.parse(text) as T; } catch { throw new ForgeFailure("failed", `${what} returned data in an unsupported format.`); }
}

export function stateOf(raw: string | undefined, merged: boolean): ForgePullRequest["state"] {
  if (merged) return "merged";
  const value = (raw ?? "").toLowerCase();
  if (value === "closed") return "closed";
  if (value === "declined" || value === "rejected") return "declined";
  if (value === "merged") return "merged";
  return "open";
}

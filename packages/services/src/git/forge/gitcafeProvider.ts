// GitCafe pull requests through the `cafe` CLI (specs/source-control-forges.md, row 3035).
// Token order: saved token, CAFE_TOKEN, then the cafe login. A token is handed to `cafe` as CAFE_TOKEN for one call and
// only for the GitCafe host (git.cafe, or the host CAFE_HOST names). Line comments are explicitly unavailable.
import type {
  ForgeAcknowledgement, ForgeCapability, ForgeCheck, ForgeCreateRequest, ForgeLineCommentRequest,
  ForgePullRequest, ForgeReviewRequest,
} from "@orvlet/shared";
import {
  ForgeFailure, parseJson, requireCli, stateOf, type ForgeContext, type ForgeMergeOptions, type ForgeProvider,
} from "./forgeProvider.js";
import { mergeGitCafePullRequest } from "./gitcafeMerge.js";

type Loose = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const nested = (v: unknown, key: string): unknown => (v && typeof v === "object" ? (v as Loose)[key] : undefined);

function mapPr(ctx: ForgeContext, raw: Loose): ForgePullRequest {
  const number = Number(raw.number ?? raw.id ?? raw.index ?? 0);
  const merged = raw.merged === true || str(raw.state).toLowerCase() === "merged";
  return {
    kind: "gitcafe", host: ctx.remote.host, number, title: str(raw.title), body: str(raw.body ?? raw.description),
    state: stateOf(str(raw.state), merged), draft: raw.draft === true || raw.isDraft === true,
    url: str(raw.url ?? raw.htmlUrl ?? raw.webUrl),
    sourceBranch: str(raw.sourceBranch ?? raw.headRef ?? nested(raw.head, "ref") ?? raw.head),
    targetBranch: str(raw.baseBranch ?? raw.targetBranch ?? raw.baseRef ?? nested(raw.base, "ref") ?? raw.base),
    author: str(nested(raw.author, "login") ?? nested(raw.author, "username") ?? raw.author) || null,
    reviewers: Array.isArray(raw.reviewers) ? raw.reviewers.map((r) => str(nested(r, "login") ?? r)).filter(Boolean) : [],
    mergeable: typeof raw.mergeable === "boolean" ? raw.mergeable : null,
    headSha: str(raw.headOid ?? raw.headSha ?? nested(raw.head, "sha")) || null, updatedAt: str(raw.updatedAt ?? raw.updated) || null,
  };
}

/** The API host the CLI talks to. A token is only attached when this is the GitCafe host. */
function apiHost(ctx: ForgeContext): string {
  const configured = (ctx.authService.cliEnv().CAFE_HOST ?? "").trim();
  return configured || `https://${ctx.remote.authority === "git.cafe" ? "git.cafe" : ctx.remote.authority}/api`;
}

async function cafe(ctx: ForgeContext, args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...ctx.authService.cliEnv(), CAFE_NO_UPDATE_CHECK: "1" };
  const host = apiHost(ctx);
  const method = ctx.auth.status.method;
  const token = ctx.auth.token;
  const configuredHost = (env.CAFE_HOST ?? "").trim();
  const trusted = configuredHost ? true : ctx.remote.authority === "git.cafe";
  if (token && (method === "saved-token" || method === "env-token")) {
    // The token goes only to the GitCafe host, never to another server named by the repository's remote.
    if (!trusted) throw new ForgeFailure("auth", "A GitCafe token is only sent to git.cafe (or the host CAFE_HOST names).");
    env.CAFE_TOKEN = token;
  }
  else delete env.CAFE_TOKEN;
  const result = requireCli(await ctx.run(ctx.authService.command("cafe"), [
    ...args, "--host", host, "-R", `${ctx.remote.owner}/${ctx.remote.repo}`, "--json", "--no-input", "--no-browser",
  ], { cwd: ctx.cwd, env, timeoutMs: 60_000 }), "cafe");
  return result.stdout;
}

function items(text: string): Loose[] {
  const parsed = parseJson<unknown>(text, "cafe");
  if (Array.isArray(parsed)) return parsed as Loose[];
  const list = parsed && typeof parsed === "object" ? (parsed as Loose).items ?? (parsed as Loose).pullRequests ?? (parsed as Loose).data : null;
  return Array.isArray(list) ? list as Loose[] : [];
}

export function createGitCafeProvider(): ForgeProvider {
  return {
    capabilities(ctx): ForgeCapability[] {
      return ctx.auth.status.method === "none" || ctx.auth.status.method === "off" ? [] : ["read", "merge", "restack"];
    },

    async list(ctx, state) {
      const flag = state === "all" ? "all" : state;
      return items(await cafe(ctx, ["pr", "list", "--state", flag])).map((item) => mapPr(ctx, item));
    },

    async get(ctx, number) {
      return mapPr(ctx, parseJson<Loose>(await cafe(ctx, ["pr", "view", String(number)]), "cafe"));
    },

    async create(_ctx: ForgeContext, _request: ForgeCreateRequest): Promise<ForgePullRequest> {
      throw new ForgeFailure("unsupported", "Creating GitCafe pull requests from Orvlet is not available: use `cafe pr create`.");
    },

    async edit(): Promise<ForgeAcknowledgement> {
      throw new ForgeFailure("unsupported", "Editing GitCafe pull requests from Orvlet is not available.");
    },

    async review(_ctx: ForgeContext, _request: ForgeReviewRequest): Promise<ForgeAcknowledgement> {
      throw new ForgeFailure("unsupported", "Reviewing GitCafe pull requests from Orvlet is not available.");
    },

    async lineComment(_ctx: ForgeContext, _request: ForgeLineCommentRequest): Promise<ForgeAcknowledgement> {
      throw new ForgeFailure("unsupported", "Line comments are not available for GitCafe pull requests.");
    },

    async requestReviewers(): Promise<ForgeAcknowledgement> {
      throw new ForgeFailure("unsupported", "Requesting reviewers on GitCafe pull requests from Orvlet is not available.");
    },

    async merge(ctx, options: ForgeMergeOptions): Promise<ForgeAcknowledgement> {
      const cliEnv = ctx.authService.cliEnv();
      const configured = cliEnv.CAFE_HOST?.trim();
      const target = { base: (configured || "https://git.cafe/api").replace(/\/+$/u, ""), trusted: Boolean(configured) || ctx.remote.authority === "git.cafe", cliEnv };
      return mergeGitCafePullRequest(ctx, target, options);
    },

    async checks(ctx, number): Promise<ForgeCheck[]> {
      return items(await cafe(ctx, ["pr", "checks", String(number)])).map((item) => ({
        name: str(item.name) || "check",
        state: /^(success|pass|passed)/iu.test(str(item.state ?? item.status)) ? "pass" as const
          : /^(pending|running|queued)/iu.test(str(item.state ?? item.status)) ? "pending" as const : "fail" as const,
        url: str(item.url) || null,
      }));
    },
  };
}

/** Restacks the layers of a stack on GitCafe's server after a lower layer landed. */
export async function restackGitCafeStack(ctx: ForgeContext, stack: string, dryRun: boolean): Promise<ForgeAcknowledgement> {
  const args = ["stack", "restack", "--stack", stack];
  if (dryRun) args.push("--dry-run");
  const out = await cafe(ctx, args);
  return { url: null, message: dryRun ? `Restack plan: ${out.trim().slice(0, 500)}` : `Restacked stack ${stack}.` };
}

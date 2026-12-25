// Original bounded read adapters for PR writing completion (specs/source-control-forges.md).
import { z } from "zod";
import type { ForgeKind, ForgeReferenceRequest, ForgeReferenceSuggestion } from "@orvlet/shared";
import { ForgeFailure, forgeJson, parseJson, requireCli, type ForgeContext } from "./forgeProvider.js";
import { forgeRepositoryPath } from "./forgeRemote.js";
import { withoutForgeCredentialOverrides } from "./forgeCredentialEnvironment.js";
import { mapReferenceResults } from "./referenceResults.js";

export function supportsForgeReference(kind: ForgeKind, sigil: string): boolean {
  return ["github", "gitlab", "forgejo", "gitea"].includes(kind) && (sigil !== "!" || kind === "gitlab");
}

/** Uses the selected host's existing auth; no global user search, pagination, writes or retry. */
export async function searchForgeReferences(ctx: ForgeContext, request: ForgeReferenceRequest): Promise<ForgeReferenceSuggestion[]> {
  const { sigil, query } = request;
  const repo = ctx.kind === "gitlab" ? forgeRepositoryPath(ctx.remote) : `${ctx.remote.owner}/${ctx.remote.repo}`;
  const encoded = encodeURIComponent(query);
  let path: string;
  if (ctx.kind === "gitlab") {
    const base = `projects/${encodeURIComponent(repo)}`;
    path = sigil === "@" ? `${base}/members/all?query=${encoded}&per_page=20`
      : `${base}/${sigil === "!" ? "merge_requests" : "issues"}?search=${encoded}&in=title&per_page=20`;
  } else {
    const base = `repos/${repo.split("/").map(encodeURIComponent).join("/")}`;
    path = sigil === "@" ? `${base}/collaborators?per_page=20&limit=20`
      : `${base}/issues?state=all&per_page=20&limit=20`;
  }
  // Numeric references resolve their repository-local ID directly, including IDs beyond page one.
  const exact = sigil !== "@" && /^[1-9][0-9]*$/u.test(query);
  if (exact) path = `${path.split("?")[0]}/${query}`;
  let raw: unknown;
  if ((ctx.kind === "github" || ctx.kind === "forgejo" || ctx.kind === "gitea") && ctx.auth.token) {
    const api = ctx.kind === "github"
      ? ctx.remote.host === "github.com" ? "https://api.github.com" : `${ctx.remote.scheme}://${ctx.remote.authority}${ctx.remote.subPath}/api/v3`
      : `${ctx.remote.scheme}://${ctx.remote.authority}${ctx.remote.subPath}/api/v1`;
    raw = await forgeJson(ctx, `${api}/${path}`, { headers: { Authorization: `${ctx.kind === "github" ? "Bearer" : "token"} ${ctx.auth.token}` } });
  } else {
    const cli = ctx.kind === "gitlab" ? "glab" : ctx.kind === "github" ? "gh" : "tea";
    const env = { ...withoutForgeCredentialOverrides(ctx.authService.cliEnv()), GH_PROMPT_DISABLED: "1", GLAB_CHECK_UPDATE: "false" };
    let args: string[];
    if (cli === "glab") {
      Object.assign(env, { GITLAB_HOST: ctx.remote.authority, ...(ctx.auth.token ? { GITLAB_TOKEN: ctx.auth.token } : {}) });
      if (ctx.remote.scheme === "http") Object.assign(env, { GITLAB_URL: `http://${ctx.remote.authority}` });
      args = ["api", "--method", "GET", path];
    } else if (cli === "gh") {
      args = ["api", "--hostname", ctx.remote.authority, "--method", "GET", path];
    } else {
      // Resolve the login against this exact server, as the existing Forgejo adapter does.
      const logins = parseJson<unknown>(requireCli(await ctx.run(ctx.authService.command("tea"), ["login", "list", "-o", "json"], { cwd: ctx.cwd, env }), "tea").stdout, "tea");
      const entries = z.array(z.object({ name: z.string(), url: z.string(), user: z.string().optional() })).parse(logins);
      const origin = `${ctx.remote.scheme}://${ctx.remote.authority}${ctx.remote.subPath}`;
      const matching = entries.filter((entry) => entry.url.replace(/\/+$/u, "") === origin);
      const login = ctx.auth.status.account
        ? matching.find((entry) => entry.user ? entry.user === ctx.auth.status.account : entry.name === ctx.auth.status.account)
        : matching.length === 1 ? matching[0] : undefined;
      if (!login) throw new ForgeFailure("not-configured", "No tea login is configured for this repository's server.");
      args = ["api", "--login", login.name, "-X", "GET", `/api/v1/${path}`];
    }
    raw = parseJson<unknown>(requireCli(await ctx.run(ctx.authService.command(cli), args, { cwd: ctx.cwd, env, timeoutMs: 8_000 }), cli).stdout, cli);
  }
  return mapReferenceResults(raw, request);
}

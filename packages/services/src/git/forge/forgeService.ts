import { forgeReferenceRequestSchema, forgeReferenceSuggestionsSchema, type ForgeReferenceRequest, type ForgeReferenceSuggestion } from "@orvlet/shared";
import { searchForgeReferences, supportsForgeReference } from "./forgeReferences.js";
// Source-control forge service: accounts, auth precedence and pull requests across providers
// (specs/source-control-forges.md). The Host that owns the workspace runs everything here.
import {
  forgeCreateRequestSchema, forgeEditRequestSchema, forgeHostSettingsPatchSchema, forgeLineCommentRequestSchema,
  forgeListRequestSchema, forgeMergeRequestSchema, forgePullRequestRefSchema, forgeRepoRequestSchema,
  forgeResolveDiscussionRequestSchema, forgeRevertPullRequestRequestSchema,
  forgeReviewRequestSchema, forgeReviewersRequestSchema, forgeSaveTokenRequestSchema,
  forgeSetAllowCollaborationRequestSchema, forgeHostRequestSchema,
  type ForgeAcknowledgement, type ForgeCapability, type ForgeCheck, type ForgeCreateRequest, type ForgeEditRequest,
  type ForgeHostRequest, type ForgeHostSettingsPatch, type ForgeHostStatus, type ForgeKind, type ForgeLineCommentRequest,
  type ForgeListRequest, type ForgeMergeRequest, type ForgePullRequest, type ForgePullRequestRef, type ForgeRepoRequest,
  type ForgeRepositoryInfo, type ForgeResolveDiscussionRequest, type ForgeResult, type ForgeRevertPullRequestRequest,
  type ForgeReviewRequest, type ForgeReviewersRequest, type ForgeSaveTokenRequest, type ForgeSetAllowCollaborationRequest,
} from "@orvlet/shared";
import { createGitHubService, runProcess, type GitHubService } from "../githubService.js";
import { createGitCommandProvider, type GitCommandProvider } from "../providers/gitCommandProvider.js";
import {
  createForgeAuth, type ForgeAuth, type ForgeAuthOptions, type ForgeCredentialStore, type ForgeSettingsStore,
} from "./forgeAuth.js";
import { DEFAULT_FORGE_HOSTS, identifyForgeToken, offeredActions } from "./forgeIdentifyToken.js";
import { detectForgeKind, parseForgePullRequestUrl, parseForgeRemote, type ForgeRemote } from "./forgeRemote.js";
import { ForgeFailure, redactForgeSecrets, type ForgeContext, type ForgeProvider } from "./forgeProvider.js";
import { createForgejoProvider } from "./forgejoProvider.js";
import { createGitLabProvider } from "./gitlabProvider.js";
import { createBitbucketProvider } from "./bitbucketProvider.js";
import { createAzureDevOpsProvider } from "./azureDevOpsProvider.js";
import { createGitCafeProvider, restackGitCafeStack } from "./gitcafeProvider.js";
import { createTanStackSourceProvider } from "./tanstackSourceProvider.js";
import { createCursorOriginProvider } from "./cursorOriginProvider.js";

export { DEFAULT_FORGE_HOSTS, offeredActions };

export interface ForgeServiceOptions {
  githubService?: GitHubService;
  gitCommandProvider?: GitCommandProvider;
  credentialStore?: ForgeCredentialStore;
  settings?: ForgeSettingsStore;
  fetch?: typeof fetch;
  env?: () => NodeJS.ProcessEnv;
  commands?: ForgeAuthOptions["commands"];
  run?: typeof runProcess;
  bitbucketApiBase?: string;
  cursorOriginApiBase?: string;
  providers?: Partial<Record<ForgeKind, ForgeProvider>>;
}

export interface ForgeService {
  /** Bounded read for the configured repository, invoked only by an explicit draft edit. */
  referenceSuggestions(request: ForgeReferenceRequest): Promise<ForgeResult<ForgeReferenceSuggestion[]>>;
  /** Status of the default hosts plus any host the user added. */
  listHosts(): Promise<ForgeResult<ForgeHostStatus[]>>;
  hostStatus(request: ForgeHostRequest): Promise<ForgeResult<ForgeHostStatus>>;
  saveToken(request: ForgeSaveTokenRequest): Promise<ForgeResult<ForgeHostStatus>>;
  clearToken(request: ForgeHostRequest): Promise<ForgeResult<ForgeHostStatus>>;
  updateHost(request: ForgeHostSettingsPatch): Promise<ForgeResult<ForgeHostStatus>>;
  setHostKind(request: { host: string; kind: ForgeKind | null; scheme?: "http" | "https" }): Promise<ForgeResult<null>>;
  /** Which forge the repository's remote is, its capabilities and the host's auth status. */
  repository(request: ForgeRepoRequest): Promise<ForgeResult<ForgeRepositoryInfo>>;
  list(request: ForgeListRequest): Promise<ForgeResult<ForgePullRequest[]>>;
  get(request: ForgePullRequestRef): Promise<ForgeResult<{ pullRequest: ForgePullRequest; actions: ForgeCapability[] }>>;
  create(request: ForgeCreateRequest): Promise<ForgeResult<ForgePullRequest>>;
  edit(request: ForgeEditRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  review(request: ForgeReviewRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  lineComment(request: ForgeLineCommentRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  requestReviewers(request: ForgeReviewersRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  merge(request: ForgeMergeRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  checks(request: ForgePullRequestRef): Promise<ForgeResult<ForgeCheck[]>>;
  reopen(request: ForgePullRequestRef): Promise<ForgeResult<ForgeAcknowledgement>>;
  revert(request: ForgeRevertPullRequestRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  resolveDiscussion(request: ForgeResolveDiscussionRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  setAllowCollaboration(request: ForgeSetAllowCollaborationRequest): Promise<ForgeResult<ForgeAcknowledgement>>;
  /** GitCafe: restack the layers of a stack after a lower layer landed. */
  restack(request: ForgeRepoRequest & { stack: string; dryRun?: boolean }): Promise<ForgeResult<ForgeAcknowledgement>>;
}

function fail<T>(code: ForgeFailure["code"], message: string): ForgeResult<T> {
  return { ok: false, error: { code, message: redactForgeSecrets(message) } };
}

export function createForgeService(options: ForgeServiceOptions = {}): ForgeService {
  const git = options.gitCommandProvider ?? createGitCommandProvider();
  const readEnv = options.env ?? (() => process.env);
  const fetchImpl = options.fetch ?? fetch;
  const github = options.githubService ?? createGitHubService({ gitCommandProvider: git, env: readEnv, fetch: fetchImpl,
    ...(options.credentialStore ? { credentialStore: options.credentialStore } : {}),
    ...(options.run ? { run: options.run } : {}),
    ...(options.commands?.gh ? { ghCommand: options.commands.gh } : {}) });

  const identifyToken = (kind: ForgeKind, host: string, origin: string, token: string, email: string | null) =>
    identifyForgeToken({
      fetchImpl,
      ...(options.bitbucketApiBase ? { bitbucketApiBase: options.bitbucketApiBase } : {}),
      ...(options.cursorOriginApiBase ? { cursorOriginApiBase: options.cursorOriginApiBase } : {}),
      kind,
      host,
      origin,
      token,
      email,
    });

  const canonical = github.authentication;
  const authOptions: ForgeAuthOptions = {
    ...(canonical ? { githubCredentials: {
      load: (host: string) => canonical.readToken(host),
      save: async (host: string, token: string) => {
        const result = await github.saveToken({ workspacePath: process.cwd(), host, token });
        if (!result.ok) throw new Error(result.error.message);
      },
      clear: async (host: string) => {
        const result = await github.clearToken({ workspacePath: process.cwd(), host });
        if (!result.ok) throw new Error(result.error.message);
      },
    } } : {}),
    ...(options.run ? { run: (command: string, args: string[], env: NodeJS.ProcessEnv) => options.run!(command, args, { cwd: process.cwd(), env, timeoutMs: 8_000 }) } : {}),
    ...(options.credentialStore ? { credentialStore: options.credentialStore } : {}),
    ...(options.settings ? { settings: options.settings } : {}),
    env: readEnv,
    ...(options.commands ? { commands: options.commands } : {}),
    identifyToken: (kind, host, origin, token, email) => identifyToken(kind, host, origin, token, email),
  };
  const auth: ForgeAuth = createForgeAuth(authOptions);
  canonical?.bindPolicy((host) => auth.resolve("github", host, undefined, false));
  const run: ForgeContext["run"] = (command, args, runOptions) =>
    (options.run ?? runProcess)(command, args, {
      cwd: runOptions?.cwd ?? process.cwd(), env: runOptions?.env ?? auth.cliEnv(), timeoutMs: runOptions?.timeoutMs ?? 15_000,
      ...(runOptions?.input === undefined ? {} : { input: runOptions.input }),
    });

  const providers: Record<ForgeKind, ForgeProvider> = {
    github: createForgejoProvider(), // never used: GitHub keeps its own service (specs/github.md)
    gitlab: createGitLabProvider(),
    forgejo: createForgejoProvider(),
    gitea: createForgejoProvider(),
    bitbucket: createBitbucketProvider({ ...(options.bitbucketApiBase ? { apiBase: options.bitbucketApiBase } : {}) }),
    "azure-devops": createAzureDevOpsProvider(),
    gitcafe: createGitCafeProvider(),
    "tanstack-source": createTanStackSourceProvider(),
    "cursor-origin": createCursorOriginProvider({
      ...(options.cursorOriginApiBase ? { apiBase: options.cursorOriginApiBase } : {}),
    }),
    ...options.providers,
  };

  async function gitText(cwd: string, args: string[]): Promise<string | null> {
    const result = await git.run({ cwd, args });
    return result.exitCode === 0 ? result.stdout.trim() : null;
  }

  async function locate(request: ForgeRepoRequest, allowGitHub = false): Promise<{ cwd: string; remote: ForgeRemote; kind: ForgeKind }> {
    if (request.workspaceIdentity?.trim() && request.workspaceIdentity.trim() !== request.workspacePath) {
      throw new ForgeFailure("unsupported", "Pull requests are available for local projects only.");
    }
    const root = await gitText(request.workspacePath, ["rev-parse", "--show-toplevel"]);
    if (!root) throw new ForgeFailure("no-remote", "This folder is not inside a Git repository.");
    let remote: ForgeRemote | null = null;
    if (request.repositoryUrl?.trim()) {
      const pasted = parseForgePullRequestUrl(request.repositoryUrl)?.remote ?? parseForgeRemote(request.repositoryUrl);
      if (!pasted) throw new ForgeFailure("invalid", "Enter a valid repository or pull request URL.");
      remote = pasted;
    } else {
      const branch = await gitText(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      const configured = branch ? await gitText(root, ["config", "--get", `branch.${branch}.remote`]) : null;
      const name = configured && configured !== "." ? configured : "origin";
      const url = await gitText(root, ["remote", "get-url", "--", name]);
      remote = url ? parseForgeRemote(url) : null;
    }
    if (!remote) throw new ForgeFailure("no-remote", "This repository has no supported remote.");
    const kind = detectForgeKind(remote.host, await auth.kindFor(remote.host));
    if (!kind) throw new ForgeFailure("unsupported", `Choose which kind of server ${remote.host} is in Source control settings.`);
    if (kind === "github" && !allowGitHub) throw new ForgeFailure("unsupported", "GitHub pull requests use the GitHub section of the Git pane.");
    return { cwd: root, remote, kind };
  }

  async function context(request: ForgeRepoRequest): Promise<{ ctx: ForgeContext; provider: ForgeProvider; caps: ForgeCapability[] }> {
    const { cwd, remote, kind } = await locate(request);
    const resolved = await auth.resolve(kind, remote.host, { authority: remote.authority, scheme: remote.scheme, subPath: remote.subPath });
    if (resolved.status.method === "off") throw new ForgeFailure("off", `${remote.host} is turned off in Source control settings.`);
    if (resolved.status.method === "none") throw new ForgeFailure("not-configured", resolved.status.detail);
    const ctx: ForgeContext = { remote, cwd, kind, auth: resolved, authService: auth, fetch: fetchImpl, run };
    const provider = providers[kind];
    return { ctx, provider, caps: provider.capabilities(ctx) };
  }

  async function guarded<T>(work: () => Promise<T>): Promise<ForgeResult<T>> {
    try {
      return { ok: true, value: await work() };
    } catch (error) {
      if (error instanceof ForgeFailure) return fail(error.code, error.message);
      return fail("failed", error instanceof Error ? error.message : String(error));
    }
  }

  function need(caps: ForgeCapability[], action: ForgeCapability, label: string): void {
    if (!caps.includes(action)) throw new ForgeFailure("unsupported", `${label} is not available for this host.`);
  }

  async function statusFor(kind: ForgeKind, host: string): Promise<ForgeHostStatus> {
    const custom = (await auth.customHosts()).find((entry) => entry.host === host.toLowerCase());
    return (await auth.resolve(kind, host, custom ? { authority: host, scheme: custom.scheme, subPath: "" } : undefined)).status;
  }

  async function knownHosts(): Promise<ForgeHostRequest[]> {
    const custom = await auth.customHosts();
    const seen = new Set(DEFAULT_FORGE_HOSTS.map((h) => h.host));
    return [...DEFAULT_FORGE_HOSTS, ...custom.filter((h) => !seen.has(h.host))];
  }

  async function requireOpen(provider: ForgeProvider, ctx: ForgeContext, number: number): Promise<void> {
    const pr = await provider.get(ctx, number);
    if (pr.state !== "open") throw new ForgeFailure("invalid", `This pull request is ${pr.state}; it takes no review actions.`);
  }

  return {
    referenceSuggestions: (request) => guarded(async () => {
      const parsed = forgeReferenceRequestSchema.parse(request);
      const { cwd, remote, kind } = await locate(parsed, true);
      if (!supportsForgeReference(kind, parsed.sigil)) return [];
      const resolved = await auth.resolve(kind, remote.host, { authority: remote.authority, scheme: remote.scheme, subPath: remote.subPath });
      if (resolved.status.method === "off") throw new ForgeFailure("off", "This forge is turned off.");
      if (kind === "github") {
        const result = await github.referenceSuggestions(parsed);
        if (!result.ok) throw new ForgeFailure(result.error.code === "network" ? "network" : result.error.code === "auth" ? "auth" : "not-configured", result.error.message);
        return forgeReferenceSuggestionsSchema.parse(result.value);
      }
      if (resolved.status.method === "none") throw new ForgeFailure("not-configured", resolved.status.detail);
      return forgeReferenceSuggestionsSchema.parse(await searchForgeReferences(
        { remote, cwd, kind, auth: resolved, authService: auth, fetch: fetchImpl, run }, parsed,
      ));
    }),

    listHosts: () => guarded(async () => Promise.all((await knownHosts()).map((h) => statusFor(h.kind, h.host)))),

    hostStatus: (request) => guarded(async () => {
      const parsed = forgeHostRequestSchema.parse(request);
      return statusFor(parsed.kind, parsed.host);
    }),

    saveToken: (request) => guarded(async () => {
      const parsed = forgeSaveTokenRequestSchema.parse(request);
      await auth.saveToken(parsed.kind, parsed.host, parsed.token, parsed.email);
      return statusFor(parsed.kind, parsed.host);
    }),

    clearToken: (request) => guarded(async () => {
      const parsed = forgeHostRequestSchema.parse(request);
      await auth.clearToken(parsed.kind, parsed.host);
      return statusFor(parsed.kind, parsed.host);
    }),

    updateHost: (request) => guarded(async () => {
      const parsed = forgeHostSettingsPatchSchema.parse(request);
      await auth.patch(parsed);
      return statusFor(parsed.kind, parsed.host);
    }),

    setHostKind: (request) => guarded(async () => {
      await auth.setKind(request.host, request.kind, request.scheme);
      return null;
    }),

    repository: (request) => guarded(async () => {
      const parsed = forgeRepoRequestSchema.parse(request);
      const { cwd, remote, kind } = await locate(parsed, true);
      if (kind === "github") return { kind, host: remote.host, path: `${remote.owner}/${remote.repo}`, capabilities: [], status: null };
      const resolved = await auth.resolve(kind, remote.host, { authority: remote.authority, scheme: remote.scheme, subPath: remote.subPath });
      const ctx: ForgeContext = { remote, cwd, kind, auth: resolved, authService: auth, fetch: fetchImpl, run };
      return { kind, host: remote.host, path: `${remote.owner}/${remote.repo}`, capabilities: providers[kind].capabilities(ctx), status: resolved.status };
    }),

    list: (request) => guarded(async () => {
      const parsed = forgeListRequestSchema.parse(request);
      const { ctx, provider } = await context(parsed);
      return provider.list(ctx, parsed.state);
    }),

    get: (request) => guarded(async () => {
      const parsed = forgePullRequestRefSchema.parse(request);
      const { ctx, provider, caps } = await context(parsed);
      const pullRequest = await provider.get(ctx, parsed.number);
      return { pullRequest, actions: offeredActions(pullRequest, caps) };
    }),

    create: (request) => guarded(async () => {
      const parsed = forgeCreateRequestSchema.parse(request);
      const { ctx, provider, caps } = await context(parsed);
      need(caps, "create", "Creating a pull request");
      return provider.create(ctx, parsed);
    }),

    edit: (request) => guarded(async () => {
      const parsed = forgeEditRequestSchema.parse(request);
      const { ctx, provider, caps } = await context(parsed);
      need(caps, "edit", "Editing a pull request");
      return provider.edit(ctx, parsed.number, parsed.title, parsed.body);
    }),

    review: (request) => guarded(async () => {
      const parsed = forgeReviewRequestSchema.parse(request);
      const { ctx, provider, caps } = await context(parsed);
      need(caps, parsed.decision === "approve" ? "approve" : parsed.decision === "request-changes" ? "request-changes" : "read", "This review");
      await requireOpen(provider, ctx, parsed.number);
      return provider.review(ctx, parsed);
    }),

    lineComment: (request) => guarded(async () => {
      const parsed = forgeLineCommentRequestSchema.parse(request);
      const { ctx, provider, caps } = await context(parsed);
      need(caps, "line-comment", "Line comments");
      await requireOpen(provider, ctx, parsed.number);
      return provider.lineComment(ctx, parsed);
    }),

    requestReviewers: (request) => guarded(async () => {
      const parsed = forgeReviewersRequestSchema.parse(request);
      const { ctx, provider, caps } = await context(parsed);
      need(caps, "request-reviewers", "Requesting reviewers");
      await requireOpen(provider, ctx, parsed.number);
      return provider.requestReviewers(ctx, parsed.number, parsed.reviewers);
    }),

    merge: (request) => guarded(async () => {
      const parsed = forgeMergeRequestSchema.parse(request);
      const { ctx, provider, caps } = await context(parsed);
      need(caps, "merge", "Merging");
      return provider.merge(ctx, { number: parsed.number, ...(parsed.method ? { method: parsed.method } : {}), ...(parsed.headSha ? { headSha: parsed.headSha } : {}) });
    }),

    checks: (request) => guarded(async () => {
      const parsed = forgePullRequestRefSchema.parse(request);
      const { ctx, provider, caps } = await context(parsed);
      need(caps, "checks", "Checks");
      return provider.checks(ctx, parsed.number);
    }),

    reopen: (request) => guarded(async () => {
      const parsed = forgePullRequestRefSchema.parse(request);
      const { ctx, provider } = await context(parsed);
      const pr = await provider.get(ctx, parsed.number);
      if (!provider.reopen || !offeredActions(pr, ["reopen"]).includes("reopen")) {
        throw new ForgeFailure("unsupported", pr.state === "declined" ? "A declined pull request cannot be reopened." : "This pull request cannot be reopened.");
      }
      return provider.reopen(ctx, parsed.number);
    }),

    revert: (request) => guarded(async () => {
      const parsed = forgeRevertPullRequestRequestSchema.parse(request);
      const { ctx, provider, caps } = await context(parsed);
      need(caps, "revert", "Reverting a merge request");
      if (!provider.revert) throw new ForgeFailure("unsupported", "Reverting is not available for this host.");
      return provider.revert(ctx, parsed.number, parsed.branch ? { branch: parsed.branch } : undefined);
    }),

    resolveDiscussion: (request) => guarded(async () => {
      const parsed = forgeResolveDiscussionRequestSchema.parse(request);
      const { ctx, provider, caps } = await context(parsed);
      need(caps, "resolve-discussion", "Resolving discussions");
      if (!provider.resolveDiscussion) throw new ForgeFailure("unsupported", "Resolving discussions is not available for this host.");
      return provider.resolveDiscussion(ctx, parsed.number, parsed.discussionId, parsed.resolved);
    }),

    setAllowCollaboration: (request) => guarded(async () => {
      const parsed = forgeSetAllowCollaborationRequestSchema.parse(request);
      const { ctx, provider, caps } = await context(parsed);
      need(caps, "allow-collaboration", "Changing maintainer edit access");
      if (!provider.setAllowCollaboration) throw new ForgeFailure("unsupported", "Maintainer edit access is not available for this host.");
      return provider.setAllowCollaboration(ctx, parsed.number, parsed.allowCollaboration);
    }),

    restack: (request) => guarded(async () => {
      const parsed = forgeRepoRequestSchema.parse(request);
      const { ctx, caps } = await context(parsed);
      if (ctx.kind !== "gitcafe") throw new ForgeFailure("unsupported", "Restacking is available for GitCafe stacks.");
      need(caps, "restack", "Restacking");
      return restackGitCafeStack(ctx, request.stack, request.dryRun === true);
    }),
  };

}

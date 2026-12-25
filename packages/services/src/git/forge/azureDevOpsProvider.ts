// Azure DevOps pull requests through the user's `az login` and the azure-devops extension
// (specs/source-control-forges.md, row 3034). No OAuth application is created. Comment threads and comment
// edits are not driven through `az`: the service returns the pull request's web page for them.
import type {
  ForgeAcknowledgement, ForgeCapability, ForgeCheck, ForgeCreateRequest, ForgeLineCommentRequest,
  ForgePullRequest, ForgeReviewRequest,
} from "@orvlet/shared";
import {
  ForgeFailure, parseJson, requireCli, type ForgeContext, type ForgeMergeOptions, type ForgeProvider,
} from "./forgeProvider.js";

interface RawAzurePr {
  pullRequestId: number; title?: string; description?: string; status?: string; isDraft?: boolean;
  sourceRefName?: string; targetRefName?: string; createdBy?: { uniqueName?: string; displayName?: string };
  reviewers?: Array<{ uniqueName?: string; displayName?: string }>; lastMergeSourceCommit?: { commitId?: string };
  mergeStatus?: string; creationDate?: string;
}

const branchName = (ref?: string) => (ref ?? "").replace(/^refs\/heads\//u, "");

function organizationUrl(ctx: ForgeContext): string {
  const org = ctx.remote.azure?.organization;
  if (!org) throw new ForgeFailure("no-remote", "This remote is not an Azure DevOps repository.");
  return `https://dev.azure.com/${org}`;
}

export function azurePullRequestWebUrl(ctx: ForgeContext, number: number): string {
  const azure = ctx.remote.azure;
  if (!azure) throw new ForgeFailure("no-remote", "This remote is not an Azure DevOps repository.");
  return `https://dev.azure.com/${encodeURIComponent(azure.organization)}/${encodeURIComponent(azure.project)}/_git/${encodeURIComponent(ctx.remote.repo)}/pullrequest/${number}`;
}

async function az(ctx: ForgeContext, args: string[]): Promise<string> {
  const result = requireCli(await ctx.run(ctx.authService.command("az"), [...args, "--output", "json"], {
    cwd: ctx.cwd, env: ctx.authService.cliEnv(), timeoutMs: 60_000,
  }), "az");
  return result.stdout;
}

function scope(ctx: ForgeContext): string[] {
  return ["--org", organizationUrl(ctx), "--project", ctx.remote.azure!.project];
}

function mapPr(ctx: ForgeContext, raw: RawAzurePr): ForgePullRequest {
  return {
    kind: "azure-devops", host: ctx.remote.host, number: raw.pullRequestId, title: raw.title ?? "", body: raw.description ?? "",
    state: raw.status === "completed" ? "merged" : raw.status === "abandoned" ? "closed" : "open", draft: raw.isDraft === true,
    url: azurePullRequestWebUrl(ctx, raw.pullRequestId), sourceBranch: branchName(raw.sourceRefName), targetBranch: branchName(raw.targetRefName),
    author: raw.createdBy?.uniqueName ?? raw.createdBy?.displayName ?? null,
    reviewers: (raw.reviewers ?? []).map((r) => r.uniqueName ?? r.displayName ?? "").filter(Boolean),
    mergeable: raw.mergeStatus === "succeeded" ? true : raw.mergeStatus === "conflicts" ? false : null,
    headSha: raw.lastMergeSourceCommit?.commitId ?? null, updatedAt: raw.creationDate ?? null,
  };
}

export function createAzureDevOpsProvider(): ForgeProvider {
  return {
    capabilities(ctx): ForgeCapability[] {
      return ctx.auth.status.method === "cli" ? ["read", "create", "edit", "approve", "request-changes", "request-reviewers", "merge", "checks"] : [];
    },

    async list(ctx, state) {
      const status = state === "all" ? "all" : state === "open" ? "active" : state === "merged" ? "completed" : "abandoned";
      const raw = parseJson<RawAzurePr[]>(await az(ctx, ["repos", "pr", "list", ...scope(ctx), "--repository", ctx.remote.repo, "--status", status, "--top", "50"]), "az");
      return raw.map((item) => mapPr(ctx, item));
    },

    async get(ctx, number) {
      return mapPr(ctx, parseJson<RawAzurePr>(await az(ctx, ["repos", "pr", "show", "--org", organizationUrl(ctx), "--id", String(number)]), "az"));
    },

    async create(ctx, request: ForgeCreateRequest) {
      const args = ["repos", "pr", "create", ...scope(ctx), "--repository", ctx.remote.repo, "--title", request.title,
        "--description", typeof request.body === "string" ? request.body : "", "--source-branch", request.sourceBranch,
        "--target-branch", request.targetBranch];
      if (request.draft) args.push("--draft", "true");
      return mapPr(ctx, parseJson<RawAzurePr>(await az(ctx, args), "az"));
    },

    async edit(ctx, number, title, body): Promise<ForgeAcknowledgement> {
      await az(ctx, ["repos", "pr", "update", "--org", organizationUrl(ctx), "--id", String(number), "--title", title, "--description", body]);
      return { url: azurePullRequestWebUrl(ctx, number), message: `Updated pull request #${number}.` };
    },

    async review(ctx, request: ForgeReviewRequest): Promise<ForgeAcknowledgement> {
      if (request.decision === "comment") {
        // Comment threads are written on the website, not through az.
        return { url: azurePullRequestWebUrl(ctx, request.number), message: "Azure DevOps comments are written on the website." };
      }
      const vote = request.decision === "approve" ? "approve" : "wait-for-author";
      await az(ctx, ["repos", "pr", "set-vote", "--org", organizationUrl(ctx), "--id", String(request.number), "--vote", vote]);
      return { url: azurePullRequestWebUrl(ctx, request.number), message: request.decision === "approve" ? "Approved." : "Requested changes (waiting for the author)." };
    },

    async lineComment(ctx, request: ForgeLineCommentRequest): Promise<ForgeAcknowledgement> {
      return { url: azurePullRequestWebUrl(ctx, request.number), message: "Azure DevOps line comments and comment edits are done on the website." };
    },

    async requestReviewers(ctx, number, reviewers): Promise<ForgeAcknowledgement> {
      await az(ctx, ["repos", "pr", "reviewer", "add", "--org", organizationUrl(ctx), "--id", String(number), "--reviewers", ...reviewers]);
      return { url: azurePullRequestWebUrl(ctx, number), message: `Requested ${reviewers.join(", ")}.` };
    },

    async merge(ctx, options: ForgeMergeOptions): Promise<ForgeAcknowledgement> {
      const current = parseJson<RawAzurePr>(await az(ctx, ["repos", "pr", "show", "--org", organizationUrl(ctx), "--id", String(options.number)]), "az");
      if (current.status !== "active") throw new ForgeFailure("invalid", "Only an active pull request can be completed.");
      if (options.headSha && current.lastMergeSourceCommit?.commitId !== options.headSha) {
        throw new ForgeFailure("invalid", "The pull request changed since you opened it. Refresh and review the new commits.");
      }
      const args = ["repos", "pr", "update", "--org", organizationUrl(ctx), "--id", String(options.number), "--status", "completed"];
      if (options.method === "squash") args.push("--squash", "true");
      await az(ctx, args);
      return { url: azurePullRequestWebUrl(ctx, options.number), message: `Completed pull request #${options.number}.` };
    },

    async checks(ctx, number): Promise<ForgeCheck[]> {
      const raw = parseJson<Array<{ status?: string; configuration?: { type?: { displayName?: string }; settings?: { displayName?: string } } }>>(
        await az(ctx, ["repos", "pr", "policy", "list", "--org", organizationUrl(ctx), "--id", String(number)]), "az");
      return raw.map((item) => ({
        name: item.configuration?.settings?.displayName ?? item.configuration?.type?.displayName ?? "policy",
        state: item.status === "approved" ? "pass" as const : item.status === "running" || item.status === "queued" ? "pending" as const
          : item.status === "notApplicable" ? "skipping" as const : "fail" as const,
        url: null,
      }));
    },
  };
}

// Pure port-driven executor for the 18-tool Agent PR, CI, Stack-Merge & Review-Guide MCP toolkit
// (specs/agent-pr-ci-mcp-tools.md). Routes every operation through the workspace's Local Host
// `IGitService` and `IPullRequestWatchService` ports with zero duplicated git/forge logic.
import type { GitHubPullRequest, GitHubResult } from "./git.js";
import type { McpBridgeParams } from "./mcp-bridge.js";
import type { McpBridgePrCiMethod } from "./mcp-bridge-pr-ci.js";
import {
  PR_CI_BODY_MAX_CHARS,
  PR_CI_CHECK_RUNS_MAX,
  PR_CI_CI_LOG_MAX_CHECKS,
  PR_CI_CI_LOG_TAIL_LINES_DEFAULT,
  PR_CI_CI_LOG_TOTAL_MAX_CHARS,
  PR_CI_LIST_LIMIT_DEFAULT,
  decodePrCiCursor,
  encodePrCiCursor,
  extractActionsRunId,
  mapReviewThreadForRead,
  paginatePrConversation,
  paginatePrDiff,
  prListCursorSchema,
  prReadCursorSchema,
  sliceCiLogTail,
  summarizePrChecks,
  type PrListCursor,
  type PrReadCursor,
} from "./pr-ci-mcp.js";
import { executePrCiGuideOrWatchMethod } from "./pr-ci-mcp-guides-watch.js";
import { executePrCiLinkMethod } from "./pr-ci-mcp-links-executor.js";
import { executePrCiMutationMethod } from "./pr-ci-mcp-mutations.js";
import {
  mapGitHubErrorCode,
  prCiErr,
  prCiOk,
  prCiScopeOf,
  prIdentity,
  resolveProjectPr,
  selectPrChecks,
  type PrCiMcpPorts,
  type PrCiOutcome,
} from "./pr-ci-mcp-ports.js";

export type { PrCiGitPort, PrCiLinksGitPort, PrCiMcpPorts, PrCiOutcome, PrCiWatchPort } from "./pr-ci-mcp-ports.js";

export async function executePrCiMcpMethod(
  method: McpBridgePrCiMethod,
  params: unknown,
  ports: PrCiMcpPorts,
): Promise<PrCiOutcome> {
  if (method === "pr.guides.write" || method === "pr.guides.read" || method === "pr.watch" || method === "pr.unwatch") {
    return executePrCiGuideOrWatchMethod(method, params, ports);
  }
  if (
    method === "pr.link" ||
    method === "pr.linkBatch" ||
    method === "pr.unlink" ||
    method === "pr.unlinkByState" ||
    method === "pr.links.list"
  ) {
    return executePrCiLinkMethod(method, params, ports);
  }
  if (
    method === "pr.create" ||
    method === "pr.update" ||
    method === "pr.respond" ||
    method === "pr.review" ||
    method === "pr.merge" ||
    method === "ci.rerun"
  ) {
    return executePrCiMutationMethod(method, params, ports);
  }

  const scope = prCiScopeOf(ports);
  switch (method) {
    case "pr.read": {
      const input = params as McpBridgeParams<"pr.read">;
      let cursor: PrReadCursor | undefined;
      if (input.cursor !== undefined) {
        const decoded = decodePrCiCursor(input.cursor, prReadCursorSchema);
        if (!decoded.ok) return prCiErr("invalid_params", decoded.message);
        cursor = decoded.value;
      }
      const target = await resolveProjectPr(ports, input.number, input.repository);
      if (!target.ok) return target.outcome;
      const sections = new Set<"summary" | "checks" | "conversation" | "diff">(
        cursor ? [cursor.kind] : (input.sections ?? []),
      );
      const includeResolved = cursor?.kind === "conversation" ? cursor.includeResolved : input.includeResolved === true;
      const prReq = { ...scope, number: target.number };
      const [details, checksRes, threadsRes, convRes, diffRes] = await Promise.all([
        ports.git.getPullRequestByNumber(prReq),
        ports.git.getPullRequestChecks(prReq),
        ports.git.getReviewThreads(prReq),
        sections.has("conversation") ? ports.git.getPullRequestConversationComments(prReq) : Promise.resolve(null),
        sections.has("diff") ? ports.git.getPullRequestDiff(prReq) : Promise.resolve(null),
      ]);
      if (!details.ok) return prCiErr(mapGitHubErrorCode(details.error.code), details.error.message);
      if (!checksRes.ok) return prCiErr(mapGitHubErrorCode(checksRes.error.code), checksRes.error.message);
      const pr = details.value;
      const threadsData = threadsRes.ok ? threadsRes.value : null;
      const mappedThreads = (threadsData?.threads ?? []).map(mapReviewThreadForRead);
      const unresolvedThreads = mappedThreads.filter((thread) => !thread.isResolved).length;
      const rawBody = pr.body ?? "";
      const bodyTruncated = rawBody.length > PR_CI_BODY_MAX_CHARS;
      const result: Record<string, unknown> = {
        ...prIdentity(target.repo, pr.number, pr.url),
        title: pr.title,
        state: pr.state,
        isDraft: pr.isDraft,
        author: pr.author,
        headBranch: pr.headRefName,
        baseBranch: pr.baseRefName,
        headSha: pr.headSha ?? null,
        mergeability: pr.mergeable,
        mergeStateStatus: pr.mergeStateStatus,
        reviewDecision: pr.reviewDecision,
        checks: summarizePrChecks(checksRes.value),
        unresolvedThreads,
        ...(threadsData?.truncated ? { unresolvedThreadsTruncated: true as const } : {}),
        ...(sections.has("summary")
          ? {
              body: bodyTruncated ? rawBody.slice(0, PR_CI_BODY_MAX_CHARS) : rawBody,
              ...(bodyTruncated ? { bodyTruncated: true as const } : {}),
            }
          : {}),
        ...(sections.has("checks") ? { checkRuns: checksRes.value.slice(0, PR_CI_CHECK_RUNS_MAX) } : {}),
      };
      if (sections.has("conversation")) {
        const comments =
          convRes && convRes.ok
            ? convRes.value.map((comment) => ({
                id: String(comment.id),
                author: comment.author,
                body: comment.body,
                createdAt: comment.createdAt,
              }))
            : [];
        result.conversation = paginatePrConversation({
          threads: mappedThreads,
          comments,
          threadOffset: cursor?.kind === "conversation" ? cursor.threadOffset : 0,
          commentOffset: cursor?.kind === "conversation" ? cursor.commentOffset : 0,
          includeResolved,
          threadsTruncated: threadsData?.truncated === true,
          commentsTruncated: comments.length >= 100,
        });
      }
      if (sections.has("diff")) {
        if (!diffRes || !diffRes.ok) {
          return prCiErr(
            mapGitHubErrorCode(diffRes?.error.code ?? "failed"),
            diffRes?.error.message ?? "Could not read diff.",
          );
        }
        result.diff = paginatePrDiff({
          text: diffRes.value.text,
          providerTruncated: diffRes.value.truncated,
          offset: cursor?.kind === "diff" ? cursor.offset : 0,
        });
      }
      return prCiOk(result);
    }

    case "pr.list": {
      const input = params as McpBridgeParams<"pr.list">;
      let offset = 0;
      if (input.cursor !== undefined) {
        const decoded = decodePrCiCursor(input.cursor, prListCursorSchema);
        if (!decoded.ok) return prCiErr("invalid_params", decoded.message);
        offset = decoded.value.offset;
      }
      const state = input.state ?? "open";
      const involvement = input.involvement ?? "all";
      const limit = input.limit ?? PR_CI_LIST_LIMIT_DEFAULT;
      let listed: GitHubResult<GitHubPullRequest[]>;
      if ((involvement === "authored" || involvement === "reviewing") && state === "open") {
        listed = await ports.git.listPullRequestReviewInbox({
          ...scope,
          filter: involvement === "authored" ? "authored" : "review-requested",
        });
      } else {
        listed = await ports.git.listPullRequests({ ...scope, state });
      }
      if (!listed.ok) return prCiErr(mapGitHubErrorCode(listed.error.code), listed.error.message);
      const needle = input.query?.trim().toLowerCase();
      const filtered = needle
        ? listed.value.filter((pr) =>
            [pr.title, pr.headRefName, pr.baseRefName, pr.author ?? "", `#${pr.number}`].some((field) =>
              field.toLowerCase().includes(needle),
            ),
          )
        : listed.value;
      const page = filtered.slice(offset, offset + limit);
      const hasMore = offset + page.length < filtered.length;
      return prCiOk({
        pullRequests: page.map((pr) => ({
          number: pr.number,
          title: pr.title,
          url: pr.url,
          author: pr.author,
          headBranch: pr.headRefName,
          baseBranch: pr.baseRefName,
          state: pr.state,
          isDraft: pr.isDraft,
          reviewDecision: pr.reviewDecision,
          updatedAt: pr.updatedAt,
        })),
        truncated: hasMore,
        nextCursor: hasMore
          ? encodePrCiCursor({ kind: "pr_list", offset: offset + page.length } satisfies PrListCursor)
          : null,
      });
    }

    case "ci.logs": {
      const input = params as McpBridgeParams<"ci.logs">;
      const target = await resolveProjectPr(ports, input.number, input.repository);
      if (!target.ok) return target.outcome;
      const checksRes = await ports.git.getPullRequestChecks({ ...scope, number: target.number });
      if (!checksRes.ok) return prCiErr(mapGitHubErrorCode(checksRes.error.code), checksRes.error.message);
      const selected = selectPrChecks(checksRes.value, input.check).slice(0, PR_CI_CI_LOG_MAX_CHECKS);
      if (input.check && selected.length === 0) {
        return prCiErr("not_found", `No check named "${input.check}" was found on PR #${target.number}.`);
      }
      const tailLines = input.tailLines ?? PR_CI_CI_LOG_TAIL_LINES_DEFAULT;
      const perCheckChars = Math.max(1_000, Math.floor(PR_CI_CI_LOG_TOTAL_MAX_CHARS / Math.max(1, selected.length)));
      const runCache = new Map<string, GitHubResult<string>>();
      const out = [];
      for (const check of selected) {
        const displayName = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
        const runId = extractActionsRunId(check.link);
        if (!runId) {
          out.push({
            name: displayName,
            url: check.link,
            log: null,
            truncated: false,
            detail: "No GitHub Actions workflow run link is available for this check.",
          });
          continue;
        }
        let logRes = runCache.get(runId);
        if (!logRes) {
          logRes = await ports.git.getFailedWorkflowRunLog({ ...scope, runId });
          runCache.set(runId, logRes);
        }
        if (!logRes.ok) {
          out.push({ name: displayName, url: check.link, log: null, truncated: false, detail: logRes.error.message });
          continue;
        }
        const sliced = sliceCiLogTail(logRes.value, tailLines, perCheckChars);
        out.push({
          name: displayName,
          url: check.link,
          log: sliced.log,
          truncated: sliced.truncated,
          detail: null,
        });
      }
      return prCiOk({ ...prIdentity(target.repo, target.number), checks: out });
    }
  }
}

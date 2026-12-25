// Pure port-driven handlers for mutating PR & CI MCP tools (specs/agent-pr-ci-mcp-tools.md).
import type {
  GitHubPullRequestStackMergeRequest,
  GitHubResult,
  GitHubReviewInlineComment,
} from "./git.js";
import type { McpBridgeParams } from "./mcp-bridge.js";
import {
  extractActionsRunId,
  matchExpectedHeadSha,
  resolveOpenPrStackPlan,
} from "./pr-ci-mcp.js";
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

export type PrCiMutationMethod = "pr.create" | "pr.update" | "pr.respond" | "pr.review" | "pr.merge" | "ci.rerun";

async function resolveMergeMethod(
  ports: PrCiMcpPorts,
  requested: "merge" | "squash" | "rebase" | undefined,
): Promise<"merge" | "squash" | "rebase"> {
  if (requested) return requested;
  const options = await ports.git.getMergeOptions(prCiScopeOf(ports)).catch(() => null);
  return options?.ok && options.value.methods.length > 0 ? options.value.methods[0]! : "merge";
}

export async function executePrCiMutationMethod(
  method: PrCiMutationMethod,
  params: unknown,
  ports: PrCiMcpPorts,
): Promise<PrCiOutcome> {
  const scope = prCiScopeOf(ports);
  switch (method) {
    case "pr.create": {
      const input = params as McpBridgeParams<"pr.create">;
      const status = await ports.git.getGitHubStatus(scope);
      if (!status.ok) return prCiErr(mapGitHubErrorCode(status.error.code), status.error.message);
      const repo = status.value.repository;
      if (!repo) return prCiErr("unavailable", "This project has no GitHub remote.");
      const taskId = input.taskId ?? ports.taskId;
      const existing = await ports.git.getPullRequest(scope);
      if (existing.ok && existing.value && existing.value.state === "open") {
        if (taskId) {
          await ports.git.linkPullRequest({ ...scope, taskId, reference: existing.value.url }).catch(() => undefined);
        }
        return prCiOk({ ...prIdentity(repo, existing.value.number, existing.value.url), created: false, pushed: false });
      }
      const summary = await ports.git.getRepositorySummary(scope);
      if (!summary.branchName) return prCiErr("refused", "Check out a branch before creating a pull request.");
      let pushed = false;
      if (!summary.trackingBranchName || summary.ahead > 0) {
        try {
          await ports.git.push(scope);
          pushed = true;
        } catch (error) {
          return prCiErr("refused", error instanceof Error ? error.message : String(error));
        }
      }
      let base = input.base?.trim() || "";
      if (!base && ports.git.getBaseSyncState) {
        const syncState = await ports.git.getBaseSyncState(scope).catch(() => null);
        const suggested = syncState?.suggestedBaseRef?.trim() ?? "";
        if (suggested) {
          const remotePrefix = `${repo.remoteName}/`;
          base = suggested.startsWith(remotePrefix) ? suggested.slice(remotePrefix.length) : suggested;
        }
      }
      if (!base) base = "main";
      const created = await ports.git.createPullRequest({
        ...scope,
        title: input.title,
        body: input.body,
        base,
        draft: input.draft === true,
      });
      if (!created.ok) return prCiErr(mapGitHubErrorCode(created.error.code), created.error.message);
      if (taskId) {
        await ports.git.linkPullRequest({ ...scope, taskId, reference: created.value.url }).catch(() => undefined);
      }
      return prCiOk({ ...prIdentity(repo, created.value.number, created.value.url), created: true, pushed });
    }

    case "pr.update": {
      const input = params as McpBridgeParams<"pr.update">;
      const target = await resolveProjectPr(ports, input.number, input.repository);
      if (!target.ok) return target.outcome;
      const prReq = { ...scope, number: target.number };
      const needsLive =
        (input.title !== undefined) !== (input.body !== undefined) || input.requestReviewers !== undefined;
      const live = needsLive ? await ports.git.getPullRequestByNumber(prReq) : null;
      if (live && !live.ok) return prCiErr(mapGitHubErrorCode(live.error.code), live.error.message);
      if (input.title !== undefined || input.body !== undefined) {
        const updated = await ports.git.updatePullRequest({
          ...prReq,
          title: input.title ?? live?.value.title ?? "",
          body: input.body ?? live?.value.body ?? "",
        });
        if (!updated.ok) return prCiErr(mapGitHubErrorCode(updated.error.code), updated.error.message);
      }
      for (const label of input.addLabels ?? []) {
        const res = await ports.git.setPullRequestLabel({ ...prReq, label, present: true });
        if (!res.ok) return prCiErr(mapGitHubErrorCode(res.error.code), res.error.message);
      }
      for (const label of input.removeLabels ?? []) {
        const res = await ports.git.setPullRequestLabel({ ...prReq, label, present: false });
        if (!res.ok) return prCiErr(mapGitHubErrorCode(res.error.code), res.error.message);
      }
      if (input.requestReviewers !== undefined) {
        const res = await ports.git.requestPullRequestReviewers({
          ...prReq,
          reviewers: input.requestReviewers,
          ...(live?.value.author ? { author: live.value.author } : {}),
        });
        if (!res.ok) return prCiErr(mapGitHubErrorCode(res.error.code), res.error.message);
      }
      if (input.ready === true) {
        const res = await ports.git.markPullRequestReady(prReq);
        if (!res.ok) return prCiErr(mapGitHubErrorCode(res.error.code), res.error.message);
      } else if (input.ready === false) {
        const res = await ports.git.markPullRequestDraft(prReq);
        if (!res.ok) return prCiErr(mapGitHubErrorCode(res.error.code), res.error.message);
      }
      if (input.state === "closed") {
        const res = await ports.git.closePullRequests({ ...scope, numbers: [target.number] });
        if (!res.ok) return prCiErr(mapGitHubErrorCode(res.error.code), res.error.message);
        const item = res.value.find((entry) => entry.number === target.number);
        if (item && !item.ok) return prCiErr("refused", item.error ?? "Could not close pull request.");
      } else if (input.state === "open") {
        const res = await ports.git.reopenPullRequest(prReq);
        if (!res.ok) return prCiErr(mapGitHubErrorCode(res.error.code), res.error.message);
      }
      return prCiOk(prIdentity(target.repo, target.number));
    }

    case "pr.respond": {
      const input = params as McpBridgeParams<"pr.respond">;
      const target = await resolveProjectPr(ports, input.number, input.repository);
      if (!target.ok) return target.outcome;
      const prReq = { ...scope, number: target.number };
      const threadId = input.reviewThreadId;
      if (input.body !== undefined) {
        if (!threadId) {
          const res = await ports.git.commentOnPullRequest({ ...prReq, body: input.body });
          if (!res.ok) return prCiErr(mapGitHubErrorCode(res.error.code), res.error.message);
        } else if (/^\d+$/u.test(threadId)) {
          const res = await ports.git.replyToReviewComment({ ...prReq, commentId: Number(threadId), body: input.body });
          if (!res.ok) return prCiErr(mapGitHubErrorCode(res.error.code), res.error.message);
        } else {
          const res = await ports.git.replyToReviewThread({ ...prReq, threadId, body: input.body });
          if (!res.ok) return prCiErr(mapGitHubErrorCode(res.error.code), res.error.message);
        }
      }
      if (threadId && input.resolved !== undefined) {
        const res = await ports.git.setReviewThreadResolved({ ...prReq, threadId, resolved: input.resolved });
        if (!res.ok) {
          const prefix = input.body !== undefined ? "The reply was posted, but setting resolved failed: " : "";
          const suffix = input.body !== undefined ? " Retry without body." : "";
          return prCiErr(mapGitHubErrorCode(res.error.code), `${prefix}${res.error.message}${suffix}`);
        }
      }
      return prCiOk({
        ...prIdentity(target.repo, target.number),
        replied: input.body !== undefined,
        resolved: input.resolved ?? null,
      });
    }

    case "pr.review": {
      const input = params as McpBridgeParams<"pr.review">;
      const target = await resolveProjectPr(ports, input.number, input.repository);
      if (!target.ok) return target.outcome;
      const prReq = { ...scope, number: target.number };
      const details = await ports.git.getPullRequestByNumber(prReq);
      if (!details.ok) return prCiErr(mapGitHubErrorCode(details.error.code), details.error.message);
      const headSha = details.value.headSha?.trim().toLowerCase() ?? "";
      if (!headSha) return prCiErr("unavailable", "Could not read the pull request head commit SHA.");
      const event =
        input.verdict === "approve" ? "APPROVE" : input.verdict === "request-changes" ? "REQUEST_CHANGES" : "COMMENT";
      const comments: GitHubReviewInlineComment[] = (input.comments ?? []).map((item) => {
        const side = item.side === "old" ? "LEFT" : "RIGHT";
        return {
          path: item.path,
          line: item.line,
          side,
          ...(item.startLine !== undefined ? { start_line: item.startLine, start_side: side } : {}),
          body: item.body,
        };
      });
      const submitted = await ports.git.submitPullRequestReview({
        ...prReq,
        event,
        body: input.body ?? "",
        headSha,
        ...(comments.length > 0 ? { comments } : {}),
      });
      if (!submitted.ok) return prCiErr(mapGitHubErrorCode(submitted.error.code), submitted.error.message);
      return prCiOk({
        ...prIdentity(target.repo, target.number, details.value.url),
        reviewId: submitted.value.id,
        reviewState: submitted.value.state,
      });
    }

    case "pr.merge": {
      const input = params as McpBridgeParams<"pr.merge">;
      const target = await resolveProjectPr(ports, input.number, input.repository);
      if (!target.ok) return target.outcome;
      const prReq = { ...scope, number: target.number };
      const live = await ports.git.getPullRequestByNumber(prReq);
      if (!live.ok) return prCiErr(mapGitHubErrorCode(live.error.code), live.error.message);
      const mergeMethod = await resolveMergeMethod(ports, input.method);

      if (input.stack === true && input.auto !== true) {
        const openList = await ports.git.listPullRequests({ ...scope, state: "open" });
        if (!openList.ok) return prCiErr(mapGitHubErrorCode(openList.error.code), openList.error.message);
        const plan = resolveOpenPrStackPlan(openList.value, target.number);
        if (!plan) {
          return prCiErr(
            "refused",
            `PR #${target.number} is not in an open pull request stack. Merge it without stack: true.`,
          );
        }
        const layerDetails = await Promise.all(
          plan.merge.map((layer) =>
            layer.number === target.number
              ? Promise.resolve(live)
              : ports.git.getPullRequestByNumber({ ...scope, number: layer.number }),
          ),
        );
        const otherShas: Array<string | null | undefined> = [live.value.baseSha];
        const mergeLayers: GitHubPullRequestStackMergeRequest["merge"] = [];
        for (let i = 0; i < plan.merge.length; i += 1) {
          const layer = plan.merge[i]!;
          const res = layerDetails[i]!;
          if (!res.ok) return prCiErr(mapGitHubErrorCode(res.error.code), res.error.message);
          const sha = res.value.headSha?.trim().toLowerCase() ?? "";
          if (!sha) return prCiErr("unavailable", `PR #${layer.number} has no readable head commit SHA.`);
          if (layer.number !== target.number) otherShas.push(sha, res.value.baseSha);
          mergeLayers.push({ number: layer.number, headSha: sha, baseRefName: res.value.baseRefName });
        }
        const matched = matchExpectedHeadSha({
          liveHeadSha: live.value.headSha,
          expectedHeadSha: input.expectedHeadSha,
          otherCandidateShas: otherShas,
        });
        if (!matched.ok) return prCiErr("refused", matched.message);
        const stackRes = await ports.git.mergePullRequestStack({
          ...scope,
          method: mergeMethod,
          merge: mergeLayers,
          rebase: plan.rebase.map((layer) => ({
            number: layer.number,
            baseRefName: layer.baseRefName,
            headRefName: layer.headRefName,
          })),
        });
        if (!stackRes.ok) return prCiErr(mapGitHubErrorCode(stackRes.error.code), stackRes.error.message);
        const after = await ports.git.getPullRequestByNumber(prReq).catch(() => null);
        return prCiOk({
          ...prIdentity(target.repo, target.number, live.value.url),
          state: after?.ok ? after.value.state : stackRes.value.complete ? "merged" : "open",
          headSha: matched.headSha,
          stackResult: stackRes.value,
        });
      }

      const matched = matchExpectedHeadSha({
        liveHeadSha: live.value.headSha,
        expectedHeadSha: input.expectedHeadSha,
        otherCandidateShas: [live.value.baseSha],
      });
      if (!matched.ok) return prCiErr("refused", matched.message);

      if (input.auto === true) {
        const enabled = await ports.git.enablePullRequestAutoMerge({
          ...prReq,
          method: mergeMethod,
          headSha: matched.headSha,
          ...(input.stack === true ? { includeStack: true } : {}),
        });
        if (!enabled.ok) return prCiErr(mapGitHubErrorCode(enabled.error.code), enabled.error.message);
        const after = await ports.git.getPullRequestByNumber(prReq).catch(() => null);
        return prCiOk({
          ...prIdentity(target.repo, target.number, live.value.url),
          state: after?.ok ? after.value.state : "open",
          headSha: matched.headSha,
          autoMergeEnabled: true,
        });
      }

      const merged = await ports.git.mergePullRequest({ ...prReq, method: mergeMethod, headSha: matched.headSha });
      if (!merged.ok) return prCiErr(mapGitHubErrorCode(merged.error.code), merged.error.message);
      const after = await ports.git.getPullRequestByNumber(prReq).catch(() => null);
      return prCiOk({
        ...prIdentity(target.repo, target.number, live.value.url),
        state: after?.ok ? after.value.state : "merged",
        headSha: matched.headSha,
      });
    }

    case "ci.rerun": {
      const input = params as McpBridgeParams<"ci.rerun">;
      const target = await resolveProjectPr(ports, input.number, input.repository);
      if (!target.ok) return target.outcome;
      const checksRes = await ports.git.getPullRequestChecks({ ...scope, number: target.number });
      if (!checksRes.ok) return prCiErr(mapGitHubErrorCode(checksRes.error.code), checksRes.error.message);
      const selected = selectPrChecks(checksRes.value, input.check);
      if (selected.length === 0) {
        return prCiErr(
          "not_found",
          input.check
            ? `No check named "${input.check}" was found on PR #${target.number}.`
            : `No failing checks were found on PR #${target.number}.`,
        );
      }
      const rerunByRunId = new Map<string, GitHubResult<{ runId: string }>>();
      const results = [];
      for (const check of selected) {
        const displayName = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
        const runId = extractActionsRunId(check.link);
        if (!runId) {
          results.push({
            name: displayName,
            rerun: false,
            detail: "Check is not backed by a GitHub Actions workflow run.",
          });
          continue;
        }
        let res = rerunByRunId.get(runId);
        if (!res) {
          res = await ports.git.rerunWorkflowRun({
            ...scope,
            runId,
            failedOnly: input.check ? check.state === "fail" || check.state === "cancel" : true,
          });
          rerunByRunId.set(runId, res);
        }
        results.push({
          name: displayName,
          rerun: res.ok,
          detail: res.ok ? null : res.error.message,
        });
      }
      return prCiOk({ ...prIdentity(target.repo, target.number), checks: results });
    }
  }
}

// Pure port-driven handlers for PR review guides and PR watches (specs/agent-pr-ci-mcp-tools.md).
import type { McpBridgeParams } from "./mcp-bridge.js";
import { PR_CI_SUBAGENT_WATCH_REFUSAL, parsePrTargetReference, type ParsedPrTarget } from "./pr-ci-mcp.js";
import {
  mapGitHubErrorCode,
  prCiErr,
  prCiOk,
  prCiScopeOf,
  resolveDefaultRepo,
  resolvePrTarget,
  sameRepo,
  type PrCiLinksPorts,
  type PrCiOutcome,
} from "./pr-ci-mcp-ports.js";

export type PrCiGuideOrWatchMethod = "pr.guides.write" | "pr.guides.read" | "pr.watch" | "pr.unwatch";

export async function executePrCiGuideOrWatchMethod(
  method: PrCiGuideOrWatchMethod,
  params: unknown,
  ports: PrCiLinksPorts,
): Promise<PrCiOutcome> {
  const scope = prCiScopeOf(ports);
  switch (method) {
    case "pr.guides.write": {
      const input = params as McpBridgeParams<"pr.guides.write">;
      const statusRes = await resolveDefaultRepo(ports);
      if (!statusRes.ok) return statusRes.error;
      const defaultRepo = statusRes.repository;
      if (!defaultRepo) {
        return prCiErr("unavailable", "This project has no GitHub repository, so review guides cannot be written here.");
      }
      type Entry =
        | { kind: "failed"; host: string; repository: string; number: number; url: string; detail: string }
        | { kind: "valid"; target: ParsedPrTarget };
      const entries: Entry[] = input.pullRequests.map((item) => {
        const parsed = parsePrTargetReference(item, defaultRepo);
        if (!parsed.ok) {
          return {
            kind: "failed",
            host: item.host ?? "",
            repository: item.repository ?? "",
            number: item.number ?? 0,
            url: item.url ?? "",
            detail: parsed.message,
          };
        }
        if (!sameRepo(parsed.value, defaultRepo)) {
          return {
            kind: "failed",
            host: parsed.value.host,
            repository: parsed.value.repository,
            number: parsed.value.number,
            url: parsed.value.url,
            detail: `Pull request belongs to ${parsed.value.repository}, not this project's repository (${defaultRepo.owner}/${defaultRepo.repo}).`,
          };
        }
        return { kind: "valid", target: parsed.value };
      });
      const numbers = [...new Set(entries.flatMap((entry) => (entry.kind === "valid" ? [entry.target.number] : [])))];
      const started =
        numbers.length > 0
          ? await ports.git.startReviewGuideRuns({
              ...scope,
              numbers,
              ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
            })
          : [];
      const byNumber = new Map(started.map((item) => [item.number, item]));
      const guides = entries.map((entry) => {
        if (entry.kind === "failed") {
          return {
            host: entry.host,
            repository: entry.repository,
            number: entry.number,
            url: entry.url,
            outcome: "failed" as const,
            detail: entry.detail,
          };
        }
        const outcome = byNumber.get(entry.target.number);
        return {
          host: entry.target.host,
          repository: entry.target.repository,
          number: entry.target.number,
          url: entry.target.url,
          outcome: outcome?.outcome ?? ("failed" as const),
          detail: outcome ? outcome.detail : "Review guide run could not be started.",
        };
      });
      return prCiOk({ guides });
    }

    case "pr.guides.read": {
      const input = params as McpBridgeParams<"pr.guides.read">;
      const resolved = await resolvePrTarget(ports, input, true);
      if (!resolved.ok) return resolved.outcome;
      if (!resolved.defaultRepo || !sameRepo(resolved.value, resolved.defaultRepo)) {
        return prCiErr("not_found", `No open project matches ${resolved.value.repository} for reading review guides.`);
      }
      const [view, run] = await Promise.all([
        ports.git.getReviewGuide({ ...scope, number: resolved.value.number }),
        ports.git.getReviewGuideRun({ ...scope, number: resolved.value.number }),
      ]);
      const stale =
        view.headMoved ||
        (view.guide !== null && view.currentHeadSha !== null && view.guide.headSha !== view.currentHeadSha);
      return prCiOk({
        host: resolved.value.host,
        repository: resolved.value.repository,
        number: resolved.value.number,
        url: resolved.value.url,
        guide: view.guide,
        run,
        currentHeadSha: view.currentHeadSha,
        stale,
        staleIds: view.staleIds,
      });
    }

    case "pr.watch": {
      const input = params as McpBridgeParams<"pr.watch">;
      if (input.callerRole === "subagent" || ports.isSubagentTask === true) {
        return prCiErr("refused", PR_CI_SUBAGENT_WATCH_REFUSAL);
      }
      const taskId = input.taskId ?? ports.taskId;
      if (!taskId) return prCiErr("invalid_params", "Pass task_id (or threadId) to watch a pull request.");
      if (!ports.watch) return prCiErr("unavailable", "Pull request watch service is not available for this workspace.");
      const resolved = await resolvePrTarget(ports, input, true);
      if (!resolved.ok) return resolved.outcome;
      const target = resolved.value;
      const existing = await ports.watch.getWatch({ ...scope, taskId });
      const wasWatching =
        existing !== null &&
        existing.number === target.number &&
        existing.repository.host.toLowerCase() === target.host.toLowerCase() &&
        `${existing.repository.owner}/${existing.repository.repo}`.toLowerCase() === target.repository.toLowerCase();
      const details = await ports.git.getPullRequestByNumber({ ...scope, number: target.number });
      if (!details.ok) return prCiErr(mapGitHubErrorCode(details.error.code), details.error.message);
      if (details.value.state === "merged" || details.value.state === "closed") {
        return prCiOk({
          host: target.host,
          repository: target.repository,
          number: target.number,
          url: target.url,
          watching: false,
          wasWatching,
          state: details.value.state,
          next: `This PR is already ${details.value.state}, so there is nothing to watch.`,
        });
      }
      const watched = await ports.watch.setWatch({
        ...scope,
        taskId,
        number: target.number,
        reactions: { fixFailingCi: true, addressReviewComments: true, resolveMergeConflicts: true },
        autoMerge: { enabled: false, method: "merge" },
      });
      if (!watched.ok) return prCiErr(mapGitHubErrorCode(watched.error.code), watched.error.message);
      await ports.git.linkPullRequest({ ...scope, taskId, reference: target.url }).catch(() => undefined);
      return prCiOk({
        host: target.host,
        repository: target.repository,
        number: target.number,
        url: target.url,
        watching: true,
        wasWatching,
      });
    }

    case "pr.unwatch": {
      const input = params as McpBridgeParams<"pr.unwatch">;
      if (input.callerRole === "subagent" || ports.isSubagentTask === true) {
        return prCiErr("refused", PR_CI_SUBAGENT_WATCH_REFUSAL);
      }
      const taskId = input.taskId ?? ports.taskId;
      if (!taskId) return prCiErr("invalid_params", "Pass task_id (or threadId) to unwatch a pull request.");
      if (!ports.watch) return prCiErr("unavailable", "Pull request watch service is not available for this workspace.");
      const resolved = await resolvePrTarget(ports, input, true);
      if (!resolved.ok) return resolved.outcome;
      const target = resolved.value;
      const existing = await ports.watch.getWatch({ ...scope, taskId });
      const matches =
        existing !== null &&
        existing.number === target.number &&
        existing.repository.host.toLowerCase() === target.host.toLowerCase() &&
        `${existing.repository.owner}/${existing.repository.repo}`.toLowerCase() === target.repository.toLowerCase();
      if (matches && existing) {
        await ports.watch.removeWatch({ watchId: existing.watchId });
      }
      return prCiOk({
        host: target.host,
        repository: target.repository,
        number: target.number,
        url: target.url,
        watching: false,
        wasWatching: matches,
      });
    }
  }
}

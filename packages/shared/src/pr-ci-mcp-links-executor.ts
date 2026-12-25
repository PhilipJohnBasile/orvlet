// Pure port-driven handlers for thread PR links (specs/agent-pr-ci-mcp-tools.md).
import { linkedPullRequestKey } from "./linked-pull-requests.js";
import type { McpBridgeParams } from "./mcp-bridge.js";
import {
  PR_CI_THREAD_LINKS_PAGE_SIZE,
  decodePrCiCursor,
  encodePrCiCursor,
  normalizeLinkedPrState,
  parsePrTargetReference,
  threadLinksCursorSchema,
  type ParsedPrTarget,
  type ThreadLinksCursor,
} from "./pr-ci-mcp.js";
import {
  mapGitHubErrorCode,
  prCiErr,
  prCiOk,
  prCiScopeOf,
  resolvePrTarget,
  type PrCiLinksPorts,
  type PrCiOutcome,
} from "./pr-ci-mcp-ports.js";

export type PrCiLinkMethod = "pr.link" | "pr.linkBatch" | "pr.unlink" | "pr.unlinkByState" | "pr.links.list";

function groupByRepo(targets: readonly ParsedPrTarget[]) {
  const map = new Map<string, { host: string; repository: string; numbers: number[] }>();
  for (const target of targets) {
    const key = `${target.host}/${target.repository.toLowerCase()}`;
    const group = map.get(key) ?? { host: target.host, repository: target.repository, numbers: [] };
    group.numbers.push(target.number);
    map.set(key, group);
  }
  return [...map.values()];
}

export async function executePrCiLinkMethod(
  method: PrCiLinkMethod,
  params: unknown,
  ports: PrCiLinksPorts,
): Promise<PrCiOutcome> {
  const scope = prCiScopeOf(ports);
  switch (method) {
    case "pr.link": {
      const input = params as McpBridgeParams<"pr.link">;
      const taskId = input.taskId ?? ports.taskId;
      if (!taskId) return prCiErr("invalid_params", "Pass task_id (or threadId) to link a pull request.");
      const resolved = await resolvePrTarget(ports, input, false);
      if (!resolved.ok) return resolved.outcome;
      const target = resolved.value;
      const key = linkedPullRequestKey(target);
      const current = await ports.git.listLinkedPullRequests({ ...scope, taskId });
      if (!current.ok) return prCiErr(mapGitHubErrorCode(current.error.code), current.error.message);
      if (current.value.links.some((link) => linkedPullRequestKey(link) === key)) {
        return prCiOk({
          host: target.host,
          repository: target.repository,
          number: target.number,
          url: target.url,
          alreadyLinked: true,
        });
      }
      const linked = await ports.git.linkPullRequest({ ...scope, taskId, reference: target.url });
      if (!linked.ok) return prCiErr(mapGitHubErrorCode(linked.error.code), linked.error.message);
      return prCiOk({
        host: target.host,
        repository: target.repository,
        number: target.number,
        url: target.url,
        alreadyLinked: false,
      });
    }

    case "pr.linkBatch": {
      const input = params as McpBridgeParams<"pr.linkBatch">;
      const taskId = input.taskId ?? ports.taskId;
      if (!taskId) return prCiErr("invalid_params", "Pass task_id (or threadId) to link pull requests.");
      const targets: ParsedPrTarget[] = [];
      const seenKeys = new Set<string>();
      const invalidUrls: string[] = [];
      for (const url of input.urls) {
        const parsed = parsePrTargetReference({ url });
        if (!parsed.ok) {
          invalidUrls.push(url);
          continue;
        }
        const key = linkedPullRequestKey(parsed.value);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          targets.push(parsed.value);
        }
      }
      const current = await ports.git.listLinkedPullRequests({ ...scope, taskId });
      if (!current.ok) return prCiErr(mapGitHubErrorCode(current.error.code), current.error.message);
      const existingKeys = new Set(current.value.links.map((link) => linkedPullRequestKey(link)));
      const fresh: ParsedPrTarget[] = [];
      const alreadyLinked: ParsedPrTarget[] = [];
      for (const target of targets) {
        if (existingKeys.has(linkedPullRequestKey(target))) {
          alreadyLinked.push(target);
          continue;
        }
        const linked = await ports.git.linkPullRequest({ ...scope, taskId, reference: target.url });
        if (!linked.ok) return prCiErr(mapGitHubErrorCode(linked.error.code), linked.error.message);
        fresh.push(target);
      }
      return prCiOk({
        linked: groupByRepo(fresh),
        alreadyLinked: groupByRepo(alreadyLinked),
        linkedCount: targets.length,
        ...(invalidUrls.length > 0 ? { invalidUrls } : {}),
      });
    }

    case "pr.unlink": {
      const input = params as McpBridgeParams<"pr.unlink">;
      const taskId = input.taskId ?? ports.taskId;
      if (!taskId) return prCiErr("invalid_params", "Pass task_id (or threadId) to unlink a pull request.");
      const resolved = await resolvePrTarget(ports, input, false);
      if (!resolved.ok) return resolved.outcome;
      const target = resolved.value;
      const key = linkedPullRequestKey(target);
      const current = await ports.git.listLinkedPullRequests({ ...scope, taskId });
      if (!current.ok) return prCiErr(mapGitHubErrorCode(current.error.code), current.error.message);
      if (!current.value.links.some((link) => linkedPullRequestKey(link) === key)) {
        return prCiOk({ host: target.host, repository: target.repository, number: target.number, wasLinked: false });
      }
      const unlinked = await ports.git.unlinkPullRequest({ ...scope, taskId, key });
      if (!unlinked.ok) return prCiErr(mapGitHubErrorCode(unlinked.error.code), unlinked.error.message);
      return prCiOk({ host: target.host, repository: target.repository, number: target.number, wasLinked: true });
    }

    case "pr.unlinkByState": {
      const input = params as McpBridgeParams<"pr.unlinkByState">;
      const taskId = input.taskId ?? ports.taskId;
      if (!taskId) return prCiErr("invalid_params", "Pass task_id (or threadId) to unlink pull requests.");
      const current = await ports.git.listLinkedPullRequests({ ...scope, taskId });
      if (!current.ok) return prCiErr(mapGitHubErrorCode(current.error.code), current.error.message);
      const wanted = new Set(input.states);
      const matching = current.value.links
        .map((link) => ({ link, normalizedState: normalizeLinkedPrState(link) }))
        .filter((item) => wanted.has(item.normalizedState));
      for (const { link } of matching) {
        const res = await ports.git.unlinkPullRequest({ ...scope, taskId, key: linkedPullRequestKey(link) });
        if (!res.ok) return prCiErr(mapGitHubErrorCode(res.error.code), res.error.message);
      }
      const grouped = new Map<
        string,
        { host: string; repository: string; state: "open" | "closed" | "merged"; numbers: number[] }
      >();
      for (const { link, normalizedState } of matching) {
        const repository = `${link.owner}/${link.repo}`;
        const k = `${link.host.toLowerCase()}/${repository.toLowerCase()}/${normalizedState}`;
        const bucket = grouped.get(k) ?? {
          host: link.host.toLowerCase(),
          repository,
          state: normalizedState,
          numbers: [],
        };
        bucket.numbers.push(link.number);
        grouped.set(k, bucket);
      }
      return prCiOk({
        unlinked: [...grouped.values()],
        unlinkedCount: matching.length,
        remaining: current.value.links.length - matching.length,
      });
    }

    case "pr.links.list": {
      const input = params as McpBridgeParams<"pr.links.list">;
      const taskId = input.taskId ?? ports.taskId;
      if (!taskId) return prCiErr("invalid_params", "Pass task_id (or threadId) to list linked pull requests.");
      let afterPosition: string | undefined;
      if (input.cursor !== undefined) {
        const decoded = decodePrCiCursor(input.cursor, threadLinksCursorSchema);
        if (!decoded.ok) return prCiErr("invalid_params", decoded.message);
        afterPosition = decoded.value.after;
      }
      const current = await ports.git.listLinkedPullRequests({ ...scope, taskId });
      if (!current.ok) return prCiErr(mapGitHubErrorCode(current.error.code), current.error.message);
      const activeWatch = ports.watch ? await ports.watch.getWatch({ ...scope, taskId }).catch(() => null) : null;
      const watchedKey = activeWatch
        ? linkedPullRequestKey({ ...activeWatch.repository, number: activeWatch.number })
        : null;
      const stackPosition = new Map<string, { position: number; size: number }>();
      for (const stack of current.value.stacks) {
        stack.layers.forEach((layer, idx) => {
          stackPosition.set(linkedPullRequestKey(layer), { position: idx + 1, size: stack.layers.length });
        });
      }
      const wanted = input.states && input.states.length > 0 ? new Set(input.states) : null;
      const positionOf = (link: (typeof current.value.links)[number]) =>
        `${String(link.linkedAt).padStart(16, "0")} ${linkedPullRequestKey(link)}`;
      const sorted = current.value.links
        .filter((link) => !wanted || wanted.has(normalizeLinkedPrState(link)))
        .map((link) => ({ link, pos: positionOf(link) }))
        .filter(({ pos }) => afterPosition === undefined || pos > afterPosition)
        .sort((a, b) => (a.pos < b.pos ? -1 : a.pos > b.pos ? 1 : 0));
      const page = sorted.slice(0, PR_CI_THREAD_LINKS_PAGE_SIZE);
      const pageKeys = new Set(page.map(({ link }) => linkedPullRequestKey(link)));
      const pullRequests = page.map(({ link }) => {
        const key = linkedPullRequestKey(link);
        const stack = stackPosition.get(key);
        return {
          host: link.host.toLowerCase(),
          repository: `${link.owner}/${link.repo}`,
          number: link.number,
          url: link.url,
          source: link.origin,
          watching: watchedKey === key && !activeWatch?.paused,
          state: normalizeLinkedPrState(link),
          title: link.title || null,
          headBranch: link.headRefName || null,
          baseBranch: link.baseRefName || null,
          stack: stack ? { kind: "derived" as const, position: stack.position, size: stack.size } : null,
        };
      });
      const chains = current.value.stacks
        .filter((stack) => stack.layers.some((layer) => pageKeys.has(linkedPullRequestKey(layer))))
        .map((stack) => ({
          kind: "derived" as const,
          numbers: stack.layers.map((layer) => layer.number),
        }));
      const nextCursor =
        sorted.length > page.length
          ? encodePrCiCursor({ kind: "thread_links", after: page.at(-1)!.pos } satisfies ThreadLinksCursor)
          : null;
      return prCiOk({ pullRequests, chains, nextCursor });
    }
  }
}

import type { GitHubPullRequest, GitHubPullRequestReviewInboxItem } from "@orvlet/shared";

export type PullRequestListItem = GitHubPullRequest | GitHubPullRequestReviewInboxItem;
export type PullRequestStack = {
  root: GitHubPullRequestReviewInboxItem;
  pullRequests: GitHubPullRequestReviewInboxItem[];
};
export type PullRequestStackProjection = {
  stacks: PullRequestStack[];
  unstacked: GitHubPullRequestReviewInboxItem[];
};

export function isReviewInboxItem(
  item: PullRequestListItem,
): item is GitHubPullRequestReviewInboxItem {
  return "baseRepositoryNameWithOwner" in item && "headRepositoryNameWithOwner" in item;
}

function pullRequestIdentity(item: GitHubPullRequestReviewInboxItem): string {
  return `${item.baseRepositoryNameWithOwner.toLowerCase()}#${item.number}`;
}

export function buildPullRequestStacks(
  items: readonly GitHubPullRequestReviewInboxItem[],
): PullRequestStackProjection {
  const metadata = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const item of items) {
    const identity = pullRequestIdentity(item);
    const signature = JSON.stringify([
      item.baseRefName,
      item.headRefName,
      item.headRepositoryNameWithOwner?.toLowerCase() ?? null,
    ]);
    const previous = metadata.get(identity);
    if (previous !== undefined && previous !== signature) conflicts.add(identity);
    metadata.set(identity, signature);
  }

  const parents = new Map<string, string>();
  const children = new Map<string, GitHubPullRequestReviewInboxItem[]>();

  for (const child of items) {
    if (conflicts.has(pullRequestIdentity(child))) continue;
    const candidates = items.filter(
      (parent) =>
        !conflicts.has(pullRequestIdentity(parent)) &&
        pullRequestIdentity(parent) !== pullRequestIdentity(child) &&
        parent.headRefName === child.baseRefName &&
        parent.headRepositoryNameWithOwner?.toLowerCase() ===
          child.baseRepositoryNameWithOwner.toLowerCase(),
    );
    if (candidates.length !== 1) continue;
    const parent = candidates[0]!;
    const parentIdentity = pullRequestIdentity(parent);
    parents.set(pullRequestIdentity(child), parentIdentity);
    const siblings = children.get(parentIdentity) ?? [];
    siblings.push(child);
    children.set(parentIdentity, siblings);
  }

  const stacks: PullRequestStack[] = [];
  const grouped = new Set<string>();
  for (const root of items) {
    const rootIdentity = pullRequestIdentity(root);
    if (conflicts.has(rootIdentity) || parents.has(rootIdentity)) continue;
    const chain = [root];
    const visited = new Set([rootIdentity]);
    let current = root;
    let ambiguous = false;
    for (;;) {
      const next = children.get(pullRequestIdentity(current)) ?? [];
      if (next.length === 0) break;
      if (next.length !== 1 || visited.has(pullRequestIdentity(next[0]!))) {
        ambiguous = true;
        break;
      }
      current = next[0]!;
      visited.add(pullRequestIdentity(current));
      chain.push(current);
    }
    if (ambiguous || chain.length < 2) continue;
    stacks.push({ root, pullRequests: chain });
    for (const pullRequest of chain) grouped.add(pullRequestIdentity(pullRequest));
  }

  return { stacks, unstacked: items.filter((item) => !grouped.has(pullRequestIdentity(item))) };
}

export type RelatedPullRequest = {
  number: number;
  title: string;
  url: string;
  /** The stack's order: lower numbers sit closer to the base branch. */
  position: number;
  /** Address of the related pull request's diff and checks tabs on GitHub. */
  diffUrl: string;
  checksUrl: string;
};

/**
 * The other pull requests of the stack a pull request belongs to (row 1780), nearest the base first, with
 * the addresses of their diffs and checks; empty when it is not part of a stack in this result set.
 */
export function relatedStackPullRequests(
  projection: PullRequestStackProjection,
  pullRequest: Pick<GitHubPullRequestReviewInboxItem, "number" | "baseRepositoryNameWithOwner">,
): RelatedPullRequest[] {
  const identity = pullRequestIdentity(pullRequest as GitHubPullRequestReviewInboxItem);
  const stack = projection.stacks.find((candidate) => candidate.pullRequests.some((item) => pullRequestIdentity(item) === identity));
  if (!stack) return [];
  return stack.pullRequests.flatMap((item, position) =>
    pullRequestIdentity(item) === identity
      ? []
      : [{ number: item.number, title: item.title, url: item.url, position, diffUrl: `${item.url}/files`, checksUrl: `${item.url}/checks` }],
  );
}

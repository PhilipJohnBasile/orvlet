// Pull requests linked to a task (row 3048, specs/linked-pull-requests.md). Pure: no I/O.
// A task can link several pull requests, including ones in other repositories on the same host. The
// Host stores the links and reads their state; this module owns the shapes and the rules.
import { z } from "zod";
import type { PullRequestLink } from "./pull-request-reference.js";

export type LinkedPullRequestState = "open" | "closed" | "merged" | "settled";
/** How a settled link ended. */
export type LinkedPullRequestEnd = "merged" | "closed";

export const linkedPullRequestSchema = z.object({
  host: z.string().min(1).max(255),
  owner: z.string().min(1).max(100),
  repo: z.string().min(1).max(100),
  number: z.number().int().positive().max(10_000_000),
  url: z.string().min(1).max(600),
  title: z.string().max(500),
  headRefName: z.string().max(1024),
  baseRefName: z.string().max(1024),
  state: z.enum(["open", "closed", "merged", "settled"]),
  endedAs: z.enum(["merged", "closed"]).optional(),
  /** When the pull request was last seen ended (merged or closed), ms since the epoch. */
  endedAt: z.number().optional(),
  checkedAt: z.number().optional(),
  linkedAt: z.number(),
  /** `detected` when found in the task's `gh pr create` output, `manual` when the person linked it. */
  origin: z.enum(["detected", "manual"]),
});
export type LinkedPullRequest = z.infer<typeof linkedPullRequestSchema>;

export interface LinkedPullRequestStack {
  /** Lowest layer first. */
  layers: LinkedPullRequest[];
}

export interface LinkedPullRequestsView {
  links: LinkedPullRequest[];
  /** Chains of two or more links where each layer's base is the previous layer's head, same repository. */
  stacks: LinkedPullRequestStack[];
  /** Links that belong to no stack, in link order. */
  singles: LinkedPullRequest[];
  /** True when every link has ended (merged, closed or settled) and there is at least one. */
  allEnded: boolean;
  /** Links that could not be read on the last refresh, one line each; never persisted. */
  errors?: string[];
}

/** An ended link stays readable on a manual refresh this long before it is settled. */
export const LINKED_PULL_REQUEST_SETTLE_AFTER_MS = 24 * 60 * 60 * 1000;
export const LINKED_PULL_REQUEST_MAX_LINKS = 20;

export const linkedPullRequestKey = (link: Pick<PullRequestLink, "host" | "owner" | "repo" | "number">): string =>
  `${link.host.toLowerCase()}/${link.owner.toLowerCase()}/${link.repo.toLowerCase()}#${link.number}`;

export type LinkedPullRequestRefreshTrigger = "auto" | "manual";

/**
 * Refresh rules by state:
 * - open: read on every refresh;
 * - merged: final, never read again;
 * - closed: read only on a manual refresh (a closed pull request can be reopened), then settles after a day;
 * - settled: never read.
 */
export function shouldReadLinkedPullRequest(link: Pick<LinkedPullRequest, "state">, trigger: LinkedPullRequestRefreshTrigger): boolean {
  if (link.state === "open") return true;
  if (link.state === "closed") return trigger === "manual";
  return false;
}

/**
 * Auto-settle: a merged link settles at once; a closed link settles once it has been closed for a day.
 * A settled link keeps how it ended and is not read again. Returns new objects only for changed links.
 */
export function settleEndedLinks(links: readonly LinkedPullRequest[], now: number): LinkedPullRequest[] {
  return links.map((link) => {
    if (link.state === "merged") return { ...link, state: "settled", endedAs: "merged" };
    if (link.state === "closed" && now - (link.endedAt ?? now) >= LINKED_PULL_REQUEST_SETTLE_AFTER_MS) {
      return { ...link, state: "settled", endedAs: "closed" };
    }
    return link;
  });
}

const sameRepository = (a: LinkedPullRequest, b: LinkedPullRequest): boolean =>
  a.host.toLowerCase() === b.host.toLowerCase() && a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();

export function groupLinkedPullRequests(links: readonly LinkedPullRequest[]): LinkedPullRequestsView {
  const parents = new Map<string, LinkedPullRequest>();
  const children = new Map<string, LinkedPullRequest[]>();
  for (const child of links) {
    const candidates = links.filter(
      (parent) => parent !== child && sameRepository(parent, child) && parent.headRefName !== "" && parent.headRefName === child.baseRefName,
    );
    if (candidates.length !== 1) continue;
    const parent = candidates[0]!;
    parents.set(linkedPullRequestKey(child), parent);
    children.set(linkedPullRequestKey(parent), [...(children.get(linkedPullRequestKey(parent)) ?? []), child]);
  }
  const stacks: LinkedPullRequestStack[] = [];
  const grouped = new Set<string>();
  for (const root of links) {
    if (parents.has(linkedPullRequestKey(root))) continue;
    const layers = [root];
    const seen = new Set([linkedPullRequestKey(root)]);
    for (;;) {
      const next = children.get(linkedPullRequestKey(layers.at(-1)!)) ?? [];
      if (next.length !== 1 || seen.has(linkedPullRequestKey(next[0]!))) break;
      layers.push(next[0]!);
      seen.add(linkedPullRequestKey(next[0]!));
    }
    if (layers.length < 2) continue;
    stacks.push({ layers });
    for (const layer of layers) grouped.add(linkedPullRequestKey(layer));
  }
  const singles = links.filter((link) => !grouped.has(linkedPullRequestKey(link)));
  const ended = (link: LinkedPullRequest) => link.state !== "open";
  return { links: [...links], stacks, singles, allEnded: links.length > 0 && links.every(ended) };
}

/**
 * The header's one-line summary: nothing for no links, `#12` for one, `Stack of 3` for a single stack that
 * covers every link, otherwise the lowest-numbered open review plus the count of the others (`#12 +2`).
 */
export function summarizeLinkedPullRequests(links: readonly LinkedPullRequest[]): string {
  if (links.length === 0) return "";
  const view = groupLinkedPullRequests(links);
  if (links.length === 1) return `#${links[0]!.number}`;
  if (view.stacks.length === 1 && view.singles.length === 0) return `Stack of ${view.stacks[0]!.layers.length}`;
  const lead = links.find((link) => link.state === "open") ?? links[0]!;
  return `#${lead.number} +${links.length - 1}`;
}

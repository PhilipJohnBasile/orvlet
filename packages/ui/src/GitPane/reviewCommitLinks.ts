// Opening commit links from supported code hosts in the Review pane (specs/review-and-diff.md,
// "Commit links from supported hosts"). The decision is pure; the app registers the one handler
// that owns the active workspace, so the Markdown renderer never reaches a service directly.
import {
  parseReviewCommitLink,
  reviewCommitResultSchema,
  type ReviewCommitLink,
  type ReviewCommitResult,
} from "@orvlet/shared";

export type ReviewCommitRoute =
  | { kind: "diff"; sha: string; link: ReviewCommitLink }
  | { kind: "pull-request"; url: string }
  | { kind: "external" };

/** Local commit -> diff pane; unavailable PR commit -> the pull request; anything else -> link route. */
export async function routeReviewCommitLink(input: {
  url: string;
  knownHost?: boolean;
  resolveCommit: (sha: string) => Promise<ReviewCommitResult>;
}): Promise<ReviewCommitRoute> {
  const link = parseReviewCommitLink(input.url, {
    ...(input.knownHost === undefined ? {} : { knownHost: input.knownHost }),
  });
  if (!link) return { kind: "external" };
  let resolved: ReviewCommitResult;
  try {
    resolved = reviewCommitResultSchema.parse(await input.resolveCommit(link.sha));
  } catch {
    // A Host that cannot read the commit is not a reason to hide the user's link.
    return { kind: "external" };
  }
  if (resolved.local && resolved.commit) {
    return { kind: "diff", sha: resolved.commit, link };
  }
  if (link.pullRequestUrl) return { kind: "pull-request", url: link.pullRequestUrl };
  return { kind: "external" };
}

export interface ReviewCommitLinkRequest {
  url: string;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
}

export type ReviewCommitLinkResult = { handled: true } | { handled: false; redirectUrl?: string };

export type ReviewCommitLinkHandler = (
  request: ReviewCommitLinkRequest,
) => Promise<ReviewCommitLinkResult>;

let handler: ReviewCommitLinkHandler | null = null;

/**
 * The app shell registers the handler for its active workspace. The renderer calls
 * `tryOpenReviewCommitLink`; without a handler (web without a host, tests) it reports unhandled and
 * the ordinary link route runs.
 */
export function registerReviewCommitLinkHandler(next: ReviewCommitLinkHandler): () => void {
  handler = next;
  return () => {
    if (handler === next) handler = null;
  };
}

export async function tryOpenReviewCommitLink(
  request: ReviewCommitLinkRequest,
): Promise<ReviewCommitLinkResult> {
  if (!handler) return { handled: false };
  try {
    return await handler(request);
  } catch {
    return { handled: false };
  }
}

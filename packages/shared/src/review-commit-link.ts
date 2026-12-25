// Commit links from supported code hosts (specs/review-and-diff.md, "Commit links from supported
// hosts"). Pure URL parsing: no network, no repository access. A host that the workspace already
// uses may be a self-hosted GitHub/GitLab/Forgejo server, so callers pass `knownHost` for the
// workspace's configured remotes.

export interface ReviewCommitLink {
  /** Lowercase host name, with a non-default port when the address carries one. */
  host: string;
  /** Repository path on the host: `owner/repo`, nested GitLab groups, or Azure's `org/project/_git/repo`. */
  repository: string;
  /** Lowercase, full commit object id. */
  sha: string;
  /** The enclosing pull or merge request when the address is a commit inside one. */
  pullRequestNumber?: number;
  /** Canonical pull request page for `pullRequestNumber`. */
  pullRequestUrl?: string;
}

export interface ParseReviewCommitLinkOptions {
  /** The workspace's configured remotes use this host, so a self-hosted forge may be assumed. */
  knownHost?: boolean;
}

const COMMIT_SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/iu;

function bareHost(host: string): string {
  return host.toLowerCase().replace(/:\d+$/u, "");
}

export function isSupportedReviewForgeHost(host: string): boolean {
  const name = bareHost(host);
  return (
    name === "github.com" ||
    name.endsWith(".ghe.com") ||
    name.split(".").includes("github") ||
    name === "gitlab.com" ||
    name.split(".").includes("gitlab") ||
    name === "bitbucket.org" ||
    name.split(".").includes("bitbucket") ||
    name === "codeberg.org" ||
    name.split(".").includes("forgejo") ||
    name.split(".").includes("gitea") ||
    name === "git.cafe" ||
    name.endsWith(".git.cafe") ||
    name.split(".").includes("gitcafe") ||
    name === "dev.azure.com" ||
    name.endsWith(".dev.azure.com") ||
    name.endsWith(".visualstudio.com")
  );
}

/** Reads supported commit URL forms without contacting a forge. */
export function parseReviewCommitLink(
  value: string,
  options: ParseReviewCommitLinkOptions = {},
): ReviewCommitLink | null {
  let url: URL;
  try { url = new URL(value.trim()); } catch { return null; }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
  if (!options.knownHost && !isSupportedReviewForgeHost(url.host)) return null;
  let repository: string | undefined;
  let sha: string | undefined;
  let number: string | undefined;
  let requestPath: string | undefined;
  const path = url.pathname.replace(/\/$/u, "");
  // Request-scoped commit pages on GitHub/Forgejo, GitLab and Bitbucket.
  const pr = /^(.*?)\/(pull|pull-requests|pulls)\/(\d+)\/commits?\/([0-9a-f]+)$/iu.exec(path);
  const mr = /^(.*?)\/-\/merge_requests\/(\d+)\/(?:commits?\/([0-9a-f]+)|diffs)$/iu.exec(path);
  const azure = /^(.*\/_git\/[^/]+)\/pullrequest\/(\d+)$/iu.exec(path);
  if (pr) {
    [, repository, requestPath, number, sha] = pr;
    requestPath = `${repository}/${requestPath}/${number}`;
  } else if (mr) {
    [, repository, number, sha] = mr;
    sha ??= url.searchParams.get("commit_id") ?? undefined;
    requestPath = `${repository}/-/merge_requests/${number}`;
  } else if (azure) {
    [, repository, number] = azure;
    sha = url.searchParams.get("commit") ?? url.searchParams.get("commitId") ?? undefined;
    requestPath = `${repository}/pullrequest/${number}`;
  } else {
    const commit = /^(.*?)\/(?:-\/)?commits?\/([0-9a-f]+)$/iu.exec(path);
    if (commit) [, repository, sha] = commit;
    // Bitbucket's request overview can select a commit through its `at` parameter.
    const bitbucket = /^(.*?)\/pull-requests\/(\d+)(?:\/commits)?$/iu.exec(path);
    if (bitbucket) {
      [, repository, number] = bitbucket;
      sha = url.searchParams.get("at") ?? undefined;
      requestPath = `${repository}/pull-requests/${number}`;
    }
  }
  if (!repository || !sha || !COMMIT_SHA.test(sha)) return null;
  const parts = repository.replace(/^\//u, "").split("/");
  if (parts.length < 2 || parts.some((part) => !part || part === "." || part === "..")) return null;
  const pullRequestNumber = number ? Number(number) : undefined;
  if (number && (!Number.isSafeInteger(pullRequestNumber) || Number(number) < 1)) return null;
  return {
    host: url.host.toLowerCase(),
    repository: parts.join("/").toLowerCase(),
    sha: sha.toLowerCase(),
    ...(pullRequestNumber && requestPath ? {
      pullRequestNumber,
      pullRequestUrl: `${url.origin}${requestPath}`,
    } : {}),
  };
}

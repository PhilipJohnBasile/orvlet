// A GitHub pull request or issue read by URL, without a clone (specs/github.md, "Viewing a link without cloning", row 2625).

export type GitHubRemoteItemKind = "pull" | "issue";

export interface GitHubRemoteItemRef {
  host: string;
  owner: string;
  repo: string;
  kind: GitHubRemoteItemKind;
  number: number;
}

export interface GitHubRemoteItemComment {
  author: string | null;
  body: string;
  createdAt: string;
  /** Review comments name the file and line they are on. */
  path?: string;
  line?: number;
}

export interface GitHubRemoteItem {
  ref: GitHubRemoteItemRef;
  url: string;
  title: string;
  body: string;
  /** `open`, `closed`, `merged` or `draft`. */
  state: string;
  author: string | null;
  labels: string[];
  createdAt: string;
  updatedAt: string;
  comments: GitHubRemoteItemComment[];
  commentsTruncated: boolean;
  /** Pull requests only. */
  head?: string;
  base?: string;
  diff?: { text: string; truncated: boolean };
  /** True when the item is a pull request; checking it out is a separate, explicit action. */
  checkoutOffered: boolean;
}

const SEGMENT = /^[A-Za-z0-9._-]+$/u;

/** `https://<host>/<owner>/<repo>/pull/<n>` or `/issues/<n>` (a trailing `/files`, query or fragment is ignored). */
export function parseGitHubItemUrl(value: string): GitHubRemoteItemRef | undefined {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password) return undefined;
  const [owner, repo, section, id] = url.pathname.split("/").filter(Boolean);
  if (!owner || !repo || !section || !id || !SEGMENT.test(owner) || !SEGMENT.test(repo)) return undefined;
  const kind = section === "pull" ? "pull" : section === "issues" ? "issue" : undefined;
  const number = /^\d{1,9}$/u.test(id) ? Number.parseInt(id, 10) : 0;
  if (!kind || number <= 0) return undefined;
  return { host: url.hostname.toLowerCase(), owner, repo, kind, number };
}

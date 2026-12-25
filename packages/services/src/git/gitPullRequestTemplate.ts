// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Repository pull request templates and the prefilled compare URL (specs/commit-and-pr-instructions.md,
// specs/worktrees.md "Forgejo and Gitea pull request template lookup", row 3305). Templates are read
// from regular blobs in the committed tree with Git, so remote workspaces resolve them on their own
// Host and no filesystem path or symlink is followed.
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";

/** Forgejo, Gitea, GitHub and GitLab locations, most specific directory first. */
export const PULL_REQUEST_TEMPLATE_PATHS = [
  ".forgejo/PULL_REQUEST_TEMPLATE.md",
  ".forgejo/pull_request_template.md",
  ".gitea/PULL_REQUEST_TEMPLATE.md",
  ".gitea/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  ".gitlab/merge_request_templates/Default.md",
  ".gitlab/merge_request_templates/default.md",
] as const;

export const MAX_TEMPLATE_CHARS = 8_000;
const TREE_LIST_MAX_BYTES = 100 * 1024;
const BLOB_READ_MAX_BYTES = 256 * 1024;

export interface PullRequestTemplate {
  path: string;
  text: string;
  truncated: boolean;
}

/** Reads the first existing regular-blob template from HEAD; null when the repository has none. */
export async function readPullRequestTemplate(
  git: GitCommandProvider,
  workspacePath: string,
): Promise<PullRequestTemplate | null> {
  const listing = await git.run({
    cwd: workspacePath,
    args: ["ls-tree", "-z", "--full-tree", "HEAD", "--", ...PULL_REQUEST_TEMPLATE_PATHS],
    maxOutputBytes: TREE_LIST_MAX_BYTES,
  });
  if (listing.exitCode !== 0 || listing.timedOut || listing.outputTruncated) {
    return null;
  }

  // Only regular blobs (100644 / 100755) count; committed symlinks (120000) and submodules are ignored.
  const objectsByPath = new Map<string, string>();
  for (const record of listing.stdout.split("\0")) {
    const entry = /^100(?:644|755) blob ([0-9a-f]{40,64})\t(.+)$/u.exec(record);
    if (entry?.[1] && entry[2]) {
      objectsByPath.set(entry[2], entry[1]);
    }
  }

  for (const path of PULL_REQUEST_TEMPLATE_PATHS) {
    const objectId = objectsByPath.get(path);
    if (!objectId) continue;
    const blob = await git.run({
      cwd: workspacePath,
      args: ["cat-file", "blob", objectId],
      maxOutputBytes: BLOB_READ_MAX_BYTES,
    });
    const text = blob.stdout.trim();
    if (blob.exitCode !== 0 || blob.timedOut || !text) continue;
    return text.length > MAX_TEMPLATE_CHARS || blob.outputTruncated
      ? { path, text: text.slice(0, MAX_TEMPLATE_CHARS).trimEnd(), truncated: true }
      : { path, text, truncated: false };
  }
  return null;
}

/** The prompt section that keeps the template's structure and ticks only checks that were run. */
export function templatePromptSection(template: PullRequestTemplate): string[] {
  return [
    "",
    `Repository pull request template (${template.path}${template.truncated ? ", truncated" : ""}). Use it as the description's structure: keep every section heading and checklist item in order, fill the sections from the commits and diff, and tick a checklist item ([x]) only when the commits or diff show that check was actually run; leave the others unticked.`,
    "<<<TEMPLATE",
    template.text,
    "TEMPLATE>>>",
  ];
}

/** A prefilled GitHub compare URL, or null when the remote is not a recognizable GitHub URL. */
export function buildGithubCompareUrl(input: {
  remoteUrl: string;
  baseRef: string;
  headRef: string;
  title: string;
  body: string;
}): string | null {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/u.exec(
    input.remoteUrl.trim(),
  );
  if (!match) return null;
  const enc = encodeURIComponent;
  const query = `expand=1&title=${enc(input.title)}&body=${enc(input.body.slice(0, 6_000))}`;
  return `https://github.com/${match[1]}/${match[2]}/compare/${enc(input.baseRef)}...${enc(input.headRef)}?${query}`;
}

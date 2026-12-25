// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Remote branches grouped by remote for the branch picker (specs/branch-picker-remotes.md). Reads only local refs
// (no network); `fetchRemoteBranches` is the explicit, user-started fetch. Remote names may contain a slash.
import type {
  GitFetchRemotesResult,
  GitRemoteBranch,
  GitRemoteBranchGroup,
  GitRemoteBranchListResult,
} from "@orvlet/shared";
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";

const FETCH_TIMEOUT_MS = 30_000;

/** Pure: groups `refs/remotes/...` records under the longest matching remote name; `<remote>/HEAD` is skipped. */
export function groupRemoteBranches(
  remoteNames: readonly string[],
  records: ReadonlyArray<{ refname: string; commitHash: string; commitTimestampMs: number | null }>,
): GitRemoteBranchGroup[] {
  const byLength = [...remoteNames].sort((a, b) => b.length - a.length);
  const groups = new Map<string, GitRemoteBranch[]>(remoteNames.map((name) => [name, []]));
  for (const record of records) {
    const rest = record.refname.replace(/^refs\/remotes\//u, "");
    const remote = byLength.find((name) => rest.startsWith(`${name}/`));
    if (!remote) continue;
    const name = rest.slice(remote.length + 1);
    if (!name || name === "HEAD") continue;
    groups.get(remote)!.push({ name, ref: `${remote}/${name}`, commitHash: record.commitHash || null, commitTimestampMs: record.commitTimestampMs });
  }
  return [...groups.entries()]
    .map(([remote, branches]) => ({ remote, branches: branches.sort((a, b) => a.name.localeCompare(b.name)) }))
    .sort((a, b) => a.remote.localeCompare(b.remote));
}

export async function listRemoteBranches(git: GitCommandProvider, cwd: string): Promise<GitRemoteBranchListResult> {
  const remotes = await git.run({ cwd, args: ["remote"] });
  const names = remotes.exitCode === 0 ? remotes.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : [];
  if (names.length === 0) return { remotes: [] };
  const refs = await git.run({
    cwd,
    args: ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(committerdate:unix)", "refs/remotes"],
    maxOutputBytes: 4 * 1024 * 1024,
  });
  const records = (refs.exitCode === 0 ? refs.stdout.split("\n") : [])
    .filter(Boolean)
    .map((line) => {
      const [refname = "", commitHash = "", unix = ""] = line.split("\0");
      const seconds = Number.parseInt(unix, 10);
      return { refname, commitHash, commitTimestampMs: Number.isFinite(seconds) ? seconds * 1000 : null };
    });
  return { remotes: groupRemoteBranches(names, records) };
}

/** Fetches every remote once, no tags, no prompts; a failure is reported with Git's message and changes nothing else. */
export async function fetchRemoteBranches(git: GitCommandProvider, cwd: string): Promise<GitFetchRemotesResult> {
  try {
    return await fetchRemotes(git, cwd);
  } catch (error) {
    // A repository that wants to run its own programs needs the user's trust decision first. A fetch
    // (above all the background one) must not throw for that: it reports the reason and tries nothing.
    if (error instanceof Error && error.name === "GitRepositoryTrustRequiredError") {
      return { status: "failed", message: "This repository needs a trust decision before Orvlet fetches it. Open the repository, choose whether to trust it, then fetch again." };
    }
    throw error;
  }
}

async function fetchRemotes(git: GitCommandProvider, cwd: string): Promise<GitFetchRemotesResult> {
  const remotes = await git.run({ cwd, args: ["remote"] });
  const names = remotes.exitCode === 0 ? remotes.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : [];
  if (names.length === 0) return { status: "skipped", message: "This repository has no remotes." };
  const failures: string[] = [];
  for (const remote of names) {
    const result = await git.run({
      cwd,
      args: ["fetch", "--no-tags", "--quiet", "--prune", "--", remote],
      timeoutMs: FETCH_TIMEOUT_MS,
      env: { GIT_TERMINAL_PROMPT: "0" },
      // A fetch is a network write the user asked for (the Fetch button, or the background-fetch
      // setting they turned on): it needs the user-action trust level, whose policy allows
      // transports and the user's own credential helpers. The default read level forbids all
      // transports, so every fetch failed with "transport not allowed".
      trust: "user-action",
      workspace: { workspacePath: cwd },
    });
    if (result.exitCode !== 0) failures.push(`${remote}: ${(result.stderr || result.stdout).trim().split("\n").slice(-2).join(" ").slice(0, 300) || "the fetch failed"}`);
  }
  return failures.length === 0 ? { status: "fetched", message: "Fetched the remotes." } : { status: "failed", message: failures.join("; ") };
}

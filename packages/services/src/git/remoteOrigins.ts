// The Git remotes of a repository as comparable keys (specs/shortcuts-and-spotlight.md, "New task by Git
// remote"). Read-only: `git config --get-regexp` over the repository's own configuration, hardened at `read`.
// Raw addresses never leave this function: they can carry user names, passwords or tokens.
import { normalizeGitRemoteOrigin, type GitRemoteOrigin } from "@orvlet/shared";
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";

const MAX_REMOTES = 20;

export async function readRemoteOrigins(
  git: Pick<GitCommandProvider, "run">,
  workspacePath: string,
): Promise<{ origins: GitRemoteOrigin[] }> {
  const result = await git
    .run({
      cwd: workspacePath,
      args: ["config", "--get-regexp", "^remote\\..+\\.url$"],
      timeoutMs: 5_000,
      maxOutputBytes: 64 * 1024,
    })
    .catch(() => null);
  // Exit 1 means no remote is configured; anything else (not a repository, Git missing) gives none too.
  if (!result || result.exitCode !== 0) return { origins: [] };
  const origins: GitRemoteOrigin[] = [];
  const seen = new Set<string>();
  for (const line of result.stdout.split("\n")) {
    const match = /^remote\.(.+)\.url\s+(.+)$/u.exec(line.trim());
    if (!match) continue;
    const origin = normalizeGitRemoteOrigin(match[2]!);
    if (!origin || seen.has(`${match[1]}\0${origin}`)) continue;
    seen.add(`${match[1]}\0${origin}`);
    origins.push({ remote: match[1]!, origin });
    if (origins.length >= MAX_REMOTES) break;
  }
  return { origins };
}

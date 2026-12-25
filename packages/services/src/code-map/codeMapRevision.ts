// The source revision a code map or task context packet records (specs/code-map.md, "Task context
// packets"): Git at read trust, no hooks and no configuration programs. Never throws: a project
// without Git or commits is recorded with the reason.
import type { BriefingGitRunner } from "../project-briefing/projectBriefingGit.js";
import type { StoredCodeRevision } from "./codeMapModel.js";

/**
 * The source revision of a project now. "dirty" compares tracked files with HEAD without refreshing
 * Git's index, so it may be conservative.
 */
export async function observeCodeRevision(run: BriefingGitRunner, root: string): Promise<StoredCodeRevision> {
  const inside = await run(root, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    return { note: inside.code === -1 ? (inside.error ?? "Git was not found.") : "Not a Git repository." };
  }
  const head = await run(root, ["rev-parse", "--verify", "HEAD"]);
  if (head.code !== 0 || !/^[0-9a-f]{40}$/u.test(head.stdout.trim())) return { note: "No commit yet." };
  const branch = await run(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const diff = await run(root, ["diff-index", "--name-only", "HEAD", "--"]);
  const branchName = branch.code === 0 ? branch.stdout.trim() : "";
  return {
    git: head.stdout.trim(),
    ...(branchName && branchName !== "HEAD" ? { branch: branchName } : {}),
    ...(diff.code === 0 ? { dirty: diff.stdout.trim().length > 0 } : {}),
  };
}

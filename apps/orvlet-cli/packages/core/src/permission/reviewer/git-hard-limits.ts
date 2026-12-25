import { classifyPath } from "./hard-limit-paths.js";
import { NOT_LIMITED, limit, type ApprovalReviewerRequestFacts, type ApprovalReviewerHardLimitResult } from "./hard-limit-result.js";
import { GIT_NETWORK_SUBCOMMANDS } from "./hard-limit-tables.js";

export function classifyGit(
  args: readonly string[],
  facts: ApprovalReviewerRequestFacts,
): ApprovalReviewerHardLimitResult {
  // Global options before the subcommand (`git -C dir status`, `git -c k=v push`).
  let index = 0;
  while (index < args.length && args[index]!.startsWith("-")) {
    const option = args[index]!;
    const joined = /^--(git-dir|work-tree|namespace|exec-path)=/.exec(option);
    if (joined) {
      const pathLimit = classifyPath(option.slice(joined[0].length), facts, false);
      if (pathLimit) return pathLimit;
      index += 1;
      continue;
    }
    if (option === "-C" || option === "-c" || option === "--git-dir" || option === "--work-tree") {
      if (option === "-c") return limit("agent_configuration", "git -c");
      const value = args[index + 1];
      if (value !== undefined) {
        const pathLimit = classifyPath(value, facts, false);
        if (pathLimit) return pathLimit;
      }
      index += 2;
      continue;
    }
    index += 1;
  }
  const subcommand = args[index];
  const rest = args.slice(index + 1);
  if (subcommand === undefined) return NOT_LIMITED;
  const has = (...flags: string[]) => rest.some((arg) => flags.includes(arg));
  if (subcommand === "push") {
    if (has("-f", "--force", "--force-with-lease", "--mirror", "--delete", "-d", "--prune")) {
      return limit("destructive_git", "push --force");
    }
    if (rest.some((arg) => arg.startsWith("+") || arg.startsWith("--force"))) {
      return limit("destructive_git", "forced refspec");
    }
    return limit("network_egress", "git push");
  }
  if (GIT_NETWORK_SUBCOMMANDS.has(subcommand)) return limit("network_egress", `git ${subcommand}`);
  if (subcommand === "reset" && has("--hard", "--merge", "--keep")) {
    return limit("destructive_git", "reset --hard");
  }
  if (
    subcommand === "branch" &&
    rest.some((arg) => /^-[a-zA-Z]*D/.test(arg) || arg === "--delete")
  ) {
    return limit("destructive_git", "branch -D");
  }
  if (subcommand === "clean") return limit("destructive_git", "clean");
  if (
    (subcommand === "checkout" || subcommand === "restore") &&
    (has("--", ".") || has("-f", "--force"))
  ) {
    return limit("destructive_git", `${subcommand} discard`);
  }
  if (
    [
      "rebase",
      "filter-branch",
      "filter-repo",
      "reflog",
      "gc",
      "prune",
      "update-ref",
      "replace",
    ].includes(subcommand)
  ) {
    return limit("destructive_git", subcommand);
  }
  if (subcommand === "stash" && rest.some((arg) => arg === "drop" || arg === "clear")) {
    return limit("destructive_git", "stash drop");
  }
  if (subcommand === "tag" && has("-d", "--delete", "-f", "--force")) {
    return limit("destructive_git", "tag delete");
  }
  if (subcommand === "config" || subcommand === "hook" || subcommand === "credential") {
    return limit("agent_configuration", `git ${subcommand}`);
  }
  if (subcommand === "worktree" && rest.some((arg) => arg === "remove" || arg === "prune")) {
    return limit("destructive_git", "worktree remove");
  }
  return NOT_LIMITED;
}

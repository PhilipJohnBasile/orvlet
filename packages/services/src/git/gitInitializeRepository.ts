// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Initialize a non-Git folder as a repository (specs/non-git-projects.md). Runs on the Host that owns
// the folder, with argument arrays, and only for an existing directory that is not already inside a
// repository. The initial commit is empty on purpose: nothing from the folder is staged or committed.
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { GitInitializeRepositoryRequest, GitInitializeRepositoryResult, GitRepositoryClassification } from "@orvlet/shared";
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";

export async function classifyRepositoryFolder(
  git: GitCommandProvider,
  workspacePath: string,
): Promise<GitRepositoryClassification> {
  if (!isAbsolute(workspacePath)) return "missing";
  const info = await stat(workspacePath).catch(() => null);
  if (!info) return "missing";
  if (!info.isDirectory()) return "notDirectory";
  const top = await git.run({ cwd: workspacePath, args: ["rev-parse", "--show-toplevel"] });
  return top.exitCode === 0 && top.stdout.trim() ? "repo" : "initable";
}

export async function initializeRepository(
  git: GitCommandProvider,
  request: GitInitializeRepositoryRequest,
): Promise<GitInitializeRepositoryResult> {
  const classification = await classifyRepositoryFolder(git, request.workspacePath);
  if (classification !== "initable") {
    const message =
      classification === "repo"
        ? "This folder is already inside a Git repository."
        : classification === "notDirectory"
          ? "This path is not a folder."
          : "This folder was not found.";
    return { initialized: false, committed: false, classification, message };
  }
  const init = await git.run({ cwd: request.workspacePath, args: ["init", "--quiet"] });
  if (init.exitCode !== 0) {
    return {
      initialized: false,
      committed: false,
      classification,
      message: `git init failed: ${init.stderr.trim() || "unknown error"}`,
    };
  }
  const commit = await git.run({
    cwd: request.workspacePath,
    args: ["commit", "--allow-empty", "--quiet", "-m", "Initial commit"],
  });
  if (commit.exitCode !== 0) {
    return {
      initialized: true,
      committed: false,
      classification,
      message: `The repository was created, but the initial commit failed: ${commit.stderr.trim() || "set user.name and user.email in Git"}`,
    };
  }
  return { initialized: true, committed: true, classification, message: "Initialized an empty repository with an initial commit." };
}

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 JetBrains s.r.o.
// Modified by Orvlet: adapted from ThinkRail apps/web/src/panels/shipActions.ts (JetBrains/thinkrail at
// ebf5b9611c02aafb43cca936fe4e8d05d7f8997f, Apache-2.0). Rewritten over Orvlet's GitHubPullRequest facts; translator, review and settle arms removed.
// PR follow-up actions (specs/pr-follow-up-actions.md): which actions the pull request section offers
// for the current branch and pull request, as pure data. Orvlet never force-pushes: a diverged branch
// offers a copyable rebase command and an "ask the agent" prompt instead.

export type PullRequestFollowUpId = "push" | "sync" | "ready" | "reopen" | "deleteRemote";

export interface PullRequestFollowUpAction {
  id: PullRequestFollowUpId;
  label: string;
  tone: "primary" | "warning" | "neutral" | "danger";
}

export interface PullRequestFollowUpFacts {
  /** Pull request for the branch; null when none. */
  pullRequest: { state: "open" | "closed" | "merged"; isDraft: boolean } | null;
  /** Commits the checkout has that origin's branch lacks; undefined when unknown. */
  ahead?: number;
  /** Commits origin's branch has that the checkout lacks; undefined when unknown. */
  behind?: number;
  /** The branch exists on origin; null when origin was unreachable. */
  published: boolean | null;
  /** The checkout is on the pull request's base branch. */
  onBase: boolean;
}

export function derivePullRequestFollowUps(facts: PullRequestFollowUpFacts): PullRequestFollowUpAction[] {
  const { pullRequest, onBase } = facts;
  if (!pullRequest || onBase || facts.published === null) return [];
  const actions: PullRequestFollowUpAction[] = [];
  const ahead = facts.ahead ?? 0;
  const behind = facts.behind ?? 0;
  if (pullRequest.state === "open") {
    if (behind > 0) actions.push({ id: "sync", label: "Branch diverged", tone: "warning" });
    else if (ahead > 0) actions.push({ id: "push", label: `Push updates (${ahead})`, tone: "primary" });
    if (pullRequest.isDraft) actions.push({ id: "ready", label: "Mark ready for review", tone: "primary" });
  }
  if (pullRequest.state === "closed") actions.push({ id: "reopen", label: "Reopen pull request", tone: "neutral" });
  if ((pullRequest.state === "merged" || pullRequest.state === "closed") && facts.published) {
    actions.push({ id: "deleteRemote", label: "Delete remote branch", tone: "danger" });
  }
  return actions;
}

/** Branch names that are safe to paste into a shell word; anything else gets no copyable command. */
const SHELL_INERT = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;

export function isShellInertBranch(branch: string): boolean {
  return SHELL_INERT.test(branch) && !branch.includes("..") && !branch.endsWith(".lock");
}

/** `git pull --rebase origin <branch>`, or null when the branch name is not shell-inert. */
export function syncCommand(branch: string): string | null {
  return isShellInertBranch(branch) ? `git pull --rebase origin ${branch}` : null;
}

function commits(count: number): string {
  return `${count} commit${count === 1 ? "" : "s"}`;
}

/** Text for the agent composer when the branch diverged; the user edits and sends it. */
export function integratePrompt(branch: string, ahead: number, behind: number): string {
  const missing = `\`origin/${branch}\` has ${behind > 0 ? commits(behind) : "commits"} this checkout doesn't`;
  return [
    ahead > 0
      ? `${missing}, and the local branch has ${commits(ahead)} it doesn't, so a plain push is rejected.`
      : `${missing} yet.`,
    "Integrate the remote commits into the local branch (rebase onto them or merge them) and resolve any conflicts, without force-pushing and without dropping either side's commits. Don't push; I'll push once the branch is integrated.",
  ].join("\n\n");
}

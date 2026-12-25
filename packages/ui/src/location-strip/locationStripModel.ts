// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/**
 * Pure derivation for the captioned location strip (specs/location-strip.md): which values the
 * Project, Workspace, Branch, Remote and Pull request segments show, and the single next
 * delivery step each of the Remote and Pull request segments offers.
 */

export type RemoteStepId = "publish" | "push" | "sync";
export type PullRequestStepId =
  | "fix-with-agent"
  | "ready-for-review"
  | "merge"
  | "open-pr";
export type LocationStepId = RemoteStepId | PullRequestStepId;

export type ChecksVerdict = "failing" | "pending" | "passed" | "none";

export interface LocationStripRemoteInput {
  /** False when the repository has no remote to publish to. */
  hasRemote: boolean;
  /** True when the remote already has this branch (a tracking branch exists). */
  published: boolean;
  ahead: number;
  behind: number;
}

export interface LocationStripPullRequestInput {
  number: number;
  state: "open" | "closed" | "merged";
  isDraft: boolean;
  /** GitHub `mergeable` value, for example "MERGEABLE" or "CONFLICTING". */
  mergeable: string | null;
  checks: ChecksVerdict;
}

export interface LocationStripInput {
  projectName: string;
  workspaceName: string;
  branch: string | null;
  /** The real checkout folder, named by the Workspace and Branch segment tooltips. */
  checkoutPath?: string;
  /** The ref the branch was based on; the Branch caption reads "from <base>" when known. */
  baseRef?: string | null;
  remote: LocationStripRemoteInput | null;
  /** `undefined` means the pull request is not known; `null` means there is none. */
  pullRequest?: LocationStripPullRequestInput | null;
  /** Commits on the branch beyond its base; `undefined` when unknown (treated as publishable). */
  commitsAheadOfBase?: number;
}

export interface LocationStep {
  id: LocationStepId;
  label: string;
}

export interface LocationSegment {
  id: "project" | "workspace" | "branch" | "remote" | "pull-request";
  caption: string;
  value: string;
  /** The primary next step, shown as the split button's main action. */
  primary: LocationStep | null;
  /** Further steps listed in the split button's menu. */
  more: LocationStep[];
}

const STEP_LABELS: Record<LocationStepId, string> = {
  publish: "Publish",
  push: "Push",
  sync: "Sync",
  "fix-with-agent": "Fix with agent",
  "ready-for-review": "Ready for review",
  merge: "Merge",
  "open-pr": "Open PR",
};

function step(id: LocationStepId, count?: number): LocationStep {
  const base = STEP_LABELS[id];
  return { id, label: id === "push" && count && count > 0 ? `${base} ${count}` : base };
}

function isBaseBranch(input: LocationStripInput): boolean {
  const branch = input.branch?.trim();
  const base = input.baseRef?.trim();
  return Boolean(branch && base && (branch === base || `origin/${branch}` === base));
}

/** The Remote segment's next step: Publish, Push N or Sync, never a force. */
export function deriveRemoteStep(input: LocationStripInput): LocationStep | null {
  const remote = input.remote;
  if (!remote || !remote.hasRemote || !input.branch?.trim()) return null;
  if (remote.behind > 0) return step("sync");
  if (!remote.published) {
    return (input.commitsAheadOfBase ?? 1) > 0 ? step("publish") : null;
  }
  if (remote.ahead > 0) return step("push", remote.ahead);
  return null;
}

export function summariseChecks(states: ReadonlyArray<string>): ChecksVerdict {
  const relevant = states.filter((state) => state !== "skipping");
  if (relevant.length === 0) return "none";
  if (relevant.some((state) => state === "fail" || state === "cancel")) return "failing";
  if (relevant.some((state) => state === "pending")) return "pending";
  return "passed";
}

/**
 * The Pull request segment's steps in priority order: the first is the primary. While the branch
 * is ahead of or behind its remote the PR has no primary, because the Remote step comes first and
 * merging would skip unpushed commits. A branch that is its own base gets no PR actions.
 */
export function derivePullRequestSteps(input: LocationStripInput): LocationStep[] {
  if (!input.remote || !input.branch?.trim() || isBaseBranch(input)) return [];
  const pr = input.pullRequest;
  if (pr === undefined) return [];
  const diverged = input.remote.behind > 0 || input.remote.ahead > 0 || !input.remote.published;
  if (pr === null) {
    if (diverged) return [];
    return (input.commitsAheadOfBase ?? 0) > 0 ? [step("open-pr")] : [];
  }
  if (pr.state !== "open" || diverged) return [];
  const steps: LocationStep[] = [];
  if (pr.checks === "failing") steps.push(step("fix-with-agent"));
  if (pr.isDraft) steps.push(step("ready-for-review"));
  if (!pr.isDraft && pr.mergeable === "MERGEABLE" && pr.checks !== "failing") {
    steps.push(step("merge"));
  }
  return steps;
}

function remoteValue(input: LocationStripInput): string {
  const remote = input.remote;
  if (!remote || !remote.hasRemote) return "No remote";
  if (!remote.published) return "Not published";
  if (remote.ahead > 0 && remote.behind > 0) return `↑${remote.ahead} ↓${remote.behind}`;
  if (remote.ahead > 0) return `↑${remote.ahead}`;
  if (remote.behind > 0) return `↓${remote.behind}`;
  return "In sync";
}

function pullRequestValue(input: LocationStripInput): string {
  const pr = input.pullRequest;
  if (!pr) return isBaseBranch(input) ? "On base" : "No PR";
  if (pr.state === "merged") return `Merged #${pr.number}`;
  if (pr.state === "closed") return `Closed #${pr.number}`;
  return pr.isDraft ? `Draft #${pr.number}` : `#${pr.number}`;
}

export function buildLocationSegments(input: LocationStripInput): LocationSegment[] {
  const remoteStep = deriveRemoteStep(input);
  const prSteps = derivePullRequestSteps(input);
  const base = input.baseRef?.trim();
  const segments: LocationSegment[] = [
    { id: "project", caption: "Project", value: input.projectName, primary: null, more: [] },
    { id: "workspace", caption: "Workspace", value: input.workspaceName, primary: null, more: [] },
  ];
  if (input.branch?.trim()) {
    segments.push({
      id: "branch",
      caption: base && !isBaseBranch(input) ? `Branch · from ${base}` : "Branch",
      value: input.branch.trim(),
      primary: null,
      more: [],
    });
  }
  if (input.remote) {
    segments.push({
      id: "remote",
      caption: "Remote",
      value: remoteValue(input),
      primary: remoteStep,
      more: [],
    });
  }
  if (input.remote && input.pullRequest !== undefined) {
    segments.push({
      id: "pull-request",
      caption: "Pull request",
      value: pullRequestValue(input),
      primary: prSteps[0] ?? null,
      more: prSteps.slice(1),
    });
  }
  return segments;
}

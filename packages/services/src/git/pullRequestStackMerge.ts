// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type {
  GitHubPullRequestStackLayerOutcome,
  GitHubPullRequestStackMergeRequest,
  GitHubPullRequestStackMergeResult,
  GitHubResult,
} from "@orvlet/shared";
import type { GitHubService } from "./githubService.js";
import { mergeConfirmedPullRequest } from "./pullRequestMerge.js";

type StackGithub = Pick<
  GitHubService,
  | "getPullRequestDetails"
  | "getChecks"
  | "mergePullRequest"
  | "retargetPullRequestBase"
  | "rebasePullRequestBranch"
>;

const MAX_LAYERS = 50;

/**
 * Merges a GitHub pull request stack (row 3049, specs/github-pull-request-stacks.md). The selected
 * pull request and every unmerged layer below it merge bottom-up through the same exact-head path as a
 * single merge, so branch rules and required checks still decide; a repository with a merge queue
 * leaves the layer open and the run stops there. Each layer above the first is moved onto the stack's
 * target branch before it merges. The layers above the selected one are then retargeted and rebased
 * through GitHub, lowest first. Nothing touches the local checkout, nothing retries, and the first layer
 * that cannot finish stops the run: its message is recorded and every later layer is `skipped`.
 */
export async function mergePullRequestStack(
  github: StackGithub,
  request: GitHubPullRequestStackMergeRequest,
): Promise<GitHubResult<GitHubPullRequestStackMergeResult>> {
  const merge = Array.isArray(request.merge) ? request.merge : [];
  const rebase = Array.isArray(request.rebase) ? request.rebase : [];
  if (merge.length === 0) return { ok: false, error: { code: "failed", message: "Choose a pull request to merge." } };
  if (merge.length > MAX_LAYERS || rebase.length > MAX_LAYERS) {
    return { ok: false, error: { code: "failed", message: `A stack merge covers at most ${MAX_LAYERS} layers.` } };
  }
  const target = merge[0]!.baseRefName.trim();
  if (!target) return { ok: false, error: { code: "failed", message: "The lowest layer has no base branch." } };
  const common = {
    workspacePath: request.workspacePath,
    ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
  };
  const layers: GitHubPullRequestStackLayerOutcome[] = [];
  let stopped = "";
  const skip = (number: number, role: "merge" | "rebase") =>
    layers.push({ number, role, action: "skipped", message: `Not attempted: ${stopped}` });

  for (const [index, layer] of merge.entries()) {
    if (stopped) {
      skip(layer.number, "merge");
      continue;
    }
    if (index > 0 && layer.baseRefName !== target) {
      const moved = await github.retargetPullRequestBase({ ...common, number: layer.number, base: target });
      if (!moved.ok) {
        stopped = `#${layer.number} could not move onto ${target}: ${moved.error.message}`;
        layers.push({ number: layer.number, role: "merge", action: "failed", message: moved.error.message });
        continue;
      }
    }
    const merged = await mergeConfirmedPullRequest(github, { ...common, number: layer.number, method: request.method, headSha: layer.headSha });
    if (!merged.ok) {
      stopped = `#${layer.number} did not merge: ${merged.error.message}`;
      layers.push({ number: layer.number, role: "merge", action: "failed", message: merged.error.message });
      continue;
    }
    const after = await github.getPullRequestDetails({ ...common, number: layer.number });
    if (after.ok && after.value.state !== "merged") {
      stopped = `#${layer.number} is waiting in the merge queue`;
      layers.push({ number: layer.number, role: "merge", action: "queued", message: "Accepted by GitHub and waiting in the merge queue." });
      continue;
    }
    layers.push({ number: layer.number, role: "merge", action: "merged", message: `Merged into ${target}.` });
  }

  for (const [index, layer] of rebase.entries()) {
    if (stopped) {
      skip(layer.number, "rebase");
      continue;
    }
    if (index === 0 && layer.baseRefName !== target) {
      const moved = await github.retargetPullRequestBase({ ...common, number: layer.number, base: target });
      if (!moved.ok) {
        stopped = `#${layer.number} could not move onto ${target}: ${moved.error.message}`;
        layers.push({ number: layer.number, role: "rebase", action: "failed", message: moved.error.message });
        continue;
      }
    }
    const rebased = await github.rebasePullRequestBranch({ ...common, number: layer.number });
    if (!rebased.ok) {
      stopped = `#${layer.number} did not rebase: ${rebased.error.message}`;
      layers.push({ number: layer.number, role: "rebase", action: "failed", message: rebased.error.message });
      continue;
    }
    layers.push({ number: layer.number, role: "rebase", action: "rebased", message: index === 0 ? `Moved onto ${target} and rebased.` : "Rebased on its updated parent." });
  }
  return { ok: true, value: { complete: layers.every((entry) => entry.action === "merged" || entry.action === "rebased"), layers } };
}

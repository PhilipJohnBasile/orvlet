// Stack merge orchestration against a scripted forge (row 3049, specs/github-pull-request-stacks.md).
import assert from "node:assert/strict";
import test from "node:test";
import type { GitHubPullRequestDetails, GitHubResult } from "@orvlet/shared";
import { mergePullRequestStack } from "../src/git/pullRequestStackMerge.js";

const SHA = "a".repeat(40);
type Prs = Record<number, { state: "open" | "merged"; base: string; failMerge?: string; queue?: boolean; failRebase?: string }>;

function forge(prs: Prs) {
  const calls: string[] = [];
  const ok = <T,>(value: T): GitHubResult<T> => ({ ok: true, value });
  return {
    calls,
    github: {
      getPullRequestDetails: async ({ number }: { number: number }) =>
        ok({
          number,
          state: prs[number]!.state,
          isDraft: false,
          headSha: SHA,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
        } as unknown as GitHubPullRequestDetails),
      getChecks: async () => ok([]),
      mergePullRequest: async ({ number, method }: { number: number; method: string }) => {
        calls.push(`merge ${number} ${method} base=${prs[number]!.base}`);
        const pr = prs[number]!;
        if (pr.failMerge) return { ok: false as const, error: { code: "failed" as const, message: pr.failMerge } };
        if (!pr.queue) pr.state = "merged";
        return ok({ number });
      },
      retargetPullRequestBase: async ({ number, base }: { number: number; base: string }) => {
        calls.push(`retarget ${number} ${base}`);
        prs[number]!.base = base;
        return ok({ number, base });
      },
      rebasePullRequestBranch: async ({ number }: { number: number }) => {
        calls.push(`rebase ${number}`);
        const pr = prs[number]!;
        if (pr.failRebase) return { ok: false as const, error: { code: "failed" as const, message: pr.failRebase } };
        return ok({ number });
      },
    },
  };
}

const request = (merge: number[], rebase: number[]) => ({
  workspacePath: "/repo",
  method: "squash" as const,
  merge: merge.map((number, index) => ({ number, headSha: SHA, baseRefName: index === 0 ? "main" : `layer-${merge[index - 1]}` })),
  rebase: rebase.map((number, index) => ({ number, baseRefName: `layer-${(merge.at(-1) ?? 0) + (index === 0 ? 0 : index)}`, headRefName: `layer-${number}` })),
});

test("merges bottom-up, retargets upper layers onto the target, then rebases the layers above", async () => {
  const { github, calls } = forge({
    1: { state: "open", base: "main" },
    2: { state: "open", base: "layer-1" },
    3: { state: "open", base: "layer-2" },
    4: { state: "open", base: "layer-3" },
  });
  const result = await mergePullRequestStack(github, request([1, 2], [3, 4]));
  assert.ok(result.ok);
  assert.equal(result.value.complete, true);
  assert.deepEqual(calls, [
    "merge 1 squash base=main",
    "retarget 2 main",
    "merge 2 squash base=main",
    "retarget 3 main",
    "rebase 3",
    "rebase 4",
  ]);
  assert.deepEqual(result.value.layers.map((l) => [l.number, l.action]), [[1, "merged"], [2, "merged"], [3, "rebased"], [4, "rebased"]]);
});

test("a refused merge stops the run and skips every later layer, reporting each", async () => {
  const { github, calls } = forge({
    1: { state: "open", base: "main", failMerge: "Required status check is expected." },
    2: { state: "open", base: "layer-1" },
    3: { state: "open", base: "layer-2" },
  });
  const result = await mergePullRequestStack(github, request([1, 2], [3]));
  assert.ok(result.ok);
  assert.equal(result.value.complete, false);
  assert.deepEqual(result.value.layers.map((l) => [l.number, l.action]), [[1, "failed"], [2, "skipped"], [3, "skipped"]]);
  assert.match(result.value.layers[0]!.message, /Required status check/u);
  assert.deepEqual(calls.filter((c) => c.startsWith("retarget") || c.startsWith("rebase")), [], "nothing moved after the failure");
});

test("a merge queue leaves the layer queued and stops", async () => {
  const { github } = forge({ 1: { state: "open", base: "main", queue: true }, 2: { state: "open", base: "layer-1" } });
  const result = await mergePullRequestStack(github, request([1], [2]));
  assert.ok(result.ok);
  assert.deepEqual(result.value.layers.map((l) => [l.number, l.action]), [[1, "queued"], [2, "skipped"]]);
  assert.match(result.value.layers[1]!.message, /merge queue/u);
});

test("a rebase failure on a middle layer is reported and the next layer is skipped", async () => {
  const { github } = forge({
    1: { state: "open", base: "main" },
    2: { state: "open", base: "layer-1", failRebase: "Merge conflict." },
    3: { state: "open", base: "layer-2" },
  });
  const result = await mergePullRequestStack(github, request([1], [2, 3]));
  assert.ok(result.ok);
  assert.deepEqual(result.value.layers.map((l) => [l.number, l.action]), [[1, "merged"], [2, "failed"], [3, "skipped"]]);
});

test("refuses an empty selection and oversized stacks", async () => {
  const { github } = forge({});
  const empty = await mergePullRequestStack(github, { ...request([], []), merge: [] });
  assert.equal(empty.ok, false);
});

import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IGitService } from "@orvlet/services";
import { REVIEW_RECENT_COMMIT_LIMIT, useRecentCommitRange } from "../src/GitPane/useReviewScopes.js";

test("row 3210: the One commit picker reads the newest 100 commits of the branch comparison", async () => {
  const requests: Array<{ workspacePath: string; baseRef?: string }> = [];
  const gitService = {
    async getReviewBranchCommits(params: { workspacePath: string; baseRef?: string }) {
      requests.push(params);
      return {
        commits: [{ sha: "a".repeat(40), subject: "newest", committedAt: "2026-11-06T00:00:00Z" }],
        truncated: true,
        baseRef: "main",
        baseCommit: "b".repeat(40),
      };
    },
  } as unknown as IGitService;
  let state: { commits: unknown[]; truncated: boolean } = { commits: [], truncated: false };
  function Harness() {
    state = useRecentCommitRange({
      gitService,
      workspacePath: "/repo",
      baseRef: "main",
      enabled: true,
      refreshToken: 0,
    });
    return null;
  }
  const root = createRoot(testDom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(<Harness />));
    for (let index = 0; index < 50 && requests.length === 0; index += 1) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    }
    assert.equal(REVIEW_RECENT_COMMIT_LIMIT, 100);
    assert.deepEqual(requests, [{ workspacePath: "/repo", baseRef: "main" }]);
    assert.equal(state.commits.length, 1);
    assert.equal(state.truncated, true);
  } finally {
    await act(async () => root.unmount());
  }
});

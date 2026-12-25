// Row 2106 (specs/review-and-diff.md, "Scope failures"): the revision scope hook keeps the chosen
// scope and its last good list when a refresh times out (one notice per failing streak) and reports a
// vanished commit so the pane can reset to the branch scope.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IGitService } from "@orvlet/services";
import { SCOPE_KEPT_NOTICE } from "../src/GitPane/reviewScopes.js";
import { useRevisionScope, type ReviewScopeState } from "../src/GitPane/useReviewScopes.js";

const DIFF = { label: "commit abc1234 (x)", files: [{ path: "a.txt", kind: "modified", added: 1, removed: 0, binary: false, patch: "@@ -1 +1,2 @@\n a\n+b\n" }] };

async function settle(predicate: () => boolean, label: string) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  assert.fail(label);
}

test("a timeout keeps the last good list with one notice per streak; a vanished commit is reported", async () => {
  const outcomes: Array<"ok" | "timeout" | "vanished"> = ["ok", "timeout", "timeout", "ok", "vanished"];
  let call = 0;
  const gitService = {
    getRevisionReviewDiff: async () => {
      const outcome = outcomes[call++]!;
      if (outcome === "ok") return DIFF;
      if (outcome === "timeout") throw new Error("Git timed out after 10 s.");
      throw new Error('"abc1234" is not a branch or commit in this repository.');
    },
  } as unknown as IGitService;
  let latest: ReviewScopeState | null = null;
  function Harness({ token }: { token: number }) {
    latest = useRevisionScope({ gitService, workspacePath: "/repo", sourceId: "commit", target: "abc1234", refreshToken: token });
    return null;
  }
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const render = (token: number) => act(async () => root.render(<Harness token={token} />));
  await render(0);
  await settle(() => latest?.status === "ready" && call === 1, "first load");
  assert.equal(latest!.notice, undefined);

  await render(1);
  await settle(() => call === 2 && latest?.status === "ready" && latest.notice !== undefined, "first timeout keeps the list");
  assert.equal(latest!.notice, SCOPE_KEPT_NOTICE);
  assert.ok(latest!.dataset, "the last good list is kept");

  await render(2);
  await settle(() => call === 3 && latest?.status === "ready" && latest.notice === undefined, "second timeout stays quiet");
  assert.ok(latest!.dataset);

  await render(3);
  await settle(() => call === 4 && latest?.status === "ready" && latest.notice === undefined, "success clears the streak");

  await render(4);
  await settle(() => call === 5 && latest?.status === "error", "vanished commit");
  assert.equal(latest!.vanished, true);
  assert.equal(latest!.dataset, null);
  await act(async () => root.unmount());
});

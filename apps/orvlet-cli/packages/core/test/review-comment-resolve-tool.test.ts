// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/review-comment-resolve-tool.test.ts
// ReviewCommentResolve (specs/review-feedback.md, "Review conversations") against a fake port.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ReviewCommentResolveOutputSchema,
  ReviewCommentResolveUnavailableError,
  type ReviewCommentResolvePort,
} from "@orvlet/contracts";
import { formatReviewCommentResolveModelContent, reviewCommentResolveToolEntry } from "../src/tool/handlers/review-comment-resolve.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.ts";

function context(port?: ReviewCommentResolvePort): ToolExecutionContext {
  return {
    toolCallId: "call_1",
    traceId: "trace_1",
    abortSignal: new AbortController().signal,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    sessionId: "chat_review",
    ...(port ? { reviewCommentResolvePort: port } : {}),
  } as unknown as ToolExecutionContext;
}

test("the tool is registered only where the Host keeps review comments", () => {
  const names = (flag: boolean | undefined) => {
    const out: string[] = [];
    registerBuiltInTools({ register: (entry: ToolEntry) => out.push(entry.metadata.name) }, flag === undefined ? {} : { includeReviewCommentResolve: flag });
    return out;
  };
  assert.ok(names(true).includes("ReviewCommentResolve"));
  assert.ok(!names(false).includes("ReviewCommentResolve"));
  assert.ok(!names(undefined).includes("ReviewCommentResolve"));
});

test("the asking session, not the model, is sent to the Host with the review task and ids", async () => {
  const calls: unknown[] = [];
  const port: ReviewCommentResolvePort = {
    async resolve(input) {
      calls.push({ sessionId: input.sessionId, reviewTaskId: input.reviewTaskId, ids: input.ids });
      return { resolved: ["c1"], refused: [{ id: "c2", reason: "This comment was not delivered to this chat." }] };
    },
  };
  const output = ReviewCommentResolveOutputSchema.parse(
    await reviewCommentResolveToolEntry.handler({ reviewTaskId: "task-1", ids: ["c1", "c2"] }, context(port)),
  );
  assert.deepEqual(calls, [{ sessionId: "chat_review", reviewTaskId: "task-1", ids: ["c1", "c2"] }]);
  assert.equal(output.status, "success");
  assert.equal(formatReviewCommentResolveModelContent(output), "Resolved 1 review comment(s): c1.\nNot resolved c2: This comment was not delivered to this chat.");
});

test("a missing port, an older Host and a failure are reported, not thrown", async () => {
  const none = ReviewCommentResolveOutputSchema.parse(await reviewCommentResolveToolEntry.handler({ reviewTaskId: "t", ids: ["c"] }, context()));
  assert.equal(none.status, "unavailable");
  const old = ReviewCommentResolveOutputSchema.parse(
    await reviewCommentResolveToolEntry.handler({ reviewTaskId: "t", ids: ["c"] }, context({ resolve: async () => { throw new ReviewCommentResolveUnavailableError(); } })),
  );
  assert.equal(old.status, "unavailable");
  const failed = ReviewCommentResolveOutputSchema.parse(
    await reviewCommentResolveToolEntry.handler({ reviewTaskId: "t", ids: ["c"] }, context({ resolve: async () => { throw new Error("boom"); } })),
  );
  assert.deepEqual([failed.status, failed.error], ["failed", "boom"]);
});

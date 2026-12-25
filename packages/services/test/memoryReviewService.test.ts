// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/memoryReviewService.test.ts
// The Host memory service relays Settings review and revisions to the CLI's management agent
// (specs/memory-review-corrections.md): only project folder ids pass, the agent's answers are
// returned as they are, and without an agent (a remote workspace window) the review is unavailable.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletMemoryReviewResult, OrvletMemoryReviseParams } from "@orvlet/shared";
import { createMemoryService } from "../src/memory/memoryService.js";
import { PROJECT_MEMORY_REVIEW_UNAVAILABLE_ERROR_CODE } from "../src/memory/memory.js";

const FOLDER = "orvlet-0123456789abcdef";

test("review and revisions go to the management agent with the folder id", async () => {
  const reviewed: string[] = [];
  const revised: OrvletMemoryReviseParams[] = [];
  const service = createMemoryService({
    reviewAgent: {
      reviewProjectMemory: async ({ folderId }) => {
        reviewed.push(folderId);
        return { folderId, today: "2026-10-09", revision: 1, memories: [], replaced: [], exclusions: [], truncated: false } satisfies OrvletMemoryReviewResult;
      },
      reviseProjectMemory: async (params) => {
        revised.push(params);
        return { message: "Deleted.", revision: 2 };
      },
    },
  });
  assert.equal((await service.reviewProjectMemory({ workspaceId: FOLDER })).revision, 1);
  assert.deepEqual(reviewed, [FOLDER]);
  const result = await service.reviseProjectMemory({ workspaceId: FOLDER, revision: { action: "delete", names: ["tokyo-trip"] } });
  assert.deepEqual(result, { message: "Deleted.", revision: 2 });
  assert.deepEqual(revised, [{ folderId: FOLDER, revision: { action: "delete", names: ["tokyo-trip"] } }]);
  for (const workspaceId of ["../x-0123456789abcdef", "project", "a/b-0123456789abcdef", "UPPER-0123456789abcdef"]) {
    await assert.rejects(service.reviewProjectMemory({ workspaceId }), /Invalid Project Memory path/u, workspaceId);
  }
  assert.equal(reviewed.length, 1, "refused ids never reach the agent");
});

test("without a management agent the review is unavailable", async () => {
  const service = createMemoryService();
  await assert.rejects(service.reviewProjectMemory({ workspaceId: FOLDER }), (error: unknown) => {
    assert.equal((error as { code?: unknown }).code, PROJECT_MEMORY_REVIEW_UNAVAILABLE_ERROR_CODE);
    assert.match((error as Error).message, /available for memories on this Mac/u);
    return true;
  });
  await assert.rejects(service.reviseProjectMemory({ workspaceId: FOLDER, revision: { action: "restore", name: "x" } }));
});

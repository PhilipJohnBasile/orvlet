// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { prCiInputSchemas, runPrCiTool } from "../src/mcp-serve/pr-ci-tools.js";

test("native stack auto-merge preserves the confirmed head across the MCP bridge", async () => {
  const expectedHeadSha = "a".repeat(40);
  const input = { number: 3, expectedHeadSha, auto: true, stack: true };
  const parsed = prCiInputSchemas.pull_request_merge.parse(input);
  const result = await runPrCiTool(
    "pull_request_merge",
    parsed,
    { name: "Test", version: "1" },
    async (method, params) => {
      assert.equal(method, "pr.merge");
      assert.deepEqual(params, input);
      throw new Error("Approval refused");
    },
  ).catch((error: unknown) => error);
  assert.match(String(result), /Approval refused/u);
  assert.equal(prCiInputSchemas.pull_request_merge.safeParse({ ...input, expectedHeadSha: "" }).success, false);
});

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/plan-step-review.row2028.test.ts
// Row 2028 (specs/plan-step-review.md): the step reviewer's tool allowlist is read-only. It is offered
// Read, Grep, Glob, Bash and the four spec read tools and nothing else (no Write, Edit, spec writes,
// MCP, web or subagent tools), runs inside the workspace, and the loop honours the allowlist.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ModelToolCall, ModelToolContract } from "@orvlet/contracts";
import { PLAN_STEP_REVIEW_TOOL_NAMES } from "@orvlet/shared/plan-step-review";
import {
  checkChangeReviewToolCall,
  runChangeReviewLoop,
  selectChangeReviewTools,
  type ChangeReviewGenerateResult,
} from "../src/review/change-review-loop.ts";

const ALL_TOOLS: ModelToolContract[] = [
  "Read", "Grep", "Glob", "Bash", "Write", "Edit", "WebFetch", "Agent", "mcp__github__create_issue",
  "SpecGrep", "SpecGet", "SpecSlice", "SpecValidate", "SpecCreate", "SpecEditFrontmatter", "lsp_diagnostics",
].map((name) => ({ name, description: name, inputSchema: { type: "object" } }) as ModelToolContract);

const call = (name: string, input: Record<string, unknown>, id = `call-${name}`): ModelToolCall => ({ id, name, input }) as ModelToolCall;

test("the plan-step allowlist offers read tools and the spec reads, never a writer", () => {
  const names = selectChangeReviewTools(ALL_TOOLS, PLAN_STEP_REVIEW_TOOL_NAMES).map((tool) => tool.name).sort();
  assert.deepEqual(names, ["Bash", "Glob", "Grep", "Read", "SpecGet", "SpecGrep", "SpecSlice", "SpecValidate"]);
  // The manual reviewer's list is unchanged.
  assert.ok(!selectChangeReviewTools(ALL_TOOLS).some((tool) => tool.name === "Bash"));
});

test("calls outside the allowlist or the workspace are refused; a gate can restrict Bash", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plan-step-tools-")));
  const root = join(base, "project");
  await mkdir(root);
  try {
    const offered = selectChangeReviewTools(ALL_TOOLS, PLAN_STEP_REVIEW_TOOL_NAMES);
    const check = (toolCall: ModelToolCall, gate?: Parameters<typeof checkChangeReviewToolCall>[5]) =>
      checkChangeReviewToolCall(toolCall, offered, root, (path) => realpath(path), PLAN_STEP_REVIEW_TOOL_NAMES, gate);
    for (const name of ["Write", "Edit", "SpecCreate", "SpecEditFrontmatter", "WebFetch", "Agent", "mcp__github__create_issue"]) {
      const decision = await check(call(name, { file_path: join(root, "x") }));
      assert.equal(decision.allowed, false, name);
    }
    for (const name of ["SpecGrep", "SpecGet", "SpecSlice", "SpecValidate", "Read"]) {
      assert.equal((await check(call(name, { path: root }))).allowed, true, name);
    }
    assert.equal((await check(call("Read", { file_path: join(base, "outside.txt") }))).allowed, false, "outside the project");
    const readOnlyOnly = (toolCall: Pick<ModelToolCall, "name" | "input">) =>
      toolCall.name === "Bash" && String((toolCall.input as { command?: unknown }).command).startsWith("ls")
        ? { allowed: true as const }
        : { allowed: false as const, reason: "no" };
    assert.equal((await check(call("Bash", { command: "ls" }), readOnlyOnly)).allowed, true);
    assert.equal((await check(call("Bash", { command: "rm -rf x" }), readOnlyOnly)).allowed, false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("the loop runs only allowlisted calls and returns the final answer", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plan-step-loop-")));
  try {
    const executed: string[] = [];
    let turn = 0;
    const result = await runChangeReviewLoop({
      generate: async (): Promise<ChangeReviewGenerateResult> => {
        turn += 1;
        return turn === 1
          ? { text: "", toolCalls: [call("Write", { file_path: join(base, "x"), content: "x" }), call("SpecGrep", { pattern: "x" }), call("Bash", { command: "touch y" })] }
          : { text: '{"verdict":"approve","summary":"ok","findings":[]}', toolCalls: [] };
      },
      executeTool: async (toolCall) => {
        executed.push(toolCall.name);
        return { output: "ok" } as never;
      },
      tools: ALL_TOOLS,
      workspaceRoot: base,
      realpath: (path) => realpath(path),
      messages: [{ role: "user", content: "review" }],
      maxRequests: 5,
      abortSignal: new AbortController().signal,
      allowedToolNames: PLAN_STEP_REVIEW_TOOL_NAMES,
      extraToolGate: (toolCall) => (toolCall.name === "Bash" ? { allowed: false, reason: "read-only only" } : { allowed: true }),
    });
    assert.deepEqual(executed, ["SpecGrep"], "Write and the mutating Bash call never ran");
    assert.match(result.text, /"verdict":"approve"/u);
    assert.equal(result.toolCallCount, 3);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

// Row 3141 (specs/task-fan-out-row3141.md): the fan-out request boundary.
// Run: pnpm exec tsx --test packages/shared/test/taskFanOutValidation.row3141.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultTaskFanOutTitle,
  validateTaskFanOutRequest,
  validateTaskFanOutResult,
} from "../src/task-fan-out.js";

function request(overrides: Record<string, unknown> = {}) {
  return {
    batchId: "123e4567-e89b-12d3-a456-426614174000",
    workspacePath: "/tmp/project",
    prompt: "Fix the login redirect",
    mode: "build",
    entries: [
      { entryId: "m-aaaa", modelSelection: { providerId: "anthropic", modelId: "opus" } },
      { entryId: "m-bbbb", modelSelection: { providerId: "openai", modelId: "gpt-5" } },
    ],
    ...overrides,
  };
}

test("accepts two distinct models and preserves prompt whitespace", () => {
  const validated = validateTaskFanOutRequest(
    request({
      workspacePath: "  /tmp/project  ",
      prompt: "  Do it  ",
      baseRef: " main ",
      workspaceIdentity: " remote:ssh:box ",
      attachments: [{ ref: "/tmp/a.png", fileName: "a.png", mime: "image/png", bytes: 12 }],
    }),
  );
  assert.equal(validated.ok, true);
  if (!validated.ok) return;
  assert.equal(validated.value.workspacePath, "/tmp/project");
  assert.equal(validated.value.prompt, "  Do it  ");
  assert.equal(validated.value.baseRef, "main");
  assert.equal(validated.value.workspaceIdentity, "remote:ssh:box");
});

test("accepts twelve models and rejects fewer than two and duplicates", () => {
  assert.equal(validateTaskFanOutRequest(request({ entries: [request().entries[0]] })).ok, false);
  const many = Array.from({ length: 12 }, (_, index) => ({
    entryId: `m-${index}`,
    modelSelection: { providerId: "p", modelId: `m${index}` },
  }));
  assert.equal(validateTaskFanOutRequest(request({ entries: many })).ok, true);
  assert.equal(
    validateTaskFanOutRequest(request({ entries: [request().entries[0], request().entries[0]] })).ok,
    false,
  );
  assert.equal(
    validateTaskFanOutRequest(
      request({
        entries: [
          request().entries[0],
          { entryId: "m-other", modelSelection: { providerId: "anthropic", modelId: "opus" } },
        ],
      }),
    ).ok,
    false,
  );
  for (const mode of ["build", "edit", "plan", "yolo", "turbo"]) {
    assert.equal(validateTaskFanOutRequest(request({ mode })).ok, true);
  }
});

test("rejects an empty prompt, an unsafe batch id and blank required fields", () => {
  assert.equal(validateTaskFanOutRequest(request({ prompt: "   " })).ok, false);
  assert.equal(validateTaskFanOutRequest(request({ batchId: "../escape" })).ok, false);
  assert.equal(validateTaskFanOutRequest(request({ workspacePath: "" })).ok, false);
  assert.equal(
    validateTaskFanOutRequest(
      request({ attachments: [{ ref: " ", fileName: "a", mime: "text/plain", bytes: 1 }] }),
    ).ok,
    false,
  );
});

test("validates persisted batch results and derives a title from the prompt", () => {
  const result = {
    batchId: "123e4567-e89b-12d3-a456-426614174000",
    workspacePath: "/tmp/project",
    status: "partial",
    createdAt: 1,
    updatedAt: 2,
    entries: [
      {
        entryId: "m-aaaa",
        providerId: "anthropic",
        modelId: "opus",
        status: "created",
        taskId: "task-1",
        worktreePath: "/tmp/wt-1",
      },
      {
        entryId: "m-bbbb",
        providerId: "openai",
        modelId: "gpt-5",
        status: "failed",
        error: "No model",
      },
    ],
  };
  assert.equal(validateTaskFanOutResult(result).ok, true);
  assert.equal(validateTaskFanOutResult({ ...result, status: "unknown" }).ok, false);
  assert.equal(validateTaskFanOutResult({ ...result, entries: result.entries.slice(0, 1) }).ok, false);
  assert.equal(defaultTaskFanOutTitle("\n  Fix the login redirect\nand tests"), "Fix the login redirect");
});

test("durable creation protocol rejects ephemeral sessions and invalid receipts before effects", async () => {
  const { orvletSessionCreateParamsSchema } = await import("../src/orvlet-protocol/index.js");
  const base = { workspace: { workspacePath: "/fixture", workspaceKey: "/fixture" },
    creationOperation: { id: "fanout-fixture", requestHash: "a".repeat(64), configuration: {} } };
  assert.equal(orvletSessionCreateParamsSchema.safeParse(base).success, true);
  const scheduledTask = { automationId: "a", instanceId: "i", taskId: "t", taskReservationId: "r", workspaceKey: "/fixture", workspacePath: "/fixture", allowCreate: true };
  assert.equal(orvletSessionCreateParamsSchema.safeParse({ ...base, scheduledTask }).success, false);
  assert.equal(orvletSessionCreateParamsSchema.safeParse({ workspace: base.workspace, scheduledTask }).success, true);
  for (const extra of [{ mode: "plan" }, { permissionProfile: { id: "read-only" } }, { persistence: "deferred" }, { temporary: true }, { creationOperation: { id: "x", requestHash: "invalid" } }]) {
    assert.equal(orvletSessionCreateParamsSchema.safeParse({ ...base, ...extra }).success, false);
  }
});


test("refuses an aggregate request above 4 MiB without imposing a model-count cap", () => {
  const huge = request();
  huge.entries[0]!.modelSelection.modelId = "é".repeat(2 * 1024 * 1024);
  const result = validateTaskFanOutRequest(huge);
  assert.equal(result.ok, false, "aggregate UTF-8 bytes must be bounded");
  if (!result.ok) assert.match(result.message, /4 MiB/);
  huge.entries[0]!.modelSelection.modelId = "x".repeat(2 * 1024 * 1024);
  assert.equal(validateTaskFanOutRequest(huge).ok, true, "the limit counts UTF-8 bytes rather than characters");
});

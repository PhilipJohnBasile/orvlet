import assert from "node:assert/strict";
import test from "node:test";
import type { JsonSchema } from "../src/model/index.js";

function property(schema: JsonSchema, name: string): JsonSchema {
  return (schema.properties as Record<string, JsonSchema>)[name]!;
}
import {
  BashInputSchema, EditInputSchema, EditInputJsonSchema, TaskOutputInputSchema,
  TaskOutputInputJsonSchema, ListWorkflowRunsInputSchema, SkillInputSchema,
  SkillInputJsonSchema, SubmitResultInputSchema, SubmitResultInputJsonSchema,
  ReadImageDimensionsSchema, PluginChangePlanSchema, SavedWorkflowArgsDeclarationSchema,
} from "../src/tools/index.js";
import { WorkflowScriptMetaSchema, WorkflowAgentOptionsSchema } from "../src/workflow/script.js";
import { permissionFullAccessReceiptSchema } from "../src/interfaces/permission-full-access.js";
import { shellFileObservationsSchema } from "../src/tools/shell-file-observations.js";

const edit = { file_path: "/work/a", old_string: "a", new_string: "b" };

test("semantic inputs retain coercion, omission defaults and strict tool fields", () => {
  assert.deepEqual(BashInputSchema.parse({ command: "true", timeout: " 25 ", run_in_background: "YES", dangerouslyDisableSandbox: 0 }), {
    command: "true", timeout: 25, run_in_background: true, dangerouslyDisableSandbox: false,
  });
  assert.equal(BashInputSchema.safeParse({ command: "true", run_in_background: "unknown" }).success, false);
  assert.equal(BashInputSchema.safeParse({ command: "true", added: true }).success, false);
  for (const value of [{ ...edit }, { ...edit, replace_all: undefined }]) {
    assert.deepEqual(EditInputSchema.parse(value), { ...edit, replace_all: false });
  }
  assert.equal(EditInputSchema.parse({ ...edit, replace_all: " on " }).replace_all, true);
  assert.equal(property(EditInputJsonSchema, "replace_all").default, false);
  assert.deepEqual(TaskOutputInputSchema.parse({ task_id: "t" }), { task_id: "t", block: true, timeout: 30_000 });
  assert.deepEqual(TaskOutputInputJsonSchema.required, ["task_id", "block", "timeout"]);
  assert.deepEqual(TaskOutputInputSchema.parse({ task_id: "t", block: "false", timeout: 0 }), { task_id: "t", block: false, timeout: 0 });
});

test("clamped listing limits retain runtime behavior and existing bounds", () => {
  assert.equal(ListWorkflowRunsInputSchema.parse({}).limit, 20);
  for (const [input, expected] of [[0, 1], [51, 50], [5.9, 5], [-2, 1]]) {
    assert.equal(ListWorkflowRunsInputSchema.parse({ limit: input }).limit, expected);
  }
  for (const value of ["3", null, Infinity, NaN]) assert.equal(ListWorkflowRunsInputSchema.safeParse({ limit: value }).success, false);
});

test("legacy Skill normalization, stripping and generic optional result retain their wire shape", () => {
  assert.deepEqual(SkillInputSchema.parse({ name: "plan", args: "a", extra: 1 }), { skill: "plan", args: "a" });
  assert.deepEqual(SkillInputSchema.parse({ skill: "plan" }), { skill: "plan", args: undefined });
  assert.equal(SkillInputJsonSchema.additionalProperties, false);
  assert.deepEqual(SubmitResultInputSchema.parse({}), {});
  assert.deepEqual(SubmitResultInputSchema.parse({ result: null }), { result: null });
  assert.equal(SubmitResultInputJsonSchema.required, undefined);
  assert.equal(SubmitResultInputSchema.safeParse({ extra: 1 }).success, false);
});

test("existing unbounded integer fields retain finite values beyond safe-integer bounds", () => {
  const large = 2 ** 54;
  assert.deepEqual(ReadImageDimensionsSchema.parse({ originalWidth: large, originalHeight: 1 }), { originalWidth: large, originalHeight: 1 });
  const decimal = ReadImageDimensionsSchema.safeParse({ originalWidth: 1.5, originalHeight: 1 });
  assert.equal(decimal.success, false);
  if (!decimal.success) {
    assert.equal(decimal.error.issues[0]?.code, "invalid_type");
    assert.deepEqual(decimal.error.issues[0]?.path, ["originalWidth"]);
    assert.equal(decimal.error.issues[0]?.message, "Expected integer, received float");
  }
  assert.equal(ReadImageDimensionsSchema.safeParse({ originalWidth: -1, originalHeight: 1 }).success, false);
  assert.equal(WorkflowAgentOptionsSchema.safeParse({ maxTurns: 201 }).success, false);
  assert.equal(WorkflowAgentOptionsSchema.parse({ maxTurns: 200 }).maxTurns, 200);
});

test("workflow defaults and duplicate-phase custom diagnostics remain enforced", () => {
  assert.deepEqual(WorkflowScriptMetaSchema.parse({ name: "n", description: "d" }), { name: "n", description: "d", phases: [] });
  const result = WorkflowScriptMetaSchema.safeParse({ name: "n", description: "d", phases: [{ title: "same" }, { title: "same" }] });
  assert.equal(result.success, false);
  if (!result.success) {
    assert.deepEqual(result.error.issues[0]?.path, ["phases", 1, "title"]);
    assert.equal(result.error.issues[0]?.message, "Duplicate workflow phase title: same");
  }
  assert.equal(SavedWorkflowArgsDeclarationSchema.safeParse({ constructor: { type: "string", required: true } }).success, true);
  assert.equal(WorkflowAgentOptionsSchema.safeParse({ schema: { value: { type: "string" } } }).success, true);
  assert.deepEqual(SavedWorkflowArgsDeclarationSchema.parse(JSON.parse('{"__proto__":{"type":"json"},"normal":{"type":"string"}}')), { normal: { type: "string" } });
});

test("legacy UUID and UTC timestamp acceptance retain valid spelling and calendar checks", () => {
  const plan = {
    action: "install", plugin: "p@m", noChange: false, summary: "s", plugins: [], digest: "a".repeat(64),
    contentReview: { reviewId: "12345678-1234-0000-0000-123456789abc", expiresAt: 1, complete: true, plugins: [] },
  };
  assert.equal(PluginChangePlanSchema.safeParse(plan).success, true);
  assert.equal(PluginChangePlanSchema.safeParse({ ...plan, contentReview: { ...plan.contentReview, reviewId: "invalid" } }).success, false);
  const observations = { toolCallId: "t", attribution: "observed_interval", files: [] };
  for (const value of ["2024-02-29T12:34Z", "2024-02-29T12:34:56.123Z", "0000-02-29T00:00Z"]) {
    assert.equal(shellFileObservationsSchema.safeParse({ ...observations, startedAt: value, completedAt: value }).success, true, value);
  }
  for (const value of ["2023-02-29T12:34Z", "2024-02-29T24:00Z", "2024-02-29T12:34+01:00", "2024-02-29T12:34:60Z"]) {
    assert.equal(shellFileObservationsSchema.safeParse({ ...observations, startedAt: value, completedAt: value }).success, false, value);
  }
});

test("persisted full-access grants retain strict fields and identity matching", () => {
  const receipt = {
    interactionId: "approval", event: {
      id: "e", sessionId: "s", traceId: "t", type: "session_mode_changed", timestamp: "2026-10-01T00:00:00Z", sequenceNumber: 2 ** 54,
      payload: { mode: "yolo", planEnabled: false, previousMode: "build", previousPlanEnabled: false, source: "command", permissionGrant: { interactionId: "approval", queueItemIds: ["item"] } },
    },
  };
  assert.equal(permissionFullAccessReceiptSchema.parse(receipt).event.timestamp.toISOString(), "2026-10-01T00:00:00.000Z");
  assert.equal(permissionFullAccessReceiptSchema.safeParse({ ...receipt, interactionId: "different" }).success, false);
  assert.equal(permissionFullAccessReceiptSchema.safeParse({ ...receipt, extra: true }).success, false);
  assert.equal(permissionFullAccessReceiptSchema.safeParse({ ...receipt, event: { ...receipt.event, payload: { ...receipt.event.payload, source: "model" } } }).success, false);
});

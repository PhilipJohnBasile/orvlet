import assert from "node:assert/strict";
import test from "node:test";
import {
  CoreErrorType, HookEventName, BashInputJsonSchema, EditInputJsonSchema, TaskOutputInputJsonSchema,
  SkillOutputJsonSchema, RemoteExecOutputJsonSchema, type CoreError, type HookInput,
  type ExecutionResult, type JsonSchema,
} from "@orvlet/contracts";
import { createConfiguredHookCallback } from "../src/hooks/configured-runner-callback.js";
import { processHookOutput } from "../src/hooks/output.js";
import { validateJsonSchemaValue } from "../src/tool/json-schema.js";

function result(stdout: string, exitCode = 0): ExecutionResult {
  return {
    status: "completed", exitCode, stdout: { text: stdout, bytes: stdout.length, truncated: false },
    stderr: { text: "", bytes: 0, truncated: false }, durationMs: 0, timedOut: false, cancelled: false,
    startedAt: new Date(0), completedAt: new Date(0),
  };
}

const input = {
  cwd: "/work", hookEventName: HookEventName.PreToolUse, mode: "build", sessionId: "s", traceId: "t",
  timestamp: "2026-10-01T00:00:00Z", toolName: "Bash", toolInput: { command: "true" }, toolCallId: "call",
} as HookInput;

function callback(stdout: string, exitCode = 0) {
  return createConfiguredHookCallback({
    config: { enabled: true, events: {}, maxOutputBytes: 1024, timeoutMs: 1000 }, getWorkingDirectory: () => "/work",
    executionPort: { run: async () => result(stdout, exitCode) },
  }, HookEventName.PreToolUse, { type: "command", command: "fixture" }, 0, 0, { maxOutputBytes: 1024, timeoutMs: 1000 });
}

test("invalid hook JSON preserves a recoverable tool error and bounded diagnostic paths", async () => {
  await assert.rejects(async () => callback('{"continue":"deny"}')(input, { hookIndex: 0 }), (value: unknown) => {
    const error = value as CoreError;
    assert.equal(error.type, CoreErrorType.ToolExecutionFailed);
    assert.equal(error.recoverable, true);
    assert.equal(error.context?.hookEventName, HookEventName.PreToolUse);
    const issues = error.context?.errors as Array<{ code: string; path: string[] }>;
    assert.ok(issues.length > 0 && issues.length <= 20);
    assert.equal(issues[0]?.code, "invalid_type");
    assert.deepEqual(issues[0]?.path, ["continue"]);
    return true;
  });
});

test("hook rejection and valid permission decisions keep their existing approval behavior", async () => {
  for (const [stdout, exitCode] of [
    ['{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny"}}', 0],
    ["blocked", 2],
  ] as const) {
    const output = await callback(stdout, exitCode)(input, { hookIndex: 0 });
    assert.ok(output);
    const decision = "kind" in output ? output.output : output;
    assert.ok(decision);
    assert.equal(processHookOutput(HookEventName.PreToolUse, decision).permissionBehavior, "deny");
  }
});

test("actual core JSON validation retains canonical types, required defaults, closed objects and exactly-one unions", () => {
  for (const [schema, value, expected] of [
    [BashInputJsonSchema, { command: "true", run_in_background: false }, true],
    [BashInputJsonSchema, { command: "true", run_in_background: "false" }, false],
    [EditInputJsonSchema, { file_path: "a", old_string: "a", new_string: "b" }, true],
    [EditInputJsonSchema, { file_path: "a", old_string: "a", new_string: "b", extra: true }, false],
    [TaskOutputInputJsonSchema, { task_id: "t" }, false],
    [TaskOutputInputJsonSchema, { task_id: "t", block: true, timeout: 0 }, true],
    [SkillOutputJsonSchema, "source", true],
    [SkillOutputJsonSchema, { name: "s", content: "text", baseDirectory: "/work", truncated: false }, true],
    [(RemoteExecOutputJsonSchema.properties as Record<string, JsonSchema>).exit_code, 2 ** 54, true],
    [(RemoteExecOutputJsonSchema.properties as Record<string, JsonSchema>).exit_code, null, true],
    [(RemoteExecOutputJsonSchema.properties as Record<string, JsonSchema>).exit_code, 0.5, false],
    [{ oneOf: [{ type: "number" }, { type: "integer" }] }, 1, false],
  ] as const) assert.equal(validateJsonSchemaValue(value, schema).valid, expected, JSON.stringify(value));
});

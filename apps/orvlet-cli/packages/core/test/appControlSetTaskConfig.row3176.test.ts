// Run with: cd apps/orvlet-cli/packages/core && pnpm exec tsx --test test/appControlSetTaskConfig.row3176.test.ts
// Row 3176 (`app_set_task_config`, specs/app-control-tools.md "Task-control tools"): the tool always
// asks, offers no "always allow", and its handler maps the input onto the operation the Host
// ceiling-checks — a change naming nothing, or naming a mode outside the task's own list, never
// reaches the port.
import assert from "node:assert/strict";
import test from "node:test";
import { APP_CONTROL_TOOL_NAMES } from "@orvlet/shared";
import { createAppControlToolEntries } from "../src/tool/handlers/app-control.js";

const tool = createAppControlToolEntries().find((entry) => entry.metadata.name === APP_CONTROL_TOOL_NAMES.setTaskConfig)!;

test("app_set_task_config is an always-ask tasks tool with no always-allow choice", () => {
  assert.ok(tool, "the tool is registered");
  assert.equal(tool.permission.alwaysAsk, true);
  assert.equal(tool.permission.askOptions?.allowAlways, false);
  assert.equal(tool.permission.ruleKey, "AppControl");
  assert.equal(tool.metadata.readOnly, false);
  assert.match(tool.metadata.description ?? "", /task's own model and mode lists are the limit/u);
});

test("the handler maps the input onto the operation the Host checks", async () => {
  const seen: unknown[] = [];
  const context = {
    sessionModePort: { getMode: () => "yolo" },
    modelCatalogPort: { listModels: () => [{ providerId: "anthropic", modelId: "claude", reasoningLevels: ["high"] }] },
    sessionId: "s",
    abortSignal: new AbortController().signal,
    appControlPort: {
      execute: async ({ operation }: { operation: unknown }) => {
        seen.push(operation);
        return { ok: true, message: "Task a now uses permission mode edit." };
      },
    },
  } as never;
  const out = await tool.handler({ task_id: "a", mode: "edit" }, context);
  assert.equal(out.status, "done");
  const full = await tool.handler(
    { task_id: "a", model: { provider: "anthropic", model: "claude", reasoning_level: "high" }, mode: "plan" },
    context,
  );
  assert.equal(full.status, "done");
  assert.deepEqual(seen, [
    { kind: "set_task_config", taskId: "a", mode: "edit" },
    { kind: "set_task_config", taskId: "a", model: { providerId: "anthropic", modelId: "claude", reasoningLevel: "high" }, mode: "plan" },
  ]);
});

test("a change naming nothing, or a mode outside the task's own list, never reaches the port", async () => {
  const seen: unknown[] = [];
  const context = {
    sessionModePort: { getMode: () => "yolo" },
    modelCatalogPort: { listModels: () => [{ providerId: "anthropic", modelId: "claude", reasoningLevels: ["high"] }] },
    sessionId: "s",
    abortSignal: new AbortController().signal,
    appControlPort: { execute: async ({ operation }: { operation: unknown }) => (seen.push(operation), { ok: true, message: "ok" }) },
  } as never;
  await assert.rejects(() => tool.handler({ task_id: "a" }, context));
  await assert.rejects(() => tool.handler({ task_id: "a", mode: "danger" }, context));
  await assert.rejects(() => tool.handler({ task_id: "a", model: { provider: "", model: "m" } }, context));
  assert.deepEqual(seen, []);
});


test("review: the runtime supplies caller authority separately, and a model cannot forge it", async () => {
  let supplied: any;
  const context = { sessionId: "s", abortSignal: new AbortController().signal,
    sessionModePort: { getMode: () => "build" }, modelCatalogPort: { listModels: () => [{ providerId: "p", modelId: "small", reasoningLevels: ["low"] }] },
    appControlPort: { execute: async (request: any) => { supplied = request; return { ok: true, message: "checked" }; } },
  } as never;
  await assert.rejects(tool.handler({ task_id: "a", mode: "plan", callerPolicy: { modes: ["turbo"] } }, context));
  assert.equal(supplied, undefined);
  await tool.handler({ task_id: "a", mode: "plan" }, context);
  assert.deepEqual(supplied.callerPolicy, { models: [{ providerId: "p", modelId: "small", reasoningLevels: ["low"] }], modes: ["plan", "build"] });
  assert.equal("callerPolicy" in supplied.operation, false);
  assert.equal(tool.runtimeInputSchema?.safeParse({ task_id: "a", mode: "plan", callerPolicy: { modes: ["turbo"] } }).success, false);
});

test("review: read-only profiles refuse config writes before reaching the Host", async () => {
  let calls = 0;
  const context = { sessionId: "s", abortSignal: new AbortController().signal, sessionModePort: { getMode: () => "yolo", getReadOnlyProfileName: () => "reviewer" }, appControlPort: { execute: async () => { calls++; return { ok: true, message: "wrong" }; } } } as never;
  assert.equal((await tool.handler({ task_id: "a", mode: "plan" }, context)).status, "refused");
  assert.equal(calls, 0);
});

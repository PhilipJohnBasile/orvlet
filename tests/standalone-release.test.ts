import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
import { test } from "node:test";
import { PlatformChannels } from "../packages/shared/src/channels.js";
import { taskStreamMirrorableEventSchema } from "../packages/shared/src/task-stream-event-schema.js";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
} from "../packages/shared/src/validationAppSettings.js";

const base = { taskId: "task-1", traceId: "run-1", inputId: "input-1" };
const variants = [
  { type: "agent_message_chunk", content: "Hello" },
  { type: "agent_thought_chunk", content: "Considering the request" },
  { type: "tool_call", toolId: "tool-1", input: {}, kind: "read", title: "Read file", raw: {} },
  { type: "tool_call_update", toolId: "tool-1", status: "denied", raw: {} },
  { type: "plan", steps: [] },
  {
    type: "permission_request",
    requestId: "request-1",
    description: "Read a file",
    kind: "read",
    options: [
      { optionId: "deny", kind: "deny_once", name: "Deny", response: { decision: "deny" } },
    ],
    raw: {},
  },
  {
    type: "permission_response",
    requestId: "request-1",
    optionId: "deny",
    response: { decision: "deny" },
  },
  { type: "elicitation_request", requestId: "request-1", message: "Select a value", options: [] },
  { type: "elicitation_response", requestId: "request-1", action: "decline" },
  { type: "task_complete", stopReason: "end_turn" },
  { type: "task_run_started", startedAt: 1 },
  { type: "task_warning", warning: "Example warning" },
  { type: "task_error", error: "Example failure" },
  { type: "config_option_update", configOptions: [] },
  { type: "available_commands_update", commands: [] },
  { type: "mode_update", currentModeId: "edit", availableModes: [] },
  { type: "session_info_update", title: "Local session" },
  {
    type: "goal_verification_update",
    verification: { passed: false, reason: "More work required" },
  },
  {
    type: "task_token_usage_delta",
    eventKey: "event-1",
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
  },
  {
    type: "task_network_debug_status",
    eventKey: "event-1",
    statusType: "model_request_started",
    requestHeaders: {},
    responseHeaders: {},
    requestHeaderCount: 0,
    responseHeaderCount: 0,
  },
  { type: "usage_update", size: 10, used: 1 },
  { type: "background_bash_jobs_update", jobs: [] },
];
for (const event of variants) {
  test(`task stream validates ${event.type} without dropping its payload`, () => {
    const message = { ...base, ...event };
    assert.deepEqual(taskStreamMirrorableEventSchema.parse(message), message);
  });
}
test("task stream rejects unknown variants, absent payloads and invalid permission decisions", () => {
  for (const event of [
    { ...base, type: "unknown_event" },
    { ...base, type: "agent_message_chunk" },
    {
      ...base,
      type: "tool_call_update",
      toolId: "tool-1",
      status: "approved-without-permission",
      raw: {},
    },
    {
      ...base,
      type: "permission_response",
      requestId: "r",
      optionId: "x",
      response: { decision: "bypass" },
    },
    {
      ...base,
      type: "permission_request",
      requestId: "r",
      description: "x",
      kind: "read",
      options: [{ optionId: "x", kind: "x", name: "x", response: { decision: "bypass" } }],
      raw: {},
    },
    { ...base, taskId: " ", type: "agent_message_chunk", content: "x" },
    { ...base, traceId: " ", type: "agent_message_chunk", content: "x" },
  ])
    assert.equal(
      taskStreamMirrorableEventSchema.safeParse(event).success,
      false,
      JSON.stringify(event),
    );
});

test("settings patches cannot write the retired endpoint override and reject malformed local flags", () => {
  // The retired key is dropped from patches, so nothing writes it; stored values are left untouched.
  for (const orvletEndpointOrigin of ["", "https://example.invalid"]) {
    assert.deepEqual(
      appSettingsPatchSchema.parse({ orvletEndpointOrigin, keepAwakeWhileRunning: true }),
      { keepAwakeWhileRunning: true },
    );
  }
  assert.equal(
    appSettingsSchema.parse({ orvletEndpointOrigin: "https://example.invalid" }).orvletEndpointOrigin,
    "https://example.invalid",
  );
  assert.equal(appSettingsPatchSchema.safeParse({ keepAwakeWhileRunning: "yes" }).success, false);
});

test("no update IPC channel, preload bridge or main-process handler remains", () => {
  const channels = Object.values(PlatformChannels) as string[];
  for (const retired of [
    "orvlet:update-ready",
    "orvlet:update-check-result",
    "orvlet:update-state-changed",
    "orvlet:get-update-state",
    "orvlet:download-update",
    "orvlet:cancel-update-download",
    "orvlet:open-update-status-window",
    "orvlet:get-auto-update-preferences",
    "orvlet:set-auto-download-and-install-updates",
    "orvlet:post-update-release-notes",
    "orvlet:ack-post-update-release-notes",
    "orvlet:skip-update-version",
    "orvlet:quit-and-install-update",
  ])
    assert.equal(channels.includes(retired), false, retired);
});

test("removed vendor integrations are absent, not just bypassed", async () => {
  for (const name of [
    "packages/desktop/src/main/autoUpdater.ts",
    "packages/desktop/src/main/localUpdatePolicy.ts",
    "packages/shared/src/update.ts",
    "packages/ui/src/UpdateStatusButton.tsx",
    "packages/ui/src/UpdateStatusDialog.tsx",
    "packages/ui/src/UpdateStatusDialogController.tsx",
    "packages/ui/src/UpdateStatusWindowRoot.tsx",
    "packages/desktop/src/main/manifestUpdateProvider.ts",
    "packages/desktop/src/main/forceUpdateGuard.ts",
    "packages/desktop/src/main/forceUpdatePrompt.ts",
    "packages/desktop/src/main/desktopRemoteUsageArmsTelemetry.ts",
    "packages/ui/src/WelcomeScreen.tsx",
    "packages/ui/src/hooks/useOAuth.ts",
    "packages/ui/src/settings/CodingPlanEmbeddedWebviewDialog.tsx",
    "packages/ui/src/settings/CodingPlanUpgradeDialog.tsx",
    "packages/services/src/oauth/providers/zaiProviderAdapter.ts",
    "packages/services/src/oauth/providers/bigmodelProviderAdapter.ts",
    "apps/orvlet-cli/packages/adapters/src/model/official-coding-plan-gateway.ts",
  ])
    await assert.rejects(access(new URL(`../${name}`, import.meta.url)), { code: "ENOENT" });
  const manifest = JSON.parse(
    await readFile(new URL("../packages/desktop/package.json", import.meta.url), "utf8"),
  );
  assert.equal(manifest.dependencies["electron-updater"], undefined);
});

test("first-party contributor documents are English without rewriting original legal notices", async () => {
  for (const name of [
    "CONTEXT.md",
    "AGENTS.md",
    "apps/orvlet-cli/AGENTS.md",
    "apps/orvlet-cli/packages/node-repl-host/README.md",
    "apps/orvlet-cli/packages/dynamic-workflow-runtime/README.md",
    "packages/formal-proof/README.md",
    "packages/ui/src/components/ui/README.md",
    ".agents/skills/feature-boundary-planner/references/source-discovery.md",
  ]) {
    const text = await readFile(new URL(`../${name}`, import.meta.url), "utf8");
    assert.equal(/\p{Script=Han}/u.test(text), false, name);
  }
});

test("task stream normalizes identities without intersection merge exceptions", () => {
  const event = {
    type: "agent_message_chunk",
    taskId: " task-1 ",
    traceId: " trace-1 ",
    content: "hello",
  };
  const result = taskStreamMirrorableEventSchema.safeParse(event);
  assert.equal(result.success, true);
  if (result.success) {
    assert.equal(result.data.taskId, "task-1");
    assert.equal(result.data.traceId, "trace-1");
  }
  assert.equal(taskStreamMirrorableEventSchema.safeParse({ ...event, taskId: " " }).success, false);
});

test("retired update and endpoint settings still parse but are never defaulted", () => {
  const fresh = appSettingsSchema.parse({});
  for (const key of [
    "receivePreviewUpdates",
    "autoDownloadAndInstallUpdates",
    "skippedElectronUpdateVersions",
    "pendingPostUpdateReleaseNotes",
    "orvletEndpointOrigin",
  ]) {
    assert.equal(Object.hasOwn(fresh, key), false, key);
  }
  const legacy = appSettingsSchema.parse({
    receivePreviewUpdates: true,
    autoDownloadAndInstallUpdates: true,
    skippedElectronUpdateVersions: { stable: "1.2.3" },
    recentProjects: ["/work/kept"],
  });
  assert.equal(legacy.receivePreviewUpdates, true);
  assert.equal(legacy.autoDownloadAndInstallUpdates, true);
  assert.deepEqual(legacy.skippedElectronUpdateVersions, { stable: "1.2.3" });
  assert.deepEqual(legacy.recentProjects, ["/work/kept"]);
});

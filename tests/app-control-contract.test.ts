// Run with: pnpm exec tsx --test tests/app-control-contract.test.ts
// App control contract (specs/app-control-tools.md): the safe-settings allowlist refuses security
// settings, and the agent → Host request and Host → window command schemas are strict.
import assert from "node:assert/strict";
import test from "node:test";
import {
  APP_CONTROL_SETTING_KEYS,
  APP_CONTROL_FEEDBACK_REPORT_TITLE_LIMIT,
  APP_CONTROL_FEEDBACK_REPORT_BODY_LIMIT,
  appControlCommandResultSchema,
  appControlOperationSchema,
  appControlToolGroup,
  appControlUiCommandSchema,
  isAppControlToolName,
  orvletAppControlRequestParamsSchema,
  orvletAppControlResponseSchema,
  validateAppControlSetting,
} from "../packages/shared/src/app-control.js";
import { appControlWorkerWorkflowSchema } from "../packages/shared/src/app-control-workflow.js";
import { AppControlWorkerWorkflowContractSchema } from "../apps/orvlet-cli/packages/contracts/src/tools/app-control.js";
import { orvletProtocolMethods } from "../packages/shared/src/orvlet-protocol/index.js";

test("only the five harmless settings are on the allowlist", () => {
  assert.deepEqual([...APP_CONTROL_SETTING_KEYS].sort(), [
    "font_size",
    "notification_sound",
    "sidebar_sort",
    "task_notifications",
    "theme",
  ]);
});

test("security, credential, provider and permission settings are refused with a clear message", () => {
  const refused = [
    "permission_mode",
    "permissionMode",
    "default mode",
    "full_access",
    "yolo",
    "approvalReviewer",
    "requireUserVerificationForHighRiskApprovals",
    "sandbox",
    "command_sandbox",
    "httpProxy",
    "api_key",
    "OPENAI_API_KEY",
    "provider",
    "model",
    "computerUseEnabled",
    "computerUseAllowedApps",
    "computerUseReadOnlyApps",
    "browserUseChromeEnabled",
    "mcp_servers",
    "hooks",
    "folder_trust",
    "dataBaseDir",
    "autoDownloadAndInstallUpdates",
    "memoryEnabled",
  ];
  for (const key of refused) {
    const result = validateAppControlSetting(key, true);
    assert.equal(result.ok, false, key);
    assert.match((result as { message: string }).message, /Only you can change it in Settings/u, key);
  }
  const unknown = validateAppControlSetting("colour_scheme", "dark");
  assert.equal(unknown.ok, false);
  assert.match((unknown as { message: string }).message, /not a setting Orvlet's agent may change/u);
  assert.equal(validateAppControlSetting("", "x").ok, false);
  assert.equal(validateAppControlSetting(42, "x").ok, false);
});

test("safe settings validate and normalize their values", () => {
  assert.deepEqual(validateAppControlSetting("theme", "Dark"), { ok: true, key: "theme", value: "dark" });
  assert.deepEqual(validateAppControlSetting("Font Size", "18"), { ok: true, key: "font_size", value: 18 });
  assert.deepEqual(validateAppControlSetting("taskNotifications", "false"), {
    ok: true,
    key: "task_notifications",
    value: false,
  });
  assert.equal(validateAppControlSetting("font_size", 11).ok, false);
  assert.equal(validateAppControlSetting("font_size", 21).ok, false);
  assert.equal(validateAppControlSetting("font_size", 14.5).ok, false);
  assert.equal(validateAppControlSetting("theme", "hacker").ok, false);
  assert.equal(validateAppControlSetting("sidebar_sort", "random").ok, false);
});

test("tool names map to their approval groups", () => {
  assert.equal(appControlToolGroup("app_list_tasks"), "read");
  assert.equal(appControlToolGroup("app_get_settings"), "read");
  assert.equal(appControlToolGroup("app_create_task"), "tasks");
  assert.equal(appControlToolGroup("app_show_pane"), "view");
  assert.equal(appControlToolGroup("app_draft_feedback_report"), "view");
  assert.equal(appControlToolGroup("app_change_setting"), "settings");
  assert.equal(appControlToolGroup("app_open_in_editor"), "view");
  assert.equal(appControlToolGroup("app_reveal_path"), "view");
  assert.equal(appControlToolGroup("app_install_mcp_preset"), "settings");
  assert.equal(appControlToolGroup("app_storage_usage"), "read");
  assert.equal(appControlToolGroup("app_clean_worktrees"), "tasks");
  assert.equal(appControlToolGroup("app_list_worker_models"), "read");
  assert.equal(appControlToolGroup("app_list_workers"), "read");
  assert.equal(appControlToolGroup("app_start_worker"), "tasks");
  assert.equal(appControlToolGroup("app_read_worker"), "read");
  assert.equal(appControlToolGroup("app_message_worker"), "tasks");
  assert.equal(appControlToolGroup("app_stop_worker"), "tasks");
  assert.equal(isAppControlToolName("Bash"), false);
  assert.equal(orvletProtocolMethods.interactionAppControl, "interaction/appControl");
});

test("feedback report drafts are strict and bounded at both app-control boundaries", () => {
  const input = { kind: "draft_feedback_report", title: "Tool failed", body: "A tool failed repeatedly." };
  assert.equal(appControlOperationSchema.safeParse(input).success, true);
  assert.equal(appControlUiCommandSchema.safeParse(input).success, true);
  assert.equal(appControlOperationSchema.safeParse({ ...input, title: "t".repeat(APP_CONTROL_FEEDBACK_REPORT_TITLE_LIMIT + 1) }).success, false);
  assert.equal(appControlOperationSchema.safeParse({ ...input, body: "b".repeat(APP_CONTROL_FEEDBACK_REPORT_BODY_LIMIT + 1) }).success, false);
  assert.equal(appControlUiCommandSchema.safeParse({ ...input, destination: "https://example.com" }).success, false);
});

test("worker operations are strict, bounded, and carry explicit model choices", () => {
  assert.equal(appControlOperationSchema.safeParse({ kind: "list_worker_models" }).success, true);
  assert.equal(appControlOperationSchema.safeParse({ kind: "list_workers" }).success, true);
  assert.equal(
    appControlOperationSchema.safeParse({
      kind: "start_worker",
      prompt: "Inspect the parser.",
      modelSelection: { providerId: "provider", modelId: "model-a", options: { reasoningLevel: "high" } },
      open: false,
    }).success,
    true,
  );
  assert.equal(
    appControlOperationSchema.safeParse({
      kind: "start_worker",
      prompt: "Inspect the parser.",
      modelSelection: { providerId: "provider", modelId: "model-a", options: { reasoningLevel: "x".repeat(65) } },
      open: false,
    }).success,
    false,
  );
  assert.equal(appControlOperationSchema.safeParse({ kind: "read_worker", taskId: "child", characterLimit: 8_001 }).success, false);
  assert.equal(appControlOperationSchema.safeParse({ kind: "message_worker", taskId: "child", message: "x".repeat(8_001) }).success, false);
  assert.equal(appControlOperationSchema.safeParse({ kind: "stop_worker", taskId: "child", mode: "yolo" }).success, false);
});

test("worker gate operations are accepted only by the canonical runtime schema", () => {
  const operations = [
    { kind: "record_worker_gate", taskId: "child", gate: "review", result: "passed", evidence: "Review receipt." },
    { kind: "complete_worker", taskId: "child" },
    { kind: "archive_worker", taskId: "child" },
  ];
  for (const operation of operations) {
    assert.equal(appControlOperationSchema.safeParse(operation).success, true, JSON.stringify(operation));
  }
  assert.equal(
    appControlOperationSchema.safeParse({
      kind: "record_worker_gate",
      taskId: "child",
      gate: "tests",
      result: "changes_requested",
      evidence: "Invalid gate result.",
    }).success,
    false,
  );
  assert.equal(
    appControlOperationSchema.safeParse({ kind: "complete_worker", taskId: "child", workspacePath: "/other" }).success,
    false,
  );
});

test("contracts Zod adapter stays equivalent to the shared worker-workflow domain schema", () => {
  const records = [
    { gate: "review", result: "passed", evidence: "Review receipt.", requestId: "r1", verifiedAt: 10 },
    { gate: "fix", result: "not_required", evidence: "No changes requested.", requestId: "r2", verifiedAt: 20 },
    { gate: "tests", result: "passed", evidence: "Focused suite passed.", requestId: "r3", verifiedAt: 30 },
    { gate: "ledger", result: "passed", evidence: "Ledger updated.", requestId: "r4", verifiedAt: 40 },
    { gate: "merge_to_main", result: "passed", evidence: "Approved merge completed.", requestId: "r5", verifiedAt: 50 },
  ];
  const cases = [
    { version: 1, records: [] },
    { version: 1, records },
    { version: 1, records: [records[2]] },
    { version: 1, records: [...records.slice(0, 2), { ...records[2], result: "not_required" }] },
    { version: 1, records: [{ ...records[0], requestId: "same" }, { ...records[1], requestId: "same" }] },
    { version: 1, records: [{ ...records[0], result: "changes_requested" }, { ...records[1] }] },
  ];

  for (const value of cases) {
    const domain = appControlWorkerWorkflowSchema.safeParse(value);
    const contract = AppControlWorkerWorkflowContractSchema.safeParse(value);
    assert.equal(contract.success, domain.success, JSON.stringify(value));
    if (domain.success && contract.success) assert.deepEqual(contract.data, domain.data);
  }
});

test("the window command schema carries only validated values", () => {
  assert.equal(appControlUiCommandSchema.safeParse({ kind: "change_setting", key: "theme", value: "dark" }).success, true);
  assert.equal(
    appControlUiCommandSchema.safeParse({ kind: "change_setting", key: "permission_mode", value: "yolo" }).success,
    false,
  );
  assert.equal(appControlUiCommandSchema.safeParse({ kind: "change_setting", key: "theme", value: "neon" }).success, false);
  assert.equal(appControlUiCommandSchema.safeParse({ kind: "show_pane", pane: "settings" }).success, false);
  assert.equal(appControlUiCommandSchema.safeParse({ kind: "run_shell", command: "rm -rf /" }).success, false);
  assert.equal(appControlUiCommandSchema.safeParse({ kind: "set_layout", layout: {} }).success, false);
  assert.equal(
    appControlUiCommandSchema.safeParse({ kind: "set_layout", layout: { sidebarVisible: true, extra: 1 } }).success,
    false,
  );
  assert.equal(appControlUiCommandSchema.safeParse({ kind: "open_in_editor", path: "/w/file.ts" }).success, true);
  assert.equal(appControlUiCommandSchema.safeParse({ kind: "reveal_path", path: "/w" }).success, true);
  assert.equal(appControlCommandResultSchema.safeParse({ commandId: "c", workspacePath: "/w", ok: true, message: "x" }).success, true);
  assert.equal(
    appControlCommandResultSchema.safeParse({
      commandId: "c",
      workspacePath: "/w",
      ok: true,
      message: "x",
      settings: { permission_mode: "yolo" },
    }).success,
    false,
  );
});

test("the agent request is strict and carries the runtime's workspace binding", () => {
  const workspace = { workspacePath: "/w", workspaceKey: "/w" };
  const ok = orvletAppControlRequestParamsSchema.safeParse({
    requestId: "r",
    sessionId: "s",
    workspace,
    operation: { kind: "update_task", taskId: "t", pinned: true },
  });
  assert.equal(ok.success, true);
  for (const operation of [
    { kind: "update_task", taskId: "t" },
    { kind: "create_task", open: true, mode: "yolo" },
    { kind: "set_permission_mode", mode: "yolo" },
    { kind: "open_task", taskId: "t", workspacePath: "/other" },
  ]) {
    assert.equal(
      orvletAppControlRequestParamsSchema.safeParse({ requestId: "r", sessionId: "s", workspace, operation }).success,
      false,
      JSON.stringify(operation),
    );
  }
  assert.equal(orvletAppControlResponseSchema.safeParse({ ok: false, code: "refused", message: "no" }).success, true);
  assert.equal(orvletAppControlResponseSchema.safeParse({ ok: false, code: "maybe", message: "no" }).success, false);
});

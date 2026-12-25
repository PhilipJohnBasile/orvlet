// Computer Use: finding controls and on-screen text, element actions, hover, click modifiers and
// action verification (specs/computer-use.md, "Finding controls", "Element actions" and "Action
// verification"). Contracts, approvals, reviewer hard limits, read-only apps, tool handlers and
// Main's routing with a fake helper. The native side is covered by protocol-tests.swift and the
// opt-in real-helper run in scripts/acceptance/computer-use-real-app.mjs.
//
// Run: pnpm exec tsx --test tests/computer-use-elements.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import {
  classifyComputerUseAction,
  computerUseCommandSchema,
  computerUseReadOnlyRefusal,
  COMPUTER_USE_PERMISSION_RULE_KEY,
  COMPUTER_USE_TOOL_NAMES,
  isComputerUseReadOnlyMethod,
  isComputerUseReadOnlyTool,
} from "../packages/shared/src/index.ts";
import {
  ComputerUseBatchInputSchema,
  ComputerUseClickInputSchema,
} from "../apps/orvlet-cli/packages/contracts/src/tools/computer-use.ts";
import {
  ComputerUseFindElementsInputSchema,
  ComputerUseFindTextInputSchema,
  ComputerUsePerformActionInputSchema,
  ComputerUseSetValueInputSchema,
} from "../apps/orvlet-cli/packages/contracts/src/tools/computer-use-elements.ts";
import { createComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { timeoutFor } from "../packages/desktop/src/main/computerUse/computerUseCommandTimeouts.ts";
import {
  createComputerUseController,
  type ComputerUseExecuteRequest,
} from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../apps/orvlet-cli/packages/core/src/tool/executor/permission-capability.ts";
import { classifyApprovalReviewerHardLimit } from "../apps/orvlet-cli/packages/core/src/permission/reviewer/hard-limits.ts";
import { createComputerUseToolEntries, toBatchPortAction } from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use.ts";
import { formatActionObservation } from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use-action-report.ts";
import { formatFoundElements, formatFoundText } from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use-element-entries.ts";

// ── Contracts ──

test("the new commands are validated strictly at the Host boundary", () => {
  const ok = (command: unknown) => computerUseCommandSchema.safeParse(command).success;
  assert.ok(ok({ method: "findElements", app: "TextEdit", query: "Bold" }));
  assert.ok(ok({ method: "findElements", app: "TextEdit", role: "button", maxResults: 5 }));
  assert.ok(!ok({ method: "findElements", app: "TextEdit", maxResults: 201 }), "results are bounded");
  assert.ok(!ok({ method: "findElements", app: "TextEdit", query: "x".repeat(201) }), "queries are bounded");
  assert.ok(ok({ method: "findText", app: "Preview" }));
  assert.ok(ok({ method: "findText", app: "Preview", query: "Total", maxResults: 10 }));
  assert.ok(ok({ method: "moveMouse", app: "Finder", elementIndex: 3 }));
  assert.ok(ok({ method: "moveMouse", app: "Finder", x: 10, y: 20 }));
  assert.ok(ok({ method: "performAction", app: "Finder", elementIndex: 3, action: "show_menu" }));
  assert.ok(!ok({ method: "performAction", app: "Finder", elementIndex: 3, action: "AXZoomWindow" }), "only allowlisted actions");
  assert.ok(!ok({ method: "performAction", app: "Finder", action: "press" }), "an element index is required");
  assert.ok(ok({ method: "setValue", app: "Notes", elementIndex: 2, value: "" }), "clearing a field is a value");
  assert.ok(!ok({ method: "setValue", app: "Notes", elementIndex: 2, value: "x".repeat(10_001) }));
  assert.ok(!ok({ method: "setValue", app: "Notes", value: "x" }));
  assert.ok(ok({ method: "readText", app: "Notes" }));
  assert.ok(ok({ method: "readText", app: "Notes", maxLines: 50 }));
  assert.ok(!ok({ method: "readText", app: "Notes", maxLines: 0 }));
  assert.ok(ok({ method: "selectOption", app: "Notes", elementIndex: 3, option: "High" }));
  assert.ok(!ok({ method: "selectOption", app: "Notes", elementIndex: 3 }));
  assert.ok(!ok({ method: "selectOption", app: "Notes", elementIndex: 3, option: "" }));
  assert.ok(ok({ method: "click", app: "Finder", x: 1, y: 2, modifiers: ["cmd", "shift"] }));
  assert.ok(!ok({ method: "click", app: "Finder", x: 1, y: 2, modifiers: ["hyper"] }));
  assert.ok(!ok({ method: "click", app: "Finder", x: 1, y: 2, modifiers: [] }), "an empty modifier list is not sent");
  assert.ok(!ok({ method: "click", app: "Finder", elementIndex: 1, background: true, modifiers: ["cmd"] }), "background clicks hold no keys");
  assert.ok(ok({ method: "batch", app: "Finder", actions: [{ method: "click", x: 1, y: 1, modifiers: ["cmd"] }] }));
  assert.ok(!ok({ method: "batch", app: "Finder", actions: [{ method: "setValue", elementIndex: 1, value: "x" }] }), "element actions are not batch actions");
});

test("the tool input schemas match the Host contract", () => {
  assert.ok(ComputerUseFindElementsInputSchema.safeParse({ app: "TextEdit", query: "Save" }).success);
  assert.ok(ComputerUseFindElementsInputSchema.safeParse({ app: "TextEdit", role: "button" }).success);
  assert.ok(!ComputerUseFindElementsInputSchema.safeParse({ app: "TextEdit" }).success, "a search needs a query or a role");
  assert.ok(ComputerUseFindTextInputSchema.safeParse({ app: "Preview" }).success);
  assert.ok(ComputerUsePerformActionInputSchema.safeParse({ app: "Finder", element_index: 0, action: "increment" }).success);
  assert.ok(!ComputerUsePerformActionInputSchema.safeParse({ app: "Finder", element_index: 0, action: "AXPress" }).success);
  assert.ok(ComputerUseSetValueInputSchema.safeParse({ app: "Notes", element_index: 4, value: "Groceries" }).success);
  assert.ok(ComputerUseClickInputSchema.safeParse({ app: "Finder", x: 1, y: 2, modifiers: ["option"] }).success);
  assert.ok(!ComputerUseClickInputSchema.safeParse({ app: "Finder", element_index: 1, background: true, modifiers: ["cmd"] }).success);
  assert.ok(ComputerUseBatchInputSchema.safeParse({ app: "Finder", actions: [{ action: "click", x: 1, y: 1, modifiers: ["shift"] }] }).success);
  assert.deepEqual(toBatchPortAction({ action: "click", x: 1, y: 2, modifiers: ["cmd"] }), { method: "click", x: 1, y: 2, modifiers: ["cmd"] });
});

test("finding is read-only; hover, element actions and set value drive the app", () => {
  for (const method of ["findElements", "findText"]) assert.ok(isComputerUseReadOnlyMethod(method), method);
  for (const method of ["moveMouse", "performAction", "setValue", "selectOption"]) assert.ok(!isComputerUseReadOnlyMethod(method), method);
  assert.ok(isComputerUseReadOnlyMethod("readText"));
  assert.ok(isComputerUseReadOnlyTool(COMPUTER_USE_TOOL_NAMES.findElements));
  assert.ok(isComputerUseReadOnlyTool(COMPUTER_USE_TOOL_NAMES.findText));
  for (const name of [COMPUTER_USE_TOOL_NAMES.hover, COMPUTER_USE_TOOL_NAMES.performAction, COMPUTER_USE_TOOL_NAMES.setValue]) {
    assert.ok(!isComputerUseReadOnlyTool(name), name);
  }
  const readOnly = ["TextEdit"];
  assert.equal(computerUseReadOnlyRefusal({ method: "findElements", app: "TextEdit" }, readOnly), null);
  assert.equal(computerUseReadOnlyRefusal({ method: "findText", app: "TextEdit" }, readOnly), null);
  for (const method of ["moveMouse", "performAction", "setValue"]) {
    assert.equal(computerUseReadOnlyRefusal({ method, app: "textedit.app" }, readOnly)?.code, "app_read_only", method);
  }
});

test("setting a value in a terminal is typing: high risk; elsewhere normal", () => {
  assert.equal(classifyComputerUseAction("Terminal", { method: "setValue" }), "high");
  assert.equal(classifyComputerUseAction("pid:12", { method: "setValue" }), "high", "an unnamed process may be a terminal");
  assert.equal(classifyComputerUseAction("Notes", { method: "setValue" }), "normal");
  assert.equal(classifyComputerUseAction("Terminal", { method: "performAction" }), "normal");
  const limited = (toolName: string, input: unknown) => classifyApprovalReviewerHardLimit({ toolName, input, riskLevel: "high" }).limited;
  assert.ok(limited("computer_use_set_value", { app: "iTerm2", element_index: 1, value: "rm -rf ~" }));
  assert.ok(!limited("computer_use_set_value", { app: "Notes", element_index: 1, value: "hello" }));
});

// ── Approvals ──

function tools(policy: { allowedApps: string[]; readOnlyApps?: string[] } = { allowedApps: [] }) {
  return Object.fromEntries(createComputerUseToolEntries(policy).map((entry) => [entry.metadata.name, entry]));
}

function decide(
  toolName: string,
  input: Record<string, unknown>,
  mode: "build" | "plan" | "yolo",
  projectRules: Record<string, unknown> | null = null,
  policy: { allowedApps: string[]; readOnlyApps?: string[] } = { allowedApps: [] },
) {
  const entry = tools(policy)[toolName];
  assert.ok(entry, toolName);
  const decision = new PermissionService().checkPermission(
    { toolName, input, riskLevel: entry.metadata.riskLevel, mode },
    resolveRuntimePermissionCapability(entry, input, {}),
    projectRules as never,
    entry.resolvePermissionRulePolicy?.(input, {}),
  );
  const gate = decision.decision === "ask" ? entry.prepareApproval?.(input) : undefined;
  return { decision: decision.decision, gate: gate?.gate, alwaysAsk: decision.alwaysAsk === true };
}

const appRule = (app: string) => ({ version: 1, allow: [{ toolName: COMPUTER_USE_PERMISSION_RULE_KEY, ruleContent: app }] });

test("the new tools are registered and use the per-app approval like the existing ones", () => {
  const names = Object.keys(tools());
  for (const name of ["computer_use_find_elements", "computer_use_find_text", "computer_use_hover", "computer_use_perform_action", "computer_use_set_value"]) {
    assert.ok(names.includes(name), name);
  }
  const cases: Array<[string, Record<string, unknown>]> = [
    ["computer_use_find_elements", { app: "Finder", query: "Downloads" }],
    ["computer_use_find_text", { app: "Finder" }],
    ["computer_use_hover", { app: "Finder", x: 1, y: 1 }],
    ["computer_use_perform_action", { app: "Finder", element_index: 2, action: "show_menu" }],
    ["computer_use_set_value", { app: "Finder", element_index: 2, value: "notes.txt" }],
  ];
  for (const [name, input] of cases) {
    assert.equal(decide(name, input, "build").decision, "ask", name);
    assert.equal(decide(name, input, "build", appRule("finder")).decision, "allow", `${name} with the app rule`);
    assert.equal(decide(name, input, "build", appRule("textedit")).decision, "ask", `${name}: another app's rule`);
    assert.equal(decide(name, input, "plan").decision, "deny", `${name} in plan mode`);
    assert.equal(decide(name, input, "build", null, { allowedApps: ["Finder"] }).gate, "proceed", `${name} on an allowed app`);
  }
});

test("read-only apps: finding proceeds without a prompt, acting never does", () => {
  const policy = { allowedApps: [], readOnlyApps: ["Finder"] };
  assert.equal(decide("computer_use_find_elements", { app: "Finder", role: "button" }, "build", null, policy).gate, "proceed");
  assert.equal(decide("computer_use_find_text", { app: "Finder" }, "build", null, policy).gate, "proceed");
  assert.notEqual(decide("computer_use_hover", { app: "Finder", x: 1, y: 1 }, "build", null, policy).gate, "proceed");
  assert.notEqual(decide("computer_use_perform_action", { app: "Finder", element_index: 1, action: "press" }, "build", null, policy).gate, "proceed");
  assert.notEqual(decide("computer_use_set_value", { app: "Finder", element_index: 1, value: "x" }, "build", null, policy).gate, "proceed");
});

test("set value into a terminal asks every time, in every mode, whatever the rules", () => {
  for (const mode of ["build", "yolo"] as const) {
    const terminal = decide("computer_use_set_value", { app: "Terminal", element_index: 1, value: "ls\n" }, mode, appRule("terminal"), { allowedApps: ["Terminal"] });
    assert.equal(terminal.decision, "ask", mode);
    assert.equal(terminal.alwaysAsk, true, mode);
    assert.equal(terminal.gate, "ask", mode);
  }
  assert.equal(decide("computer_use_set_value", { app: "Notes", element_index: 1, value: "x" }, "yolo").decision, "allow");
});

// ── Tool handlers ──

function portContext(result: unknown, commands: unknown[], supportsImage = false) {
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

test("find_elements sends a bounded search and lists only the matches", async () => {
  const commands: unknown[] = [];
  const result = {
    app: { name: "TextEdit", bundleId: "com.apple.TextEdit" },
    windowTitle: "Untitled",
    coordinateSpace: "window points (origin at the window's top-left)",
    matches: [{ index: 41, depth: 6, role: "AXCheckBox", description: "Bold", actions: ["AXPress"], frame: { x: 10, y: 20, width: 24, height: 22 } }],
    matchCount: 1,
    scanned: 612,
    truncated: false,
  };
  const output = (await tools()["computer_use_find_elements"]!.handler({ app: "TextEdit", query: "bold", role: "checkbox", max_results: 5 }, portContext(result, commands))) as { text: string };
  assert.deepEqual(commands[0], { method: "findElements", app: "TextEdit", query: "bold", role: "checkbox", maxResults: 5 });
  assert.match(output.text, /1 element\(s\) matching "bold" with role checkbox among 612 read/u);
  assert.match(output.text, /^\[41\] CheckBox desc="Bold" actions=Press @10,20 24x22$/mu, "a match is listed without tree indentation");
  assert.match(output.text, /replace the ones from the previous app state/u);
  assert.match(formatFoundElements({ matches: [], matchCount: 0, scanned: 3 }, "Notes", "zzz", undefined), /No element matched.*computer_use_find_text/u);
  assert.match(formatFoundElements({ matches: [], matchCount: 0, scanned: 3, unresponsive: true }, "Notes", "zzz", undefined), /stopped answering/u);
});

test("find_text works for a model without image input and returns clickable frames", async () => {
  const commands: unknown[] = [];
  const result = {
    app: { name: "Preview" },
    coordinateSpace: "window points (origin at the window's top-left)",
    lines: [{ text: "Total due", confidence: 0.98, frame: { x: 120.4, y: 300.2, width: 80, height: 14 } }, { text: "$42.00", confidence: 0.4, frame: { x: 210, y: 300, width: 50, height: 14 } }],
    recognizedLines: 37,
    matchCount: 2,
  };
  const output = (await tools()["computer_use_find_text"]!.handler({ app: "Preview", query: "total" }, portContext(result, commands, false))) as { text: string; screenshot?: unknown };
  assert.deepEqual(commands[0], { method: "findText", app: "Preview", query: "total" });
  assert.equal(output.screenshot, undefined, "no image reaches the model");
  assert.match(output.text, /2 line\(s\) matching "total" of 37/u);
  assert.match(output.text, /"Total due" @120,300 80x14/u);
  assert.match(output.text, /"\$42\.00" @210,300 50x14 \(low confidence\)/u);
  assert.match(output.text, /click a line's centre/u);
  assert.match(formatFoundText({ lines: [], recognizedLines: 0, matchCount: 0 }, "Preview", undefined), /No text was recognized/u);
  assert.equal(tools()["computer_use_find_text"]!.timeout?.defaultMs, 90_000, "the tool outlives Main's 60-second text recognition bound");
});

test("hover needs a target and reports where focus is afterwards", async () => {
  const none: unknown[] = [];
  const missing = (await tools()["computer_use_hover"]!.handler({ app: "Finder" }, portContext({}, none))) as { result?: boolean; message?: string };
  assert.equal(missing.result, false);
  assert.match(missing.message ?? "", /invalid_request/u);
  assert.equal(none.length, 0, "nothing is sent without a target");
  const commands: unknown[] = [];
  const after = { frontmostApp: "Finder", targetFrontmost: true, windowTitle: "Downloads", windowCount: 1, focused: { role: "AXOutline" } };
  const output = (await tools()["computer_use_hover"]!.handler({ app: "Finder", element_index: 7 }, portContext({ performed: "move_mouse", after }, commands))) as { text: string };
  assert.deepEqual(commands[0], { method: "moveMouse", app: "Finder", elementIndex: 7 });
  assert.equal(output.text, 'Moved the pointer over element 7 in Finder. After it: Finder is frontmost; window "Downloads"; focus on Outline.');
});

test("click holds modifiers and reports the verified state after the click", async () => {
  const commands: unknown[] = [];
  const after = { frontmostApp: "Safari", targetFrontmost: false, windowTitle: "Downloads", windowCount: 3, focused: { role: "AXTextField", label: "Search" } };
  const output = (await tools()["computer_use_click"]!.handler({ app: "Finder", x: 5, y: 6, modifiers: ["cmd", "shift"] }, portContext({ performed: "left_click_with_modifiers", after }, commands))) as { text: string };
  assert.deepEqual(commands[0], { method: "click", app: "Finder", x: 5, y: 6, modifiers: ["cmd", "shift"] });
  assert.equal(
    output.text,
    'Clicked (5, 6) in Finder with cmd+shift held. After it: Finder is not frontmost (Safari is); later input may not reach it; window "Downloads"; 3 windows open; focus on TextField "Search".',
  );
  const plain: unknown[] = [];
  await tools()["computer_use_click"]!.handler({ app: "Finder", element_index: 2 }, portContext({ performed: "press" }, plain));
  assert.deepEqual(plain[0], { method: "click", app: "Finder", elementIndex: 2 }, "no modifiers key when none are held");
  // Scroll with held modifiers and repeated key presses (the Claude computer-use toolset has both).
  const more: unknown[] = [];
  const scrolled = (await tools()["computer_use_scroll"]!.handler({ app: "Preview", direction: "down", modifiers: ["shift"] }, portContext({ performed: "scroll_down" }, more))) as { text: string };
  assert.deepEqual(more[0], { method: "scroll", app: "Preview", direction: "down", modifiers: ["shift"] });
  assert.equal(scrolled.text, "Scrolled down in Preview with shift held.");
  const repeated = (await tools()["computer_use_press_key"]!.handler({ app: "Preview", key: "down", repeat: 5 }, portContext({ performed: "press_key_x5" }, more))) as { text: string };
  assert.deepEqual(more[1], { method: "pressKey", app: "Preview", key: "down", repeatCount: 5 });
  assert.equal(repeated.text, "Pressed down 5 times in Preview.");
  await tools()["computer_use_press_key"]!.handler({ app: "Preview", key: "down" }, portContext({}, more));
  assert.deepEqual(more[2], { method: "pressKey", app: "Preview", key: "down" }, "one press sends no repeat count");
  assert.ok(computerUseCommandSchema.safeParse({ method: "pressKey", app: "Preview", key: "down", repeatCount: 50 }).success);
  assert.ok(!computerUseCommandSchema.safeParse({ method: "pressKey", app: "Preview", key: "down", repeatCount: 51 }).success);
  assert.ok(computerUseCommandSchema.safeParse({ method: "scroll", app: "Preview", direction: "up", modifiers: ["cmd"] }).success);
  // A repeated high-risk combo is still high risk (each press is the same combo).
  assert.equal(classifyComputerUseAction("TextEdit", { method: "pressKey", key: "cmd+w" }), "high");
  // Malformed or absent observations are ignored, never shown.
  const typed = (await tools()["computer_use_type_text"]!.handler({ app: "Notes", text: "hi" }, portContext({ performed: "type_text", after: { targetFrontmost: "yes" } }, []))) as { text: string };
  assert.equal(typed.text, "Typed 2 characters into Notes.");
  assert.equal(formatActionObservation("Notes", { targetFrontmost: true, windowTitle: "a\u0007b" }), 'After it: Notes is frontmost; window "ab".', "control characters are stripped");
});

test("perform_action and set_value report the background observation and verification", async () => {
  const background = { frontmostAppBefore: "Mail", frontmostAppAfter: "Mail", frontmostChanged: false, targetBecameFrontmost: false, pointerMoved: false, clipboardChanged: false, targetTerminated: false };
  const commands: unknown[] = [];
  const performed = (await tools()["computer_use_perform_action"]!.handler({ app: "Finder", element_index: 3, action: "show_menu" }, portContext({ performed: "perform_action", action: "AXShowMenu", background }, commands))) as { text: string };
  assert.deepEqual(commands[0], { method: "performAction", app: "Finder", elementIndex: 3, action: "show_menu" });
  assert.match(performed.text, /^Performed show_menu on element 3 in Finder\. Orvlet did not activate Finder; Mail stayed in front\./u);
  const set = (await tools()["computer_use_set_value"]!.handler({ app: "Notes", element_index: 4, value: "Groceries" }, portContext({ performed: "set_value", verified: true, valueAfter: "Groceries", background }, commands))) as { text: string };
  assert.deepEqual(commands[1], { method: "setValue", app: "Notes", elementIndex: 4, value: "Groceries" });
  assert.match(set.text, /reading it back shows the new value/u);
  const unverified = (await tools()["computer_use_set_value"]!.handler({ app: "Notes", element_index: 4, value: "Groceries" }, portContext({ performed: "set_value", verified: false, valueAfter: "Grocer" }, []))) as { text: string };
  assert.match(unverified.text, /reading it back shows "Grocer": the app may have changed or rejected it/u);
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
    if (app === "pid:77" || app === "Shell Window") return reply({ ok: true, result: { name: "Terminal", bundleId: "com.apple.Terminal", pid: 77, running: true } });
    if (app === "Keychain Access") return reply({ ok: true, result: { name: "Keychain Access", bundleId: "com.apple.keychainaccess", pid: 8, running: true } });
    return reply({ ok: true, result: { name: app, bundleId: "com.example." + app.toLowerCase(), pid: 100, running: true } });
  }
  reply({ ok: true, result: { method: request.method, params: request.params } });
});
`;

function controller() {
  const shown: string[] = [];
  const instance = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake",
    createHelper: () =>
      createComputerUseHelperClient({
        executablePath: process.execPath,
        logger: { info: () => {}, warn: () => {} },
        startTimeoutMs: 5_000,
        forceKillDelayMs: 500,
        spawnProcess: () => spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"] }),
      }),
    hostProcessIds: [4242],
    hostBundleIds: [],
    indicator: { show: (app) => shown.push(app), hide: () => {} },
    onStatusChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
    idleHideMs: 50,
  });
  return { instance, shown };
}

function request(command: ComputerUseExecuteRequest["command"], readOnlyApps?: string[], deniedApps?: string[]): ComputerUseExecuteRequest {
  return {
    hostKey: "h",
    sessionId: "s",
    turnId: "t1",
    requestId: `r-${Math.random()}`,
    command,
    interrupt: () => {},
    ...(readOnlyApps ? { readOnlyApps } : {}),
    ...(deniedApps ? { deniedApps } : {}),
  };
}

test("Main judges the Denied apps list and the app category tier from the resolved app (row 1784)", async (t) => {
  const { instance } = controller();
  t.after(() => instance.dispose());
  // Denied: another name for the same app does not get around the list, and even reads are refused.
  const byPid = await instance.execute(request({ method: "getAppState", app: "pid:77" }, undefined, ["com.apple.terminal"]));
  assert.equal(!byPid.ok && byPid.error.code, "app_denied");
  assert.match(!byPid.ok ? byPid.error.message : "", /Denied apps/u);
  const named = await instance.execute(request({ method: "findText", app: "Shell Window" }, undefined, ["Terminal"]));
  assert.equal(!named.ok && named.error.code, "app_denied");
  const fine = await instance.execute(request({ method: "findText", app: "Preview" }, undefined, ["Terminal"]));
  assert.equal(fine.ok, true);
  // Tiers: a browser is view only, a code editor is click only, other apps are not limited.
  const read = await instance.execute(request({ method: "getAppState", app: "Safari" }));
  assert.equal(read.ok, true);
  const click = await instance.execute(request({ method: "click", app: "Safari", x: 1, y: 2 }));
  assert.equal(!click.ok && click.error.code, "app_view_only");
  const editorClick = await instance.execute(request({ method: "click", app: "Visual Studio Code", x: 1, y: 2 }));
  assert.equal(editorClick.ok, true);
  const editorType = await instance.execute(request({ method: "typeText", app: "Visual Studio Code", text: "x" }));
  assert.equal(!editorType.ok && editorType.error.code, "app_click_only");
  const batch = await instance.execute(
    request({ method: "batch", app: "Visual Studio Code", actions: [{ method: "click", x: 1, y: 1 }, { method: "typeText", text: "x" }] } as never),
  );
  assert.equal(!batch.ok && batch.error.code, "app_click_only");
  const textEdit = await instance.execute(request({ method: "typeText", app: "TextEdit", text: "hello" }));
  assert.equal(textEdit.ok, true);
});

test("Main resolves the app, applies the safety policy and targets the process for the new methods", async (t) => {
  const { instance, shown } = controller();
  t.after(() => instance.dispose());
  const find = await instance.execute(request({ method: "findElements", app: "TextEdit", query: "Bold" }));
  assert.deepEqual(find.ok && find.result, { method: "findElements", params: { app: "pid:100", query: "Bold" } });
  const text = await instance.execute(request({ method: "findText", app: "Preview" }));
  assert.deepEqual(text.ok && text.result, { method: "findText", params: { app: "pid:100" } });
  const set = await instance.execute(request({ method: "setValue", app: "Notes", elementIndex: 1, value: "x" }));
  assert.deepEqual(set.ok && set.result, { method: "setValue", params: { app: "pid:100", elementIndex: 1, value: "x" } });
  const click = await instance.execute(request({ method: "click", app: "Finder", x: 1, y: 2, modifiers: ["cmd"] }));
  assert.deepEqual(click.ok && click.result, { method: "click", params: { app: "pid:100", x: 1, y: 2, modifiers: ["cmd"] } });
  assert.ok(shown.includes("TextEdit") && shown.includes("Notes"), "the indicator names the app being acted on");
  const forbidden = await instance.execute(request({ method: "findText", app: "Keychain Access" }));
  assert.equal(!forbidden.ok && forbidden.error.code, "app_forbidden", "secret stores are never read");
  // A terminal is click-only (row 1784): typing is refused from the resolved app, whether it was
  // reached by pid:<n> or by a name the risk check does not know.
  const byPid = await instance.execute(request({ method: "setValue", app: "pid:77", elementIndex: 1, value: "ls" }));
  assert.equal(!byPid.ok && byPid.error.code, "app_click_only");
  const renamed = await instance.execute(request({ method: "setValue", app: "Shell Window", elementIndex: 1, value: "ls" }));
  assert.equal(!renamed.ok && renamed.error.code, "app_click_only");
  assert.match(!renamed.ok ? renamed.error.message : "", /Terminal is a terminal, which Computer Use can look at and click but not type into/u);
  await instance.dispose();
});

test("Main refuses element actions on a read-only app by its resolved name and allows finding", async (t) => {
  const { instance } = controller();
  t.after(() => instance.dispose());
  for (const command of [
    { method: "moveMouse", app: "TextEdit", x: 1, y: 1 },
    { method: "performAction", app: "TextEdit", elementIndex: 1, action: "press" },
    { method: "setValue", app: "TextEdit", elementIndex: 1, value: "x" },
  ] as const) {
    const refused = await instance.execute(request(command, ["com.example.textedit"]));
    assert.equal(!refused.ok && refused.error.code, "app_read_only", command.method);
  }
  const found = await instance.execute(request({ method: "findElements", app: "TextEdit", role: "button" }, ["com.example.textedit"]));
  assert.equal(found.ok, true);
  await instance.dispose();
});

test("Main's helper deadlines for the new methods", () => {
  assert.equal(timeoutFor({ method: "findElements", app: "TextEdit", query: "x" }), 25_000);
  assert.equal(timeoutFor({ method: "findText", app: "TextEdit" }), 60_000);
  assert.equal(timeoutFor({ method: "setValue", app: "TextEdit", elementIndex: 1, value: "x" }), 15_000);
  assert.equal(timeoutFor({ method: "performAction", app: "TextEdit", elementIndex: 1, action: "press" }), 15_000);
  assert.equal(timeoutFor({ method: "moveMouse", app: "TextEdit", x: 1, y: 1 }), 15_000);
});

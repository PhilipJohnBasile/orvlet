import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import {
  COMPUTER_USE_HELPER_PROTOCOL_VERSION,
  classifyComputerUseAppAccess,
  classifyComputerUseKey,
  COMPUTER_USE_PERMISSION_RULE_KEY,
  computerUseCommandSchema,
  computerUseExecuteResultSchema,
  hostComputerUseExecuteRequestResponseSchema,
  isComputerUseAppAllowed,
  isComputerUseAppReadOnly,
  isComputerUseReadOnlyMethod,
  isComputerUseTerminalApp,
  normalizeComputerUseApp,
  orvletComputerUseExecuteParamsSchema,
  orvletSessionRuntimePreferencesResultSchema,
} from "../packages/shared/src/index.ts";
import { createComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import {
  createComputerUseController,
  type ComputerUseExecuteRequest,
} from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import { createComputerUseMainBridge } from "../packages/desktop/src/host/computerUseMainBridge.ts";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../apps/orvlet-cli/packages/core/src/tool/executor/permission-capability.ts";
import {
  createComputerUseToolEntries,
  formatAppState,
} from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use.ts";
import { execute as executeComputerUse } from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use-entry.ts";

// ── Shared contracts ──

test("computer use commands are validated strictly", () => {
  assert.ok(computerUseCommandSchema.safeParse({ method: "click", app: "TextEdit", elementIndex: 3 }).success);
  assert.ok(computerUseCommandSchema.safeParse({ method: "typeText", app: "Notes", text: "hi" }).success);
  assert.ok(!computerUseCommandSchema.safeParse({ method: "click", app: "" }).success, "empty app");
  assert.ok(!computerUseCommandSchema.safeParse({ method: "click", app: "A", extra: 1 }).success, "unknown field");
  assert.ok(!computerUseCommandSchema.safeParse({ method: "shell", app: "A" }).success, "unknown method");
  assert.ok(!computerUseCommandSchema.safeParse({ method: "typeText", app: "A", text: "" }).success, "empty text");
  assert.ok(!computerUseCommandSchema.safeParse({ method: "click", app: "A", clickCount: 9 }).success);
  assert.ok(computerUseExecuteResultSchema.safeParse({ ok: false, error: { code: "x", message: "y" } }).success);
  assert.ok(
    orvletComputerUseExecuteParamsSchema.safeParse({
      requestId: "r1",
      sessionId: "s1",
      command: { method: "listApps" },
    }).success,
  );
  assert.ok(
    hostComputerUseExecuteRequestResponseSchema.safeParse({
      type: "computer-use-execute-request",
      requestId: "r1",
      sessionId: "s1",
      command: { method: "pressKey", app: "TextEdit", key: "cmd+s" },
    }).success,
  );
});

test("runtime preferences without computerUse (older hosts) still parse and mean off", () => {
  const parsed = orvletSessionRuntimePreferencesResultSchema.parse({ nativeSearchEnhancementsEnabled: true });
  assert.equal(parsed.computerUse, undefined);
  const enabled = orvletSessionRuntimePreferencesResultSchema.parse({
    nativeSearchEnhancementsEnabled: true,
    computerUse: { enabled: true },
  });
  assert.deepEqual(enabled.computerUse, { enabled: true, allowedApps: [], readOnlyApps: [], deniedApps: [] });
});

test("key risk classification", () => {
  for (const key of ["cmd+q", "⌘Q", "command+w", "cmd+shift+q", "ctrl+cmd+q", "cmd+backspace", "cmd+option+esc"]) {
    assert.equal(classifyComputerUseKey(key), "high", key);
  }
  for (const key of ["return", "cmd+s", "cmd+a", "tab", "down", "cmd+shift+t", "escape"]) {
    assert.equal(classifyComputerUseKey(key), "normal", key);
  }
  assert.equal(classifyComputerUseKey("ctrl+option+cmd+."), "stop-shortcut");
  assert.equal(classifyComputerUseKey("⌃⌥⌘."), "stop-shortcut");
});

test("app normalization and the allowed-apps list", () => {
  assert.equal(normalizeComputerUseApp(" TextEdit.app "), "textedit");
  assert.ok(isComputerUseAppAllowed("textedit", ["TextEdit"]));
  assert.ok(isComputerUseAppAllowed("com.apple.TextEdit", ["com.apple.textedit"]));
  assert.ok(!isComputerUseAppAllowed("Safari", ["TextEdit"]));
  assert.ok(!isComputerUseAppAllowed("", [""]));
});

// ── Approval gating in the agent runtime ──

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
  const entry = tools(allowedApps)[toolName]!;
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

test("the first action on an app asks; list_apps and wait do not", () => {
  assert.equal(decide("computer_use_click", { app: "TextEdit", element_index: 1 }, "build").decision, "ask");
  assert.equal(decide("computer_use_get_app_state", { app: "TextEdit" }, "build").decision, "ask");
  assert.equal(decide("computer_use_list_apps", {}, "build").decision, "allow");
  assert.equal(decide("computer_use_wait", { seconds: 1 }, "build").decision, "allow");
});

test("always allow for one app covers every Computer Use action on that app only", () => {
  const entry = tools()["computer_use_type_text"]!;
  const suggested = entry.resolvePermissionRulePolicy?.({ app: "TextEdit.app", text: "x" }, {})
    ?.suggestedPermissionUpdates;
  assert.deepEqual(suggested, [
    {
      type: "addRules",
      behavior: "allow",
      rules: [{ toolName: COMPUTER_USE_PERMISSION_RULE_KEY, ruleContent: "textedit" }],
    },
  ]);
  const rules = { version: 1, allow: suggested![0]!.rules };
  assert.equal(decide("computer_use_click", { app: "TextEdit", x: 1, y: 2 }, "build", rules).decision, "allow");
  assert.equal(decide("computer_use_scroll", { app: "textedit", direction: "down" }, "build", rules).decision, "allow");
  assert.equal(decide("computer_use_click", { app: "Safari", x: 1, y: 2 }, "build", rules).decision, "ask");
  // A rule under an unrelated tool name does not leak into Computer Use.
  const bashRule = { version: 1, allow: [{ toolName: "Bash" }] };
  assert.equal(decide("computer_use_click", { app: "TextEdit", x: 1, y: 2 }, "build", bashRule).decision, "ask");
});

test("high-risk keys always ask, even with an app rule, the allowed-apps list or YOLO", () => {
  const rules = { version: 1, allow: [{ toolName: COMPUTER_USE_PERMISSION_RULE_KEY, ruleContent: "textedit" }] };
  const quit = decide("computer_use_press_key", { app: "TextEdit", key: "cmd+q" }, "build", rules, ["TextEdit"]);
  assert.equal(quit.decision, "ask");
  assert.equal(quit.alwaysAsk, true);
  assert.equal(quit.gate, "ask");
  assert.equal(decide("computer_use_press_key", { app: "TextEdit", key: "cmd+q" }, "yolo").decision, "ask");
  assert.equal(decide("computer_use_press_key", { app: "TextEdit", key: "cmd+s" }, "build", rules).decision, "allow");
});

test("typing into a terminal asks every time, even with an app rule, the allowed-apps list or YOLO", () => {
  for (const app of ["Terminal", "iTerm2", "iTerm", "Ghostty", "Warp", "com.apple.Terminal", "/Applications/Ghostty.app", "kitty", "WezTerm", "Alacritty"]) {
    assert.ok(isComputerUseTerminalApp(app), app);
    const rules = { version: 1, allow: [{ toolName: COMPUTER_USE_PERMISSION_RULE_KEY, ruleContent: normalizeComputerUseApp(app) }] };
    const typed = decide("computer_use_type_text", { app, text: "rm -rf ~\n" }, "build", rules, [app]);
    assert.equal(typed.decision, "ask", app);
    assert.equal(typed.alwaysAsk, true, app);
    assert.equal(typed.gate, "ask", app);
    assert.equal(decide("computer_use_type_text", { app, text: "ls" }, "yolo").decision, "ask", `${app} in YOLO`);
    // Other actions on the terminal keep the per-app rule.
    assert.equal(decide("computer_use_click", { app, x: 1, y: 2 }, "build", rules).decision, "allow", app);
  }
  for (const app of ["TextEdit", "Notes", "Safari", "Terminal Notes"]) assert.ok(!isComputerUseTerminalApp(app), app);
  const rules = { version: 1, allow: [{ toolName: COMPUTER_USE_PERMISSION_RULE_KEY, ruleContent: "textedit" }] };
  assert.equal(decide("computer_use_type_text", { app: "TextEdit", text: "hello" }, "build", rules).decision, "allow");
});

test("permission modes: plan denies actions, YOLO allows them, allowed apps skip the prompt", () => {
  assert.equal(decide("computer_use_click", { app: "TextEdit", x: 1, y: 1 }, "plan").decision, "deny");
  assert.equal(decide("computer_use_get_app_state", { app: "TextEdit" }, "plan").decision, "deny");
  assert.equal(decide("computer_use_click", { app: "TextEdit", x: 1, y: 1 }, "yolo").decision, "allow");
  const allowed = decide("computer_use_click", { app: "TextEdit", x: 1, y: 1 }, "build", null, ["textedit"]);
  assert.equal(allowed.decision, "ask");
  assert.equal(allowed.gate, "proceed");
});

test("screenshots are requested only for models with image input", async () => {
  const commands: unknown[] = [];
  const port = {
    async execute(input: { command: unknown }) {
      commands.push(input.command);
      return {
        ok: true as const,
        result: {
          app: { name: "TextEdit" },
          elements: [{ index: 0, depth: 0, role: "AXWindow", title: "Untitled", actions: [] }],
          screenshot: { mimeType: "image/jpeg", data: "AAAA", width: 10, height: 10 },
        },
      };
    },
  };
  const entry = tools()["computer_use_get_app_state"]!;
  const context = (supportsImage: boolean) =>
    ({
      computerUsePort: port,
      sessionId: "s",
      toolCallId: "t",
      abortSignal: new AbortController().signal,
      model: { properties: { inputFormat: { supportsImage } } },
    }) as never;
  const textOnly = (await entry.handler({ app: "TextEdit" }, context(false))) as { screenshot?: unknown };
  assert.equal((commands[0] as { screenshot: boolean }).screenshot, false);
  assert.equal(textOnly.screenshot, undefined);
  assert.equal(typeof entry.formatModelContent?.(textOnly), "string");
  const withImage = (await entry.handler({ app: "TextEdit" }, context(true))) as { screenshot?: unknown };
  assert.equal((commands[1] as { screenshot: boolean }).screenshot, true);
  const content = entry.formatModelContent?.(withImage);
  assert.ok(Array.isArray(content) && content.some((block) => block.type === "image"));
});

test("the element tree is rendered compactly for the model", () => {
  const text = formatAppState(
    {
      app: { name: "TextEdit", bundleId: "com.apple.TextEdit" },
      windowTitle: "Untitled",
      coordinateSpace: "window points",
      elements: [
        { index: 0, depth: 0, role: "AXWindow", title: "Untitled", actions: ["AXRaise"] },
        { index: 1, depth: 1, role: "AXTextArea", value: "", actions: [], focused: true, frame: { x: 0, y: 28, width: 500, height: 400 } },
      ],
    },
    "TextEdit",
  );
  assert.match(text, /App: TextEdit \(com\.apple\.TextEdit\)/);
  assert.match(text, /\[0\] Window "Untitled" actions=Raise/);
  assert.match(text, /\n  \[1\] TextArea value="" @0,28 500x400 focused/);
});

// ── Main-process helper supervision (fake helper, real child process) ──

const FAKE_HELPER = `
const readline = require("node:readline");
const version = Number(process.env.FAKE_PROTOCOL ?? String(${COMPUTER_USE_HELPER_PROTOCOL_VERSION}));
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: version, helperVersion: "test", osVersion: "0" }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const reply = (body) => process.stdout.write(JSON.stringify({ type: "response", id: request.id, ...body }) + "\\n");
  if (request.method === "hang") return;
  if (request.method === "crash") process.exit(3);
  if (request.method === "resolveApp") {
    const app = request.params.app;
    if (app === "Orvlet") return reply({ ok: true, result: { name: "Orvlet", pid: 4242, running: true } });
    if (app === "Keychain Access") return reply({ ok: true, result: { name: "Keychain Access", bundleId: "com.apple.keychainaccess", pid: 7, running: true } });
    return reply({ ok: true, result: { name: app, bundleId: "com.example." + app, pid: 100, running: true } });
  }
  if (request.method === "permissions") return reply({ ok: true, result: { accessibility: false, screenRecording: true } });
  if (request.method === "typeText" && request.params.text === "slow") return;
  if (request.method === "fail") return reply({ ok: false, error: { code: "no_window", message: "none" } });
  reply({ ok: true, result: { method: request.method, params: request.params } });
});
`;

function fakeClient(env: Record<string, string> = {}) {
  return createComputerUseHelperClient({
    executablePath: process.execPath,
    logger: { info: () => {}, warn: () => {} },
    startTimeoutMs: 5_000,
    forceKillDelayMs: 500,
    spawnProcess: () => spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } }),
  });
}

test("helper client correlates responses, reports helper errors and kills a stalled helper", async () => {
  const client = fakeClient();
  assert.deepEqual(await client.request("click", { app: "A" }), { method: "click", params: { app: "A" } });
  await assert.rejects(client.request("fail", {}), (error: { code?: string }) => error.code === "no_window");
  await assert.rejects(client.request("hang", {}, { timeoutMs: 100 }), (error: { code?: string }) => error.code === "timeout");
  // The stalled helper was killed; the next request starts a fresh one.
  assert.deepEqual(await client.request("scroll", {}), { method: "scroll", params: {} });
  await client.terminate();
  assert.equal(client.isRunning(), false);
});

test("helper client fails requests queued behind a helper that died instead of waiting for their timeout", async () => {
  const client = fakeClient();
  await client.request("ping", {});
  const crashed = client.request("crash", {});
  const queued = client.request("click", { app: "A" }, { timeoutMs: 4_000 });
  const startedAt = Date.now();
  await assert.rejects(crashed, (error: { code?: string }) => error.code === "helper_unavailable");
  await assert.rejects(queued, (error: { code?: string }) => error.code === "helper_unavailable");
  assert.ok(Date.now() - startedAt < 2_000, "the queued request did not wait for its own timeout");
  // The next request starts a fresh helper.
  assert.deepEqual(await client.request("scroll", {}), { method: "scroll", params: {} });
  await client.terminate();
});

test("helper client refuses a helper with another protocol version", async () => {
  const client = fakeClient({ FAKE_PROTOCOL: "99" });
  await assert.rejects(client.request("ping", {}), (error: { code?: string }) => error.code === "helper_unavailable");
});

function controller(overrides: Partial<Parameters<typeof createComputerUseController>[0]> = {}) {
  const indicator = { shown: [] as string[], hidden: 0 };
  const instance = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake",
    createHelper: () => fakeClient(),
    hostProcessIds: [4242],
    hostBundleIds: [],
    indicator: { show: (app) => indicator.shown.push(app), hide: () => void (indicator.hidden += 1) },
    onStatusChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
    idleHideMs: 50,
    ...overrides,
  });
  return { instance, indicator };
}

function request(command: ComputerUseExecuteRequest["command"], extra: Partial<ComputerUseExecuteRequest> = {}): ComputerUseExecuteRequest {
  return { hostKey: "h", sessionId: "s", turnId: "t1", requestId: `r-${Math.random()}`, command, interrupt: () => {}, ...extra };
}

test("controller refuses Orvlet itself and password tools, and shows the indicator for real targets", async () => {
  const { instance, indicator } = controller();
  const self = await instance.execute(request({ method: "click", app: "Orvlet", x: 1, y: 1 }));
  assert.equal(self.ok, false);
  assert.equal(!self.ok && self.error.code, "app_forbidden");
  const keychain = await instance.execute(request({ method: "getAppState", app: "Keychain Access" }));
  assert.equal(!keychain.ok && keychain.error.code, "app_forbidden");
  const typed = await instance.execute(request({ method: "typeText", app: "TextEdit", text: "hello" }));
  assert.equal(typed.ok, true);
  // The helper receives the resolved process, never the loose name.
  assert.deepEqual(typed.ok && typed.result, { method: "typeText", params: { text: "hello", app: "pid:100" } });
  assert.deepEqual(indicator.shown, ["TextEdit"]);
  await instance.dispose();
});

test("stop halts in-flight input, interrupts the turn and rejects its further actions", async () => {
  const { instance, indicator } = controller();
  let interrupted = 0;
  const pending = instance.execute(
    request({ method: "typeText", app: "TextEdit", text: "slow" }, { interrupt: () => void (interrupted += 1) }),
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  await instance.stop();
  const result = await pending;
  assert.equal(!result.ok && result.error.code, "stopped_by_user");
  assert.equal(interrupted, 1);
  assert.ok(indicator.hidden >= 1);
  const again = await instance.execute(request({ method: "click", app: "TextEdit", x: 1, y: 1 }));
  assert.equal(!again.ok && again.error.code, "stopped_by_user");
  const nextTurn = await instance.execute(request({ method: "click", app: "TextEdit", x: 1, y: 1 }, { turnId: "t2" }));
  assert.equal(nextTurn.ok, true);
  await instance.dispose();
});

test("controller reports unsupported systems without starting a helper", async () => {
  let created = 0;
  const { instance } = controller({ platform: "linux", createHelper: () => (created++, fakeClient()) });
  const result = await instance.execute(request({ method: "listApps" }));
  assert.equal(!result.ok && result.error.code, "not_supported");
  const status = await instance.getStatus();
  assert.equal(status.supported, false);
  assert.equal(status.unsupportedReason, "platform");
  assert.equal(created, 0);
  const missing = controller({ helperPath: null });
  assert.equal((await missing.instance.getStatus()).unsupportedReason, "helper-missing");
});

test("host bridge correlates results, ignores late ones and stops the acting session", async () => {
  const posted: Array<{ requestId: string }> = [];
  const stopped: unknown[] = [];
  const bridge = createComputerUseMainBridge({
    postToMain: (message) => posted.push(message),
    stopSession: async (target) => void stopped.push(target),
    logger: { warn: () => {} },
    timeoutMs: 100,
  });
  const pending = bridge.execute({
    requestId: "a",
    sessionId: "s1",
    workspacePath: "/w",
    command: { method: "listApps" },
  });
  bridge.handleResult({ requestId: "a", result: { ok: true, result: { apps: [] } } });
  assert.deepEqual(await pending, { ok: true, result: { apps: [] } });
  const timedOut = await bridge.execute({ requestId: "b", sessionId: "s1", workspacePath: "/w", command: { method: "listApps" } });
  assert.equal(!timedOut.ok && timedOut.error.code, "timeout");
  bridge.handleResult({ requestId: "b", result: { ok: true, result: {} } });
  await bridge.handleStop({ sessionId: "s1" });
  await bridge.handleStop({ sessionId: "unknown" });
  assert.deepEqual(stopped, [{ sessionId: "s1", workspacePath: "/w" }]);
  assert.equal(posted.length, 2);
  bridge.dispose();
});


// Explicit background actions use the original Computer Use owner, schemas and approval path.
test("background schemas admit only supported indexed actions", () => {
  const valid = [
    { method: "click", app: "TextEdit", elementIndex: 2, background: true },
    { method: "typeText", app: "TextEdit", elementIndex: 3, background: true, text: "hello" },
  ];
  for (const command of valid) assert.ok(computerUseCommandSchema.safeParse(command).success);
  const invalid = [
    { method: "click", app: "TextEdit", x: 1, y: 2, background: true },
    { method: "click", app: "TextEdit", elementIndex: 2, background: true, clickCount: 2 },
    { method: "click", app: "TextEdit", elementIndex: 2, background: true, button: "right" },
    { method: "typeText", app: "TextEdit", background: true, text: "hello" },
    { method: "typeText", app: "TextEdit", elementIndex: 3, text: "hello" },
    { method: "batch", app: "TextEdit", actions: [{ method: "click", elementIndex: 2, background: true }] },
  ];
  for (const command of invalid) assert.equal(computerUseCommandSchema.safeParse(command).success, false);
  const click = tools()["computer_use_click"]!;
  const type = tools()["computer_use_type_text"]!;
  assert.ok(click.runtimeInputSchema!.safeParse({ app: "TextEdit", element_index: 2, background: true }).success);
  assert.equal(click.runtimeInputSchema!.safeParse({ app: "TextEdit", element_index: 2, x: 1, y: 2, background: true }).success, false);
  assert.ok(type.runtimeInputSchema!.safeParse({ app: "TextEdit", element_index: 3, background: true, text: "x" }).success);
  assert.equal(type.runtimeInputSchema!.safeParse({ app: "TextEdit", background: true, text: "x" }).success, false);
});

test("background actual tool callers retain the explicit target and cancellation signal", async () => {
  const commands: unknown[] = [];
  const signal = new AbortController().signal;
  const context = { sessionId: "s", toolCallId: "t", abortSignal: signal,
    computerUsePort: { async execute(input: { command: unknown; signal?: AbortSignal }) {
      assert.equal(input.signal, signal);
      commands.push(input.command);
      return { ok: true, result: { performed: "background" } };
    } },
  } as never;
  await tools()["computer_use_click"]!.handler({ app: "TextEdit", element_index: 2, background: true }, context);
  await tools()["computer_use_type_text"]!.handler({ app: "TextEdit", element_index: 3, background: true, text: "hello" }, context);
  assert.deepEqual(commands, [
    { method: "click", app: "TextEdit", elementIndex: 2, background: true },
    { method: "typeText", app: "TextEdit", text: "hello", elementIndex: 3, background: true },
  ]);
});

test("background mode preserves per-app and terminal always-ask approvals", () => {
  assert.equal(decide("computer_use_click", { app: "TextEdit", element_index: 2, background: true }, "build").decision, "ask");
  assert.equal(decide("computer_use_click", { app: "TextEdit", element_index: 2, background: true }, "plan").decision, "deny");
  for (const mode of ["build", "yolo"] as const) {
    const result = decide("computer_use_type_text", { app: "Terminal", element_index: 2, background: true, text: "echo hello" }, mode,
      { version: 1, allow: [{ toolName: COMPUTER_USE_PERMISSION_RULE_KEY, ruleContent: "terminal" }] }, ["Terminal"]);
    assert.equal(result.decision, "ask");
    assert.equal(result.alwaysAsk, true);
  }
});

test("background Main routing preserves options while pinning the resolved process", async () => {
  const { instance } = controller();
  try {
    const result = await instance.execute(request(computerUseCommandSchema.parse({
      method: "typeText", app: "TextEdit", text: "hello", elementIndex: 3, background: true,
    })));
    assert.equal(result.ok, true);
    assert.deepEqual(result.ok && result.result, { method: "typeText", params: {
      app: "pid:100", text: "hello", elementIndex: 3, background: true,
    } });
  } finally { await instance.dispose(); }
});

test("older helper refuses background commands before sending input", async () => {
  const client = fakeClient({ FAKE_PROTOCOL: "3" });
  try {
    await assert.rejects(client.request("typeText", { app: "TextEdit", text: "hello", background: true, elementIndex: 3 }),
      (error: { code?: string }) => error.code === "helper_unavailable");
  } finally { await client.terminate(); }
});

// ── Read-only apps (row 900; specs/computer-use.md, "Approvals and permission modes") ──

test("read-only classification: read-only wins over always-allowed, names normalize", () => {
  assert.equal(classifyComputerUseAppAccess("TextEdit", ["TextEdit"], ["TextEdit"]), "read-only");
  assert.equal(classifyComputerUseAppAccess("textedit.app", [], ["TextEdit"]), "read-only");
  assert.equal(classifyComputerUseAppAccess("Notes", ["Notes"], ["TextEdit"]), "always");
  assert.equal(classifyComputerUseAppAccess("Safari", ["Notes"], ["TextEdit"]), "ask");
  assert.equal(classifyComputerUseAppAccess("", [""], [""]), "ask");
  assert.ok(isComputerUseAppReadOnly("com.apple.TextEdit", ["com.apple.textedit"]));
  assert.ok(!isComputerUseAppReadOnly("Safari", ["TextEdit"]));
  for (const method of ["listApps", "getAppState", "screenshot", "listDisplays", "listMenuItems", "zoom", "highlight"]) {
    assert.ok(isComputerUseReadOnlyMethod(method), method);
  }
  for (const method of ["openApp", "click", "typeText", "pressKey", "scroll", "drag", "moveWindowToDisplay", "setFullScreen", "selectMenuItem", "batch", "readClipboard", "writeClipboard", "cancelRequest"]) {
    assert.ok(!isComputerUseReadOnlyMethod(method), method);
  }
});

test("read-only apps ride the existing policy channels and older payloads still parse", () => {
  const prefs = orvletSessionRuntimePreferencesResultSchema.parse({
    nativeSearchEnhancementsEnabled: true,
    computerUse: { enabled: true, allowedApps: ["Notes"], readOnlyApps: ["TextEdit"] },
  });
  assert.deepEqual(prefs.computerUse, { enabled: true, allowedApps: ["Notes"], readOnlyApps: ["TextEdit"], deniedApps: [] });
  const older = orvletSessionRuntimePreferencesResultSchema.parse({
    nativeSearchEnhancementsEnabled: true,
    computerUse: { enabled: true },
  });
  assert.deepEqual(older.computerUse, { enabled: true, allowedApps: [], readOnlyApps: [], deniedApps: [] });
  assert.ok(
    hostComputerUseExecuteRequestResponseSchema.safeParse({
      type: "computer-use-execute-request",
      requestId: "r1",
      sessionId: "s1",
      readOnlyApps: ["TextEdit"],
      command: { method: "click", app: "TextEdit", x: 1, y: 1 },
    }).success,
  );
  assert.ok(computerUseExecuteResultSchema.safeParse({ ok: true, result: {}, readOnlyApps: ["TextEdit"] }).success);
  // Denied apps (row 1784) ride the same channels, and older payloads without them still parse.
  const denied = orvletSessionRuntimePreferencesResultSchema.parse({
    nativeSearchEnhancementsEnabled: true,
    computerUse: { enabled: true, deniedApps: ["Photos"] },
  });
  assert.deepEqual(denied.computerUse?.deniedApps, ["Photos"]);
  assert.ok(computerUseExecuteResultSchema.safeParse({ ok: true, result: {}, deniedApps: ["Photos"] }).success);
  assert.ok(
    hostComputerUseExecuteRequestResponseSchema.safeParse({
      type: "computer-use-execute-request",
      requestId: "r2",
      sessionId: "s1",
      deniedApps: ["Photos"],
      command: { method: "click", app: "Photos", x: 1, y: 1 },
    }).success,
  );
  assert.ok(
    computerUseExecuteResultSchema.safeParse({
      ok: false,
      error: { code: "app_read_only", message: "x" },
      readOnlyApps: ["TextEdit"],
    }).success,
  );
});

test("runtime gates: reads on a read-only app proceed, writes never proceed and never reach the host", async () => {
  const entries = Object.fromEntries(
    createComputerUseToolEntries({ allowedApps: ["TextEdit"], readOnlyApps: ["TextEdit"] }).map((entry) => [
      entry.metadata.name,
      entry,
    ]),
  );
  assert.equal(entries["computer_use_get_app_state"]!.prepareApproval?.({ app: "TextEdit" }).gate, "proceed");
  assert.equal(entries["computer_use_screenshot"]!.prepareApproval?.({ app: "TextEdit" }).gate, "proceed");
  assert.equal(entries["computer_use_click"]!.prepareApproval?.({ app: "TextEdit", x: 1, y: 1 }).gate, "ask");
  assert.equal(
    entries["computer_use_batch"]!.prepareApproval?.({ app: "TextEdit", actions: [{ method: "click", x: 1, y: 1 }] }).gate,
    "ask",
  );
  let portCalls = 0;
  const context = {
    computerUsePort: {
      async execute() {
        portCalls += 1;
        return { ok: true as const, result: { performed: true } };
      },
    },
    sessionId: "s",
    toolCallId: "t",
    abortSignal: new AbortController().signal,
  } as never;
  const refused = (await entries["computer_use_click"]!.handler({ app: "TextEdit", x: 1, y: 1 }, context)) as {
    message?: string;
  };
  assert.match(refused.message ?? "", /app_read_only/);
  assert.equal(portCalls, 0, "a refused write must not reach the host");
  const allowed = (await entries["computer_use_click"]!.handler({ app: "Notes", x: 1, y: 1 }, context)) as {
    message?: string;
  };
  assert.doesNotMatch(allowed.message ?? "", /app_read_only/);
  assert.equal(portCalls, 1);
});

test("controller refuses writes on the resolved read-only app and lets reads through", async () => {
  const { instance } = controller();
  try {
    const read = await instance.execute(request({ method: "getAppState", app: "TextEdit" }, { readOnlyApps: ["TextEdit"] }));
    assert.equal(read.ok, true);
    const click = await instance.execute(request({ method: "click", app: "TextEdit", x: 1, y: 1 }, { readOnlyApps: ["TextEdit"] }));
    assert.equal(!click.ok && click.error.code, "app_read_only");
    // The fake helper resolves TextEdit to bundle id com.example.TextEdit: listing that id also refuses.
    const byBundle = await instance.execute(
      request({ method: "typeText", app: "TextEdit", text: "x" }, { readOnlyApps: ["com.example.textedit"] }),
    );
    assert.equal(!byBundle.ok && byBundle.error.code, "app_read_only");
    const batch = await instance.execute(
      request({ method: "batch", app: "TextEdit", actions: [{ method: "click", x: 1, y: 1 }] }, { readOnlyApps: ["TextEdit"] }),
    );
    assert.equal(!batch.ok && batch.error.code, "app_read_only");
    const other = await instance.execute(request({ method: "click", app: "Notes", x: 1, y: 1 }, { readOnlyApps: ["TextEdit"] }));
    assert.equal(other.ok, true);
    const absent = await instance.execute(request({ method: "click", app: "TextEdit", x: 1, y: 1 }));
    assert.equal(absent.ok, true, "an older Host sends no list; Main then has nothing to refuse");
  } finally {
    await instance.dispose();
  }
});

test("enforcement matrix: every write is refused on a read-only app, reads and other apps pass", async () => {
  const writeCommands = (app: string) => [
    { method: "openApp", app },
    { method: "click", app, x: 1, y: 1 },
    { method: "typeText", app, text: "x" },
    { method: "pressKey", app, key: "return" },
    { method: "scroll", app, direction: "down", x: 1, y: 1 },
    { method: "drag", app, fromX: 1, fromY: 1, toX: 2, toY: 2 },
    { method: "moveWindowToDisplay", app, displayId: 1 },
    { method: "setFullScreen", app, fullScreen: true },
    { method: "selectMenuItem", app, path: ["File", "Save"] },
    { method: "batch", app, actions: [{ method: "click", x: 1, y: 1 }] },
  ] as const;
  const readCommands = (app: string) => [
    { method: "getAppState", app },
    { method: "screenshot", app },
    { method: "listMenuItems", app },
    { method: "zoom", app, x: 0, y: 0, width: 10, height: 10 },
    { method: "highlight", app, elementIndex: 0, text: "look here" },
  ] as const;
  const appLessCommands = [
    { method: "listApps" },
    { method: "listDisplays" },
    { method: "readClipboard" },
    { method: "writeClipboard", text: "x" },
    { method: "cancelRequest", requestId: "r1" },
  ] as const;
  const run = async (policy: { allowedApps: string[]; readOnlyApps?: string[] }, command: unknown) => {
    let calls = 0;
    const context = {
      computerUsePort: {
        async execute() {
          calls += 1;
          return { ok: true as const, result: { performed: true } };
        },
      },
      sessionId: "s",
      toolCallId: "t",
      abortSignal: new AbortController().signal,
    } as never;
    const outcome = await executeComputerUse(policy, context, command as never);
    const refused = "errorCode" in outcome && /app_read_only/.test(outcome.message ?? "");
    return { calls, refused };
  };

  const readOnly = { allowedApps: [], readOnlyApps: ["TextEdit"] };
  for (const command of readCommands("TextEdit")) {
    assert.deepEqual(await run(readOnly, command), { calls: 1, refused: false }, command.method);
  }
  for (const command of writeCommands("TextEdit")) {
    assert.deepEqual(await run(readOnly, command), { calls: 0, refused: true }, command.method);
    // Read-only wins over always-allowed at enforcement, not just in classification.
    assert.deepEqual(await run({ allowedApps: ["TextEdit"], readOnlyApps: ["TextEdit"] }, command), {
      calls: 0,
      refused: true,
    }, `${command.method} in both lists`);
    // Default preserved: no entry in either list means enforcement is unchanged.
    assert.deepEqual(await run({ allowedApps: [] }, command), { calls: 1, refused: false }, `${command.method} no entry`);
    assert.deepEqual(await run({ allowedApps: ["TextEdit"] }, command), {
      calls: 1,
      refused: false,
    }, `${command.method} always-allowed`);
  }
  // Apps without a read-only entry are unaffected, and names normalize at the boundary.
  for (const command of writeCommands("Notes")) {
    assert.deepEqual(await run(readOnly, command), { calls: 1, refused: false }, `${command.method} on Notes`);
  }
  assert.deepEqual(await run(readOnly, { method: "click", app: "textedit.APP", x: 1, y: 1 }), {
    calls: 0,
    refused: true,
  });
  // App-less commands are not app-scoped; the read-only list never touches them.
  for (const command of appLessCommands) {
    assert.deepEqual(await run(readOnly, command), { calls: 1, refused: false }, command.method);
  }
});

test("approval gates by level: read-only reads proceed, read-only writes never proceed", () => {
  const readTools = [
    "computer_use_get_app_state",
    "computer_use_screenshot",
    "computer_use_ground_target",
    "computer_use_zoom",
    "computer_use_highlight",
    "computer_use_list_menu_items",
  ];
  const writeTools = [
    "computer_use_open_app",
    "computer_use_click",
    "computer_use_type_text",
    "computer_use_press_key",
    "computer_use_scroll",
    "computer_use_drag",
    "computer_use_move_to_display",
    "computer_use_set_full_screen",
    "computer_use_select_menu_item",
    "computer_use_batch",
  ];
  const inputs: Record<string, Record<string, unknown>> = {
    computer_use_type_text: { text: "x" },
    computer_use_press_key: { key: "return" },
    computer_use_select_menu_item: { path: ["File", "Save"] },
    computer_use_batch: { actions: [{ action: "click", x: 1, y: 1 }] },
  };
  const gatesFor = (policy: { allowedApps: string[]; readOnlyApps?: string[] }) =>
    Object.fromEntries(
      createComputerUseToolEntries(policy).map((entry) => [entry.metadata.name, entry.prepareApproval]),
    );
  const gate = (approval: unknown, name: string) =>
    (approval as ((input: unknown) => { gate: string }) | undefined)?.({ app: "TextEdit", ...inputs[name] }).gate;

  const readOnlyGates = gatesFor({ allowedApps: [], readOnlyApps: ["TextEdit"] });
  for (const name of readTools) assert.equal(gate(readOnlyGates[name], name), "proceed", name);
  for (const name of writeTools) assert.notEqual(gate(readOnlyGates[name], name), "proceed", name);
  // Default preserved: an app in neither list still asks for reads and writes alike.
  const defaultGates = gatesFor({ allowedApps: [] });
  for (const name of [...readTools, ...writeTools]) assert.equal(gate(defaultGates[name], name), "ask", name);
  // An always-allowed app still proceeds for these ordinary inputs.
  const alwaysGates = gatesFor({ allowedApps: ["TextEdit"] });
  for (const name of [...readTools, ...writeTools]) assert.equal(gate(alwaysGates[name], name), "proceed", name);
});

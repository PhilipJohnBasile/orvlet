// Teach mode (specs/computer-use.md, "Teach mode"): computer_use_highlight outlines a control with a
// note and never sends input. Contracts, approval, Main routing with a fake helper and a recording
// overlay, and the overlay layout. Run: pnpm exec tsx --test tests/computer-use-teach.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { classifyComputerUseAction, COMPUTER_USE_PERMISSION_RULE_KEY, computerUseCommandSchema } from "../packages/shared/src/index.ts";
import { createComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { createComputerUseController, type ComputerUseExecuteRequest } from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import { escapeTeachText, placeTeachCallout, renderTeachOverlayHtml } from "../packages/desktop/src/main/computerUse/teachOverlay.ts";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../apps/orvlet-cli/packages/core/src/tool/executor/permission-capability.ts";
import { createComputerUseToolEntries } from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use.ts";

const FAKE_HELPER = `
const readline = require("node:readline");
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 6, helperVersion: "test", osVersion: "0" }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const reply = (body) => process.stdout.write(JSON.stringify({ type: "response", id: request.id, ...body }) + "\\n");
  if (request.method === "resolveApp") {
    const app = request.params.app;
    if (app === "1Password") return reply({ ok: true, result: { name: "1Password", bundleId: "com.1password.1password", pid: 9, running: true } });
    return reply({ ok: true, result: { name: app, bundleId: "com.example." + app, pid: 100, running: true } });
  }
  if (request.method === "resolveRegion" && request.params.elementIndex === 71) return reply({ ok: true, result: { rect: { x: 10, y: 20, width: 597, height: 19 }, element: { role: "AXTextArea" } } });
  if (request.method === "resolveRegion" && request.params.elementIndex === 72) return reply({ ok: true, result: { rect: { x: 10, y: 20, width: 30, height: 20 }, element: { role: "AXCheckBox", label: "Bold", value: "secret" } } });
  if (request.method === "resolveRegion" && request.params.x === 99) return reply({ ok: true, result: { rect: { x: 550, y: 390, width: 80, height: 24 }, windowMoved: true } });
  if (request.method === "resolveRegion") return reply({ ok: true, result: { rect: { x: 400, y: 300, width: 80, height: 24 }, echo: request.params } });
  reply({ ok: false, error: { code: "unexpected", message: request.method } });
});
`;

function controller() {
  const shown: Array<{ rect: unknown; text: string; seconds: number }> = [];
  let hidden = 0;
  const helperRequests: string[] = [];
  const instance = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 27,
    helperPath: "/fake",
    createHelper: () => {
      const client = createComputerUseHelperClient({
        executablePath: process.execPath,
        logger: { info: () => {}, warn: () => {} },
        startTimeoutMs: 5_000,
        forceKillDelayMs: 500,
        spawnProcess: () => spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"] }),
      });
      const request = client.request.bind(client);
      client.request = (method, params, options) => {
        helperRequests.push(method);
        return request(method, params, options);
      };
      return client;
    },
    hostProcessIds: [4242],
    hostBundleIds: [],
    indicator: { show: () => {}, hide: () => {} },
    teachOverlay: { show: (highlight) => shown.push(highlight), hide: () => void (hidden += 1) },
    onStatusChanged: () => {},
    logger: { info: () => {}, warn: () => {} },
    idleHideMs: 50,
  });
  return { instance, shown, hidden: () => hidden, helperRequests };
}

const request = (command: ComputerUseExecuteRequest["command"]): ComputerUseExecuteRequest => ({
  hostKey: "h",
  sessionId: "s",
  turnId: "t1",
  requestId: `r-${Math.random()}`,
  command,
  interrupt: () => {},
});

test("highlight: strict contract, per-app approval, normal risk", () => {
  const ok = (command: unknown) => computerUseCommandSchema.safeParse(command).success;
  assert.ok(ok({ method: "highlight", app: "TextEdit", elementIndex: 4, text: "Click Bold" }));
  assert.ok(ok({ method: "highlight", app: "TextEdit", x: 1, y: 2, width: 30, height: 10, text: "Here", seconds: 20 }));
  assert.ok(!ok({ method: "highlight", app: "TextEdit", elementIndex: 4, text: "x".repeat(281) }));
  assert.ok(!ok({ method: "highlight", app: "TextEdit", elementIndex: 4, text: "x", seconds: 600 }));
  assert.ok(!ok({ method: "batch", app: "TextEdit", actions: [{ method: "highlight", text: "x" }] }), "not a batch action");
  assert.equal(classifyComputerUseAction("Terminal", { method: "highlight", app: "Terminal", elementIndex: 1, text: "x" } as never), "normal");

  const entry = createComputerUseToolEntries({ allowedApps: [] }).find((tool) => tool.metadata.name === "computer_use_highlight")!;
  const decide = (rules: unknown, mode: "build" | "plan" = "build") =>
    new PermissionService().checkPermission(
      { toolName: entry.metadata.name, input: { app: "TextEdit", element_index: 1, text: "x" }, riskLevel: entry.metadata.riskLevel, mode },
      resolveRuntimePermissionCapability(entry, { app: "TextEdit", element_index: 1, text: "x" }, {}),
      rules as never,
      entry.resolvePermissionRulePolicy?.({ app: "TextEdit", element_index: 1, text: "x" }, {}),
    ).decision;
  assert.equal(decide(null), "ask");
  assert.equal(decide({ version: 1, allow: [{ toolName: COMPUTER_USE_PERMISSION_RULE_KEY, ruleContent: "textedit" }] }), "allow");
  assert.equal(decide(null, "plan"), "deny");
});

test("Main resolves the region with the helper and shows it; no input method is ever sent", async (t) => {
  const { instance, shown, hidden, helperRequests } = controller();
  t.after(() => instance.dispose());
  const result = await instance.execute(request({ method: "highlight", app: "TextEdit", elementIndex: 7, text: "Click Bold", seconds: 15 }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(shown, [{ rect: { x: 400, y: 300, width: 80, height: 24 }, text: "Click Bold", seconds: 15 }]);
  assert.deepEqual(helperRequests.filter((method) => method !== "permissions"), ["resolveApp", "resolveRegion"], "only status reads besides");
  assert.ok(!helperRequests.some((method) => ["click", "typeText", "pressKey", "scroll", "drag"].includes(method)));

  const cleared = await instance.execute(request({ method: "highlight", app: "TextEdit", text: "", clear: true }));
  assert.equal(cleared.ok, true);
  assert.equal(hidden(), 1);

  const forbidden = await instance.execute(request({ method: "highlight", app: "1Password", elementIndex: 1, text: "x" }));
  assert.equal(!forbidden.ok && forbidden.error.code, "app_forbidden");
  assert.equal(shown.length, 1, "nothing is drawn over a forbidden app");

  await instance.stop();
  assert.equal(hidden(), 2, "Stop hides the outline");
  await instance.dispose();
});

test("the tool asks for a region and reports that nothing was clicked", async () => {
  const entry = createComputerUseToolEntries({ allowedApps: [] }).find((tool) => tool.metadata.name === "computer_use_highlight")!;
  const commands: unknown[] = [];
  const context = {
    computerUsePort: {
      async execute(input: { command: unknown }) {
        commands.push(input.command);
        return { ok: true as const, result: { rect: { x: 1, y: 2, width: 3, height: 4 } } };
      },
    },
    sessionId: "s",
    toolCallId: "t",
    abortSignal: new AbortController().signal,
  } as never;
  const missing = (await entry.handler({ app: "TextEdit", text: "x" }, context)) as { result?: boolean; message?: string };
  assert.equal(missing.result, false);
  assert.equal(commands.length, 0);
  const done = (await entry.handler({ app: "TextEdit", element_index: 3, text: "Click Bold" }, context)) as { text: string };
  assert.deepEqual(commands[0], { method: "highlight", app: "TextEdit", elementIndex: 3, text: "Click Bold" });
  assert.match(done.text, /Nothing was clicked/u);
});

test("a window that moved since the last state: Main draws the followed region and the model is told to read the app again", async (t) => {
  const { instance, shown } = controller();
  t.after(() => instance.dispose());
  const moved = await instance.execute(request({ method: "highlight", app: "TextEdit", x: 99, y: 40, width: 80, height: 24, text: "Here" }));
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.deepEqual(moved.ok && moved.result, { rect: { x: 550, y: 390, width: 80, height: 24 }, windowMoved: true });
  assert.deepEqual(shown.at(-1)?.rect, { x: 550, y: 390, width: 80, height: 24 }, "the outline is drawn where the helper followed the window");
  const still = await instance.execute(request({ method: "highlight", app: "TextEdit", x: 10, y: 40, width: 80, height: 24, text: "Here" }));
  assert.equal(still.ok && "windowMoved" in (still.result as object), false, "no flag when the window did not move");
  await instance.dispose();

  const entry = createComputerUseToolEntries({ allowedApps: [] }).find((tool) => tool.metadata.name === "computer_use_highlight")!;
  const contextFor = (result: unknown) =>
    ({
      computerUsePort: { execute: async () => ({ ok: true as const, result }) },
      sessionId: "s",
      toolCallId: "t",
      abortSignal: new AbortController().signal,
    }) as never;
  const warned = (await entry.handler({ app: "TextEdit", x: 99, y: 40, width: 80, height: 24, text: "Here" }, contextFor({ rect: { x: 1, y: 2, width: 3, height: 4 }, windowMoved: true }))) as { text: string };
  assert.match(warned.text, /The window moved since your last computer_use_get_app_state/u);
  assert.match(warned.text, /read the app again/u);
  const quiet = (await entry.handler({ app: "TextEdit", x: 10, y: 40, width: 80, height: 24, text: "Here" }, contextFor({ rect: { x: 1, y: 2, width: 3, height: 4 } }))) as { text: string };
  assert.doesNotMatch(quiet.text, /window moved/u);
});

test("an element index: Main returns what was outlined and the model is told to check it against its note", async (t) => {
  const { instance } = controller();
  t.after(() => instance.dispose());
  const area = await instance.execute(request({ method: "highlight", app: "TextEdit", elementIndex: 71, text: "Click Format in the menu bar" }));
  assert.deepEqual(area.ok && area.result, { rect: { x: 10, y: 20, width: 597, height: 19 }, element: { role: "AXTextArea" } });
  const box = await instance.execute(request({ method: "highlight", app: "TextEdit", elementIndex: 72, text: "Turn on Bold" }));
  assert.deepEqual(box.ok && box.result, { rect: { x: 10, y: 20, width: 30, height: 20 }, element: { role: "AXCheckBox", label: "Bold" } }, "only role and label pass, never other fields");
  const coordinates = await instance.execute(request({ method: "highlight", app: "TextEdit", x: 10, y: 40, width: 80, height: 24, text: "Here" }));
  assert.equal(coordinates.ok && "element" in (coordinates.result as object), false);
  await instance.dispose();

  const entry = createComputerUseToolEntries({ allowedApps: [] }).find((tool) => tool.metadata.name === "computer_use_highlight")!;
  const contextFor = (result: unknown) =>
    ({
      computerUsePort: { execute: async () => ({ ok: true as const, result }) },
      sessionId: "s",
      toolCallId: "t",
      abortSignal: new AbortController().signal,
    }) as never;
  const unlabeled = (await entry.handler({ app: "TextEdit", element_index: 7, text: "Click Format in the menu bar" }, contextFor({ rect: { x: 1, y: 2, width: 3, height: 4 }, element: { role: "AXTextArea" } }))) as { text: string };
  assert.match(unlabeled.text, /Outlined element 7: AXTextArea \(no label\)\. If that is not the control your note describes, call computer_use_get_app_state and highlight the right one\./u);
  const labeled = (await entry.handler({ app: "TextEdit", element_index: 8, text: "Turn on Bold" }, contextFor({ rect: { x: 1, y: 2, width: 3, height: 4 }, element: { role: "AXCheckBox", label: "Bold" } }))) as { text: string };
  assert.match(labeled.text, /Outlined element 8: AXCheckBox "Bold"\./u);
  assert.match(labeled.text, /Nothing was clicked/u);
  const byCoordinates = (await entry.handler({ app: "TextEdit", x: 10, y: 40, width: 80, height: 24, text: "Here" }, contextFor({ rect: { x: 1, y: 2, width: 3, height: 4 } }))) as { text: string };
  assert.doesNotMatch(byCoordinates.text, /Outlined element/u);
});

test("the overlay layout keeps the note on the display and escapes it", () => {
  const display = { x: 0, y: 25, width: 1440, height: 875 };
  const middle = placeTeachCallout({ x: 400, y: 300, width: 80, height: 24 }, display);
  assert.equal(middle.calloutPlacement, "below");
  assert.deepEqual(middle.outline, { x: 0, y: 0, width: 92, height: 36 });
  assert.ok(middle.callout.y > middle.outline.y + middle.outline.height);
  const bottom = placeTeachCallout({ x: 400, y: 860, width: 80, height: 24 }, display);
  assert.equal(bottom.calloutPlacement, "above");
  assert.ok(bottom.window.y + bottom.window.height <= display.y + display.height);
  const right = placeTeachCallout({ x: 1400, y: 300, width: 30, height: 20 }, display);
  assert.ok(right.window.x + right.window.width <= display.x + display.width, "the note moves left to stay on screen");
  const tall = placeTeachCallout({ x: 10, y: 25, width: 300, height: 875 }, display);
  assert.equal(tall.calloutPlacement, "inside");
  assert.equal(escapeTeachText(`<img src=x onerror="alert(1)">`), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  // The label (11 px) and three lines of the note (15 px, line-height 1.35) fit with the padding.
  assert.ok(middle.callout.height >= 18 + 17 + Math.ceil(3 * 15 * 1.35), "the callout fits the label and three lines");
  const html = renderTeachOverlayHtml(middle, "<script>alert(1)</script> Click Bold");
  assert.doesNotMatch(html, /<script>/u);
  assert.match(html, /default-src 'none'; style-src 'unsafe-inline'/u);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; Click Bold/u);
  assert.match(html, /<span class="l">From the agent<\/span><div class="t">&lt;script/u, "every note carries a visible label");
});

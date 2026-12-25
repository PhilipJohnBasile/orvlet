// Real-helper qualification for finding controls and on-screen text, element actions, hover, click
// modifiers and action verification (specs/computer-use.md, "Finding controls", "Element actions",
// "Action verification"). Opt-in: ORVLET_TEST_REAL_COMPUTER_USE=1.
//
// Path under test: the real `computer_use_*` tool entries -> a port adapter -> the Host's Computer Use
// bridge -> Main's controller -> the real helper client -> the real built Swift helper
// (`pnpm --dir packages/desktop prepare:computer-use`) -> Accessibility, ScreenCaptureKit, Vision and
// CGEvent -> a disposable AppKit app compiled from tests/fixtures/computer-use-elements-fixture.swift.
// The fixture reports what AppKit observes (presses, field and slider values, clicks on drawn text with
// the modifiers held, the pointer entering a view), so the helper's answers are checked against the app.
//
// The test never asks for a permission: it reads the helper's non-prompting `permissions` method and
// skips when Accessibility and Screen Recording are not already granted to the process running it. It
// captures one window of its own fixture and no display.
//
// Run: ORVLET_TEST_REAL_COMPUTER_USE=1 pnpm exec tsx --test tests/computer-use-real-elements.test.ts
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ComputerUseCommand, ComputerUseExecuteResult } from "../packages/shared/src/index.ts";
import { createComputerUseHelperClient } from "../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { createComputerUseController } from "../packages/desktop/src/main/computerUse/computerUseController.ts";
import { createComputerUseMainBridge } from "../packages/desktop/src/host/computerUseMainBridge.ts";
import { createComputerUseToolEntries } from "../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const helperPath = process.env.ORVLET_TEST_COMPUTER_USE_HELPER ?? join(root, "packages/desktop/resources/computer-use/orvlet-computer-use");
const enabled = process.platform === "darwin" && process.env.ORVLET_TEST_REAL_COMPUTER_USE === "1";
const FIXTURE_NAME = "OrvletElementsFixture";

type FixtureEvent = { event: string; pid?: number; title?: string; value?: string | number; insideText?: boolean; command?: boolean; shift?: boolean; option?: boolean; control?: boolean; secureEmpty?: boolean };
type Element = { index: number; role: string; title?: string; description?: string; identifier?: string; frame?: { x: number; y: number; width: number; height: number } };

async function launchFixture(directory: string) {
  const executable = join(directory, FIXTURE_NAME);
  await promisify(execFile)("/usr/bin/swiftc", ["-O", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.0`, join(root, "tests/fixtures/computer-use-elements-fixture.swift"), "-o", executable], { timeout: 180_000 });
  const child = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"] });
  const events: FixtureEvent[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    try { events.push(JSON.parse(line) as FixtureEvent); } catch { /* not an event line */ }
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const waitFor = async (predicate: (event: FixtureEvent) => boolean, label: string, timeoutMs = 10_000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const found = events.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for the fixture: ${label}; events ${JSON.stringify(events)}`);
  };
  await waitFor((event) => event.event === "ready", "ready");
  return {
    events,
    waitFor,
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await exited;
      clearTimeout(timer);
    },
  };
}

type PreviewFrameRecord = { capturedAt: number; source: string; width: number; height: number };

function wire(preview?: { frames: PreviewFrameRecord[] }) {
  const logger = { info: () => {}, warn: () => {} };
  const controller = createComputerUseController({
    platform: "darwin",
    darwinMajorVersion: 23,
    helperPath,
    createHelper: (executablePath) => createComputerUseHelperClient({ executablePath, logger }),
    hostProcessIds: [process.pid],
    hostBundleIds: [],
    indicator: { show: () => {}, hide: () => {} },
    onStatusChanged: () => {},
    logger,
    // With a preview, the app stays active between calls so the docked preview keeps refreshing,
    // as it does in the app while a task uses one app.
    idleHideMs: preview ? 30_000 : 50,
    ...(preview
      ? {
          onPreviewFrame: (frame: { capturedAt: number; source: string; width: number; height: number }) => {
            preview.frames.push({ capturedAt: frame.capturedAt, source: frame.source, width: frame.width, height: frame.height });
          },
        }
      : {}),
  });
  let nextRequest = 0;
  const bridge = createComputerUseMainBridge({
    postToMain: (message) => {
      void controller
        .execute({ hostKey: "real-elements-test", sessionId: message.sessionId, ownerWindowId: 1, workspaceKey: root, requestId: message.requestId, command: message.command, interrupt: () => {} })
        .then((result) => bridge.handleResult({ requestId: message.requestId, result }));
    },
    stopSession: async () => {},
    logger: { warn: () => {} },
  });
  const tools = Object.fromEntries(createComputerUseToolEntries({ allowedApps: [] }).map((entry) => [entry.metadata.name, entry]));
  const context = {
    computerUsePort: {
      execute: async (input: { sessionId: string; command: unknown }): Promise<ComputerUseExecuteResult> =>
        bridge.execute({ requestId: `request-${++nextRequest}`, sessionId: input.sessionId, workspacePath: root, command: input.command as ComputerUseCommand }),
    },
    sessionId: "real-elements-session",
    toolCallId: "tool-call",
    abortSignal: new AbortController().signal,
    // A model without image input: everything here must work from text alone.
    model: { properties: { inputFormat: { supportsImage: false } } },
  } as never;
  const call = async (name: string, input: Record<string, unknown>) => {
    const output = (await tools[name]!.handler(input, context)) as { text?: string; result?: unknown; errorCode?: number; message?: string; screenshot?: unknown };
    const failed = typeof output.errorCode === "number" ? (/^\[([a-z_]+)\]/u.exec(output.message ?? "")?.[1] ?? "unknown") : null;
    return { ...output, failed };
  };
  return { controller, call, async dispose() { bridge.dispose(); await controller.dispose(); } };
}

const skip = !enabled && "set ORVLET_TEST_REAL_COMPUTER_USE=1 on macOS";

test("the real helper finds controls and drawn text, acts on elements and verifies the result", { skip, timeout: 300_000 }, async (t) => {
  await access(helperPath).catch(() => assert.fail(`Build the helper first: pnpm --dir packages/desktop prepare:computer-use (${helperPath})`));
  const directory = await mkdtemp(join(tmpdir(), "orvlet-elements-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const harness = wire();
  t.after(harness.dispose);
  const status = await harness.controller.getStatus();
  if (!status.accessibility || !status.screenRecording) {
    t.skip("Accessibility and Screen Recording are not both granted to the process running this test; nothing was requested.");
    return;
  }
  const fixture = await launchFixture(directory);
  t.after(() => fixture.close());
  const { call } = harness;
  const timings: Record<string, number> = {};
  const timed = async (label: string, name: string, input: Record<string, unknown>) => {
    const started = Date.now();
    const output = await call(name, input);
    timings[label] = Date.now() - started;
    return output;
  };

  // 1. Find one button among decoys by text and role, then press it by the returned index.
  const found = await timed("find_elements", "computer_use_find_elements", { app: FIXTURE_NAME, query: "save report", role: "button" });
  assert.equal(found.failed, null, found.message);
  const matches = (found.result as { matches: Element[]; scanned: number }).matches;
  t.diagnostic(found.text ?? "");
  assert.equal(matches.length, 1, JSON.stringify(matches));
  assert.equal(matches[0]!.title, "Save Report");
  assert.ok((found.result as { scanned: number }).scanned > 25, "the walk read the decoys too");
  const click = await timed("click", "computer_use_click", { app: FIXTURE_NAME, element_index: matches[0]!.index });
  assert.equal(click.failed, null, click.message);
  await fixture.waitFor((event) => event.event === "button" && event.title === "Save Report", "AppKit button action");

  // 2. Set the text field's value through Accessibility and verify it from AppKit.
  const fields = await call("computer_use_find_elements", { app: FIXTURE_NAME, query: "fixture-customer-name" });
  const field = (fields.result as { matches: Element[] }).matches.find((element) => element.identifier === "fixture-customer-name");
  assert.ok(field, fields.text);
  const set = await timed("set_value", "computer_use_set_value", { app: FIXTURE_NAME, element_index: field.index, value: "Ada Lovelace" });
  assert.equal(set.failed, null, set.message);
  assert.equal((set.result as { verified?: boolean }).verified, true, set.text);
  assert.match(set.text ?? "", /reading it back shows the new value/u);
  await fixture.waitFor((event) => event.event === "field" && event.value === "Ada Lovelace", "AppKit field value");

  // 3. A secure field is refused before anything is set.
  const secures = await call("computer_use_find_elements", { app: FIXTURE_NAME, role: "text field" });
  const secure = (secures.result as { matches: Element[] }).matches.find((element) => element.role === "AXTextField" && (element as { subrole?: string }).subrole === "AXSecureTextField");
  assert.ok(secure, secures.text);
  const refused = await call("computer_use_set_value", { app: FIXTURE_NAME, element_index: secure.index, value: "hunter2" });
  assert.equal(refused.failed, "value_unsupported", JSON.stringify(refused));

  // 4. Increment the slider with an accessibility action, without activating the app.
  const sliders = await call("computer_use_find_elements", { app: FIXTURE_NAME, role: "slider" });
  const slider = (sliders.result as { matches: Element[] }).matches[0];
  assert.ok(slider, sliders.text);
  const increment = await timed("perform_action", "computer_use_perform_action", { app: FIXTURE_NAME, element_index: slider.index, action: "increment" });
  assert.equal(increment.failed, null, increment.message);
  await fixture.waitFor((event) => event.event === "slider" && typeof event.value === "number" && event.value > 50, "AppKit slider moved up");
  assert.match(increment.text ?? "", /The pointer did not move\./u, increment.text);
  const unsupported = await call("computer_use_perform_action", { app: FIXTURE_NAME, element_index: slider.index, action: "open" });
  assert.equal(unsupported.failed, "action_unsupported", JSON.stringify(unsupported));

  // 5. Read drawn text that is not in the accessibility tree, then cmd-click its centre.
  const text = await timed("find_text", "computer_use_find_text", { app: FIXTURE_NAME, query: "invoice total" });
  assert.equal(text.failed, null, text.message);
  assert.equal(text.screenshot, undefined, "no image reaches a text-only model");
  t.diagnostic(text.text ?? "");
  const line = (text.result as { lines: Array<{ text: string; frame: { x: number; y: number; width: number; height: number } }> }).lines[0];
  assert.ok(line && /INVOICE TOTAL/iu.test(line.text), text.text);
  // The first recognition may load Vision cold (Main allows 60 s); a second one is warm.
  const warm = await timed("find_text_warm", "computer_use_find_text", { app: FIXTURE_NAME, query: "4217" });
  assert.equal(warm.failed, null, warm.message);
  assert.match(warm.text ?? "", /INVOICE TOTAL 4217/iu);
  const tree = await call("computer_use_find_elements", { app: FIXTURE_NAME, query: "invoice" });
  assert.equal((tree.result as { matchCount: number }).matchCount, 0, "the drawn text is not in the accessibility tree");
  const modifierClick = await timed("click_modifiers", "computer_use_click", {
    app: FIXTURE_NAME,
    x: Math.round(line.frame.x + line.frame.width / 2),
    y: Math.round(line.frame.y + line.frame.height / 2),
    modifiers: ["cmd"],
  });
  assert.equal(modifierClick.failed, null, modifierClick.message);
  const clicked = await fixture.waitFor((event) => event.event === "canvasClick", "AppKit canvas click");
  assert.equal(clicked.insideText, true, "the click landed on the recognized text");
  assert.equal(clicked.command, true, "cmd was held during the click");
  assert.equal(clicked.shift, false);
  assert.match(modifierClick.text ?? "", /with cmd held\. After it: OrvletElementsFixture is frontmost; window "Orvlet elements fixture"/u, modifierClick.text);

  // 6. Hover an accessible area by its index: the pointer enters it, nothing is clicked.
  const hoverTargets = await call("computer_use_find_elements", { app: FIXTURE_NAME, query: "hover target" });
  const hoverTarget = (hoverTargets.result as { matches: Element[] }).matches[0];
  assert.ok(hoverTarget, hoverTargets.text);
  const pressesBefore = fixture.events.filter((event) => event.event === "button" || event.event === "canvasClick").length;
  const hover = await timed("hover", "computer_use_hover", { app: FIXTURE_NAME, element_index: hoverTarget.index });
  assert.equal(hover.failed, null, hover.message);
  await fixture.waitFor((event) => event.event === "hover", "AppKit mouseEntered");
  assert.equal(fixture.events.filter((event) => event.event === "button" || event.event === "canvasClick").length, pressesBefore, "hover clicked nothing");
  assert.match(hover.text ?? "", /After it: OrvletElementsFixture is frontmost/u);

  t.diagnostic(`timings ms ${JSON.stringify(timings)}`);
  assert.ok(timings.find_text! < 60_000, `cold find_text took ${timings.find_text} ms (Main's bound is 60 s)`);
  for (const [label, ms] of Object.entries(timings)) {
    if (label !== "find_text") assert.ok(ms < 10_000, `${label} took ${ms} ms`);
  }
});

// Row 2620: read_text and select_option are Accessibility-only (no pointer, no Screen Recording).
test("the real helper reads all window text and chooses a popup option and a checkbox state", { skip, timeout: 300_000 }, async (t) => {
  await access(helperPath).catch(() => assert.fail(`Build the helper first: pnpm --dir packages/desktop prepare:computer-use (${helperPath})`));
  const directory = await mkdtemp(join(tmpdir(), "orvlet-elements-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const harness = wire();
  t.after(harness.dispose);
  const status = await harness.controller.getStatus();
  if (!status.accessibility) {
    t.skip("Accessibility is not granted to the process running this test; nothing was requested.");
    return;
  }
  const fixture = await launchFixture(directory);
  t.after(() => fixture.close());
  const { call } = harness;
  const timings: Record<string, number> = {};
  const timed = async (label: string, name: string, input: Record<string, unknown>) => {
    const started = Date.now();
    const output = await call(name, input);
    timings[label] = Date.now() - started;
    return output;
  };
  const read = await timed("read_text", "computer_use_read_text", { app: FIXTURE_NAME });
  assert.equal(read.failed, null, read.message);
  t.diagnostic(read.text ?? "");
  const textLines = (read.result as { lines: string[] }).lines;
  assert.ok(textLines.some((line) => line.startsWith("Quality: ")), JSON.stringify(textLines));
  assert.ok(textLines.includes("[ ] Notify me"), JSON.stringify(textLines));
  const popups = await call("computer_use_find_elements", { app: FIXTURE_NAME, role: "popup button" });
  const popup = (popups.result as { matches: Element[] }).matches[0];
  assert.ok(popup, popups.text);
  const chosen = await timed("select_option", "computer_use_select_option", { app: FIXTURE_NAME, element_index: popup.index, option: "High" });
  assert.equal(chosen.failed, null, chosen.message);
  assert.equal((chosen.result as { verified?: boolean }).verified, true, chosen.text);
  await fixture.waitFor((event) => event.event === "popup" && event.value === "High", "AppKit popup choice");
  const boxes = await call("computer_use_find_elements", { app: FIXTURE_NAME, query: "notify me" });
  const box = (boxes.result as { matches: Element[] }).matches[0];
  assert.ok(box, boxes.text);
  const checked = await timed("select_option_checkbox", "computer_use_select_option", { app: FIXTURE_NAME, element_index: box.index, option: "on" });
  assert.equal(checked.failed, null, checked.message);
  await fixture.waitFor((event) => event.event === "checkbox" && event.value === "on", "AppKit checkbox on");
  const after = await call("computer_use_read_text", { app: FIXTURE_NAME });
  const afterLines = (after.result as { lines: string[] }).lines;
  assert.ok(afterLines.includes("[x] Notify me") && afterLines.includes("Quality: High"), JSON.stringify(afterLines));

  t.diagnostic(`timings ms ${JSON.stringify(timings)}`);
});

// Regression (installed 2026.10.20 and source-desktop acceptance, step 7): with the docked live
// preview refreshing the same window from its own helper process, find_text timed out with
// "[screenshot_failed] Window capture failed: The window capture did not finish within 10 seconds".
test("find_text and screenshots answer while the live preview refreshes the same window", { skip, timeout: 300_000 }, async (t) => {
  await access(helperPath).catch(() => assert.fail(`Build the helper first: pnpm --dir packages/desktop prepare:computer-use (${helperPath})`));
  const directory = await mkdtemp(join(tmpdir(), "orvlet-elements-preview-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const frames: PreviewFrameRecord[] = [];
  const harness = wire({ frames });
  t.after(harness.dispose);
  const status = await harness.controller.getStatus();
  if (!status.accessibility || !status.screenRecording) {
    t.skip("Accessibility and Screen Recording are not both granted to the process running this test; nothing was requested.");
    return;
  }
  const fixture = await launchFixture(directory);
  t.after(() => fixture.close());
  const { call, controller } = harness;

  // An accessibility read makes the fixture the active app, then the renderer asks for the preview.
  const found = await call("computer_use_find_elements", { app: FIXTURE_NAME, query: "save report", role: "button" });
  assert.equal(found.failed, null, found.message);
  controller.setPreviewWanted(1, true);
  t.after(() => controller.setPreviewWanted(1, false));
  const previewFrames = () => frames.filter((frame) => frame.source === "preview").length;
  const waitForPreviewFrames = async (count: number, label: string) => {
    const started = Date.now();
    while (previewFrames() < count) {
      if (Date.now() - started > 30_000) assert.fail(`the live preview produced ${previewFrames()} frames, wanted ${count} (${label})`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  await waitForPreviewFrames(2, "before find_text");

  const timings: number[] = [];
  for (let round = 0; round < 4; round += 1) {
    const started = Date.now();
    const text = await call("computer_use_find_text", { app: FIXTURE_NAME, query: "invoice total" });
    timings.push(Date.now() - started);
    assert.equal(text.failed, null, `round ${round}: ${text.message}`);
    assert.match(text.text ?? "", /INVOICE TOTAL 4217/iu, `round ${round}`);
    // The tool refuses screenshots for this text-only model, so the agent's capture goes to Main
    // directly, as an image-capable model's computer_use_screenshot would.
    const shot = await controller.execute({
      hostKey: "real-elements-test", sessionId: "real-elements-session", ownerWindowId: 1, workspaceKey: root,
      requestId: `screenshot-${round}`, command: { method: "screenshot", app: FIXTURE_NAME }, interrupt: () => {},
    });
    assert.equal(shot.ok, true, `round ${round} screenshot: ${JSON.stringify(shot).slice(0, 300)}`);
    // Let the preview refresh again between rounds so its captures interleave with the agent's.
    await waitForPreviewFrames(previewFrames() + 1, `after round ${round}`);
  }
  t.diagnostic(`find_text ms with the preview live ${JSON.stringify(timings)}; preview frames ${previewFrames()}`);
  for (const [index, ms] of timings.entries()) assert.ok(ms < (index === 0 ? 60_000 : 10_000), `find_text round ${index} took ${ms} ms`);
  assert.equal(controller.getPreviewStateForWindow(1).status, "live");
});

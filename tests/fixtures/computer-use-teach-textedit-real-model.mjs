// Real-model teach-mode walkthrough in a real third-party app (specs/computer-use.md, "Teach mode";
// specs/teach-mode-walkthrough.md; parity row 778). The source desktop on a disposable home with
// Computer Use on, its normal Local Host and stdio agent and the built helper; the model is a real
// local model served by llama-server on loopback (TEACH_MODEL_PORT), reached through a recording
// proxy that only forwards and logs; TextEdit (Apple's app, not Orvlet) shows a disposable rich-text
// document. The model is asked to teach, not to do: it must outline one control at a time, wait,
// check and continue.
//
// The person is played by tests/fixtures/computer-use-teach-user.swift (ORVLET_TEACH_USER): when an
// outline appears it presses the TextEdit control under the centre of the outline, the way a person
// clicks what is highlighted, through TextEdit's own Accessibility (never through Orvlet or the
// helper). With ORVLET_TEACH_OWNER=1 nobody is simulated: the owner does each step with the mouse
// and watches the outline (owner-prereqs/778.md).
//
// Independent observations: the window stack from CGWindowList (no titles or content), and, only when
// Screen Recording is already granted (checked without prompting), one still image per step of only
// TextEdit's and this Electron's windows composited as the window server shows them, cropped to the
// overlay (ORVLET_TEACH_STILLS=0 takes none). Nothing asks for a permission; no microphone or camera; TextEdit is refused if already
// running so the owner's documents are never touched; only processes started here are stopped.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { createComputerUseHelperClient } from "../../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const helperPath = join(root, "packages/desktop/resources/computer-use/orvlet-computer-use");
const userTool = process.env.ORVLET_TEACH_USER;
const upstream = Number(process.env.TEACH_MODEL_PORT);
const ownerMode = process.env.ORVLET_TEACH_OWNER === "1";
assert.ok(upstream, "Set TEACH_MODEL_PORT to a llama-server (or other OpenAI-compatible) port on 127.0.0.1");
assert.ok(ownerMode || userTool, "Set ORVLET_TEACH_USER to the compiled tests/fixtures/computer-use-teach-user.swift");
const run = promisify(execFile);
const user = async (...args) => JSON.parse((await run(userTool, args.map(String), { timeout: 60_000 })).stdout.trim().split("\n").pop());
// Tools that act on an app's content as the user would. computer_use_open_app is not one of them (the
// source files it with the observation entries: it launches or brings an app to the front); when the
// model calls it, the verdict instead requires TextEdit's document and format bar to be unchanged
// until the person's first press.
const INPUT_TOOLS = new Set([
  "computer_use_click", "computer_use_type_text", "computer_use_press_key", "computer_use_scroll", "computer_use_drag",
  "computer_use_select_menu_item", "computer_use_batch", "computer_use_clipboard_write", "computer_use_set_full_screen",
  "computer_use_move_to_display",
]);
const sameDocument = (a, b) =>
  a?.text === b?.text && JSON.stringify(a?.selection) === JSON.stringify(b?.selection) && a?.fontName === b?.fontName &&
  JSON.stringify(a?.formatBar) === JSON.stringify(b?.formatBar);
const PROMPT = process.env.ORVLET_TEACH_PROMPT ??
  "The line in my open TextEdit document is already selected. Teach me, step by step, how to make it bold and then center it. Don't do it for me: use computer use to show me one control at a time with a short highlighted instruction, wait while I do it, check TextEdit, and only then show me the next step.";

const report = { scope: "Real Electron desktop, isolated home, real local model via loopback recording proxy, real TextEdit", ownerMode, prompt: PROMPT, checks: [], steps: [], approvals: [], toolCalls: [], followUps: [], errors: [], passed: false };
const directory = await mkdtemp(join(tmpdir(), "orvlet-teach-textedit-"));
report.directory = directory;
const save = () => writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
async function check(name) {
  report.checks.push(name);
  console.log(JSON.stringify({ check: name }));
  await save();
}

// --- Recording proxy (forwards to the real model; logs tool calls and replies) ---
const turns = [];
const parseStream = (raw) => {
  let text = "";
  const names = [];
  const args = {};
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
    try {
      const delta = JSON.parse(line.slice(6)).choices?.[0]?.delta ?? {};
      text += delta.content ?? "";
      for (const call of delta.tool_calls ?? []) {
        const k = call.index ?? 0;
        if (call.function?.name) names[k] = call.function.name;
        args[k] = (args[k] ?? "") + (call.function?.arguments ?? "");
      }
    } catch {}
  }
  if (!text && !names.length) {
    try {
      const message = JSON.parse(raw).choices?.[0]?.message ?? {};
      text = message.content ?? "";
      for (const [k, call] of (message.tool_calls ?? []).entries()) {
        names[k] = call.function?.name;
        args[k] = call.function?.arguments ?? "";
      }
    } catch {}
  }
  return { text, calls: names.map((name, k) => ({ name, arguments: args[k] })) };
};
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  const answer = await fetch(`http://127.0.0.1:${upstream}${req.url}`, {
    method: req.method,
    headers: { "content-type": "application/json" },
    body: req.method === "GET" ? undefined : body,
  });
  const raw = await answer.text();
  res.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" });
  res.end(raw);
  if (!req.url?.includes("chat/completions")) return;
  let request = {};
  try {
    request = JSON.parse(body);
  } catch {}
  const parsed = parseStream(raw);
  const toolMessages = (request.messages ?? []).filter((message) => message.role === "tool");
  turns.push({ at: Date.now(), tools: (request.tools ?? []).map((tool) => tool.function?.name), calls: parsed.calls, text: parsed.text, lastToolResult: toolMessages.at(-1)?.content });
  // What the highlight tool told the model (the outlined element, specs/computer-use.md "Teach mode").
  for (const message of toolMessages) {
    const text = typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part?.text ?? "").join("");
    if (text.includes("Highlighted it in") && !(report.highlightResults ??= []).includes(text.slice(0, 400))) report.highlightResults.push(text.slice(0, 400));
  }
  for (const call of parsed.calls) {
    report.toolCalls.push({ name: call.name, arguments: call.arguments?.slice(0, 400) });
    console.log(JSON.stringify({ toolCall: call.name, arguments: call.arguments?.slice(0, 200) }));
  }
  if (parsed.text) console.log(JSON.stringify({ reply: parsed.text.slice(0, 300) }));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const proxyPort = server.address().port;

let app, page, textEditPid;
try {
  // --- Preconditions, read without prompting ---
  const probe = createComputerUseHelperClient({ executablePath: helperPath, logger: { info: () => {}, warn: () => {} } });
  report.permissions = await probe.request("permissions", {}, { timeoutMs: 10_000 });
  await probe.terminate();
  if (report.permissions?.accessibility !== true) throw new Error("Accessibility is not granted to this process tree; nothing was requested.");
  const running = () => {
    try {
      return execFileSync("/usr/bin/pgrep", ["-x", "TextEdit"], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number);
    } catch {
      return [];
    }
  };
  if (running().length) throw new Error("TextEdit is already running; the walkthrough never touches the owner's TextEdit. Quit it and run again.");

  // --- TextEdit with a disposable document, in the background, without restoring other windows ---
  const doc = join(directory, "Teach practice.rtf");
  await writeFile(doc, "{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Helvetica;}}\\f0\\fs28 Practice line for the lesson.}");
  execFileSync("/usr/bin/open", ["-n", "-g", "-a", "TextEdit", doc, "--args", "-ApplePersistenceIgnoreState", "YES"]);
  textEditPid = await waitFor(() => running()[0], "TextEdit started", 20_000);
  report.textEditPid = textEditPid;
  await delay(1500);
  // Setup, before the lesson (also in owner mode when the observer tool is given).
  if (userTool) {
    const selected = await user("select-all", textEditPid);
    assert.ok(selected.ok && selected.selected > 0, JSON.stringify(selected));
  }
  report.initialState = userTool ? await user("state", textEditPid) : null;

  // --- Orvlet ---
  const fixture = await createAcpHome(proxyPort);
  fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      settingsSyncFirstRunPromptHandled: true,
      memoryEnabled: false,
      computerUseEnabled: true,
      computerUseAllowedApps: [],
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  ({ app, page } = await launchDesktop(fixture, "Orvlet teach TextEdit"));
  const electronPid = app.process().pid;
  report.electronPid = electronPid;
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").fill(PROMPT);
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();

  const overlays = () =>
    app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .filter((win) => !win.isDestroyed() && win.isVisible() && win.webContents.getURL().startsWith("data:text/html"))
        .map((win) => ({ bounds: win.getBounds(), focusable: win.isFocusable(), focused: win.isFocused(), alwaysOnTop: win.isAlwaysOnTop(), url: win.webContents.getURL() })),
    );
  const outlineOf = (html) => {
    const match = /class="o" style="left:(-?\d+)px;top:(-?\d+)px;width:(\d+)px;height:(\d+)px"/u.exec(html);
    return match ? { x: Number(match[1]), y: Number(match[2]), width: Number(match[3]), height: Number(match[4]) } : null;
  };
  const noteOf = (html) => /<div class="t">([^<]*)<\/div>/u.exec(html)?.[1] ?? "";

  let lastKey = "";
  let sawStop = false;
  let idleSince = 0;
  const deadline = Date.now() + Number(process.env.ORVLET_TEACH_TIMEOUT_MS ?? (ownerMode ? 900_000 : 600_000));
  while (Date.now() < deadline) {
    const panel = page.getByTestId("permission-panel");
    if (await panel.count()) {
      const text = await panel.innerText();
      const summary = text.split("\n").filter(Boolean).slice(0, 4).join(" | ");
      if (report.approvals.at(-1)?.summary !== summary || !ownerMode) report.approvals.push({ at: Date.now(), summary });
      if (!ownerMode) {
        assert.ok(/TextEdit/u.test(text), `the approval names TextEdit: ${text}`);
        // Wait for the panel to close so one approval is recorded once.
        if (await approveOnceIfAsked(page)) await waitFor(async () => (await panel.count()) === 0, "approval panel closed", 5_000).catch(() => {});
      }
    }
    const shown = (await overlays()).filter((win) => decodeURIComponent(win.url).includes("From the agent"));
    if (shown.length) {
      const overlay = shown[0];
      const html = decodeURIComponent(overlay.url.slice(overlay.url.indexOf(",") + 1));
      const outline = outlineOf(html);
      const key = `${JSON.stringify(overlay.bounds)}|${noteOf(html)}`;
      if (outline && key !== lastKey) {
        lastKey = key;
        const region = { x: overlay.bounds.x + outline.x + 6, y: overlay.bounds.y + outline.y + 6, width: outline.width - 12, height: outline.height - 12 };
        const step = { at: Date.now(), note: noteOf(html), overlayBounds: overlay.bounds, outline, region, focusable: overlay.focusable, focused: overlay.focused, alwaysOnTop: overlay.alwaysOnTop };
        report.steps.push(step);
        console.log(JSON.stringify({ highlight: step.note, region }));
        await delay(600);
        if (!ownerMode || userTool) {
          step.stack = await user("stack", electronPid, textEditPid);
          // ORVLET_TEACH_STILLS=0 skips the stills (repeat runs that must not capture anything).
          if (report.permissions.screenRecording === true && process.env.ORVLET_TEACH_STILLS !== "0") {
            const png = join(directory, `step-${report.steps.length}.png`);
            const pad = 24;
            const crop = { x: overlay.bounds.x - pad, y: overlay.bounds.y - pad, width: overlay.bounds.width + 2 * pad, height: overlay.bounds.height + 2 * pad };
            step.capture = await user("capture", png, crop.x, crop.y, crop.width, crop.height, outline.x + pad, outline.y + pad, outline.width, outline.height, electronPid, textEditPid).catch((error) => ({ ok: false, error: String(error).slice(0, 300) }));
          }
        }
        if (!ownerMode) {
          step.beforePress = await user("state", textEditPid);
          // The person reads the note, then clicks the middle of what is outlined.
          await delay(1500);
          step.userPress = await user("press-at", textEditPid, Math.round(region.x + region.width / 2), Math.round(region.y + region.height / 2));
          step.afterPress = await user("state", textEditPid);
          console.log(JSON.stringify({ userPressed: step.userPress.control, after: step.afterPress.formatBar }));
        }
        await save();
      }
    }
    const stopping = await page.getByTestId("v4-stop").count();
    if (stopping) {
      sawStop = true;
      idleSince = 0;
    } else if (sawStop) {
      idleSince ||= Date.now();
      const last = turns.at(-1);
      if (Date.now() - idleSince > 4_000 && last && last.calls.length === 0) {
        // A teacher may end its turn and ask the person to say when the step is done instead of
        // calling computer_use_wait. The simulated person then answers in the composer, as a person
        // would, once it has done the outlined step (at most four answers per run).
        const pending = report.steps.at(-1);
        const finished = (pending?.afterPress?.formatBar ?? {})["align center"] === "1" && (pending?.afterPress?.formatBar ?? {}).bold === "1";
        if (!ownerMode && pending?.userPress && !pending.answered && !finished && report.followUps.length < 4) {
          pending.answered = true;
          const message = process.env.ORVLET_TEACH_FOLLOW_UP ?? "Done. What's next?";
          report.followUps.push({ at: Date.now(), afterStep: report.steps.length, message });
          console.log(JSON.stringify({ personReplied: message }));
          await page.getByTestId("v4-composer-input").fill(message);
          await page.getByTestId("v4-composer-input").press("Escape");
          await page.getByTestId("v4-composer-send").click();
          sawStop = false;
          idleSince = 0;
          continue;
        }
        break;
      }
    }
    await delay(300);
  }
  report.finalReply = turns.at(-1)?.text ?? null;
  report.turns = turns.length;
  report.toolsOffered = turns[0]?.tools ?? [];
  report.finalState = userTool ? await user("state", textEditPid) : null;
  await page.screenshot({ path: join(directory, "task.png") });
  await save();

  // --- Verdict ---
  assert.ok(report.toolsOffered.includes("computer_use_highlight"), "the agent offered computer_use_highlight to the model");
  const input = report.toolCalls.filter((call) => INPUT_TOOLS.has(call.name));
  assert.deepEqual(input, [], "the model never used an input tool (it teaches; the person acts)");
  report.openAppCalls = report.toolCalls.filter((call) => call.name === "computer_use_open_app").length;
  if (report.openAppCalls && !ownerMode) {
    assert.ok(sameDocument(report.initialState, report.steps[0]?.beforePress), `computer_use_open_app changed nothing in TextEdit before the person's first press: ${JSON.stringify({ initial: report.initialState, beforeFirstPress: report.steps[0]?.beforePress })}`);
  }
  const highlights = report.toolCalls.filter((call) => call.name === "computer_use_highlight");
  assert.ok(highlights.length >= 2, `at least two highlight calls (${highlights.length})`);
  assert.ok(report.steps.length >= 2, `at least two distinct outlines appeared (${report.steps.length})`);
  for (const step of report.steps) {
    assert.equal(step.focusable, false, "the overlay never takes focus");
    assert.equal(step.focused, false);
  }
  await check(`The real model taught in ${report.steps.length} outlined steps in real TextEdit through computer_use_highlight; it called no input tool${report.openAppCalls ? ` (it called computer_use_open_app ${report.openAppCalls}x to bring TextEdit forward; the document, selection and format bar were unchanged until the person's first press)` : ""}${report.followUps.length ? `; the model ended its turn to wait for the person ${report.followUps.length}x and the person answered in chat after doing the step` : ""}; every outline was a non-focusable overlay labeled From the agent`);
  const timeouts = turns.filter((turn) => typeof turn.lastToolResult === "string" && /timed out|"timeout"|code: timeout/iu.test(turn.lastToolResult));
  assert.deepEqual(timeouts.map((turn) => turn.lastToolResult.slice(0, 200)), [], "no Computer Use call timed out");
  await check(`Every computer_use_get_app_state on TextEdit returned (${report.toolCalls.filter((call) => call.name === "computer_use_get_app_state").length} calls, none timed out)`);

  if (!ownerMode) {
    const pressed = report.steps.map((step) => step.userPress?.control?.description).filter(Boolean);
    assert.ok(pressed.includes("bold"), `an outline sat on TextEdit's bold control (pressed: ${pressed})`);
    assert.ok(pressed.includes("align center"), `an outline sat on TextEdit's align center control (pressed: ${pressed})`);
    const boldStep = report.steps.findIndex((step) => step.userPress?.control?.description === "bold");
    const centerStep = report.steps.findIndex((step) => step.userPress?.control?.description === "align center");
    assert.ok(report.finalState.formatBar.bold === "1" && report.finalState.formatBar["align center"] === "1", JSON.stringify(report.finalState));
    assert.match(report.finalState.fontName ?? "", /Bold/u, "the selected text is bold in TextEdit");
    await check(`The person, clicking the centre of each outline, pressed bold (step ${boldStep + 1}) and align center (step ${centerStep + 1}); TextEdit then showed the selection bold (${report.finalState.fontName}) and centered`);
    // The next outline only came after the model read TextEdit again.
    const readsBetween = report.steps.slice(1).map((step, index) => {
      const previous = report.steps[index].at;
      return turns.some((turn) => turn.at > previous && turn.at < step.at && turn.calls.some((call) => call.name === "computer_use_get_app_state"));
    });
    assert.ok(readsBetween.every(Boolean), `the model read TextEdit again before each next step: ${JSON.stringify(readsBetween)}`);
    await check("Before each next outline the model read TextEdit again (computer_use_get_app_state between highlights)");
  }
  for (const step of report.steps.filter((entry) => entry.stack)) {
    const windows = step.stack.frontToBack;
    const overlayIndex = windows.findIndex((win) => win.pid === report.electronPid && Math.abs(win.bounds.X - step.overlayBounds.x) < 2 && Math.abs(win.bounds.Y - step.overlayBounds.y) < 2);
    // TextEdit may list more than one window (small utility windows too): use the one under the outline.
    const contains = (te) => step.region.x >= te.X - 1 && step.region.y >= te.Y - 1 && step.region.x + step.region.width <= te.X + te.Width + 1 && step.region.y + step.region.height <= te.Y + te.Height + 1;
    const textEditIndex = windows.findIndex((win) => win.pid === report.textEditPid && win.layer === 0 && contains(win.bounds));
    assert.ok(textEditIndex >= 0, `the outlined region lies on a TextEdit window: ${JSON.stringify(windows)}`);
    assert.ok(overlayIndex >= 0 && overlayIndex < textEditIndex, `overlay in front of TextEdit: ${JSON.stringify(windows)}`);
    step.overlayLayer = windows[overlayIndex].layer;
    step.overlayAlpha = windows[overlayIndex].alpha;
  }
  if (report.steps.some((entry) => entry.stack)) await check("The window server listed each outline window on screen, in front of the TextEdit window, at a raised level, over the TextEdit control");
  const captured = report.steps.filter((step) => step.capture?.ok);
  if (captured.length) {
    for (const step of captured) {
      assert.ok(step.capture.outlineAmber / step.capture.outlineSamples > 0.8, `the composited image shows the amber outline: ${JSON.stringify(step.capture)}`);
      assert.ok(step.capture.insideOpaqueNotAmber / step.capture.insideSamples > 0.8, `TextEdit shows through inside the outline: ${JSON.stringify(step.capture)}`);
    }
    await check(`Composited stills of only TextEdit's and Orvlet's windows (${captured.length}) show the amber outline drawn over the TextEdit control, with TextEdit visible inside it`);
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  if (page && !page.isClosed()) await page.screenshot({ path: join(directory, "failure.png") }).catch(() => {});
} finally {
  if (app) report.exitCode = await quitDesktop(app).catch((error) => String(error));
  if (textEditPid) {
    try {
      process.kill(textEditPid, "SIGKILL");
    } catch {}
  }
  server.close();
  await save();
  console.log(JSON.stringify({ complete: true, passed: report.passed, checks: report.checks.length, receipt: join(directory, "receipt.json") }));
}
if (!report.passed) process.exitCode = 1;

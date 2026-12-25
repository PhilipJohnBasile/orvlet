// Real-app acceptance of Computer Use element tools (specs/computer-use.md, "Finding controls",
// "Element actions", "Action verification"): the desktop app on a disposable home with Computer Use
// on, its normal Local Host and stdio agent, the approval panel, the real helper and a disposable
// AppKit window (tests/fixtures/computer-use-elements-fixture.swift) that reports what AppKit sees.
// A scripted model (local loopback, no network) finds a button among decoys and presses it, sets a
// field's value, increments a slider without activating the app, reads drawn text by OCR and
// cmd-clicks it, and hovers an area. Each app-scoped call stops at the per-app approval panel and is
// answered with Allow once. The fixture's own events must confirm every effect.
//
// Legs (ORVLET_CUA_ACCEPTANCE_LEG, row 900 "Always-allowed apps and read-only apps"):
//   approve (default)  the fixture app is in neither list: every app-scoped call asks; Allow once.
//   allowlist          the fixture app is in Settings > Computer Use > Allowed apps: the same calls
//                      run with no approval panel at all, and AppKit confirms every effect.
//   read-only          the fixture app is in Read-only apps (and also in Allowed apps, so read-only
//                      must win): find_elements and find_text run with no prompt; set_value,
//                      perform_action, hover and click still show the approval panel (the runtime
//                      gate fails closed) and, after Allow once, are refused with app_read_only
//                      before anything reaches the app, and AppKit records no input at all.
//
// Live preview (row 436): the drive legs also record every preview frame Main delivers to the
// window (metadata only) and pause the scripted model 3 s before the cmd-click that follows
// find_text. At least two refresh frames must arrive, one of them captured after find_text answered
// and before the click was sent, and the click must still land inside the text (observeOnly,
// specs/computer-use.md "One capture process").
//
// Nothing asks for a permission. Accessibility and Screen Recording must already be granted:
//   - source mode reads the built helper's non-prompting `permissions` method first;
//   - installed mode starts the app as its own responsible process (posix_spawn with responsibility
//     disclaimed, as tests/fixtures/tcc-grant-probe/installed-app-grants.mjs does), asserts that,
//     and reads Settings' status bridge (the helper's non-prompting preflight) before any tool call.
// Either mode stops with exit code 2 and a receipt saying so when a grant is missing.
//
// Owner steps (installed app, Orvlet's own macOS grants; run once after the installed app is rebuilt
// from a main that contains this change):
//   1. Rebuild and reinstall /Applications/Orvlet.app from main (the usual release build).
//   2. Make sure System Settings > Privacy & Security lists Orvlet as allowed under Accessibility and
//      under Screen & System Audio Recording (do not add anything else).
//   3. From the repository root, with no other Orvlet acceptance run active:
//        ORVLET_CUA_ACCEPTANCE_TARGET=installed ORVLET_FIXTURE_OUTPUT=docs/parity-workstreams/receipts/cua-real-app-<date> \
//          node --import tsx scripts/acceptance/computer-use-real-app.mjs
//      Keep hands off the mouse and keyboard for about two minutes: the fixture window takes focus,
//      and the pointer moves over it.
//   4. The receipt is <output>/receipt.json (passed, checks, approvals, fixture events, tool texts,
//      timings, the app's signature and responsibility). Exit code 0 = passed, 2 = a grant is
//      missing (nothing was requested), 1 = failed.
// Source mode (coordinator, the source Electron with the worktree helper):
//   pnpm --dir packages/desktop prepare:computer-use
//   ORVLET_FIXTURE_OUTPUT=<dir> node --import tsx scripts/acceptance/computer-use-real-app.mjs
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { createComputerUseHelperClient } from "../../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { approveOnceIfAsked, desktopAppPath, launchDesktop, quitDesktop, textOf, waitFor } from "../../tests/fixtures/desktop-acceptance-helpers.mjs";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const target = process.env.ORVLET_CUA_ACCEPTANCE_TARGET ?? "source";
assert.ok(target === "source" || target === "installed", "ORVLET_CUA_ACCEPTANCE_TARGET is source or installed");
assert.equal(process.platform, "darwin", "macOS only");
const executable = process.env.ORVLET_CUA_ACCEPTANCE_EXECUTABLE ?? "/Applications/Orvlet.app/Contents/MacOS/Orvlet";
const bundle = resolve(executable, "../../..");
const helperPath = target === "installed"
  ? join(bundle, "Contents/Resources/computer-use/orvlet-computer-use")
  : join(root, "packages/desktop/resources/computer-use/orvlet-computer-use");
const output = resolve(process.env.ORVLET_FIXTURE_OUTPUT ?? (await mkdtemp(join(tmpdir(), "orvlet-cua-acceptance-"))));
await mkdir(output, { recursive: true });
const APP = "OrvletElementsFixture";
const DONE = "Element tools round trip finished.";
const leg = process.env.ORVLET_CUA_ACCEPTANCE_LEG ?? "approve";
assert.ok(["approve", "allowlist", "read-only"].includes(leg), "ORVLET_CUA_ACCEPTANCE_LEG is approve, allowlist or read-only");

const report = { target, leg, helperPath, checks: [], approvals: [], errors: [], timings: {}, passed: false, startedAt: new Date().toISOString() };
const save = () => writeFile(join(output, "receipt.json"), `${JSON.stringify(report, null, 2)}\n`);
async function check(name) {
  report.checks.push(name);
  console.log(JSON.stringify({ check: name }));
  await save();
}
async function stop(reason, details) {
  report.stopped = reason;
  Object.assign(report, details);
  await save();
  console.log(JSON.stringify({ stopped: reason, receipt: join(output, "receipt.json") }));
  process.exit(2);
}

await access(helperPath).catch(() => assert.fail(`No helper at ${helperPath}${target === "source" ? "; run pnpm --dir packages/desktop prepare:computer-use" : ""}`));
// The helper must contain the element methods (an older installed app does not).
const helperBytes = await readFile(helperPath);
for (const method of ["findElements", "findText", "performAction", "setValue", "moveMouse"]) {
  if (!helperBytes.includes(Buffer.from(method))) await stop(`The helper at ${helperPath} predates the element tools (${method} missing). Rebuild the app from main first.`);
}

// Fixture app, compiled into the output directory.
const fixtureExecutable = join(output, APP);
await run("/usr/bin/swiftc", ["-O", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos14.0`, join(root, "tests/fixtures/computer-use-elements-fixture.swift"), "-o", fixtureExecutable], { timeout: 180_000 });

if (target === "source") {
  // Never a prompt: `permissions` reads AXIsProcessTrusted and CGPreflightScreenCaptureAccess only.
  const probe = createComputerUseHelperClient({ executablePath: helperPath, logger: { info: () => {}, warn: () => {} } });
  const permissions = await probe.request("permissions", {}, { timeoutMs: 10_000 });
  await probe.terminate();
  report.permissions = permissions;
  if (permissions?.accessibility !== true || permissions?.screenRecording !== true) {
    await stop("Accessibility or Screen Recording is not granted to this process tree; nothing was requested.");
  }
}

// The scripted model: each step is chosen from the tool results so far.
const toolTexts = (body) => (body.messages ?? []).filter((message) => message.role === "tool").map((message) => textOf(message.content));
const indexOf = (text, pattern) => {
  const match = new RegExp(`^\\[(\\d+)\\] ${pattern}`, "mu").exec(text ?? "");
  assert.ok(match, `no element ${pattern} in: ${text}`);
  return Number(match[1]);
};
const centreOf = (text) => {
  const match = /"INVOICE TOTAL[^"]*" @(-?\d+),(-?\d+) (\d+)x(\d+)/iu.exec(text ?? "");
  assert.ok(match, `no recognized line in: ${text}`);
  const [x, y, width, height] = match.slice(1).map(Number);
  return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
};
const driveSteps = [
  () => ({ name: "computer_use_find_elements", arguments: { app: APP, query: "save report", role: "button" } }),
  (texts) => ({ name: "computer_use_click", arguments: { app: APP, element_index: indexOf(texts.at(-1), 'Button "Save Report"') } }),
  () => ({ name: "computer_use_find_elements", arguments: { app: APP, query: "fixture-customer-name" } }),
  (texts) => ({ name: "computer_use_set_value", arguments: { app: APP, element_index: indexOf(texts.at(-1), "TextField"), value: "Ada Lovelace" } }),
  () => ({ name: "computer_use_find_elements", arguments: { app: APP, role: "slider" } }),
  (texts) => ({ name: "computer_use_perform_action", arguments: { app: APP, element_index: indexOf(texts.at(-1), "Slider"), action: "increment" } }),
  () => ({ name: "computer_use_find_text", arguments: { app: APP, query: "invoice total" } }),
  (texts) => ({ name: "computer_use_click", arguments: { app: APP, ...centreOf(texts.at(-1)), modifiers: ["cmd"] } }),
  () => ({ name: "computer_use_find_elements", arguments: { app: APP, query: "hover target" } }),
  (texts) => ({ name: "computer_use_hover", arguments: { app: APP, element_index: indexOf(texts.at(-1), "Group") } }),
];
// Read-only leg: every look succeeds, every input is refused (indexes come from the looks).
const readOnlySteps = [
  () => ({ name: "computer_use_find_elements", arguments: { app: APP, query: "fixture-customer-name" } }),
  (texts) => ({ name: "computer_use_set_value", arguments: { app: APP, element_index: indexOf(texts.at(-1), "TextField"), value: "Ada Lovelace" } }),
  () => ({ name: "computer_use_find_elements", arguments: { app: APP, role: "slider" } }),
  (texts) => ({ name: "computer_use_perform_action", arguments: { app: APP, element_index: indexOf(texts.at(-1), "Slider"), action: "increment" } }),
  () => ({ name: "computer_use_find_elements", arguments: { app: APP, query: "hover target" } }),
  (texts) => ({ name: "computer_use_hover", arguments: { app: APP, element_index: indexOf(texts.at(-1), "Group") } }),
  () => ({ name: "computer_use_find_text", arguments: { app: APP, query: "invoice total" } }),
  (texts) => ({ name: "computer_use_click", arguments: { app: APP, ...centreOf(texts.at(-1)) } }),
];
const steps = leg === "read-only" ? readOnlySteps : driveSteps;
// Row 436 (live preview): the model "thinks" before the cmd-click that follows find_text, so the
// docked preview's refresh (about every 1.5 s while no agent command is in flight) must capture the
// window between find_text's result and the click. Before 106fde674 such a refresh replaced the
// agent's coordinate mapping and the click landed outside the text. The pause stays below the
// 4-second idle hide of the Computer Use indicator, so the preview keeps refreshing throughout.
const CLICK_STEP = 7;
const CLICK_PAUSE_MS = 3_000;
report.timeline = [];
const model = await startFakeModel([], {
  respond: (body) => {
    const texts = toolTexts(body);
    const step = steps[texts.length];
    const pause = leg !== "read-only" && texts.length === CLICK_STEP ? CLICK_PAUSE_MS : 0;
    report.timeline.push({ step: texts.length, requestAt: Date.now(), ...(pause ? { pauseMs: pause } : {}) });
    if (!step) return { text: [DONE] };
    try {
      return { toolCall: { id: `cua_${texts.length}`, ...step(texts) }, ...(pause ? { delayMs: pause } : {}) };
    } catch (error) {
      report.errors.push(`model step ${texts.length}: ${error.message}`);
      return { text: ["The scripted model could not continue."] };
    }
  },
});

const fixture = await createAcpHome(model.port);
const home = fixture.home;
let app;
let page;
let window;
function launchWindow() {
  const child = spawn(fixtureExecutable, [], { stdio: ["pipe", "pipe", "ignore"] });
  const events = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      events.push({ ...JSON.parse(line), receivedAt: Date.now() });
    } catch {
      // Not an event line.
    }
  });
  return { child, events };
}

async function launchInstalled() {
  const bin = join(output, "bin");
  await mkdir(bin, { recursive: true });
  const sign = await run("codesign", ["-dvv", bundle]).then((r) => r.stderr, (e) => String(e.stderr ?? e));
  report.app = {
    identifier: /Identifier=(\S+)/u.exec(sign)?.[1],
    team: /TeamIdentifier=(\S+)/u.exec(sign)?.[1],
    version: (await run("defaults", ["read", join(bundle, "Contents/Info.plist"), "CFBundleShortVersionString"])).stdout.trim(),
  };
  // Same launcher as tests/fixtures/tcc-grant-probe/installed-app-grants.mjs: macOS applies the
  // grants of the responsible process, so Orvlet must be its own.
  await writeFile(join(bin, "launch.c"), `#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
extern char **environ;
extern int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *attrs, int disclaim);
int main(int argc, char **argv) {
  const char *target = getenv("ORVLET_DISCLAIM_TARGET");
  if (!target || !*target) { fprintf(stderr, "ORVLET_DISCLAIM_TARGET is required\\n"); return 64; }
  char **args = calloc((size_t)argc + 1, sizeof(char *));
  args[0] = (char *)target;
  for (int i = 1; i < argc; i++) args[i] = argv[i];
  posix_spawnattr_t attrs;
  posix_spawnattr_init(&attrs);
  posix_spawnattr_setflags(&attrs, POSIX_SPAWN_SETEXEC);
  if (responsibility_spawnattrs_setdisclaim(&attrs, 1) != 0) { fprintf(stderr, "disclaim failed\\n"); return 70; }
  pid_t pid;
  int rc = posix_spawn(&pid, target, NULL, &attrs, args, environ);
  fprintf(stderr, "posix_spawn failed: %s\\n", strerror(rc));
  return 71;
}
`);
  await writeFile(join(bin, "responsible.c"), `#include <stdio.h>
#include <stdlib.h>
#include <sys/types.h>
extern pid_t responsibility_get_pid_responsible_for_pid(pid_t);
int main(int argc, char **argv) { for (int i = 1; i < argc; i++) printf("%d\\n", responsibility_get_pid_responsible_for_pid(atoi(argv[i]))); return 0; }
`);
  await run("xcrun", ["clang", "-O2", "-o", join(bin, "launch"), join(bin, "launch.c")]);
  await run("xcrun", ["clang", "-O2", "-o", join(bin, "responsible"), join(bin, "responsible.c")]);
  const { _electron } = createRequire(join(desktopAppPath, "package.json"))("playwright-core");
  const launched = await _electron.launch({
    executablePath: join(bin, "launch"),
    args: ["--use-mock-keychain"],
    cwd: bundle,
    env: {
      ...fixture.env,
      HOME: home,
      ORVLET_DISCLAIM_TARGET: executable,
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      ORVLET_DESKTOP_HOME_DIR: home,
      ORVLET_DESKTOP_USER_DATA_DIR: join(home, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(home, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet computer use acceptance ${process.pid}`,
      ORVLET_HOME: join(home, ".orvlet"),
      ORVLET_LOCAL_RUNTIME_DETECTION: "off",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 180_000,
  });
  const mainPid = launched.process().pid;
  const responsible = Number((await run(join(bin, "responsible"), [String(mainPid)])).stdout.trim());
  report.responsibility = { mainPid, responsiblePid: responsible, ownResponsible: responsible === mainPid };
  assert.equal(report.responsibility.ownResponsible, true, "Orvlet is its own responsible process");
  report.isPackaged = await launched.evaluate(({ app: electronApp }) => electronApp.isPackaged);
  const main = await waitFor(async () => {
    for (const candidate of launched.windows()) {
      if (await candidate.getByTestId("v4-composer-input").count().catch(() => 0)) return candidate;
    }
    return false;
  }, "main window with the composer", 180_000);
  return { app: launched, page: main };
}

try {
  window = launchWindow();
  await waitFor(() => window.events.some((event) => event.event === "ready"), "fixture window ready");
  await writeFile(
    join(home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      settingsSyncFirstRunPromptHandled: true,
      memoryEnabled: false,
      voiceInputEnabled: false,
      computerUseEnabled: true,
      computerUseAllowedApps: leg === "approve" ? [] : [APP],
      computerUseReadOnlyApps: leg === "read-only" ? [APP] : [],
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
  ({ app, page } = target === "installed" ? await launchInstalled() : await launchDesktop(fixture, "Orvlet computer use acceptance"));
  page.on("pageerror", (error) => report.errors.push(error.message));
  // Settings' own status bridge: the helper's non-prompting preflight under this app's identity.
  report.status = await page.evaluate(() => window.orvlet?.getComputerUseStatus?.()).catch((error) => ({ error: String(error) }));
  if (report.status?.accessibility !== true || report.status?.screenRecording !== true) {
    await quitDesktop(app).catch(() => {});
    app = undefined;
    window.child.stdin.end();
    await model.close();
    await stop("Orvlet's Accessibility or Screen Recording grant is not effective; nothing was requested.");
  }
  await check(`Computer Use status from the ${target} app: Accessibility and Screen Recording granted (non-prompting preflight)`);
  // Every live-preview frame Main delivers to this window, as metadata only (the image stays in the
  // renderer): source "preview" is a refresh capture, "agent" an agent screenshot.
  report.previewObserver = await page
    .evaluate(() => {
      const bridge = window.orvlet;
      if (typeof bridge?.onComputerUsePreviewFrame !== "function") return "unavailable";
      window.__orvletCuaPreviewFrames = [];
      bridge.onComputerUsePreviewFrame((frame) => {
        window.__orvletCuaPreviewFrames.push({
          app: frame.app,
          source: frame.source,
          capturedAt: frame.capturedAt,
          width: frame.width,
          height: frame.height,
          bytes: frame.data.length,
          receivedAt: Date.now(),
        });
      });
      return "installed";
    })
    .catch((error) => `failed: ${String(error)}`);

  await page.getByTestId("v4-composer-input").fill("Use the element tools on the fixture window.");
  await page.getByTestId("v4-composer-input").press("Escape");
  const started = Date.now();
  await page.getByTestId("v4-composer-send").click();
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    const panel = page.getByTestId("permission-panel");
    if (await panel.count()) {
      const text = await panel.innerText();
      report.approvals.push(text.split("\n").slice(0, 8));
      assert.ok(text.includes(APP), `the approval names the app: ${text}`);
      await approveOnceIfAsked(page);
      await delay(300);
    }
    await samplePreview();
    if (await page.getByText(DONE, { exact: true }).count()) break;
    if (report.errors.length) throw new Error(report.errors.join("; "));
    await delay(250);
  }
  await page.getByText(DONE, { exact: true }).first().waitFor({ timeout: 30_000 });
  report.timings.totalMs = Date.now() - started;
  const texts = model.turnRequests.length ? toolTexts(model.turnRequests.at(-1)) : [];
  report.toolResults = texts;
  const events = window.events;
  report.fixtureEvents = events;
  report.previewDeliveries = await page.evaluate(() => window.__orvletCuaPreviewFrames ?? null).catch(() => null);

  if (leg === "read-only") await assertReadOnlyLeg(texts, events);
  else await assertDriveLeg(texts, events);
  await page.screenshot({ path: join(output, "task.png") }).catch(() => {});
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.fixtureEvents ??= window?.events;
  if (page && !page.isClosed()) await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (app) report.exitCode = await quitDesktop(app).catch((error) => String(error));
  window?.child.stdin.end();
  await delay(500);
  if (window && window.child.exitCode === null) window.child.kill("SIGKILL");
  await model.close().catch(() => {});
  report.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ complete: true, passed: report.passed, checks: report.checks.length, receipt: join(output, "receipt.json") }));
}
if (!report.passed) process.exitCode = 1;

// The docked live preview ("Agent computer", specs/computer-use.md "Live preview") as the renderer
// shows it: real Screen Recording frames of the fixture window from the one capture helper.
async function samplePreview() {
  const sample = await page
    .evaluate(() => {
      const panel = document.querySelector('[role="region"][aria-label="Agent computer"]');
      if (!panel) return null;
      const img = panel.querySelector("img");
      const src = img?.getAttribute("src") ?? "";
      let hash = 0;
      for (let index = 0; index < src.length; index += 97) hash = (hash * 31 + src.charCodeAt(index)) | 0;
      return {
        text: panel.textContent?.replace(/\s+/gu, " ").trim().slice(0, 240) ?? "",
        image: img ? { alt: img.alt, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, bytes: src.length, hash } : null,
      };
    })
    .catch(() => null);
  if (!sample) return;
  report.preview ??= { samples: 0, texts: [], frames: [] };
  report.preview.samples += 1;
  if (!report.preview.texts.includes(sample.text)) report.preview.texts.push(sample.text);
  if (sample.image && sample.image.naturalWidth > 0 && !report.preview.frames.some((frame) => frame.hash === sample.image.hash)) {
    report.preview.frames.push({ at: Date.now(), ...sample.image });
    if (report.preview.frames.length <= 2) {
      await page.locator('[role="region"][aria-label="Agent computer"]').screenshot({ path: join(output, "live-preview.png") }).catch(() => {});
    }
  }
}

async function assertPreview() {
  const preview = report.preview;
  assert.ok(preview?.samples, "the Agent computer panel appeared while Computer Use acted");
  assert.ok(preview.texts.some((text) => text.includes(APP)), `the panel names ${APP}: ${JSON.stringify(preview.texts)}`);
  assert.ok(!preview.texts.some((text) => /needs the Screen Recording permission/u.test(text)), "Screen Recording was effective for the preview");
  assert.ok(preview.frames.length >= 1, "at least one live frame was shown");
  assert.ok(preview.frames.every((frame) => frame.alt === `Screen of ${APP} as the agent sees it`), "every frame is the fixture window");
  await check(`The docked live preview showed ${preview.frames.length} distinct real Screen Recording frames of ${APP} (${preview.frames[0].naturalWidth}x${preview.frames[0].naturalHeight}) while the agent acted`);
}

async function assertDriveLeg(texts, events) {
  if (leg === "approve") {
    assert.ok(report.approvals.length >= steps.length, `every app-scoped call asked (${report.approvals.length})`);
    await check(`All ${steps.length} app-scoped calls stopped at the per-app approval panel naming ${APP} and ran after Allow once`);
  } else {
    assert.deepEqual(report.approvals, [], "an always-allowed app is never asked about");
    assert.equal(texts.length, steps.length, "every call ran");
    await check(`${APP} is in Allowed apps: all ${steps.length} app-scoped calls ran with no approval panel`);
  }
  assert.match(texts[0] ?? "", /1 element\(s\) matching "save report" with role button/u);
  assert.ok(events.some((event) => event.event === "button" && event.title === "Save Report"), "AppKit saw Save Report pressed");
  assert.equal(events.filter((event) => event.event === "button").length, 1, "no decoy was pressed");
  await check("find_elements found Save Report among 24 decoys; the click by its index pressed it (AppKit) and nothing else");
  assert.match(texts[3] ?? "", /reading it back shows the new value/u);
  assert.ok(events.some((event) => event.event === "field" && event.value === "Ada Lovelace"), "AppKit field value");
  await check("set_value set the field (verified by read-back and by AppKit)");
  assert.ok(events.some((event) => event.event === "slider" && event.value > 50), "AppKit slider moved");
  assert.match(texts[5] ?? "", /The pointer did not move\./u);
  await check("perform_action increment moved the slider without pointer movement");
  const canvas = events.find((event) => event.event === "canvasClick");
  assert.ok(canvas?.insideText && canvas.command && !canvas.shift, `cmd-click on the recognized text: ${JSON.stringify(canvas)}`);
  assert.match(texts[7] ?? "", /with cmd held\. After it: OrvletElementsFixture is frontmost/u);
  await check("find_text read drawn text that is not in the accessibility tree; a cmd-click at its frame's centre landed inside it with cmd held, and the result verified the app was frontmost");
  assert.ok(events.some((event) => event.event === "hover"), "AppKit mouseEntered");
  await check("hover entered the target without clicking");
  await assertPreview();
  await assertRefreshBeforeClick(canvas);
}

// The regression of 106fde674: a preview refresh captured after find_text answered and before the
// cmd-click was sent, and the click still landed inside the recognized text.
async function assertRefreshBeforeClick(canvas) {
  const deliveries = report.previewDeliveries;
  assert.ok(Array.isArray(deliveries), `the preview frame observer ran (${report.previewObserver})`);
  const refreshes = deliveries.filter((frame) => frame.app === APP && frame.source === "preview");
  const click = report.timeline.find((entry) => entry.step === CLICK_STEP);
  assert.ok(click, "the model received find_text's result");
  const span = { from: click.requestAt, to: click.requestAt + CLICK_PAUSE_MS };
  const between = refreshes.filter((frame) => frame.capturedAt >= span.from && frame.capturedAt <= span.to);
  report.refreshBeforeClick = {
    refreshFrames: refreshes.length,
    agentFrames: deliveries.filter((frame) => frame.source === "agent").length,
    window: span,
    framesInWindow: between.map(({ capturedAt, width, height }) => ({ capturedAt, width, height })),
    canvasClickReceivedAt: canvas.receivedAt,
  };
  assert.ok(refreshes.length >= 2, `more than one live-preview refresh frame of ${APP} (${refreshes.length})`);
  assert.ok(between.length >= 1, `a preview refresh captured between find_text's result and the cmd-click: ${JSON.stringify(report.refreshBeforeClick)}`);
  assert.ok(canvas.receivedAt > span.to, "the canvas click came after the pause");
  await check(`${refreshes.length} live-preview refresh frames of ${APP} reached the window; ${between.length} were captured after find_text answered and before the cmd-click was sent, and the click still landed inside the text`);
}

async function assertReadOnlyLeg(texts, events) {
  // The runtime's gate lets reads on a read-only app proceed without a prompt; a write still asks
  // (fail closed if the list changes between the gate and the call) and is then refused in the
  // runtime before Main is asked (specs/computer-use.md, row 900). Allow once is answered here.
  const writes = 4;
  assert.equal(texts.length, steps.length, "every call returned a result");
  // The panel is sampled every loop turn, so one prompt can be recorded more than once.
  assert.ok(report.approvals.length >= writes, `the ${writes} input calls asked (${report.approvals.length} panel samples)`);
  await check(`${APP} is in Read-only apps and Allowed apps: all ${steps.length} calls returned; the approval panel appeared for the input calls (${report.approvals.length} panel samples)`);
  for (const [index, label] of [[0, "field"], [2, "slider"], [4, "hover target"]]) {
    assert.match(texts[index] ?? "", /^\[\d+\] /mu, `find_elements (${label}) returned elements: ${texts[index]}`);
  }
  assert.match(texts[6] ?? "", /INVOICE TOTAL/iu, `find_text read the drawn text: ${texts[6]}`);
  await check("find_elements and find_text returned elements and the drawn text from the read-only app (read tools allowed)");
  const refused = { set_value: texts[1], perform_action: texts[3], hover: texts[5], click: texts[7] };
  report.refusals = refused;
  for (const [tool, text] of Object.entries(refused)) {
    assert.match(text ?? "", /Read-only apps, so it can only be looked at: no input was sent/u, `${tool} was refused as read-only: ${text}`);
  }
  await check("set_value, perform_action, hover and click were refused with app_read_only (read-only wins over Allowed apps)");
  // Events before the window reported ready come from the real pointer crossing it while it opened.
  const ready = events.findIndex((event) => event.event === "ready");
  const inputs = events.slice(ready + 1).filter((event) => ["button", "field", "slider", "hover", "canvasClick"].includes(event.event));
  assert.deepEqual(inputs, [], `AppKit saw no input: ${JSON.stringify(inputs)}`);
  await check("The fixture's AppKit events show no field change, slider move, hover or click");
}

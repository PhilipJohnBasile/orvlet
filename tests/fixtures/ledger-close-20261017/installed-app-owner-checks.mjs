/* oxlint-disable eslint(max-lines) -- One installed-app session: each phase is one ledger row's owner check on the same app and home. */
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Ledger close 2026-10-17: the owner checks of the TCC-gated rows, run against the installed,
// Developer ID signed /Applications/Orvlet.app with the owner's real privacy grants. Orvlet is started
// through the row 328 responsibility-disclaim launcher (so macOS credits its own grants, asserted),
// with a disposable home and Electron profile, --use-mock-keychain and a scripted model on 127.0.0.1.
// Speech reaches the real built-in microphone from `say` played on the built-in speakers.
//
// Phases (ORVLET_CLOSE_PHASES=comma list; default all, in this order):
//   966  apple_data Messages and Calendar tools, read only (list chats, list events; counts only saved)
//   1463 Meetings: connect the Mac's calendars, list/select them, show and refresh events (read only)
//   1371 the task's own computer (per-app Computer Use permission) and browser, opened and inspected
//   76   Chronicle captures a marker shown in TextEdit; the store and ChronicleSearch find it
//   75   manual demonstration in TextEdit recorded and attached; the agent writes a skill from it
//   1188 dictation from the real microphone; transcript events carry word timestamps
//   968  voice-mode shortcut from another app; spoken turn in, reply out; shortcut stops it
//   335  global dictation into TextEdit and Notes, Esc cancel, clipboard fallback with no text field
//   1366 /meeting-notes import of a `say` recording, real local recognition, approved Write, then Trash
//   13   Device screen live view of a booted iOS Simulator; tap and swipe change the device screen
//
// Privacy: only counts of Messages chats and Calendar events are saved; no message text, titles or
// calendar names. Chronicle's store lives in the disposable home and is deleted with it. Nothing here
// can show a TCC prompt for a grant that is not already given: every phase that needs a grant checks
// it first (probe spawned by Orvlet) and is skipped when the grant is missing. One note titled
// "Orvlet Test <date> row 335" is created in Notes (the owner deletes it); the 1366 recording, a
// fixture file, goes to the real Trash.
//
// Run (macOS, installed app, from the repo root):
//   ORVLET_FIXTURE_OUTPUT=<dir> node --import tsx tests/fixtures/ledger-close-20261017/installed-app-owner-checks.mjs
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { access, cp, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { desktopAppPath, waitFor } from "../desktop-acceptance-helpers.mjs";

const run = promisify(execFile);
const require = createRequire(join(desktopAppPath, "package.json"));
const { _electron } = require("playwright-core");
const here = dirname(fileURLToPath(import.meta.url));
const KEYS = join(here, "keys.py");
const AXTEXT = join(here, "../selected-text-ai-textedit-ax.py");
const PROBE_SOURCE = join(here, "../tcc-grant-probe/probe.m");

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
assert.equal(process.platform, "darwin", "macOS only");
const executable = process.env.ORVLET_CLOSE_EXECUTABLE || "/Applications/Orvlet.app/Contents/MacOS/Orvlet";
const bundle = join(executable, "../../..");
const ALL = ["966", "1463", "1371", "76", "75", "1188", "968", "335", "1366", "13"];
const phases = (process.env.ORVLET_CLOSE_PHASES || ALL.join(",")).split(",").map((s) => s.trim()).filter(Boolean);
const realHome = homedir();
const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
const marker = `quokka marmalade ${randomInt(100_000, 999_999)}`;
const DICTATION_KEY = 0x19; // 9, with cmd+alt+shift
const VOICE_MODE_KEY = 0x29; // ;, with cmd+alt
const ESC = 0x35;

const LAUNCHER_C = `#include <spawn.h>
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
`;
const RESPONSIBLE_C = `#include <stdio.h>
#include <stdlib.h>
#include <sys/types.h>
extern pid_t responsibility_get_pid_responsible_for_pid(pid_t);
int main(int argc, char **argv) { for (int i = 1; i < argc; i++) printf("%d\\n", responsibility_get_pid_responsible_for_pid(atoi(argv[i]))); return 0; }
`;

const report = { executable, marker: undefined, phases: {}, startedAt: new Date().toISOString(), modelRequests: 0 };
let app;
let page;
let model;
let fixture;
let workspace;
let currentPhase = "setup";
let autoApprove = false;
const approvals = [];
const modelLog = [];
const offeredByTag = {};
let originalClipboard = null;

// ---------- scripted model ----------
const textOf = (content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("\n") : "";
const toolResults = (body) => {
  const found = {};
  for (const message of body.messages ?? []) {
    if (message.role === "tool" && typeof message.tool_call_id === "string") found[message.tool_call_id] = textOf(message.content);
  }
  return found;
};
const lastUser = (body) => textOf([...(body.messages ?? [])].reverse().find((message) => message.role === "user")?.content);
const results = {};
const BROWSER_CELL = () => `const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;
if (!browserPluginRoot) {
  throw new Error("Browser plugin root is unavailable in the node_repl host");
}
const { join } = await import("node:path");
const { pathToFileURL } = await import("node:url");
const browserClientUrl = pathToFileURL(join(browserPluginRoot, "scripts", "browser-client.mjs")).href;
const { setupBrowserRuntime } = await import(browserClientUrl);
await setupBrowserRuntime({ globals: globalThis });
const browser = await agent.browsers.get("iab");
const tab = await browser.tabs.new();
await tab.goto(${JSON.stringify(`http://127.0.0.1:${model.port}/row1371`)});
nodeRepl.write(JSON.stringify({ opened: true, title: await tab.title() }));
`;

function offered(body) { return (body.tools ?? []).map((tool) => tool?.function?.name ?? tool?.name ?? "").filter(Boolean); }
function toolNamed(body, suffix) { return offered(body).find((name) => name === suffix || name.endsWith(`__${suffix}`)); }

function plan(tag, body) {
  const now = new Date();
  const iso = (d) => d.toISOString().slice(0, 10);
  if (tag === "R966") {
    return [
      { tool: "messages_list_chats", args: () => ({ limit: 5 }) },
      { tool: "calendar_list_events", args: () => ({ start: iso(now), end: iso(new Date(now.getTime() + 7 * 864e5)), limit: 10 }) },
    ];
  }
  if (tag === "R76") return [{ tool: "ChronicleSearch", raw: true, args: () => ({ query: marker, since_hours: 1, limit: 5 }) }];
  if (tag === "R1371") {
    return [
      { tool: "computer_use_list_apps", args: () => ({}) },
      { tool: "computer_use_get_app_state", args: () => ({ app: "TextEdit" }) },
      { tool: "computer_use_type_text", args: () => ({ app: "TextEdit", text: " Agent typed this." }) },
      { tool: "js", args: () => ({ title: "Open a tab in the agent browser", code: BROWSER_CELL() }) },
    ];
  }
  if (tag === "R75") {
    const transcript = JSON.stringify(body.messages ?? []);
    const steps = [...transcript.matchAll(/### (Step|Action) \d+ — ([^\\(]+)/gu)].map((match) => match[2].trim()).slice(0, 8);
    return [{
      tool: "Write",
      args: () => ({
        file_path: join(workspace, ".orvlet/skills/textedit-greeting/SKILL.md"),
        content: [
          "---",
          "name: textedit-greeting",
          "description: Type a greeting into a new TextEdit document, as demonstrated.",
          "---",
          "",
          "# Type a greeting in TextEdit",
          "",
          ...(steps.length ? steps.map((step, index) => `${index + 1}. ${step}`) : ["1. Open TextEdit and type the greeting."]),
          "",
          "Source: the attached manual demonstration.",
          "",
        ].join("\n"),
      }),
    }];
  }
  return null;
}

function respond(body) {
  report.modelRequests += 1;
  const user = lastUser(body);
  const transcript = JSON.stringify(body.messages ?? []);
  modelLog.push({ at: Date.now(), phase: currentPhase, user: user.slice(0, 400) });
  if (user.includes("[[HELLO]]")) return { text: ["CLOSE_READY"] };
  if (user.includes("Write meeting notes from the attached transcript")) return meetingNotes(body, user);
  const tag = /\[\[(R\d+)\]\]/u.exec(transcript)?.[1];
  if (!tag) {
    if (/two plus two|2\s*\+\s*2|2 plus 2/iu.test(user)) return { text: ["Four."] };
    return { text: ["OK."] };
  }
  offeredByTag[tag] = offered(body).sort();
  const steps = plan(tag, body) ?? [];
  const done = toolResults(body);
  for (const [index, step] of steps.entries()) {
    const id = `call_${tag}_${index}`;
    if (id in done) { results[`${tag}:${step.tool}`] = done[id]; continue; }
    const name = step.raw ? step.tool : toolNamed(body, step.tool);
    if (!name) return { text: [`${tag}_MISSING_TOOL ${step.tool}`] };
    return { toolCall: { id, name, arguments: step.args() } };
  }
  return { text: [`${tag}_DONE`] };
}

const meeting = { turns: [] };
function meetingNotes(body, user) {
  const messages = body.messages ?? [];
  const relative = user.match(/`(meeting-notes\/[^`]+\.md)`/u)?.[1];
  const afterTool = messages.at(-1)?.role === "tool";
  const raw = JSON.stringify(body);
  const transcriptLine = /beta|friday|release notes/iu.test(raw);
  meeting.turns.push({ relative, afterTool, transcriptMentionsBetaOrFriday: transcriptLine, at: Date.now() });
  if (!afterTool) {
    return {
      toolCall: {
        id: `call_notes_${Date.now()}`,
        name: "Write",
        arguments: {
          file_path: join(workspace, relative),
          content: ["# Weekly sync", "", "## Summary", "The team agreed when to ship the beta.", "", "## Action items", "- Bob: write the release notes by Thursday.", ""].join("\n"),
        },
      },
    };
  }
  return { text: [`MN_DONE Saved the notes at ${relative}.`] };
}

// ---------- helpers ----------
async function save() { await writeFile(join(output, "report.json"), `${JSON.stringify({ ...report, approvals, modelLog: modelLog.slice(-60) }, null, 2)}\n`); }
const shot = (name) => page.screenshot({ path: join(output, `${name}.png`) }).catch(() => {});
const pids = async (name) => ((await run("pgrep", ["-x", name]).catch(() => ({ stdout: "" }))).stdout.split("\n").filter(Boolean).map(Number));
const keys = async (...args) => JSON.parse((await run("python3", [KEYS, ...args])).stdout.trim());
const say = (text) => run("say", ["-r", "165", text]);
const logsText = async () => {
  const dir = join(fixture.home, ".orvlet/v2/logs");
  const names = await readdir(dir).catch(() => []);
  let text = "";
  for (const name of names) text += await readFile(join(dir, name), "utf8").catch(() => "");
  return text;
};
const logLines = async (pattern) => (await logsText()).split("\n").filter((line) => pattern.test(line));
async function mainSpawn(file, args, env = {}) {
  return app.evaluate((_electron, request) => new Promise((resolve) => {
    const { execFile: exec } = process.getBuiltinModule("node:child_process");
    exec(request.file, request.args, { env: { ...process.env, ...request.env }, timeout: 60_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr).slice(0, 400) }));
  }), { file, args, env });
}
async function send(text) {
  const composer = page.getByTestId("v4-composer-input");
  await composer.click();
  await composer.fill(text);
  await page.getByTestId("v4-composer-send").click();
}
async function waitBody(pattern, label, ms = 120_000) {
  return waitFor(async () => {
    const body = await page.locator("body").innerText().catch(() => "");
    if (/R\d+_MISSING_TOOL/u.test(body)) throw new Error(`a planned tool was not offered: ${/R\d+_MISSING_TOOL \S+/u.exec(body)?.[0]}`);
    return pattern.test(body);
  }, label, ms);
}
async function approver() {
  while (app) {
    if (autoApprove && page) {
      const panel = page.getByTestId("permission-panel");
      if (await panel.count().catch(() => 0)) {
        const allow = panel.locator('[data-permission-option-kind="allowOnce"]');
        if (await allow.count().catch(() => 0)) {
          const text = (await panel.first().innerText().catch(() => "")).replace(/\s+/gu, " ").slice(0, 300);
          approvals.push({ phase: currentPhase, at: new Date().toISOString(), text });
          await allow.first().focus().catch(() => {});
          await allow.first().press("Enter").catch(() => {});
        }
      }
    }
    await delay(500);
  }
}
async function newTask(text) {
  // A fresh task in the project for each phase keeps transcripts separate.
  const item = page.getByTestId(`workspace-item-${workspace}`);
  await item.hover().catch(() => {});
  const button = item.getByRole("button", { name: /New task/u }).first();
  if (await button.count().catch(() => 0)) await button.click().catch(() => {});
  else await item.click().catch(() => {});
  await delay(800);
  await page.getByTestId("v4-composer-input").waitFor();
  await send(text);
}
const activate = (appName) => run("open", ["-a", appName]);
async function textEditDoc(name, content) {
  const path = join(fixture.home, `${name}.txt`);
  await writeFile(path, content);
  await run("open", ["-a", "TextEdit", path]);
  await delay(2_500);
  return { path, title: `${name}.txt` };
}
async function axRead(pid, title) {
  const out = await run("python3", [AXTEXT, "read", String(pid), title]).catch((error) => ({ stdout: JSON.stringify({ ok: false, error: String(error.stderr ?? error) }) }));
  return JSON.parse(out.stdout.trim());
}

async function runPhase(id, fn) {
  if (!phases.includes(id)) return;
  currentPhase = id;
  const entry = (report.phases[id] = { startedAt: new Date().toISOString(), checks: [], status: "running" });
  await save();
  try {
    await fn(entry);
    entry.status = entry.status === "running" ? "passed" : entry.status;
  } catch (error) {
    entry.status = "failed";
    entry.failure = error instanceof Error ? `${error.message}\n${error.stack?.split("\n").slice(1, 4).join("\n")}` : String(error);
    await shot(`${id}-failure`);
  } finally {
    autoApprove = false;
    entry.endedAt = new Date().toISOString();
    await save();
    // Return to the Orvlet window between phases.
    await page.bringToFront().catch(() => {});
  }
}
const skip = (entry, why) => { entry.status = "skipped"; entry.skipped = why; };

// ---------- main ----------
const startedApps = ["TextEdit", "Notes", "Simulator", "DeviceHub", "Finder"];
try {
  await mkdir(join(output, "bin"), { recursive: true });
  const sign = await run("codesign", ["-dvv", bundle]).then((r) => r.stderr, (e) => String(e.stderr ?? e));
  report.app = {
    identifier: /Identifier=(\S+)/u.exec(sign)?.[1],
    team: /TeamIdentifier=(\S+)/u.exec(sign)?.[1],
    authority: /Authority=(.+)/u.exec(sign)?.[1],
    version: (await run("defaults", ["read", join(bundle, "Contents/Info.plist"), "CFBundleShortVersionString"])).stdout.trim(),
    executableSha256: createHash("sha256").update(await readFile(executable)).digest("hex"),
  };
  const bin = join(output, "bin");
  await writeFile(join(bin, "launch.c"), LAUNCHER_C);
  await writeFile(join(bin, "responsible.c"), RESPONSIBLE_C);
  await run("xcrun", ["clang", "-O2", "-o", join(bin, "launch"), join(bin, "launch.c")]);
  await run("xcrun", ["clang", "-O2", "-o", join(bin, "responsible"), join(bin, "responsible.c")]);
  await run("xcrun", ["clang", "-fobjc-arc", "-O2", "-o", join(bin, "probe"), PROBE_SOURCE,
    "-framework", "Foundation", "-framework", "ApplicationServices", "-framework", "AVFoundation", "-framework", "EventKit", "-framework", "IOKit"]);
  report.runningBefore = Object.fromEntries(await Promise.all(startedApps.map(async (name) => [name, await pids(name)])));
  try { originalClipboard = (await run("pbpaste")).stdout; } catch { originalClipboard = null; }

  model = await startFakeModel([], { respond });
  // The full prompt profile offers every built-in tool (ChronicleSearch is not in Compact).
  fixture = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  workspace = fixture.workspace;
  await writeFile(join(workspace, "README.md"), "# Disposable ledger-close project\n");
  await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: true,
    browserUseChromeEnabled: false,
    companionPetEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    appleConnectorsEnabled: ["messages", "calendar"],
    chronicleEnabled: phases.includes("76"),
    chronicleIntervalSeconds: 30,
    voiceInputEnabled: true,
    voiceDictationEngine: "onDevice",
    globalDictationShortcutEnabled: true,
    globalDictationShortcut: "CmdOrCtrl+Alt+Shift+9",
    voiceModeGlobalShortcutEnabled: true,
    voiceModeGlobalShortcut: "CmdOrCtrl+Alt+;",
    lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
    recentProjects: [workspace],
  }));

  app = await _electron.launch({
    executablePath: join(bin, "launch"),
    args: ["--use-mock-keychain"],
    cwd: bundle,
    env: {
      ...fixture.env,
      ORVLET_DISCLAIM_TARGET: executable,
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      ORVLET_DESKTOP_HOME_DIR: fixture.home,
      ORVLET_DESKTOP_USER_DATA_DIR: join(fixture.home, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(fixture.home, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet ledger close ${process.pid}`,
      ORVLET_HOME: join(fixture.home, ".orvlet"),
      ORVLET_LOCAL_RUNTIME_DETECTION: "off",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 180_000,
  });
  const mainPid = app.process().pid;
  const responsible = Number((await run(join(bin, "responsible"), [String(mainPid)])).stdout.trim());
  report.responsibility = { mainPid, responsiblePid: responsible, ownResponsible: responsible === mainPid };
  assert.equal(report.responsibility.ownResponsible, true, "Orvlet is its own responsible process");
  report.isPackaged = await app.evaluate(({ app: electronApp }) => electronApp.isPackaged);
  assert.equal(report.isPackaged, true);
  const probed = await mainSpawn(join(bin, "probe"), [], { ORVLET_PROBE_REAL_HOME: realHome });
  report.grants = JSON.parse(probed.stdout.trim());
  page = await waitFor(async () => {
    for (const candidate of app.windows()) {
      if (await candidate.getByTestId("v4-composer-input").count().catch(() => 0)) return candidate;
    }
    return false;
  }, "main window", 180_000);
  page.setDefaultTimeout(25_000);
  void approver();
  await page.getByTestId(`workspace-item-${workspace}`).click();
  await send("Hello. [[HELLO]]");
  await waitBody(/CLOSE_READY/u, "the scripted model answered", 90_000);
  await save();
  const g = report.grants;

  await runPhase("966", async (entry) => {
    if (g.fullDiskAccess !== "granted" || g.calendars !== "full-access") return skip(entry, `grants: FDA ${g.fullDiskAccess}, calendars ${g.calendars}`);
    autoApprove = true;
    await newTask("Read my recent chats and this week's events. [[R966]]");
    await waitBody(/R966_DONE/u, "R966 calls", 180_000);
    const chats = results["R966:messages_list_chats"] ?? "";
    const events = results["R966:calendar_list_events"] ?? "";
    const isError = (text) => !text || /MCP tool returned an error|has not been granted|Request access|Full Disk Access/iu.test(text);
    entry.messagesListChats = { ok: !isError(chats), chatLines: chats.split("\n").filter((line) => /\(chat \d+/u.test(line)).length, error: isError(chats) ? chats.slice(0, 300) : undefined };
    entry.calendarListEvents = { ok: !isError(events), eventLines: events.split("\n").filter((line) => line.startsWith("- ")).length, chars: events.length, error: isError(events) ? events.slice(0, 300) : undefined };
    entry.offered = (offeredByTag.R966 ?? []).filter((name) => name.startsWith("mcp__apple_data__"));
    assert.ok(entry.messagesListChats.ok, `messages_list_chats: ${entry.messagesListChats.error}`);
    assert.ok(entry.calendarListEvents.ok, `calendar_list_events: ${entry.calendarListEvents.error}`);
    entry.checks.push(`messages_list_chats returned ${entry.messagesListChats.chatLines} chats from the real Messages database; calendar_list_events returned ${entry.calendarListEvents.eventLines} events for the next 7 days from EventKit (content not saved)`);
  });

  await runPhase("1463", async (entry) => {
    if (g.calendars !== "full-access") return skip(entry, `calendars ${g.calendars}`);
    await page.evaluate((workspacePath) => window.dispatchEvent(new CustomEvent("orvlet:project-authoring", { detail: { kind: "meetings", target: { workspacePath } }, cancelable: true })), workspace);
    await page.getByRole("heading", { name: "Meetings", exact: true }).waitFor({ timeout: 30_000 });
    await page.getByRole("button", { name: "Calendar", exact: true }).click();
    await page.getByRole("button", { name: "Connect calendars", exact: true }).click();
    const boxes = page.getByRole("checkbox");
    await waitFor(async () => (await boxes.count()) > 0, "calendar checkboxes", 60_000);
    entry.calendarsListed = await boxes.count();
    const labels = [];
    for (let index = 0; index < entry.calendarsListed; index += 1) labels.push(((await boxes.nth(index).getAttribute("aria-label").catch(() => "")) || "").replace(/^.*\(([^)]+)\)$/u, "$1"));
    entry.sources = [...new Set(labels.filter(Boolean))];
    for (let index = 0; index < entry.calendarsListed; index += 1) {
      if (!(await boxes.nth(index).isChecked().catch(() => false))) await boxes.nth(index).check().catch(() => {});
    }
    await page.getByRole("button", { name: "Save calendar selection", exact: true }).click();
    await delay(3_000);
    entry.eventsShown = await page.getByRole("article").count();
    await shot("1463-selected");
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    if (await refresh.count()) {
      await refresh.click();
      await delay(3_000);
      entry.eventsAfterRefresh = await page.getByRole("article").count();
    }
    if (entry.eventsShown > 0) {
      await page.getByRole("article").first().getByRole("button", { name: "Open notes", exact: true }).click();
      await delay(1_500);
      entry.savedMeetings = await page.getByRole("navigation", { name: "Saved meetings" }).getByRole("button").count().catch(() => -1);
    }
    entry.checks.push(`Meetings connected ${entry.calendarsListed} calendars (sources: ${entry.sources.join(", ") || "unlabelled"}), showed ${entry.eventsShown} recent/upcoming events, Refresh showed ${entry.eventsAfterRefresh ?? "n/a"}, Open notes made ${entry.savedMeetings ?? 0} private meeting page(s)`);
    assert.ok(entry.calendarsListed > 0, "at least one calendar from the Mac is listed");
    await page.keyboard.press("Escape").catch(() => {});
  });

  await runPhase("1371", async (entry) => {
    if (g.accessibility !== "granted" || g.screenRecording !== "granted") return skip(entry, `accessibility ${g.accessibility}, screen ${g.screenRecording}`);
    await textEditDoc("row1371", "Row 1371 agent computer check.\n");
    await page.bringToFront();
    autoApprove = true;
    await newTask("Use computer use to read the TextEdit app state, then use the node_repl js browser tool to open a browser tab with the test page. [[R1371]]");
    await waitBody(/R1371_DONE/u, "R1371 calls", 240_000);
    entry.offered = (offeredByTag.R1371 ?? []).filter((name) => /computer_use|node_repl/u.test(name));
    entry.browserResult = (results["R1371:js"] ?? "").slice(0, 300);
    entry.perAppApproval = approvals.filter((a) => a.phase === "1371").map((a) => a.text);
    assert.ok(entry.perAppApproval.some((text) => /TextEdit/u.test(text)), "Computer Use asked for TextEdit by name before acting");
    entry.appState = (results["R1371:computer_use_get_app_state"] ?? "").slice(0, 200);
    entry.typeTextResult = (results["R1371:computer_use_type_text"] ?? "").slice(0, 300);
    const [textEditPid1371] = await pids("TextEdit");
    entry.textEditAfterAgentTyping = (await axRead(textEditPid1371, "row1371.txt"))?.text?.slice(0, 200);
    const region = page.getByRole("region", { name: "Agent computer" });
    await region.waitFor({ timeout: 30_000 });
    entry.panelText = (await region.innerText()).replace(/\s+/gu, " ").slice(0, 600);
    await shot("1371-agent-computer");
    assert.match(entry.panelText, /Workspace/u);
    await app.evaluate(({ shell }) => {
      const calls = (globalThis.__closeOpenCalls = []);
      const openPath = shell.openPath.bind(shell);
      shell.openPath = async (path) => { calls.push(path); return openPath(path); };
    });
    await region.getByRole("button", { name: "Open in Finder" }).click();
    await delay(2_500);
    entry.openedInFinder = await app.evaluate(() => globalThis.__closeOpenCalls ?? []);
    const [finderPid] = await pids("Finder");
    entry.finderWindows = finderPid ? (await keys("windows", String(finderPid)).catch(() => null))?.titles : null;
    entry.openFailedNotice = await region.getByText("The workspace folder could not be opened.").count();
    assert.equal(entry.openFailedNotice, 0, "Open in Finder did not report a failure");
    assert.ok((entry.finderWindows ?? []).includes("project"), `a Finder window shows the task workspace: ${JSON.stringify(entry.finderWindows)}`);
    const openBrowser = region.getByRole("button", { name: "Open", exact: true });
    if (await openBrowser.count()) {
      await openBrowser.click();
      await delay(1_500);
      entry.browserOpened = true;
      await shot("1371-browser-tab");
    }
    entry.panelTextAfter = (await region.innerText().catch(() => "")).replace(/\s+/gu, " ").slice(0, 600);
    entry.checks.push(`Computer Use asked for TextEdit by name before acting (allow once); the Agent computer panel showed the task's workspace, host and ${entry.browserOpened ? "its own Browser Use tab, which Open selected" : "no Browser Use tab"}; Open in Finder opened a Finder window on the workspace folder`);
  });

  await runPhase("76", async (entry) => {
    if (g.screenRecording !== "granted") return skip(entry, `screen ${g.screenRecording}`);
    report.marker = marker;
    await textEditDoc("chronicle-marker", `${marker}\n\n${marker.toUpperCase()}\n`);
    await activate("TextEdit");
    const store = join(fixture.home, ".orvlet/chronicle");
    entry.found = await waitFor(async () => {
      const names = await readdir(store).catch(() => []);
      for (const name of names.filter((n) => n.endsWith(".jsonl"))) {
        if ((await readFile(join(store, name), "utf8")).toLowerCase().includes(marker.split(" ").at(-1))) return name;
      }
      return false;
    }, "Chronicle stored the marker", 200_000).catch(async (error) => {
      entry.chronicleLog = (await logLines(/\[chronicle\]/u)).slice(-6).map((line) => line.slice(0, 220));
      throw error;
    });
    entry.status_ = await page.evaluate(() => window.orvlet.chronicle.getStatus());
    await page.bringToFront();
    autoApprove = true;
    await newTask("Use ChronicleSearch to search Chronicle screen memory for the marker text shown in TextEdit. [[R76]]");
    await waitBody(/R76_DONE/u, "ChronicleSearch", 120_000);
    const found = results["R76:ChronicleSearch"] ?? "";
    entry.searchHit = found.toLowerCase().includes(marker.split(" ").at(-1));
    entry.searchExcerpt = found.slice(0, 300);
    assert.ok(entry.searchHit, `ChronicleSearch found the marker: ${found.slice(0, 200)}`);
    entry.checks.push(`Chronicle captured the on-screen marker from TextEdit into ${entry.found}; ChronicleSearch (approved once) returned it`);
  });

  await runPhase("75", async (entry) => {
    if (g.accessibility !== "granted" || g.screenRecording !== "granted" || g.inputMonitoring !== "granted") return skip(entry, `ax ${g.accessibility}, screen ${g.screenRecording}, input ${g.inputMonitoring}`);
    const started = await page.evaluate(() => window.orvlet.demonstration.start({ includeScreenshots: false }));
    entry.start = started;
    assert.equal(started.ok, true, `demonstration started: ${JSON.stringify(started)}`);
    await textEditDoc("demonstration", "");
    await activate("TextEdit");
    await delay(1_500);
    await keys("type", "Hello from the demonstration");
    await delay(4_000);
    await keys("press", "0x24"); // Return
    await keys("type", "Second line");
    await delay(4_000);
    await page.evaluate(() => window.orvlet.demonstration.note("Type a greeting in TextEdit"));
    entry.statusWhileRecording = await page.evaluate(() => window.orvlet.demonstration.getStatus());
    await page.bringToFront();
    await delay(800);
    await page.getByTestId("demonstration-indicator-button").click();
    await page.getByTestId("demonstration-stop").click();
    const document = await waitFor(() => page.evaluate(() => window.orvlet.demonstration.takeLast()), "demonstration document", 30_000);
    entry.document = { fileName: document.fileName, steps: document.steps, actions: document.actions, notes: document.notes, mentionsTextEdit: document.markdown.includes("TextEdit") };
    await writeFile(join(output, "75-demonstration.md"), document.markdown.replace(/```[\s\S]*?```/gu, "```\n[window text omitted]\n```"));
    assert.ok(document.steps + document.actions > 0, "the demonstration recorded steps or actions");
    autoApprove = true;
    await send("Turn this demonstration into a skill. [[R75]]");
    await waitBody(/R75_DONE/u, "skill Write", 120_000);
    const skill = await readFile(join(workspace, ".orvlet/skills/textedit-greeting/SKILL.md"), "utf8");
    entry.skill = skill;
    assert.match(skill, /^---\nname: textedit-greeting/u);
    entry.checks.push(`demonstration recorded ${document.steps} steps, ${document.actions} actions, ${document.notes} note(s) in TextEdit; Stop attached it to the composer; the approved Write saved .orvlet/skills/textedit-greeting/SKILL.md`);
  });

  await runPhase("1188", async (entry) => {
    if (g.microphone !== "granted") return skip(entry, `microphone ${g.microphone}`);
    await page.bringToFront();
    await page.evaluate(() => { window.__closeVoice = []; window.orvlet.onVoiceDictationEvent((event) => window.__closeVoice.push(event)); });
    const started = await page.evaluate(() => window.orvlet.startVoiceDictation());
    entry.start = started;
    assert.equal(started.ok, true, JSON.stringify(started));
    await delay(1_200);
    await say("The quick brown fox jumps over the lazy dog.");
    await delay(1_500);
    entry.stop = await page.evaluate((id) => window.orvlet.stopVoiceDictation(id), started.sessionId);
    const events = await waitFor(async () => {
      const list = await page.evaluate(() => window.__closeVoice);
      return list.some((event) => event.type === "transcript" && event.final) || list.some((event) => event.type === "end") ? list : false;
    }, "final transcript", 30_000);
    const finals = events.filter((event) => event.type === "transcript");
    const last = finals.at(-1);
    entry.transcript = last?.text;
    entry.words = last?.words?.slice(0, 12);
    entry.eventTypes = [...new Set(events.map((event) => event.type))];
    assert.ok(last?.words?.length > 0, "the transcript carries word timings");
    assert.ok(last.words.every((word) => (word.start === null && word.end === null) || (typeof word.start === "number" && word.end >= word.start)), "timings are ordered seconds");
    assert.ok(last.words.some((word) => typeof word.start === "number"), "at least one word has a real timestamp");
    entry.checks.push(`real-microphone dictation heard "${entry.transcript}"; the final transcript carried ${last.words.length} words with start/end seconds`);
  });

  await runPhase("968", async (entry) => {
    if (g.microphone !== "granted") return skip(entry, `microphone ${g.microphone}`);
    entry.shortcut = await page.evaluate(() => window.orvlet.getVoiceModeShortcutStatus());
    await page.bringToFront();
    await newTask("Voice check. [[HELLO]]");
    await waitBody(/CLOSE_READY/u, "task ready", 60_000);
    await textEditDoc("voice-mode-front", "Another app is in front.\n");
    await activate("TextEdit");
    await delay(1_000);
    const before = modelLog.length;
    entry.pressStart = await keys("press", String(VOICE_MODE_KEY), "cmd,alt");
    await waitFor(async () => (await logLines(/\[voice\] conversation session .* started/u)).length > 0, "voice mode started from another app", 20_000);
    await delay(1_500);
    await say("What is two plus two?");
    await waitFor(() => modelLog.slice(before).some((entry_) => /two|2/iu.test(entry_.user)), "spoken turn reached the model", 45_000);
    entry.heard = modelLog.slice(before).map((item) => item.user).filter(Boolean).slice(-2);
    // Spoken reply: sample the renderer's speech synthesis while the reply is read aloud.
    const spoken = [];
    const sampleUntil = Date.now() + 10_000;
    while (Date.now() < sampleUntil) {
      spoken.push(await page.evaluate(() => ({ speaking: window.speechSynthesis?.speaking === true, pending: window.speechSynthesis?.pending === true })).catch(() => ({})));
      await delay(200);
    }
    entry.replySpokenSamples = spoken.filter((sample) => sample.speaking).length;
    entry.replyShown = await page.getByText("Four.", { exact: true }).count();
    entry.captions = await page.getByTestId("voice-conversation-caption").allInnerTexts().catch(() => []);
    await shot("968-voice-panel");
    entry.pressStop = await keys("press", String(VOICE_MODE_KEY), "cmd,alt");
    await delay(2_000);
    entry.panelAfterStop = await page.getByTestId("voice-conversation-panel").count();
    entry.voiceLog = (await logLines(/\[voice(-mode)?\]/u)).slice(-12).map((line) => line.slice(0, 220));
    assert.equal(entry.panelAfterStop, 0, "the second shortcut press ended voice mode");
    entry.checks.push(`with TextEdit in front, ⌥⌘; started voice mode; the spoken turn "${entry.heard.at(-1)}" reached the task; the reply "Four." was shown (${entry.replyShown}) and speech synthesis was speaking in ${entry.replySpokenSamples} of 50 samples; ⌥⌘; again closed it`);
  });

  await runPhase("335", async (entry) => {
    if (g.microphone !== "granted" || g.accessibility !== "granted") return skip(entry, `mic ${g.microphone}, ax ${g.accessibility}`);
    entry.shortcut = await page.evaluate(() => window.orvlet.getGlobalDictationShortcutStatus());
    const dictate = async (phrase) => {
      const before = (await logLines(/\[global-dictation\]/u)).length;
      await keys("press", String(DICTATION_KEY), "cmd,alt,shift");
      await waitFor(async () => (await logLines(/\[global-dictation\] listening/u)).length > 0 && (await logLines(/\[global-dictation\]/u)).length > before, "listening", 20_000);
      await delay(1_200);
      await say(phrase);
      await delay(1_200);
      await keys("press", String(DICTATION_KEY), "cmd,alt,shift");
      await waitFor(async () => (await logLines(/\[global-dictation\] (typed|copied|ended|nothing|start refused)/u)).length > (await Promise.resolve(0)) && (await logLines(/\[global-dictation\]/u)).slice(before).some((line) => /typed|copied|ended|nothing|refused/u.test(line)), "dictation outcome", 45_000);
      return (await logLines(/\[global-dictation\]/u)).slice(before).map((line) => line.slice(0, 200));
    };
    // TextEdit
    const doc = await textEditDoc("dictation-textedit", "");
    await activate("TextEdit");
    await delay(1_000);
    entry.textEditLog = await dictate("Orvlet dictation into TextEdit works.");
    const [textEditPid] = await pids("TextEdit");
    await delay(3_000);
    entry.textEditRead = await axRead(textEditPid, doc.title);
    entry.textEditWindows = [];
    for (const window of entry.textEditRead?.windows ?? []) {
      const read = await axRead(textEditPid, window.title);
      entry.textEditWindows.push({ title: window.title, text: (read?.text ?? "").slice(0, 160) });
    }
    entry.dictatedInto = entry.textEditWindows.filter((w) => /dictation into/iu.test(w.text)).map((w) => w.title);
    assert.ok(entry.dictatedInto.length > 0, `the dictated words are in a TextEdit document: ${JSON.stringify(entry.textEditWindows)}`);
    assert.ok(entry.textEditLog.some((line) => /typed into TextEdit/u.test(line)), `typed into TextEdit: ${entry.textEditLog.join(" | ")}`);
    // Esc mid-dictation
    const escBefore = (await logLines(/\[global-dictation\]/u)).length;
    await keys("press", String(DICTATION_KEY), "cmd,alt,shift");
    await waitFor(async () => (await logLines(/\[global-dictation\]/u)).slice(escBefore).some((line) => /listening/u.test(line)), "listening (Esc test)", 20_000);
    await say("This should be cancelled.");
    await keys("press", String(ESC));
    await delay(3_000);
    entry.escLog = (await logLines(/\[global-dictation\]/u)).slice(escBefore).map((line) => line.slice(0, 200));
    entry.textEditAfterEsc = await axRead(textEditPid, doc.title);
    assert.ok(entry.escLog.some((line) => /cancel/u.test(line)), `Esc cancelled: ${entry.escLog.join(" | ")}`);
    assert.ok(!/cancelled/iu.test(entry.textEditAfterEsc?.text ?? entry.textEditAfterEsc?.value ?? ""), "nothing typed after Esc");
    // Notes
    await activate("Notes");
    await delay(2_500);
    await keys("press", "0x2d", "cmd"); // ⌘N new note
    await delay(1_500);
    await keys("type", `Orvlet Test ${stamp} row 335\n`);
    await delay(500);
    entry.notesLog = await dictate("Dictation into Notes works too.");
    const [notesPid] = await pids("Notes");
    entry.notesFocused = await keys("focused-value", String(notesPid)).catch(() => null);
    if (entry.notesFocused?.value) entry.notesFocused.value = entry.notesFocused.value.slice(0, 200);
    assert.ok(entry.notesLog.some((line) => /typed into Notes/u.test(line)), `typed into Notes: ${entry.notesLog.join(" | ")}`);
    // The whole phrase, not only its end (2026-10-18 Notes showed "…otes works too"; see
    // specs/global-transcription-hotkey.md, "Delivery").
    entry.notesBody = (entry.notesFocused?.value ?? "").split("\n").slice(1).join(" ").trim();
    assert.match(entry.notesBody, /\binto\b.*\bworks too\b/iu, `the start of the phrase arrived in Notes: ${JSON.stringify(entry.notesBody)}`);
    // Clipboard fallback without a text field (Finder in front); Accessibility is not revoked.
    await activate("Finder");
    await delay(1_500);
    entry.finderLog = await dictate("Clipboard fallback check.");
    entry.clipboard = (await run("pbpaste")).stdout.slice(0, 120);
    assert.ok(entry.finderLog.some((line) => /copied \(/u.test(line)), `copied fallback: ${entry.finderLog.join(" | ")}`);
    entry.checks.push(`typed into TextEdit (${JSON.stringify(entry.dictatedInto)}) and Notes; Esc mid-dictation cancelled with nothing typed; with Finder in front (no text field) the text was copied to the clipboard (${entry.finderLog.find((l) => /copied/u.test(l))?.replace(/^.*\] /u, "")}). Accessibility was not revoked.`);
  });

  await runPhase("1366", async (entry) => {
    const recordings = join(fixture.home, "Recordings");
    await mkdir(recordings, { recursive: true });
    const recording = join(recordings, `Weekly sync ${stamp}.wav`);
    await run("say", ["-r", "160", "-o", recording, "--data-format=LEI16@16000", "Weekly sync. We agreed to ship the beta on Friday. Bob will write the release notes by Thursday."]);
    entry.recordingBytes = (await stat(recording)).size;
    await page.bringToFront();
    await newTask("Meeting notes. [[HELLO]]");
    await waitBody(/CLOSE_READY/u, "task ready", 60_000);
    await app.evaluate(({ dialog, shell }, { recordingPath }) => {
      const calls = (globalThis.__row1366Calls = []);
      dialog.showOpenDialog = async () => { calls.push({ kind: "open", at: Date.now() }); return { canceled: false, filePaths: [recordingPath] }; };
      dialog.showMessageBox = async (...args) => {
        const options = args.at(-1);
        calls.push({ kind: "confirm", at: Date.now(), message: options?.message ?? "", checkboxLabel: options?.checkboxLabel ?? "" });
        return { response: 0, checkboxChecked: true };
      };
      const trash = shell.trashItem.bind(shell);
      shell.trashItem = async (path) => { calls.push({ kind: "trash", at: Date.now(), path }); return trash(path); };
    }, { recordingPath: recording });
    autoApprove = true;
    await send("/meeting-notes");
    await waitFor(() => meeting.turns.some((turn) => !turn.afterTool), "notes prompt reached the model", 180_000);
    const prompt = meeting.turns.find((turn) => !turn.afterTool);
    entry.prompt = prompt;
    const calls0 = await app.evaluate(() => globalThis.__row1366Calls);
    assert.equal(calls0.filter((call) => call.kind === "trash").length, 0, "nothing trashed before the Write");
    await access(recording);
    // The approver answers the notes Write (allow once) after the panel's key pause.
    await waitBody(/MN_DONE/u, "notes saved", 90_000);
    entry.writeApproval = approvals.filter((a) => a.phase === "1366").map((a) => a.text);
    const notesPath = join(workspace, prompt.relative);
    const savedAt = (await stat(notesPath)).mtimeMs;
    await waitFor(async () => (await app.evaluate(() => globalThis.__row1366Calls)).some((call) => call.kind === "trash"), "recording trashed", 30_000);
    const calls = await app.evaluate(() => globalThis.__row1366Calls);
    const trash = calls.find((call) => call.kind === "trash");
    entry.calls = calls;
    entry.trashAfterNotesMs = trash.at - savedAt;
    await assert.rejects(access(recording), "the recording left its folder");
    const inTrash = await access(join(realHome, ".Trash", `Weekly sync ${stamp}.wav`)).then(() => true, () => false);
    entry.inUserTrash = inTrash;
    // The transcript the real recognizer produced (from the attachment the model received).
    const raw = JSON.stringify(modelLog.slice(-6));
    entry.transcriptReached = prompt.transcriptMentionsBetaOrFriday;
    assert.ok(prompt.transcriptMentionsBetaOrFriday, "the real transcript (beta / Friday / release notes) reached the model");
    assert.ok(trash.at >= savedAt, "the Trash came after the notes were written");
    entry.checks.push(`/meeting-notes imported a ${entry.recordingBytes}-byte say recording; the bundled engine's on-device recognition produced a transcript naming the beta/Friday/release notes; the approved Write saved ${prompt.relative}; ${entry.trashAfterNotesMs} ms later the recording moved to the Trash (in ~/.Trash: ${inTrash})${raw ? "" : ""}`);
  });

  await runPhase("13", async (entry) => {
    if (g.screenRecording !== "granted" || g.accessibility !== "granted") return skip(entry, `screen ${g.screenRecording}, ax ${g.accessibility}`);
    const list = JSON.parse((await run("xcrun", ["simctl", "list", "devices", "available", "-j"])).stdout);
    const devices = Object.entries(list.devices).filter(([runtime]) => /iOS/u.test(runtime)).flatMap(([, items]) => items);
    const target = devices.find((device) => device.state === "Booted") ?? devices.find((device) => device.name.startsWith("iPhone"));
    assert.ok(target, "an iOS simulator device exists");
    entry.device = { name: target.name, wasBooted: target.state === "Booted" };
    if (target.state !== "Booted") {
      await run("xcrun", ["simctl", "boot", target.udid]);
      entry.bootedByFixture = true;
      report.bootedSimulator = target.udid;
    }
    const developer = (await run("xcode-select", ["-p"])).stdout.trim();
    const simulatorApp = (await run("mdfind", ["kMDItemCFBundleIdentifier == 'com.apple.iphonesimulator'"]).catch(() => ({ stdout: "" }))).stdout.split("\n").find(Boolean)
      || [join(developer, "Applications/Simulator.app")].find(Boolean);
    entry.simulatorApp = await access(simulatorApp).then(() => simulatorApp, () => null);
    entry.xcodeApplications = await readdir(join(developer, "../Applications")).catch(() => []);
    if (entry.simulatorApp) await run("open", ["-a", entry.simulatorApp, "--args", "-CurrentDeviceUDID", target.udid]);
    else {
      // Xcode 27 ships DeviceHub instead of Simulator.app; it shows the booted device in its window
      // (specs/ios-simulator-stream.md, "Simulator hosts").
      const deviceHub = join(developer, "../Applications/DeviceHub.app");
      entry.deviceHub = await access(deviceHub).then(() => deviceHub, () => null);
      if (entry.deviceHub) await run("open", ["-a", entry.deviceHub]);
    }
    await run("xcrun", ["simctl", "bootstatus", target.udid, "-b"], { timeout: 240_000 });
    await delay(8_000);
    await page.bringToFront();
    const toggle = page.getByTestId("side-pane-toggle").filter({ visible: true }).first();
    await toggle.click();
    const trigger = page.locator("[data-side-pane-add-tab-trigger]").filter({ visible: true }).first();
    if (!(await trigger.isVisible().catch(() => false))) {
      await page.locator('[data-side-pane-open-tab-item="find-in-files"]').first().click();
      await trigger.waitFor({ timeout: 20_000 });
    }
    await trigger.click();
    await page.locator('[data-side-pane-add-item="device-screen"]').click();
    const listEl = page.getByTestId("device-screen-list");
    await listEl.waitFor({ timeout: 20_000 });
    const item = listEl.getByRole("button").filter({ hasText: target.name });
    await waitFor(async () => (await item.count()) >= 1 && (await item.first().isEnabled()), "simulator listed", 30_000);
    await item.first().click();
    const viewer = page.getByTestId("device-screen-viewer");
    await viewer.waitFor();
    const image = page.getByTestId("device-screen-image");
    await image.waitFor({ timeout: 45_000 });
    await delay(4_000);
    entry.fallback = await page.getByTestId("device-screen-fallback").count();
    entry.viewerText = (await viewer.innerText()).replace(/\s+/gu, " ").slice(0, 300);
    await shot("13-live");
    if (entry.fallback) entry.fallbackNotice = (await page.getByTestId("device-screen-fallback").innerText()).trim();
    assert.equal(entry.fallback, 0, `live view, not the fallback: ${entry.viewerText}`);
    assert.match(entry.viewerText, /Click to tap, drag to swipe/u);
    const frames = new Set();
    const t0 = Date.now();
    while (Date.now() - t0 < 3_000) { frames.add(await image.evaluate((img) => img.src.length + ":" + img.src.slice(-48))); await delay(150); }
    entry.distinctFramesIn3s = frames.size;
    const shotPath = (name) => join(output, `13-sim-${name}.png`);
    const simShot = async (name) => { await run("xcrun", ["simctl", "io", target.udid, "screenshot", shotPath(name)]); return createHash("sha256").update(await readFile(shotPath(name))).digest("hex"); };
    const box = await image.boundingBox();
    const hBefore = await simShot("before");
    // Swipe left across the home screen (next page), then right back; then tap the middle.
    await page.mouse.move(box.x + box.width * 0.8, box.y + box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.5, { steps: 12 });
    await page.mouse.up();
    await delay(2_500);
    const hSwipe = await simShot("after-swipe");
    entry.swipeChangedScreen = hSwipe !== hBefore;
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.08);
    await delay(2_500);
    const hTap = await simShot("after-tap");
    entry.tapChangedScreen = hTap !== hSwipe;
    entry.inputErrors = await viewer.getByRole("alert").allInnerTexts().catch(() => []);
    await shot("13-after-input");
    assert.ok(entry.swipeChangedScreen, "the swipe changed the simulator screen");
    entry.checks.push(`Device screen streamed the on-screen ${target.name} live (${entry.distinctFramesIn3s} distinct frames in 3 s, no fallback); a drag swiped the device (screen changed: ${entry.swipeChangedScreen}); a click tapped it (screen changed: ${entry.tapChangedScreen})`);
  });

  report.passed = Object.values(report.phases).every((entry) => entry.status !== "failed");
} catch (error) {
  report.failure = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  await shot("fatal").catch(() => {});
  process.exitCode = 1;
} finally {
  const keep = app;
  app = undefined; // stops the approver loop
  if (keep) {
    const child = keep.process();
    void keep.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, "Electron exit", 30_000).catch(() => {
      try { process.kill(child.pid, "SIGKILL"); } catch {}
    });
  }
  await model?.close();
  if (report.bootedSimulator) await run("xcrun", ["simctl", "shutdown", report.bootedSimulator]).catch(() => {});
  await delay(2_000);
  report.terminated = {};
  for (const name of ["TextEdit", "Notes", "Simulator", "DeviceHub"]) {
    const started = (await pids(name)).filter((pid) => !(report.runningBefore?.[name] ?? []).includes(pid));
    for (const pid of started) { try { process.kill(pid, "SIGTERM"); } catch {} }
    // DeviceHub ignores SIGTERM; the fixture started it, so it may end it outright.
    if (name === "DeviceHub" && started.length) { await delay(3_000); for (const pid of started) { try { process.kill(pid, "SIGKILL"); } catch {} } }
    report.terminated[name] = started;
  }
  if (originalClipboard !== null) {
    await new Promise((resolve) => { const child = spawn("pbcopy"); child.on("close", resolve); child.stdin.end(originalClipboard); });
    report.clipboardRestored = true;
  }
  if (fixture) await cp(join(fixture.home, ".orvlet", "v2", "logs"), join(output, "app-logs"), { recursive: true }).catch(() => undefined);
  await save().catch(() => {});
  console.log(JSON.stringify(Object.fromEntries(Object.entries(report.phases).map(([id, entry]) => [id, { status: entry.status, skipped: entry.skipped, failure: entry.failure?.split("\n")[0], checks: entry.checks }])), null, 2));
  await fixture?.cleanup();
}

// Flint dogfood acceptance: a normal coding session in the real desktop app with real Flint served by the
// Orvlet Engine (never rec, no token). Disposable profile; the weights are an APFS clone of
// ~/.orvlet/models/RecursiveSI--flint-int4 placed in the profile's models folder.
// Steps (each recorded with pass/fail, first visible response latency and the app's tok/s):
//   engine -> load Flint -> add provider -> pick Flint -> explain the project -> fix the failing test
//   (edit approval accepted) -> run the test command -> follow-up using earlier context -> reasoning
//   collapsed and no tool markup in visible text -> stop mid-answer and continue.
// Run: lane.sh app dogfood -- env ORVLET_TEST_OUT_DIR=<dir> node --import tsx tests/fixtures/flint-dogfood-real-app.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { approveOnceIfAsked, desktopAppPath, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const run = promisify(execFile);
process.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const fixture = await createAcpHome(1);
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const directory = process.env.ORVLET_TEST_OUT_DIR ?? join(fixture.home, "evidence");
await mkdir(directory, { recursive: true });
const ws = fixture.workspace;
// The weights stay where they are: the owner's models folder is added as a library folder (read-only use), so the
// engine's verification stamp for the real files stays valid (a clone has new inodes and would be hashed again).
const weights = join(userInfo().homedir, ".orvlet/models");
// A tiny project with one failing test.
await writeFile(join(ws, "calc.js"), "// Small calculator helpers.\nexports.add = (a, b) => a - b;\nexports.mul = (a, b) => a * b;\n");
await writeFile(join(ws, "calc.test.js"), "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { add, mul } = require('./calc');\ntest('add', () => assert.equal(add(2, 3), 5));\ntest('mul', () => assert.equal(mul(2, 3), 6));\n");
await writeFile(join(ws, "package.json"), JSON.stringify({ name: "calc", scripts: { test: "node --test" } }));
const git = (...args) => run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: ws });
await git("init", "-q", "-b", "main");
await git("add", ".");
await git("commit", "-qm", "init");
await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({
  chromiumHardwareAcceleration: false, computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false,
  voiceInputEnabled: false, settingsSyncFirstRunPromptHandled: true, keepEngineRunning: false,
  orvletModelLibraryFolders: [{ id: "owner-models", path: weights }],
  lastWorkspaceSession: [{ kind: "local", workspacePath: ws, workspacePurpose: "project" }], recentProjects: [ws],
}));

const report = { scope: "Real Electron, disposable profile, real Flint through the Orvlet Engine; no rec, no token", build: JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8")), steps: [], errors: [], passed: false };
const save = () => writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
const MARKUP = /<tool_call>|<\/tool_call>|<function=|<\|[a-z_]+\|>|<think>|<\/think>|tool_calls\b|\[TOOL_CALL/u;
let app, page;
const step = async (name, fn) => {
  const started = Date.now();
  try { const detail = await fn(); report.steps.push({ name, pass: true, ms: Date.now() - started, ...detail }); console.log(`PASS ${name}`); }
  catch (error) { report.steps.push({ name, pass: false, ms: Date.now() - started, error: String(error?.message ?? error).slice(0, 600) }); await save(); throw error; }
  await save();
};
const bodyText = () => page.locator("main").filter({ visible: true }).first().innerText();
const shot = (name) => page.screenshot({ path: join(directory, `${name}.png`), timeout: 10_000 }).catch(() => {});
/** Sends a prompt; returns first visible response latency (ms), tok/s as shown, and the transcript. */
async function turn(prompt, { stopAfterMs, timeoutMs = 900_000 } = {}) {
  const marks = (text) => (text.match(/Completed \d|Stopped|Interrupted/gu) ?? []).length;
  const beforeText = await bodyText();
  const before = beforeText.length;
  const marksBefore = marks(beforeText);
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill(prompt);
  await composer.press("Escape");
  const sentAt = Date.now();
  await page.getByTestId("v4-composer-send").click();
  let first = null, approvals = 0, stopped = false;
  await waitFor(async () => {
    if (await approveOnceIfAsked(page).catch(() => false)) approvals += 1;
    const text = await bodyText();
    if (first === null && text.length > before + prompt.length + 20) first = Date.now() - sentAt;
    if (stopAfterMs && !stopped && first !== null && Date.now() - sentAt > first + stopAfterMs) {
      const stop = page.getByRole("button", { name: /^Stop/u }).first();
      if (await stop.count()) { await stop.click(); stopped = true; return true; }
    }
    if (/Provider rejected|Turn execution failed|context.*(too|exceed)/iu.test(text.slice(-800))) throw new Error(`The turn failed: ${text.slice(-400)}`);
    return marks(text) > marksBefore;
  }, `turn "${prompt.slice(0, 30)}"`, timeoutMs);
  const transcript = await bodyText();
  const tps = [...transcript.matchAll(/(\d+(?:\.\d+)?) tok\/s/gu)].at(-1)?.[1] ?? null;
  return { firstVisibleMs: first, tokPerSecond: tps ? Number(tps) : null, approvals, stopped, transcript };
}

try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet flint dogfood", { onApp: (a) => { app = a; } }));
  page.on("pageerror", (e) => report.errors.push(String(e.message)));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1500, 1100));
  await step("engine started, Flint listed and loaded", async () => {
    await page.getByTestId("task-settings-button").click();
    await page.getByRole("button", { name: "Local models", exact: true }).click();
    const card = page.getByTestId("orvlet-engine-card");
    await card.waitFor();
    if (await card.getByTestId("orvlet-engine-start").count()) await card.getByTestId("orvlet-engine-start").click();
    await card.getByTestId("orvlet-engine-stop").waitFor({ timeout: 120_000 });
    if (await card.getByTestId("orvlet-engine-list-models").count()) await card.getByTestId("orvlet-engine-list-models").click();
    const row = card.getByTestId("orvlet-engine-model").filter({ hasText: /RecursiveSI--flint-int4/u }).first();
    await row.waitFor({ timeout: 120_000 });
    const loadedAt = Date.now();
    await row.getByTestId("orvlet-engine-load").click();
    await page.waitForTimeout(20_000);
    report.afterLoadClick = (await card.innerText()).replace(/\s+/gu, " ").slice(0, 1500);
    await shot("01a-after-load-click");
    await row.getByText("Loaded", { exact: true }).waitFor({ timeout: 900_000 });
    await shot("01-loaded");
    return { loadMs: Date.now() - loadedAt };
  });
  await step("Orvlet Engine added as a provider with Flint", async () => {
    const card = page.getByTestId("orvlet-engine-card");
    if (await card.getByRole("button", { name: "Add as provider" }).count()) {
      await card.getByRole("button", { name: "Add as provider" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.waitFor({ timeout: 60_000 });
      const add = dialog.getByRole("button", { name: /^Add \d+ models?$/u });
      if (await add.isDisabled().catch(() => true)) await dialog.getByRole("checkbox").first().click();
      await waitFor(async () => !(await add.isDisabled()), "Add model enabled");
      await add.click();
      await dialog.waitFor({ state: "detached", timeout: 60_000 });
    }
    await card.getByRole("button", { name: "Open provider" }).first().waitFor({ timeout: 30_000 });
  });
  await step("Flint picked in the model picker", async () => {
    await page.getByRole("button", { name: "Back to workspace" }).click();
    await page.getByTestId("v4-composer-input").waitFor();
    await page.getByRole("button", { name: /fixture-model/iu }).filter({ visible: true }).first().click();
    await shot("02a-picker-open");
    await page.getByText("Orvlet Engine (on this Mac)").click();
    await shot("02b-provider-open");
    await page.getByText(/flint/i).filter({ visible: true }).last().click();
    await page.getByRole("button", { name: /flint/iu }).filter({ visible: true }).first().waitFor({ timeout: 20_000 });
    await shot("02-picked");
  });
  let explain;
  await step("explain the project (reads files)", async () => {
    explain = await turn("Explain this small project in two or three sentences. Read the files first.");
    assert.ok(explain.transcript.length > 200);
    assert.match(explain.transcript, /calc|add|mul/iu);
    await shot("03-explain");
    const { transcript: _transcript, ...rest } = explain; return rest;
  });
  await step("fix the failing test (edit approval accepted)", async () => {
    const r = await turn("The test fails. Fix the bug in calc.js with the edit tool, then run `npm test` with the shell tool and tell me whether it passes.");
    const code = await readFile(join(ws, "calc.js"), "utf8");
    assert.match(code, /a \+ b/u, "calc.js was fixed");
    await run("node", ["--test"], { cwd: ws });
    await shot("04-fix");
    assert.doesNotMatch(r.transcript, MARKUP, "no tool markup in visible text");
    const { transcript: _transcript, ...rest } = r; return rest;
  });
  await step("follow-up uses earlier context", async () => {
    const r = await turn("Which file did you just change, and what was wrong in it? One sentence.");
    assert.match(r.transcript.split("Which file did you just change")[1] ?? "", /calc/iu);
    const { transcript: _transcript, ...rest } = r; return rest;
  });
  await step("reasoning collapsed, no tool markup", async () => {
    const text = await bodyText();
    assert.doesNotMatch(text, MARKUP, "no markup in the visible transcript");
    const collapsed = await page.locator('[aria-expanded="false"]').filter({ hasText: /thought|thinking|reasoning/iu }).count();
    assert.ok(collapsed > 0, "a collapsed reasoning disclosure is present");
    await shot("05-reasoning");
    return { collapsedReasoningDisclosures: collapsed };
  });
  await step("stop mid-answer and continue", async () => {
    const first = await turn("Write a detailed 400-word explanation of how Node's test runner works.", { stopAfterMs: 4_000 });
    assert.ok(first.stopped, "the Stop control ended the turn");
    const second = await turn("Continue, briefly.");
    // The continue turn answered: its prompt is in the transcript and a reply of real text follows it. (The whole-page
    // text can shrink when earlier turns collapse, so its length is not a measure.)
    const after = second.transcript.split("Continue, briefly.").at(-1) ?? "";
    assert.ok(after.replace(/Worked for[^\n]*|Completed[^\n]*|\d+(\.\d+)? tok\/s|Summary|Activity[^\n]*/gu, "").trim().length > 20, `the continue turn produced an answer: ${after.slice(0, 200)}`);
    await shot("06-stop-continue");
    return { firstVisibleMs: first.firstVisibleMs, tokPerSecond: second.tokPerSecond };
  });
  report.passed = report.steps.every((s) => s.pass);
  await save();
  console.log("PASSED");
} catch (error) {
  report.errors.push(String(error?.stack ?? error).slice(0, 1500));
  await shot("failure");
  report.pageText = (await page?.locator("body").innerText().catch(() => ""))?.slice(0, 2500);
  await save();
  throw error;
} finally {
  if (app) await quitDesktop(app).catch(() => {});
  if (!report.passed) {
    // Keep the app's own log tails with the failure (the profile is removed next).
    const { stdout } = await run("/usr/bin/find", [fixture.home, "-name", "*.log", "-not", "-path", "*/models/*", "-size", "+0"]).catch(() => ({ stdout: "" }));
    report.logTails = {};
    for (const file of stdout.split("\n").filter(Boolean).slice(0, 8)) report.logTails[file.replace(fixture.home, "<profile>")] = (await readFile(file, "utf8").catch(() => "")).slice(-2500);
    await save();
  }
  await fixture.cleanup?.();
}

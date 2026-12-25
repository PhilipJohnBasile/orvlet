// Flint follow-up acceptance (row: Flint follows each new instruction in a long chat); derived from the dogfood fixture.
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
// A repository with housekeeping to do: merged feature branches, one unmerged branch, a stash and an untracked file.
for (const name of ["feature-a", "feature-b", "feature-c", "feature-d", "feature-e", "feature-f"]) {
  await git("checkout", "-q", "-b", name, "main");
  await writeFile(join(ws, `${name}.txt`), `${name}\n`);
  await git("add", ".");
  await git("commit", "-qm", `Add ${name}`);
  await git("checkout", "-q", "main");
  if (name !== "feature-f") await git("merge", "-q", "--no-ff", "-m", `Merge ${name}`, name);
}
// A long history so the cleanup session produces a lot of tool output.
for (let i = 1; i <= 120; i += 1) {
  await writeFile(join(ws, "history.log"), `entry ${i}\n`.repeat(i % 7 + 1), { flag: "a" });
  // A rare filesystem hiccup in a fresh temp repo ("invalid object") is retried once; the repo is otherwise the fixture's own.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await git("add", "history.log");
      await git("commit", "-qm", `Housekeeping commit ${i}: update history log with entry ${i}`);
      break;
    } catch (error) { if (attempt >= 2) throw error; }
  }
}
await writeFile(join(ws, "notes.tmp"), "scratch\n");
await writeFile(join(fixture.home, ".orvlet/v2/setting.json"), JSON.stringify({
  chromiumHardwareAcceleration: false, computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false,
  voiceInputEnabled: false, settingsSyncFirstRunPromptHandled: true, keepEngineRunning: false,
  orvletModelLibraryFolders: [{ id: "owner-models", path: weights }],
  lastWorkspaceSession: [{ kind: "local", workspacePath: ws, workspacePurpose: "project" }], recentProjects: [ws],
}));

const report = { turn2Request: null, turn3Request: null, scope: "Real Electron, disposable profile, real Flint through the Orvlet Engine; no rec, no token", build: JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8")), steps: [], errors: [], passed: false };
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
  /** The redacted body of the last model request, read through the composer's /request dialog. */
  const lastRequest = async () => {
    const composer = page.getByTestId("v4-composer-input");
    await composer.fill("/request");
    await composer.press("Enter");
    const dialog = page.getByRole("dialog");
    await dialog.waitFor({ timeout: 30_000 });
    let text = await dialog.innerText();
    await dialog.getByRole("button", { name: /Copy JSON/u }).click().catch(() => {});
    const copied = await page.evaluate(() => navigator.clipboard.readText()).catch(() => "");
    if (copied.includes("messages")) text = copied;
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached", timeout: 15_000 }).catch(() => {});
    let body = null;
    try {
      const record = JSON.parse(text);
      body = typeof record.body === "string" ? JSON.parse(record.body) : record.body ?? null;
    } catch {}
    await writeFile(join(directory, `request-${Object.keys(requests).length + 2}.json`), JSON.stringify(body, null, 2));
    return { text, body };
  };
  const summarize = (body) => {
    const messages = body?.messages ?? [];
    const plain = (c) => (typeof c === "string" ? c : JSON.stringify(c ?? ""));
    return {
      messageCount: messages.length,
      roles: messages.map((m) => m.role).join(","),
      lastRole: messages.at(-1)?.role,
      lastUser: plain(messages.filter((m) => m.role === "user").at(-1)?.content).slice(0, 300),
      lastMessagePreview: plain(messages.at(-1)?.content).slice(0, 200),
      assistantWithReasoning: messages.filter((m) => m.role === "assistant" && (m.reasoning_content || m.reasoning)).length,
      tools: (body?.tools ?? []).length,
    };
  };
  const requests = {};
  /** The visible answer text of a turn: between "Worked for ..." and the summary chrome. */
  const answerOf = (segment) => (segment.split(/Worked for [^\n]*\n+/u)[1] ?? segment).split(/\n+(?:\d+ files? changed|Summary|Activity)/u)[0].trim();
  await step("turn 1: a small git task", async () => {
    const r = await turn("Do a git cleanup report with the shell tool: run `git log --oneline` and `git log --stat -n 15`, list all branches, show which are merged into main, delete the merged feature branches, then give me a detailed cleanup report with a heading, one bullet per branch (deleted or kept, and why) and a short conclusion.");
    assert.match(r.transcript, /feature-a|feature-f|branch/iu);
    assert.ok(!(await git("branch", "--list", "feature-a")).stdout.trim(), "the merged branch was deleted");
    const { transcript: _t, ...rest } = r; return rest;
  });
  await step("turn 2: a clearly different instruction is followed", async () => {
    const r = await turn("New task, ignore the git history: create a file named HANDOFF.md in the project containing exactly the line `handoff written`, then reply with the single word HANDOFF.");
    requests.turn2 = await lastRequest();
    report.turn2Request = summarize(requests.turn2.body);
    assert.ok(report.turn2Request.tools > 0 && report.turn2Request.tools <= 8, `Flint is offered the coding-agent tool set by default (${report.turn2Request.tools} tools)`);
    const file = await readFile(join(ws, "HANDOFF.md"), "utf8").catch(() => "");
    assert.match(file, /handoff written/u, `HANDOFF.md was written (request: ${JSON.stringify(report.turn2Request)})`);
    const reply = r.transcript.split("New task, ignore the git history")[1] ?? "";
    report.turn2Reply = answerOf(reply).slice(0, 2000);
    assert.doesNotMatch(answerOf(reply), MARKUP, "no tool markup in the visible answer");
    assert.match(answerOf(reply), /HANDOFF/u, "the reply answers the new instruction");
    assert.ok(answerOf(reply).length < 400, `the reply is short, not a repeated report (${answerOf(reply).length} chars)`);
    assert.doesNotMatch(answerOf(reply), /cleanup report|merged (feature )?branches/iu, "the reply does not repeat the cleanup report");
    const { transcript: _t, ...rest } = r; return rest;
  });
  await step("turn 3: the same kind of new instruction again is followed", async () => {
    const r = await turn("Do the handoff again: overwrite HANDOFF.md so it contains exactly the line `handoff v2`, then reply with the single word UPDATED.");
    requests.turn3 = await lastRequest();
    report.turn3Request = summarize(requests.turn3.body);
    const file = await readFile(join(ws, "HANDOFF.md"), "utf8").catch(() => "");
    assert.match(file, /handoff v2/u, `HANDOFF.md was rewritten (request: ${JSON.stringify(report.turn3Request)})`);
    const reply = r.transcript.split("Do the handoff again")[1] ?? "";
    report.turn3Reply = answerOf(reply).slice(0, 2000);
    assert.match(answerOf(reply), /UPDATED/u, "the reply answers the newest instruction, not the old report");
    assert.ok(answerOf(reply).length < 400, `the reply is short, not a repeated report (${answerOf(reply).length} chars)`);
    assert.doesNotMatch(answerOf(reply), /cleanup report|merged (feature )?branches/iu, "the reply does not repeat the cleanup report");
    assert.match(report.turn3Request.lastUser, /handoff v2/u);
    const { transcript: _t, ...rest } = r; return rest;
  });
  await step("turn 4: the instruction repeated once more is followed", async () => {
    const r = await turn("Again: overwrite HANDOFF.md so it contains exactly the line `handoff v3`, then reply with the single word THIRD.");
    const file = await readFile(join(ws, "HANDOFF.md"), "utf8").catch(() => "");
    const reply = r.transcript.split("Again: overwrite HANDOFF.md")[1] ?? "";
    report.turn4Reply = answerOf(reply).slice(0, 600);
    requests.turn4 = await lastRequest();
    const tail = (requests.turn4.body?.messages ?? []).slice(-8).map((m) => ({ role: m.role, content: (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")).slice(0, 300), calls: (m.tool_calls ?? []).map((c) => `${c.function?.name}(${String(c.function?.arguments).slice(0, 200)})`) }));
    report.turn4RequestTail = tail;
    report.turn4RequestMessages = requests.turn4.body?.messages?.length;
    assert.match(file, /handoff v3/u, "HANDOFF.md was rewritten a third time");
    assert.match(answerOf(reply), /THIRD/u);
    assert.doesNotMatch(answerOf(reply), /cleanup report|merged (feature )?branches/iu);
    const { transcript: _t, ...rest } = r; return rest;
  });
  await step("turn 5: instructions sent while a turn is running are not lost", async () => {
    const composer = page.getByTestId("v4-composer-input");
    const send = async (text) => { await composer.fill(text); await composer.press("Escape"); await page.getByTestId("v4-composer-send").click(); };
    await send("Write a detailed 300-word explanation of what git rebase does.");
    await page.waitForTimeout(3000);
    await send("Actually, create a file named LATE.md containing exactly the line `late instruction`, then reply with the single word LATE.");
    await page.waitForTimeout(1500);
    await send("Also create a file named LATER.md containing exactly the line `later instruction`.");
    let approvals = 0;
    await waitFor(async () => {
      if (await approveOnceIfAsked(page).catch(() => false)) approvals += 1;
      const late = await readFile(join(ws, "LATE.md"), "utf8").catch(() => "");
      const later = await readFile(join(ws, "LATER.md"), "utf8").catch(() => "");
      return /late instruction/u.test(late) && /later instruction/u.test(later);
    }, "both late instructions were carried out", 600_000);
    const text = await bodyText();
    report.turn5Tail = text.slice(-1500);
    return { approvals };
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

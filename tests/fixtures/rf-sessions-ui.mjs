// Electron acceptance for rows 1753 (prompt presets), 1736 (session recap) and 1741 (summarize up
// to here): the source-built desktop app with its real composer, Host and stdio agent, and a
// disposable local model on 127.0.0.1. Isolated home, mock keychain. Writes receipt.json and
// screenshots into the fixture home and prints the receipt path.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");

const SUMMARY = "<summary>SUMMARYMARK: the user asked about TURNONE.</summary>";
const isCompactRequest = (body) => /Respond with TEXT ONLY/u.test(JSON.stringify(body.messages ?? []));
const lastUserText = (body) =>
  JSON.stringify((body.messages ?? []).filter((message) => message.role === "user").at(-1)?.content ?? "");
const compactRequests = [];
const model = await startFakeModel([], {
  respond: (body) => {
    if (isCompactRequest(body)) {
      compactRequests.push(body);
      return { text: [SUMMARY] };
    }
    const last = lastUserText(body);
    if (last.includes("SLOWTURN")) return { text: ["Slow work ", "finished: ", "RECAPDONE."], delayMs: 4_000 };
    for (const mark of ["TURNONE", "TURNTWO", "TURNTHREE", "TURNFOUR"]) if (last.includes(mark)) return { text: [`Answer ${mark}.`] };
    return { text: ["Done."] };
  },
  respondWithoutTools: (body) => {
    if (isCompactRequest(body)) {
      compactRequests.push(body);
      return { text: [SUMMARY] };
    }
    return undefined;
  },
});
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
const settingsPath = join(directory, ".orvlet/v2/setting.json");
await writeFile(
  settingsPath,
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);
const report = {
  directory,
  scope: "Source-built desktop app (packages/desktop/out), real composer, Host and stdio agent; disposable local model on 127.0.0.1; isolated home; --use-mock-keychain",
  checks: [],
  errors: [],
};
let app;
let page;
let pid;
const logs = [];
const kill = () => {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};
const watchdog = setTimeout(kill, 420_000);
process.once("exit", kill);
async function waitFor(read, label, tries = 300) {
  for (let i = 0; i < tries; i++) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw Error(`Timed out: ${label}`);
}
async function launch() {
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop/out/main/index.js")],
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet rf-sessions acceptance ${process.pid}`,
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 60_000,
  });
  pid = app.process().pid;
  app.process().stdout.on("data", (data) => logs.push(String(data)));
  app.process().stderr.on("data", (data) => logs.push(String(data)));
  page = await app.firstWindow();
  page.on("console", (message) => logs.push(`renderer:${message.type()}: ${message.text()}\n`));
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 60_000 });
  await waitFor(() => page.getByTestId("v4-composer-input").isEditable(), "composer editable");
  // The recap counts time on screen only while the window is focused (specs/session-recap.md).
  // An automated window may start without focus; focus it the way a click on it would.
  report.windowFocusedAtLaunch = await page.evaluate(() => document.hasFocus());
  if (!report.windowFocusedAtLaunch) {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.focus());
    await delay(500);
  }
  report.windowFocused = await page.evaluate(() => document.hasFocus());
}
const editor = () => page.getByTestId("v4-composer-input");
const editorText = async () => (await editor().innerText()).trim();
async function submit(text) {
  await editor().fill(text);
  await editor().press("Escape");
  await page.getByTestId("v4-composer-send").click();
}
async function ask(text, answer) {
  await submit(text);
  await page.getByText(answer, { exact: true }).last().waitFor({ timeout: 30_000 });
}
const presetsDialog = () => page.getByRole("dialog").filter({ hasText: "Prompt presets" });
const readSettings = async () => JSON.parse(await readFile(settingsPath, "utf8"));
const shot = (name) => page.screenshot({ path: join(directory, `${name}.png`), fullPage: true });

try {
  console.log("rf-sessions acceptance directory:", directory);
  await launch();

  // ── Row 1753: prompt presets ──
  await ask("Question TURNONE", "Answer TURNONE.");
  const taskTestId = await page.locator("[data-task-item-key]").first().getAttribute("data-testid");
  assert.ok(taskTestId, "the task is in the sidebar");
  await submit("/presets");
  await presetsDialog().waitFor();
  assert.equal(await presetsDialog().locator("[role=option]").count(), 10, "ten numbered slots");
  await presetsDialog().locator('[data-preset-slot="3"]').getByRole("button", { name: "Edit" }).click();
  await presetsDialog().getByLabel("Preset 3").fill("Run the unit tests and report PRESETMARK failures");
  await presetsDialog().getByRole("button", { name: "Save", exact: true }).click();
  await waitFor(async () => (await readSettings()).promptPresets?.[2] === "Run the unit tests and report PRESETMARK failures", "slot 3 saved to settings");
  await shot("presets-dialog");
  // Keyboard: the digit key inserts its slot.
  await presetsDialog().getByRole("listbox").focus();
  await page.keyboard.press("3");
  await waitFor(async () => !(await presetsDialog().count()), "dialog closes after inserting");
  await waitFor(async () => (await editorText()) === "Run the unit tests and report PRESETMARK failures", "slot 3 inserted from the menu");
  const turnsBeforeNumber = model.turnRequests.length;
  await editor().fill("");
  // By number: /presets 3 inserts without opening the menu and sends nothing.
  await submit("/presets 3");
  await waitFor(async () => (await editorText()) === "Run the unit tests and report PRESETMARK failures", "slot 3 inserted by number");
  assert.equal(await presetsDialog().count(), 0);
  assert.equal(model.turnRequests.length, turnsBeforeNumber, "inserting a preset sends nothing");
  await editor().fill("");
  await submit("/presets 5");
  await delay(500);
  assert.equal(await editorText(), "/presets 5", "an empty slot keeps the command");
  await editor().fill("");
  report.checks.push({ row: 1753, name: "/presets menu: ten slots, edit and save to settings, digit key inserts; /presets 3 inserts by number; empty slot refused; nothing sent" });

  // ── Row 1741: summarize up to here ──
  await ask("Question TURNTWO", "Answer TURNTWO.");
  await ask("Question TURNTHREE", "Answer TURNTHREE.");
  const actions = page.locator('[data-testid^="v4-summarize-up-to-"]');
  await waitFor(async () => (await actions.count()) >= 2, "summarize actions on the later prompts");
  // The first prompt has none: the first action belongs to the second prompt.
  await actions.first().hover();
  await actions.first().click();
  await waitFor(() => compactRequests.length > 0, "the summary request");
  const summaryInput = JSON.stringify(compactRequests[0].messages);
  assert.match(summaryInput, /TURNONE/u);
  assert.doesNotMatch(summaryInput, /TURNTWO|TURNTHREE/u, "only the first turn is summarized");
  const divider = page.getByText(/tokens \(|→ [\d,]+ tokens/u).last();
  await divider.waitFor({ timeout: 30_000 });
  const dividerText = await divider.innerText();
  await shot("summarize-up-to-divider");
  const beforeFour = model.turnRequests.length;
  await ask("Question TURNFOUR", "Answer TURNFOUR.");
  const next = JSON.stringify(model.turnRequests.slice(beforeFour).find((body) => /TURNFOUR/u.test(JSON.stringify(body.messages))).messages);
  assert.match(next, /SUMMARYMARK/u);
  for (const kept of ["TURNTWO", "Answer TURNTWO.", "TURNTHREE", "Answer TURNTHREE."]) assert.ok(next.includes(kept), `kept verbatim: ${kept}`);
  assert.doesNotMatch(next, /Question TURNONE|Answer TURNONE\./u, "the first turn was replaced by the summary");
  report.checks.push({ row: 1741, name: "Summarize up to here on the second prompt: summary request holds only turn one; next request = summary + turns two and three verbatim; divider shows the context saved", divider: dividerText });

  // ── Row 1736: session recap ──
  await submit("Question SLOWTURN");
  await waitFor(() => model.turnRequests.some((body) => lastUserText(body).includes("SLOWTURN")), "the slow turn reached the model");
  // Leave the task while it works: open a new task.
  await submit("/new");
  await waitFor(async () => (await page.locator('[data-session-id="draft"]').count()) === 1, "left the task for a new draft");
  await delay(14_000); // the slow answer streams for about 8 s
  await page.getByTestId(taskTestId).click();
  const recap = page.locator("[data-session-recap]");
  await recap.waitFor({ timeout: 30_000 });
  const recapText = await recap.innerText();
  assert.match(recapText, /While you were away/u);
  assert.match(recapText, /Latest: Slow work finished: RECAPDONE\./u);
  await shot("session-recap");
  await recap.getByRole("button", { name: "Dismiss recap" }).click();
  await waitFor(async () => !(await recap.count()), "recap dismissed");
  await submit("/recap");
  await recap.waitFor({ timeout: 10_000 });
  const onDemand = await recap.innerText();
  await recap.getByRole("button", { name: "Turn off automatic recaps" }).click();
  await waitFor(async () => (await readSettings()).sessionRecapAuto === false, "automatic recaps turned off in settings");
  report.checks.push({ row: 1736, name: "returning to a task that finished while away shows the recap; /recap on demand; Turn off writes sessionRecapAuto=false", recap: recapText, onDemand });

  // Presets persist across a restart.
  await app.close();
  kill();
  pid = undefined;
  app = undefined;
  await launch();
  await submit("/presets");
  await presetsDialog().waitFor();
  assert.match(await presetsDialog().locator('[data-preset-slot="3"]').innerText(), /PRESETMARK/u);
  await page.keyboard.press("Escape");
  report.checks.push({ row: 1753, name: "slot 3 still saved after an app restart" });
  report.modelTurns = model.turnRequests.length;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(directory, "failure.png"), fullPage: true }).catch(() => {});
  if (page) await writeFile(join(directory, "failure-body.txt"), await page.locator("body").innerText().catch(() => ""));
  process.exitCode = 1;
} finally {
  await app?.close().catch((error) => report.errors.push(String(error)));
  kill();
  await model.close();
  clearTimeout(watchdog);
  process.off("exit", kill);
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  await writeFile(join(directory, "logs.txt"), logs.join(""));
  console.log(JSON.stringify({ receipt: join(directory, "receipt.json"), checks: report.checks.length, errors: report.errors }));
}

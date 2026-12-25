// Ask Orvlet about selection → New task in the real editor (part of
// vscode-companion-automated-ui.mjs, split out for the file-size limit). Orvlet's Start Task
// confirmation is a native macOS sheet in Orvlet's window. With ORVLET_NATIVE_SHEET_PRESS
// (tests/fixtures/native-sheet-press.swift, compiled; needs Accessibility already granted to the
// runner, never requests it) its buttons are pressed by title as an assistive app would: first
// Don't Start, then Start Task. Without it the sheet is left unanswered and Main ends it after its
// time limit. Returns the number of model turns the started task used.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

export async function runAskAboutSelection(ctx) {
  const { code, page, app, model, report, answer, until, check, shot, body, carriesSelection, quickOpen, editorFocused, selectLine, chipShows, palette } = ctx;
  let askTurns = 0;
  const askNewTask = async (question) => {
    await code.bringToFront();
    await quickOpen("src/app.ts");
    await editorFocused("app.ts");
    await selectLine(2);
    await chipShows("src/app.ts:2");
    await palette("Orvlet: Ask Orvlet about selection");
    const newTaskRow = code.locator(".quick-input-list .monaco-list-row").filter({ hasText: "New task" }).first();
    await newTaskRow.waitFor();
    await newTaskRow.click();
    await until(async () => ((await code.locator(".quick-input-widget").innerText().catch(() => "")) ?? "").includes("Your question about src/app.ts"), "the question prompt");
    await code.locator(".quick-input-widget input.input").fill(question);
    await code.keyboard.press("Enter");
    const modeRow = code.locator(".quick-input-list .monaco-list-row").filter({ hasText: "Ask before changes" }).first();
    await modeRow.waitFor();
    await modeRow.click();
  };
  const notification = (pattern, label, timeout = 30_000) =>
    until(async () => {
      const text = (await code.locator(".notifications-toasts").first().innerText().catch(() => "")) ?? "";
      return pattern.test(text) ? text : false;
    }, label, timeout);
  const pressSheet = async (button) => {
    const { stdout } = await promisify(execFile)(sheetPress, [String(app.process().pid), button, "30"], { timeout: 40_000 }).catch((error) => error);
    const result = JSON.parse(String(stdout).trim().split("\n").pop() || "{}");
    assert.equal(result.pressed, true, `native sheet ${button}: ${stdout}`);
    report.sheets.push({ button, texts: result.texts, buttons: result.buttons });
    return result;
  };
  const sheetPress = process.env.ORVLET_NATIVE_SHEET_PRESS;
  report.sheets = [];
  const tasksBefore = await page.locator("[data-task-item-key]").count();
  const turnsBeforeAsk = model.turnRequests.length;
  if (sheetPress) {
    await askNewTask("Declined IDE question must not start.");
    const declined = await pressSheet("Don't Start");
    assert.ok(declined.texts.some((text) => text.includes("src/app.ts")), `the sheet names the selection: ${JSON.stringify(declined.texts)}`);
    assert.deepEqual([...declined.buttons].sort(), ["Don't Start", "Start Task"]);
    await notification(/did not start the task in Orvlet\. Nothing was started\./u, "the decline is reported in VS Code");
    await delay(1_000);
    assert.equal(model.turnRequests.length, turnsBeforeAsk, "declining starts no model turn");
    assert.equal(await page.locator("[data-task-item-key]").count(), tasksBefore, "declining creates no task");
    await check("Ask Orvlet about selection → New task → Orvlet's native Start Task sheet (naming src/app.ts); Don't Start starts nothing and VS Code reports it");

    await code.locator(".notifications-toasts .codicon-notifications-clear, .notifications-toasts .codicon-close").first().click().catch(() => undefined);
    await askNewTask("Approved IDE question with selection.");
    await pressSheet("Start Task");
    const started = await notification(/Orvlet started the task\./u, "the start is reported in VS Code", 60_000);
    await code.locator(".notifications-toasts").getByRole("button", { name: "Open in Orvlet" }).first().click();
    await until(() => model.turnRequests.length > turnsBeforeAsk, "the started task's model turn", 60_000);
    const askBody = body(turnsBeforeAsk);
    assert.match(askBody, /Approved IDE question with selection\./u);
    assert.ok(carriesSelection(askBody), "the started task carries the selection");
    await page.locator('[data-testid^="v4-row-"]').getByText(answer, { exact: true }).waitFor({ timeout: 45_000 });
    await until(async () => (await page.locator("[data-task-item-key]").count()) === tasksBefore + 1, "exactly one new task");
    askTurns = model.turnRequests.length - turnsBeforeAsk;
    report.askAccepted = { notice: started.replace(/\s+/gu, " ").trim().slice(0, 200), turns: askTurns };
    await shot(page, "orvlet-ask-started");
    await check("Start Task on the native sheet starts one task whose request carries the question and the selection; Open in Orvlet shows its answer");
  } else {
    await askNewTask("Unanswered IDE question must not start.");
    const notice = await notification(/Nothing was started/u, "the extension reports the unanswered confirmation", 75_000);
    assert.match(notice, /Nobody confirmed the task in Orvlet\. Nothing was started\./u);
    assert.equal(model.turnRequests.length, turnsBeforeAsk, "no model turn");
    assert.equal(await page.locator("[data-task-item-key]").count(), tasksBefore, "no task was created");
    await check("Ask Orvlet about selection reached Orvlet's Start Task sheet; left unanswered it timed out and nothing started");
  }
  return askTurns;
}

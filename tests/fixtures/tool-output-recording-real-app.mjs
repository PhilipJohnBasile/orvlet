// Real desktop acceptance for recording a running shell tool's output and exporting an animated WebP
// (row 1262). A scripted loopback model starts a real foreground Bash command that prints over a few
// seconds; its output streams through the real agent and Local Host to the renderer, where the user
// records it and saves a WebP. The native save panel is replaced in Main by a fixed path (the OS
// picker itself needs an attended run). A first recording is discarded while its WebP is being
// encoded: no save panel, no file. A second recording of the same running command is then saved.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./desktop-session.mjs";

const base = realpathSync(await mkdtemp(join(tmpdir(), "orvlet-recording-")));
const report = { base, checks: [], passed: false };
async function until(predicate, label, ms) {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > ms) throw new Error(`Timed out: ${label}`);
    await delay(25);
  }
}
const repo = join(base, "proj");
await mkdir(repo);
const output = join(base, "recording.webp");
const LINES = 30;
const COMMAND = `for i in $(seq 1 ${LINES}); do echo "progress line $i"; sleep 0.5; done`;
const model = await startScriptedModel((text, _body, offersTools) => {
  if (!offersTools) return undefined;
  if (text.includes(`progress line ${LINES}`)) return { text: "The count finished." };
  return { toolCall: { id: "bash-count", name: "Bash", arguments: { command: COMMAND, description: "Count slowly" } } };
});
const s = await launchDesktop({ modelPort: model.port, workspaces: [repo], name: "recording" });
const { page, app } = s;
try {
  // The OS save panel cannot be driven headlessly; Main returns a fixed disposable path instead.
  await app.evaluate(({ dialog }, filePath) => {
    globalThis.__fixtureSaveDialogCalls = 0;
    dialog.showSaveDialog = async () => {
      globalThis.__fixtureSaveDialogCalls += 1;
      return { canceled: false, filePath };
    };
  }, output);
  const saveDialogCalls = () => app.evaluate(() => globalThis.__fixtureSaveDialogCalls);
  await page.getByTestId("v4-composer-input").click();
  await page.keyboard.type("Count slowly");
  await page.keyboard.press("Enter");
  report.step = "record";
  const record = page.getByTestId("tool-output-record").first();
  // The approval card preselects "Allow (only this time)"; Confirm submits it.
  const allow = page.getByRole("button", { name: "Confirm", exact: true }).first();
  for (let i = 0; i < 120; i++) {
    if (await record.isVisible().catch(() => false)) break;
    if (await allow.isVisible().catch(() => false)) await allow.click();
    await delay(250);
  }
  await record.waitFor({ timeout: 5_000 });
  const dialog = page.getByTestId("terminal-recording-export");

  // Recording 1: Discard while the WebP is still being drawn (the discard race). Nothing may be
  // saved: no save panel, no file, and the card offers a new recording afterwards.
  report.step = "discard during encode";
  await record.click();
  await page.getByText("Stop recording").first().waitFor({ timeout: 5_000 });
  await delay(4000);
  await page.getByText("Stop recording").first().click();
  await dialog.waitFor({ timeout: 15_000 });
  await dialog.getByRole("radio", { name: /WebP/u }).click();
  await dialog.locator("select").selectOption("15");
  await dialog.getByRole("button", { name: "Save…" }).click();
  const drawing = dialog.getByRole("status");
  await until(async () => /Preparing|Drawing frame/u.test((await drawing.innerText().catch(() => "")) ?? ""), "encoding in progress", 10_000);
  report.discardClickedDuring = await drawing.innerText();
  await dialog.getByRole("button", { name: "Discard", exact: true }).click();
  await dialog.waitFor({ state: "detached", timeout: 15_000 });
  await delay(3000);
  report.saveDialogCallsAfterDiscard = await saveDialogCalls();
  assert.equal(report.saveDialogCallsAfterDiscard, 0, "a discarded export never asks where to save");
  assert.equal(existsSync(output), false, "a discarded export writes no file");
  assert.equal(await page.getByText(/^Saved to /u).count(), 0, "no saved toast after Discard");
  report.checks.push(`1262: Discard pressed while the WebP was being encoded ("${report.discardClickedDuring}") closed the sheet; no save panel was requested, no file was written and no saved toast appeared`);

  // Recording 2: record again on the same running command, then save.
  await record.waitFor({ timeout: 10_000 });
  await record.click();
  await page.getByText("Stop recording").first().waitFor({ timeout: 5_000 });
  report.checks.push("1262: while the real Bash command streamed through the Local Host, Record output started a recording of the tool card (again after the discard)");
  await delay(4500);
  await page.getByText("Stop recording").first().click();
  report.step = "export";
  await dialog.waitFor({ timeout: 15_000 });
  report.exportDescription = await dialog.innerText();
  await dialog.getByRole("radio", { name: /WebP/u }).click();
  await page.screenshot({ path: join(base, "export.png") });
  await dialog.getByRole("button", { name: "Save…" }).click();
  await dialog.waitFor({ state: "detached", timeout: 60_000 });
  const bytes = await readFile(output);
  report.outputBytes = bytes.length;
  assert.equal(bytes.subarray(0, 4).toString("latin1"), "RIFF");
  assert.equal(bytes.subarray(8, 12).toString("latin1"), "WEBP");
  const frames = (bytes.toString("latin1").match(/ANMF/gu) ?? []).length;
  report.animationFrames = frames;
  assert.ok(frames >= 2, `an animated WebP with several frames (got ${frames})`);
  report.checks.push(`1262: Stop recording opened the export sheet; WebP export wrote an animated RIFF/WEBP file with ${frames} ANMF frames through the desktop saveFile route`);
  assert.equal(await saveDialogCalls(), 1, "exactly one save panel, for the saved export");
  const done = () => model.requests.some((r) => r.offersTools && r.text.includes(`progress line ${LINES}`));
  for (let i = 0; i < 120 && !done(); i++) await delay(250);
  assert.ok(done(), "the command completed normally and its output reached the model");
  report.checks.push(`1262: recording and discarding did not disturb the command: all ${LINES} lines reached the model`);
  assert.deepEqual(s.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await page.screenshot({ path: join(base, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await s.close();
  model.close();
  await writeFile(join(base, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("RECEIPT", join(base, "receipt.json"), JSON.stringify(report, null, 1));
}
if (!report.passed) process.exitCode = 1;

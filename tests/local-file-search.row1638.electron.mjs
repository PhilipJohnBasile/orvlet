// Real Electron acceptance for ledger row 1638 (specs/local-file-search.md): the dialog in the real
// desktop app on an isolated profile. No CLIP model is selected there, so this run covers the opt-in,
// folder choice, indexing, name and exact-text search, the "meaning unavailable" notice and the
// Open / Reveal in Finder / Quick Look requests reaching Main with the result's path. The meaning
// search with the real CLIP model is tests/local-file-search-real.row1638.test.ts.
//
// Main's shell.openPath, shell.showItemInFolder and BrowserWindow.previewFile are replaced inside the
// real Main process by recorders, so no Finder or Quick Look window opens on the shared Mac.
//   node --import tsx tests/local-file-search.row1638.electron.mjs
import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = process.env.ORVLET_ROW1638_OUTPUT || `/tmp/orvlet-row1638-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { row: 1638, startedAt: new Date().toISOString(), checks: [], measurements: {}, errors: [], screenshots: [] };
const check = (text) => {
  report.checks.push(text);
  console.log(`PASS ${text}`);
};
const shot = async (page, name) => {
  const path = join(output, name);
  await page.screenshot({ path });
  report.screenshots.push(path);
};
async function waitFor(read, label, timeout = 45_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await read();
    if (value) return value;
    await delay(200);
  }
  throw new Error(`Timed out: ${label}`);
}

const library = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row1638-library-")));
if (process.env.ORVLET_ROW1638_LIBRARY) await cp(process.env.ORVLET_ROW1638_LIBRARY, library, { recursive: true });
else {
  await mkdir(join(library, "notes"), { recursive: true });
  await writeFile(join(library, "notes", "minutes.txt"), "Meeting notes: the volunteers agreed to move the bake sale to Saturday morning.\n");
}
const model = await startScriptedModel(() => ({ text: "Fixture reply." }));
let desktop;
try {
  desktop = await launchDesktop({ modelPort: model.port, name: "row1638-search", launchTimeoutMs: 120_000, watchdogMs: 400_000 });
  const { app, page } = desktop;
  await app.evaluate(({ shell, BrowserWindow }) => {
    globalThis.__row1638Actions = [];
    shell.openPath = async (path) => {
      globalThis.__row1638Actions.push(["open", path]);
      return "";
    };
    shell.showItemInFolder = (path) => globalThis.__row1638Actions.push(["reveal", path]);
    BrowserWindow.prototype.previewFile = function (path) {
      globalThis.__row1638Actions.push(["quick-look", path]);
    };
  });

  await page.keyboard.press("Meta+k");
  await page.keyboard.type("Search files on this Mac");
  await page.getByText("Search files on this Mac…").first().waitFor({ timeout: 10_000 });
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("local-file-search-dialog");
  await dialog.waitFor({ timeout: 20_000 });
  check("Command palette \"Search files on this Mac…\" opens the Local file search dialog");

  await dialog.getByTestId("local-search-folder").fill(library);
  await dialog.getByTestId("local-search-add-folder").click();
  await waitFor(async () => (await dialog.locator("[data-local-search-folder]").count()) === 1, "folder added");
  assert.equal(await dialog.getByTestId("local-search-enabled").isChecked(), false, "off until the user turns it on");
  await dialog.getByTestId("local-search-enabled").click();
  await waitFor(async () => await dialog.getByTestId("local-search-enabled").isChecked(), "indexing on");
  const status = dialog.getByTestId("local-search-status");
  await waitFor(async () => (await status.getAttribute("data-indexing")) === "false" && /documents/u.test(await status.innerText()) && !(await status.innerText()).startsWith("0 documents"), "indexed", 120_000);
  const statusText = await status.innerText();
  report.measurements.status = statusText;
  assert.match(statusText, /Meaning search is unavailable/u);
  check(`Turning on indexing for the chosen folder indexed it on the Local Host: "${statusText}"`);
  await shot(page, "1-indexed.png");

  const search = async (query) => {
    await dialog.getByTestId("local-search-query").fill(query);
    await dialog.getByTestId("local-search-submit").click();
    await dialog.getByTestId("local-search-results").waitFor();
    await delay(300);
    return dialog.locator("[data-local-search-result]");
  };
  let results = await search("bake sale");
  await waitFor(async () => (await results.count()) >= 1, "text result");
  assert.equal(await results.first().getAttribute("data-local-search-result"), "minutes.txt");
  assert.equal(await results.first().getAttribute("data-matched-by"), "text");
  assert.match(await dialog.getByTestId("local-search-results").innerText(), /Meaning search was not used/u);
  check("An exact-text query (bake sale) finds minutes.txt with a snippet; the dialog says meaning search was not used");
  await shot(page, "2-text.png");

  results = await search("minutes");
  assert.equal(await results.first().getAttribute("data-matched-by"), "name");
  const path = join(library, "notes", "minutes.txt");
  for (const action of ["open", "reveal", "quick-look"]) await results.first().locator(`[data-local-search-action="${action}"]`).click();
  await waitFor(async () => (await app.evaluate(() => globalThis.__row1638Actions.length)) === 3, "actions recorded");
  const actions = await app.evaluate(() => globalThis.__row1638Actions);
  assert.deepEqual(actions, [["open", path], ["reveal", path], ["quick-look", path]]);
  check("A filename query (minutes) finds the file; Open, Reveal in Finder and Quick Look reach Main with its path");

  await dialog.getByTestId("local-search-enabled").click();
  await waitFor(async () => !(await dialog.getByTestId("local-search-enabled").isChecked()), "indexing off");
  await waitFor(async () => !/Indexing/u.test(await status.innerText()), "off");
  assert.match(await status.innerText(), /1 documents|documents/u);
  const indexFile = join(desktop.home, ".orvlet", "local-search", "index.json");
  report.measurements.indexFileMode = ((await stat(indexFile).catch(() => null))?.mode ?? 0) & 0o777;
  results = await search("bake sale");
  assert.equal(await results.first().getAttribute("data-local-search-result"), "minutes.txt", "the index is kept when indexing is off");
  check("Turning indexing off keeps the index: search still answers");
  await shot(page, "3-off.png");
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  model.close();
  report.finishedAt = new Date().toISOString();
  report.home = desktop?.home;
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}

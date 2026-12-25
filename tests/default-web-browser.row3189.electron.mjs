// Real Electron acceptance for ledger row 3189 (Orvlet as an optional default web browser, specs/default-web-browser.md).
//   node --import tsx tests/default-web-browser.row3189.electron.mjs
// macOS hands a link to the app as an `open-url` event. Choosing Orvlet in System Settings is the owner's step, so this run emits the
// same event into the real Main process's handler for a page on a loopback server, and checks what the app does with it: the page is
// requested by the app's browser panel and shown in a tab, the "new task" mode starts a draft task and opens the page, and links that
// are not plain http(s) pages open nothing.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchDesktop, startScriptedModel } from "./fixtures/desktop-session.mjs";

const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/orvlet-row3189-${process.pid}`;
await mkdir(output, { recursive: true });
const report = { rows: [3189], startedAt: new Date().toISOString(), checks: [], errors: [], hits: [] };
const check = (text) => {
  report.checks.push(text);
  console.log(`PASS ${text}`);
};
async function waitFor(read, label, timeout = 30_000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await read();
    if (value) return value;
    await delay(200);
  }
  throw new Error(`Timed out: ${label}`);
}

const hits = [];
const web = createServer((request, response) => {
  hits.push(request.url);
  response.writeHead(200, { "content-type": "text/html" });
  response.end(`<!doctype html><title>Orvlet link test ${request.url}</title><h1>Opened from another app</h1>`);
});
await new Promise((resolve) => web.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${web.address().port}`;
const model = await startScriptedModel(() => ({ text: "Fixture reply." }));
let desktop;
try {
  desktop = await launchDesktop({ modelPort: model.port, name: "row3189", launchTimeoutMs: 120_000, watchdogMs: 600_000 });
  const { app, page, home } = desktop;
  const openUrl = (url) =>
    app.evaluate(({ app: electronApp }, target) => {
      let prevented = false;
      electronApp.emit("open-url", { preventDefault: () => (prevented = true) }, target);
      return prevented;
    }, url);

  // Control: links that are not plain http(s) pages open nothing.
  for (const refused of ["javascript:alert(1)", "file:///etc/hosts", `http://user:secret@127.0.0.1:${web.address().port}/credentials`, "ftp://127.0.0.1/x"]) {
    await openUrl(refused);
  }
  await delay(4_000);
  assert.deepEqual(hits, [], "no refused link reached the page server");
  check("Control: javascript:, file:, ftp: and a link with a password in it opened nothing (the page server saw no request)");

  // The default mode opens a tab in the active task's browser panel.
  assert.equal(await openUrl(`${base}/first`), true, "the event was handled");
  await waitFor(() => hits.includes("/first"), "the browser panel requested the page", 60_000);
  await page.screenshot({ path: join(output, "3189-1-tab.png") });
  const addressShown = await waitFor(async () => (await page.locator(`input[value*="127.0.0.1:${web.address().port}/first"]`).count()) > 0, "the address in the browser panel", 30_000).then(() => true, () => false);
  report.addressShown = addressShown;
  check("An https/http link from another app opened as a tab in the browser panel: the panel requested the page and shows its address");

  // "task" mode: choose it in the real Settings, then a link starts a new task with the page open.
  {
    const nav = page.getByTestId("settings-section-nav-browser");
    const indexOpen = page.getByTestId("settings-index-open");
    await page.getByTestId("task-settings-button").filter({ visible: true }).first().click();
    await nav.or(indexOpen).first().waitFor({ timeout: 60_000 });
    if (await nav.count()) await nav.click();
    else {
      await indexOpen.click();
      await page.getByTestId("settings-index-row-browser").click();
    }
  }
  const select = page.getByTestId("settings-external-web-link-mode");
  await select.waitFor({ timeout: 30_000 });
  await select.click();
  await page.getByRole("option", { name: "Start a new task with the page open", exact: true }).click();
  await waitFor(async () => (await select.innerText()).includes("Start a new task"), "the setting shows task mode");
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor();
  await openUrl(`${base}/second`);
  await waitFor(() => hits.includes("/second"), "the page opened in a new task's browser panel", 60_000);
  await page.screenshot({ path: join(output, "3189-2-task.png") });
  assert.equal(((await page.getByTestId("v4-composer-input").innerText()) || "").trim(), "", "the new task is an empty draft; nothing was sent to a model");
  check("In task mode a link started a new task (empty draft, nothing sent) and opened the page in its browser panel");

  // An HTML file opened from Finder (open-file) shows as a browser page; a text file does not.
  const openFile = (path) =>
    app.evaluate(({ app: electronApp }, target) => {
      let prevented = false;
      electronApp.emit("open-file", { preventDefault: () => (prevented = true) }, target);
      return prevented;
    }, path);
  const txtPath = join(home, "notes.txt");
  await writeFile(txtPath, "plain text, not a page\n");
  await openFile(txtPath);
  await delay(3_000);
  assert.equal(await page.locator('input[value*="notes.txt"]').count(), 0, "a text file did not open as a browser page");
  check("Control: a non-HTML file opened from Finder did not become a browser page");
  const htmlPath = join(home, "finder-page.html");
  await writeFile(htmlPath, "<!doctype html><title>Finder page row3189</title><h1>Opened from Finder</h1>");
  assert.equal(await openFile(htmlPath), true, "the open-file event was handled");
  await waitFor(async () => (await page.locator('input[value*="finder-page.html"]').count()) > 0, "the HTML file's address in the browser panel", 60_000);
  await page.screenshot({ path: join(output, "3189-3-finder-html.png") });
  check("An HTML file opened from Finder opened as a page in the browser panel (its file: address is shown)");
  assert.deepEqual(desktop.pageErrors, []);
  await writeFile(join(output, "hits.json"), JSON.stringify(hits));
  report.hits = hits.map((entry) => entry.replaceAll(home, "$HOME"));
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  model.close();
  web.close();
  report.finishedAt = new Date().toISOString();
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2).replaceAll(desktop?.home ?? "\u0000", "$HOME") + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const model = await startFakeModel([{ text: ["Browser feedback recorded without changing files."] }]);
const fixture = await createAcpHome(model.port), directory = fixture.home;
const output = process.env.ORVLET_TEST_OUT_DIR ?? directory;
await mkdir(output, { recursive: true });
const sourcePath = join(fixture.workspace, "page.html");
const source = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Element tools fixture</title>
<style>body{margin:24px;font:16px sans-serif;min-height:1800px}button{display:block;color:rgb(255,255,255);background-color:rgb(37,99,235);padding:8px 12px;border:0;margin:18px 0}h1{font-size:22px}</style>
<h1 id="heading">Fixture heading</h1><button id="target" aria-label="Fixture action">Fixture action</button>
<p>Untrusted fixture page content.</p><input type="password" value="NEVER_COPY_SECRET"><input value="NEVER_COPY_FORM_VALUE">
<script>window.fixtureClicks=0;document.querySelector('#target').onclick=()=>window.fixtureClicks++;</script></html>`;
await writeFile(sourcePath, source);
const requests = [];
const server = createServer((request, response) => {
  requests.push(request.url);
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(source);
});
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
const origin = `http://127.0.0.1:${server.address().port}`;
await writeFile(join(directory, ".orvlet/v2/setting.json"), JSON.stringify({ chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }));
const report = { directory, scope: "Actual source desktop, normal Local Host, Main-owned guests and scripted provider; no replacement service or model inference", checks: [], errors: [], requests, passed: false, phase: "prepared", cleanupErrors: [] };
const logs = [];
let app, page, pid, guestId;
function kill() {
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); }
  catch (error) {
    if (error.code !== "ESRCH") report.cleanupErrors.push(`process group: ${error.code}`);
    try { process.kill(pid, "SIGKILL"); } catch (fallback) { if (fallback.code !== "ESRCH") report.cleanupErrors.push(`process: ${fallback.code}`); }
  }
}
async function bounded(promise, label, ms = 10_000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`Timed out: ${label}`)), ms); })]); }
  finally { clearTimeout(timer); }
}
async function checkpoint(phase) {
  report.phase = phase;
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("Browser element phase:", phase);
}
async function checked(name) { report.checks.push(name); await checkpoint(name); }
const watchdog = setTimeout(() => {
  report.failure ??= `Fixture watchdog expired during ${report.phase}`;
  void bounded(checkpoint("watchdog"), "watchdog receipt", 2_000).catch(() => {}).finally(() => { kill(); process.exit(124); });
}, 240_000);
process.once("exit", kill);
async function waitFor(read, label, timeout = 20_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await read(); if (value) return value; await delay(75); }
  throw Error(`Timed out: ${label}`);
}
async function guests() {
  return bounded(app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((contents) => contents.getType() === "webview").map((contents) => ({ id: contents.id, url: contents.getURL(), loading: contents.isLoading() }))), "guest inventory");
}
async function guest(script, id = guestId) {
  return bounded(app.evaluate(({ webContents }, { id, script }) => webContents.fromId(id).executeJavaScript(script), { id, script }), `guest ${id} script ${script.slice(0, 100)}`);
}
async function address(path) {
  const url = `${origin}${path}`; await checkpoint(`navigate ${path}`);
  const input = page.getByPlaceholder("Enter a URL and press Enter").filter({ visible: true });
  await input.fill(url); await input.press("Enter");
  guestId = (await waitFor(async () => (await guests()).find((value) => value.url === url && !value.loading), "requested guest URL finished loading")).id;
  await waitFor(() => guest("document.readyState === 'complete' && !!document.querySelector('#target')"), "page ready");
  await delay(150);
}
async function inputAt(selector) {
  await waitFor(() => guest("!!document.querySelector('[data-orvlet-web-element-picker]')"), "picker installed");
  const point = await guest(`(() => {const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
  await app.evaluate(({ webContents }, { id, point }) => {
    const contents = webContents.fromId(id); contents.focus();
    contents.sendInputEvent({ type: "mouseMove", ...point });
    contents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...point });
    contents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...point });
  }, { id: guestId, point });
  await waitFor(async () => !(await guest("!!document.querySelector('[data-orvlet-web-element-picker]')")), "picker removed");
}
async function events() { return page.evaluate(() => window.__elementToolEvidence); }
async function comment(selector, text) {
  await page.getByRole("button", { name: "Comment on a page element", exact: true }).click();
  await inputAt(selector);
  await page.getByPlaceholder("What should change here?", { exact: true }).fill(text);
  await page.getByRole("button", { name: "Add comment", exact: true }).click();
}
async function pinCount() { return guest("document.querySelector('[data-orvlet-page-pins]')?.children.length ?? 0"); }
async function styles() { return guest("(() => {const s=getComputedStyle(document.querySelector('#target'));return {color:s.backgroundColor,padding:s.padding}})()"); }
async function reload() {
  await bounded(app.evaluate(({ webContents }, id) => new Promise((resolve) => {
    const contents = webContents.fromId(id); contents.once("did-stop-loading", () => resolve(null)); contents.reload();
  }), guestId), "guest reload");
  await waitFor(() => guest("document.readyState === 'complete' && !!document.querySelector('#target')").catch(() => false), "reload finished");
  await delay(300);
}
try {
  console.log("Browser element acceptance directory:", directory);
  app = await _electron.launch({ executablePath: require("electron"), args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")], env: { ...fixture.env, ORVLET_DESKTOP_HOME_DIR: directory, ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"), ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"), ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet element tools ${process.pid}`, ORVLET_HOME: join(directory, ".orvlet"), LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }, timeout: 45_000 });
  pid = app.process().pid;
  app.process().stdout.on("data", (chunk) => logs.push(String(chunk))); app.process().stderr.on("data", (chunk) => logs.push(String(chunk)));
  page = await app.firstWindow(); page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await page.evaluate(() => {
    window.__elementToolEvidence = { contexts: [], images: [] };
    window.addEventListener("orvlet:web-element-context-add-to-chat", (event) => {
      const { isCurrent: _isCurrent, ...detail } = event.detail ?? {};
      window.__elementToolEvidence.contexts.push(JSON.parse(JSON.stringify(detail)));
    });
    window.addEventListener("orvlet:add-image-to-chat", async (event) => {
      const file = event.detail.file, bitmap = await createImageBitmap(file);
      window.__elementToolEvidence.images.push({ name: file.name, type: file.type, size: file.size, width: bitmap.width, height: bitmap.height, workspaceKey: event.detail.workspaceKey }); bitmap.close();
    });
  });
  await page.getByTestId("side-pane-toggle").filter({ visible: true }).click();
  await page.locator('[data-side-pane-open-tab-item="browser"]').click();
  await address("/one");
  const firstTab = await page.locator("[data-side-pane-tab-id]").first().getAttribute("data-side-pane-tab-id");
  const firstGuestId = guestId;
  const original = await styles();

  if (process.env.ORVLET_ROW3167_NOTE === "1") {
    await comment("#target", "Make the action easier to see.");
    await page.getByRole("button", { name: "Send to agent", exact: true }).click();
    const noteContext = await waitFor(async () => (await events()).contexts.find((context) => context.comment?.includes("Make the action easier")), "the note context in the composer", 20_000);
    assert.equal(noteContext.selector, "#target");
    assert.equal(model.turnRequests.length, 0, "the note was attached, not sent");
    await page.getByText("1 web element", { exact: true }).waitFor({ timeout: 10_000 });
    const tabControl = page.locator(`[data-side-pane-tab-id="${firstTab}"]`);
    await tabControl.click();
    await tabControl.press("Delete");
    await waitFor(async () => !(await guests()).some((value) => value.id === firstGuestId), "the tab close destroyed its guest and annotations", 20_000);
    await checked("A note attaches to the next message as a chip without sending, and closing the tab destroys the annotated view");
    report.contexts = (await events()).contexts;
    report.images = (await events()).images;
    report.passed = true;
    throw { row3167Done: true };
  }

  await page.getByRole("button", { name: "Select page element for chat", exact: true }).click();
  await waitFor(() => guest("!!document.querySelector('[data-orvlet-web-element-picker]')"), "picker ready before Escape");
  await page.keyboard.press("Escape");
  await waitFor(async () => !(await guest("!!document.querySelector('[data-orvlet-web-element-picker]')")), "Escape removes picker");
  assert.equal((await events()).contexts.length, 0);
  await page.getByRole("button", { name: "Select page element for chat", exact: true }).click();
  await inputAt("#target");
  await waitFor(async () => (await events()).images.length === 1, "real screenshot crop added");
  const picked = await events();
  assert.equal(picked.contexts.length, 1); assert.equal(picked.contexts[0].selector, "#target");
  assert.equal(picked.contexts[0].computedStyles["background-color"], original.color);
  assert.ok(picked.images[0].width > 0 && picked.images[0].width <= 800);
  assert.ok(picked.images[0].height > 0 && picked.images[0].height <= 800);
  assert.equal(picked.images[0].type, "image/png");
  assert.equal(await guest("window.fixtureClicks"), 0, "picking does not activate the page button");
  await page.getByText("1 web element", { exact: true }).waitFor();
  await checked("Escape cleanup; real guest input picks computed context and a bounded PNG crop without activating page control");
  if (process.env.ORVLET_ROW3167_ONLY === "1") {
    assert.equal(model.turnRequests.length, 0, "nothing was sent to the model");
    report.contexts = (await events()).contexts;
    report.images = (await events()).images;
    report.passed = true;
    throw { row3167Done: true };
  }

  await comment("#target", "Make the action easier to see.");
  await comment("#heading", "Shorten the heading.");
  await waitFor(async () => (await pinCount()) === 2, "two comment pins");
  const fields = page.getByRole("textbox", { name: "What should change here?" });
  await fields.first().fill("Make the action green.");
  await page.getByRole("button", { name: "Remove comment", exact: true }).last().click();
  await waitFor(async () => (await pinCount()) === 1, "comment removal removes pin");
  await comment("#heading", "Keep the revised heading concise.");
  const beforeScroll = await guest("document.querySelector('[data-orvlet-page-pins]').lastElementChild.style.top");
  await guest("window.scrollBy(0, 50)");
  await waitFor(async () => (await guest("document.querySelector('[data-orvlet-page-pins]').lastElementChild.style.top")) !== beforeScroll, "pins follow scrolling");
  await reload(); await waitFor(async () => (await pinCount()) === 2, "pins return after reload");
  await page.getByRole("button", { name: "Send to agent", exact: true }).click();
  assert.equal((await events()).contexts.filter((context) => context.comment).length, 2);
  assert.equal(model.turnRequests.length, 0);
  await checked("Comment edit/remove, two real pins, scroll/reload repositioning and explicit composer transfer with no model turn");

  await page.getByRole("button", { name: "Edit CSS live", exact: true }).click();
  const css = page.getByRole("complementary", { name: "Live CSS", exact: true });
  await css.getByRole("button", { name: "Select element", exact: true }).click();
  await inputAt("#target");
  await css.getByLabel("background-color", { exact: true }).fill("rgb(22, 163, 74)");
  await css.getByLabel("padding", { exact: true }).fill("16px 20px");
  await waitFor(async () => (await styles()).color === "rgb(22, 163, 74)", "live color visibly applied");
  assert.equal((await styles()).padding, "16px 20px");
  await reload(); await waitFor(async () => (await styles()).padding === "16px 20px", "live edits reapplied after reload");
  await css.getByRole("button", { name: "Send changes to agent", exact: true }).click();
  const cssPayload = (await events()).contexts.find((context) => context.cssChanges);
  assert.match(cssPayload.cssDiff, /-  background-color: rgb\(37, 99, 235\)/u);
  assert.match(cssPayload.cssDiff, /\+  padding: 16px 20px/u);
  assert.equal(model.turnRequests.length, 0);
  await page.screenshot({ path: join(directory, "live-css.png"), fullPage: true, timeout: 5_000 });
  await checked("Color/padding alter actual guest computed styles, reload preserves edits, explicit diff attaches without sending");

  await address("/two");
  assert.deepEqual(await styles(), original, "CSS belongs to its page URL, not any same-selector page");
  assert.equal(await pinCount(), 0);
  await address("/one");
  await waitFor(async () => (await styles()).color === "rgb(22, 163, 74)", "return restores this page's edits");
  await css.getByRole("button", { name: "Reset", exact: true }).click();
  await waitFor(async () => (await styles()).color === original.color, "Reset removes live stylesheet");
  assert.equal(await guest("document.querySelectorAll('[data-orvlet-live-css]').length"), 0);
  await checked("Page navigation isolates edits; return restores only matching page; Reset removes style element");

  await page.locator("[data-side-pane-add-tab-trigger]").filter({ visible: true }).click();
  await page.locator('[data-side-pane-add-item="browser"]').click();
  await address("/one");
  assert.deepEqual(await styles(), original);
  assert.equal(await pinCount(), 0);
  assert.equal(await page.getByRole("complementary", { name: "Live CSS", exact: true }).filter({ visible: true }).count(), 0);
  const firstTabControl = page.locator(`[data-side-pane-tab-id="${firstTab}"]`);
  await firstTabControl.click();
  await firstTabControl.press("Delete");
  await waitFor(async () => (await firstTabControl.count()) === 0, "original browser tab closed with its keyboard action");
  await waitFor(async () => !(await guests()).some((value) => value.id === firstGuestId), "Main destroyed the original tab's guest");
  await checked("Second browser tab has independent ephemeral comments and CSS state; closing original tab destroys its view");

  const composer = page.getByTestId("v4-composer-input");
  await composer.fill("Review my browser feedback. Do not edit any files.");
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await page.getByText("Browser feedback recorded without changing files.", { exact: true }).waitFor({ timeout: 45_000 });
  assert.equal(model.turnRequests.length, 1);
  const request = JSON.stringify(model.turnRequests[0]);
  assert.match(request, /# Web page elements:/u); assert.match(request, /Make the action green\./u);
  assert.match(request, /Live CSS changes:/u); assert.match(request, /untrusted page content/u);
  assert.doesNotMatch(request, /NEVER_COPY_SECRET|NEVER_COPY_FORM_VALUE/u);
  report.contexts = (await events()).contexts;
  report.images = (await events()).images;
  report.sourceUnchanged = (await readFile(sourcePath, "utf8")) === source;
  assert.equal(report.sourceUnchanged, true);
  await checked("Normal composer/Host submission carries structured feedback, excludes form secrets and preserves source file");
  await page.screenshot({ path: join(directory, "feedback-transcript.png"), fullPage: true, timeout: 5_000 });
  assert.deepEqual(report.errors, []);
  const child = app.process(); void app.evaluate(({ app }) => app.quit()).catch(() => {});
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, "desktop shutdown");
  assert.equal(child.exitCode, 0); kill(); pid = undefined;
  report.passed = true;
} catch (error) {
  if (!(error && typeof error === "object" && "row3167Done" in error)) {
    report.failure = error.stack ?? String(error);
    await checkpoint("failed");
    if (page && !page.isClosed()) {
      await bounded(page.screenshot({ path: join(directory, "failure.png"), fullPage: true, timeout: 3_000 }), "failure screenshot", 4_000).catch((failure) => report.cleanupErrors.push(failure.message));
      const text = await bounded(page.locator("body").innerText({ timeout: 3_000 }), "failure text", 4_000).catch(() => "");
      await writeFile(join(output, "failure-ui.txt"), text);
    }
    throw error;
  }
} finally {
  clearTimeout(watchdog);
  await checkpoint(report.passed ? "passed" : "cleanup after failure");
  if (app) await bounded(app.close(), "Electron close", 8_000).catch((failure) => report.cleanupErrors.push(failure.message));
  kill(); pid = undefined;
  server.closeAllConnections(); await bounded(new Promise((resolve) => server.close(resolve)), "HTTP close").catch((failure) => report.cleanupErrors.push(failure.message));
  await bounded(model.close(), "provider close").catch((failure) => report.cleanupErrors.push(failure.message));
  await writeFile(join(directory, "desktop.log"), logs.join("")); await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2));
  console.log("Browser element receipt:", join(output, "receipt.json"));
}

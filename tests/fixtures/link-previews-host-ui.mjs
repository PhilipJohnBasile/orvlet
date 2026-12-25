import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const publicUrl = "https://www.python.org/";
const privateRequests = [];
const privateSite = createServer((request, response) => { privateRequests.push(request.url); response.end("Private fixture must never be requested"); });
await new Promise((resolve, reject) => { privateSite.once("error", reject); privateSite.listen(0, "127.0.0.1", resolve); });
const privateUrl = `http://127.0.0.1:${privateSite.address().port}/private`;
const answer = `Preview acceptance links: [Official Python website](${publicUrl}) and [Private address refused](${privateUrl}). Inline code \`https://code-only.example/\` gets no preview.`;
const model = await startFakeModel([{ text: [answer] }]);
const fixture = await createAcpHome(model.port), directory = fixture.home;
const settingsPath = join(directory, ".orvlet/v2/setting.json");
await writeFile(settingsPath, JSON.stringify({ chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }));
const report = { directory, publicUrl, scope: "Actual source desktop, normal Local Host settings/transcript and production Main fetcher. Genuine public Python.org HTTPS metadata/image; passive request observation only, no DNS/address/TLS override. Scripted conversation provider, no model-quality claim.", checks: [], errors: [], cleanupErrors: [], processes: [], previewRequests: [], privateRequests, passed: false, phase: "prepared" };
const logs = [];
let app, page, follower, pid, sessionId;
function kill() {
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch (error) {
    if (error.code !== "ESRCH") report.cleanupErrors.push(`process group: ${error.code}`);
    try { process.kill(pid, "SIGKILL"); } catch (fallback) { if (fallback.code !== "ESRCH") report.cleanupErrors.push(`process: ${fallback.code}`); }
  }
}
async function bounded(promise, label, ms = 10_000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`Timed out: ${label}`)), ms); })]); }
  finally { clearTimeout(timer); }
}
async function checkpoint(phase) { report.phase = phase; await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2)); console.log("Link preview phase:", phase); }
async function checked(name) { report.checks.push(name); await checkpoint(name); }
async function until(read, label, timeout = 25_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await read(); if (value) return value; await delay(75); }
  throw Error(`Timed out: ${label}`);
}
const watchdog = setTimeout(() => {
  report.failure ??= `Watchdog expired during ${report.phase}`;
  void bounded(checkpoint("watchdog"), "watchdog receipt", 2_000).catch(() => {}).finally(() => { kill(); process.exit(124); });
}, 240_000);
process.once("exit", kill);
const cards = (window = page) => window.getByTestId("link-preview-cards");
async function observeRequests() {
  await app.evaluate(async () => {
    const { channel } = process.getBuiltinModule("diagnostics_channel");
    globalThis.__previewRequests = [];
    channel("http.client.request.start").subscribe(({ request }) => {
      if (request.getHeader("user-agent") !== "Orvlet link preview") return;
      globalThis.__previewRequests.push({ host: request.getHeader("host"), path: request.path, method: request.method, cookie: Boolean(request.getHeader("cookie")), referer: Boolean(request.getHeader("referer")), authorization: Boolean(request.getHeader("authorization")) });
    });
  });
}
async function requests() { return bounded(app.evaluate(() => globalThis.__previewRequests ?? []), "preview request observation"); }
async function launch() {
  app = await _electron.launch({ executablePath: require("electron"), args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")], env: { ...fixture.env, ORVLET_DESKTOP_HOME_DIR: directory, ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"), ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"), ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet link previews ${process.pid}`, ORVLET_HOME: join(directory, ".orvlet"), LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }, timeout: 45_000 });
  pid = app.process().pid; report.processes.push(pid);
  app.process().stdout.on("data", (value) => logs.push(String(value))); app.process().stderr.on("data", (value) => logs.push(String(value)));
  await observeRequests(); page = await app.firstWindow(); page.setDefaultTimeout(20_000); page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
}
async function settings() {
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Privacy & network", exact: true }).click();
  await page.getByRole("heading", { name: "Link previews", exact: true }).waitFor();
}
async function workspace() { await page.getByTestId("settings-back-button").click(); await page.getByTestId("v4-composer-input").waitFor(); }
async function mode(label, value) {
  const tab = page.getByRole("tab", { name: label, exact: true }); await tab.click();
  await until(async () => (await tab.getAttribute("aria-selected")) === "true", "mode acknowledged");
  await until(async () => JSON.parse(await readFile(settingsPath, "utf8")).linkPreviewMode === value, "mode persisted");
}
async function domains(value) {
  const input = page.getByRole("textbox", { name: "Allowed domains", exact: true });
  await input.fill(value); await input.press("Enter");
  await until(async () => JSON.parse(await readFile(settingsPath, "utf8")).linkPreviewAllowedDomains.join(", ") === value, "domains persisted");
}
async function imageEvidence(window = page) {
  await cards(window).getByText("Welcome to Python.org", { exact: true }).waitFor({ timeout: 20_000 });
  await cards(window).getByText("The official home of the Python Programming Language", { exact: true }).waitFor();
  const image = cards(window).locator("img");
  await until(() => image.evaluate((element) => element.complete && element.naturalWidth > 0), "actual raster image decoded");
  const result = await image.evaluate((element) => ({ srcPrefix: element.src.slice(0, 32), bytes: element.src.length, width: element.naturalWidth, height: element.naturalHeight, referrerPolicy: element.referrerPolicy }));
  assert.match(result.srcPrefix, /^data:image\/(png|jpeg|gif|webp);base64,/u); assert.equal(result.referrerPolicy, "no-referrer");
  assert.equal(await cards(window).locator("button").count(), 1); assert.equal(privateRequests.length, 0);
  return result;
}
async function quit() {
  report.previewRequests.push(...await requests());
  const child = app.process(); void app.evaluate(({ app }) => app.quit()).catch(() => {});
  await until(() => child.exitCode !== null || child.signalCode !== null, "app exit"); assert.equal(child.exitCode, 0);
  pid = undefined; app = undefined;
}
try {
  console.log("Link preview acceptance directory:", directory); await launch();
  await page.getByTestId("v4-composer-input").fill("Show the prepared public preview links for this fixture.");
  await page.getByTestId("v4-composer-input").press("Escape"); await page.getByTestId("v4-composer-send").click();
  const answerRow = page.locator('[data-testid^="v4-row-"]').filter({ hasText: "Preview acceptance links:" }).first();
  await answerRow.waitFor({ timeout: 45_000 });
  await until(async () => (await answerRow.innerText()).includes("gets no preview."), "complete rendered assistant answer");
  assert.match(await answerRow.innerText(), /Official Python website/u); assert.equal(model.turnRequests.length, 1);
  sessionId = await page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") }).getAttribute("data-session-id"); assert.ok(sessionId);
  await delay(600); assert.equal(await cards().count(), 0); assert.deepEqual(await requests(), []); assert.deepEqual(privateRequests, []);
  await checked("Finished assistant links remain plain with default-off; no Main preview GET and no local-site request");
  await settings(); await page.getByText("A preview loads the page from the site, which learns that the link was viewed. Nothing is loaded while previews are off.", { exact: true }).waitFor();
  await mode("Allowed domains", "allowedDomains"); await domains("python.org, 127.0.0.1"); await workspace();
  report.image = await imageEvidence();
  let observed = await requests(); assert.ok(observed.length >= 2, "passive observer captured actual page and image GET");
  assert.ok(observed.every((request) => request.method === "GET" && request.host === "www.python.org" && !request.cookie && !request.referer && !request.authorization));
  await page.screenshot({ path: join(directory, "public-preview.png"), fullPage: true, timeout: 5_000 });
  await checked("Explicit allowlist yields genuine public title, description and decoded data image through normal Main; private literal is refused without a connection");

  const opened = app.waitForEvent("window");
  await app.evaluate(({ Menu }) => { const all = []; const visit = (menu) => { for (const item of menu.items) { all.push(item); if (item.submenu) visit(item.submenu); } }; visit(Menu.getApplicationMenu()); const item = all.find((entry) => /^New Window$/iu.test(entry.label)); if (!item) throw Error("New Window unavailable"); item.click(); });
  follower = await opened; follower.setDefaultTimeout(20_000); follower.on("pageerror", (error) => report.errors.push(error.message));
  await follower.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  model.script.push({ text: [answer] });
  await follower.getByTestId("v4-composer-input").fill("Show the same prepared public preview links in this independent task.");
  await follower.getByTestId("v4-composer-input").press("Escape"); await follower.getByTestId("v4-composer-send").click();
  const followerAnswer = follower.locator('[data-testid^="v4-row-"]').filter({ hasText: "Preview acceptance links:" }).first();
  await followerAnswer.waitFor({ timeout: 45_000 });
  await until(async () => (await followerAnswer.innerText()).includes("gets no preview."), "second independent task completed");
  assert.equal(model.turnRequests.length, 2);
  await imageEvidence(follower); assert.equal((await requests()).length, observed.length, "second Host uses the shared Main cache");
  await settings(); await mode("Off", "off"); await workspace();
  await cards().waitFor({ state: "hidden" }); await cards(follower).waitFor({ state: "hidden" });
  await delay(300); assert.equal((await requests()).length, observed.length);
  await checked("Second independent task in its own Local Host uses Main cache; Off removes both already-open cards and starts no more GETs");
  await settings(); await mode("Allowed domains", "allowedDomains"); await workspace();
  await imageEvidence(); await imageEvidence(follower);
  assert.equal((await requests()).length, observed.length + 2, "off cleared Main cache; both Hosts share exactly one new page/image pair");
  await checked("Re-enable fetches one fresh page/image pair for both Hosts, with no renderer lifetime cache or duplicate-policy cancellation");

  await cards(follower).getByRole("button").click();
  await until(async () => app.evaluate(({ webContents }, url) => webContents.getAllWebContents().some((contents) => contents.getType() === "webview" && contents.getURL() === url), publicUrl), "card uses normal in-app browser URL route");
  await checked("Clicking the card opens the real Main-owned embedded browser at the public URL");
  await follower.close(); follower = undefined; await quit();
  await launch(); await page.locator(`[data-task-item-key*="${sessionId}"]`).first().click();
  await imageEvidence(); await settings();
  assert.equal(await page.getByRole("tab", { name: "Allowed domains", exact: true }).getAttribute("aria-selected"), "true");
  assert.equal(await page.getByRole("textbox", { name: "Allowed domains", exact: true }).inputValue(), "python.org, 127.0.0.1");
  await mode("Off", "off"); await workspace(); await cards().waitFor({ state: "hidden" });
  assert.equal(model.turnRequests.length, 2); assert.deepEqual(report.errors, []); assert.deepEqual(privateRequests, []);
  await checked("Restart preserves task history and explicit policy, fetches a usable public preview, and permits revocation without another model turn");
  await quit(); report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error); await checkpoint("failed");
  if (app) report.previewRequests.push(...await requests().catch(() => []));
  if (page && !page.isClosed()) {
    await bounded(page.screenshot({ path: join(directory, "failure.png"), fullPage: true, timeout: 3_000 }), "failure screenshot", 4_000).catch((error) => report.cleanupErrors.push(error.message));
    await writeFile(join(directory, "failure-ui.txt"), await bounded(page.locator("body").innerText({ timeout: 3_000 }), "failure text", 4_000).catch(() => ""));
  }
  if (follower && !follower.isClosed()) {
    await bounded(follower.screenshot({ path: join(directory, "failure-follower.png"), fullPage: true, timeout: 3_000 }), "follower failure screenshot", 4_000).catch((error) => report.cleanupErrors.push(error.message));
    await writeFile(join(directory, "failure-follower-ui.txt"), await bounded(follower.locator("body").innerText({ timeout: 3_000 }), "follower failure text", 4_000).catch(() => ""));
  }
  throw error;
} finally {
  clearTimeout(watchdog);
  if (app) await bounded(app.close(), "Electron close", 8_000).catch((error) => report.cleanupErrors.push(error.message));
  kill(); pid = undefined; privateSite.closeAllConnections();
  await bounded(new Promise((resolve) => privateSite.close(resolve)), "private site close").catch((error) => report.cleanupErrors.push(error.message));
  await bounded(model.close(), "provider close").catch((error) => report.cleanupErrors.push(error.message));
  await writeFile(join(directory, "desktop.log"), logs.join("")); await checkpoint(report.passed ? "passed" : "failed cleanup");
  console.log("Link preview receipt:", join(directory, "receipt.json"));
}

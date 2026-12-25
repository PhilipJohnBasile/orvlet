// Real source-desktop acceptance for the browser pane rows of specs/browser-pane-refresh-2026-10.md:
// 1800 (address bar history + search fallback + Settings history), 1897 (Keep cookies menu item),
// 1820 (Auto-verify menu item), 1906 (page prompt suggestions for the page in the pane), 1829
// (activity timeline: opt-in, included site, review). One Electron run, isolated home and profile,
// mock keychain, loopback pages only. Run (after `pnpm --filter @orvlet/desktop build:no-runtime-assets`):
//   node --import tsx tests/fixtures/browser-pane-refresh-ui.mjs <receipt.json>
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
const receiptPath = process.argv[2];
const model = await startFakeModel([{ text: ["ok"] }]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
const page_ = (title) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><body><h1>${title}</h1><p>Fixture page.</p></body></html>`;
const server = createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(page_(request.url.startsWith("/two") ? "Two page" : "One page"));
});
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
const origin = `http://127.0.0.1:${server.address().port}`;
const userData = join(directory, "electron-profile");
await writeFile(join(directory, ".orvlet/v2/setting.json"), JSON.stringify({ chromiumHardwareAcceleration: false, computerUseEnabled: false, settingsSyncFirstRunPromptHandled: true, lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }));
const report = { directory, origin, checks: [], errors: [], passed: false, phase: "prepared" };
let app, page, pid;
function kill() {
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}
process.once("exit", kill);
const watchdog = setTimeout(() => { report.failure = `watchdog during ${report.phase}`; void save().finally(() => { kill(); process.exit(124); }); }, 420_000);
async function save() { if (receiptPath) { await mkdir(join(receiptPath, ".."), { recursive: true }); await writeFile(receiptPath, JSON.stringify(report, null, 2)); } }
async function phase(name) { report.phase = name; console.log("phase:", name); await save(); }
async function checked(name) { report.checks.push(name); await phase(name); }
async function waitFor(read, label, timeout = 25_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await read(); if (value) return value; await delay(100); }
  throw Error(`Timed out: ${label}`);
}
const guests = () => app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((c) => c.getType() === "webview").map((c) => ({ id: c.id, url: c.getURL(), loading: c.isLoading() })));
const addressInput = () => page.getByTestId("browser-address-input").filter({ visible: true });
async function go(path) {
  const url = `${origin}${path}`;
  const input = addressInput();
  await input.fill(url);
  await input.press("Enter");
  await waitFor(async () => (await guests()).some((g) => g.url === url && !g.loading), `guest at ${url}`);
  await delay(300);
}
const history = () => page.evaluate(() => window.orvlet.browserHistory.list());
async function openMenu() {
  await page.keyboard.press("Escape");
  await delay(300);
  await page.getByTestId("browser-more-button").filter({ visible: true }).click();
  await page.getByTestId("browser-menu-keep-cookies").waitFor();
}
async function openSettings(section) {
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId(`settings-section-nav-${section}`).click();
}
async function closeSettings() {
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor();
}

try {
  await phase("launch");
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: {
      ...fixture.env,
      ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1",
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: userData,
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet browser pane ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      ORVLET_LOCAL_RUNTIME_DETECTION: "off",
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8",
    },
    timeout: 240_000,
  });
  pid = app.process().pid;
  page = await app.firstWindow();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 90_000 });
  await page.getByTestId("side-pane-toggle").filter({ visible: true }).click();
  await page.locator('[data-side-pane-open-tab-item="browser"]').click();

  // ── Row 1800: search fallback, history, suggestions ──
  await phase("row 1800");
  const input = addressInput();
  await input.fill("how to cook rice");
  await input.press("Enter");
  await waitFor(async () => (await input.inputValue()) === "https://duckduckgo.com/?q=how%20to%20cook%20rice", "text that is not an address runs a web search");
  assert.equal(await page.getByTestId("browser-address-input").filter({ visible: true }).count(), 1);
  await checked("1800: text with no match ('how to cook rice') ran a web search URL instead of an invalid-address error");
  await go("/one");
  await go("/two");
  const entries = await waitFor(async () => { const list = await history(); return list.length >= 2 ? list : null; }, "history recorded");
  assert.ok(entries.some((e) => e.url === `${origin}/one` && e.title === "One page"));
  assert.ok(entries.some((e) => e.url === `${origin}/two` && e.title === "Two page"));
  assert.ok(!entries.some((e) => e.url.includes("duckduckgo")), "the search page was never visited, so it is not in history");
  await checked("1800: pages visited in the user's own tab were recorded with titles (no query, no search page)");
  await input.fill("127");
  await page.getByTestId("browser-address-suggestions").waitFor();
  const suggestionText = await page.getByTestId("browser-address-suggestions").innerText();
  assert.match(suggestionText, /One page/u); assert.match(suggestionText, /Two page/u);
  await page.getByTestId("browser-address-suggestions").getByText("One page", { exact: true }).click();
  await waitFor(async () => (await guests()).some((g) => g.url === `${origin}/one` && !g.loading), "choosing a suggestion opens that page");
  await checked("1800: typing '127' suggested both pages from the browser's own history; choosing 'One page' opened it");
  await input.fill("zzz-no-such-page");
  await delay(400);
  assert.equal(await page.getByTestId("browser-address-suggestions").count(), 0, `suggestions for unmatched text: ${await page.getByTestId("browser-address-suggestions").allInnerTexts()} / value ${await input.inputValue()}`);
  await input.fill(`${origin}/one`);

  // ── Rows 1897 and 1820: pane menu ──
  await phase("rows 1897 and 1820");
  await openMenu();
  assert.equal(await page.getByTestId("browser-menu-keep-cookies").getAttribute("aria-checked"), "true");
  assert.equal(await page.getByTestId("browser-menu-auto-verify").getAttribute("aria-checked"), "true");
  await page.getByTestId("browser-menu-keep-cookies").click();
  await waitFor(async () => JSON.parse(await readFile(join(userData, "browser-cookie-policy.json"), "utf8")).keepCookies === false, "Keep cookies off is saved");
  await checked("1897: the pane menu shows Keep cookies on by default; turning it off wrote keepCookies:false to the app data");
  await openMenu();
  assert.equal(await page.getByTestId("browser-menu-keep-cookies").getAttribute("aria-checked"), "false");
  await page.getByTestId("browser-menu-keep-cookies").click();
  await waitFor(async () => JSON.parse(await readFile(join(userData, "browser-cookie-policy.json"), "utf8")).keepCookies === true, "Keep cookies on again");
  await openMenu();
  await page.getByTestId("browser-menu-auto-verify").click();
  await openMenu();
  await waitFor(async () => (await page.getByTestId("browser-menu-auto-verify").getAttribute("aria-checked")) === "false", "auto-verify off after the toggle");
  await page.keyboard.press("Escape");
  await checked("1820: the pane menu shows Auto-verify changes on by default and the toggle turns it off for the project");

  // ── Row 1906: suggestions for the page in the pane ──
  await phase("row 1906");
  await go("/one");
  await page.getByTestId("project-prompt-suggestions").waitFor({ timeout: 30_000 });
  const chips = await page.getByTestId("project-prompt-suggestions").innerText();
  assert.match(chips, /Check this page for console errors and failed requests/u);
  assert.match(await page.getByTestId("web-page-prompt-tip").innerText(), /Pick an element or leave a comment/u);
  const composerBefore = await page.getByTestId("v4-composer-input").innerText();
  assert.equal(composerBefore.includes("console errors"), false, "a suggestion is never put in the composer by itself");
  await page.getByTestId("project-prompt-suggestions").getByText("Check this page for console errors and failed requests").click();
  await waitFor(async () => (await page.getByTestId("v4-composer-input").innerText()).includes("Check this page for console errors"), "choosing a chip fills the composer");
  assert.equal(model.turnRequests.length, 0, "nothing was sent");
  await checked("1906: with a local dev page in the pane the empty composer led with page prompts and a tip; choosing one filled the composer and sent nothing");

  // ── Settings: history group (1800) ──
  await phase("settings history");
  await openSettings("browser");
  await page.getByTestId("settings-browser-history").waitFor();
  await page.getByTestId("settings-browser-history").scrollIntoViewIfNeeded();
  await waitFor(async () => (await page.getByTestId("settings-browser-history-list").locator("li").count()) >= 2, "history rows");
  await page.getByTestId("settings-browser-history-search").fill("two");
  await waitFor(async () => (await page.getByTestId("settings-browser-history-list").locator("li").count()) === 1, "search narrows");
  await page.getByTestId("settings-browser-history-search").fill("");
  await page.getByTestId("settings-browser-history-clear-all").click();
  await waitFor(async () => (await history()).length === 0, "Clear all empties the history");
  await checked("1800: Settings → Browser → History lists, searches and clears the pages (All time)");
  await closeSettings();

  // ── Row 1829: activity timeline ──
  await phase("row 1829");
  await openSettings("computerUse");
  await page.getByTestId("settings-activity-timeline").waitFor();
  await page.getByTestId("settings-activity-timeline").scrollIntoViewIfNeeded();
  assert.match(await page.getByTestId("settings-activity-status").innerText(), /Off\. Nothing is recorded/u);
  assert.equal(await page.getByTestId("settings-activity-enabled").getAttribute("aria-checked"), "false");
  await page.getByTestId("settings-activity-enabled").click();
  const sites = page.getByTestId("settings-activity-sites").locator("input");
  await sites.fill("127.0.0.1");
  await sites.press("Enter");
  await waitFor(async () => /Recording/u.test(await page.getByTestId("settings-activity-status").innerText()), "recording once a site is included");
  await closeSettings();
  await go("/two");
  await go("/one");
  const pageTwo = await waitFor(async () => (await app.evaluate(() => 1)) && (await page.evaluate(() => window.orvlet.activityTimeline.view({ text: "two" }))).events.find((e) => e.title === "Two page"), "the visit to an included site is on the timeline with its page title");
  assert.equal(pageTwo.source, "127.0.0.1");
  assert.equal(pageTwo.title, "Two page");
  assert.equal(pageTwo.url, `${origin}/two`);
  await openSettings("computerUse");
  await page.getByTestId("settings-activity-timeline").scrollIntoViewIfNeeded();
  await waitFor(async () => (await page.getByTestId("settings-activity-events").locator("li").count()) >= 2, "timeline rows");
  assert.match(await page.getByTestId("settings-activity-memories").innerText(), /Visited 127\.0\.0\.1 \d+ times?/u);
  await page.getByTestId("settings-activity-search").fill("two");
  await waitFor(async () => (await page.getByTestId("settings-activity-events").locator("li").count()) === 1, "search narrows the timeline");
  await page.getByTestId("settings-activity-search").fill("");
  await page.getByTestId("settings-activity-pause").click();
  await waitFor(async () => /Paused/u.test(await page.getByTestId("settings-activity-status").innerText()), "pause");
  const eventsBeforePause = (await page.evaluate(() => window.orvlet.activityTimeline.view({}))).events.length;
  await closeSettings();
  await go("/two?again=1");
  assert.equal((await page.evaluate(() => window.orvlet.activityTimeline.view({}))).events.length, eventsBeforePause, "paused records nothing");
  await openSettings("computerUse");
  await page.getByTestId("settings-activity-timeline").scrollIntoViewIfNeeded();
  await page.getByTestId("settings-activity-delete-all").click();
  await waitFor(async () => (await page.evaluate(() => window.orvlet.activityTimeline.view({}))).events.length === 0, "Delete everything empties the timeline");
  const saved = JSON.parse(await readFile(join(userData, "activity-timeline.json"), "utf8"));
  assert.equal(saved.events.length, 0);
  assert.equal(saved.policy.paused, true);
  await checked("1829: off by default; turning it on and including 127.0.0.1 recorded pages of that site only; memories and search work; Pause stops recording; Delete everything empties the saved file");
  await closeSettings();
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  await save();
  if (page && !page.isClosed()) await page.screenshot({ path: join(directory, "failure.png"), fullPage: true, timeout: 4000 }).catch(() => {});
  throw error;
} finally {
  clearTimeout(watchdog);
  await save();
  if (app) await app.close().catch(() => {});
  kill(); pid = undefined;
  server.closeAllConnections?.(); server.close();
  await model.close().catch(() => {});
}

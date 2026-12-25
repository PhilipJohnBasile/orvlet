// Actual source app and Main-owned browser guests. No replacement UI, store or platform service.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const model = await startFakeModel([]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
const requests = [];
const server = createServer((request, response) => {
  requests.push(request.url);
  const title =
    request.url === "/final"
      ? "Final preview"
      : request.url === "/two"
        ? "Second preview"
        : "First preview";
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(
    `<!doctype html><html lang="en"><title>${title}</title><body><h1>${title}</h1><p>Disposable local browser acceptance.</p></body></html>`,
  );
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const origin = `http://127.0.0.1:${server.address().port}`;
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
    ],
    recentProjects: [fixture.workspace],
  }),
);
const report = {
  directory,
  scope: "Source-built desktop UI with real Main-owned browser guests and local HTTP fixtures",
  checks: [],
  errors: [],
};
let app, page, pid;
const logs = [];
const kill = () => {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};
const watchdog = setTimeout(kill, 150_000);
process.once("exit", kill);
async function waitFor(read, label) {
  const started = Date.now();
  while (Date.now() - started < 20_000) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}`);
}
async function guests() {
  return app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((contents) => contents.getType() === "webview")
      .map((contents) => ({ id: contents.id, url: contents.getURL(), title: contents.getTitle() })),
  );
}
async function tabIds() {
  return page
    .locator("[data-side-pane-tab-id]")
    .evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-side-pane-tab-id")),
    );
}
async function address(url) {
  const input = page.getByPlaceholder("Enter a URL and press Enter").filter({ visible: true });
  await input.fill(url);
  await input.press("Enter");
  return waitFor(
    async () => (await guests()).find((guest) => guest.url === url),
    `browser navigated to ${url}`,
  );
}
async function closeTab(id) {
  await page.locator(`[data-side-pane-tab-id="${id}"]`).click();
  await page.locator(`[data-side-pane-tab-close="${id}"]`).click();
  await waitFor(async () => !(await tabIds()).includes(id), "closed preview tab");
}
try {
  console.log("Preview tab acceptance directory:", directory);
  app = await _electron.launch({
    executablePath: require("electron"),
    args: [
      "--use-mock-keychain",
      "--disable-gpu",
      join(root, "packages/desktop/out/main/index.js"),
    ],
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet preview acceptance ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 45_000,
  });
  pid = app.process().pid;
  app.process().stdout.on("data", (data) => logs.push(String(data)));
  app.process().stderr.on("data", (data) => logs.push(String(data)));
  page = await app.firstWindow();
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 45_000 });
  await page.getByTestId("side-pane-toggle").filter({ visible: true }).click();
  await page.locator('[data-side-pane-open-tab-item="browser"]').click();
  await address(`${origin}/one`);
  const firstId = (await tabIds())[0];
  await address(`${origin}/final`);
  const firstGuest = await waitFor(
    async () =>
      (await guests()).find(
        (guest) => guest.url === `${origin}/final` && guest.title === "Final preview",
      ),
    "final page before close",
  );
  await page.locator("[data-side-pane-add-tab-trigger]").filter({ visible: true }).click();
  await page.locator('[data-side-pane-add-item="browser"]').click();
  const secondGuest = await address(`${origin}/two`);
  const secondId = (await tabIds()).find((id) => id !== firstId);
  assert.notEqual(firstGuest.id, secondGuest.id);
  assert.equal((await tabIds()).length, 2);
  report.checks.push({ name: "multiple distinct browser previews", guests: await guests() });
  await closeTab(firstId);
  await waitFor(
    async () => !(await guests()).some((guest) => guest.id === firstGuest.id),
    "Main destroyed first guest",
  );
  await page.getByRole("button", { name: "Search tabs", exact: true }).click();
  await page.getByRole("option", { name: /Final preview/ }).click();
  const restored = await waitFor(
    async () =>
      (await guests()).find(
        (guest) => guest.url === `${origin}/final` && guest.title === "Final preview",
      ),
    "reopened final URL",
  );
  assert.notEqual(restored.id, firstGuest.id);
  const restoredId = (await tabIds()).find((id) => id !== secondId);
  assert.notEqual(restoredId, firstId);
  assert.equal(restored.title, "Final preview");
  await page.screenshot({ path: join(directory, "reopened-final-url.png"), fullPage: true });
  report.checks.push({
    name: "overview restores final URL with new tab and actual guest IDs",
    firstId,
    restoredId,
    firstGuest,
    restored,
  });
  await closeTab(secondId);
  await closeTab(restoredId);
  await waitFor(async () => (await guests()).length === 0, "all preview guests destroyed");
  await page.getByTestId("side-pane-toggle").filter({ visible: true }).click();
  await page.getByTestId("side-pane-reopen-last-closed-tab").waitFor();
  await waitFor(
    () =>
      page.getByTestId("side-pane-reopen-last-closed-tab").evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 100 && rect.right < window.innerWidth - 8;
      }),
    "empty launcher entrance animation settled",
  );
  await page.screenshot({ path: join(directory, "empty-launcher.png"), fullPage: true });
  await page.getByTestId("side-pane-reopen-last-closed-tab").click();
  const final = await waitFor(
    async () =>
      (await guests()).find(
        (guest) => guest.url === `${origin}/final` && guest.title === "Final preview",
      ),
    "empty launcher restores final preview",
  );
  assert.notEqual(final.id, restored.id);
  assert.equal((await tabIds()).length, 1);
  const rendered = await app.evaluate(
    ({ webContents }, id) => webContents.fromId(id).executeJavaScript("document.body.innerText"),
    final.id,
  );
  assert.match(rendered, /Final preview/);
  report.checks.push({
    name: "last closed preview reachable from empty launcher",
    final,
    rendered,
  });
  await page.screenshot({ path: join(directory, "empty-launcher-reopened.png"), fullPage: true });
  assert.equal(model.turnRequests.length, 0, "opening previews never dispatches a model turn");
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  await page?.screenshot({ path: join(directory, "failure.png"), fullPage: true }).catch(() => {});
  if (page)
    await writeFile(
      join(directory, "failure-body.txt"),
      await page
        .locator("body")
        .innerText()
        .catch(() => ""),
    );
  process.exitCode = 1;
} finally {
  report.finalGuests = await guests().catch(() => []);
  await app?.close().catch((error) => report.errors.push(String(error)));
  kill();
  await model.close();
  await new Promise((resolve) => server.close(resolve));
  clearTimeout(watchdog);
  process.off("exit", kill);
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify({ ...report, requests }, null, 2),
  );
  await writeFile(join(directory, "logs.txt"), logs.join(""));
  console.log("Receipt:", join(directory, "receipt.json"));
  console.log(JSON.stringify({ checks: report.checks.length, errors: report.errors }, null, 2));
}

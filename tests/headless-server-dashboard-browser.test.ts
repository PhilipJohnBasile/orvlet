// Run with: pnpm exec tsx --test tests/headless-server-dashboard-browser.test.ts
// Uses the real CLI bundle, a real headless Chromium page, and an isolated scripted local model.
// The dashboard stays on the serve origin and only sends an explicitly selected runtime approval.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, chromium, type Browser, type BrowserContext, type ElectronApplication, type Page } from "playwright-core";
import test, { after, before } from "node:test";
import {
  api,
  cliBundleAvailable,
  createTestHome,
  runCli,
  startFakeModel,
  startServe,
  waitFor,
  type FakeModel,
  type RunningServe,
  type TestHome,
} from "./support/headlessServer.ts";

const chromeExecutable = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// ORVLET_DASHBOARD_BROWSER=electron runs the page in the repository's own Electron Chromium (a fresh
// in-memory session), so no installed browser or browser profile is touched.
const useElectron = process.env.ORVLET_DASHBOARD_BROWSER === "electron";
const require = createRequire(join(process.cwd(), "packages/desktop/package.json"));
const skip = !cliBundleAvailable || (!useElectron && !existsSync(chromeExecutable));

let model: FakeModel | undefined;
let home: TestHome | undefined;
let serve: RunningServe | undefined;
let browser: Browser | undefined;
let electronApp: ElectronApplication | undefined;
let electronDir: string | undefined;

before(async () => {
  if (skip) return;
  // The runtime also sends a tool-offering "memory extraction" request after a turn. It runs concurrently with
  // the dashboard follow-up and used to shift the scripted follow-up answer off the queue (the follow-up then got
  // the default reply, about 1 run in 3). Answer it by content so the script only serves dashboard turns.
  model = await startFakeModel([], {
    respond: (body) => {
      const last = (body.messages as Array<{ role: string; content: unknown }> | undefined)?.at(-1);
      return JSON.stringify(last?.content ?? "").includes("memory extraction subagent") ? { text: ["No memory changes."] } : undefined;
    },
  });
  home = await createTestHome(model.port, "orvlet-dashboard-browser-");
  serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  if (useElectron) {
    electronDir = await mkdtemp(join(tmpdir(), "orvlet-dashboard-electron-"));
    await writeFile(join(electronDir, "main.cjs"), [
      "const { app, BrowserWindow } = require('electron');",
      `app.setPath('userData', ${JSON.stringify(join(electronDir, "profile"))});`,
      "app.on('window-all-closed', () => {});",
      "app.whenReady().then(() => new BrowserWindow({ show: false, webPreferences: { partition: 'dashboard-test' } }).loadURL('about:blank'));",
    ].join("\n"));
    electronApp = await electron.launch({
      executablePath: require("electron") as unknown as string,
      args: ["--use-mock-keychain", "--disable-gpu", join(electronDir, "main.cjs")],
    });
  } else {
    browser = await chromium.launch({ headless: true, executablePath: chromeExecutable });
  }
});

after(async () => {
  await browser?.close();
  await electronApp?.close();
  if (electronDir) await rm(electronDir, { recursive: true, force: true });
  await serve?.stop();
  await model?.close();
  await home?.cleanup();
});

/** A fresh context and page in the chosen browser. */
async function openPage(): Promise<{ context: BrowserContext; page: Page; close: () => Promise<void> }> {
  if (electronApp) {
    const page = await electronApp.firstWindow();
    return { context: electronApp.context(), page, close: async () => {} };
  }
  const context = await browser!.newContext();
  return { context, page: await context.newPage(), close: () => context.close() };
}

test("the real dashboard starts, approves and continues a run without leaving its local origin", { skip, timeout: 240_000 }, async () => {
  assert.ok(model && home && serve && (browser || electronApp));
  const activeModel = model;
  const activeHome = home;
  const activeServe = serve;

  const target = join(activeHome.workspace, "dashboard-approved.txt");
  const injectedMarkup = '<img src=x onerror="window.__orvletDashboardInjected=true">';
  activeModel.script.push(
    { toolCall: { id: "dashboard-write", name: "Write", arguments: { file_path: target, content: "approved in Chromium\n" } } },
    { text: [`Write finished. ${injectedMarkup}`] },
  );

  const device = await runCli(["serve", "devices", "add", "--name", "browser-acceptance", "--role", "start"], {
    env: activeHome.env,
    cwd: activeHome.workspace,
  });
  assert.equal(device.code, 0, device.stderr);
  const token = device.stdout.trim().split("\n").at(-1)!;
  assert.match(token, /^orvs1\./u);

  const opened = await openPage();
  const context = opened.context;
  const externalAttempts: string[] = [];
  const requests: string[] = [];
  await context.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin !== new URL(activeServe.url).origin) {
      externalAttempts.push(requestUrl.origin);
      await route.abort();
      return;
    }
    await route.continue();
  });
  const page = opened.page;
  page.on("request", (request) => requests.push(request.url()));
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  try {
    const response = await page.goto(`${activeServe.url}/`);
    assert.equal(response?.status(), 200);
    assert.match(response?.headers()["content-security-policy"] ?? "", /^default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'/u);

    await page.locator("#token").fill(token);
    await page.getByRole("button", { name: "Connect" }).click();
    await page.waitForFunction(() => document.querySelector("#app")?.hasAttribute("hidden") === false, undefined, { timeout: 10_000 });

    await page.locator("#cwd").fill(activeHome.workspace);
    await page.locator("#prompt").fill("Write one file after approval");
    await page.locator("#start").click();
    try {
      await page.waitForFunction(() => Boolean(document.querySelector("#approvals button")), undefined, { timeout: 90_000 });
    } catch (error) {
      const runs = await api(activeServe, token, "GET", "/v1/runs").catch((failure: unknown) => ({ body: String(failure) }));
      throw new Error(`${error instanceof Error ? error.message : String(error)}; dashboard status=${await page.locator("#status").textContent()}; log=${(await page.locator("#log").textContent())?.slice(0, 1500)}; runs=${JSON.stringify(runs.body).slice(0, 1500)}; model turns=${activeModel.turnRequests.length}; scripted responses left=${activeModel.script.length}`);
    }
    assert.equal(existsSync(target), false, "the tool has not run before browser approval");

    const approvalButton = page.getByRole("button", { name: /^allow once$/iu });
    assert.equal(await approvalButton.count(), 1, "the dashboard shows the runtime's one-time approval option");
    await approvalButton.click();
    await waitFor(async () => (await readFile(target, "utf8").catch(() => "")) === "approved in Chromium\n" || undefined, 90_000, "approved file write");
    await page.waitForFunction(() => document.querySelector("#log")?.textContent?.includes("Write finished.") === true, undefined, { timeout: 90_000 });

    const runId = await page.evaluate(() => {
      const match = document.querySelector("#run-title")?.textContent?.match(/^Run (.+)$/u);
      return match?.[1] ?? null;
    });
    assert.ok(runId, "the dashboard opened the new run");
    await waitFor(async () => {
      const current = await api(activeServe, token, "GET", `/v1/runs/${runId}`);
      return current.body.run.status === "idle" ? true : undefined;
    }, 30_000, "run returned to idle before the follow-up");
    activeModel.script.push({ text: ["Dashboard follow-up received."] });
    const browserStorage = await page.evaluate(() => ({
      token: sessionStorage.getItem("orvlet-token"),
      grants: JSON.parse(sessionStorage.getItem("orvlet-grants") || "{}") as Record<string, string>,
      localToken: localStorage.getItem("orvlet-token"),
      localGrants: localStorage.getItem("orvlet-grants"),
    }));
    assert.equal(browserStorage.token, token, "the device token is scoped to this tab's session storage");
    assert.ok(browserStorage.grants[runId], "the per-run grant is kept in this tab's session storage");
    assert.equal(browserStorage.localToken, null);
    assert.equal(browserStorage.localGrants, null);

    const renderedLog = await page.locator("#log").textContent();
    assert.ok(renderedLog?.includes(injectedMarkup), "model markup is displayed as literal text");
    assert.equal(await page.locator("#log img").count(), 0, "model output does not create DOM elements");
    assert.equal(await page.evaluate(() => (window as Window & { __orvletDashboardInjected?: boolean }).__orvletDashboardInjected ?? false), false);

    await page.locator("#message").fill("Please continue");
    await page.locator("#send").click();
    try {
      await waitFor(async () => {
        const response = await api(activeServe, token, "GET", `/v1/runs/${runId}/events`);
        return (response.body.events as Array<{ type: string; data: Record<string, unknown> }>).some(
          (event) => event.type === "user_message" && event.data.text === "Please continue",
        )
          ? true
          : undefined;
      }, 30_000, "dashboard follow-up admission");
    } catch (error) {
      const statusText = await page.locator("#status").textContent();
      const runState = await api(activeServe, token, "GET", `/v1/runs/${runId}`);
      throw new Error(`${error instanceof Error ? error.message : String(error)}; dashboard status=${statusText}; run=${JSON.stringify(runState.body.run)}; model turns=${activeModel.turnRequests.length}`);
    }
    try {
      await page.waitForFunction(() => document.querySelector("#log")?.textContent?.includes("Dashboard follow-up received.") === true, undefined, { timeout: 30_000 });
    } catch (error) {
      const [runState, eventState] = await Promise.all([
        api(activeServe, token, "GET", `/v1/runs/${runId}`),
        api(activeServe, token, "GET", `/v1/runs/${runId}/events`),
      ]);
      const eventSummary = (eventState.body.events as Array<{ seq: number; type: string; data: Record<string, unknown> }>).map((event) => ({
        seq: event.seq,
        type: event.type,
        ...(event.type === "user_message" ? { text: event.data.text } : {}),
        ...(event.type === "turn_end" ? { stopReason: event.data.stopReason } : {}),
        ...(event.type === "error" ? { message: event.data.message } : {}),
      }));
      throw new Error(`${error instanceof Error ? error.message : String(error)}; dashboard status=${await page.locator("#status").textContent()}; run=${JSON.stringify(runState.body.run)}; events=${JSON.stringify(eventSummary)}; model turns=${activeModel.turnRequests.length}; scripted responses left=${activeModel.script.length}`);
    }

    assert.deepEqual(externalAttempts, [], "the page did not attempt requests outside the server origin");
    assert.ok(requests.length >= 6, "the browser loaded assets and used the dashboard API");
    assert.ok(requests.every((url) => new URL(url).origin === new URL(activeServe.url).origin));
    assert.deepEqual(pageErrors, [], "the interactive dashboard completed without browser errors");
  } finally {
    await opened.close();
  }
});

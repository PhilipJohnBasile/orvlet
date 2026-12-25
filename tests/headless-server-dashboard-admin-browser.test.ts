// Run with: pnpm exec tsx --test tests/headless-server-dashboard-admin-browser.test.ts
// Real built CLI bundle, real sidecar process, real headless Chromium against the dashboard's Server panel
// (specs/headless-server.md, "Web dashboard"). No model turn is needed: the run only has to exist.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import test, { after, before } from "node:test";
import { api, cliBundleAvailable, createTestHome, ownerToken, runCli, startFakeModel, startServe, waitFor, type FakeModel, type RunningServe, type TestHome } from "./support/headlessServer.ts";

const chromeExecutable = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const skip = !cliBundleAvailable || !existsSync(chromeExecutable);

const SIDECAR = `console.log("sidecar hello"); setInterval(() => {}, 1000);`;

let model: FakeModel | undefined;
let home: TestHome | undefined;
let serve: RunningServe | undefined;
let browser: Browser | undefined;
let owner = "";

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-dashboard-admin-");
  const script = join(home.home, "sidecar.cjs");
  await writeFile(script, SIDECAR);
  const serveDir = join(home.home, ".orvlet", "cli", "serve");
  await mkdir(serveDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(serveDir, "serve.json"),
    JSON.stringify({ version: 1, sidecars: [{ name: "watcher", command: process.execPath, args: [script], restart: "never", role: "view" }] }),
  );
  serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  owner = await ownerToken(home.home);
  browser = await chromium.launch({ headless: true, executablePath: chromeExecutable });
});

after(async () => {
  await browser?.close();
  await serve?.stop();
  await model?.close();
  await home?.cleanup();
});

async function connect(token: string) {
  const context = await browser!.newContext();
  const external: string[] = [];
  await context.route("**/*", async (route) => {
    if (new URL(route.request().url()).origin !== new URL(serve!.url).origin) {
      external.push(route.request().url());
      await route.abort();
      return;
    }
    await route.continue();
  });
  const page = await context.newPage();
  await page.goto(`${serve!.url}/`);
  await page.locator("#token").fill(token);
  await page.getByRole("button", { name: "Connect" }).click();
  await page.waitForFunction(() => document.querySelector("#app")?.hasAttribute("hidden") === false, undefined, { timeout: 15_000 });
  return { context, page, external };
}

test("the Server panel shows the sidecar and its logs, an admin restarts it, a start device is refused, and a run is closed", { skip, timeout: 240_000 }, async () => {
  assert.ok(serve && home && browser);
  const startDevice = await runCli(["serve", "devices", "add", "--name", "start-browser", "--role", "start"], { env: home.env, cwd: home.workspace });
  assert.equal(startDevice.code, 0, startDevice.stderr);
  const startToken = startDevice.stdout.trim().split("\n").at(-1)!;

  const admin = await connect(owner);
  try {
    const page = admin.page;
    await page.waitForFunction(() => document.querySelector("#server-info")?.textContent?.startsWith("Orvlet server ") === true, undefined, { timeout: 15_000 });
    await page.waitForFunction(() => document.querySelector("#sidecars li")?.textContent?.includes("watcher") === true, undefined, { timeout: 15_000 });
    await waitFor(async () => ((await api(serve!, owner, "GET", "/v1/sidecars/watcher/logs")).body.lines as string[]).some((line) => line.includes("sidecar hello")) || undefined, 30_000, "sidecar output");

    await page.getByRole("button", { name: "Logs" }).click();
    await page.waitForFunction(() => document.querySelector("#sidecar-log")?.textContent?.includes("sidecar hello") === true, undefined, { timeout: 15_000 });

    await page.getByRole("button", { name: /^Restart/u }).click();
    await page.waitForFunction(() => document.querySelector("#status")?.textContent === "Restarted watcher.", undefined, { timeout: 15_000 });
    await waitFor(async () => {
      const list = (await api(serve!, owner, "GET", "/v1/sidecars")).body.sidecars as Array<{ restarts: number; status: string }>;
      return list[0]!.restarts === 1 && list[0]!.status === "running" ? true : undefined;
    }, 30_000, "sidecar restarted once");
    await page.waitForFunction(() => document.querySelector("#sidecars li .meta")?.textContent?.includes("restarts 1") === true, undefined, { timeout: 15_000 });

    // Close a run from the run panel.
    const started = await api(serve!, owner, "POST", "/v1/agents/default/run", { prompt: "Say hello", cwd: home.workspace, mode: "plan" });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const runId = started.body.run.id as string;
    await page.waitForFunction((id) => [...document.querySelectorAll("#runs li")].some((li) => li.textContent?.includes(id)), runId, { timeout: 15_000 });
    await page.locator("#runs li", { hasText: runId }).click();
    await page.evaluate(({ id, grant }) => {
      const grants = JSON.parse(sessionStorage.getItem("orvlet-grants") || "{}");
      grants[id] = grant;
      sessionStorage.setItem("orvlet-grants", JSON.stringify(grants));
    }, { id: runId, grant: started.body.grant as string });
    // The grant was stored after the page loaded its map, so reload the tab state.
    await page.reload();
    await page.waitForFunction(() => document.querySelector("#app")?.hasAttribute("hidden") === false, undefined, { timeout: 15_000 });
    await page.locator("#runs li", { hasText: runId }).click();
    await page.locator("#close").click();
    await page.waitForFunction((id) => document.querySelector("#status")?.textContent === `Closed run ${id}.`, runId, { timeout: 30_000 });
    await waitFor(async () => ((await api(serve!, owner, "GET", `/v1/runs/${runId}`)).body.run.status === "closed" ? true : undefined), 30_000, "run closed");

    assert.deepEqual(admin.external, [], "no request left the server origin");
  } finally {
    await admin.context.close();
  }

  const limited = await connect(startToken);
  try {
    await limited.page.waitForFunction(() => document.querySelector("#sidecars li")?.textContent?.includes("watcher") === true, undefined, { timeout: 15_000 });
    await limited.page.getByRole("button", { name: /^Restart/u }).click();
    await limited.page.waitForFunction(() => (document.querySelector("#status")?.textContent ?? "").length > 0 && !document.querySelector("#status")!.textContent!.startsWith("Restarted"), undefined, { timeout: 15_000 });
    const list = (await api(serve!, owner, "GET", "/v1/sidecars")).body.sidecars as Array<{ restarts: number }>;
    assert.equal(list[0]!.restarts, 1, "a start-role device cannot restart the sidecar");
  } finally {
    await limited.context.close();
  }
});

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, ipcMain, session } from "electron";
import {
  addPluginMarketplace,
  describePlugin,
  getPluginsOverview,
  listPlugins,
  removePluginMarketplace,
} from "../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/plugins.js";
import { listInstalledPluginRecords } from "../../apps/orvlet-cli/packages/adapters/src/plugins/index.js";
import type { OrvletProtocolAgentServerContext } from "../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/server-types.js";

const directory = process.env.ORVLET_PLUGIN_FIXTURE_DIR!;
const workspace = join(directory, "workspace");
const source = join(directory, "local-marketplace");
const sourceId = "local-recommendation-fixture";
app.setPath("userData", join(directory, "userData"));
app.disableHardwareAcceleration();
const counts = { list: 0, overview: 0, describe: 0, remove: 0, install: 0, externalRequests: 0 };
const context = {
  deps: { env: process.env },
  logger: { debug() {}, info() {}, warn() {}, error() {} },
} as unknown as OrvletProtocolAgentServerContext;
const params = {
  workspace: { workspacePath: workspace, workspaceKey: workspace },
  configScope: "user",
};
let window: BrowserWindow | null = null;
const timer = setTimeout(() => {
  console.error("Plugin fixture timed out");
  app.exit(1);
}, 60_000);
async function poll(expression: string) {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    if (await window!.webContents.executeJavaScript(expression)) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(
    `Timed out waiting for ${expression}; page: ${await window!.webContents.executeJavaScript("document.body.innerText.slice(0,4000)")}`,
  );
}
const countExpression = "document.querySelectorAll('[data-testid=plugin-recommendation]').length";
async function brief() {
  await poll(
    "document.querySelector('textarea') && !document.body.innerText.includes('Recommendations are unavailable')",
  );
  await window!.webContents.executeJavaScript(
    `(() => { const input = document.querySelector('textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'review spreadsheets and CSV'); input.dispatchEvent(new Event('input', { bubbles: true })); })()`,
  );
}
async function click(selector: string) {
  await window!.webContents.executeJavaScript(
    `document.querySelector(${JSON.stringify(selector)}).click()`,
  );
}
async function run() {
  await mkdir(workspace, { recursive: true });
  await mkdir(join(source, ".claude-plugin"), { recursive: true });
  await mkdir(join(source, "plugin", "skills", "csv-review"), { recursive: true });
  await writeFile(
    join(source, "plugin", "skills", "csv-review", "SKILL.md"),
    "---\nname: csv-review\ndescription: Review spreadsheets and CSV\n---\nInspect local CSV rows and report findings.\n",
  );
  await writeFile(
    join(source, ".claude-plugin", "marketplace.json"),
    JSON.stringify({
      name: sourceId,
      owner: { name: "Local acceptance fixture" },
      plugins: [
        {
          name: "spreadsheet-review",
          source: "./plugin",
          strict: false,
          description: "Review spreadsheets and CSV reports",
          license: "MIT",
          skills: ["./skills/csv-review"],
        },
      ],
    }),
  );
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    const external = /^https?:|^wss?:/.test(details.url);
    if (external) counts.externalRequests++;
    done({ cancel: external });
  });
  // The fixture explicitly chooses this real local source through the existing protocol handler.
  await addPluginMarketplace(context, { workspace: params.workspace, source });
  ipcMain.handle(
    "plugin-fixture",
    async (_event, method: keyof typeof counts, input: Record<string, unknown>) => {
      if (method === "install") {
        counts.install++;
        throw new Error("This acceptance run never authorizes installation");
      }
      if (!["list", "overview", "describe", "remove"].includes(method))
        throw new Error("Unknown fixture method");
      counts[method]++;
      if (method === "list") return listPlugins(context, params);
      if (method === "overview") return getPluginsOverview(context, params);
      if (method === "describe")
        return describePlugin(context, {
          workspace: params.workspace,
          marketplace: input.marketplace,
          pluginName: input.pluginName,
        });
      return removePluginMarketplace(context, {
        workspace: params.workspace,
        marketplace: input.marketplace,
      });
    },
  );
  window = new BrowserWindow({
    width: 1120,
    height: 960,
    show: true,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      preload: join(directory, "preload.js"),
      additionalArguments: [`--fixture-workspace=${workspace}`],
    },
  });
  window.webContents.on("console-message", (_event, level, message) => {
    if (level >= 2) console.error(message);
  });
  await window.loadFile(join(directory, "index.html"));
  await brief();
  await poll(`${countExpression} === 1`);
  const recommendationText = await window.webContents.executeJavaScript(
    "document.querySelector('[data-testid=plugin-recommendation]').innerText",
  );
  assert.match(recommendationText, /Metadata matches: review, spreadsheets, csv/);
  assert.match(recommendationText, /Declared license: MIT/);
  assert.match(recommendationText, /Declared components: skill/);
  assert.equal(counts.describe, 0);
  assert.equal(counts.install, 0);
  await writeFile(
    join(directory, "recommendation.png"),
    (await window.webContents.capturePage()).toPNG(),
  );
  await click('[data-testid="plugin-recommendation-review"]');
  await poll(
    "document.querySelector('[data-testid=plugin-store-detail]') && document.querySelector('[data-testid=plugin-store-component-section]')",
  );
  assert.equal(counts.describe, 1);
  assert.equal(
    await window.webContents.executeJavaScript(
      "Boolean(document.querySelector('[data-testid=plugin-store-install]'))",
    ),
    true,
  );
  assert.equal(counts.install, 0);
  await writeFile(join(directory, "review.png"), (await window.webContents.capturePage()).toPNG());
  await window.loadFile(join(directory, "index.html"));
  await poll("Boolean(document.querySelector('textarea'))");
  assert.equal(
    await window.webContents.executeJavaScript("document.querySelector('textarea').value"),
    "",
  );
  await brief();
  await poll(`${countExpression} === 1`);
  await click('[data-testid="plugin-store-sources-open"]');
  await poll("Boolean(document.querySelector('[data-testid=plugin-store-source-remove]'))");
  await click('[data-testid="plugin-store-source-remove"]');
  await poll(
    `${countExpression} === 0 && !document.body.innerText.includes('Recommendations are unavailable')`,
  );
  assert.equal(counts.remove, 1);
  window.webContents.sendInputEvent({ type: "keyDown", keyCode: "ESCAPE" });
  window.webContents.sendInputEvent({ type: "keyUp", keyCode: "ESCAPE" });
  await poll("!document.querySelector('[data-testid=plugin-store-sources-dialog]')");
  await writeFile(join(directory, "removed.png"), (await window.webContents.capturePage()).toPNG());
  const afterRemoval = await getPluginsOverview(context, params);
  assert.equal(
    afterRemoval.marketplaces.some((entry) => entry.id === sourceId),
    false,
  );
  await window.loadFile(join(directory, "index.html"));
  await brief();
  await poll("document.body.innerText.includes('No matching plugins')");
  assert.equal(counts.install, 0);
  assert.equal(counts.externalRequests, 0);
  assert.equal(
    listInstalledPluginRecords(join(process.env.ORVLET_STORAGE_DIR!, "cli", "plugins")).filter(
      (entry) => entry.marketplace === sourceId,
    ).length,
    0,
  );
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        passed: true,
        electron: process.versions.electron,
        chromium: process.versions.chrome,
        surface:
          "Actual PluginStorePage and source/detail UI with isolated IPC transport to real bootstrap handlers",
        sourceKind: "real disposable local directory marketplace",
        recommendationText,
        counts,
        reloadRetainsSource: true,
        briefClearedOnReload: true,
        removalPersistsAfterReload: true,
        installedFixturePlugins: 0,
        limitations:
          "Development fixture; not the packaged full application or remote network source acceptance",
      },
      null,
      2,
    ),
  );
}
run()
  .then(() => {
    clearTimeout(timer);
    ipcMain.removeHandler("plugin-fixture");
    window?.destroy();
    app.exit(0);
  })
  .catch(async (error) => {
    console.error(error);
    await writeFile(join(directory, "failure.txt"), String(error));
    clearTimeout(timer);
    window?.destroy();
    app.exit(1);
  });

// Source-built Electron acceptance for specs/next-edit-suggestions.md (row 1236): build the code map
// of a disposable project in Settings, rename an exported function in the real file editor, save,
// and follow the next-edit hint with Tab through the barrel line and its importers.
//   node --import tsx tests/fixtures/next-edit-reexport-ui.mjs      (single Electron lock)
// Needs `pnpm --dir packages/desktop run build:no-runtime-assets` first.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const fixture = await createAcpHome(1);
const directory = fixture.home;
const workspace = fixture.workspace;
const report = { directory, checks: [], errors: [], passed: false };
let app;
let page;
let pid;
const logs = [];
const kill = () => {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};
const watchdog = setTimeout(kill, 240_000);
process.once("exit", kill);

const files = {
  "api.ts": "export function fetchUser(id: string): string {\n  return id;\n}\n",
  "barrel.ts": 'export { fetchUser } from "./api.js";\n',
  "barrel2.ts": 'export * from "./barrel.js";\n',
  "app.ts": 'import { fetchUser } from "./barrel2.js";\nexport const user = fetchUser("1");\n',
  "ns.ts": 'import * as lib from "./barrel2.js";\nexport const other = lib.fetchUser("2");\n',
  // Reached only through the aliasing barrel: the code map's re-export bindings find it.
  "alias.ts": 'export { fetchUser as getUser } from "./api.js";\n',
  "use-alias.ts": 'import { getUser } from "./alias.js";\nexport const viaAlias = getUser("3");\n',
};

async function waitFor(read, label, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await read()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
// The document text, without the widget the next-edit hint adds to a line.
const editorText = () =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-testid='file-editor-content'] .cm-line")]
      .map((line) => {
        const copy = line.cloneNode(true);
        for (const widget of copy.querySelectorAll(".cm-next-edit-hint")) widget.remove();
        return copy.textContent;
      })
      .join("\n"),
  );
const statusText = async () => (await page.getByTestId("file-editor-status").innerText().catch(() => "")).replace(/\s+/gu, " ");

try {
  for (const [name, content] of Object.entries(files)) await writeFile(join(workspace, name), content);
  await writeFile(join(directory, ".orvlet/v2/setting.json"), JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
    recentProjects: [workspace],
  }));
  console.log("Next-edit acceptance directory:", directory);
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet next edit ${process.pid}`,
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

  // Build the code map in Settings (explicit user action; nothing is indexed otherwise).
  await page.getByTestId("task-settings-button").waitFor({ timeout: 45_000 });
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Code map", exact: true }).click();
  await page.getByTestId("settings-code-map").waitFor({ timeout: 30_000 });
  await page.getByRole("button", { name: "Build code map", exact: true }).click();
  await page.getByRole("button", { name: "Refresh", exact: true }).waitFor({ timeout: 120_000 });
  report.checks.push("Code map built from Settings for the disposable project");
  await page.getByTestId("settings-back-button").click();

  // Open api.ts in the real editor.
  const project = page.getByTestId(`workspace-item-${workspace}`);
  await project.hover();
  await project.getByRole("button", { name: "Show files", exact: true }).click();
  await page.getByRole("treeitem").filter({ hasText: "api.ts" }).click();
  const editor = page.getByTestId("file-editor-content");
  await editor.waitFor({ timeout: 45_000 });
  await waitFor(async () => (await editorText()).includes("fetchUser"), "api.ts text");

  // Change the signature: add a parameter after `id: string` on line 1, then save.
  const first = "export function fetchUser(id: string): string {";
  await page.locator("[data-testid='file-editor-content'] .cm-line").first().click();
  await page.keyboard.press("Home");
  for (let index = 0; index < "export function fetchUser(id: string".length; index += 1) await page.keyboard.press("ArrowRight");
  await page.keyboard.type(", force: boolean");
  await waitFor(async () => (await editorText()).startsWith("export function fetchUser(id: string, force: boolean)"), "changed signature in the editor buffer");
  assert.ok((await editorText()).startsWith(first.slice(0, 36)));
  await page.keyboard.press("Meta+s");
  await waitFor(async () => (await readFile(join(workspace, "api.ts"), "utf8")).includes("force: boolean"), "saved file on disk");
  await waitFor(async () => /Saved\. \d+ places? in \d+ other files? use/u.test(await statusText()), "next-edit status after save", 20_000);
  const status = await statusText();
  report.status = status;
  assert.match(status, /Saved\. 7 places in 5 other files use fetchUser: Tab goes to the next one\./u, status);
  report.checks.push(`Status after save: ${status}`);

  // The hint appears after one second without typing; Tab walks the locations.
  const hint = page.locator(".cm-next-edit-hint");
  await hint.waitFor({ timeout: 10_000 });
  const visited = [];
  // Opening a file refreshes its pending locations from its text (specs/next-edit-suggestions.md). A use
  // through an alias is matched by the name on its line (`usageName`), so all 7 locations survive the walk.
  for (let index = 0; index < 7 && (await hint.count()) > 0; index += 1) {
    await hint.waitFor({ timeout: 10_000 });
    const label = (await hint.innerText()).trim();
    visited.push(label);
    assert.match(label, new RegExp(`Next edit: .*:\\d+ \\(${index + 1} of 7\\)`, "u"), label);
    const total = Number(/of (\d+)\)/u.exec(label)?.[1]);
    await page.keyboard.press("Tab");
    // The target opens in the editor (not the read-only viewer) with its own text.
    const target = /Next edit: ([^:]+):/u.exec(label)?.[1];
    await waitFor(async () => (await editorText()) === files[target], `the editor shows ${target} after Tab`);
    // Wait for the hint to advance (or disappear after the last location) before reading it again.
    await waitFor(async () => {
      if ((await hint.count()) === 0) return index === total - 1;
      const next = (await hint.first().innerText().catch(() => "")).trim();
      return next !== "" && next !== label;
    }, `the hint after location ${index + 1}`, 15_000);
  }
  assert.equal(await hint.count(), 0, "the hint disappears after the last location");
  report.visited = visited;
  assert.equal(visited.length, 7, `every location was visited: ${visited.join(" | ")}`);
  assert.ok(visited.some((label) => /Next edit: use-alias\.ts:2 \(6 of 7\)/u.test(label)), `the aliased call use-alias.ts:2 survived: ${visited.join(" | ")}`);
  const names = visited.map((label) => /Next edit: ([^:]+):/u.exec(label)?.[1]);
  assert.deepEqual([...new Set(names)].sort(), ["alias.ts", "app.ts", "barrel.ts", "ns.ts", "use-alias.ts"], `visited files ${names}`);
  report.checks.push(`Tab visited, in order: ${visited.join(" | ")}`);

  assert.deepEqual(report.errors, []);
  report.passed = true;
  await page.screenshot({ path: join(directory, "next-edit.png") });
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  if (page) {
    report.ui = await page.locator("body").innerText().catch(() => "unavailable");
    await page.screenshot({ path: join(directory, "next-edit-failure.png") }).catch(() => {});
  }
} finally {
  clearTimeout(watchdog);
  if (app) await app.close().catch(() => {});
  kill();
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  await writeFile(join(directory, "app.log"), logs.join(""));
  console.log("Next-edit receipt:", join(directory, "receipt.json"), "passed:", report.passed);
}
if (!report.passed) process.exitCode = 1;

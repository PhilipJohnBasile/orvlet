import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { chmod, readFile, writeFile, access } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { openMcpServers } from "./open-mcp-servers.mjs";
import "./app-tree-guard.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const fixture = await createAcpHome(1), directory = fixture.home;
const configPath = join(directory, ".orvlet/cli/config.json"), configDir = dirname(configPath);
const marker = join(directory, "server-started"), server = join(directory, "must-not-start.mjs");
await writeFile(server, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'unexpected launch'); setInterval(() => {}, 1000);`);
const config = JSON.parse(await readFile(configPath, "utf8").catch((error) => { if (error.code === "ENOENT") return "{}"; throw error; }));
config.mcp = { ...config.mcp, servers: { ...config.mcp?.servers, "persistence-fixture": { command: process.execPath, args: [server], enabled: false } } };
await writeFile(configPath, JSON.stringify(config));
await writeFile(join(directory, ".orvlet/v2/setting.json"), JSON.stringify({ chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
  lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }], recentProjects: [fixture.workspace] }));
const original = await readFile(configPath);
const report = { directory, scope: "Actual Settings and normal persistence route; disposable directory permissions force real write refusal", checks: [], errors: [] };
let app, page, pid;
const logs = [];
const kill = () => { if (pid) { try { process.kill(-pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; } } };
const watchdog = setTimeout(kill, 180_000); process.once("exit", kill);
const row = () => page.getByTestId("mcp-server-row-persistence-fixture");
const unchanged = async () => { assert.deepEqual(await readFile(configPath), original); await assert.rejects(access(marker)); };
async function refusal() {
  const notice = page.locator("#orvlet-toast-host").getByText(/EACCES|permission denied|could not be saved|Failed to persist/i).first();
  await notice.waitFor({ timeout: 20_000 });
  // Await dismissal so a previous error cannot satisfy the next failed write.
  await notice.waitFor({ state: "hidden", timeout: 20_000 });
}
try {
  console.log("MCP persistence acceptance directory:", directory);
  app = await _electron.launch({ executablePath: require("electron"), args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: { ...fixture.env, ORVLET_DESKTOP_HOME_DIR: directory, ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"), ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet MCP persistence ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"), LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }, timeout: 45_000 });
  pid = app.process().pid;
  app.process().stdout.on("data", (data) => logs.push(String(data))); app.process().stderr.on("data", (data) => logs.push(String(data)));
  page = await app.firstWindow(); page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId("task-settings-button").waitFor({ timeout: 45_000 });
  await openMcpServers(page);
  await row().waitFor({ timeout: 30_000 });
  assert.equal(await row().getByRole("switch").getAttribute("aria-checked"), "false");
  await chmod(configDir, 0o500);
  await row().getByRole("switch").click(); await refusal(); await unchanged();
  assert.equal(await row().getByRole("switch").getAttribute("aria-checked"), "false");
  report.checks.push("Failed enable stays disabled, preserves disk bytes and never starts the declared process");
  await row().click();
  const command = page.getByPlaceholder("npx", { exact: true }); await command.waitFor();
  await command.fill("/nonexistent/changed-command");
  await page.getByRole("button", { name: "Save", exact: true }).click(); await refusal(); await unchanged();
  assert.equal(await command.inputValue(), "/nonexistent/changed-command");
  report.checks.push("Failed edit preserves original disk configuration and keeps the unsaved editor open");
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByTestId("confirm-dialog-confirm").click(); await refusal(); await unchanged();
  await command.waitFor();
  report.checks.push("Failed deletion keeps the server and editor instead of claiming removal");
  await chmod(configDir, 0o700);
  await page.getByRole("button", { name: "Save", exact: true }).click(); await row().waitFor();
  const saved = JSON.parse(await readFile(configPath, "utf8")).mcp.servers["persistence-fixture"];
  assert.equal(saved.command, "/nonexistent/changed-command"); assert.equal(saved.enabled, false);
  assert.equal(await row().getByRole("switch").getAttribute("aria-checked"), "false"); await assert.rejects(access(marker));
  report.checks.push("Explicit retry after permissions recover persists the edit and keeps the server disabled");
  assert.deepEqual(report.errors, []); report.passed = true;
  await page.screenshot({ path: join(directory, "mcp-settings-persistence.png") });
} catch (error) {
  report.errors.push(error.stack ?? String(error)); report.passed = false;
  if (page) report.ui = await page.locator("body").innerText().catch(() => "unavailable");
} finally {
  await chmod(configDir, 0o700); clearTimeout(watchdog);
  if (app) await app.close().catch(() => {}); kill(); pid = undefined;
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  await writeFile(join(directory, "app.log"), logs.join(""));
  console.log("MCP persistence receipt:", join(directory, "receipt.json"), "passed:", report.passed);
}
if (!report.passed) process.exitCode = 1;

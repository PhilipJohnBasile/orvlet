import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { access, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const fixture = await createAcpHome(1),
  directory = fixture.home,
  workspace = fixture.workspace;
const skill = join(workspace, ".agents/skills/dependency-fixture");
const sidecar = join(skill, "agents/orvlet.yaml"),
  configPath = join(workspace, ".orvlet/config.json");
const marker = join(directory, "mcp-events.jsonl"),
  server = join(directory, "server with spaces.mjs");
await mkdir(join(skill, "agents"), { recursive: true });
await mkdir(join(workspace, ".orvlet"), { recursive: true });
await writeFile(
  join(skill, "SKILL.md"),
  "---\nname: Skill dependency fixture\ndescription: Explicit MCP review acceptance\n---\nUse only the declared local fixture.\n",
);
await copyFile(join(root, "tests/fixtures/skill-mcp-server.mjs"), server);
const config = {
  type: "stdio",
  command: process.execPath,
  args: [server, marker, "literal value with spaces", ""],
  env: { FIXTURE_DECLARED: "literal environment" },
};
const tools = [
  {
    type: "mcp",
    value: "dependency-fixture",
    description: "Start only after explicit enable and approval",
    transport: "stdio",
    command: config.command,
    args: config.args,
    env: config.env,
  },
  {
    type: "mcp",
    value: "collision-fixture",
    transport: "streamable_http",
    url: "https://example.invalid/mcp",
  },
];
const declaration = JSON.stringify({ dependencies: { tools } });
await writeFile(sidecar, declaration);
const initialConfig = {
  sentinel: "preserve",
  mcp: { servers: { "collision-fixture": { command: "/must/not/start", enabled: false } } },
};
await writeFile(configPath, JSON.stringify(initialConfig));
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: workspace, workspacePurpose: "project" },
    ],
    recentProjects: [workspace],
  }),
);
// An explicitly pretrusted disposable fixture; per-server launch approval is still exercised by UI.
await writeFile(
  join(directory, ".orvlet/cli/folder-trust.json"),
  JSON.stringify({
    version: 1,
    migrated: true,
    folders: { [workspace]: { decision: "trusted", decidedAt: Date.now(), source: "settings" } },
  }),
);
const report = {
  directory,
  scope:
    "Actual Skills controls, Host inventory/install, isolated disk, existing MCP enable/project approval, real stdio handshake and inspector; pretrusted disposable workspace, no model or external network",
  checks: [],
  errors: [],
};
const logs = [];
let app, page, pid;
const kill = () => {
  if (pid) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
};
const watchdog = setTimeout(kill, 210_000);
process.once("exit", kill);
const noProcess = () => assert.rejects(access(marker));
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
async function scopeWorkspace() {
  const trigger = page.locator('[data-plugin-scope-trigger="true"]').first();
  if ((await trigger.getAttribute("data-plugin-scope-key")) !== workspace) {
    await trigger.click();
    await page.getByRole("menuitemradio", { name: basename(workspace), exact: true }).click();
  }
}
try {
  console.log("Skill MCP dependency acceptance directory:", directory);
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet skill dependencies ${process.pid}`,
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
  await page.getByTestId("task-settings-button").waitFor({ timeout: 45_000 });
  await page.getByTestId("task-settings-button").click();
  await page.getByRole("button", { name: "Skills", exact: true }).click();
  await scopeWorkspace();
  await page
    .getByRole("button", { name: /Skill dependency fixture Explicit MCP review acceptance/ })
    .click();
  const dependencies = page.getByTestId("skill-mcp-dependencies");
  await dependencies
    .getByRole("button", { name: "Review dependency-fixture", exact: true })
    .waitFor();
  await dependencies
    .locator('[data-dependency-name="collision-fixture"]')
    .getByText(/Name conflict/)
    .waitFor();
  await dependencies
    .getByRole("button", { name: "Review dependency-fixture", exact: true })
    .click();
  assert.deepEqual(JSON.parse(await dependencies.locator("pre").innerText()), config);
  await dependencies.getByRole("button", { name: "Cancel dependency review", exact: true }).click();
  assert.deepEqual(await json(configPath), initialConfig);
  await noProcess();
  report.checks.push(
    "Real installed skill declaration and exact argv review; cancellation and conflict inspection perform no write or launch",
  );
  await dependencies
    .getByRole("button", { name: "Review dependency-fixture", exact: true })
    .click();
  await writeFile(
    sidecar,
    JSON.stringify({
      dependencies: {
        tools: tools.map((tool) => ({ ...tool, description: "Changed after review" })),
      },
    }),
  );
  await dependencies.getByRole("button", { name: "Install disabled", exact: true }).click();
  await dependencies
    .getByRole("alert")
    .filter({ hasText: /source changed/ })
    .waitFor();
  assert.deepEqual(await json(configPath), initialConfig);
  await noProcess();
  report.checks.push(
    "Host rejects a sidecar changed after visible review without overwriting configuration",
  );
  await writeFile(sidecar, declaration);
  await dependencies.getByRole("button", { name: "Refresh dependencies", exact: true }).click();
  await dependencies
    .getByRole("button", { name: "Review dependency-fixture", exact: true })
    .click();
  await dependencies.getByRole("button", { name: "Install disabled", exact: true }).click();
  await dependencies.getByRole("status").filter({ hasText: "was saved disabled" }).waitFor();
  const saved = await json(configPath);
  assert.deepEqual(saved.mcp.servers["dependency-fixture"], { ...config, enabled: false });
  assert.equal(saved.sentinel, "preserve");
  assert.deepEqual(
    saved.mcp.servers["collision-fixture"],
    initialConfig.mcp.servers["collision-fixture"],
  );
  await noProcess();
  report.checks.push(
    "Explicit install persists disabled exact config through Host, retains unrelated entries and never starts MCP",
  );
  await page.screenshot({ path: join(directory, "installed-disabled.png"), fullPage: true });
  await dependencies.getByRole("button", { name: "Open MCP settings", exact: true }).click();
  assert.equal(
    await page
      .locator('[data-plugin-scope-trigger="true"]')
      .first()
      .getAttribute("data-plugin-scope-key"),
    workspace,
  );
  const row = page.getByTestId("mcp-server-row-dependency-fixture");
  await row.waitFor({ timeout: 30_000 });
  assert.equal(await row.getByRole("switch").getAttribute("aria-checked"), "false");
  await noProcess();
  await row.getByRole("switch").click();
  await page.getByTestId("mcp-project-approve").waitFor({ timeout: 30_000 });
  // The existing writer represents enabled by omitting the false override.
  assert.deepEqual((await json(configPath)).mcp.servers["dependency-fixture"], config);
  assert.equal(await row.getByRole("switch").getAttribute("aria-checked"), "true");
  await noProcess();
  report.checks.push(
    "Manage navigation retains workspace; enabling remains blocked by existing project launch approval",
  );
  await page.getByTestId("mcp-project-approve").click();
  await row
    .getByRole("button", { name: "Inspect dependency-fixture", exact: true })
    .waitFor({ timeout: 30_000 });
  const events = (await readFile(marker, "utf8")).trim().split("\n").map(JSON.parse);
  assert.ok(events.some((event) => event.event === "initialize"));
  assert.ok(events.some((event) => event.event === "tools/list"));
  assert.deepEqual(events.find((event) => event.event === "start").args, [
    "literal value with spaces",
    "",
  ]);
  assert.equal(events.find((event) => event.event === "start").value, "literal environment");
  await row.getByRole("button", { name: "Inspect dependency-fixture", exact: true }).click();
  await page
    .getByTestId("mcp-inspector-tools")
    .getByText("dependency_fixture_echo", { exact: true })
    .waitFor({ timeout: 30_000 });
  report.checks.push(
    "Explicit project approval starts actual stdio peer with literal argv/env; real handshake and tool list visible in inspector",
  );
  await page.screenshot({ path: join(directory, "connected-inspector.png"), fullPage: true });
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  report.passed = false;
  if (page) {
    report.ui = await page
      .locator("body")
      .innerText()
      .catch(() => "unavailable");
    await page.screenshot({ path: join(directory, "failure.png"), fullPage: true }).catch(() => {});
  }
} finally {
  clearTimeout(watchdog);
  await app?.close().catch(() => {});
  kill();
  pid = undefined;
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  await writeFile(join(directory, "app.log"), logs.join(""));
  console.log("Receipt:", join(directory, "receipt.json"), "passed:", report.passed);
}
if (!report.passed) process.exitCode = 1;

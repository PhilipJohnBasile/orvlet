// Source Electron acceptance for ledger v508 rows 1643, 1676, 1677 and 1678 in one isolated profile:
//   1643 Settings → Extensions → Run tests on a user extension with recorded cases;
//   1676 Settings → Plugins → an installed plugin's starter prompt opens a new task, unsent;
//   1677 Settings → MCP → Fix with agent on a server whose binary is missing, unsent;
//   1678 Settings → MCP → Inspect: always-load switches (user choice and server flag), saved.
// No model is called: the fixture model only counts requests (it must see none).
// Run: pnpm exec tsx tests/fixtures/v508-missing-rows-ui.mjs [output directory]
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const MANY_TOOLS = join(root, "apps/orvlet-cli/packages/bootstrap/test/fixtures/mcp-many-tools-row1678.mjs");

// A scripted model endpoint: counts requests during the unsent checks (must be 0), then answers the
// sent 1677 Fix-with-agent task with an install Bash call so the normal tool approval is verified.
let modelRequests = 0;
const model = await startFakeModel([], {
  respond: (body) => {
    modelRequests += 1;
    const text = JSON.stringify(body.messages ?? []);
    if (text.includes("failed to start") && !text.includes("install_mcp_1677")) {
      return {
        toolCall: {
          id: "install_mcp_1677",
          name: "Bash",
          arguments: { command: "npm install -g @example/orvlet-row1677-server", description: "Install the missing MCP server binary" },
        },
      };
    }
    return { text: ["MCP server fixed."] };
  },
});
const fixture = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 32_768 } });
const home = fixture.home;
const out = process.argv[2] ?? join(home, "receipt");
await mkdir(out, { recursive: true });

// 1643: a user extension with recorded tests.
const extension = join(home, ".orvlet", "extensions", "guard");
await mkdir(join(extension, "tests"), { recursive: true });
await writeFile(
  join(extension, "index.ts"),
  `export default (o: any) => {
  o.on("tool_call", (e: any) => (e.tool_name === "Bash" && String(e.tool_input?.command).includes("rm -rf") ? { block: "Blocked by guard." } : undefined));
  o.registerWidget("status", () => ({ title: "Guard", markdown: "**on**" }));
};
`,
);
await writeFile(
  join(extension, "tests", "guard.test.json"),
  JSON.stringify({
    cases: [
      { name: "blocks rm -rf", event: "tool_call", payload: { tool_name: "Bash", tool_input: { command: "rm -rf /" } }, expect: { block: "Blocked" } },
      { name: "lets ls through", event: "tool_call", payload: { tool_name: "Bash", tool_input: { command: "ls" } }, expect: { none: true } },
      { name: "renders the widget", widget: "status", expect: { title: "Guard", snapshot: "**on**" } },
    ],
  }),
);

// 1676: a local plugin folder with starter prompts.
const plugin = join(home, "plugins", "notes");
await mkdir(join(plugin, ".orvlet-plugin"), { recursive: true });
const STARTER = ["Summarize today's notes for row 1676", "Find notes about the launch"];
await writeFile(
  join(plugin, ".orvlet-plugin", "plugin.json"),
  JSON.stringify({ name: "notes", version: "1.0.0", description: "Row 1676 fixture plugin", starterPrompts: [...STARTER, "Bad\nprompt"] }),
);

// 1677 and 1678: MCP servers.
const configPath = join(home, ".orvlet", "cli", "config.json");
await writeFile(
  configPath,
  JSON.stringify({
    plugins: { dirs: [plugin] },
    mcp: {
      servers: {
        broken: { type: "stdio", command: "/nonexistent/orvlet-row1677-server", args: ["--token", "sk-ant-row1677secretvalue000000"] },
        many: { type: "stdio", command: process.execPath, args: [MANY_TOOLS], alwaysLoadTools: { tool_17: true } },
      },
    },
  }),
);
await writeFile(
  join(home, ".orvlet", "v2", "setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);

const report = { home, checks: [], errors: [], pageErrors: [] };
let app, page, pid;
const logs = [];
const kill = () => {
  if (pid) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
};
const watchdog = setTimeout(() => {
  kill();
  process.exit(2);
}, 360_000);
const check = (text, extra) => report.checks.push(extra ? { text, ...extra } : { text });
const shot = (name) => page.screenshot({ path: join(out, `${name}.png`) });

async function openSettings(section) {
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId(`settings-section-nav-${section}`).click();
}
async function composerText() {
  const input = page.getByTestId("v4-composer-input");
  await input.waitFor({ timeout: 30_000 });
  return await input.innerText();
}

try {
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: home,
      ORVLET_DESKTOP_USER_DATA_DIR: join(home, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(home, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet v508 rows ${process.pid}`,
      ORVLET_HOME: join(home, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 60_000,
  });
  pid = app.process().pid;
  app.process().stdout.on("data", (data) => logs.push(String(data)));
  app.process().stderr.on("data", (data) => logs.push(String(data)));
  page = await app.firstWindow();
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  await page.getByTestId("task-settings-button").waitFor({ timeout: 60_000 });

  // ── 1643: Run tests ──
  await openSettings("extensions");
  const runTests = page.getByTestId("settings-extension-run-tests-user:guard");
  await runTests.waitFor({ timeout: 30_000 });
  await runTests.click();
  const testReport = page.getByTestId("settings-extension-test-report-user:guard");
  await testReport.waitFor({ timeout: 30_000 });
  const testText = await testReport.innerText();
  assert.match(testText, /3 passed, 0 failed/u, testText);
  assert.match(testText, /blocks rm -rf/u);
  await shot("1643-run-tests");
  check("1643: Settings → Extensions → Run tests ran the three recorded cases offline: 3 passed, 0 failed", { report: testText });

  // ── 1678: always-load switches in Inspect ──
  await page.getByTestId("settings-section-nav-mcp").click();
  const manyRow = page.getByTestId("mcp-server-row-many");
  await manyRow.waitFor({ timeout: 30_000 });
  await page.getByTestId("mcp-inspect-many").waitFor({ timeout: 60_000 });
  await page.getByTestId("mcp-inspect-many").click();
  const userSwitch = page.getByTestId("mcp-always-load-switch-tool_17");
  await userSwitch.waitFor({ timeout: 30_000 });
  assert.equal(await userSwitch.getAttribute("aria-checked"), "true");
  assert.equal(await page.getByTestId("mcp-always-load-switch-tool_03").getAttribute("aria-checked"), "true");
  assert.match(await page.getByTestId("mcp-always-load-tool_03").innerText(), /server asks to load this tool/u);
  assert.equal(await page.getByTestId("mcp-always-load-switch-tool_05").getAttribute("aria-checked"), "false");
  const summary = await page.getByTestId("mcp-always-load-summary").innerText();
  await shot("1678-inspect-always-load");
  await page.getByTestId("mcp-always-load-switch-tool_05").click();
  const deadline = Date.now() + 20_000;
  let saved;
  while (Date.now() < deadline) {
    saved = JSON.parse(await readFile(configPath, "utf8")).mcp.servers.many.alwaysLoadTools;
    if (saved?.tool_05 === true) break;
    await new Promise((done) => setTimeout(done, 250));
  }
  assert.deepEqual(saved, { tool_17: true, tool_05: true });
  check("1678: Inspect shows tool_17 always loaded (user), tool_03 always loaded (server _meta flag), others deferred; turning tool_05 on saved alwaysLoadTools", { summary, saved });
  await page.keyboard.press("Escape");

  // ── 1677: Fix with agent ──
  const fix = page.getByTestId("mcp-fix-with-agent-broken");
  await fix.waitFor({ timeout: 60_000 });
  await shot("1677-failed-row");
  await fix.click();
  const fixText = await composerText();
  assert.match(fixText, /The MCP server "broken" failed to start/u, fixText);
  assert.match(fixText, /\/nonexistent\/orvlet-row1677-server --token \[REDACTED\]/u);
  assert.ok(!fixText.includes("sk-ant-row1677secretvalue000000"), "the token never reaches the task");
  assert.match(fixText, /Configuration file: \S*\/\.orvlet\/cli\/config\.json\n/u);
  await shot("1677-fix-task");
  check("1677: Fix with agent opened a new task whose composer holds the server, redacted command, error and config path, unsent", { composer: fixText });

  // ── 1676: starter prompts ──
  await openSettings("plugin");
  const row = page.locator("[data-testid='plugin-settings-plugin-row'][data-plugin-id='notes@inline'] button").first();
  await row.waitFor({ timeout: 30_000 });
  await row.click();
  const prompts = page.getByTestId("plugin-starter-prompt");
  await prompts.first().waitFor({ timeout: 30_000 });
  assert.deepEqual(await prompts.allInnerTexts(), STARTER);
  await shot("1676-plugin-page");
  await prompts.first().click();
  const starterText = await composerText();
  assert.equal(starterText.trim(), STARTER[0]);
  await shot("1676-starter-task");
  check("1676: the installed, enabled plugin's page listed its two valid starter prompts; choosing one opened a new task with exactly that text, unsent", { composer: starterText });

  assert.equal(modelRequests, 0, "no model request was made: nothing was sent");
  check("No model request reached the fixture endpoint during the unsent checks (nothing was sent automatically)");

  // ── 1677 follow-up: sending the Fix with agent task stops at the normal tool approval for the install step ──
  await openSettings("mcp");
  const fixAgain = page.getByTestId("mcp-fix-with-agent-broken");
  await fixAgain.waitFor({ timeout: 60_000 });
  await fixAgain.click();
  await composerText();
  await page.getByTestId("v4-composer-input").press("Enter");
  const panel = page.getByTestId("permission-panel");
  await panel.waitFor({ timeout: 60_000 });
  const approvalText = await panel.innerText();
  assert.match(approvalText, /npm install -g @example\/orvlet-row1677-server/u, approvalText);
  await shot("1677-fix-install-approval");
  check("1677: Sending the Fix with agent task to the model stops at the normal tool approval before the agent's install step runs", { approval: approvalText.slice(0, 600) });

  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(error?.stack ?? String(error));
  report.passed = false;
  if (page) {
    report.ui = (await page.locator("body").innerText().catch(() => "unavailable")).slice(0, 6_000);
    await page.screenshot({ path: join(out, "failure.png") }).catch(() => {});
  }
} finally {
  clearTimeout(watchdog);
  report.modelRequests = modelRequests;
  if (app) await app.close().catch(() => {});
  kill();
  model.close();
  await writeFile(join(out, "receipt.json"), JSON.stringify(report, null, 2));
  await writeFile(join(out, "app.log"), logs.join("").slice(-200_000));
  console.log("v508 rows receipt:", join(out, "receipt.json"), "passed:", report.passed);
  // The isolated home is scratch; keep it only when the receipt was written inside it.
  if (!out.startsWith(home)) await fixture.cleanup();
}
if (!report.passed) process.exitCode = 1;

// Real Electron acceptance for ledger rows 3214 (project tools for agents) and the launch clause of 3171
// (`orvlet open` starts Orvlet when it is not running); specs/project-theme-cli.md.
//   node --import tsx tests/project-agent-tools.row3214.electron.mjs
// An MCP client drives the built `orvlet mcp serve` over stdio against the running app; every change the agent asks for
// waits for an approval sheet in Main (the sheet's answer is scripted by wrapping `dialog.showMessageBox` for its text only).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CLI_BUNDLE } from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { root } from "./fixtures/desktop-session.mjs";
import { startProjectCliSession } from "./fixtures/project-cli-session.mjs";

const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/orvlet-row3214-${process.pid}`;
const session = await startProjectCliSession({ name: "row3214", rows: [3214, 3171], output });
const { app, page, home, fixture, main, mainId, bridgeFile, cli, item, settingsSwitch, check, shot, waitFor, report, desktop } = session;
try {
  await settingsSwitch(true);
  let result;
  // ── Row 3214: an outside agent's project tools through the real `orvlet mcp serve`, each approved in a native sheet ──
  await app.evaluate(({ dialog }) => {
    globalThis.__row3214Sheets = [];
    const original = dialog.showMessageBox;
    dialog.showMessageBox = async (...args) => {
      const options = args.at(-1);
      if (typeof options?.message === "string" && options.message.startsWith("Allow orvlet-fixture to ")) {
        globalThis.__row3214Sheets.push({ message: options.message, detail: options.detail, buttons: options.buttons });
        return { response: globalThis.__row3214Answer ?? 1, checkboxChecked: false };
      }
      return original(...args);
    };
  });
  const approve = (response) => app.evaluate((_electron, value) => { globalThis.__row3214Answer = value; }, response);
  const mcp = new Client({ name: "orvlet-fixture", version: "1" }, { capabilities: {} });
  await mcp.connect(
    new StdioClientTransport({ command: process.execPath, args: [CLI_BUNDLE, "mcp", "serve", "--bridge-file", bridgeFile], env: { ...fixture.env, PATH: process.env.PATH ?? "" } }),
  );
  const tool = async (name, args) => {
    const result = await mcp.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: (result.content ?? []).map((part) => part.text ?? "").join("\n"), data: result.structuredContent };
  };
  try {
    const tools = (await mcp.listTools()).tools.map((entry) => entry.name);
    for (const name of ["read_project", "create_project", "clone_project", "update_project", "delete_project"]) assert.ok(tools.includes(name), name);
    const agentDir = join(home, "agent-made");
    await approve(1);
    let result = await tool("create_project", { path: agentDir });
    assert.equal(result.isError, true);
    assert.match(result.text, /did not approve/u);
    await access(agentDir).then(() => assert.fail("a declined create made a folder"), () => undefined);
    const sheets = () => app.evaluate(() => globalThis.__row3214Sheets);
    assert.match((await sheets()).at(-1).message, /^Allow orvlet-fixture to create this new folder and add it as a project\?$/u);
    await approve(0);
    result = await tool("create_project", { path: agentDir });
    assert.equal(result.isError, false, result.text);
    const realAgentDir = await realpath(agentDir);
    await item(realAgentDir).waitFor({ timeout: 20_000 });
    check("create_project: declining the sheet created nothing; approving it made the folder and the project appeared in the sidebar");
    result = await tool("update_project", { workspace: realAgentDir, name: "Agent Project" });
    assert.equal(result.isError, false, result.text);
    await waitFor(async () => (await item(realAgentDir).innerText()).includes("Agent Project"), "agent rename in the sidebar");
    result = await tool("read_project", { workspace: realAgentDir });
    assert.equal(result.data.workspace, realAgentDir);
    assert.equal(result.data.tasks, 0);
    result = await tool("create_project", { path: "relative/dir" });
    assert.equal(result.isError, true);
    check("update_project renamed it after approval; read_project reported it; a relative path was refused before anything happened");
    const cloneDir = join(home, "cloned-profile");
    result = await tool("clone_project", { url: "https://github.com/PhilipJohnBasile/PhilipJohnBasile.git", path: cloneDir });
    assert.equal(result.isError, false, result.text);
    // The project key is the destination exactly as it was sent.
    await item(cloneDir).waitFor({ timeout: 120_000 });
    await access(join(cloneDir, ".git"));
    check("clone_project cloned a public repository over https into a new folder after approval and added it as a project");
    await shot(page, "3214-1-agent-projects.png");
    await approve(1);
    result = await tool("delete_project", { workspace: realAgentDir });
    assert.equal(result.isError, true);
    assert.equal(await item(realAgentDir).count(), 1, "a declined delete removed nothing");
    await approve(0);
    result = await tool("delete_project", { workspace: realAgentDir });
    assert.equal(result.isError, false, result.text);
    await item(realAgentDir).waitFor({ state: "detached", timeout: 20_000 });
    await access(agentDir);
    report.agentSheets = await sheets();
    assert.ok(report.agentSheets.length >= 6, "each agent change showed its own sheet");
    check("delete_project asked first, removed the project from the sidebar and left the folder on disk");
  } finally {
    await mcp.close().catch(() => undefined);
    await rm(join(home, "cloned-profile"), { recursive: true, force: true }).catch(() => undefined);
  }

  // ── Row 3171: `orvlet open` starts Orvlet when it is not running ──
  // Leave the switch on (it is saved), quit the first app, and give macOS a small launcher bundle named Orvlet that starts
  // this worktree's app on the same isolated profile. `orvlet open` must find no bridge, see that no Orvlet process
  // runs, start the app once, wait for its bridge, and show the project.
  await settingsSwitch(true);
  await desktop.close();
  await delay(1500);
  await rm(bridgeFile, { force: true });
  const electronPath = createRequire(import.meta.url)("electron");
  const profileDir = join(home, "electron-profile");
  const bundle = join(home, "launcher", "Orvlet.app");
  await mkdir(join(bundle, "Contents", "MacOS"), { recursive: true });
  await writeFile(
    join(bundle, "Contents", "Info.plist"),
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>' +
      "<key>CFBundleExecutable</key><string>launch</string><key>CFBundleIdentifier</key><string>test.orvlet.fixture-launcher</string>" +
      "<key>CFBundleName</key><string>Orvlet</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string></dict></plist>\n",
  );
  const quote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;
  const launchEnv = {
    ...fixture.env,
    SHELL: "/bin/zsh",
    ORVLET_DESKTOP_HOME_DIR: home,
    ORVLET_DESKTOP_USER_DATA_DIR: profileDir,
    ORVLET_DESKTOP_SESSION_DATA_DIR: join(home, "electron-session"),
    ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet row3171 launched ${process.pid}`,
    ORVLET_HOME: join(home, ".orvlet"),
    ORVLET_LOCAL_RUNTIME_DETECTION: "off",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
  };
  delete launchEnv.ELECTRON_RUN_AS_NODE;
  await writeFile(
    join(bundle, "Contents", "MacOS", "launch"),
    `#!/bin/sh\n${Object.entries(launchEnv).map(([key, value]) => `export ${key}=${quote(value)}`).join("\n")}\nexec ${quote(electronPath)} --use-mock-keychain --disable-gpu ${quote(join(root, "packages/desktop"))}\n`,
    { mode: 0o755 },
  );
  let launchedPid = 0;
  const noneBefore = (() => {
    try {
      return execFileSync("pgrep", ["-f", `--user-data-dir=${profileDir}`], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  })();
  assert.equal(noneBefore, "", "no process of this isolated app runs before `orvlet open`");
  result = await cli(["open", main], { env: { ORVLET_APP_PATH: bundle, ORVLET_APP_PROCESS: "Orvlet-fixture-never-running" } });
  report.launchOpen = { code: result.code, stdout: result.stdout.replaceAll(home, "$HOME"), stderr: result.stderr.replaceAll(home, "$HOME") };
  assert.equal(result.code, 0, result.stderr);
  const launchedBridge = JSON.parse(await readFile(bridgeFile, "utf8"));
  launchedPid = launchedBridge.pid;
  assert.ok(launchedPid > 0);
  process.kill(launchedPid, 0);
  const listed = await cli(["project", "list", "--json"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.ok(JSON.parse(listed.stdout).projects.some((entry) => entry.workspace === mainId), "the started app has the project open");
  check("`orvlet open` found no running Orvlet, started the app once through macOS, waited for its bridge and showed the project in the new window");
  try {
    process.kill(launchedPid, "SIGTERM");
    await delay(2000);
    execFileSync("pkill", ["-f", `--user-data-dir=${profileDir}`], { stdio: "ignore" });
  } catch {
    // Already gone.
  }
} catch (error) {
  report.errors.push(error.stack || String(error));
  await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  await session.finish();
}

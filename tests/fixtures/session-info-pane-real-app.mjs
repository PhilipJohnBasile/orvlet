// Session info side pane in the source desktop app (specs/session-info-panel.md).
//
// A disposable profile with one scripted loopback model (no live model, no credentials), a
// disposable Git project with an AGENTS.md, and one disposable stdio MCP server:
//   1. A turn writes a file (approved once) and answers; the Tools landing's Session info card
//      opens the pane. Environment shows This Mac, the ~-abbreviated folder and the Git branch;
//      Context shows the provider-reported total, a runtime breakdown, the AGENTS.md memory file,
//      MCP tools of the fixture server and the distance to auto-compact; Connectors lists the
//      fixture server as connected; Outputs and Changes list the written file and its +lines.
//   2. A second turn starts a background command; Background tasks lists it with elapsed time and
//      Stop really cancels it.
//   3. Compact now sends the real compact command and the runtime compacts (the stored breakdown
//      is cleared, as specs/context-and-doctor.md says).
//   4. Collapsing a section with the keyboard hides its content.
//
// Theme: ORVLET_SESSION_INFO_THEME=light|dark (default light). Screenshots and receipt-<theme>.json
// land in ORVLET_TEST_OUT_DIR (default: <home>/evidence).
// Run via the machine lane:
//   lane.sh app <worker> -- node --import tsx tests/fixtures/session-info-pane-real-app.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { approveOnceIfAsked, desktopAppPath, launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

process.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const THEME = process.env.ORVLET_SESSION_INFO_THEME === "dark" ? "dark" : "light";
const root = fileURLToPath(new URL("../../", import.meta.url));
const PROMPT_WRITE = "Write the session notes";
const PROMPT_BACKGROUND = "Start the background sleeper";

const sideRequests = [];
let parentRequests = 0;
const model = await startFakeModel([], {
  reportPromptTokensFromBody: true,
  respondWithoutTools: (body) => {
    const sent = JSON.stringify(body.messages ?? []);
    sideRequests.push(sent.slice(0, 160));
    // Title requests stay on the harness default; only the compaction request gets a summary.
    if (/title/iu.test(sent.slice(0, 400))) return undefined;
    if (/summar/iu.test(sent)) {
      return { text: ["<summary>The user asked for session notes; notes.md was written; a background sleeper was started and stopped.</summary>"] };
    }
    return undefined;
  },
  respond: (body) => {
    parentRequests += 1;
    const messages = body.messages ?? [];
    const answered = new Set(messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id));
    const isNotice = (m) => m.role === "user" && /\[(?:SYSTEM NOTIFICATION|AUTOMATED (?:TASK|WORKFLOW) EVENT|AUTOMATED AGENT STATUS) - NOT USER INPUT\]/u.test(JSON.stringify(m.content ?? ""));
    const promptIndex = messages.findLastIndex((m) => m.role === "user" && !isNotice(m));
    const lastUser = JSON.stringify(messages[promptIndex]?.content ?? "");
    if (lastUser.includes(PROMPT_BACKGROUND)) {
      if (!answered.has("call_bash")) {
        return { toolCall: { id: "call_bash", name: "Bash", arguments: { command: "echo sleeper-ready; sleep 600", run_in_background: true, description: "Long sleeper" } } };
      }
      return { text: ["Sleeper started."] };
    }
    if (lastUser.includes(PROMPT_WRITE)) {
      if (!answered.has("call_write")) {
        return {
          toolCall: {
            id: "call_write",
            name: "Write",
            arguments: { file_path: join(fixture.workspace, "notes.md"), content: "# Session notes\n\n- one\n- two\n- three\n" },
          },
        };
      }
      return { text: ["Notes written."] };
    }
    return { text: ["Noted."] };
  },
});
const fixture = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
const directory = process.env.ORVLET_TEST_OUT_DIR ?? join(fixture.home, "evidence");
await mkdir(directory, { recursive: true });
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";

// Disposable Git project with an AGENTS.md (a memory file the runtime measures).
await writeFile(join(fixture.workspace, "package.json"), '{"scripts":{"test":"node --test"}}\n');
await writeFile(join(fixture.workspace, "AGENTS.md"), "# Fixture instructions\n\nKeep answers short. Use English.\n");
const git = (...args) =>
  execFileSync("git", ["-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", ...args], {
    cwd: fixture.workspace,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
git("init", "-q", "-b", "session-info-fixture");
git("add", ".");
git("commit", "-q", "-m", "fixture");

// One disposable stdio MCP server, configured for the user.
const mcpServer = join(fixture.home, "mcp-peer.mjs");
await copyFile(join(root, "tests/fixtures/skill-mcp-server.mjs"), mcpServer);
await writeFile(
  join(fixture.home, ".orvlet/cli/config.json"),
  JSON.stringify({ mcp: { servers: { "fixture-peer": { command: process.execPath, args: [mcpServer, join(fixture.home, "mcp-peer.jsonl")] } } } }),
);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    browserUseChromeEnabled: false,
    companionPetEnabled: false,
    voiceInputEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    themePreference: THEME === "dark" ? "orvlet-dark" : "orvlet-light",
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);

const report = {
  directory,
  theme: THEME,
  scope:
    "Source Electron app on a disposable profile -> real agent over stdio -> scripted loopback model and a disposable stdio MCP server; Session info pane read through the DOM",
  home: fixture.home,
  build: JSON.parse(await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8")),
  checks: [],
  errors: [],
  passed: false,
};
const save = () => writeFile(join(directory, `receipt-${THEME}.json`), JSON.stringify(report, null, 2));
const check = async (name, detail) => {
  report.checks.push(detail === undefined ? { name } : { name, ...detail });
  console.log(`[session-info-real-app] OK ${name}`);
  await save();
};

let app;
let page;
try {
  ({ app, page } = await launchDesktop(fixture, "Orvlet session info", { onApp: (started) => { app = started; } }));
  page.on("pageerror", (error) => report.errors.push(error.message));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1500, 1000));
  const paneLocator = () => page.getByTestId("session-info-pane").filter({ visible: true });
  const shot = async (name) => {
    await page.screenshot({ path: join(directory, `${name}-${THEME}.png`), timeout: 10_000 });
    const pane = paneLocator().first();
    if (await pane.isVisible().catch(() => false)) await pane.screenshot({ path: join(directory, `${name}-pane-${THEME}.png`), timeout: 10_000 }).catch(() => {});
  };
  const composer = page.getByTestId("v4-composer-input").filter({ visible: true }).first();
  const send = async (text) => {
    await composer.fill(text);
    await composer.press("Escape");
    await page.getByTestId("v4-composer-send").filter({ visible: true }).first().click();
  };

  // 1. A turn that writes a file, then the pane from the Tools landing.
  await send(PROMPT_WRITE);
  await waitFor(async () => {
    await approveOnceIfAsked(page).catch(() => false);
    return (await page.getByText("Notes written.", { exact: true }).count()) > 0;
  }, "the write turn's final message", 120_000);
  const toggle = page.getByTestId("side-pane-toggle").filter({ visible: true }).first();
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-label"))?.toLowerCase().includes("expand")) await toggle.click();
  const addTrigger = page.locator("[data-side-pane-add-tab-trigger]").filter({ visible: true }).first();
  if (await addTrigger.isVisible().catch(() => false)) {
    await addTrigger.click();
    await page.locator('[data-side-pane-add-item="session-info"]').click();
  } else {
    await page.locator('[data-side-pane-open-tab-item="session-info"]').first().click();
  }
  const pane = paneLocator();
  await pane.waitFor({ timeout: 20_000 });

  const text = (testId) => pane.getByTestId(testId).innerText({ timeout: 20_000 });
  assert.equal((await text("session-info-host")).trim(), "This Mac");
  assert.match(await text("session-info-folder-path"), /^~\//u, "the folder path is ~-abbreviated");
  assert.equal((await text("session-info-branch")).trim(), "session-info-fixture");
  const context = await waitFor(async () => {
    const percent = await pane.getByTestId("session-info-context-percent").innerText().catch(() => "");
    const categories = await pane.locator("[data-category]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-category")));
    return percent && categories.includes("messages") ? { percent, categories } : false;
  }, "the context section to show the runtime breakdown", 30_000);
  const contextText = await text("session-info-context");
  assert.match(contextText, /tokens until auto-compact/u, "the runtime reports the auto-compact threshold");
  assert.match(await text("session-info-memory-files"), /AGENTS\.md/u, "AGENTS.md is measured as a memory file");
  const mcpDisclosure = pane.getByTestId("session-info-mcp-tools");
  const mcpToolsListed = (await mcpDisclosure.count()) > 0;
  if (mcpToolsListed) {
    await mcpDisclosure.locator("button").first().click();
  }
  const connectors = await waitFor(async () => {
    const rows = await pane.locator("[data-connector]").evaluateAll((nodes) => nodes.map((node) => node.textContent ?? ""));
    return rows.length > 0 ? rows : false;
  }, "the connectors section to list the fixture MCP server", 30_000);
  assert.ok(connectors.some((row) => row.includes("fixture-peer")), `connectors: ${JSON.stringify(connectors)}`);
  const outputs = await waitFor(async () => {
    const rows = await pane.getByTestId("session-info-outputs").innerText().catch(() => "");
    return rows.includes("notes.md") ? rows : false;
  }, "the outputs section to list notes.md", 30_000);
  const changes = await waitFor(async () => {
    const value = await pane.getByTestId("session-info-changes").innerText().catch(() => "");
    return /\+\d+/u.test(value) ? value : false;
  }, "the changes section to show added lines", 30_000);
  await shot("01-session-info");
  await check("The pane shows environment, measured context with breakdown and detail, connectors, outputs and changes", {
    context,
    contextText,
    mcpToolsListed,
    connectors,
    outputs,
    changes,
  });

  // 2. A background command: listed with elapsed time, then stopped from the pane.
  await send(PROMPT_BACKGROUND);
  await page.getByText("Sleeper started.", { exact: true }).waitFor({ timeout: 120_000 });
  const taskRow = pane.locator('[data-background-task-key^="command:"]').first();
  await taskRow.waitFor({ timeout: 30_000 });
  await taskRow.scrollIntoViewIfNeeded();
  await page.waitForTimeout(2_200);
  const runningRow = await taskRow.innerText();
  assert.match(runningRow, /Long sleeper|sleep 600/u);
  assert.match(runningRow, /\d+s|\d+:\d\d/u, "elapsed time is shown");
  await shot("02-background-running");
  await taskRow.getByRole("button", { name: /^Stop / }).click();
  await waitFor(async () => (await pane.locator('[data-background-task-key^="command:"]').count()) === 0, "the stopped command to leave the running list", 30_000);
  const finished = await pane.getByTestId("session-info-finished-count").innerText({ timeout: 10_000 }).catch(() => "");
  await check("A background command shows elapsed time and Stop cancels it", { runningRow, finished });

  // 3. Compact now: the real compact command; the runtime clears the stored breakdown.
  const compactButton = pane.getByTestId("session-info-compact-now");
  const beforePercent = await pane.getByTestId("session-info-context-percent").innerText();
  await compactButton.click();
  const compacted = await waitFor(async () => {
    const body = await pane.getByTestId("session-info-context").innerText().catch(() => "");
    return /breakdown appears after the next reply/u.test(body) && (await compactButton.isEnabled()) ? body : false;
  }, "the compaction to finish and clear the breakdown", 90_000);
  await shot("03-after-compact");
  await check("Compact now runs the real compaction; the stale breakdown is cleared", {
    beforePercent,
    afterPercent: await pane.getByTestId("session-info-context-percent").innerText(),
    compacted,
    sideRequests: sideRequests.length,
  });

  // 4. Keyboard collapse of a section.
  const contextToggle = pane.locator('[data-session-info-toggle="context"]');
  await contextToggle.focus();
  await page.keyboard.press("Enter");
  await waitFor(async () => (await contextToggle.getAttribute("aria-expanded")) === "false", "the context section to collapse", 5_000);
  assert.equal(await pane.getByTestId("session-info-context").count(), 0);
  await shot("04-collapsed");
  await page.keyboard.press("Space");
  await waitFor(async () => (await contextToggle.getAttribute("aria-expanded")) === "true", "the context section to expand", 5_000);
  await check("Sections collapse and expand from the keyboard");

  assert.deepEqual(report.errors, [], "no page errors");
  assert.equal(await quitDesktop(app), 0);
  app = undefined;
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.sideRequests = sideRequests;
  report.parentRequests = parentRequests;
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(directory, `failure-${THEME}.png`), timeout: 5_000 }).catch(() => {});
    await writeFile(join(directory, `failure-ui-${THEME}.txt`), await page.locator("body").innerText({ timeout: 3_000 }).catch(() => ""));
  }
} finally {
  if (app) {
    await quitDesktop(app).catch(() => {});
    try {
      const child = app.process();
      if (child && child.exitCode === null) child.kill("SIGKILL");
    } catch {
      // The Playwright connection is already gone; nothing left to stop from here.
    }
  }
  await model.close().catch(() => {});
  await save();
  console.log(JSON.stringify({ passed: report.passed, theme: THEME, directory, checks: report.checks.length, failure: report.failure?.split("\n")[0] }));
  // Evidence lives in ORVLET_TEST_OUT_DIR; the disposable profile is removed after a passing run.
  if (process.env.ORVLET_TEST_OUT_DIR && report.passed) await fixture.cleanup().catch(() => {});
}
if (!report.passed) process.exitCode = 1;

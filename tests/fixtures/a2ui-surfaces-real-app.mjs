// Real built-desktop acceptance for A2UI surfaces (specs/a2ui-surfaces.md). Starts the built Orvlet app
// (packages/desktop/out) with a disposable home, its own Local Host and agent, a scripted loopback
// model, and the original stdio MCP fixture tests/fixtures/a2ui-fixture-mcp-server.mjs. Run:
//   node --import tsx tests/fixtures/a2ui-surfaces-real-app.mjs
// Screenshots go to docs/parity-workstreams/receipts/genui-native-20261020/ (d-*.png); the receipt
// JSON is written there too. Nothing leaves the disposable home except those files.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchWave20Desktop, waitFor } from "./wave20-editor-library-helpers.mjs";
import { MIXED_MESSAGES } from "./a2ui-fixture-mcp-server.mjs";

const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
const desktopPath = join(sourceRoot, "packages/desktop");
const output = process.env.ORVLET_FIXTURE_OUTPUT ?? join(sourceRoot, "docs/parity-workstreams/receipts/genui-native-20261020");
await mkdir(output, { recursive: true });
const model = await startFakeModel([]);
const fixture = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full", contextWindow: 128_000 } });
const { home, workspace } = fixture;
await writeFile(
  join(home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: workspace, workspacePurpose: "project" }],
    recentProjects: [workspace],
  }),
);
const calls = join(home, "a2ui-calls.jsonl");
await writeFile(calls, "");
await mkdir(join(home, ".orvlet/cli"), { recursive: true });
await writeFile(
  join(home, ".orvlet/cli/config.json"),
  JSON.stringify({
    mcp: {
      servers: {
        a2ui: {
          type: "stdio",
          command: process.execPath,
          args: [fileURLToPath(new URL("./a2ui-fixture-mcp-server.mjs", import.meta.url))],
          env: { A2UI_FIXTURE_CALL_LOG: calls },
        },
      },
    },
  }),
);
const callLog = async () => (await readFile(calls, "utf8")).split("\n").filter(Boolean);
const report = {
  scope: "Built source Electron app, own Local Host/agent, scripted loopback model, original stdio MCP fixture; no model-quality claim",
  home,
  checks: [],
  pageErrors: [],
  screenshots: [],
  passed: false,
};
const check = (text) => {
  report.checks.push(text);
  console.log(`a2ui-check: ${text}`);
};
const logs = [];
let app;
let page;
let pid;
const kill = () => {
  if (!pid) return;
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // already gone
    }
  }
};
const watchdog = setTimeout(kill, 420_000);
process.once("exit", kill);
const composer = () => page.getByTestId("v4-composer-input").last();
async function submit(text) {
  await composer().fill(text);
  await page.getByTestId("v4-composer-send").last().click();
}
/** Allows each approval that appears (once) until the answer text shows; returns how many were allowed. */
async function approveUntil(done, timeout = 90_000) {
  const end = Date.now() + timeout;
  let approvals = 0;
  while (Date.now() < end) {
    if (await page.getByText(done, { exact: true }).count()) return approvals;
    const option = page.getByTestId("permission-panel").locator('[data-permission-option-kind="allowOnce"]');
    if (await option.count()) {
      await option.first().focus().catch(() => {});
      await option.first().press("Enter").catch(() => {});
      approvals += 1;
      await delay(300);
    }
    await delay(150);
  }
  throw new Error(`Timed out waiting for "${done}"`);
}
const reply = (text) => page.getByText(text, { exact: true }).last().waitFor({ timeout: 60_000 });
async function openHistory() {
  const triggers = page.locator('[data-testid^="chat-assistant-history-trigger"][aria-expanded="false"]');
  for (let index = (await triggers.count()) - 1; index >= 0; index--) await triggers.nth(index).click().catch(() => {});
}
async function shoot(name, locator) {
  const path = join(output, name);
  await (locator ?? page).screenshot({ path });
  report.screenshots.push(path);
}
async function setTheme(theme) {
  await app.evaluate(({ nativeTheme }, value) => {
    nativeTheme.themeSource = value;
  }, theme === "light" ? "light" : "dark");
  await page.emulateMedia({ colorScheme: theme });
  await waitFor(async () => (await page.evaluate(() => document.documentElement.classList.contains("dark"))) === (theme === "dark"), `${theme} theme`);
  await delay(400);
}

try {
  app = await launchWave20Desktop({ fixture, sourceRoot, desktopPath, name: "Orvlet a2ui", launchTimeoutMs: 180_000, onApp: (launched) => (pid = launched.process().pid) });
  app.process().stdout.on("data", (chunk) => logs.push(String(chunk)));
  app.process().stderr.on("data", (chunk) => logs.push(String(chunk)));
  page = await waitFor(async () => {
    for (const candidate of app.windows()) if (await candidate.getByTestId("v4-composer-input").count().catch(() => 0)) return candidate;
    return false;
  }, "the real desktop window", 90_000);
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  check("Built Orvlet desktop window opened with an isolated home, profile and loopback provider");

  // 1. An MCP tool returns an A2UI surface as an embedded application/json+a2ui resource.
  model.script.push({ toolCall: { id: "a2ui-order", name: "mcp__a2ui__order_form", arguments: {} } }, { text: ["The order form is ready."] });
  await submit("Show me the coffee order form.");
  report.approvals = await approveUntil("The order form is ready.");
  await openHistory();
  const surface = page.getByTestId("a2ui-surface-block").first();
  await surface.waitFor();
  const text = await surface.innerText();
  for (const expected of ["From A2ui", "Coffee order", "Espresso", "$2.50", "Flat white", "$3.75", "Several cups", "Enter your name to order"])
    assert.ok(text.includes(expected), `surface shows ${expected}`);
  assert.equal(await surface.getByRole("button", { name: "Place order" }).isDisabled(), true);
  check("A real stdio MCP result's A2UI resource renders as a native surface under the MCP row, labelled with its server, with template list, currency, pluralization and a failing check disabling the button");
  await setTheme("light");
  await surface.scrollIntoViewIfNeeded();
  await shoot("d-a2ui-mcp-surface-light.png", surface);

  // 2. Inputs bind to the surface's local data model.
  await surface.getByLabel("Your name").fill("Ada");
  await waitFor(async () => (await surface.innerText()).includes("Hello Ada, pick your drink."), "formatString follows the binding");
  await surface.getByRole("radio", { name: "Large" }).check();
  await surface.getByLabel("Oat milk").click();
  const slider = surface.getByLabel("Cups");
  await slider.focus();
  await slider.press("Home");
  await waitFor(async () => (await surface.innerText()).includes("One cup"), "slider updates pluralize");
  assert.equal(await surface.getByRole("button", { name: "Place order" }).isEnabled(), true);
  check("Text field, choice picker, checkbox and slider write to the surface's data model; bound text and checks update locally");
  const turnsBefore = model.turnRequests.length;
  assert.equal((await callLog()).length, 1, "only the model's one tool call reached the server");

  // 3. An event action prepares an editable draft; nothing is sent.
  await surface.getByRole("button", { name: "Place order" }).click();
  await waitFor(async () => (await composer().innerText().catch(() => "")).includes('A2UI action "place_order"'), "action draft in composer", 30_000);
  const draft = await composer().innerText();
  report.draft = draft;
  assert.ok(draft.includes("customer: Ada"));
  assert.ok(draft.includes('size: ["l"]'));
  assert.ok(draft.includes("cups: 1"));
  assert.ok(!draft.includes("A2UI_FIXTURE_UNFORWARDED_VALUE"), "the rest of the data model is not forwarded");
  await delay(1_500);
  assert.equal(model.turnRequests.length, turnsBefore, "pressing the button sends nothing to the model");
  assert.equal((await callLog()).length, 1, "pressing the button calls no tool");
  check("Place order puts an editable draft with only the action's resolved context in the composer; no model request and no tool call follow");
  await shoot("d-a2ui-action-draft-light.png");
  await setTheme("dark");
  await surface.scrollIntoViewIfNeeded();
  await shoot("d-a2ui-mcp-surface-dark.png", surface);
  await setTheme("light");

  // 4. An a2ui fence in the answer text (the form ACP agents' resources arrive in) with refusals.
  await composer().fill("");
  model.script.push({ text: ["Here is the shop front.\n\n```a2ui\n", `${JSON.stringify(MIXED_MESSAGES)}\n`, "```\n\nThat is all."] });
  await submit("Show the shop front.");
  await reply("That is all.");
  const fenced = page.getByTestId("a2ui-surface-block").last();
  await fenced.waitFor();
  const fencedText = await fenced.innerText();
  for (const expected of ["From this answer", "Video is not shown in Orvlet", "Remote image not loaded (images.example.com)", "Missing component missing", "which Orvlet does not render", "Unsupported A2UI version"])
    assert.ok(fencedText.includes(expected), `fenced surface shows ${expected}`);
  assert.equal(await fenced.locator("img").count(), 0, "no remote image element");
  check("An a2ui fence in the assistant answer renders in assistant scope; unsupported components, remote images, a foreign catalog and a v0.8 message are refused visibly");
  await fenced.scrollIntoViewIfNeeded();
  await shoot("d-a2ui-fence-refusals-light.png", fenced);
  await setTheme("dark");
  await fenced.scrollIntoViewIfNeeded();
  await shoot("d-a2ui-fence-refusals-dark.png", fenced);
  await setTheme("light");
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = error.stack ?? String(error);
  report.ui = await page?.locator("body").innerText().catch(() => "unavailable");
  await page?.screenshot({ path: join(home, "failure.png") }).catch(() => {});
  process.exitCode = 1;
} finally {
  if (app) {
    const child = app.process();
    void app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, "app exit", 30_000).catch(() => {});
  }
  kill();
  clearTimeout(watchdog);
  process.off("exit", kill);
  await model.close();
  report.modelTurns = model.turnRequests.length;
  report.toolCalls = (await callLog().catch(() => [])).length;
  await writeFile(join(output, "d-a2ui-electron-receipt.json"), `${JSON.stringify({ ...report, home: "<disposable>", ui: report.ui ? "(see failure)" : undefined }, null, 2)}\n`);
  await writeFile(join(home, "app.log"), logs.join(""));
  console.log("Receipt:", join(output, "d-a2ui-electron-receipt.json"), "passed:", report.passed, "home:", home);
}

// Synthetic recognized-layout ZIP; real source Electron UI, Local Host and durable task owner.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { chmod, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { packZip } from "../mcp-bundle-test-helpers.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");
const model = await startFakeModel([]);
const fixture = await createAcpHome(model.port),
  directory = fixture.home;
const source = join(directory, ("Claude synthetic export " + String.fromCodePoint(0x96ea) + ".zip")),
  invalid = join(directory, "unsafe.zip");
const bytes = packZip([
  {
    path: "export/conversations.json",
    data: JSON.stringify([
      {
        uuid: "tree",
        name: "Tree fixture",
        chat_messages: [
          {
            uuid: "q",
            parent_message_uuid: null,
            sender: "human",
            text: ("Historical Unicode question " + String.fromCodePoint(0x96ea)),
          },
          {
            uuid: "a",
            parent_message_uuid: "q",
            sender: "assistant",
            text: "Alternative alpha, saved history.",
          },
          {
            uuid: "b",
            parent_message_uuid: "q",
            sender: "assistant",
            content: [
              { type: "text", text: "Alternative beta, saved history." },
              { type: "tool_use", name: "Bash", input: { command: "touch must-not-execute" } },
            ],
          },
        ],
      },
      {
        uuid: "unsupported",
        name: "Unsupported image-only conversation",
        chat_messages: [
          {
            uuid: "x",
            sender: "human",
            content: [{ type: "image", url: "https://never-fetch.invalid/a.png" }],
          },
        ],
      },
    ]),
  },
  { path: "account.json", data: JSON.stringify({ private: "ACCOUNT_DATA_MUST_NOT_APPLY" }) },
]);
await writeFile(source, bytes);
await chmod(source, 0o444);
await writeFile(
  invalid,
  packZip([
    { path: "conversations.json", data: "[]" },
    { path: "../must-not-extract", data: "x" },
  ]),
);
await writeFile(
  join(directory, ".orvlet/v2/provider_config.json"),
  JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [] },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  }),
);
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false, settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
    ],
    recentProjects: [fixture.workspace],
  }),
);
const report = {
  directory,
  source,
  sourceSha256: createHash("sha256").update(bytes).digest("hex"),
  checks: [],
  processes: [],
  errors: [],
  passed: false,
};
let app, page, pid;
const logs = [];
const kill = () => {
  if (pid) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
};
const watchdog = setTimeout(kill, 240_000);
process.once("exit", kill);
async function waitFor(read, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await read()) return;
    await delay(75);
  }
  throw Error(`Timed out: ${label}`);
}
async function launch() {
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: {
      ...fixture.env,
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet Claude import ${process.pid}`,
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 45_000,
  });
  pid = app.process().pid;
  assert.ok(!report.processes.includes(pid));
  report.processes.push(pid);
  app.process().stdout.on("data", (data) => logs.push(String(data)));
  app.process().stderr.on("data", (data) => logs.push(String(data)));
  page = await app.firstWindow();
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.getByTestId(`workspace-item-${fixture.workspace}`).waitFor({ timeout: 45_000 });
}
async function quit() {
  const child = app.process();
  void app.evaluate(({ app }) => app.quit()).catch(() => {});
  await waitFor(
    () => child.exitCode !== null || child.signalCode !== null,
    "normal application quit",
  );
  assert.equal(child.exitCode, 0);
  assert.equal(child.signalCode, null);
  kill();
  pid = undefined;
  app = undefined;
}
async function choose(path) {
  const row = page.getByTestId(`workspace-item-${fixture.workspace}`);
  await row.hover();
  await row.getByRole("button", { name: "More", exact: true }).click();
  await page.getByTestId("project-menu-import-task").click();
  await app.evaluate(({ dialog }, selectedPath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selectedPath] });
  }, path);
  await page.getByTestId("import-task-choose").click();
}
const taskKeys = async () => [
  ...new Set(
    await page
      .locator("[data-task-item-key]")
      .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-task-item-key"))),
  ),
];
try {
  console.log("Claude data-export acceptance directory:", directory);
  await launch();
  await choose(source);
  await page.getByTestId("claude-export-preview").waitFor({ timeout: 35_000 });
  const preview = page.getByTestId("claude-export-preview");
  assert.equal(await preview.getByTestId("claude-export-row").count(), 3);
  assert.equal(await preview.locator('input[type="checkbox"]:checked').count(), 0);
  assert.equal(await preview.locator('input[type="checkbox"]:disabled').count(), 1);
  await preview.getByText("Text excerpt and import notes", { exact: true }).nth(1).click();
  await preview
    .getByText("Tool records omitted; artifacts are not reconstructed: 1.", { exact: true })
    .waitFor();
  await page.screenshot({ path: join(directory, "review-branches.png"), fullPage: true });
  assert.equal(model.turnRequests.length, 0);
  report.checks.push(
    "Actual project menu and selected ZIP → real Host inspection → two distinct selectable branches and one visibly unavailable conversation; no provider configured",
  );
  await page.getByTestId("claude-export-select-all").click();
  assert.equal(await preview.locator('input[type="checkbox"]:checked').count(), 2);
  await page.getByTestId("claude-export-import").evaluate((button) => {
    button.click();
    button.click();
  });
  await waitFor(
    async () => (await page.getByTestId("claude-export-created").count()) === 2,
    "two persisted branch receipts",
  );
  await page.getByTestId("claude-export-import").click();
  await waitFor(
    () => page.getByTestId("claude-export-import").isEnabled(),
    "receipt retry completes",
  );
  await waitFor(
    async () => (await taskKeys()).length === 2,
    "exactly two sidebar tasks after rapid submission and retry",
  );
  const keys = await taskKeys();
  report.taskKeys = keys;
  report.checks.push(
    "Rapid double submission and explicit retry reuse the same two durable tasks without duplication",
  );
  await page.screenshot({ path: join(directory, "import-receipts.png"), fullPage: true });
  await page
    .getByTestId("claude-export-created")
    .first()
    .getByRole("button", { name: "Open task", exact: true })
    .click();
  await page.getByText("Alternative alpha, saved history.", { exact: true }).waitFor();
  assert.equal(
    await page.getByText("Alternative beta, saved history.", { exact: true }).count(),
    0,
  );
  await page
    .getByText(/Imported from Claude conversation export/)
    .first()
    .waitFor();
  report.checks.push(
    "Explicit Open task shows the real untrusted-history notice and alpha branch without beta concatenation",
  );
  await choose(invalid);
  await page.getByText(/The ZIP is corrupt or uses unsafe entries/).waitFor();
  assert.equal(await page.getByTestId("claude-export-preview").count(), 0);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.deepEqual(await readFile(source), bytes);
  assert.ok(!(await readdir(directory)).includes("must-not-extract"));
  assert.ok(!(await readdir(fixture.workspace)).includes("must-not-execute"));
  assert.equal(model.turnRequests.length, 0);
  report.checks.push(
    "Traversal ZIP visibly refuses; selected source bytes remain unchanged, no archive extraction, tool execution or model turn",
  );
  await quit();
  await launch();
  await waitFor(
    async () => (await taskKeys()).length === 2,
    "both imported tasks restore in fresh process",
  );
  assert.deepEqual((await taskKeys()).sort(), [...keys].sort());
  const beta = page.locator("[data-task-item-key]").filter({ hasText: "branch 2 of 2" }).first();
  await beta.click();
  await page.getByText("Alternative beta, saved history.", { exact: true }).waitFor();
  assert.equal(
    await page.getByText("Alternative alpha, saved history.", { exact: true }).count(),
    0,
  );
  await page.getByText(("Historical Unicode question " + String.fromCodePoint(0x96ea)), { exact: true }).waitFor();
  await page.screenshot({ path: join(directory, "restored-beta-history.png"), fullPage: true });
  assert.equal(model.turnRequests.length, 0);
  assert.deepEqual(report.errors, []);
  report.checks.push(
    "A genuinely new Electron process restores the same task IDs and independent beta transcript with no provider configured",
  );
  report.passed = true;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  process.exitCode = 1;
  await page?.screenshot({ path: join(directory, "failure.png"), fullPage: true }).catch(() => {});
  report.ui = await page
    ?.locator("body")
    .innerText()
    .catch(() => "unavailable");
} finally {
  if (app) await quit().catch(() => {});
  kill();
  clearTimeout(watchdog);
  process.off("exit", kill);
  await model.close();
  report.modelTurns = model.turnRequests.length;
  report.limitations =
    "Source Electron build on macOS; synthetic recognized-schema ZIP, not a vendor-produced account archive. Actual task owner and process restart exercised; no claim for unknown historical/future formats, packaged release or remote import.";
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  await writeFile(join(directory, "process.log"), logs.join(""));
  console.log(JSON.stringify(report, null, 2));
}

// Actual terminal clip CRUD, placeholders and insertion against a disposable real shell.
// Insertion must leave the command inert; a separate explicit Return proves the same command works.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, access, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import {
  assertWave20GuardedSources,
  launchWave20Desktop,
  prepareWave20Home,
  verifyWave20Build,
  verifyWave20Isolation,
  waitFor,
  WAVE20_TERMINAL_SOURCE_PATHS,
} from "./wave20-editor-library-helpers.mjs";

assert.equal(process.platform, "darwin");
const root = fileURLToPath(new URL("../../", import.meta.url));
const desktopPath = resolve(
  process.env.ORVLET_WAVE20_DESKTOP_DIR ?? join(root, "packages/desktop"),
);
const output = resolve(
  process.env.ORVLET_FIXTURE_OUTPUT ?? (await mkdtemp(join(tmpdir(), "orvlet-terminal-clips-"))),
);
await mkdir(output, { recursive: true });
const model = await startFakeModel([]);
const fixture = await prepareWave20Home(
  model.port,
  "terminal-clips-notes.txt",
  "Disposable clip probe\n",
);
const marker = join(fixture.workspace, "clip-executed.txt");
const ready = join(fixture.workspace, "shell-ready.txt");
const title = "Wave20 inert terminal clip";
const rendered = "printf 'CLIP_EXPLICIT_RETURN' > '" + marker + "'";
const content = "printf '" + "$" + "{1:result}' > '" + "$" + "{2:path}'";
const terminalSources = WAVE20_TERMINAL_SOURCE_PATHS;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function assetManifest(directory, prefix = "") {
  const hashes = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const key = prefix + entry.name;
    // Type-check caches are rewritten by any `tsc` of the checkout and never loaded by the app.
    if (entry.isDirectory()) Object.assign(hashes, await assetManifest(path, key + "/"));
    else if (entry.isFile() && !entry.name.endsWith(".tsbuildinfo")) hashes[key] = hash(await readFile(path));
  }
  return hashes;
}
const report = {
  row: 1053,
  scope:
    "Actual source Electron clip create/search/scope/placeholder/preview/edit/delete and real PTY insertion without Return; separate explicit Return control.",
  referenceMatched: false,
  capabilityAccepted: false,
  passed: false,
  checks: [],
  pageErrors: [],
  limitations: [
    "No remote editor/Host qualification.",
    "No installed or released-package qualification.",
    "No external provider or agent turn.",
  ],
};
let app;
let appChild;
let page;
const exists = async (path) =>
  access(path).then(
    () => true,
    () => false,
  );
const snapshot = async () =>
  writeFile(join(output, "run.json"), JSON.stringify(report, null, 2) + "\n");
const killOwnedApp = () => {
  const pid = appChild?.pid;
  if (!pid || appChild.exitCode !== null || appChild.signalCode !== null) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
};
process.once("exit", killOwnedApp);
const watchdog = setTimeout(killOwnedApp, 180_000);
async function openClips() {
  await page.getByRole("button", { name: "Terminal tools", exact: true }).click();
  await page.getByRole("menuitem", { name: "Clips…", exact: true }).click();
  const picker = page.getByTestId("terminal-clips");
  await picker.waitFor();
  return picker;
}
try {
  report.build = await verifyWave20Build({ sourceRoot: root, desktopPath });
  report.terminalCandidate = await assertWave20GuardedSources({
    sourceRoot: root,
    builtCommit: report.build.buildCommit,
    buildTime: report.build.buildTime,
    paths: terminalSources,
    label: "Terminal source",
  });
  report.terminalSourceHashes = {};
  for (const path of terminalSources)
    report.terminalSourceHashes[path] = hash(await readFile(join(root, path)));
  report.generatedAssetHashes = await assetManifest(join(desktopPath, "out"), "out/");
  report.fixtureHashes = {};
  for (const path of [
    "tests/fixtures/wave20-terminal-clips-acceptance.mjs",
    "tests/fixtures/wave20-editor-library-helpers.mjs",
  ]) {
    report.fixtureHashes[path] = createHash("sha256")
      .update(await readFile(join(root, path)))
      .digest("hex");
  }
  app = await launchWave20Desktop({
    fixture,
    sourceRoot: root,
    desktopPath,
    name: "Wave20 terminal clips",
  });
  appChild = app.process();
  page = await waitFor(
    async () => {
      for (const window of app.windows()) {
        if (
          await window
            .getByTestId("v4-composer-input")
            .count()
            .catch(() => 0)
        )
          return window;
      }
      return false;
    },
    "workspace window",
    60_000,
  );
  page.setDefaultTimeout(25_000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  report.isolation = await verifyWave20Isolation(app, fixture);
  await page.getByTestId("terminal-toggle").click();
  const terminal = page.locator("section[data-testid='terminal']");
  await terminal.waitFor();
  const input = terminal.locator(".xterm-helper-textarea").first();
  await input.waitFor({ state: "attached" });
  await input.focus();
  await page.keyboard.type("export PS1='wave20> '; clear; printf 'SHELL_READY' > '" + ready + "'");
  await page.keyboard.press("Enter");
  await waitFor(
    async () => (await exists(ready)) && (await readFile(ready, "utf8")) === "SHELL_READY",
    "real shell control command",
  );
  let picker = await openClips();
  await picker.getByRole("button", { name: "New clip", exact: true }).click();
  await picker.getByLabel("Clip title", { exact: true }).fill(title);
  await picker.getByLabel("Clip content", { exact: true }).fill(content);
  await picker.getByLabel("Where the clip is offered", { exact: true }).selectOption("terminal");
  await picker.getByLabel("Trigger", { exact: true }).fill("wave20-inert");
  await picker.getByRole("button", { name: "Save clip", exact: true }).click();
  await picker.getByLabel("Search clips", { exact: true }).fill(title);
  const item = picker.getByTestId("terminal-clip-item").filter({ hasText: title });
  await item.waitFor();
  await picker.getByRole("button", { name: "Editor", exact: true }).click();
  assert.equal(
    await picker.getByTestId("terminal-clip-item").count(),
    0,
    "terminal-scoped clip is absent from editor scope",
  );
  await picker.getByRole("button", { name: "Terminal", exact: true }).click();
  await item.waitFor();
  await item.click();
  await picker.getByLabel("result", { exact: true }).fill("CLIP_EXPLICIT_RETURN");
  await picker.getByLabel("path", { exact: true }).fill(marker);
  assert.equal((await picker.getByTestId("terminal-clip-preview").innerText()).trim(), rendered);
  await picker.getByRole("button", { name: "Insert", exact: true }).click();
  await picker.waitFor({ state: "hidden" });
  await waitFor(
    () => page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea")),
    "terminal focus after picker close",
  );
  await page.waitForTimeout(1000);
  assert.equal(
    await exists(marker),
    false,
    "clip insertion sends no Return and executes no command",
  );
  await page.screenshot({ path: join(output, "terminal-clip-inert.png"), fullPage: true });
  // This is a new deliberate user action, after the no-execution assertion.
  await page.keyboard.press("Enter");
  await waitFor(
    async () =>
      (await exists(marker)) && (await readFile(marker, "utf8")) === "CLIP_EXPLICIT_RETURN",
    "explicit Return executes the exact inserted command",
  );
  await page.screenshot({
    path: join(output, "terminal-clip-explicit-return.png"),
    fullPage: true,
  });
  picker = await openClips();
  await picker.getByLabel("Search clips", { exact: true }).fill(title);
  await picker.getByTestId("terminal-clip-item").filter({ hasText: title }).click();
  await picker.getByRole("button", { name: "Edit", exact: true }).click();
  await picker.getByLabel("Clip title", { exact: true }).fill(title + " edited");
  await picker.getByRole("button", { name: "Save clip", exact: true }).click();
  await picker.getByLabel("Search clips", { exact: true }).fill(title + " edited");
  await picker
    .getByTestId("terminal-clip-item")
    .filter({ hasText: title + " edited" })
    .click();
  await picker.getByRole("button", { name: "Delete", exact: true }).click();
  await picker.getByRole("button", { name: "Delete clip", exact: true }).click();
  await waitFor(
    async () => (await picker.getByTestId("terminal-clip-item").count()) === 0,
    "deleted clip absent",
  );
  assert.equal(model.turnRequests.length, 0);
  assert.deepEqual(report.pageErrors, []);
  assert.deepEqual(
    await assetManifest(join(desktopPath, "out"), "out/"),
    report.generatedAssetHashes,
  );
  for (const [path, expected] of Object.entries(report.terminalSourceHashes))
    assert.equal(hash(await readFile(join(root, path))), expected);
  report.checks.push({
    name: "Real PTY readiness; persisted clip CRUD, search, placeholders and preview; inert insertion/focus; explicit Return control",
    passed: true,
  });
  report.passed = true;
} catch (error) {
  report.failure = String(error?.stack ?? error);
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
    report.failureText = await page
      .locator("body")
      .innerText()
      .catch(() => "");
  }
} finally {
  await snapshot();
  if (app) {
    const child = appChild;
    await app.evaluate(({ app }) => app.quit()).catch(() => {});
    await waitFor(
      () => child.exitCode !== null || child.signalCode !== null,
      "Electron exit",
      30_000,
    ).catch(killOwnedApp);
    await app.close().catch(killOwnedApp);
  }
  clearTimeout(watchdog);
  process.removeListener("exit", killOwnedApp);
  killOwnedApp();
  await model.close();
  await fixture.cleanup();
}
console.log(
  JSON.stringify({
    row: 1053,
    passed: report.passed,
    checks: report.checks,
    failure: report.failure,
  }),
);
if (!report.passed) process.exitCode = 1;

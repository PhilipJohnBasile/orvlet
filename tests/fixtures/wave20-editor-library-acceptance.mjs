// Actual Electron acceptance for row 592's searched recommendation chip and row 1053's editor
// clip insertion. The Hugging Face response is live and anonymous; the disposable local project
// and scripted provider are used only to open the app and are never sent a model turn.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import {
  launchWave20Desktop,
  prepareWave20Home,
  verifyWave20Build,
  verifyWave20Isolation,
  waitFor,
  waitForWave20EditorFocus,
} from "./wave20-editor-library-helpers.mjs";

assert.equal(process.platform, "darwin", "This acceptance fixture is scoped to macOS");

const root = fileURLToPath(new URL("../../", import.meta.url));
const sourceRoot = resolve(process.env.ORVLET_WAVE20_SOURCE_ROOT ?? root);
const desktopPath = resolve(
  process.env.ORVLET_WAVE20_DESKTOP_DIR ?? join(sourceRoot, "packages/desktop"),
);
const output = resolve(
  process.env.ORVLET_FIXTURE_OUTPUT ?? (await mkdtemp(join(tmpdir(), "orvlet-wave20-acceptance-"))),
);
await mkdir(output, { recursive: true });
const selectedCase = process.env.ORVLET_WAVE20_CASE ?? "all";
assert.ok(
  ["library", "editor", "all"].includes(selectedCase),
  "ORVLET_WAVE20_CASE is library, editor, or all",
);
const selectedRows =
  selectedCase === "all" ? [592, 1053] : [selectedCase === "library" ? 592 : 1053];

const modelQuery = "SmolLM2-135M-Instruct";
const fileName = "wave20-clip-note.txt";
const originalText = "Before: WAVE20_SELECTED_TEXT :After";
const selectedText = "WAVE20_SELECTED_TEXT";
const clipText =
  'try {\n  // perform operation\n} catch (error) {\n  logger.error("Operation failed", { error });\n  throw error;\n}';
const insertedText = originalText.replace(selectedText, clipText);
const model = await startFakeModel([]);
const fixture = await prepareWave20Home(model.port, fileName, originalText);
const report = {
  selectedCase,
  rows: selectedRows,
  scope: {
    ...(selectedRows.includes(592)
      ? {
          row592:
            "Unpackaged source Electron, live anonymous Hugging Face search, visible current-result recommendation and exact source-correct Details read; no download.",
        }
      : {}),
    ...(selectedRows.includes(1053)
      ? {
          row1053:
            "Unpackaged source Electron, local disposable project, real Files tree and FileEditor clip insertion, visible unsaved buffer and Undo.",
        }
      : {}),
  },
  limitations: [
    ...(selectedRows.includes(592)
      ? [
          "The Model Library uses the live public Hugging Face catalog at run time; this fixture does not qualify other catalog results or any ModelScope flow.",
        ]
      : []),
    ...(selectedRows.includes(1053)
      ? [
          "The editor case is a local project. It does not qualify an actual remote workspace connection or remote file Host or the terminal clip insertion path.",
        ]
      : []),
    "The fixture does not download or load a model, use an external inference provider, send agent messages, or inspect user data.",
    "This is an unpackaged Electron source-build acceptance, not an installed, signed, notarized, or released-package gate.",
  ],
  output,
  home: fixture.home,
  project: fixture.workspace,
  fileName,
  phase: "prepared",
  checks: [],
  pageErrors: [],
  passed: false,
};

let app;
let page;
let appPid;
const logs = [];

function killAppGroup() {
  if (!appPid) return;
  try {
    process.kill(-appPid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") {
      try {
        process.kill(appPid, "SIGKILL");
      } catch (fallbackError) {
        if (fallbackError.code !== "ESRCH") throw fallbackError;
      }
    }
  }
}

process.once("exit", killAppGroup);
const watchdog = setTimeout(killAppGroup, 240_000);

async function checkpoint(phase) {
  report.phase = phase;
  await writeFile(join(output, "run.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`wave20 phase: ${phase}`);
}

async function launch(name) {
  app = await launchWave20Desktop({ fixture, sourceRoot, desktopPath, name });
  appPid = app.process().pid;
  page = await waitFor(
    async () => {
      for (const candidate of app.windows()) {
        if (
          await candidate
            .getByTestId("v4-composer-input")
            .count()
            .catch(() => 0)
        ) {
          return candidate;
        }
      }
      return false;
    },
    "real desktop workspace window",
    60_000,
  );
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") logs.push(`renderer: ${message.text()}`);
  });
  (report.isolation ??= []).push({ name, ...(await verifyWave20Isolation(app, fixture)) });
  return page;
}

async function quit() {
  if (!app) return;
  const child = app.process();
  await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await waitFor(
    () => child.exitCode !== null || child.signalCode !== null,
    "clean Electron shutdown",
    30_000,
  );
  assert.equal(child.exitCode, 0, "source Electron exits cleanly");
  await app.close().catch(() => {});
  killAppGroup();
  app = undefined;
  page = undefined;
  appPid = undefined;
}

function editorText() {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="file-editor-content"] .cm-line')]
      .map((line) => line.textContent)
      .join("\n"),
  );
}

async function runLibraryAcceptance() {
  await launch("Wave 20 model library acceptance");
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId("settings-section-nav-modelLibrary").click();
  await page.getByTestId("model-library-tab-browse").click();
  const browse = page.getByTestId("model-library-browse");
  await browse.waitFor();
  assert.equal(await page.getByTestId("model-recommendation-chip").count(), 0);
  assert.equal((await page.getByTestId("model-library-source").innerText()).trim(), "Hugging Face");
  assert.equal((await page.getByTestId("model-library-format").innerText()).trim(), "MLX");

  await page.getByTestId("model-library-estimate-context").click();
  await page.getByRole("option", { name: "4K context", exact: true }).click();
  await page.getByTestId("model-library-search-input").fill(modelQuery);
  await page.getByTestId("model-library-search").click();

  const chip = page.getByTestId("model-recommendation-chip").first();
  await waitFor(async () => (await chip.count()) > 0, "live searched fit recommendation", 120_000);
  const repository = await chip.getAttribute("data-repository");
  assert.ok(repository, "recommendation has a repository identity");
  assert.equal(await chip.getAttribute("data-model-source"), "huggingface");
  const recommendation = chip.locator("..");
  assert.equal(
    await recommendation.getByTestId("model-estimate-row").getAttribute("data-fit"),
    "fits",
  );
  assert.match(
    await page.getByTestId("model-recommendations").innerText(),
    /Recommended from these results/u,
  );
  await page.screenshot({ path: join(output, "model-recommendation.png"), fullPage: true });

  await chip.click();
  const dialog = page.getByTestId("model-library-details-dialog");
  await dialog.waitFor();
  await dialog.getByTestId("model-library-license-box").waitFor({ timeout: 90_000 });
  await dialog.getByRole("heading", { name: repository, exact: true }).waitFor();
  await dialog.getByText("Hugging Face", { exact: true }).waitFor();
  const detailsFit = dialog.locator("[data-testid='model-estimate-row']").first();
  report.modelLibrary = {
    query: modelQuery,
    requestedSource: "huggingface",
    format: "mlx",
    repository,
    chipFit: await recommendation.getByTestId("model-estimate-row").getAttribute("data-fit"),
    detailsFit: await detailsFit.getAttribute("data-fit"),
    licenseCategory: await dialog
      .getByTestId("model-library-license-box")
      .getAttribute("data-category"),
  };
  await page.screenshot({ path: join(output, "model-details.png"), fullPage: true });
  report.checks.push({
    name: "Actual Browse search returned a live Hugging Face result; a visible fit chip opened Details for that exact repository with Hugging Face source and license.",
    passed: true,
  });
  await page.keyboard.press("Escape");
  await page.getByTestId("model-library-details-dialog").waitFor({ state: "hidden" });

  const unavailableQuery = `orvlet-row592-unavailable-${randomUUID()}`;
  await page.getByTestId("model-library-search-input").fill(unavailableQuery);
  await page.getByTestId("model-library-search").click();
  await waitFor(
    async () =>
      !(await page.getByTestId("model-library-search").isDisabled()) &&
      (await page.getByText("No models match this search.", { exact: true }).count()) === 1,
    "successful live empty search",
    120_000,
  );
  assert.equal(await page.getByRole("alert").count(), 0, "empty results are not a provider error");
  assert.equal(await page.getByTestId("model-library-result").count(), 0);
  assert.equal(await page.getByTestId("model-recommendation-chip").count(), 0);
  report.modelLibrary.unavailableQuery = unavailableQuery;
  await page.screenshot({ path: join(output, "model-empty-search.png"), fullPage: true });
  report.checks.push({
    name: "A second successful explicit live Hugging Face search returned no catalog entries; no stale model result or recommendation chip remained.",
    passed: true,
  });
  await checkpoint(
    "live exact recommendation/details and successful empty-catalog absence verified",
  );

  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor();
  await quit();
}

async function runEditorAcceptance() {
  await launch("Wave 20 editor clip acceptance");
  const project = page.getByTestId(`workspace-item-${fixture.workspace}`);
  await project.hover();
  await project.getByRole("button", { name: "Show files", exact: true }).click();
  const fileRow = page.getByRole("treeitem").filter({ hasText: fileName });
  await fileRow.waitFor();
  await fileRow.click();

  const editor = page.getByTestId("file-editor-content");
  await editor.waitFor({ timeout: 45_000 });
  assert.equal(await editorText(), originalText);
  await editor.click();
  await page.keyboard.press("Meta+ArrowUp");
  for (let index = 0; index < originalText.indexOf(selectedText); index += 1) {
    await page.keyboard.press("ArrowRight");
  }
  for (let index = 0; index < selectedText.length; index += 1) {
    await page.keyboard.press("Shift+ArrowRight");
  }
  await waitFor(
    () => page.getByTestId("file-editor-filter").isEnabled(),
    "selected range is active in the real editor",
  );
  await page.getByTestId("file-editor-insert-clip").click();

  const picker = page.getByTestId("terminal-clips");
  await picker.waitFor();
  const clip = picker.getByTestId("terminal-clip-item").filter({
    hasText: "TS: Try-Catch with Error Logging",
  });
  await clip.waitFor();
  await clip.click();
  assert.equal((await picker.getByTestId("terminal-clip-preview").innerText()).trim(), clipText);
  await picker.getByRole("button", { name: "Insert", exact: true }).click();
  await picker.waitFor({ state: "hidden" });
  await waitFor(
    async () => (await editorText()) === insertedText,
    "clip in the visible editor buffer",
  );
  await waitForWave20EditorFocus(page);
  const focusAfterInsert = await page.evaluate(() => {
    const active = document.activeElement;
    return active
      ? {
          tagName: active.tagName,
          ariaLabel: active.getAttribute("aria-label"),
          testId: active.getAttribute("data-testid"),
          className: typeof active.className === "string" ? active.className : "",
        }
      : null;
  });
  const editorFocusedAfterInsert = await page.evaluate(() =>
    document
      .querySelector("[data-testid='file-editor-content']")
      ?.closest(".cm-editor")
      ?.classList.contains("cm-focused")
      ? 1
      : 0,
  );
  assert.equal(
    await readFile(fixture.filePath, "utf8"),
    originalText,
    "clip insertion stays unsaved",
  );
  assert.equal(await page.getByTestId("file-editor-save").isEnabled(), true);
  await page.screenshot({ path: join(output, "editor-clip-inserted.png"), fullPage: true });

  await page.keyboard.press("Meta+z");
  await waitFor(
    async () => (await editorText()) === originalText,
    "editor Undo restores selected text",
  );
  assert.equal(await page.getByTestId("file-editor-save").isEnabled(), false);
  assert.equal(
    await readFile(fixture.filePath, "utf8"),
    originalText,
    "Undo does not write the file",
  );
  await page.screenshot({ path: join(output, "editor-clip-undone.png"), fullPage: true });
  report.editor = {
    fileName,
    selectedText,
    insertedClip: "TS: Try-Catch with Error Logging",
    visibleBufferAfterInsert: insertedText,
    visibleBufferAfterUndo: originalText,
    diskFileUnchanged: true,
    activeElementAfterInsert: focusAfterInsert,
    editorFocusedAfterInsert,
  };
  report.checks.push({
    name: "Actual Files tree → CodeMirror FileEditor → built-in editor clip replaces the selection in one unsaved buffer change; Meta+Z restores it and disk remains unchanged.",
    passed: true,
  });
  assert.deepEqual(report.pageErrors, []);
  await checkpoint("editor clip visible-buffer insertion and Undo verified");
  await quit();
}

try {
  report.build = await verifyWave20Build({ sourceRoot, desktopPath });
  await checkpoint("build identity and guarded source fingerprints verified");
  if (selectedRows.includes(592)) await runLibraryAcceptance();
  if (selectedRows.includes(1053)) await runEditorAcceptance();
  assert.equal(model.turnRequests.length, 0, "the fixture sent no scripted agent turn");
  report.passed = true;
  await checkpoint("passed");
} catch (error) {
  report.failure = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
    report.failureText = await page
      .locator("body")
      .innerText()
      .catch(() => "");
    report.failureFocus = await page
      .evaluate(() => {
        const active = document.activeElement;
        const editor = document.querySelector("[data-testid='file-editor-content']");
        const editorBody = editor?.querySelector(".cm-content");
        const bounds = editor?.getBoundingClientRect();
        return {
          activeElement: active
            ? {
                tagName: active.tagName,
                ariaLabel: active.getAttribute("aria-label"),
                testId: active.getAttribute("data-testid"),
                className: typeof active.className === "string" ? active.className : "",
              }
            : null,
          editorVisible: Boolean(bounds && bounds.width > 0 && bounds.height > 0),
          editorFocused: Boolean(
            editorBody?.classList.contains("cm-focused") || editorBody?.contains(active),
          ),
          editorText: editor?.innerText ?? "",
        };
      })
      .catch(() => null);
  }
  await checkpoint("failed");
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (app) {
    const child = app.process();
    await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await waitFor(
      () => child.exitCode !== null || child.signalCode !== null,
      "Electron cleanup",
      15_000,
    ).catch(() => {});
    await app.close().catch(() => {});
    killAppGroup();
  }
  await writeFile(join(output, "desktop.log"), logs.join("\n")).catch(() => {});
  await model.close().catch(() => {});
  await fixture.cleanup().catch(() => {});
  await checkpoint(report.passed ? "passed" : "finished cleanup");
}

if (!report.passed) process.exitCode = 1;

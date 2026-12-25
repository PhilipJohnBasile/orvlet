// Quantization comparison matrix (specs/quantization-matrix-v153-row-1097.md) in one disposable
// Electron instance: the rebuilt native engine under the real Main supervisor and request router,
// the Host bridge and provider-settings operation, and the Settings card's matrix component in a
// sandboxed renderer. Models are clones of artifacts already on disk; nothing is downloaded.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain } from "electron";
import { createOrvletEngineSupervisor } from "../../packages/desktop/src/main/orvletEngine.js";
import { answerOrvletEngineRequest } from "../../packages/desktop/src/main/orvletEngineRequests.js";
import { createOrvletEngineMainBridge } from "../../packages/desktop/src/host/orvletEngineMainBridge.js";
import { createOrvletEngineSettingsOperations } from "../../packages/services/src/model-provider/orvletEngineSettingsOperations.js";
import {
  hostOrvletEngineResultSchema,
  type OrvletEngineModel,
  type OrvletEngineQuantizationMatrixReceipt,
} from "../../packages/shared/src/orvlet-engine.js";
const directory = process.env.ORVLET_QMATRIX_FIXTURE_DIR!;
const home = process.env.ORVLET_DESKTOP_HOME_DIR!;
const modelHome = process.env.ORVLET_QMATRIX_MODEL_HOME!;
const executable = process.env.ORVLET_QMATRIX_FIXTURE_ENGINE!;
assert.ok(directory && home && home.startsWith(directory) && modelHome && executable);
app.setPath("userData", join(home, "chromium"));
const supervisor = createOrvletEngineSupervisor({
  executablePath: executable,
  env: process.env,
  logger: { info: console.error, warn: console.error },
  engineOptions: () => ({
    idleUnloadSeconds: 900,
    promptReuse: true,
    home: modelHome,
    stateDirectory: join(home, "engine"),
    modelsDirectory: join(home, "models"),
  }),
});
// The Host's private bridge, answered by Main's own request router (specs/orvlet-engine.md, "Host bridge").
const bridge = createOrvletEngineMainBridge({
  timeoutMs: 120_000,
  postToMain: (message) => {
    void answerOrvletEngineRequest(supervisor, message)
      .catch((error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      .then((answer) =>
        bridge.handleResult(
          hostOrvletEngineResultSchema.parse({ type: "orvlet-engine-result", requestId: message.requestId, ...answer }),
        ),
      );
  },
});
const operations = createOrvletEngineSettingsOperations(bridge);
let models: readonly OrvletEngineModel[] = [];
const compareCalls: string[][] = [];
ipcMain.handle("quantization-matrix:view", () => ({ running: supervisor.state().process === "running", models }));
ipcMain.handle("quantization-matrix:compare", async (_event, modelIds: unknown) => {
  assert.ok(Array.isArray(modelIds) && modelIds.length === 3);
  compareCalls.push(modelIds as string[]);
  const view = await operations.compareOrvletEngineQuantizations({ modelIds: modelIds as [string, string, string] });
  return view.receipt;
});
let window: BrowserWindow;
async function evaluate(source: string) {
  return window.webContents.executeJavaScript(source, true);
}
async function until(check: () => Promise<boolean>, description: string, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(`Timed out: ${description}. UI: ${await evaluate("document.body.innerText.slice(-3000)")}`);
}
async function screenshot(name: string) {
  await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const path = join(directory, name);
  await writeFile(path, (await window.webContents.capturePage()).toPNG());
  return path;
}
const openAndFindOption = (level: string, id: string, pickOption: boolean) =>
  evaluate(`(async () => {
    const trigger = document.querySelector('[data-testid=quantization-tradeoff-select-${level}]');
    if (!trigger || trigger.disabled) return false;
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    for (let i = 0; i < 20; i += 1) {
      const options = [...document.querySelectorAll('[role=option]')];
      if (options.length > 0) {
        const match = options.find((opt) => (opt.textContent ?? '').includes(${JSON.stringify(id)}));
        if (match && ${JSON.stringify(pickOption)}) {
          match.click();
          return true;
        }
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return Boolean(match);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return false;
  })()`);
const choose = (level: string, id: string) => openAndFindOption(level, id, true);
async function main() {
  const engineSHA256 = createHash("sha256").update(await readFile(executable)).digest("hex");
  await app.whenReady();
  window = new BrowserWindow({
    show: false,
    width: 1180,
    height: 760,
    webPreferences: { preload: join(directory, "preload.js"), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  await window.loadFile(join(directory, "index.html"));

  // A. Stopped engine: the card says it will not start it, and Compare cannot run.
  await until(async () => evaluate("document.querySelector('[data-testid=fixture-engine]')?.textContent === 'stopped'"), "stopped view");
  const stoppedText = await evaluate("document.querySelector('[data-testid=quantization-tradeoff-engine-stopped]')?.textContent ?? ''");
  assert.match(stoppedText, /does not start it/u);
  assert.equal(await evaluate("document.querySelector('[data-testid=quantization-tradeoff-compare]').disabled"), true);
  assert.equal(supervisor.state().process === "running", false, "rendering the card started nothing");
  let stoppedRefusal = "";
  try {
    await operations.compareOrvletEngineQuantizations({ modelIds: ["a", "b", "c"] });
  } catch (error) {
    stoppedRefusal = error instanceof Error ? error.message : String(error);
  }
  assert.match(stoppedRefusal, /not running/u);
  assert.equal(supervisor.state().process === "running", false, "a refused comparison started nothing");

  // B. Start, list the models on this (isolated) Mac, and read the inspected labels.
  await supervisor.start();
  assert.ok(supervisor.state().process === "running");
  models = await supervisor.listModels(true);
  const labeled = models.filter((model) => model.kind === "chat" && model.format === "gguf")
    .map((model) => ({ id: model.id, quantization: model.quantization ?? null, sizeBytes: model.sizeBytes }));
  const pick = (level: string) => {
    const found = labeled.filter((model) => model.quantization === level && model.id.includes("unsloth"));
    assert.equal(found.length, 1, `one unsloth ${level}: ${JSON.stringify(labeled)}`);
    return found[0]!.id;
  };
  const selection = { Q4_K_M: pick("Q4_K_M"), Q8_0: pick("Q8_0"), BF16: pick("BF16") };
  await until(async () => evaluate("document.querySelector('[data-testid=fixture-engine]')?.textContent === 'running'"), "running view");
  // The renderer reads Main's model list on its own schedule; wait until every column offers its artifact.
  await until(
    async () => {
      for (const [level, id] of Object.entries(selection)) {
        if (!(await openAndFindOption(level, id, false))) return false;
      }
      return true;
    },
    "artifact options rendered",
  );

  // C. A wrong assignment is refused by the Engine before any load.
  let misassigned = "";
  try {
    await operations.compareOrvletEngineQuantizations({ modelIds: [selection.Q8_0, selection.Q4_K_M, selection.BF16] });
  } catch (error) {
    misassigned = error instanceof Error ? error.message : String(error);
  }
  assert.ok(misassigned.length > 0, "a Q8_0 artifact cannot fill the Q4_K_M column");
  assert.equal((await supervisor.refreshStatus()).status?.model ?? null, null, "the refusal loaded nothing");

  // D. Choose the three artifacts in the rendered card and click Compare.
  for (const [level, id] of Object.entries(selection)) assert.equal(await choose(level, id), true, `${level} option ${id}`);
  await until(async () => evaluate("document.querySelector('[data-testid=quantization-tradeoff-compare]').disabled === false"), "Compare enabled");
  const started = Date.now();
  await evaluate("document.querySelector('[data-testid=quantization-tradeoff-compare]').click()");
  await until(async () => evaluate("document.querySelector('[data-testid=quantization-tradeoff-compare]').textContent.includes('Measuring')"), "measuring state", 10_000);
  const measuringScreenshot = await screenshot("measuring.png");
  await until(
    async () => evaluate("!!document.querySelector('[data-testid=quantization-tradeoff-results], [data-testid=quantization-tradeoff-error]')"),
    "comparison finished",
    25 * 60_000,
  );
  const errorText = await evaluate("document.querySelector('[data-testid=quantization-tradeoff-error]')?.textContent ?? null");
  assert.equal(errorText, null, `comparison failed: ${errorText}`);
  const elapsedMs = Date.now() - started;
  const resultsText: string = await evaluate("document.querySelector('[data-testid=quantization-tradeoff-results]').innerText");
  const rows = await evaluate(`[...document.querySelectorAll('[data-testid^=quantization-tradeoff-row-]')].map((row) => row.innerText)`);
  const resultScreenshot = await screenshot("results.png");
  assert.equal(compareCalls.length, 1);
  assert.deepEqual(compareCalls[0], [selection.Q4_K_M, selection.Q8_0, selection.BF16]);
  const state = await supervisor.refreshStatus();
  assert.equal(state.status?.model ?? null, null, "no comparison model stays loaded");

  // The receipt the Engine saved next to its benchmarks matches what the card shows.
  const saved = (await readdirReceipt()) as OrvletEngineQuantizationMatrixReceipt;
  for (const row of saved.rows) {
    assert.ok(resultsText.includes(row.modelId), `${row.modelId} shown`);
    assert.ok(resultsText.includes(row.perplexity.toFixed(3)), `${row.quantization} perplexity shown`);
    if (row.medianGenerationTokensPerSecond != null)
      assert.ok(resultsText.includes(`${row.medianGenerationTokensPerSecond.toFixed(1)} tok/s`), `${row.quantization} speed shown`);
  }
  assert.equal(createHash("sha256").update(await readFile(executable)).digest("hex"), engineSHA256);
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        verified: true,
        engineSHA256,
        stoppedEngine: { cardText: stoppedText, refusal: stoppedRefusal, startedEngine: false },
        catalogLabels: labeled,
        misassignedRefusal: misassigned,
        selection,
        elapsedMs,
        uiRows: rows,
        uiResultsText: resultsText,
        measuringScreenshot,
        resultScreenshot,
        loadedAfter: state.status?.model?.id ?? null,
        engineReceipt: saved,
        scope:
          "Real Main supervisor and request router, Host bridge, provider-settings operation and rebuilt native engine (isolated HOME, --use-mock-keychain), with APFS clones of downloaded artifacts; the Settings card's matrix component in a sandboxed renderer, not the whole Settings page.",
      },
      null,
      2,
    ),
  );
}
async function readdirReceipt(): Promise<unknown> {
  const { readdir } = await import("node:fs/promises");
  const folder = join(home, "engine", "benchmarks");
  const files = (await readdir(folder)).filter((name) => name.endsWith("-quantization-matrix.json"));
  assert.equal(files.length, 1, `one saved comparison receipt: ${files.join(", ")}`);
  return JSON.parse(await readFile(join(folder, files[0]!), "utf8"));
}
main()
  .then(async () => {
    await supervisor.dispose();
    bridge.dispose();
    window?.destroy();
    app.exit(0);
  })
  .catch(async (error) => {
    console.error(error);
    await supervisor.dispose();
    bridge.dispose();
    window?.destroy();
    app.exit(1);
  });

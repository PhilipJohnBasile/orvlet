// Load progress and load cancellation (specs/orvlet-engine-load-progress.md) in one disposable
// Electron instance: the real Main supervisor, the rebuilt native engine, models already on disk,
// and the card's real EngineLoadProgress component in a sandboxed renderer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain } from "electron";
import { createOrvletEngineSupervisor } from "../../packages/desktop/src/main/orvletEngine.js";
import { orvletEngineMenuStatus } from "../../packages/desktop/src/main/desktopEngineMenu.js";
import type { OrvletEngineLoadProgress } from "../../packages/shared/src/orvlet-engine.js";
const directory = process.env.ORVLET_LOAD_PROGRESS_FIXTURE_DIR!;
const home = process.env.ORVLET_DESKTOP_HOME_DIR!;
const modelHome = process.env.ORVLET_LOAD_PROGRESS_MODEL_HOME!;
const executable = process.env.ORVLET_LOAD_PROGRESS_FIXTURE_ENGINE!;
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
let window: BrowserWindow;
ipcMain.handle("load-progress:state", () => supervisor.state());
const uiCancels: number[] = [];
ipcMain.handle("load-progress:cancel", async (_event, model: unknown) => {
  assert.equal(typeof model, "string");
  uiCancels.push(Date.now());
  return supervisor.cancelLoad(model as string);
});
const published: OrvletEngineLoadProgress[] = [];
const menuLines = new Set<string>();
supervisor.onStateChange((state) => {
  if (state.loadProgress && published.at(-1) !== state.loadProgress) published.push(state.loadProgress);
  menuLines.add(orvletEngineMenuStatus(state));
});
async function evaluate(source: string) {
  return window.webContents.executeJavaScript(source, true);
}
async function until(check: () => Promise<boolean>, description: string, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error(`Timed out: ${description}. UI: ${await evaluate("document.body.innerText.slice(-2000)")}`);
}
const phases = (loadId: string) => published.filter((event) => event.loadId === loadId).map((event) => event.phase);
async function main() {
  const engineSHA256 = createHash("sha256").update(await readFile(executable)).digest("hex");
  await app.whenReady();
  window = new BrowserWindow({
    show: false,
    width: 900,
    height: 420,
    webPreferences: { preload: join(directory, "preload.js"), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  await window.loadFile(join(directory, "index.html"));
  await supervisor.start();
  assert.ok(supervisor.state().process === "running");
  const models = await supervisor.listModels(true);
  const gguf = models.find((model) => model.kind === "chat" && model.format === "gguf" && model.id.includes("Qwen3-0.6B"));
  const mlx = models.find((model) => model.kind === "chat" && model.format === "mlx" && model.id.startsWith("mlx-community/Qwen3-0.6B-4bit"));
  assert.ok(gguf && mlx, `models on disk: ${models.map((model) => model.id).join(", ")}`);

  // A. A control load of the GGUF model: started, llama.cpp progress, succeeded.
  const beforeA = published.length;
  await supervisor.load(gguf.id);
  const loadA = published[beforeA]!.loadId;
  const ggufPhases = phases(loadA);
  assert.equal(ggufPhases[0], "started");
  assert.equal(ggufPhases.at(-1), "succeeded");
  assert.equal(supervisor.state().status?.model?.id, gguf.id);

  // B. Cancel load from the rendered card component while the MLX model loads.
  await supervisor.unload();
  await until(async () => evaluate("!!document.querySelector('[data-testid=fixture-idle]')"), "renderer caught up after A");
  let cancelled: { attempt: number; message: string; loadId: string; phases: string[]; outcomeText: string } | undefined;
  let progressScreenshot: string | undefined;
  let progressText: string | undefined;
  for (let attempt = 1; attempt <= 4 && !cancelled; attempt += 1) {
    const before = published.length;
    const loading = supervisor.load(mlx.id).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, message: error instanceof Error ? error.message : String(error) }),
    );
    let clicked = false;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      // Only this load's own view: the renderer polls, so an older view may still be on screen.
      const visible = await evaluate(
        `(() => { const view = document.querySelector('[data-testid=orvlet-engine-load-progress]');
          return !!view && view.innerText.includes(${JSON.stringify(mlx.id)})
            && !!view.querySelector('[data-testid=orvlet-engine-cancel-load]:not([disabled])'); })()`,
      );
      if (visible) {
        if (!progressScreenshot) {
          progressText = await evaluate("document.querySelector('[data-testid=orvlet-engine-load-progress]').innerText");
          await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
          const image = await window.webContents.capturePage();
          progressScreenshot = join(directory, "load-progress.png");
          await writeFile(progressScreenshot, image.toPNG());
        }
        await evaluate("document.querySelector('[data-testid=orvlet-engine-cancel-load]').click()");
        clicked = true;
        break;
      }
      if (published.slice(before).some((event) => event.phase === "succeeded")) break;
      await delay(10);
    }
    const result = await loading;
    if (!clicked || result.ok) {
      if (result.ok) await supervisor.unload();
      await until(async () => evaluate("!!document.querySelector('[data-testid=fixture-idle]')"), "renderer caught up");
      continue;
    }
    const loadId = published[before]!.loadId;
    await until(async () => phases(loadId).includes("cancelled"), "cancelled event");
    await until(async () => evaluate("!!document.querySelector('[data-testid=orvlet-engine-load-outcome]')"), "outcome shown");
    cancelled = {
      attempt,
      message: result.message,
      loadId,
      phases: phases(loadId),
      outcomeText: await evaluate("document.querySelector('[data-testid=orvlet-engine-load-outcome]').textContent"),
    };
  }
  assert.ok(cancelled, "Cancel load reached a running load");
  assert.match(cancelled.message, /model load was cancelled/u);
  assert.match(cancelled.outcomeText, /was cancelled\./u);
  assert.equal((await supervisor.refreshStatus()).status?.model ?? null, null, "nothing resident after the cancel");

  // C. A JIT load by a streaming request that asked for load progress.
  const endpoint = await supervisor.endpoint();
  const response = await fetch(`${endpoint.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${endpoint.token}` },
    body: JSON.stringify({
      model: gguf.id,
      stream: true,
      return_load_progress: true,
      max_tokens: 8,
      temperature: 0,
      messages: [{ role: "user", content: "Say hello. /no_think" }],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const body = await response.text();
  const frames = body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6));
  const objects = frames.filter((frame) => frame.startsWith("{")).map((frame) => JSON.parse(frame) as Record<string, unknown>);
  const streamedPhases = objects.flatMap((object) => (object.model_load ? [(object.model_load as { phase: string }).phase] : []));
  const firstText = objects.findIndex((object) =>
    Boolean(((object.choices as Array<{ delta?: { content?: string } }> | undefined)?.[0]?.delta?.content ?? "").length));
  const lastLoad = objects.map((object) => Boolean(object.model_load)).lastIndexOf(true);
  assert.equal(response.status, 200);
  assert.equal(streamedPhases[0], "started");
  assert.equal(streamedPhases.at(-1), "succeeded");
  assert.ok(firstText > lastLoad, "load chunks precede the answer");
  assert.equal(frames.at(-1), "[DONE]");

  // D. Already loaded: the same request streams no load chunks.
  const again = await fetch(`${endpoint.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${endpoint.token}` },
    body: JSON.stringify({ model: gguf.id, stream: true, return_load_progress: true, max_tokens: 4, temperature: 0,
      messages: [{ role: "user", content: "Say hi. /no_think" }] }),
  });
  const againBody = await again.text();
  assert.equal(again.status, 200);
  assert.equal(againBody.includes("model_load"), false);

  assert.equal(createHash("sha256").update(await readFile(executable)).digest("hex"), engineSHA256);
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        verified: true,
        engineSHA256,
        engineCapabilities: "load-progress",
        controlLoad: { model: gguf.id, phases: ggufPhases },
        uiCancel: { model: mlx.id, ...cancelled, uiCancelClicks: uiCancels.length },
        streamedJitLoad: { model: gguf.id, status: response.status, phases: streamedPhases, firstTextIndex: firstText, lastLoadIndex: lastLoad, endsWithDone: frames.at(-1) === "[DONE]" },
        residentRequestHasNoLoadChunks: true,
        menuStatusLines: [...menuLines].filter((line) => line.includes("loading")),
        progressScreenshot,
        progressTextAtCapture: progressText,
        publishedEvents: published.map((event) => ({ loadId: event.loadId.slice(0, 8), model: event.model, phase: event.phase, fraction: event.fraction })),
        scope:
          "Real Main supervisor, rebuilt native engine and models already on disk (isolated HOME, --use-mock-keychain); the card's EngineLoadProgress component and view model in a sandboxed renderer, not the whole Settings page. No eviction under real memory pressure and no client-disconnect cancel are claimed here.",
      },
      null,
      2,
    ),
  );
}
main()
  .then(async () => {
    await supervisor.dispose();
    window?.destroy();
    app.exit(0);
  })
  .catch(async (error) => {
    console.error(error);
    await supervisor.dispose();
    window?.destroy();
    app.exit(1);
  });

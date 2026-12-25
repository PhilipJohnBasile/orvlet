// Row 1121 (specs/orvlet-engine-paged-kv-row-1121.md) in one disposable Electron instance: the real
// Main supervisor, the rebuilt native engine, Qwen3-0.6B-4bit already on disk, and the card's real
// Load options component in a sandboxed renderer. The paged KV cache switch is clicked in the
// rendered component; the load request it produces goes through Main to the engine's control load,
// and the same growing chat runs on the contiguous and the paged cache.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain } from "electron";
import { createOrvletEngineSupervisor } from "../../packages/desktop/src/main/orvletEngine.js";
import { orvletEngineLoadOptionsSchema } from "../../packages/shared/src/orvlet-engine-runtime.js";
const directory = process.env.ORVLET_PAGED_KV_FIXTURE_DIR!;
const home = process.env.ORVLET_DESKTOP_HOME_DIR!;
const modelHome = process.env.ORVLET_PAGED_KV_MODEL_HOME!;
const executable = process.env.ORVLET_PAGED_KV_FIXTURE_ENGINE!;
const turns = Number(process.env.ORVLET_PAGED_KV_TURNS ?? "8");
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
const loadRequests: Array<{ model: string; contextTokens?: number; options: unknown }> = [];
ipcMain.handle("paged-kv:state", () => supervisor.state());
ipcMain.handle("paged-kv:models", () => supervisor.listModels(false));
ipcMain.handle("paged-kv:load", async (_event, model: unknown, contextTokens: unknown, options: unknown) => {
  assert.equal(typeof model, "string");
  // The Host validates the same schema before Main sees a load request.
  const parsed = orvletEngineLoadOptionsSchema.parse(options);
  loadRequests.push({ model: model as string, ...(typeof contextTokens === "number" ? { contextTokens } : {}), options: parsed });
  return supervisor.load(model as string, typeof contextTokens === "number" ? contextTokens : undefined, parsed);
});
async function evaluate(source: string) {
  return window.webContents.executeJavaScript(source, true);
}
async function until(check: () => Promise<boolean>, description: string, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(`Timed out: ${description}. UI: ${await evaluate("document.body.innerText.slice(-2000)")}`);
}
const text = (testId: string) => evaluate(`document.querySelector('[data-testid=${testId}]')?.textContent ?? ''`) as Promise<string>;
/** About 800 tokens of new, varied text per turn. */
function userTurn(turn: number): string {
  const lines = Array.from({ length: 40 }, (_, index) => {
    const n = turn * 40 + index;
    return `Ledger line ${n}: crate ${n * 7 % 97} moved from dock ${n % 11 + 1} to warehouse ${n * 3 % 13 + 1} at ${n % 24}:${String(n * 17 % 60).padStart(2, "0")}.`;
  });
  return `${lines.join(" ")}\nQuestion ${turn}: which warehouse received crate ${turn * 7 % 97}? Answer in one short sentence.`;
}
async function chatTrace(label: string) {
  const endpoint = await supervisor.endpoint();
  const messages: Array<{ role: string; content: string }> = [];
  const trace: Array<Record<string, unknown>> = [];
  for (let turn = 1; turn <= turns; turn += 1) {
    messages.push({ role: "user", content: userTurn(turn) });
    const started = Date.now();
    const response = await fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${endpoint.token}` },
      body: JSON.stringify({
        model: (await supervisor.refreshStatus()).status?.model?.id,
        messages,
        max_tokens: 32,
        temperature: 0,
        prompt_cache_key: `row1121-electron-${label}`,
        chat_template_kwargs: { enable_thinking: false },
      }),
      signal: AbortSignal.timeout(300_000),
    });
    const body = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };
    assert.equal(response.status, 200, JSON.stringify(body).slice(0, 400));
    const reply = body.choices?.[0]?.message?.content ?? "";
    messages.push({ role: "assistant", content: reply });
    const status = (await supervisor.refreshStatus()).status;
    trace.push({
      turn,
      promptTokens: body.usage?.prompt_tokens,
      cachedTokens: body.usage?.prompt_tokens_details?.cached_tokens ?? 0,
      outputTokens: body.usage?.completion_tokens,
      durationMs: Date.now() - started,
      pagedKVCache: status?.model?.pagedKVCache ?? null,
      kvLivePages: status?.model?.kvLivePages ?? null,
      mlxActiveBytes: status?.memory.mlxActiveBytes,
      mlxCacheBytes: status?.memory.mlxCacheBytes,
      mlxPeakBytes: status?.memory.mlxPeakBytes,
      reply: reply.slice(0, 160),
    });
  }
  return trace;
}
async function clickLoadAndWait() {
  await evaluate("document.querySelector('[data-testid=fixture-load]').click()");
  await until(async () => (await text("fixture-busy")) === "loading" || (await text("fixture-loaded")).includes("Qwen3"), "load started");
  await until(async () => (await text("fixture-busy")) === "idle" && (await text("fixture-loaded")).includes("Qwen3"), "load finished");
}
async function main() {
  const engineSHA256 = createHash("sha256").update(await readFile(executable)).digest("hex");
  await app.whenReady();
  window = new BrowserWindow({
    show: false,
    width: 1100,
    height: 520,
    webPreferences: { preload: join(directory, "preload.js"), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  await supervisor.start();
  await supervisor.listModels(true);
  await window.loadFile(join(directory, "index.html"));
  await until(async () => (await text("fixture-model")).startsWith("mlx-community/Qwen3-0.6B-4bit"), "MLX Qwen3-0.6B listed");
  const model = await text("fixture-model");
  const switchSelector = "[data-testid=orvlet-engine-load-options] [aria-label='Paged KV cache']";
  assert.equal(await evaluate(`document.querySelector("${switchSelector}")?.getAttribute('aria-checked')`), "false");

  // A. Contiguous cache: the switch is off, Load sends no pagedKVCache.
  await clickLoadAndWait();
  const contiguousStatus = (await supervisor.refreshStatus()).status?.model;
  assert.ok(!contiguousStatus?.pagedKVCache, "contiguous load");
  assert.equal(contiguousStatus?.kvLivePages ?? null, null);
  const contiguous = await chatTrace("contiguous");
  const contiguousLine = await text("fixture-loaded");
  assert.ok(!contiguousLine.includes("paged KV cache"));
  await supervisor.unload();

  // B. Click the switch in the rendered component, then Load: the request carries pagedKVCache.
  await evaluate(`document.querySelector("${switchSelector}").click()`);
  await until(async () => (await evaluate(`document.querySelector("${switchSelector}").getAttribute('aria-checked')`)) === "true", "switch on");
  await clickLoadAndWait();
  const pagedStatus = (await supervisor.refreshStatus()).status?.model;
  assert.equal(pagedStatus?.pagedKVCache, true, "the engine reports a paged load");
  const paged = await chatTrace("paged");
  const lastPaged = paged.at(-1)!;
  assert.ok(typeof lastPaged.kvLivePages === "number" && lastPaged.kvLivePages > 0, "pages are held after the chat");
  await until(async () => /paged KV cache \(\d+ pages\)/u.test(await text("fixture-loaded")), "status line shows pages");
  const pagedLine = await text("fixture-loaded");
  await evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const screenshot = join(directory, "paged-kv.png");
  await writeFile(screenshot, (await window.webContents.capturePage()).toPNG());
  assert.equal(loadRequests.length, 2);
  assert.equal((loadRequests[0]!.options as Record<string, unknown>).pagedKVCache, undefined);
  assert.equal((loadRequests[1]!.options as Record<string, unknown>).pagedKVCache, true);
  await supervisor.unload();
  const afterUnload = (await supervisor.refreshStatus()).status?.model ?? null;

  assert.equal(createHash("sha256").update(await readFile(executable)).digest("hex"), engineSHA256);
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        verified: true,
        engineSHA256,
        model,
        turns,
        loadRequests,
        contiguous: { status: contiguousStatus, statusLine: contiguousLine, trace: contiguous },
        paged: { status: pagedStatus, statusLine: pagedLine, trace: paged },
        afterUnload,
        screenshot,
        scope:
          "Real Main supervisor, rebuilt release engine and a model already on disk (isolated HOME, --use-mock-keychain); the card's EngineLoadOptions component, engineLoadRequest and loadedModelDetails in a sandboxed renderer, not the whole Settings page. Chat requests go to the engine's loopback HTTP API.",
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

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain } from "electron";
import { createSettingService } from "../../packages/services/src/setting/settingService.js";
import {
  buildOrvletEngineOptions,
  createOrvletEngineSupervisor,
} from "../../packages/desktop/src/main/orvletEngine.js";
import { appSettingsPatchSchema } from "../../packages/shared/src/index.js";
import { registerPresetModelfileFixture } from "./engine-presets-modelfile.js";
const directory = process.env.ORVLET_PRESETS_FIXTURE_DIR!;
const home = process.env.ORVLET_DESKTOP_HOME_DIR!;
const executable = process.env.ORVLET_PRESETS_FIXTURE_ENGINE!;
assert.ok(directory && home && home.startsWith(directory) && executable);
app.setPath("userData", join(home, "chromium"));
const settings = createSettingService();
const supervisor = createOrvletEngineSupervisor({
  executablePath: executable,
  env: process.env,
  logger: { info: console.error, warn: console.error },
  engineOptions: async () =>
    buildOrvletEngineOptions(await settings.get(), join(home, "data"), home),
});
let window: BrowserWindow;
const events: unknown[] = [];
const modelfileSource = registerPresetModelfileFixture(directory, events);
ipcMain.handle("presets:get", () => settings.get());
ipcMain.handle("presets:update", async (_event, raw) => {
  const patch = appSettingsPatchSchema.parse(raw);
  assert.deepEqual(Object.keys(patch), ["orvletEnginePresets"]);
  await settings.update(patch);
  events.push({ action: "persist", presets: patch.orvletEnginePresets });
});
ipcMain.handle("presets:sync", () => supervisor.reconfigure());
ipcMain.handle("presets:catalog", async () => ({
  models: await supervisor.listModels(),
  errors: (await supervisor.refreshStatus()).status?.presetErrors ?? [],
}));
async function evaluate(source: string) {
  const result = await window.webContents.executeJavaScript(
    `(async () => {
    try { return await eval(${JSON.stringify(source)}); }
    catch (error) { return { fixtureEvaluationError: String(error.stack ?? error) }; }
  })()`,
    true,
  );
  if (result?.fixtureEvaluationError)
    throw new Error(`${result.fixtureEvaluationError}\nExpression: ${source}`);
  return result;
}
async function until(check: () => Promise<boolean>, description: string, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(
    `Timed out: ${description}. UI: ${await evaluate("document.body.innerText.slice(-4000)")}`,
  );
}
async function click(label: string) {
  const expression = `Array.from(document.querySelectorAll('button')).find(b => (b.getAttribute('aria-label') === ${JSON.stringify(label)} || b.textContent.trim() === ${JSON.stringify(label)}) && !b.disabled)`;
  await until(async () => evaluate(`!!(${expression})`), `button ${label}`);
  await evaluate(`${expression}.click()`);
}
async function field(label: string, value: string) {
  await evaluate(`(() => {
    const input = Array.from(document.querySelectorAll('input')).find(i => i.getAttribute('aria-label') === ${JSON.stringify(label)});
    if (!input) throw new Error('Missing input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
}
async function select(label: string, value: string) {
  await evaluate(`(() => {
    const trigger = document.querySelector('button[aria-label=${JSON.stringify(label)}]');
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  })()`);
  await until(
    async () =>
      evaluate(
        `Array.from(document.querySelectorAll('[role=option]')).some(o => o.textContent.trim() === ${JSON.stringify(value)})`,
      ),
    `option ${value}`,
  );
  await evaluate(
    `Array.from(document.querySelectorAll('[role=option]')).find(o => o.textContent.trim() === ${JSON.stringify(value)}).click()`,
  );
}
async function edit(alias: string) {
  await evaluate(
    `Array.from(document.querySelectorAll('[data-testid=orvlet-engine-preset]')).find(r => r.textContent.includes(${JSON.stringify(alias)})).querySelector('button').click()`,
  );
  await until(
    async () => evaluate("!!document.querySelector('[data-testid=orvlet-engine-preset-form]')"),
    "editor",
  );
}
async function api(path: string, object?: Record<string, unknown>) {
  const endpoint = await supervisor.endpoint();
  const response = await fetch(`${endpoint.baseUrl.replace(/\/v1\/?$/, "")}${path}`, {
    method: object ? "POST" : "GET",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${endpoint.token}` },
    ...(object ? { body: JSON.stringify(object) } : {}),
    signal: AbortSignal.timeout(60_000),
  });
  return { status: response.status, json: await response.json() };
}
async function generate(model: string, maxTokens?: number) {
  const result = await api("/v1/chat/completions", {
    model,
    messages: [
      {
        role: "user",
        content: "Write the numbers from one to fifty, separated by commas. /no_think",
      },
    ],
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
  });
  return {
    status: result.status,
    tokens: result.json.usage?.completion_tokens,
    finishReason: result.json.choices?.[0]?.finish_reason,
    text: result.json.choices?.[0]?.message?.content,
  };
}
async function saved(count: number) {
  await until(
    async () => (await settings.get()).orvletEnginePresets?.length === count,
    `${count} saved presets`,
  );
  await until(
    async () => evaluate("!document.querySelector('[data-testid=orvlet-engine-preset-form]')"),
    "editor closed after save",
  );
  await until(
    async () =>
      evaluate(
        `document.querySelectorAll('[data-testid=orvlet-engine-preset]').length === ${count}`,
      ),
    "persisted view settled",
  );
}
async function add(model: string, alias: string, maxTokens: string) {
  await click("Add preset");
  await select("Model", model);
  await field("Name (empty: the model's defaults)", alias);
  await field("Temperature", "0");
  await field("Maximum output tokens", maxTokens);
  await select("Context", "4K");
}
async function main() {
  const engineSHA256 = createHash("sha256")
    .update(await readFile(executable))
    .digest("hex");
  await settings.update({
    orvletModelsDirectory: join(home, "managed"),
    orvletModelLibraryFolders: [
      { id: "mlx", path: process.env.ORVLET_PRESETS_FIXTURE_MLX ?? "/private/tmp/orvlet-parity-fixtures/library-a/qwen3-0.6b-mlx" },
      { id: "gguf", path: process.env.ORVLET_PRESETS_FIXTURE_GGUF ?? "/private/tmp/orvlet-parity-fixtures/gguf/qwen3-0.6b" },
    ],
  });
  await app.whenReady();
  window = new BrowserWindow({
    show: false,
    width: 1250,
    height: 1100,
    webPreferences: {
      preload: join(directory, "preload.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await window.loadFile(join(directory, "index.html"));
  await until(
    async () => evaluate("!!document.querySelector('[data-testid=orvlet-engine-preset-add]')"),
    "real preset component",
  );
  const models = await supervisor.listModels();
  const model = models.find((candidate) => candidate.id.startsWith("library/mlx/"))!;
  assert.ok(model && model.kind === "chat");
  await writeFile(
    modelfileSource,
    `FROM ${model.id}\nPARAMETER temperature 0\nPARAMETER top_p 0.8\nPARAMETER seed 42\nPARAMETER num_ctx 4096\nPARAMETER num_predict 3\nPARAMETER stop "NEVER_MATCH_MODelfILE_ACCEPTANCE_72F4"\nSYSTEM You are a helpful local assistant.\n`,
  );
  await add(model.id, "bad alias", "3");
  await click("Save preset");
  await until(
    async () => evaluate("!!document.querySelector('[role=alert]')"),
    "invalid alias refused",
  );
  assert.equal((await settings.get()).orvletEnginePresets?.length ?? 0, 0);
  await click("Cancel");
  await add(model.id, "", "5");
  await click("Save preset");
  await saved(1);
  await add(model.id, "fixture-named", "3");
  await field("Presence penalty", "-0.5");
  await field("Frequency penalty", "1.25");
  await click("Import Modelfile");
  await until(
    async () =>
      evaluate("document.querySelector('input[aria-label=\\\"Top P\\\"]')?.value === '0.8'"),
    "Modelfile values imported",
  );
  await click("Export Modelfile");
  const exportedPath = join(directory, "fixture-named.Modelfile");
  await until(async () => stat(exportedPath).then(() => true, () => false), "Modelfile export saved");
  const exportedModelfile = await readFile(exportedPath, "utf8");
  assert.match(exportedModelfile, /PARAMETER stop "NEVER_MATCH_MODelfILE_ACCEPTANCE_72F4"/u);
  assert.match(exportedModelfile, /SYSTEM "You are a helpful local assistant\."/u);
  await click("Save preset");
  await saved(2);
  await until(
    async () => {
      const response = await api("/api/show", { model: "fixture-named" });
      return response.status === 200 && /PARAMETER top_p 0\.8/u.test(response.json.modelfile);
    },
    "effective preset available to /api/show",
  );
  const show = await api("/api/show", { model: "fixture-named" });
  assert.equal(show.status, 200);
  assert.match(show.json.modelfile, /FROM library\/mlx\//u);
  assert.match(show.json.modelfile, /PARAMETER top_p 0\.8/u);
  assert.match(show.json.modelfile, /SYSTEM "You are a helpful local assistant\."/u);
  await until(
    async () =>
      (await api("/v1/models")).json.data.some(
        (entry: { id: string }) => entry.id === "fixture-named",
      ),
    "native alias admission",
  );
  const listing = (await api("/v1/models")).json.data.find(
    (entry: { id: string }) => entry.id === "fixture-named",
  );
  assert.equal(listing.alias_of, model.id);
  assert.ok(
    (await api("/api/tags")).json.models.some(
      (entry: { name: string }) => entry.name === "fixture-named",
    ),
  );
  await add(model.id, "fixture-named", "2");
  await click("Save preset");
  await until(
    async () =>
      evaluate("document.querySelector('[role=alert]')?.textContent.includes('Two presets')"),
    "duplicate alias refused",
  );
  assert.equal((await settings.get()).orvletEnginePresets?.length, 2);
  await click("Cancel");
  const named = await generate("fixture-named");
  const explicit = await generate("fixture-named", 8);
  const defaults = await generate(model.id);
  for (const [result, count] of [
    [named, 3],
    [explicit, 8],
    [defaults, 5],
  ] as const) {
    assert.equal(result.status, 200);
    assert.equal(result.tokens, count);
    assert.equal(result.finishReason, "length");
    assert.ok(result.text);
  }
  await edit("fixture-named");
  assert.equal(
    await evaluate("document.querySelector('input[aria-label=\"Top P\"]').value"),
    "0.8",
  );
  assert.equal(await evaluate("document.querySelector('input[aria-label=\"Seed\"]').value"), "42");
  assert.equal(await evaluate("document.querySelector('input[aria-label=\"Presence penalty\"]').value"), "-0.5");
  assert.equal(await evaluate("document.querySelector('input[aria-label=\"Frequency penalty\"]').value"), "1.25");
  assert.equal(
    await evaluate("document.querySelector('textarea[aria-label=\"Preset system prompt\"]').value"),
    "You are a helpful local assistant.",
  );
  assert.deepEqual(
    JSON.parse(await evaluate("document.querySelector('textarea[aria-label=\"Preset stop sequences\"]').value")),
    ["NEVER_MATCH_MODelfILE_ACCEPTANCE_72F4"],
  );
  await field("Maximum output tokens", "4");
  await click("Save preset");
  await saved(2);
  await until(
    async () =>
      (await settings.get()).orvletEnginePresets?.find((preset) => preset.alias === "fixture-named")
        ?.maxTokens === 4,
    "edited preset persisted",
  );
  await supervisor.stop();
  await supervisor.start();
  const savedPresets = (await createSettingService().get()).orvletEnginePresets;
  assert.equal(savedPresets?.find((preset) => preset.alias === "fixture-named")?.maxTokens, 4);
  assert.equal(savedPresets?.find((preset) => preset.alias === "fixture-named")?.presencePenalty, -0.5);
  assert.equal(savedPresets?.find((preset) => preset.alias === "fixture-named")?.frequencyPenalty, 1.25);
  await window.reload();
  await until(
    async () =>
      evaluate("document.querySelectorAll('[data-testid=orvlet-engine-preset]').length === 2"),
    "persisted editor after renderer restart",
  );
  const restarted = await generate("fixture-named");
  assert.equal(restarted.status, 200);
  assert.equal(restarted.tokens, 4);
  await edit("fixture-named");
  assert.equal(await evaluate("document.querySelector('input[aria-label=\"Presence penalty\"]').value"), "-0.5");
  assert.equal(await evaluate("document.querySelector('input[aria-label=\"Frequency penalty\"]').value"), "1.25");
  await click("Cancel");
  await writeFile(join(directory, "presets.png"), (await window.webContents.capturePage()).toPNG());
  await click("Delete fixture-named");
  await saved(1);
  await until(
    async () =>
      !(await api("/v1/models")).json.data.some(
        (entry: { id: string }) => entry.id === "fixture-named",
      ),
    "deleted alias removed from Engine",
  );
  const deleted = await generate("fixture-named");
  assert.equal(deleted.status, 404);
  await click(`Delete defaults for ${model.id}`);
  await saved(0);
  await add(model.id, model.id, "2");
  await click("Save preset");
  await saved(1);
  await until(
    async () => evaluate("document.body.innerText.includes('has the name of a model on this Mac')"),
    "native alias/model collision reported",
  );
  await click(`Delete ${model.id}`);
  await saved(0);
  const ggufModel = models.find((candidate) => candidate.id.startsWith("library/gguf/"))!;
  assert.ok(ggufModel && ggufModel.format === "gguf");
  await add(ggufModel.id, "fixture-gguf", "3");
  await click("Save preset");
  await saved(1);
  await until(
    async () =>
      (await api("/v1/models")).json.data.some(
        (entry: { id: string }) => entry.id === "fixture-gguf",
      ),
    "GGUF alias admitted",
  );
  const ggufNamed = await generate("fixture-gguf");
  const ggufExplicit = await generate("fixture-gguf", 8);
  assert.equal(ggufNamed.status, 200);
  assert.equal(ggufNamed.tokens, 3);
  assert.equal(ggufExplicit.status, 200);
  assert.equal(ggufExplicit.tokens, 8);
  assert.ok(ggufNamed.text && ggufExplicit.text);
  await click("Delete fixture-gguf");
  await saved(0);
  assert.equal(
    createHash("sha256")
      .update(await readFile(executable))
      .digest("hex"),
    engineSHA256,
  );
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        verified: true,
        engineSHA256,
        model: model.id,
        events,
        listing,
        savedPresets,
        named,
        explicit,
        defaults,
        restarted,
        deleted,
        ggufModel: ggufModel.id,
        ggufNamed,
        ggufExplicit,
        scope:
          "Actual Presets editor and useSettings, real persisted settings/Main supervisor, real MLX/GGUF generation; renderer reload and native Engine restart. No installed-app navigation, idle/pinning, draft or adapter acceptance claimed.",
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

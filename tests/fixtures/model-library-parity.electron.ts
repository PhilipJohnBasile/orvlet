import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain } from "electron";
import { createSettingService } from "../../packages/services/src/setting/settingService.js";
import {
  buildOrvletEngineOptions,
  createOrvletEngineSupervisor,
  answerOrvletEngineRequest,
} from "../../packages/desktop/src/main/orvletEngine.js";
import {
  hostOrvletEngineRequestSchema,
  hostOrvletEngineResultSchema,
  modelLibraryFoldersSchema,
} from "../../packages/shared/src/index.js";
const directory = process.env.ORVLET_LIBRARY_FIXTURE_DIR!;
const home = process.env.ORVLET_DESKTOP_HOME_DIR!;
assert.ok(directory && home && home.startsWith(directory));
app.setPath("userData", join(home, "chromium"));
const settings = createSettingService();
const roots = [
  { id: "offline", path: join(directory, "unavailable-volume") },
  { id: "mlx", path: "/private/tmp/orvlet-parity-fixtures/library-a/qwen3-0.6b-mlx" },
  { id: "gguf", path: "/private/tmp/orvlet-parity-fixtures/gguf/qwen3-0.6b" },
];
const supervisor = createOrvletEngineSupervisor({
  executablePath: process.env.ORVLET_LIBRARY_FIXTURE_ENGINE!,
  env: process.env,
  logger: { info: console.error, warn: console.error },
  engineOptions: async () =>
    buildOrvletEngineOptions(await settings.get(), join(home, "data"), home),
});
let window: BrowserWindow;
const events: unknown[] = [];
const snapshot = async () => {
  const models = await supervisor.listModels(true);
  return {
    folders: (await settings.get()).orvletModelLibraryFolders ?? [],
    models,
    state: await supervisor.refreshStatus(),
  };
};
ipcMain.handle("fixture:read", snapshot);
ipcMain.handle("fixture:save", async (_event, input) => {
  const folders = modelLibraryFoldersSchema.parse(input);
  await settings.update({ orvletModelLibraryFolders: folders });
  events.push({ action: "saveFolders", ids: folders.map((folder) => folder.id) });
  return snapshot();
});
ipcMain.handle("fixture:template", async (_event, input) => {
  const operations: Record<string, string> = {
    read: "chatTemplate",
    preview: "previewChatTemplate",
    save: "saveChatTemplate",
    reset: "resetChatTemplate",
    reload: "reloadChatTemplate",
  };
  const request = hostOrvletEngineRequestSchema.parse({
    type: "orvlet-engine-request",
    requestId: crypto.randomUUID(),
    operation: operations[input.action],
    model: input.model,
    ...(input.edit ? { templateEdit: input.edit } : {}),
  });
  const result = hostOrvletEngineResultSchema.parse({
    type: "orvlet-engine-result",
    requestId: request.requestId,
    ...(await answerOrvletEngineRequest(supervisor, request)),
  });
  if (!result.ok) throw new Error(result.error);
  events.push({ action: input.action, model: input.model });
  return result.chatTemplate ?? result.templatePreview;
});
async function until(check: () => Promise<boolean>, description: string, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(
    `Timed out: ${description}. UI: ${await window.webContents.executeJavaScript("document.body.innerText.slice(-4000)")}`,
  );
}
const evaluate = (source: string) => window.webContents.executeJavaScript(source, true);
async function click(label: string) {
  await until(
    async () =>
      evaluate(
        `Array.from(document.querySelectorAll('button')).some(b => (b.getAttribute('aria-label') === ${JSON.stringify(label)} || b.textContent.trim() === ${JSON.stringify(label)}) && !b.disabled)`,
      ),
    `button ${label}`,
  );
  await evaluate(
    `Array.from(document.querySelectorAll('button')).find(b => (b.getAttribute('aria-label') === ${JSON.stringify(label)} || b.textContent.trim() === ${JSON.stringify(label)}) && !b.disabled).click()`,
  );
}
async function generate(model: string) {
  const endpoint = await supervisor.endpoint();
  const response = await fetch(`${endpoint.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${endpoint.token}` },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "Reply with the word hello. /no_think" }],
      max_tokens: 16,
      temperature: 0,
    }),
    signal: AbortSignal.timeout(60_000),
  });
  const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return { status: response.status, text: data.choices?.[0]?.message?.content ?? "" };
}
async function main() {
  await settings.update({
    orvletModelsDirectory: join(home, "managed"),
    orvletModelLibraryFolders: roots,
  });
  await app.whenReady();
  window = new BrowserWindow({
    show: false,
    width: 1200,
    height: 950,
    webPreferences: {
      preload: join(directory, "preload.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await window.loadFile(join(directory, "index.html"));
  await until(
    async () =>
      evaluate(
        "document.querySelectorAll('[data-testid=model-library-folder-row]').length === 3 && document.body.innerText.includes('Unavailable')",
      ),
    "native folder scan",
  );
  const before = await supervisor.listModels();
  const mlx = before.find((model) => model.id.startsWith("library/mlx/"))!;
  const gguf = before.find((model) => model.id.startsWith("library/gguf/"))!;
  assert.ok(mlx && gguf && mlx.kind === "chat" && gguf.kind === "chat");
  assert.ok(before.every((model) => model.deletable === false));
  await click("Move folder 3 up");
  await until(
    async () =>
      (await settings.get()).orvletModelLibraryFolders?.map((folder) => folder.id).join() ===
      "offline,gguf,mlx",
    "saved order",
  );
  await until(
    async () =>
      evaluate(
        "!document.querySelector('[data-testid=model-library-folder-row] button').disabled || !document.body.innerText.includes('Applying and scanning')",
      ),
    "scan acknowledged",
  );
  assert.deepEqual(
    (await supervisor.listModels()).map((model) => model.id).sort(),
    before.map((model) => model.id).sort(),
  );
  await writeFile(join(directory, "folders.png"), (await window.webContents.capturePage()).toPNG());
  await supervisor.load(mlx.id, 4096);
  const mlxGeneration = await generate(mlx.id);
  assert.equal(mlxGeneration.status, 200);
  assert.ok(mlxGeneration.text);
  await evaluate(`document.querySelector('button[data-model=${JSON.stringify(mlx.id)}]').click()`);
  await until(
    async () =>
      evaluate(
        "!!document.querySelector('textarea[aria-label=\"Default chat template\"]:not(:disabled)')",
      ),
    "real template read",
  );
  await evaluate(
    `(() => { const field = document.querySelector('textarea[aria-label="Default chat template"]'); const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(field, 'ORVLET_TEMPLATE_UI\\n' + field.value); field.dispatchEvent(new Event('input', { bubbles: true })); })()`,
  );
  await click("Validate and preview");
  await until(
    async () => evaluate("document.body.innerText.includes('Validated ')"),
    "template preview",
  );
  assert.ok(
    await evaluate(
      "document.querySelector('section[aria-label=\"Template preview\"]').innerText.includes('ORVLET_TEMPLATE_UI')",
    ),
  );
  await click("Save");
  await until(
    async () => evaluate("document.body.innerText.includes('Revision 1')"),
    "template save",
  );
  await click("Close");
  await evaluate(`document.querySelector('button[data-model=${JSON.stringify(mlx.id)}]').click()`);
  await until(
    async () =>
      evaluate(
        "document.body.innerText.includes('Revision 1') && !!document.querySelector('textarea:not(:disabled)')",
      ),
    "saved view after reopening",
  );
  assert.ok(
    await evaluate(
      "document.querySelector('textarea[aria-label=\"Default chat template\"]').value.startsWith('ORVLET_TEMPLATE_UI')",
    ),
  );
  await click("Reload model");
  await until(
    async () => evaluate("document.body.innerText.includes('The saved template is active.')"),
    "template reload",
    60_000,
  );
  const templateGeneration = await generate(mlx.id);
  assert.equal(templateGeneration.status, 200);
  assert.ok(templateGeneration.text);
  await writeFile(
    join(directory, "template.png"),
    (await window.webContents.capturePage()).toPNG(),
  );
  await click("Reset to installed");
  await until(
    async () => evaluate("document.body.innerText.includes('Revision 2')"),
    "template reset",
  );
  await click("Reload model");
  await until(
    async () => evaluate("document.body.innerText.includes('The saved template is active.')"),
    "reset reload",
    60_000,
  );
  await click("Close");
  await until(
    async () => evaluate("!document.querySelector('[data-testid=chat-template-editor]')"),
    "editor close",
  );
  await evaluate(
    "Array.from(document.querySelectorAll('[data-testid=model-library-folder-row]')).at(2).querySelector('button:last-child').click()",
  );
  await until(
    async () =>
      !(await settings.get()).orvletModelLibraryFolders?.some((folder) => folder.id === "mlx"),
    "removed resident root",
  );
  await until(
    async () => !(await supervisor.listModels()).some((model) => model.id === mlx.id),
    "removed catalog entry",
  );
  const removedGeneration = await generate(mlx.id);
  assert.notEqual(removedGeneration.status, 200);
  await supervisor.load(gguf.id, 4096);
  const ggufGeneration = await generate(gguf.id);
  assert.equal(ggufGeneration.status, 200);
  assert.ok(ggufGeneration.text);
  const saved = (await settings.get()).orvletModelLibraryFolders;
  await supervisor.stop();
  await supervisor.start();
  assert.deepEqual((await createSettingService().get()).orvletModelLibraryFolders, saved);
  const restarted = await supervisor.listModels(true);
  assert.deepEqual(
    restarted.map((model) => model.id),
    [gguf.id],
  );
  assert.equal(
    (await supervisor.refreshStatus()).status?.libraryFolderStatus?.find(
      (folder) => folder.id === "offline",
    )?.state,
    "unavailable",
  );
  const raw = JSON.parse(await readFile(join(home, ".orvlet/v2/setting.json"), "utf8"));
  assert.equal(raw.orvletModelsDirectory, join(home, "managed"));
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        verified: true,
        engineSHA256: createHash("sha256")
          .update(await readFile(process.env.ORVLET_LIBRARY_FIXTURE_ENGINE!))
          .digest("hex"),
        scope:
          "Actual Electron components, real settings service, real Engine supervisor/control protocol and MLX/GGUF inference; native directory chooser and Finder are not automated.",
        events,
        initialModelIds: before.map((model) => model.id),
        savedFolders: saved,
        restartedModelIds: restarted.map((model) => model.id),
        mlxGeneration,
        templateGeneration,
        removedGeneration,
        ggufGeneration,
        managedDirectory: raw.orvletModelsDirectory,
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

import assert from "node:assert/strict";
import { mkdir, writeFile, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain } from "electron";
import { createKnowledgeService } from "../../packages/services/src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../../packages/services/src/knowledge/knowledgeStore.js";
import { knowledgeSourceWatchRequestSchema } from "../../packages/shared/src/knowledge.js";

const directory = process.env.ORVLET_KNOWLEDGE_FIXTURE_DIR!;
assert.ok(directory && directory.includes("orvlet-knowledge-watch-"));
app.setPath("userData", join(directory, "chromium"));
const source = join(directory, "source"),
  file = join(source, "watched.md");
const store = createKnowledgeStore(join(directory, "knowledge"));
let networkCalls = 0;
const options = {
  store,
  credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
  fetch: (async () => {
    networkCalls++;
    throw new Error("No network in watch acceptance");
  }) as typeof fetch,
  resolvePdfExtractor: async () => undefined,
};
let service = createKnowledgeService(options);
let window: BrowserWindow;
let subscription: { dispose(): void };
const receipts: unknown[] = [];
const allowed = new Set([
  "listCollections",
  "createCollection",
  "addSources",
  "reindex",
  "removeSource",
  "inspect",
  "setSourceWatch",
]);
ipcMain.handle("knowledge:call", async (_event, method: string, request: unknown) => {
  if (!allowed.has(method)) throw new Error(`Fixture refuses ${method}`);
  if (method === "setSourceWatch") {
    const input = knowledgeSourceWatchRequestSchema.parse(request);
    const response = await service.setSourceWatch(input);
    receipts.push({
      operation: "setSourceWatch",
      enabled: input.enabled,
      state: response.sources[0]?.watchStatus?.state,
    });
    return response;
  }
  return (service[method as keyof typeof service] as (input: unknown) => unknown)(request);
});
const evaluate = (script: string) => window.webContents.executeJavaScript(script, true);
async function until(predicate: () => Promise<boolean>, label: string) {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await delay(40);
  }
  throw new Error(`Timed out: ${label}: ${await evaluate("document.body.innerText")}`);
}
async function click(label: string) {
  const expression = `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled)`;
  await until(async () => Boolean(await evaluate(expression)), label);
  await evaluate(`${expression}.click()`);
}
async function input(label: string, text: string) {
  await evaluate(
    `(()=>{const e=document.querySelector('input[aria-label='+${JSON.stringify(JSON.stringify(label))}+']');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(text)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`,
  );
}
function follow() {
  subscription = service.onDidChangeCollections((event) => {
    if (!window.isDestroyed()) window.webContents.send("knowledge:change", event);
  });
}
async function main() {
  await mkdir(source, { recursive: true });
  await writeFile(file, "# Watched source\nInitial indexed snapshot");
  await app.whenReady();
  window = new BrowserWindow({
    show: false,
    width: 1280,
    height: 1000,
    webPreferences: {
      preload: join(directory, "preload.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [`--fixture-workspace=${source}`],
    },
  });
  follow();
  await window.loadFile(join(directory, "index.html"));
  await until(
    async () =>
      Boolean(
        await evaluate("document.querySelector('input[aria-label=\"New collection name\"]')"),
      ),
    "Knowledge section",
  );
  await input("New collection name", "Watch acceptance");
  await click("New collection");
  await until(
    async () =>
      Boolean(await evaluate("document.querySelector('[data-testid=knowledge-collection]')")),
    "created collection",
  );
  await input("Add a path to Watch acceptance", source);
  await click("Add");
  await service.whenIdle();
  const collection = (await service.listCollections({ workspace: { workspacePath: source } }))
    .collections[0]!;
  const index = async () => (await store.readIndex(collection.id))!;
  await click("Watch");
  await service.whenIdle();
  await until(
    async () => evaluate("document.body.innerText.includes('Watching for changes')"),
    "watch active",
  );
  assert.equal(
    await evaluate(
      "document.body.innerText.includes('Automatic refresh updates the keyword index only')",
    ),
    true,
  );
  await writeFile(file, "# Watched source\nActual UI watch change");
  await until(
    async () => (await index()).files[0]?.chunks[0]?.text.includes("Actual UI watch") ?? false,
    "native edit refresh",
  );
  const replacement = join(source, "save.tmp");
  await writeFile(replacement, "# Atomic replacement\nRenamed file snapshot");
  await rename(replacement, file);
  await until(
    async () =>
      (await index()).files[0]?.chunks[0]?.text.includes("Renamed file snapshot") ?? false,
    "atomic save",
  );
  await click("Inspect passages");
  await click(file);
  await until(
    async () => evaluate("document.body.innerText.includes('Renamed file snapshot')"),
    "visible refreshed chunks",
  );
  await evaluate("document.querySelector('[data-slot=dialog-close]').click()");
  await click("Pause watching");
  await service.whenIdle();
  const paused = await index();
  await writeFile(file, "Paused file content");
  await delay(750);
  assert.deepEqual(await index(), paused);
  await click("Watch");
  await service.whenIdle();
  await until(
    async () => (await index()).files[0]?.chunks[0]?.text.includes("Paused file content") ?? false,
    "resume catchup",
  );
  subscription.dispose();
  service.disposeAll();
  await service.whenIdle();
  await writeFile(file, "Offline edit restored after owner restart");
  service = createKnowledgeService(options);
  follow();
  await service.whenIdle();
  await window.reload();
  await until(
    async () => evaluate("document.body.innerText.includes('Watching for changes')"),
    "persisted watch UI after restart",
  );
  assert.match((await index()).files[0]!.chunks[0]!.text, /Offline edit restored/);
  // A missing root is visible, while the replacement root is detected and watched again.
  await rm(source, { recursive: true });
  await until(
    async () => evaluate("document.body.innerText.includes('Source missing')"),
    "missing root error",
  );
  await mkdir(source);
  await writeFile(file, "Returned root current content");
  await until(
    async () => (await index()).files[0]?.chunks[0]?.text.includes("Returned root") ?? false,
    "root recreated",
  );
  await until(
    async () => evaluate("document.body.innerText.includes('Watching for changes')"),
    "watch resumed",
  );
  await writeFile(join(directory, "watch.png"), (await window.webContents.capturePage()).toPNG());
  assert.equal(await readFile(file, "utf8"), "Returned root current content");
  assert.equal(networkCalls, 0);
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        passed: true,
        scope:
          "Actual KnowledgeSection and persisted service behind fixture IPC; no production Local Host routing",
        assertions: [
          "opt-in UI",
          "keyword-only disclosure",
          "native edit",
          "atomic rename",
          "visible chunks",
          "pause",
          "restart catch-up",
          "missing root error",
          "root recreation",
          "source bytes preserved",
          "zero network",
        ],
        networkCalls,
        receipts,
      },
      null,
      2,
    ),
  );
}
void main()
  .then(() => app.exit(0))
  .catch(async (error) => {
    await writeFile(
      join(directory, "failure.txt"),
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    console.error(error);
    app.exit(1);
  })
  .finally(() => {
    subscription?.dispose();
    service.disposeAll();
  });

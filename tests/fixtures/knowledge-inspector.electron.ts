import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, ipcMain } from "electron";
import { createKnowledgeService } from "../../packages/services/src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../../packages/services/src/knowledge/knowledgeStore.js";
import {
  knowledgeInspectionRequestSchema,
  knowledgeInspectionResponseSchema,
} from "../../packages/shared/src/knowledge-inspection.js";
const directory = process.env.ORVLET_KNOWLEDGE_FIXTURE_DIR!;
assert.ok(directory && directory.includes("orvlet-knowledge-inspector-"));
app.setPath("userData", join(directory, "chromium"));
const source = join(directory, "source");
const store = createKnowledgeStore(join(directory, "knowledge"));
const options = {
  store,
  credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
  fetch: (async () => {
    throw new Error("No network is allowed in inspection acceptance");
  }) as typeof fetch,
  resolvePdfExtractor: async () => undefined,
};
let service = createKnowledgeService(options);
let window: BrowserWindow;
let subscription: { dispose(): void };
const receipts: unknown[] = [];
const allowed = new Set([
  "listCollections",
  "getRetrievalSettings",
  "createCollection",
  "addSources",
  "reindex",
  "removeSource",
  "inspect",
]);
ipcMain.handle("knowledge:call", async (_event, method: string, request: unknown) => {
  if (!allowed.has(method)) throw new Error(`Fixture refuses ${method}`);
  if (method === "inspect") {
    const input = knowledgeInspectionRequestSchema.parse(request);
    const result = knowledgeInspectionResponseSchema.parse(await service.inspect(input));
    receipts.push({
      operation: "inspect",
      status: result.status,
      ...(result.status === "files" ||
      result.status === "chunks" ||
      result.status === "relationships"
        ? { total: result.total, offset: result.offset, revision: result.revision }
        : {}),
    });
    return result;
  }
  return (service[method as keyof typeof service] as (input: unknown) => unknown)(request);
});
const evaluate = (script: string) => window.webContents.executeJavaScript(script, true);
async function until(predicate: () => Promise<boolean>, label: string) {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await delay(30);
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
    `(()=>{ const e=document.querySelector('input[aria-label='+${JSON.stringify(JSON.stringify(label))}+']'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(text)}); e.dispatchEvent(new Event('input',{bubbles:true})); })()`,
  );
}
async function main() {
  await mkdir(source, { recursive: true });
  const path = join(source, "00-manual.md");
  const content = [
    "# Inspection marker",
    ...Array.from(
      { length: 750 },
      (_, i) =>
        `Line ${i + 2} literal <script>window.UNSAFE=true</script> and ${"details ".repeat(12)}`,
    ),
  ].join("\n");
  await writeFile(path, content);
  for (let i = 1; i <= 23; i++)
    await writeFile(join(source, `${String(i).padStart(2, "0")}-short.txt`), `Short ${i}`);
  const originalHash = createHash("sha256").update(content).digest("hex");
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
  subscription = service.onDidChangeCollections((event) => {
    if (!window.isDestroyed()) window.webContents.send("knowledge:change", event);
  });
  await window.loadFile(join(directory, "index.html"));
  await until(
    async () =>
      Boolean(
        await evaluate("document.querySelector('input[aria-label=\"New collection name\"]')"),
      ),
    "Settings Knowledge",
  );
  await input("New collection name", "Inspector acceptance");
  await click("New collection");
  await until(
    async () =>
      Boolean(await evaluate("document.querySelector('[data-testid=knowledge-collection]')")),
    "new collection",
  );
  await input("Add a path to Inspector acceptance", source);
  await click("Add");
  await service.whenIdle();
  await until(
    async () =>
      (await service.listCollections({ workspace: { workspacePath: source } })).collections[0]
        ?.state === "indexed",
    "real indexing",
  );
  await delay(350);
  await click("Inspect passages");
  await until(
    async () => evaluate("document.body.innerText.includes('1–20 of 24')"),
    "paged files",
  );
  await click("Relationships");
  await until(
    async () =>
      evaluate("Boolean(document.querySelector('[data-testid=knowledge-relationships]'))"),
    "relationships view",
  );
  assert.ok(
    await evaluate(
      "document.body.innerText.includes('Folder root') && document.body.innerText.includes('Collection snapshot completed')",
    ),
  );
  assert.ok(await evaluate("document.querySelectorAll('time').length > 0"));
  await writeFile(
    join(directory, "relationships.png"),
    (await window.webContents.capturePage()).toPNG(),
  );
  await click("Next");
  await until(
    async () => evaluate("document.body.innerText.includes('21–24 of 24')"),
    "second file page",
  );
  await click("Previous");
  await input("Filter indexed files", "00-manual");
  await click("Filter");
  await until(async () => evaluate("document.body.innerText.includes('1–1 of 1')"), "path filter");
  await click(path);
  await until(
    async () => evaluate("Boolean(document.querySelector('[aria-label=\"Document order\"]'))"),
    "document relationship order",
  );
  await click("Next");
  await until(
    async () =>
      evaluate("Boolean(document.querySelector('[aria-label=\"Relationship passage 21\"]'))"),
    "relationship second page",
  );
  await click("← Passage 20");
  await until(
    async () => evaluate("Boolean(document.querySelector('[aria-label=\"Passage 20\"]'))"),
    "neighbor passage",
  );
  await click("Passages");
  await until(
    async () =>
      evaluate("document.querySelectorAll('[data-testid=knowledge-chunk-text]').length===20"),
    "full chunk page",
  );
  assert.equal(await evaluate("Boolean(window.UNSAFE)"), false);
  const firstText = await evaluate(
    "document.querySelector('[data-testid=knowledge-chunk-text]').textContent",
  );
  const collection = (await service.listCollections({ workspace: { workspacePath: source } }))
    .collections[0]!;
  const index = (await store.readIndex(collection.id))!;
  assert.equal(firstText, index.files.find((file) => file.path === path)!.chunks[0]!.text);
  assert.ok(
    await evaluate(
      "document.body.innerText.includes('Heading: Inspection marker') && document.body.innerText.includes('lines 1–')",
    ),
  );
  await click("Next");
  await until(
    async () =>
      evaluate("document.querySelector('article')?.getAttribute('aria-label')==='Passage 21'"),
    "next chunk page",
  );
  await writeFile(join(directory, "chunks.png"), (await window.webContents.capturePage()).toPNG());
  await click("Relationships");
  await until(
    async () =>
      evaluate("Boolean(document.querySelector('[data-testid=knowledge-relationships]'))"),
    "relationships before invalidation",
  );
  await service.updateCollection({
    id: collection.id,
    description: "Changed while inspector open",
  });
  await until(
    async () => evaluate("document.body.innerText.includes('collection or index changed')"),
    "definition stale notice",
  );
  assert.equal(
    await evaluate("document.querySelectorAll('[data-testid=knowledge-relationships]').length"),
    0,
  );
  assert.equal(
    await evaluate("document.querySelectorAll('[data-testid=knowledge-chunk-text]').length"),
    0,
  );
  await click("Refresh index view");
  await until(
    async () => evaluate("document.body.innerText.includes('1–20 of 24')"),
    "refresh existing snapshot",
  );
  await evaluate("document.querySelector('[data-slot=dialog-close]').click()");
  subscription.dispose();
  service.disposeAll();
  service = createKnowledgeService(options);
  subscription = service.onDidChangeCollections((event) =>
    window.webContents.send("knowledge:change", event),
  );
  await click("Inspect passages");
  await until(
    async () => evaluate("document.body.innerText.includes('1–20 of 24')"),
    "restart persisted index",
  );
  await service.removeSource({ id: collection.id, path: source });
  await service.whenIdle();
  await until(
    async () => evaluate("document.body.innerText.includes('collection or index changed')"),
    "removed source invalidation",
  );
  await click("Refresh index view");
  await until(
    async () => evaluate("document.body.innerText.includes('No indexed files match')"),
    "removed source empty view",
  );
  assert.equal(
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex"),
    originalHash,
  );
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        passed: true,
        scope:
          "Actual KnowledgeSection, relationship graph, recorded timeline and passage navigation; real local service, index and IPC; isolated Electron",
        sourceHashUnchanged: originalHash,
        files: 24,
        chunks: index.files.find((file) => file.path === path)!.chunks.length,
        receipts,
      },
      null,
      2,
    ),
  );
}
void main()
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  )
  .finally(() => {
    subscription?.dispose();
    service.disposeAll();
  });

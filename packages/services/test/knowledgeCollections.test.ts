// specs/knowledge-collections.md: chunking, BM25 ranking, citations, the secret-file exclusion,
// incremental reindex, stale jobs, visibility, hybrid ranking, the agent search and the contributor.
// Run with: pnpm exec tsx --test packages/services/test/knowledgeCollections.test.ts
import assert from "node:assert/strict";
import { access, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { formatKnowledgeLocation, KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY } from "@orvlet/shared";
import { isSecretFilePath } from "@orvlet/shared";
import { chunkText, KNOWLEDGE_CHUNK_MAX_CHARS } from "../src/knowledge/knowledgeChunking.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createOpenAiCompatibleEmbeddingProvider,
  createOrvletEngineEmbeddingProvider,
  redactEmbeddingSecrets,
  KNOWLEDGE_ENGINE_NO_MODEL,
  KNOWLEDGE_ENGINE_UNAVAILABLE,
  splitEngineEmbeddingBatches,
  type KnowledgeEmbeddingProvider,
  type KnowledgeEngineEmbeddingAccess,
} from "../src/knowledge/knowledgeEmbeddings.js";
import { createOrvletEngineMediaService } from "../src/model-provider/orvletEngineMedia.js";
import { SKIP_PDF_UNAVAILABLE, SKIP_SECRET } from "../src/knowledge/knowledgeIndexer.js";
import { createHelperPdfExtractor, type KnowledgePdfExtractor } from "../src/knowledge/knowledgePdf.js";
import {
  bm25Scores,
  fuseReciprocalRanks,
  knowledgeQueryTerms,
  toBm25Document,
  tokenizeKnowledgeText,
} from "../src/knowledge/knowledgeRanking.js";
import { resolveKnowledgeCollectionArgument } from "../src/knowledge/knowledgeSearch.js";
import {
  createKnowledgeService,
  createKnowledgeWorkspaceInstructionContributor,
  type CreateKnowledgeServiceOptions,
} from "../src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../src/knowledge/knowledgeStore.js";
import { createRendererCredentialService } from "../src/credential/credentialService.js";
import { composeWorkspaceInstructions } from "../src/workspace-instructions/workspaceInstructions.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const builtPdfHelper = join(repoRoot, "packages/desktop/resources/pdf-text/orvlet-pdf-text");

async function tempDir(t: test.TestContext, prefix: string): Promise<string> {
  // ORVLET_TEST_TMP_DIR keeps fixtures in a chosen folder (tsx needs a short TMPDIR for its socket).
  const dir = await mkdtemp(join(process.env.ORVLET_TEST_TMP_DIR ?? tmpdir(), `orvlet-kc-${prefix}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A small valid PDF with a Helvetica text layer, one array of lines per page. */
function buildPdf(pages: string[][]): Buffer {
  const objects: (string | null)[] = [];
  const add = (body: string | null): number => objects.push(body);
  const catalog = add(null);
  const pagesObject = add(null);
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const kids: number[] = [];
  for (const lines of pages) {
    const operations = lines
      .map((line, index) => `BT /F1 12 Tf 72 ${720 - index * 16} Td (${line.replace(/[\\()]/gu, (c) => `\\${c}`)}) Tj ET`)
      .join("\n");
    const content = add(`<< /Length ${Buffer.byteLength(operations)} >>\nstream\n${operations}\nendstream`);
    kids.push(
      add(
        `<< /Type /Page /Parent ${pagesObject} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`,
      ),
    );
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObject} 0 R >>`;
  objects[pagesObject - 1] = `<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(out));
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

function memoryCredentials() {
  const values = new Map<string, string>();
  return {
    values,
    async load(key: string) {
      return values.get(key) ?? null;
    },
    async save(key: string, value: string) {
      values.set(key, value);
    },
    async delete(key: string) {
      values.delete(key);
    },
  };
}

/** Deterministic embedder: counts of a few topic words, so related text is close. */
function fakeEmbedder(calls: string[][]): KnowledgeEmbeddingProvider {
  const topics = ["engine", "motor", "turbine", "garden", "flower", "soil"];
  return {
    identity: "fake|embedder",
    async embed(texts) {
      calls.push([...texts]);
      return texts.map((text) => {
        const lower = text.toLowerCase();
        return Float32Array.from(topics.map((topic) => (lower.includes(topic) ? 1 : 0) + 0.01));
      });
    },
  };
}

async function createService(
  t: test.TestContext,
  overrides: Partial<CreateKnowledgeServiceOptions> = {},
) {
  const data = await tempDir(t, "data");
  const credentials = memoryCredentials();
  const service = createKnowledgeService({
    store: createKnowledgeStore(join(data, "knowledge")),
    credentials,
    fetch: (async () => {
      throw new Error("no network in tests");
    }) as typeof fetch,
    resolvePdfExtractor: async () => undefined,
    ...overrides,
  });
  t.after(() => service.disposeAll());
  return { service, data, credentials };
}

// ---- Chunking ----

test("chunks keep 1-based line spans, cover every non-blank line and respect the size limit", () => {
  const lines = Array.from({ length: 300 }, (_, index) => `Line ${index + 1} says something about topic ${index % 7}.`);
  const chunks = chunkText(lines.join("\n"));
  assert.ok(chunks.length > 3);
  assert.equal(chunks[0]!.startLine, 1);
  assert.equal(chunks.at(-1)!.endLine, 300);
  for (const chunk of chunks) {
    assert.ok(chunk.text.length <= KNOWLEDGE_CHUNK_MAX_CHARS, `chunk of ${chunk.text.length} characters`);
    const expected = lines.slice(chunk.startLine - 1, chunk.endLine).join("\n");
    assert.equal(chunk.text, expected);
  }
  // Size cuts repeat the last two lines of the previous chunk.
  assert.equal(chunks[1]!.startLine, chunks[0]!.endLine - 1);
  const covered = new Set(chunks.flatMap((chunk) => Array.from({ length: chunk.endLine - chunk.startLine + 1 }, (_, i) => chunk.startLine + i)));
  assert.equal(covered.size, 300);
});

test("Markdown chunks end at headings and carry the nearest heading", () => {
  const section = (title: string) => [`## ${title}`, ...Array.from({ length: 30 }, (_, i) => `${title} detail ${i} with enough words to count.`)];
  const text = ["# Manual", "", ...section("Install"), "", ...section("Upgrade"), "```", "# not a heading", "```"].join("\n");
  const chunks = chunkText(text, { markdown: true });
  const upgrade = chunks.find((chunk) => chunk.text.startsWith("## Upgrade"));
  assert.ok(upgrade, "a chunk starts at the Upgrade heading");
  assert.equal(upgrade.heading, "Upgrade");
  assert.ok(chunks.every((chunk) => chunk.heading !== "not a heading"));
  assert.ok(chunks.some((chunk) => chunk.heading === "Install"));
});

test("a very long line is split into pieces that keep its line number; PDF chunks carry the page", () => {
  const long = "x".repeat(KNOWLEDGE_CHUNK_MAX_CHARS * 2 + 10);
  const chunks = chunkText(`first\n${long}\nlast`, { page: 4 });
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((chunk) => chunk.page === 4));
  assert.ok(chunks.some((chunk) => chunk.startLine === 2 && chunk.endLine === 2));
  assert.ok(chunks.every((chunk) => chunk.text.length <= KNOWLEDGE_CHUNK_MAX_CHARS));
});

// ---- Ranking ----

test("tokens split camelCase and acronyms; query terms drop stop words", () => {
  assert.deepEqual(tokenizeKnowledgeText("parseHTTPResponse"), ["parsehttpresponse", "parse", "http", "response"]);
  assert.deepEqual(knowledgeQueryTerms("What is the torque for the widget?"), ["torque", "widget"]);
});

test("BM25 ranks the passage with rarer and repeated terms first", () => {
  const documents = [
    toBm25Document("The widget is blue and the widget is small."),
    toBm25Document("Torque the widget bolts to 12 newton meters."),
    toBm25Document("Gardens need water."),
  ];
  const scores = bm25Scores(knowledgeQueryTerms("widget torque"), documents);
  assert.ok(scores[1]! > scores[0]!, "the passage with the rare term wins");
  assert.equal(scores[2], 0);
  const fused = fuseReciprocalRanks([0, 2, 1], [3, 0, 0]);
  assert.ok(fused[0]! > 0 && fused[1]! > fused[2]!);
});

test("a collection argument resolves by name, id or description words", () => {
  const collections = [
    { id: "kc_aaaaaaaa", name: "Manuals", description: "Equipment maintenance guides" },
    { id: "kc_bbbbbbbb", name: "Recipes", description: "Cooking notes" },
  ];
  assert.equal(resolveKnowledgeCollectionArgument(collections, "manuals")?.id, "kc_aaaaaaaa");
  assert.equal(resolveKnowledgeCollectionArgument(collections, "kc_bbbbbbbb")?.name, "Recipes");
  assert.equal(resolveKnowledgeCollectionArgument(collections, "cooking")?.name, "Recipes");
  assert.equal(resolveKnowledgeCollectionArgument(collections, "astronomy"), undefined);
});

test("the shared secret-file classification matches the agent guard", () => {
  for (const path of ["/p/.env", "/p/.env.local", "/p/server.key", "/home/u/.ssh/config", "/p/id_ed25519", "/p/.aws/credentials", "/p/.npmrc"]) {
    assert.ok(isSecretFilePath(path), path);
  }
  for (const path of ["/p/.env.example", "/p/id_ed25519.pub", "/p/readme.md"]) assert.ok(!isSecretFilePath(path), path);
});

// ---- Service ----

async function writeSampleFolder(root: string): Promise<void> {
  await mkdir(join(root, "docs"), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
  await mkdir(join(root, ".hidden"), { recursive: true });
  await writeFile(
    join(root, "docs", "maintenance.md"),
    "# Maintenance\n\n## Flux capacitor\nRecalibrate the flux capacitor every 90 days.\nUse the calibration wand.\n\n## Widget\nTorque the widget bolts to 12 newton meters.\n",
  );
  await writeFile(join(root, "src", "engine.ts"), "export function startEngine() {\n  // spin the turbine motor\n  return 'engine running';\n}\n");
  await writeFile(join(root, "notes.txt"), "Garden notes: water the flower beds and check the soil.\n");
  await writeFile(join(root, ".env"), "API_TOKEN=supersecretvalue\n");
  await writeFile(join(root, "id_rsa"), "-----BEGIN PRIVATE KEY----- supersecretvalue\n");
  await writeFile(join(root, "node_modules", "pkg", "index.js"), "module.exports = 'supersecretvalue flux';\n");
  await writeFile(join(root, ".hidden", "doc.md"), "flux capacitor hidden copy\n");
  await writeFile(join(root, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  await writeFile(join(root, "binary.txt"), Buffer.from([0x41, 0x00, 0x42]));
  await writeFile(join(root, "ignored.md"), "flux capacitor ignored by gitignore\n");
  await writeFile(join(root, ".gitignore"), "ignored.md\n");
  // A harmless-looking link to a secret file is refused too.
  await symlink(join(root, ".env"), join(root, "settings-link.txt"));
}

test("indexes a folder, skips secrets and non-text files, and returns cited results", async (t) => {
  const root = await tempDir(t, "src");
  await writeSampleFolder(root);
  const { service } = await createService(t);
  const workspace = { workspacePath: root };
  const created = await service.createCollection({ workspace, name: "Manuals", description: "Equipment maintenance", scope: "workspace" });
  await service.addSources({ id: created.id, paths: [root, join(root, ".env")] });
  await service.whenIdle();

  const listing = await service.listCollections({ workspace });
  const view = listing.collections.find((collection) => collection.id === created.id)!;
  assert.equal(view.state, "indexed");
  assert.equal(view.stats.files, 3, JSON.stringify(view.skipped));
  const skippedReasons = new Map(view.skipped.map((entry) => [entry.path, entry.reason]));
  assert.equal(skippedReasons.get(join(root, ".env")), SKIP_SECRET);
  assert.equal(skippedReasons.get(join(root, "id_rsa")), SKIP_SECRET);
  assert.equal(skippedReasons.get(join(root, "settings-link.txt")), SKIP_SECRET);
  assert.equal(skippedReasons.get(join(root, "binary.txt")), "Not a text file");

  const response = await service.search({ workspace, query: "How often should the flux capacitor be recalibrated?" });
  assert.equal(response.method, "bm25");
  const top = response.results[0]!;
  assert.equal(top.path, join(root, "docs", "maintenance.md"));
  // The small file is one chunk; of its leading headings the most specific one names it.
  assert.equal(top.heading, "Flux capacitor");
  assert.ok(top.startLine >= 1 && top.endLine >= top.startLine);
  assert.match(top.text, /90 days/u);
  assert.equal(formatKnowledgeLocation(top).startsWith("line"), true);
  for (const result of response.results) {
    assert.ok(!result.text.includes("supersecretvalue"), `secret leaked from ${result.path}`);
    assert.ok(!result.path.includes("node_modules") && !result.path.includes(".hidden") && !result.path.endsWith("ignored.md"));
  }
});

test("a hard link to a secret file is skipped as \"May contain secrets\" (hardLinkMayExposeSecret)", async (t) => {
  const root = await tempDir(t, "src");
  const outside = await tempDir(t, "outside");
  await writeFile(join(outside, ".env"), "API_TOKEN=hardlinkedsecretvalue\n");
  // `notes.md` is another name of the `.env` file outside the collection; its name says nothing.
  await link(join(outside, ".env"), join(root, "notes.md"));
  await writeFile(join(root, "plain.md"), "# Plain\nflux capacitor maintenance\n");
  const { service, data } = await createService(t);
  const created = await service.createCollection({ workspace: null, name: "Linked", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root, join(root, "notes.md")] });
  await service.whenIdle();
  const view = (await service.listCollections({ workspace: null })).collections.find((entry) => entry.id === created.id)!;
  const skippedReasons = new Map(view.skipped.map((entry) => [entry.path, entry.reason]));
  assert.equal(skippedReasons.get(join(root, "notes.md")), SKIP_SECRET);
  assert.equal(view.stats.files, 1, JSON.stringify(view.skipped));
  const index = await readFile(join(data, "knowledge", "indexes", `${created.id}.json`), "utf8");
  assert.ok(!index.includes("hardlinkedsecretvalue"));
  assert.ok(index.includes("flux capacitor"));
});

test("the index files never contain text of refused files", async (t) => {
  const root = await tempDir(t, "src");
  await writeSampleFolder(root);
  const { service, data } = await createService(t);
  const created = await service.createCollection({ workspace: null, name: "Everything", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root] });
  await service.whenIdle();
  const index = await readFile(join(data, "knowledge", "indexes", `${created.id}.json`), "utf8");
  assert.ok(!index.includes("supersecretvalue"));
  assert.ok(index.includes("flux capacitor"));
});

test("reindexing reuses unchanged files, re-chunks changed ones and drops removed ones", async (t) => {
  const root = await tempDir(t, "src");
  await writeFile(join(root, "a.md"), "# A\nalpha engine facts\n");
  await writeFile(join(root, "b.md"), "# B\nbeta garden facts\n");
  await writeFile(join(root, "c.md"), "# C\ngamma soil facts\n");
  const calls: string[][] = [];
  const { service } = await createService(t, { createEmbedder: () => fakeEmbedder(calls) });
  await service.setEmbeddingConfig({ config: { baseUrl: "http://127.0.0.1:9/v1", model: "fake" } });
  const created = await service.createCollection({ workspace: null, name: "Facts", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root] });
  await service.whenIdle();
  const embeddedFirst = calls.flat().length;
  assert.equal(embeddedFirst, 3);

  await writeFile(join(root, "b.md"), "# B\nbeta garden facts, now with flower care\n");
  await rm(join(root, "c.md"));
  await writeFile(join(root, "d.md"), "# D\ndelta motor facts\n");
  calls.length = 0;
  await service.reindex({ id: created.id });
  await service.whenIdle();
  // Only the changed and the new file are embedded again.
  assert.deepEqual(calls.flat().map((text) => text.split("\n")[0]).sort(), ["b.md", "d.md"]);
  const view = (await service.listCollections({ workspace: null })).collections[0]!;
  assert.equal(view.stats.files, 3);
  assert.equal(view.stats.embeddedChunks, 3);
  const search = await service.search({ workspace: null, query: "gamma" });
  assert.ok(!search.results.some((result) => result.path === join(root, "c.md")), "the removed file is gone");
  const changed = await service.search({ workspace: null, query: "flower care" });
  assert.equal(changed.results[0]?.path, join(root, "b.md"));

  // Touching a file without changing it keeps its chunks (same hash).
  calls.length = 0;
  await writeFile(join(root, "a.md"), "# A\nalpha engine facts\n");
  await service.reindex({ id: created.id });
  await service.whenIdle();
  assert.equal(calls.flat().length, 0);
});

test("another window's reindex is seen by a search in this window", async (t) => {
  const root = await tempDir(t, "src");
  await writeFile(join(root, "a.md"), "# A\nalpha engine facts\n");
  // Two Local Hosts (two windows) over the same data folder.
  const { service: windowA, data } = await createService(t);
  const windowB = createKnowledgeService({
    store: createKnowledgeStore(join(data, "knowledge")),
    credentials: memoryCredentials(),
    fetch: (async () => {
      throw new Error("no network in tests");
    }) as typeof fetch,
    resolvePdfExtractor: async () => undefined,
  });
  t.after(() => windowB.disposeAll());
  const created = await windowA.createCollection({ workspace: null, name: "Facts", description: "", scope: "global" });
  await windowA.addSources({ id: created.id, paths: [root] });
  await windowA.whenIdle();
  assert.equal((await windowB.search({ workspace: null, query: "alpha" })).results[0]?.path, join(root, "a.md"));

  await writeFile(join(root, "b.md"), "# B\nzeppelin mooring facts\n");
  await windowA.reindex({ id: created.id });
  await windowA.whenIdle();
  const after = await windowB.search({ workspace: null, query: "zeppelin" });
  assert.equal(after.results[0]?.path, join(root, "b.md"));
  const view = (await windowB.listCollections({ workspace: null })).collections.find((entry) => entry.id === created.id)!;
  assert.equal(view.stats.files, 2);
});

test("hybrid ranking fuses keyword and vector ranks; without vectors search is BM25 only", async (t) => {
  const root = await tempDir(t, "src");
  await writeFile(join(root, "engine.md"), "The turbine spins inside the engine housing.\n");
  await writeFile(join(root, "garden.md"), "Plant the flower in rich soil.\n");
  const calls: string[][] = [];
  const { service } = await createService(t, { createEmbedder: () => fakeEmbedder(calls) });
  const created = await service.createCollection({ workspace: null, name: "Mixed", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root] });
  await service.whenIdle();
  const keywordOnly = await service.search({ workspace: null, query: "motor" });
  assert.equal(keywordOnly.method, "bm25");
  assert.equal(keywordOnly.results.length, 0);

  await service.setEmbeddingConfig({ config: { baseUrl: "http://127.0.0.1:9/v1", model: "fake" } });
  await service.whenIdle();
  const hybrid = await service.search({ workspace: null, query: "engine" });
  assert.equal(hybrid.method, "hybrid");
  assert.equal(hybrid.results[0]?.path, join(root, "engine.md"));
});

test("a job made stale by deleting the collection never writes its index", async (t) => {
  const root = await tempDir(t, "src");
  await writeFile(join(root, "manual.pdf"), buildPdf([["hello"]]));
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  let started!: () => void;
  const startedPromise = new Promise<void>((resolveStarted) => {
    started = resolveStarted;
  });
  const slowPdf: KnowledgePdfExtractor = async () => {
    started();
    await gate;
    return { pageCount: 1, pages: [{ page: 1, text: "stale text", method: "text" }] };
  };
  const { service, data } = await createService(t, { resolvePdfExtractor: async () => slowPdf });
  const created = await service.createCollection({ workspace: null, name: "Slow", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root] });
  await startedPromise;
  await service.deleteCollection({ id: created.id });
  release();
  await service.whenIdle();
  await assert.rejects(access(join(data, "knowledge", "indexes", `${created.id}.json`), constants.F_OK));
  assert.equal((await service.listCollections({ workspace: null })).collections.length, 0);
});

test("without the PDF helper a PDF is skipped with a reason", async (t) => {
  const root = await tempDir(t, "src");
  await writeFile(join(root, "manual.pdf"), buildPdf([["hello"]]));
  const { service } = await createService(t);
  const created = await service.createCollection({ workspace: null, name: "Pdfs", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root] });
  await service.whenIdle();
  const view = (await service.listCollections({ workspace: null })).collections[0]!;
  assert.deepEqual(view.skipped, [{ path: join(root, "manual.pdf"), reason: SKIP_PDF_UNAVAILABLE }]);
});

test("workspace collections are keyed by identity; remote workspaces see only global ones", async (t) => {
  const root = await tempDir(t, "src");
  await writeFile(join(root, "a.md"), "shared flux notes\n");
  const { service } = await createService(t);
  const projectA = { workspacePath: root, workspaceIdentity: "project-a" };
  const projectB = { workspacePath: root, workspaceIdentity: "project-b" };
  const remote = { workspacePath: root, workspaceIdentity: "remote:ssh:host:22:/srv" };
  const own = await service.createCollection({ workspace: projectA, name: "A notes", description: "", scope: "workspace" });
  const global = await service.createCollection({ workspace: null, name: "Global notes", description: "", scope: "global" });
  await service.addSources({ id: own.id, paths: [root] });
  await service.addSources({ id: global.id, paths: [root] });
  await service.whenIdle();
  const names = async (workspace: typeof projectA | null) =>
    (await service.listCollections({ workspace })).collections.map((collection) => collection.name).sort();
  assert.deepEqual(await names(projectA), ["A notes", "Global notes"]);
  assert.deepEqual(await names(projectB), ["Global notes"], "same path, other identity");
  assert.deepEqual(await names(remote), ["Global notes"]);
  assert.equal((await service.listCollections({ workspace: remote })).remoteWorkspace, true);
  await assert.rejects(
    service.createCollection({ workspace: remote, name: "R", description: "", scope: "workspace" }),
    /remote projects are not supported/u,
  );
  await assert.rejects(service.searchForAgent({ workspace: remote, query: "flux", limit: 5 }), /remote projects/u);
  // A runtime of a remote session is remote even when its path (and identity) equal a local project's.
  await assert.rejects(
    service.searchForAgent({ workspace: { ...projectA, remoteSessionId: "remote-1" }, query: "flux", limit: 5 }),
    /remote projects/u,
  );
  await assert.rejects(
    service.searchForAgent({ workspace: { workspacePath: root, remoteSessionId: "remote-1" }, query: "flux", limit: 5 }),
    /remote projects/u,
  );
  await assert.rejects(
    service.createCollection({ workspace: projectA, name: "global notes", description: "", scope: "workspace" }),
    /already exists/u,
  );
  const fromB = await service.searchForAgent({ workspace: projectB, query: "flux", limit: 5 });
  assert.deepEqual(fromB.collections.map((collection) => collection.name), ["Global notes"]);
  await assert.rejects(
    service.searchForAgent({ workspace: projectB, query: "flux", collection: "A notes", limit: 5 }),
    /Available collections: Global notes/u,
  );
});

test("auto-selection boosts collections whose name or description match the query", async (t) => {
  const first = await tempDir(t, "first");
  const second = await tempDir(t, "second");
  await writeFile(join(first, "a.md"), "bolts torque values\n");
  await writeFile(join(second, "b.md"), "bolts torque values\n");
  const { service } = await createService(t);
  const plain = await service.createCollection({ workspace: null, name: "Misc", description: "", scope: "global" });
  const matching = await service.createCollection({ workspace: null, name: "Torque tables", description: "Fastener specifications", scope: "global" });
  await service.addSources({ id: plain.id, paths: [first] });
  await service.addSources({ id: matching.id, paths: [second] });
  await service.whenIdle();
  const auto = await service.search({ workspace: null, query: "torque" });
  assert.equal(auto.results[0]?.collectionName, "Torque tables");
  const named = await service.search({ workspace: null, query: "torque", collection: "misc" });
  assert.deepEqual(named.results.map((result) => result.collectionName), ["Misc"]);
});

test("the contributor lists indexed collections for local workspaces only", async (t) => {
  const root = await tempDir(t, "src");
  await writeFile(join(root, "a.md"), "notes\n");
  const { service } = await createService(t);
  const created = await service.createCollection({ workspace: null, name: "Handbook", description: "Company handbook and policies", scope: "global" });
  const contributor = createKnowledgeWorkspaceInstructionContributor(service);
  const scope = { sessionId: "s1", workspacePath: root };
  assert.equal(await contributor.contribute(scope), undefined, "nothing indexed yet");
  await service.addSources({ id: created.id, paths: [root] });
  await service.whenIdle();
  const text = await composeWorkspaceInstructions([contributor], scope);
  assert.match(text ?? "", /KnowledgeSearch/u);
  assert.match(text ?? "", /- Handbook: Company handbook and policies/u);
  assert.equal(await contributor.contribute({ ...scope, workspaceIdentity: "remote:ssh:h:22:/x" }), undefined);
  assert.equal(await contributor.contribute({ ...scope, remoteSessionId: "r1" }), undefined);
});

test("an invalid collections file is reported and never overwritten", async (t) => {
  const { service, data } = await createService(t);
  await mkdir(join(data, "knowledge"), { recursive: true });
  await writeFile(join(data, "knowledge", "collections-v1.json"), "{ not json");
  const listing = await service.listCollections({ workspace: null });
  assert.match(listing.storeError ?? "", /not valid/u);
  await assert.rejects(service.createCollection({ workspace: null, name: "X", description: "", scope: "global" }), /not valid/u);
  assert.equal(await readFile(join(data, "knowledge", "collections-v1.json"), "utf8"), "{ not json");
});

test("the embeddings key is saved in the credential store and a public endpoint needs one", async (t) => {
  const { service, credentials } = await createService(t);
  const view = await service.setEmbeddingConfig({ config: { baseUrl: "http://127.0.0.1:11434/v1/", model: "nomic-embed-text" } });
  assert.deepEqual(view, {
    configured: true,
    provider: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "nomic-embed-text",
    identity: "openai-compatible|http://127.0.0.1:11434/v1|nomic-embed-text",
    hasApiKey: false,
    engineAvailable: false,
    localEndpoint: true,
  });
  await assert.rejects(service.setEmbeddingConfig({ config: { baseUrl: "ftp://x", model: "m" } }), /http or https/u);
  const withKey = await service.setEmbeddingApiKey({ apiKey: "sk-test" });
  assert.equal(withKey.hasApiKey, true);
  assert.equal(credentials.values.get(KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY), "sk-test");
  assert.ok(!JSON.stringify(withKey).includes("sk-test"));
  await service.setEmbeddingApiKey({ apiKey: null });
  assert.equal(credentials.values.has(KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY), false);
  // The renderer's generic credential RPC may save or remove the key but never read it back.
  const renderer = createRendererCredentialService(credentials);
  await renderer.save(KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY, "sk-other");
  await assert.rejects(renderer.load(KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY), /private to the knowledge indexer/u);
});

test("real PDF extraction through the built helper yields page citations", async (t) => {
  try {
    await access(builtPdfHelper, constants.X_OK);
  } catch {
    t.skip("orvlet-pdf-text is not built (pnpm --dir packages/desktop prepare:pdf-text)");
    return;
  }
  const root = await tempDir(t, "pdf");
  await writeFile(
    join(root, "manual.pdf"),
    buildPdf([
      ["Orbital maintenance manual", "Recalibrate the flux capacitor every 90 days."],
      ["Quantum widget chapter", "Torque the widget bolts to 12 newton meters."],
    ]),
  );
  await writeFile(join(root, "readme.md"), "# Readme\nThis folder holds the orbital manual.\n");
  const { service } = await createService(t, { resolvePdfExtractor: async () => createHelperPdfExtractor(builtPdfHelper) });
  const created = await service.createCollection({ workspace: null, name: "Orbital", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root] });
  await service.whenIdle();
  const view = (await service.listCollections({ workspace: null })).collections[0]!;
  assert.equal(view.stats.files, 2, JSON.stringify(view));
  assert.equal(view.stats.pdfPages, 2);
  const response = await service.search({ workspace: null, query: "widget torque newton" });
  const top = response.results[0]!;
  assert.equal(top.path, join(root, "manual.pdf"));
  assert.equal(top.page, 2);
  assert.equal(formatKnowledgeLocation(top), "page 2, lines 1–2");
});

test("the OpenAI-compatible provider posts to <baseUrl>/embeddings without an invented key for local hosts", async (t) => {
  const requests: { url: string; authorization?: string; body: { model: string; input: string[] } }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const parsed = JSON.parse(body) as { model: string; input: string[] };
      requests.push({ url: request.url ?? "", ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}), body: parsed });
      response.setHeader("content-type", "application/json");
      // Out of order on purpose: the provider sorts by index.
      response.end(JSON.stringify({ data: parsed.input.map((_, index) => ({ index, embedding: [index, 1, 0] })).reverse() }));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const provider = createOpenAiCompatibleEmbeddingProvider({
    config: { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test-embed" },
    fetch,
  });
  const vectors = await provider.embed(["first", "second"]);
  assert.deepEqual(vectors.map((vector) => [...vector]), [[0, 1, 0], [1, 1, 0]]);
  assert.deepEqual(requests, [{ url: "/v1/embeddings", body: { model: "test-embed", input: ["first", "second"] } }]);

  let publicCalls = 0;
  const publicProvider = createOpenAiCompatibleEmbeddingProvider({
    config: { baseUrl: "https://embeddings.example.com/v1", model: "m" },
    fetch: (async () => {
      publicCalls += 1;
      throw new Error("must not be called");
    }) as typeof fetch,
  });
  await assert.rejects(publicProvider.embed(["x"]), /save an API key/u);
  assert.equal(publicCalls, 0);
});

// ---- Orvlet Engine embeddings (specs/knowledge-collections.md, "Embeddings") ----

/**
 * A fake engine: `chosen` is the Model library setting, `serving` the encoder the engine answers with,
 * `native` the compatibility identity it reports (default `native:<model>`; null reports none).
 */
function fakeEngine(state: { chosen: string | null; serving?: string; fail?: string; native?: string | null }) {
  const calls: string[][] = [];
  let settingsReads = 0;
  const access: KnowledgeEngineEmbeddingAccess = {
    async chosenModel() {
      settingsReads += 1;
      return state.chosen;
    },
    async embed(texts) {
      calls.push([...texts]);
      if (state.fail) throw new Error(state.fail);
      const model = state.serving ?? state.chosen ?? "none";
      const topics = ["engine", "motor", "turbine", "garden", "flower", "soil"];
      const identity = state.native === undefined ? `native:${model}` : state.native;
      return {
        model,
        vectors: texts.map((text) => topics.map((topic) => (text.toLowerCase().includes(topic) ? 1 : 0) + 0.01)),
        ...(identity ? { identity } : {}),
      };
    },
  };
  return { access, calls, reads: () => settingsReads };
}

async function readIdentities(data: string, id: string): Promise<(string | undefined)[]> {
  const index = JSON.parse(await readFile(join(data, "knowledge", "indexes", `${id}.json`), "utf8")) as {
    files: { chunks: { vectorIdentity?: string }[] }[];
  };
  return index.files.flatMap((file) => file.chunks.map((chunk) => chunk.vectorIdentity));
}

test("Orvlet Engine embeddings use the chosen model; switching it re-embeds instead of mixing vectors", async (t) => {
  const root = await tempDir(t, "src");
  await writeFile(join(root, "engine.md"), "The turbine spins inside the engine housing.\n");
  await writeFile(join(root, "garden.md"), "Plant the flower in rich soil.\n");
  const state: { chosen: string | null } = { chosen: "sentence-transformers/all-MiniLM-L6-v2" };
  const engine = fakeEngine(state);
  const { service, data } = await createService(t, { orvletEngine: engine.access });

  const created = await service.createCollection({ workspace: null, name: "Mixed", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root] });
  await service.whenIdle();
  assert.equal(engine.calls.length, 0, "no engine call before the engine is chosen");
  // Listing reads the setting only; it never contacts (and so never starts) the engine.
  const before = await service.listCollections({ workspace: null });
  assert.equal(before.embedding.engineAvailable, true);
  assert.equal(engine.calls.length, 0);

  const view = await service.setEmbeddingConfig({ config: { provider: "orvlet-engine" } });
  assert.deepEqual(view, {
    configured: true,
    provider: "orvlet-engine",
    hasApiKey: false,
    engineAvailable: true,
    model: "sentence-transformers/all-MiniLM-L6-v2",
    // Nothing has been observed from the engine yet, so no stored vector can match.
    identity: "orvlet-engine|sentence-transformers/all-MiniLM-L6-v2|unverified",
  });
  await service.whenIdle();
  assert.deepEqual(engine.calls[0], ["."], "indexing first asks the engine for its current identity");
  assert.equal(engine.calls.flat().length, 3);
  const minilm = "orvlet-engine|sentence-transformers/all-MiniLM-L6-v2|native:sentence-transformers/all-MiniLM-L6-v2";
  assert.deepEqual(await readIdentities(data, created.id), [minilm, minilm]);
  const listed = (await service.listCollections({ workspace: null })).collections[0]!;
  assert.equal(listed.stats.embeddedChunks, 2);
  const hybrid = await service.search({ workspace: null, query: "engine" });
  assert.equal(hybrid.method, "hybrid");
  assert.equal(hybrid.results[0]?.path, join(root, "engine.md"));

  // Another encoder chosen in the Model library: old vectors no longer count and are not used.
  state.chosen = "intfloat/e5-small-v2";
  engine.calls.length = 0;
  const switched = (await service.listCollections({ workspace: null })).collections[0]!;
  assert.equal(switched.stats.embeddedChunks, 0);
  const keyword = await service.search({ workspace: null, query: "engine" });
  assert.equal(keyword.method, "bm25", "vectors of the old model are never compared with the new one");
  assert.equal(engine.calls.length, 0, "no query embedding without vectors of the current model");

  await service.reindex({ id: created.id });
  await service.whenIdle();
  assert.equal(engine.calls.flat().length, 3, "every chunk is embedded again with the new model");
  const e5 = "orvlet-engine|intfloat/e5-small-v2|native:intfloat/e5-small-v2";
  assert.deepEqual(await readIdentities(data, created.id), [e5, e5]);
  assert.equal((await service.search({ workspace: null, query: "engine" })).method, "hybrid");
});

test("Orvlet Engine embeddings fail closed without a chosen model, without an engine and on a model mismatch", async (t) => {
  const root = await tempDir(t, "src");
  await writeFile(join(root, "a.md"), "turbine engine notes\n");

  // No model chosen: nothing reaches the engine and the collection says why.
  const state: { chosen: string | null; serving?: string; fail?: string } = { chosen: null };
  const engine = fakeEngine(state);
  const { service, data } = await createService(t, { orvletEngine: engine.access });
  const created = await service.createCollection({ workspace: null, name: "Notes", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root] });
  const view = await service.setEmbeddingConfig({ config: { provider: "orvlet-engine" } });
  assert.equal(view.problem, KNOWLEDGE_ENGINE_NO_MODEL);
  await service.whenIdle();
  assert.equal(engine.calls.length, 0);
  let listed = (await service.listCollections({ workspace: null })).collections[0]!;
  assert.equal(listed.embeddingError, KNOWLEDGE_ENGINE_NO_MODEL);
  assert.equal(listed.stats.chunks, 1, "chunks stay keyword-searchable");
  assert.equal((await service.search({ workspace: null, query: "turbine" })).results.length, 1);

  // The engine cannot start or refuses: its message is shown and nothing is stored as a vector.
  state.chosen = "minilm";
  state.fail = "The Orvlet Engine could not start.";
  await service.reindex({ id: created.id });
  await service.whenIdle();
  listed = (await service.listCollections({ workspace: null })).collections[0]!;
  assert.equal(listed.embeddingError, "The Orvlet Engine could not start.");
  assert.deepEqual(await readIdentities(data, created.id), [undefined]);

  // The engine answers with another encoder than the one chosen: refused, never stored.
  delete state.fail;
  state.serving = "some-other-model";
  await service.reindex({ id: created.id });
  await service.whenIdle();
  listed = (await service.listCollections({ workspace: null })).collections[0]!;
  assert.match(listed.embeddingError ?? "", /another embedding model/u);
  assert.deepEqual(await readIdentities(data, created.id), [undefined]);

  // A host without an engine cannot choose it, and a stored choice fails with a clear message.
  service.disposeAll();
  const withoutEngine = createKnowledgeService({
    store: createKnowledgeStore(join(data, "knowledge")),
    credentials: memoryCredentials(),
    fetch: (async () => {
      throw new Error("no network in tests");
    }) as typeof fetch,
    resolvePdfExtractor: async () => undefined,
  });
  t.after(() => withoutEngine.disposeAll());
  const remoteListing = await withoutEngine.listCollections({ workspace: null });
  assert.equal(remoteListing.embedding.engineAvailable, false);
  assert.equal(remoteListing.embedding.problem, KNOWLEDGE_ENGINE_UNAVAILABLE);
  await assert.rejects(withoutEngine.setEmbeddingConfig({ config: { provider: "orvlet-engine" } }), /only available in the Orvlet desktop app/u);
  await withoutEngine.reindex({ id: created.id });
  await withoutEngine.whenIdle();
  assert.equal((await withoutEngine.listCollections({ workspace: null })).collections[0]!.embeddingError, KNOWLEDGE_ENGINE_UNAVAILABLE);
});

test("the engine provider talks only to /models and /embeddings on loopback, in batches of at most 60 KiB", async () => {
  const requests: { method: string; path: string; inputs?: string[] }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal((init?.headers as Record<string, string> | undefined)?.Authorization, `Bearer ${"a".repeat(64)}`);
    if (url.pathname === "/v1/models") {
      requests.push({ method: init?.method ?? "GET", path: url.pathname });
      return Response.json({ data: [{ id: "chat-model" }, { id: "minilm", capabilities: ["embeddings"] }] });
    }
    if (url.pathname === "/v1/embeddings") {
      const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
      requests.push({ method: init?.method ?? "GET", path: url.pathname, inputs: body.input });
      assert.ok(body.input.length <= 64 && body.input.every((text) => text.length > 0));
      assert.ok(Buffer.byteLength(body.input.join(""), "utf8") <= 64 * 1024);
      return Response.json({
        model: body.model,
        data: body.input.map((_, index) => ({ index, embedding: [index, 1] })),
        usage: { prompt_tokens: 1 },
        orvlet: { embedding_identity: "v1|mlx-swift-embedding-v1|0f0f|und|1|2|mlx-swift|mean|l2-v1|dense" },
      });
    }
    throw new Error(`unexpected request ${url.pathname}`);
  }) as typeof fetch;
  let endpointCalls = 0;
  const media = createOrvletEngineMediaService({
    endpoint: async () => {
      endpointCalls += 1;
      return { baseUrl: "http://127.0.0.1:43123/v1", token: "a".repeat(64), generation: 1 };
    },
    fetch: fakeFetch,
  });
  const provider = createOrvletEngineEmbeddingProvider({
    model: "minilm",
    engine: { chosenModel: async () => "minilm", embed: (texts, options) => media.embed(texts, options) },
  });
  assert.equal(provider.identity, "orvlet-engine|minilm|unverified");
  await provider.refreshIdentity!();
  assert.equal(provider.identity, "orvlet-engine|minilm|v1|mlx-swift-embedding-v1|0f0f|und|1|2|mlx-swift|mean|l2-v1|dense");
  requests.length = 0;
  // 32 chunks of multi-byte text (3 bytes per character) exceed 64 KiB together.
  const texts = Array.from({ length: 32 }, (_, index) => `${index} ${"€".repeat(1_590)}`);
  texts.push("   ");
  const vectors = await provider.embed(texts);
  assert.equal(vectors.length, 33);
  const embedCalls = requests.filter((request) => request.path === "/v1/embeddings");
  assert.ok(embedCalls.length >= 2, "split into several engine requests");
  assert.equal(embedCalls.flatMap((request) => request.inputs ?? []).length, 33);
  assert.ok(requests.every((request) => request.path === "/v1/models" || request.path === "/v1/embeddings"));
  assert.ok(endpointCalls >= embedCalls.length);
  assert.deepEqual(splitEngineEmbeddingBatches(["a", "b"]), [["a", "b"]]);
  assert.equal(splitEngineEmbeddingBatches(Array.from({ length: 70 }, () => "x")).length, 2);

  // Without an engine, or without a chosen model, nothing is requested.
  requests.length = 0;
  await assert.rejects(createOrvletEngineEmbeddingProvider({ model: "minilm", engine: undefined }).embed(["x"]), /only available/u);
  await assert.rejects(
    createOrvletEngineEmbeddingProvider({ model: null, engine: { chosenModel: async () => null, embed: (t2, o) => media.embed(t2, o) } }).embed(["x"]),
    /No embedding model is chosen/u,
  );
  assert.equal(requests.length, 0);
});

// ---- MCP bridge search scope (specs/mcp-server-mode.md, "Bridge methods") ----

test("the MCP bridge search covers global and open local workspace collections, never remote ones", async (t) => {
  const localRoot = await tempDir(t, "local");
  const pathOnlyRoot = await tempDir(t, "pathonly");
  await writeFile(join(localRoot, "a.md"), "flux notes of project A\n");
  await writeFile(join(pathOnlyRoot, "p.md"), "flux notes of project P\n");
  const { service } = await createService(t);
  const projectA = { workspacePath: localRoot, workspaceIdentity: "project-a" };
  const projectP = { workspacePath: pathOnlyRoot };
  const global = await service.createCollection({ workspace: null, name: "Global flux", description: "", scope: "global" });
  const own = await service.createCollection({ workspace: projectA, name: "A flux", description: "", scope: "workspace" });
  const pathOnly = await service.createCollection({ workspace: projectP, name: "P flux", description: "", scope: "workspace" });
  await service.addSources({ id: global.id, paths: [localRoot] });
  await service.addSources({ id: own.id, paths: [localRoot] });
  await service.addSources({ id: pathOnly.id, paths: [pathOnlyRoot] });
  await service.whenIdle();
  const searched = async (workspaces: Parameters<typeof service.searchForMcpBridge>[0]["workspaces"]) =>
    (await service.searchForMcpBridge({ workspaces, query: "flux", limit: 10 })).collections.map((collection) => collection.name).sort();

  assert.deepEqual(await searched([projectA, projectP]), ["A flux", "Global flux", "P flux"]);
  // A project-scoped collection of a project that is not open is never returned.
  assert.deepEqual(await searched([projectA]), ["A flux", "Global flux"]);
  assert.deepEqual(await searched([{ workspacePath: localRoot }]), ["Global flux"], "path alone does not match identity project-a");
  assert.deepEqual(await searched([]), ["Global flux"], "no open local project: global only");
  // A remote project whose path equals P's, by identity or by remote session, never reaches P's collection.
  assert.deepEqual(
    await searched([
      { workspacePath: pathOnlyRoot, workspaceIdentity: "remote:ssh:box:22:" + pathOnlyRoot },
      { workspacePath: pathOnlyRoot, remoteSessionId: "remote-1" },
      { ...projectA, remoteSessionId: "remote-1" },
    ]),
    ["Global flux"],
  );
  const results = await service.searchForMcpBridge({ workspaces: [projectA], query: "flux", limit: 50 });
  assert.ok(results.results.length <= 20, "the agent tool's limit applies");
  assert.ok(results.results.every((result) => result.collectionName !== "P flux"));
  await assert.rejects(service.searchForMcpBridge({ workspaces: [], query: "x".repeat(501) }), /at most 500/u);
});

// ---- Embeddings endpoint hardening ----

test("the OpenAI-compatible provider refuses redirects, so passages are never resent elsewhere", async (t) => {
  const received: string[] = [];
  const target = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      received.push(body);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
    });
  });
  await new Promise<void>((resolveListen) => target.listen(0, "127.0.0.1", resolveListen));
  t.after(() => target.close());
  const targetPort = (target.address() as AddressInfo).port;
  const redirector = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.statusCode = 307;
      response.setHeader("location", `http://127.0.0.1:${targetPort}/v1/embeddings`);
      response.end();
    });
  });
  await new Promise<void>((resolveListen) => redirector.listen(0, "127.0.0.1", resolveListen));
  t.after(() => redirector.close());
  const provider = createOpenAiCompatibleEmbeddingProvider({
    config: { baseUrl: `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/v1`, model: "m" },
    apiKey: "sk-redirect-secret-0123456789",
    fetch,
  });
  await assert.rejects(provider.embed(["confidential passage"]), (error: Error) => {
    assert.match(error.message, /could not be reached/u);
    assert.ok(!error.message.includes("sk-redirect-secret-0123456789"));
    return true;
  });
  assert.deepEqual(received, [], "the redirect target never got the passages");
});

test("endpoint error text never carries the API key", async (t) => {
  const apiKey = "sk-live-abcdefghijklmnopqrstuvwxyz";
  // An endpoint that echoes the request headers in its error body.
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.statusCode = 401;
      response.end(`invalid credentials: ${request.headers.authorization} api_key=${apiKey}`);
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const provider = createOpenAiCompatibleEmbeddingProvider({ config: { baseUrl, model: "m" }, apiKey, fetch });
  await assert.rejects(provider.embed(["x"]), (error: Error) => {
    assert.match(error.message, /answered 401/u);
    assert.ok(!error.message.includes(apiKey), error.message);
    assert.ok(!error.message.includes("abcdefghijklmnop"), error.message);
    return true;
  });

  // Through the service: the stored and shown embedding error is redacted as well.
  const root = await tempDir(t, "src");
  await writeFile(join(root, "a.md"), "notes\n");
  const { service, data, credentials } = await createService(t, { fetch });
  credentials.values.set(KNOWLEDGE_EMBEDDINGS_CREDENTIAL_KEY, apiKey);
  await service.setEmbeddingConfig({ config: { baseUrl, model: "m" } });
  const created = await service.createCollection({ workspace: null, name: "Echo", description: "", scope: "global" });
  await service.addSources({ id: created.id, paths: [root] });
  await service.whenIdle();
  const view = (await service.listCollections({ workspace: null })).collections[0]!;
  assert.match(view.embeddingError ?? "", /answered 401/u);
  assert.ok(!(view.embeddingError ?? "").includes(apiKey));
  const index = await readFile(join(data, "knowledge", "indexes", `${created.id}.json`), "utf8");
  assert.ok(!index.includes(apiKey) && !index.includes("abcdefghijklmnop"));

  assert.equal(redactEmbeddingSecrets("Bearer abc.def-123 and sk-0123456789abcdef0123", undefined), "Bearer [redacted] and [redacted]");
  assert.equal(redactEmbeddingSecrets("plain message", "k3y!"), "plain message");
});

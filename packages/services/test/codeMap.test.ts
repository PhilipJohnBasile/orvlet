// specs/code-map.md: Tree-sitter extraction on a real fixture project, import resolution, PageRank
// ranking and personalization, the token budget, fuzzy symbols, outlines, scope slices, dependencies,
// the Mermaid diagram, hybrid search, incremental runs, exclusions, remote refusal and persistence.
// Run with: pnpm exec tsx --test packages/services/test/codeMap.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CODE_MAP_REMOTE_UNSUPPORTED, type CodeMapQuery } from "@orvlet/shared";
import { estimateCodeMapTokens } from "../src/code-map/codeMapGraph.js";
import { fuzzySymbolScore } from "../src/code-map/codeMapNavigation.js";
import { CODE_MAP_SKIP_SECRET } from "../src/code-map/codeMapIndexer.js";
import { createCodeMapParser, type CodeMapParser } from "../src/code-map/codeMapParser.js";
import { fuseRankLists } from "../src/code-map/codeMapSearch.js";
import {
  CODE_MAP_NOT_BUILT,
  createCodeMapService,
  createCodeMapWorkspaceInstructionContributor,
  type CodeMapEmbeddingsAccess,
} from "../src/code-map/codeMapService.js";
import { createCodeMapStore } from "../src/code-map/codeMapStore.js";
import type { KnowledgeEmbeddingProvider } from "../src/knowledge/knowledgeEmbeddings.js";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const FIXTURE: Record<string, string> = {
  ".gitignore": "generated/\n",
  ".env": "API_TOKEN=do-not-index\n",
  "src/store.ts": [
    'import { formatValue } from "./util/format.js";',
    "",
    "export interface StoreOptions {",
    "  capacity: number;",
    "}",
    "",
    "export class Store {",
    "  private readonly values = new Map<string, string>();",
    "",
    "  get(key: string): string | undefined {",
    "    return this.values.get(key);",
    "  }",
    "",
    "  set(key: string, value: string): void {",
    "    this.values.set(key, formatValue(value));",
    "  }",
    "}",
    "",
    "export function createStore(options?: StoreOptions): Store {",
    "  return new Store();",
    "}",
    "",
  ].join("\n"),
  "src/util/format.ts": [
    "export function formatValue(value: string): string {",
    "  return value.trim();",
    "}",
    "",
    "export type Formatter = (value: string) => string;",
    "",
  ].join("\n"),
  "src/app.tsx": [
    'import { createStore, Store } from "./store.js";',
    'import { formatValue } from "./util/format.js";',
    "",
    "export function App() {",
    "  const store: Store = createStore();",
    '  store.set("greeting", " hello ");',
    '  return <div>{formatValue(store.get("greeting") ?? "")}</div>;',
    "}",
    "",
  ].join("\n"),
  "src/cli.js": [
    'const { createStore } = require("./store");',
    "",
    "function main() {",
    "  const store = createStore();",
    '  store.set("mode", "cli");',
    "}",
    "",
    "main();",
    "",
  ].join("\n"),
  "src/leaf.ts": "export const unusedLeafConstant = 42;\n",
  "py/pkg/__init__.py": "",
  "py/pkg/models.py": [
    "class UserRecord:",
    "    def display_name(self):",
    '        return "user"',
    "",
    "",
    "DEFAULT_LIMIT = 10",
    "",
  ].join("\n"),
  "py/pkg/service.py": [
    "from .models import UserRecord",
    "import pkg.models",
    "",
    "",
    "def load_user_record():",
    "    record = UserRecord()",
    "    return record.display_name()",
    "",
  ].join("\n"),
  "py/.gitignore": "scratch_*.py\n",
  "py/scratch_notes.py": "def ignored_by_nested_gitignore():\n    pass\n",
  "generated/big.ts": "export function generatedFunction() {}\n",
  "node_modules/dep/index.js": "module.exports = function dependency() {};\n",
};

async function writeFixture(root: string): Promise<void> {
  for (const [path, content] of Object.entries(FIXTURE)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  // A code-looking link to a file that may contain secrets is refused on both ends.
  await symlink(join(root, ".env"), join(root, "src", "leak.ts"));
}

interface Harness {
  root: string;
  data: string;
  service: ReturnType<typeof createCodeMapService>;
  parsed: string[];
  cleanup(): Promise<void>;
}

async function harness(options: { embeddings?: CodeMapEmbeddingsAccess; agentRefreshWaitMs?: number } = {}): Promise<Harness> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-code-map-"));
  const root = join(base, "project");
  const data = join(base, "data");
  await mkdir(root, { recursive: true });
  await writeFixture(root);
  const parsed: string[] = [];
  const service = createCodeMapService({
    store: createCodeMapStore(data),
    ...(options.embeddings ? { embeddings: options.embeddings } : {}),
    ...(options.agentRefreshWaitMs !== undefined ? { agentRefreshWaitMs: options.agentRefreshWaitMs } : {}),
    createParser: async () => {
      const real = await createCodeMapParser();
      return {
        parse: (text, language) => {
          parsed.push(text.slice(0, 40));
          return real.parse(text, language);
        },
        dispose: () => real.dispose(),
      } satisfies CodeMapParser;
    },
  });
  return {
    root,
    data,
    service,
    parsed,
    async cleanup() {
      service.disposeAll();
      await rm(base, { recursive: true, force: true });
    },
  };
}

async function built(h: Harness): Promise<void> {
  await h.service.build({ workspace: { workspacePath: h.root } });
  await h.service.whenIdle();
}

const ask = (h: Harness, query: CodeMapQuery) => h.service.query({ workspace: { workspacePath: h.root }, query });

test("Tree-sitter extraction records definitions with parents, calls, references and imports", async () => {
  const parser = await createCodeMapParser();
  try {
    const store = await parser.parse(FIXTURE["src/store.ts"]!, "typescript");
    const names = store.definitions.map((definition) => `${definition.kind}:${definition.name}`);
    assert.deepEqual(names, ["interface:StoreOptions", "class:Store", "method:get", "method:set", "function:createStore"]);
    const get = store.definitions.find((definition) => definition.name === "get")!;
    assert.equal(store.definitions[get.parent!]!.name, "Store");
    assert.equal(get.line, 10);
    assert.equal(get.endLine, 12);
    assert.equal(get.signature, "get(key: string): string | undefined {");
    assert.deepEqual(store.imports, ["./util/format.js"]);
    assert.ok(store.calls.some(([caller, name]) => name === "formatValue" && store.definitions[caller]?.name === "set"));
    assert.ok(store.calls.some(([, name]) => name === "Store"), "new Store() is a call of Store");
    assert.equal(store.references.formatValue, 2, "the import specifier and the call");
    assert.equal(store.references.Store, 2, "the return type and new Store(), not the class name itself");

    const cli = await parser.parse(FIXTURE["src/cli.js"]!, "javascript");
    assert.deepEqual(cli.imports, ["./store"]);
    assert.ok(cli.calls.some(([caller, name]) => caller === -1 && name === "main"));

    const tsx = await parser.parse(FIXTURE["src/app.tsx"]!, "tsx");
    assert.deepEqual(tsx.definitions.map((definition) => definition.name), ["App"]);

    const service = await parser.parse(FIXTURE["py/pkg/service.py"]!, "python");
    assert.deepEqual(service.imports, [".models", "pkg.models"]);
    const models = await parser.parse(FIXTURE["py/pkg/models.py"]!, "python");
    assert.deepEqual(
      models.definitions.map((definition) => `${definition.kind}:${definition.name}`),
      ["class:UserRecord", "method:display_name", "variable:DEFAULT_LIMIT"],
    );
  } finally {
    parser.dispose();
  }
});

test("a build indexes supported files, resolves imports and honors ignore and secret rules", async () => {
  const h = await harness();
  try {
    await built(h);
    const status = await h.service.status({ workspace: { workspacePath: h.root } });
    assert.equal(status.state, "built");
    assert.equal(status.fileCount, 8);
    assert.deepEqual(status.languages, { typescript: 3, tsx: 1, javascript: 1, python: 3 });
    assert.ok(status.skipped.some((entry) => entry.path === "src/leak.ts" && entry.reason === CODE_MAP_SKIP_SECRET));
    const index = (await createCodeMapStore(h.data).read(h.root))!.index;
    const paths = index.files.map((file) => file.path);
    assert.ok(!paths.includes("generated/big.ts"), "root .gitignore");
    assert.ok(!paths.includes("py/scratch_notes.py"), "nested .gitignore");
    assert.ok(!paths.some((path) => path.startsWith("node_modules/")));
    const app = index.files.find((file) => file.path === "src/app.tsx")!;
    assert.deepEqual(app.imports.map((entry) => entry.resolved), ["src/store.ts", "src/util/format.ts"]);
    const cli = index.files.find((file) => file.path === "src/cli.js")!;
    assert.equal(cli.imports[0]!.resolved, "src/store.ts");
    const service = index.files.find((file) => file.path === "py/pkg/service.py")!;
    assert.deepEqual(service.imports.map((entry) => entry.resolved), ["py/pkg/models.py", "py/pkg/models.py"]);
    assert.ok(!JSON.stringify(index).includes("do-not-index"), "secret file contents never enter the index");
  } finally {
    await h.cleanup();
  }
});

test("the repository map ranks referenced definitions first, follows focus and keeps the budget", async () => {
  const h = await harness();
  try {
    await built(h);
    const map = await ask(h, { action: "map", budgetTokens: 4096 });
    const body = map.text.split("\n\n").slice(1).join("\n\n");
    // Store and formatValue are referenced from several files; the unused leaf comes last or not at all.
    assert.ok(body.indexOf("src/store.ts:") < body.indexOf("src/leaf.ts:") || !body.includes("src/leaf.ts:"));
    assert.ok(body.indexOf("export class Store {") >= 0);
    assert.match(body, /│ {2}get\(key: string\): string \| undefined \{/u, "methods are shown under their class");
    const store = body.slice(body.indexOf("src/store.ts:"));
    assert.ok(store.indexOf("export class Store") < store.indexOf("get(key"), "definitions in line order");

    const focused = await ask(h, { action: "map", budgetTokens: 256, focusFiles: ["py/pkg/service.py"] });
    const firstFile = focused.text.split("\n\n")[1]!.split("\n")[0];
    assert.ok(firstFile?.startsWith("py/pkg/"), `focus on a Python file ranks its neighbourhood first, got ${firstFile}`);

    for (const budget of [256, 512]) {
      const small = await ask(h, { action: "map", budgetTokens: budget });
      const mapText = small.text.split("\n\n").slice(1).join("\n\n");
      assert.ok(estimateCodeMapTokens(mapText) <= budget);
    }
  } finally {
    await h.cleanup();
  }
});

test("symbols, outline, slices and dependencies answer from the symbol tree and call graph", async () => {
  const h = await harness();
  try {
    await built(h);
    const symbols = await ask(h, { action: "symbols", query: "crStore" });
    assert.match(symbols.text.split("\n")[1]!, /^function createStore — src\/store\.ts, lines 19–21/u);
    const qualified = await ask(h, { action: "symbols", query: "Store.get" });
    assert.match(qualified.text, /method Store\.get — src\/store\.ts, lines 10–12/u);
    assert.ok(fuzzySymbolScore("usrrec", "UserRecord", "UserRecord")! > 0);
    assert.equal(fuzzySymbolScore("zzz", "UserRecord", "UserRecord"), undefined);

    const outline = await ask(h, { action: "outline", path: "store.ts" });
    assert.match(outline.text, /class Store \(lines 7–17\)/u);
    assert.match(outline.text, / {4}method get \(lines 10–12\)/u);

    const slice = await ask(h, { action: "slice", path: "src/store.ts", line: 11 });
    assert.match(slice.text, /1 {2}import \{ formatValue \}/u);
    assert.match(slice.text, /7 {2}export class Store \{\n⋮/u);
    assert.match(slice.text, /11 {6}return this\.values\.get\(key\);/u);
    assert.ok(!slice.text.includes("set(key: string"), "sibling methods are not part of the slice");
    const bySymbol = await ask(h, { action: "slice", symbol: "load_user_record" });
    assert.match(bySymbol.text, /record = UserRecord\(\)/u);

    const app = await ask(h, { action: "dependencies", symbol: "App" });
    assert.match(app.text, /Calls \(\d+\):[\s\S]*function createStore — src\/store\.ts/u);
    assert.match(app.text, /function formatValue — src\/util\/format\.ts/u);
    const create = await ask(h, { action: "dependencies", symbol: "createStore" });
    assert.match(create.text, /Called by \(2\):[\s\S]*function App — src\/app\.tsx[\s\S]*function main — src\/cli\.js/u);
    const file = await ask(h, { action: "dependencies", path: "src/util/format.ts" });
    assert.match(file.text, /Imported by \(2\):\n {2}src\/app\.tsx\n {2}src\/store\.ts/u);
  } finally {
    await h.cleanup();
  }
});

test("the architecture diagram is Mermaid over module dependencies", async () => {
  const h = await harness();
  try {
    await built(h);
    const result = await ask(h, { action: "architecture" });
    const mermaid = /```mermaid\n([\s\S]*)\n```/u.exec(result.text)![1]!;
    assert.match(mermaid, /^flowchart LR/u);
    assert.match(mermaid, /m\d+\["src\/util \(1 file\)"\]/u);
    assert.ok(!mermaid.includes("<br"), "no HTML in labels, so the diagram renders as a plain SVG image");
    const id = (label: string) => new RegExp(`(m\\d+)\\["${label.replaceAll("/", "\\/")} \\(`, "u").exec(mermaid)![1];
    assert.match(mermaid, new RegExp(`${id("src")} (?:-->|==>) ${id("src/util")}`, "u"), "src uses src/util");
    assert.match(mermaid, new RegExp(`${id("py/pkg")}`, "u"));
  } finally {
    await h.cleanup();
  }
});

test("hybrid search fuses exact, BM25 and vector ranks; embeddings are explicit", async () => {
  let requests = 0;
  const provider: KnowledgeEmbeddingProvider = {
    identity: "fake|code-embed",
    async embed(texts) {
      requests += 1;
      // A deterministic "semantic" space: dimension 0 for storage words, 1 for users, 2 otherwise.
      return texts.map((text) => {
        const lower = text.toLowerCase();
        return Float32Array.from([
          /store|cache|keep/u.test(lower) ? 1 : 0,
          /user|person|record/u.test(lower) ? 1 : 0,
          0.1,
        ]);
      });
    },
  };
  const h = await harness({ embeddings: { identity: async () => provider.identity, current: async () => provider } });
  try {
    await built(h);
    assert.equal(requests, 0, "building the code map never embeds");
    const lexical = await ask(h, { action: "search", query: "formatValue" });
    assert.deepEqual(lexical.signals, ["exact", "bm25"]);
    assert.match(lexical.text, /^Code search for "formatValue" \(exact \+ bm25/u);
    assert.match(lexical.note ?? "", /no embeddings of the current provider/u);
    await assert.rejects(ask(h, { action: "topics" }), /Topics need embeddings/u);

    await h.service.buildEmbeddings({ workspace: { workspacePath: h.root } });
    await h.service.whenIdle();
    const status = await h.service.status({ workspace: { workspacePath: h.root } });
    assert.equal(status.embedding.currentVectors, status.chunkCount);
    const before = requests;
    const semantic = await ask(h, { action: "search", query: "person" });
    assert.equal(requests, before + 1, "one query embedding");
    assert.deepEqual(semantic.signals, ["vector"]);
    assert.match(semantic.text.split("\n\n")[1]!, /py\/pkg\/(models|service)\.py/u);
    const topics = await ask(h, { action: "topics" });
    assert.match(topics.text, /^\d+ topics from k-means over the files' embeddings \(fake\|code-embed\)/u);
    const pythonTopic = topics.text.split("\n\n").find((block) => block.includes("py/pkg/models.py"))!;
    assert.ok(pythonTopic.includes("py/pkg/service.py"), "the user-record files share a topic");
    assert.ok(!pythonTopic.includes("src/store.ts"), "storage code is another topic");
    assert.deepEqual(fuseRankLists([[3, 0, 1], [0, 2, 1]]).map((value) => Number(value.toFixed(5))), [0.01639, 0.01639, 0.03226]);

    // A refresh after an edit drops only the changed chunk's vector and makes no embedding request.
    await writeFile(join(h.root, "src/leaf.ts"), "export const unusedLeafConstant = 43;\n");
    await built(h);
    assert.equal(requests, before + 1);
    const after = await h.service.status({ workspace: { workspacePath: h.root } });
    assert.equal(after.embedding.currentVectors, after.chunkCount - 1);
  } finally {
    await h.cleanup();
  }
});

test("incremental runs reuse unchanged files, reparse changed ones and drop removed ones", async () => {
  const h = await harness();
  try {
    await built(h);
    assert.equal(h.parsed.length, 8);
    await built(h);
    assert.equal(h.parsed.length, 8, "nothing changed");
    // Same bytes with a new mtime: hashed, not reparsed.
    const later = new Date(Date.now() + 5_000);
    await utimes(join(h.root, "src/leaf.ts"), later, later);
    await built(h);
    assert.equal(h.parsed.length, 8);
    await writeFile(join(h.root, "src/util/format.ts"), "export function formatValue(value: string): string {\n  return value;\n}\nexport function formatExtra() {}\n");
    await rm(join(h.root, "src/cli.js"));
    const freshness = await h.service.checkFreshness({ workspace: { workspacePath: h.root } });
    assert.deepEqual({ ...freshness, checkedAt: 0 }, { added: 0, changed: 1, removed: 1, checkedAt: 0 });
    await built(h);
    assert.equal(h.parsed.length, 9);
    const symbols = await ask(h, { action: "symbols", query: "formatExtra" });
    assert.match(symbols.text, /function formatExtra — src\/util\/format\.ts/u);
    const status = await h.service.status({ workspace: { workspacePath: h.root } });
    assert.equal(status.fileCount, 7);

    // Another service instance (another window) reads the persisted index.
    const other = createCodeMapService({ store: createCodeMapStore(h.data) });
    const otherStatus = await other.status({ workspace: { workspacePath: h.root } });
    assert.equal(otherStatus.fileCount, 7);
    other.disposeAll();
  } finally {
    await h.cleanup();
  }
});

test("agent queries refresh first, remote workspaces are refused and delete discards a running job", async () => {
  const h = await harness();
  try {
    await assert.rejects(ask(h, { action: "map" }), new RegExp(CODE_MAP_NOT_BUILT.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
    const contributor = createCodeMapWorkspaceInstructionContributor(h.service);
    assert.equal(await contributor.contribute({ workspacePath: h.root } as never), undefined);
    const first = await h.service.queryForAgent({ workspace: { workspacePath: h.root }, query: { action: "symbols", query: "App" } });
    assert.match(first.text, /function App — src\/app\.tsx/u);
    assert.match((await contributor.contribute({ workspacePath: h.root } as never)) ?? "", /call CodeMap/u);
    await writeFile(join(h.root, "src/new.ts"), "export function brandNewHelper() {}\n");
    const second = await h.service.queryForAgent({ workspace: { workspacePath: h.root }, query: { action: "symbols", query: "brandNewHelper" } });
    assert.match(second.text, /src\/new\.ts/u, "the agent sees files added since the last build");

    for (const workspace of [
      { workspacePath: h.root, remoteSessionId: "remote-1" },
      { workspacePath: h.root, workspaceIdentity: "remote:ssh:host:22:me:/project" },
    ]) {
      await assert.rejects(h.service.queryForAgent({ workspace, query: { action: "map" } }), { message: CODE_MAP_REMOTE_UNSUPPORTED });
      const status = await h.service.status({ workspace });
      assert.equal(status.supported, false);
    }
    assert.equal(await contributor.contribute({ workspacePath: h.root, remoteSessionId: "remote-1" } as never), undefined);

    // A worktree identity is its own project, even at the same path.
    const identityStatus = await h.service.status({ workspace: { workspacePath: h.root, workspaceIdentity: "worktree:abc" } });
    assert.equal(identityStatus.state, "not-built");

    await h.service.build({ workspace: { workspacePath: h.root } });
    await h.service.deleteIndex({ workspace: { workspacePath: h.root } });
    await h.service.whenIdle();
    const status = await h.service.status({ workspace: { workspacePath: h.root } });
    assert.equal(status.state, "not-built", "a deleted code map is not resurrected by the job that was running");
  } finally {
    await h.cleanup();
  }
});

test("a real repository folder: this repository's packages/shared/src", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-code-map-real-"));
  const root = join(repositoryRoot, "packages", "shared", "src");
  const service = createCodeMapService({ store: createCodeMapStore(join(base, "data")) });
  try {
    await service.build({ workspace: { workspacePath: root } });
    await service.whenIdle();
    const status = await service.status({ workspace: { workspacePath: root } });
    assert.equal(status.state, "built", status.error);
    assert.ok(status.fileCount > 200, `indexed ${status.fileCount} files`);
    assert.ok(status.definitionCount > 2_000);
    const map = await service.query({ workspace: { workspacePath: root }, query: { action: "map", budgetTokens: 1024 } });
    const mapText = map.text.split("\n\n").slice(1).join("\n\n");
    assert.ok(estimateCodeMapTokens(mapText) <= 1024);
    assert.ok(map.truncated);
    const files = mapText.split("\n").filter((line) => /^[\w./-]+:$/u.test(line));
    assert.ok(files.length >= 3, mapText);
    const symbols = await service.query({ workspace: { workspacePath: root }, query: { action: "symbols", query: "isSecretFilePath" } });
    assert.match(symbols.text, /function isSecretFilePath — secret-file-paths\.ts/u);
    const deps = await service.query({ workspace: { workspacePath: root }, query: { action: "dependencies", symbol: "isSecretFilePath" } });
    assert.match(deps.text, /Referenced in \d+ other files/u);
  } finally {
    service.disposeAll();
    await rm(base, { recursive: true, force: true });
  }
});

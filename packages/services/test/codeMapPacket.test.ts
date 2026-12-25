// specs/code-map.md, "Task context packets": freshness-bound, budgeted task context packets over a
// real fixture project. Add/edit/delete/rename, same-size same-mtime rewrites, oversized, secret and
// symlinked files and stale index caches are observed on the real file system; the complete
// serialized envelope budget covers provenance and fallback fields; zero hits are never treated as
// proof of absence (the packet refreshes or says it could not verify); nothing outside the
// authorized workspace is indexed or read.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/services/test/codeMapPacket.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  CODE_MAP_PACKET_DEFAULT_TOKENS,
  CODE_MAP_PACKET_FORMAT,
  type CodeMapQuery,
  type CodeMapQueryResult,
} from "@orvlet/shared";
import { estimateCodeMapTokens } from "../src/code-map/codeMapGraph.js";
import { CODE_MAP_SKIP_OUTSIDE, CODE_MAP_SKIP_SECRET } from "../src/code-map/codeMapIndexer.js";
import { buildCodeContextPacket, type Envelope } from "../src/code-map/codeMapPacket.js";
import { createCodeMapParser } from "../src/code-map/codeMapParser.js";
import { createCodeMapService } from "../src/code-map/codeMapService.js";
import { observeCodeRevision } from "../src/code-map/codeMapRevision.js";
import { createCodeMapStore } from "../src/code-map/codeMapStore.js";
import { createReadTrustGitRunner, type BriefingGitRunner, type GitRunResult } from "../src/project-briefing/projectBriefingGit.js";

const exec = promisify(execFile);
/** Whole seconds: `utimes` restores this exactly, so a same-size rewrite keeps its mtime. */
const FIXED_TIME = 1_790_000_000;

const FIXTURE: Record<string, string> = {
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
  "src/leaf.ts": "export const unusedLeafConstant = 42;\n",
  "tests/store.test.ts": [
    'import { createStore, Store } from "../src/store.js";',
    'import { formatValue } from "../src/util/format.js";',
    "",
    "export function testStoreRoundTrip(): void {",
    "  const store: Store = createStore();",
    '  store.set("key", formatValue(" x "));',
    '  store.get("key");',
    "}",
    "",
  ].join("\n"),
};

/** The new text of `src/util/format.ts`: same byte length as the fixture's, defining formatLabel. */
async function rewriteSameSize(root: string): Promise<void> {
  const target = join(root, "src/util/format.ts");
  const original = await readFile(target, "utf8");
  let next = "export function formatLabel(value: string): string {\n  return value;\n}\n";
  assert.ok(Buffer.byteLength(next) < Buffer.byteLength(original));
  next += " ".repeat(Buffer.byteLength(original) - Buffer.byteLength(next));
  assert.equal(Buffer.byteLength(next), Buffer.byteLength(original));
  await writeFile(target, next);
  await utimes(target, FIXED_TIME, FIXED_TIME);
}

interface Harness {
  base: string;
  root: string;
  data: string;
  service: ReturnType<typeof createCodeMapService>;
  parsed: string[];
  workspace: { workspacePath: string; workspaceIdentity?: string };
  build(): Promise<void>;
  ask(query: CodeMapQuery): Promise<CodeMapQueryResult>;
  agent(query: CodeMapQuery): Promise<CodeMapQueryResult>;
  cleanup(): Promise<void>;
}

function envelopeOf(result: CodeMapQueryResult): Envelope {
  return JSON.parse(result.text) as Envelope;
}

/** The complete envelope carries provenance (revision and index identity); the minimal one does not. */
function withProvenance(envelope: Envelope): boolean {
  return (envelope as Partial<Envelope>).revision !== undefined;
}

async function harness(options: { identity?: string } = {}): Promise<Harness> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-code-packet-"));
  const root = join(base, "project");
  const data = join(base, "data");
  await mkdir(root, { recursive: true });
  for (const [path, content] of Object.entries(FIXTURE)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  // Fixed timestamps: a rewrite that restores this mtime and keeps the size is invisible to stat.
  for (const path of Object.keys(FIXTURE)) await utimes(join(root, path), FIXED_TIME, FIXED_TIME);
  const parsed: string[] = [];
  const service = createCodeMapService({
    store: createCodeMapStore(data),
    createParser: async () => {
      const real = await createCodeMapParser();
      return {
        parse: (text, language) => {
          parsed.push(text.slice(0, 40));
          return real.parse(text, language);
        },
        dispose: () => real.dispose(),
      };
    },
  });
  const workspace = { workspacePath: root, ...(options.identity ? { workspaceIdentity: options.identity } : {}) };
  return {
    base,
    root,
    data,
    service,
    parsed,
    workspace,
    async build() {
      await service.build({ workspace });
      await service.whenIdle();
    },
    ask: (query) => service.query({ workspace, query }),
    agent: (query) => service.queryForAgent({ workspace, query }),
    async cleanup() {
      service.disposeAll();
      await rm(base, { recursive: true, force: true });
    },
  };
}

async function gitCommit(root: string, message: string): Promise<void> {
  await exec("git", ["add", "-A"], { cwd: root });
  await exec("git", ["-c", "user.name=Orvlet Test", "-c", "user.email=test@orvlet.local", "commit", "-q", "-m", message], { cwd: root });
}

function noGit(): BriefingGitRunner {
  return async (): Promise<GitRunResult> => ({ code: -1, stdout: "", error: "Git was not found." });
}

test("a packet compiles symbols, relationships, tests, diagnostics and excerpts with exact workspace and revision identity", async () => {
  const h = await harness();
  try {
    await exec("git", ["init", "-q"], { cwd: h.root });
    await gitCommit(h.root, "fixture");
    await h.build();
    const result = await h.ask({
      action: "packet",
      task: "Make Store.set capacity-aware without breaking the greeting flow",
      focusSymbols: ["Store", "createStore"],
      focusFiles: ["src/store.ts"],
      diagnostics: [{ path: "src/store.ts", line: 11, message: "Object is possibly 'undefined'." }],
    });
    const envelope = envelopeOf(result);

    assert.equal(envelope.packet, CODE_MAP_PACKET_FORMAT);
    assert.equal(envelope.task, "Make Store.set capacity-aware without breaking the greeting flow");
    assert.deepEqual(envelope.workspace, { key: h.root, root: h.root });
    const head = (await exec("git", ["rev-parse", "HEAD"], { cwd: h.root })).stdout.trim();
    assert.match(head, /^[0-9a-f]{40}$/u);
    assert.equal(envelope.revision.observed?.git, head);
    assert.equal(envelope.revision.indexed?.git, head);
    assert.equal(envelope.revision.same, true);
    assert.equal(envelope.index.files, 5);
    assert.ok(envelope.index.indexedAt > 0);

    assert.equal(envelope.freshness.status, "fresh");
    assert.deepEqual(
      { added: envelope.freshness.added, changed: envelope.freshness.changed, removed: envelope.freshness.removed },
      { added: 0, changed: 0, removed: 0 },
    );
    assert.match(envelope.freshness.method, /stat walk[\s\S]*sha256 of every file this packet names/u);

    const ids = envelope.symbols.map((symbol) => symbol.id);
    assert.ok(ids.includes("src/store.ts:Store.get"), ids.join(","));
    assert.ok(ids.includes("src/store.ts:createStore"));
    assert.ok(envelope.symbols.every((symbol) => symbol.state === "verified"));
    assert.ok(
      envelope.relationships.some((relation) => relation.kind === "imports" && relation.from === "src/store.ts" && relation.to === "src/util/format.ts"),
      JSON.stringify(envelope.relationships),
    );
    assert.equal(envelope.tests.length, 1);
    assert.equal(envelope.tests[0]!.path, "tests/store.test.ts");
    assert.ok(envelope.tests[0]!.refers.includes("Store") && envelope.tests[0]!.refers.includes("createStore"));
    assert.equal(envelope.tests[0]!.state, "verified");

    assert.equal(envelope.diagnostics.length, 1);
    assert.equal(envelope.diagnostics[0]!.scope, "src/store.ts:Store.get");
    assert.equal(envelope.diagnostics[0]!.state, "verified");

    const excerpt = envelope.excerpts.find((item) => item.symbol === "src/store.ts:Store.get");
    assert.ok(excerpt?.text.includes("return this.values.get(key);"));

    assert.deepEqual(envelope.coverage.focusFiles, { requested: 1, resolved: 1 });
    assert.deepEqual(envelope.coverage.focusSymbols, { requested: 2, resolved: 2 });
    assert.deepEqual(envelope.coverage.diagnostics, { requested: 1, anchored: 1 });
    assert.ok(envelope.coverage.files.verified >= 2);
    assert.ok(envelope.fallback.when.length > 0 && envelope.fallback.use.length > 0);

    assert.equal(envelope.budget.tokens, CODE_MAP_PACKET_DEFAULT_TOKENS);
    assert.equal(envelope.budget.used, estimateCodeMapTokens(result.text));
    assert.ok(envelope.budget.used <= envelope.budget.tokens);
    assert.equal(result.packet?.tokens, estimateCodeMapTokens(result.text));
    assert.equal(result.packet?.revision, head);
    assert.equal(result.packet?.freshness, "fresh");

    // A commit after the build is observed even without a refresh: the revisions no longer agree.
    await writeFile(join(h.root, "src/added-later.ts"), "export const later = 1;\n");
    await gitCommit(h.root, "second");
    const later = envelopeOf(await h.ask({ action: "packet", task: "check revision identity", focusSymbols: ["Store"] }));
    assert.equal(later.revision.observed?.git, (await exec("git", ["rev-parse", "HEAD"], { cwd: h.root })).stdout.trim());
    assert.notEqual(later.revision.indexed?.git, later.revision.observed?.git);
    assert.equal(later.revision.same, false);
  } finally {
    await h.cleanup();
  }
});

test("add, edit, delete and rename are observed; renamed and deleted symbols are reported, not guessed", async () => {
  const h = await harness();
  try {
    await h.build();
    await writeFile(join(h.root, "src/added.ts"), "export function brandNewHelper(): number {\n  return 1;\n}\n");
    await writeFile(join(h.root, "src/leaf.ts"), "export const unusedLeafConstant = 42;\nexport const secondLeaf = 7;\n");
    await rm(join(h.root, "src/app.tsx"));
    await rename(join(h.root, "src/util/format.ts"), join(h.root, "src/util/fmt.ts"));

    const freshness = await h.service.checkFreshness({ workspace: h.workspace });
    assert.deepEqual({ ...freshness, checkedAt: 0 }, { added: 2, changed: 1, removed: 2, checkedAt: 0 });

    const stale = envelopeOf(
      await h.ask({
        action: "packet",
        task: "restore the App component",
        focusSymbols: ["App", "formatValue"],
        diagnostics: [{ path: "src/util/format.ts", line: 2, message: "Cannot find name 'formatValue'." }],
      }),
    );
    assert.equal(stale.freshness.status, "stale");
    assert.deepEqual(
      { added: stale.freshness.added, changed: stale.freshness.changed, removed: stale.freshness.removed },
      { added: 2, changed: 1, removed: 2 },
    );
    const app = stale.symbols.find((symbol) => symbol.id === "src/app.tsx:App");
    assert.equal(app?.state, "missing");
    assert.ok(stale.omitted.some((item) => item.item === "src/app.tsx" && /no longer exists/u.test(item.reason)), JSON.stringify(stale.omitted));
    assert.ok(stale.coverage.missing.includes("src/app.tsx"));
    assert.equal(stale.diagnostics[0]!.state, "missing");

    // The agent path refreshes first, so its packet is built from the current project.
    const refreshed = envelopeOf(
      await h.agent({
        action: "packet",
        task: "restore the App component",
        focusSymbols: ["App", "formatValue"],
      }),
    );
    assert.equal(refreshed.freshness.status, "fresh");
    assert.ok(refreshed.symbols.some((symbol) => symbol.id === "src/util/fmt.ts:formatValue"), JSON.stringify(refreshed.symbols));
    assert.ok(
      refreshed.omitted.some((item) => item.item === "symbol App" && /never proof of absence/u.test(item.reason)),
      "a deleted symbol is a zero-hit lookup, never proof of absence",
    );
    assert.ok(!refreshed.symbols.some((symbol) => symbol.id.startsWith("src/util/format.ts")), "the renamed path left the map");
  } finally {
    await h.cleanup();
  }
});

test("a same-size same-mtime rewrite is caught by content hash: the packet marks it stale and the agent path re-parses exactly that file", async () => {
  const h = await harness();
  try {
    await h.build();
    const parsedAfterBuild = h.parsed.length;
    const target = join(h.root, "src/util/format.ts");
    const before = await stat(target);
    await rewriteSameSize(h.root);
    assert.equal((await stat(target)).mtimeMs, before.mtimeMs, "the rewrite is invisible to stat");

    // Even a refresh reuses the stale record: same size and mtime.
    await h.build();
    assert.equal(h.parsed.length, parsedAfterBuild, "the size/mtime cache kept the old record");

    // A plain packet names the file and verifies it by hash: stale, and the new text is not used.
    const staleResult = await h.ask({
      action: "packet",
      task: "rename formatValue to formatLabel",
      focusSymbols: ["formatLabel"],
      focusFiles: ["src/util/format.ts"],
    });
    const stale = envelopeOf(staleResult);
    assert.equal(stale.freshness.status, "stale");
    assert.ok(stale.coverage.stale.includes("src/util/format.ts"));
    assert.ok(stale.omitted.some((item) => item.item === "src/util/format.ts" && /size and mtime may be unchanged/u.test(item.reason)), JSON.stringify(stale.omitted));
    assert.ok(!stale.excerpts.some((item) => item.text.includes("formatLabel")), "no excerpt is taken from a stale file");
    assert.ok(!staleResult.text.includes("export function formatLabel"), "the changed text never enters the packet unverified");
    assert.ok(
      stale.omitted.some((item) => item.item === "symbol formatLabel" && /never proof of absence/u.test(item.reason)),
      "zero hits on the stale map are not proof of absence",
    );

    // The agent path re-parses exactly the stale file and answers again from the refreshed map.
    const agent = await h.agent({
      action: "packet",
      task: "rename formatValue to formatLabel",
      focusSymbols: ["formatLabel"],
      focusFiles: ["src/util/format.ts"],
    });
    const envelope = envelopeOf(agent);
    assert.equal(h.parsed.length, parsedAfterBuild + 1, "exactly the hash-mismatched file was re-parsed");
    assert.ok(envelope.symbols.some((symbol) => symbol.id === "src/util/format.ts:formatLabel" && symbol.state === "verified"), JSON.stringify(envelope.symbols));
    assert.ok(envelope.excerpts.some((item) => item.text.includes("export function formatLabel")));
    assert.equal(envelope.freshness.status, "fresh");
    assert.equal(agent.packet?.staleFiles, undefined);
  } finally {
    await h.cleanup();
  }
});

test("oversized, secret and outside-the-project files are reported with their indexing reason and never enter a packet", async () => {
  const h = await harness();
  try {
    const outside = join(h.base, "outside.ts");
    await writeFile(outside, 'export const OUTSIDE_SECRET = "do-not-index-outside";\n');
    await writeFile(join(h.root, "src/huge.ts"), `export const big = "${"x".repeat(1_100_000)}";\n`);
    await writeFile(join(h.root, ".env"), "API_TOKEN=do-not-index\n");
    await symlink(join(h.root, ".env"), join(h.root, "src/leak.ts"));
    await symlink(outside, join(h.root, "src/outside.ts"));
    await h.build();

    const status = await h.service.status({ workspace: h.workspace });
    const skipped = new Map(status.skipped.map((entry) => [entry.path, entry.reason]));
    assert.equal(skipped.get("src/huge.ts"), "Larger than 1 MiB");
    assert.equal(skipped.get("src/leak.ts"), CODE_MAP_SKIP_SECRET);
    assert.equal(skipped.get("src/outside.ts"), CODE_MAP_SKIP_OUTSIDE);

    const packet = await h.ask({
      action: "packet",
      task: "fix the build errors",
      diagnostics: [
        { path: "src/huge.ts", line: 1, message: "Declaration emit failed." },
        { path: "src/leak.ts", line: 1, message: "Cannot find name 'token'." },
        { path: "src/outside.ts", line: 1, message: "Cannot find name 'outsideValue'." },
      ],
    });
    const envelope = envelopeOf(packet);
    for (const [path, reason] of [
      ["src/huge.ts", "Larger than 1 MiB"],
      ["src/leak.ts", CODE_MAP_SKIP_SECRET],
      ["src/outside.ts", CODE_MAP_SKIP_OUTSIDE],
    ] as const) {
      assert.ok(
        envelope.omitted.some((item) => item.item === `diagnostic ${path}` && item.reason.includes(`skipped at indexing: ${reason}`)),
        `${path}: ${JSON.stringify(envelope.omitted)}`,
      );
      assert.equal(envelope.diagnostics.find((item) => item.path === path)?.state, "not-indexed");
    }
    assert.ok(!packet.text.includes("do-not-index-outside"));
    assert.ok(!packet.text.includes("do-not-index"), "the secret file's content never enters the packet");
    assert.ok(!packet.text.includes("OUTSIDE_SECRET"), "the outside file's content never enters the packet");
    const stored = (await createCodeMapStore(h.data).read(h.root))!.index;
    assert.ok(!JSON.stringify(stored).includes("do-not-index-outside"), "nothing outside the workspace is indexed");

    // An indexed file replaced by a link outside the project is refused when the packet reads it.
    await rm(join(h.root, "src/leaf.ts"));
    await symlink(outside, join(h.root, "src/leaf.ts"));
    const refusedResult = await h.ask({ action: "packet", task: "read the leaf", focusFiles: ["src/leaf.ts"] });
    const refused = envelopeOf(refusedResult);
    assert.ok(refused.coverage.unreadable.includes("src/leaf.ts"));
    assert.ok(refused.omitted.some((item) => item.item === "src/leaf.ts" && /points outside the project/u.test(item.reason)), JSON.stringify(refused.omitted));
    assert.ok(!refusedResult.text.includes("do-not-index-outside"), "the outside file's content is never read");
  } finally {
    await h.cleanup();
  }
});

test("zero hits are never proof: unresolved items say so even when the stat walk is clean or unavailable", async () => {
  const h = await harness();
  try {
    await h.build();
    const clean = envelopeOf(await h.ask({ action: "packet", task: "find the helper", focusSymbols: ["totallyAbsentHelper"], focusFiles: ["src/nope.ts"] }));
    assert.deepEqual({ added: clean.freshness.added, changed: clean.freshness.changed, removed: clean.freshness.removed }, { added: 0, changed: 0, removed: 0 });
    assert.ok(
      clean.omitted.some((item) => item.item === "symbol totallyAbsentHelper" && /never proof of absence/u.test(item.reason)),
      "a clean stat walk does not turn a zero-hit lookup into proof",
    );
    assert.ok(clean.omitted.some((item) => item.item === "file src/nope.ts" && /never proof of absence/u.test(item.reason)));

    // An invisible same-size rewrite: the stat walk still reports no drift, and the zero-hit lookup
    // of the new symbol is still not proof of absence.
    await rewriteSameSize(h.root);
    const invisible = envelopeOf(await h.ask({ action: "packet", task: "find formatLabel", focusSymbols: ["formatLabel"] }));
    assert.deepEqual({ added: invisible.freshness.added, changed: invisible.freshness.changed, removed: invisible.freshness.removed }, { added: 0, changed: 0, removed: 0 });
    assert.ok(invisible.omitted.some((item) => item.item === "symbol formatLabel" && /never proof of absence/u.test(item.reason)));

    // When the freshness walk cannot finish, the packet marks freshness unavailable instead of
    // presenting the map as current (the packet builder's own dependency path).
    const entry = { mtimeMs: 0, index: (await createCodeMapStore(h.data).read(h.root))!.index };
    const unavailable = await buildCodeContextPacket(
      entry,
      { action: "packet", task: "find formatLabel", focusSymbols: ["formatLabel"] },
      {
        freshness: async () => {
          throw new Error("the stat walk took longer than 10 seconds");
        },
        revision: async () => ({ note: "Not a Git repository." }),
        now: () => 1_790_000_000_000,
      },
    );
    const envelope = envelopeOf(unavailable);
    assert.equal(envelope.freshness.status, "unavailable");
    assert.match(envelope.freshness.note ?? "", /treat the index as possibly out of date/u);
    assert.equal(unavailable.packet?.freshness, "unavailable");
    assert.ok(envelope.omitted.some((item) => /never proof of absence/u.test(item.reason)));

    // A packet with nothing to anchor on is refused instead of answered with an empty envelope.
    await assert.rejects(h.ask({ action: "packet" }), /Give the task in `task`/u);
  } finally {
    await h.cleanup();
  }
});

test("the envelope budget covers provenance and fallback fields and drops content before accounting", async () => {
  const h = await harness();
  try {
    await h.build();
    const query = (budgetTokens: number): CodeMapQuery => ({
      action: "packet",
      task: "Make Store.set capacity-aware without breaking the greeting flow in App",
      focusSymbols: ["Store", "createStore", "formatValue"],
      focusFiles: ["src/store.ts", "src/app.tsx"],
      diagnostics: [{ path: "src/store.ts", line: 11, message: "Object is possibly 'undefined'." }],
      budgetTokens,
    });
    const sizes = new Map<number, Envelope>();
    for (const budgetTokens of [256, 512, 1024, 2048, 4096, 8192]) {
      const result = await h.ask(query(budgetTokens));
      const envelope = envelopeOf(result);
      sizes.set(budgetTokens, envelope);
      assert.ok(estimateCodeMapTokens(result.text) <= budgetTokens, `${budgetTokens}: ${estimateCodeMapTokens(result.text)}`);
      assert.equal(result.packet?.tokens, estimateCodeMapTokens(result.text));
      assert.equal(result.packet?.budgetTokens, budgetTokens);
      assert.equal(envelope.budget.tokens, budgetTokens);
      assert.ok(envelope.fallback.use.length > 0, "the fallback is part of the budgeted envelope");
      assert.equal(typeof envelope.workspace.key, "string");
      if (withProvenance(envelope)) {
        // The complete envelope: provenance fields are inside the bound, not appended outside it.
        assert.equal(envelope.budget.used, estimateCodeMapTokens(result.text));
        assert.ok(envelope.budget.used <= envelope.budget.tokens);
        assert.equal(envelope.workspace.root, h.root);
        assert.equal(typeof envelope.index.indexedAt, "number");
        assert.equal(typeof envelope.freshness.observedAt, "number");
        assert.ok(envelope.fallback.when.length > 0);
      }
    }
    const roomy = sizes.get(8_192)!;
    const tight = sizes.get(1_024)!;
    assert.ok(roomy.excerpts.length >= tight.excerpts.length, "content is dropped as the budget shrinks");
    assert.ok(withProvenance(tight) && withProvenance(roomy), "provenance survives a 1024-token packet");
    const smallest = sizes.get(256)!;
    if (withProvenance(smallest)) {
      assert.ok(smallest.coverage.omitted >= tight.coverage.omitted, "drops are counted in coverage");
    } else {
      assert.equal(smallest.packet, CODE_MAP_PACKET_FORMAT, "the minimal envelope still identifies itself");
      assert.ok(smallest.coverage.omitted > 0, "dropped content is counted");
    }

    // A budget that cannot hold the envelope at all is refused rather than answered over budget.
    const entry = { mtimeMs: 0, index: (await createCodeMapStore(h.data).read(h.root))!.index };
    await assert.rejects(
      buildCodeContextPacket(entry, { action: "packet", task: "x".repeat(2_000), budgetTokens: 20 }, { now: () => 0 }),
      /does not fit the packet envelope; raise budgetTokens/u,
    );
  } finally {
    await h.cleanup();
  }
});

test("stale caches: a rewritten index file is re-read and the size/mtime reuse cache is not trusted over content hashes", async () => {
  const h = await harness();
  try {
    await h.build();
    // Another window (another service instance on the same data folder) refreshes after an edit and
    // writes the index; this service's in-memory view follows the rewritten file instead of serving
    // its stale cache.
    const other = createCodeMapService({ store: createCodeMapStore(h.data) });
    try {
      await writeFile(join(h.root, "src/added.ts"), "export function onlyInSecondWindow(): void {}\n");
      await other.build({ workspace: h.workspace });
      await other.whenIdle();
    } finally {
      other.disposeAll();
    }
    const seen = envelopeOf(await h.ask({ action: "packet", task: "find the helper", focusSymbols: ["onlyInSecondWindow"] }));
    assert.ok(seen.symbols.some((symbol) => symbol.id === "src/added.ts:onlyInSecondWindow"), "the stale in-memory cache was re-read");
    assert.equal(seen.freshness.status, "fresh");

    // The size/mtime reuse cache reports the rewrite as unchanged; the packet's content hashes say
    // otherwise, and the Settings freshness walk (stat only) cannot see it at all.
    await rewriteSameSize(h.root);
    const walk = await h.service.checkFreshness({ workspace: h.workspace });
    assert.deepEqual({ ...walk, checkedAt: 0 }, { added: 0, changed: 0, removed: 0, checkedAt: 0 }, "a stat walk cannot see the rewrite");
    const packet = envelopeOf(await h.ask({ action: "packet", task: "rename formatValue", focusFiles: ["src/util/format.ts"], focusSymbols: ["formatValue"] }));
    assert.ok(packet.coverage.stale.includes("src/util/format.ts"), "the content hash caught the stale cache entry");
    assert.equal(packet.freshness.status, "stale");
  } finally {
    await h.cleanup();
  }
});

test("workspace identity is exact and no indexing happens outside the authorized workspace", async () => {
  const h = await harness({ identity: "task-context-identity" });
  try {
    await h.build();
    const packet = envelopeOf(await h.ask({ action: "packet", task: "check identity", focusSymbols: ["Store"] }));
    assert.equal(packet.workspace.key, "task-context-identity");
    assert.equal(packet.workspace.root, h.root);

    // The same path under another identity stays a separate map: a path alone is not an identity.
    const twin = createCodeMapService({ store: createCodeMapStore(h.data) });
    try {
      await twin.build({ workspace: { workspacePath: h.root, workspaceIdentity: "other-identity" } });
      await twin.whenIdle();
      const theirs = envelopeOf(
        await twin.query({ workspace: { workspacePath: h.root, workspaceIdentity: "other-identity" }, query: { action: "packet", task: "check identity", focusSymbols: ["Store"] } }),
      );
      assert.equal(theirs.workspace.key, "other-identity");
      const store = createCodeMapStore(h.data);
      assert.ok(await store.read("task-context-identity"));
      assert.ok(await store.read("other-identity"));
      assert.equal(await store.read(h.root), undefined, "no map is written for the bare path");
    } finally {
      twin.disposeAll();
    }

    // The walk stays inside the authorized root: a sibling project is never indexed.
    const sibling = join(h.base, "sibling");
    await mkdir(sibling, { recursive: true });
    await writeFile(join(sibling, "sibling.ts"), 'export const SIBLING_SECRET = "do-not-index-sibling";\n');
    await h.build();
    const stored = (await createCodeMapStore(h.data).read("task-context-identity"))!.index;
    assert.ok(!JSON.stringify(stored).includes("do-not-index-sibling"));
    assert.ok(!stored.files.some((file) => file.path.includes("..")));
    assert.ok(stored.files.every((file) => !file.path.startsWith("/")), "the index records workspace-relative paths");
  } finally {
    await h.cleanup();
  }
});

test("observeCodeRevision records the exact commit and explains its absence", async () => {
  const h = await harness();
  const run = createReadTrustGitRunner();
  try {
    assert.deepEqual(await observeCodeRevision(noGit(), h.root), { note: "Git was not found." });

    await exec("git", ["init", "-q"], { cwd: h.root });
    await writeFile(join(h.root, "src", "store.ts"), `${FIXTURE["src/store.ts"]}\nexport const touched = 1;\n`);
    const unborn = await observeCodeRevision(run, h.root);
    assert.equal(unborn.git, undefined);
    assert.equal(unborn.note, "No commit yet.");

    await gitCommit(h.root, "fixture");
    const clean = await observeCodeRevision(run, h.root);
    assert.match(clean.git ?? "", /^[0-9a-f]{40}$/u);
    assert.equal(clean.dirty, false);

    await writeFile(join(h.root, "src", "leaf.ts"), "export const unusedLeafConstant = 43;\n");
    const dirty = await observeCodeRevision(run, h.root);
    assert.equal(dirty.git, clean.git);
    assert.equal(dirty.dirty, true);
  } finally {
    await h.cleanup();
  }
});

// specs/code-map.md, "Bounds": pathological files from the independent review. Extraction is linear
// on deep nesting, parsing runs in the extraction worker (the Host's event loop keeps ticking), a
// task over its budget is stopped, links to files outside the project are refused, and a Delete
// never shows the old job's progress again.
// Run with: pnpm exec tsx --test packages/services/test/codeMapBounds.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createInProcessCodeMapParser } from "../src/code-map/codeMapParser.js";
import { CODE_MAP_PARTLY_INDEXED, CODE_MAP_SKIP_OUTSIDE } from "../src/code-map/codeMapIndexer.js";
import { createCodeMapService } from "../src/code-map/codeMapService.js";
import { createCodeMapStore } from "../src/code-map/codeMapStore.js";
import { createExtractionWorkerClient, ExtractionTimeoutError } from "../src/extraction/extractionWorkerClient.js";

async function tempDir(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-code-map-bounds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("deeply nested files extract in linear time and are marked partly indexed", async () => {
  const parser = await createInProcessCodeMapParser();
  try {
    for (const [text, language] of [
      ["function f(){".repeat(40_000) + "}".repeat(40_000), "javascript"],
      [`const a = ${"(".repeat(100_000)}1${")".repeat(100_000)};\n`, "typescript"],
      [`const b = ${"[".repeat(100_000)}${"]".repeat(100_000)};\n`, "typescript"],
    ] as const) {
      const started = performance.now();
      const extracted = await parser.parse(text, language);
      const ms = performance.now() - started;
      assert.ok(ms < 10_000, `${language} took ${ms} ms`);
      assert.equal(extracted.truncated, true);
    }
  } finally {
    parser.dispose();
  }
});

test("a build parses in the worker while the event loop keeps running, and outside links are refused", async (t) => {
  const base = await tempDir(t);
  const root = join(base, "project");
  const outside = join(base, "outside");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(root, "src/a.ts"), "export function alpha(x: number) { return beta(x); }\nexport function beta(y: number) { return y; }\n");
  await writeFile(join(root, "src/deepfn.js"), "function f(){".repeat(40_000) + "}".repeat(40_000));
  await writeFile(join(root, "src/deep.ts"), `const a = ${"(".repeat(100_000)}1${")".repeat(100_000)};\n`);
  await writeFile(join(outside, "private-notes.ts"), "export const OUTSIDE_SECRET_TOKEN = 'outside';\n");
  await symlink(join(outside, "private-notes.ts"), join(root, "src/link-out.ts"));
  await writeFile(join(root, "src/inside.ts"), "export const INSIDE = 1;\n");
  await symlink(join(root, "src/inside.ts"), join(root, "src/link-in.ts"));
  const sent: string[] = [];
  const service = createCodeMapService({
    store: createCodeMapStore(join(base, "data")),
    embeddings: {
      identity: async () => "fake:local",
      current: async () => ({
        identity: "fake:local",
        async embed(texts: readonly string[]) {
          sent.push(...texts);
          return texts.map(() => Float32Array.from([1, 0, 0]));
        },
      }),
    },
  });
  t.after(() => service.disposeAll());
  let maxGap = 0;
  let last = performance.now();
  const ticker = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
  }, 10);
  const started = performance.now();
  await service.build({ workspace: { workspacePath: root } });
  await service.whenIdle();
  clearInterval(ticker);
  const ms = performance.now() - started;
  assert.ok(ms < 30_000, `build took ${ms} ms`);
  assert.ok(maxGap < 1_000, `the event loop was blocked for ${maxGap} ms`);
  const status = await service.status({ workspace: { workspacePath: root } });
  assert.equal(status.state, "built", status.error);
  const reasons = new Map(status.skipped.map((entry) => [entry.path, entry.reason]));
  assert.equal(reasons.get("src/link-out.ts"), CODE_MAP_SKIP_OUTSIDE);
  assert.equal(reasons.get("src/deep.ts"), CODE_MAP_PARTLY_INDEXED);
  const search = await service.query({ workspace: { workspacePath: root }, query: { action: "search", query: "OUTSIDE_SECRET_TOKEN" } });
  assert.match(search.text, /^No code in the code map matches/u);
  const inside = await service.query({ workspace: { workspacePath: root }, query: { action: "symbols", query: "INSIDE" } });
  assert.match(inside.text, /src\/link-in\.ts|src\/inside\.ts/u, "links inside the project are still followed");
  await service.buildEmbeddings({ workspace: { workspacePath: root } });
  await service.whenIdle();
  assert.ok(sent.length > 0);
  assert.ok(!sent.some((text) => text.includes("OUTSIDE_SECRET_TOKEN")), "outside content is never embedded");
  const slice = await service.query({ workspace: { workspacePath: root }, query: { action: "slice", path: "../outside/private-notes.ts", line: 1 } }).catch((error: Error) => error.message);
  assert.match(String(slice), /not in the code map/u);
});

test("a task over its time budget stops the worker and the next task gets a new one", async () => {
  const client = createExtractionWorkerClient();
  try {
    const text = Array.from({ length: 40_000 }, (_, index) => `export function f${index}(a: number) { return g(a) + ${index}; }`).join("\n");
    await assert.rejects(client.run({ kind: "parse", text, language: "typescript" }, 1), ExtractionTimeoutError);
    const small = await client.run<{ definitions: unknown[] }>({ kind: "parse", text: "export const ok = 1;\n", language: "typescript" }, 10_000);
    assert.equal(small.definitions.length, 1);
  } finally {
    client.dispose();
  }
});

test("freshness checks are bounded and Delete never shows the old job's progress", async (t) => {
  const base = await tempDir(t);
  const root = join(base, "project");
  await mkdir(root, { recursive: true });
  for (let index = 0; index < 60; index += 1) {
    await writeFile(join(root, `f${index}.ts`), `export function f${index}() { return ${index}; }\n`);
  }
  const service = createCodeMapService({ store: createCodeMapStore(join(base, "data")) });
  t.after(() => service.disposeAll());
  const events: string[] = [];
  service.onDidChange((change) => events.push(change.kind));
  await service.build({ workspace: { workspacePath: root } });
  await service.deleteIndex({ workspace: { workspacePath: root } });
  const afterDelete = events.length;
  await service.whenIdle();
  assert.ok(!events.slice(afterDelete).includes("progress"), `events after delete: ${events.slice(afterDelete).join(",")}`);
  assert.equal((await service.status({ workspace: { workspacePath: root } })).state, "not-built");
  const freshness = await service.checkFreshness({ workspace: { workspacePath: root } });
  assert.equal(freshness.added, 60);
});

// specs/native-cosine-topk-row2836.md: the native cosine client agrees with the JavaScript loop (same ids, scores within 1e-5)
// on random and tied data, dimension mismatch, empty input and k above the count; it falls back when the helper is missing.
// The real helper is used when it is built (pnpm --filter desktop prepare:cosine-topk) or named in ORVLET_COSINE_TOPK_HELPER_PATH.
// Run with: pnpm exec tsx --test packages/services/test/nativeCosine.row2836.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CosineHelperConnection, jsCosineScores, NativeCosine, topKOf, type CosineVector } from "../src/knowledge/nativeCosine.ts";

const here = dirname(fileURLToPath(import.meta.url));
const built = resolve(here, "../../desktop/resources/cosine-topk/orvlet-cosine-topk");
const helperPath = process.env["ORVLET_COSINE_TOPK_HELPER_PATH"] ?? (existsSync(built) ? built : undefined);
const real = { skip: helperPath ? false : "the cosine helper is not built" };

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296 - 0.5;
  };
}
function vectors(count: number, dim: number, seed = 1): Float32Array[] {
  const next = random(seed);
  return Array.from({ length: count }, () => Float32Array.from({ length: dim }, next));
}
const identity = (ref: unknown) => ref as CosineVector | undefined;
function client(extra: ConstructorParameters<typeof NativeCosine>[0] = {}) {
  return new NativeCosine({ helperPath, minElements: 0, ...extra });
}
async function loaded(native: NativeCosine, owner: object, rows: readonly (CosineVector | undefined)[], dim: number) {
  assert.equal(await native.preload({ owner, refs: rows, resolve: identity, dim }), true);
}
function assertSameTop(a: { index: number; score: number }[], b: { index: number; score: number }[]) {
  assert.deepEqual(a.map((hit) => hit.index), b.map((hit) => hit.index));
  a.forEach((hit, position) => assert.ok(Math.abs(hit.score - b[position]!.score) < 1e-5, `score ${hit.score} vs ${b[position]!.score}`));
}

test("without a helper the client answers from the JavaScript loop", async () => {
  const rows = vectors(50, 8);
  const query = vectors(1, 8, 9)[0]!;
  const native = new NativeCosine({ helperPath: "/nonexistent/orvlet-cosine-topk", minElements: 0 });
  const owner = {};
  const scores = await native.scores({ owner, refs: rows, resolve: identity, query });
  assert.deepEqual(scores, jsCosineScores(rows, query));
  const hits = await native.topK({ owner, refs: rows, resolve: identity, query, k: 5 });
  assert.deepEqual(hits, topKOf(jsCosineScores(rows, query), 5));
  native.close();
});

test("empty input, k above the count and a dimension mismatch use the reference semantics", async () => {
  const native = client();
  assert.deepEqual(await native.scores({ owner: {}, refs: [], resolve: identity, query: Float32Array.of(1, 2) }), []);
  assert.deepEqual(await native.topK({ owner: {}, refs: [], resolve: identity, query: Float32Array.of(1, 2), k: 3 }), []);
  const rows = [Float32Array.of(1, 0), Float32Array.of(0, 1, 0), undefined, Float32Array.of(1, 1)];
  const query = Float32Array.of(1, 0);
  const scores = await native.scores({ owner: rows, refs: rows, resolve: identity, query });
  assert.deepEqual(scores.map((value) => Math.round(value * 1000) / 1000), [1, 0, 0, 0.707]);
  const hits = await native.topK({ owner: rows, refs: rows, resolve: identity, query, k: 99 });
  assert.deepEqual(hits.map((hit) => hit.index), [0, 3, 1, 2]);
  native.close();
});

test("a fake transport that fails turns the helper off and results still arrive", async () => {
  const native = client({
    helperPath: "/fake",
    connect: async () => {
      throw new Error("no helper here");
    },
  });
  const rows = vectors(20, 4);
  const query = vectors(1, 4, 3)[0]!;
  assert.deepEqual(await native.scores({ owner: rows, refs: rows, resolve: identity, query }), jsCosineScores(rows, query));
  assert.equal(native.available, false);
});

test("native scores equal the JavaScript loop on random data (Accelerate and Metal sized)", real, async () => {
  for (const [count, dim] of [[3000, 768], [40000, 128]] as const) {
    const native = client();
    const rows = vectors(count, dim, count);
    const query = vectors(1, dim, 77)[0]!;
    await loaded(native, rows, rows, dim);
    const got = await native.scores({ owner: rows, refs: rows, resolve: identity, query });
    const want = jsCosineScores(rows, query);
    let worst = 0;
    for (let i = 0; i < count; i += 1) worst = Math.max(worst, Math.abs(got[i]! - want[i]!));
    assert.ok(worst < 1e-5, `worst ${worst}`);
    assertSameTop(await native.topK({ owner: rows, refs: rows, resolve: identity, query, k: 10 }), topKOf(want, 10));
    native.close();
  }
});

test("tied rows rank by index exactly as in JavaScript", real, async () => {
  const native = client();
  const base = vectors(5, 16, 4);
  const rows: Float32Array[] = [];
  for (let i = 0; i < 400; i += 1) rows.push(Float32Array.from(base[i % 5]!)); // 80 copies of each of 5 vectors
  const query = Float32Array.from(base[2]!);
  await loaded(native, rows, rows, 16);
  const hits = await native.topK({ owner: rows, refs: rows, resolve: identity, query, k: 30 });
  assert.deepEqual(hits.map((hit) => hit.index), topKOf(jsCosineScores(rows, query), 30).map((hit) => hit.index));
  assert.deepEqual(hits.slice(0, 3).map((hit) => hit.index), [2, 7, 12]);
  native.close();
});

test("rows of another length or without a vector score 0; k above the count returns every row", real, async () => {
  const native = client();
  const rows: (CosineVector | undefined)[] = [...vectors(60, 8, 2), Float32Array.of(1, 2, 3), undefined];
  const query = vectors(1, 8, 5)[0]!;
  await loaded(native, rows, rows, 8);
  const got = await native.scores({ owner: rows, refs: rows, resolve: identity, query });
  assert.equal(got[60], 0);
  assert.equal(got[61], 0);
  const hits = await native.topK({ owner: rows, refs: rows, resolve: identity, query, k: 500 });
  assertSameTop(hits, topKOf(jsCosineScores(rows, query), 500));
  assert.equal(hits.length, 62);
  native.close();
});

test("a corpus whose rows changed is reloaded, never scored stale", real, async () => {
  const native = client();
  const rows = vectors(100, 8, 6);
  const query = vectors(1, 8, 7)[0]!;
  await loaded(native, rows, rows, 8);
  const changed = [...rows];
  changed[3] = vectors(1, 8, 99)[0]!;
  const got = await native.scores({ owner: rows, refs: changed, resolve: identity, query });
  assert.deepEqual(got, jsCosineScores(changed, query));
  native.close();
});

test("the native helper scores a query-major batch with explicit QoS", real, async () => {
  const connection = new CosineHelperConnection(spawn(helperPath!, [], { stdio: "pipe" }));
  try {
    assert.equal((await connection.request({ op: "hello" })).answer.scoresBatch, true);
    const rows = [...vectors(17, 7), new Float32Array(7), Float32Array.of(NaN, 0, 0, 0, 0, 0, 0)];
    const queries = [...vectors(3, 7, 5), new Float32Array(7)];
    const wire = (vectors: Float32Array[]) => Buffer.from(Float32Array.from(vectors.flatMap((row) => Array.from(row))).buffer);
    assert.equal((await connection.request({ op: "load", key: "batch", count: rows.length, dim: 7, qos: "background" }, wire(rows))).answer.ok, true);
    const { answer, payload } = await connection.request({
      op: "scoresBatch", key: "batch", dim: 7, queryCount: queries.length, qos: "utility",
    }, wire(queries));
    assert.equal(answer.ok, true);
    assert.equal(answer.engine, "accelerate");
    assert.equal(answer.returned, rows.length);
    assert.equal(answer.queryCount, queries.length);
    assert.equal(payload.byteLength, rows.length * queries.length * 4);
    for (const [index, query] of queries.entries()) {
      const single = await connection.request({ op: "scores", key: "batch", dim: 7, engine: "accelerate", qos: "userInitiated" }, wire([query]));
      for (let row = 0; row < rows.length; row += 1) {
        assert.ok(Math.abs(payload.readFloatLE((index * rows.length + row) * 4) - single.payload.readFloatLE(row * 4)) < 1e-5);
      }
    }
  } finally {
    connection.close();
  }
});

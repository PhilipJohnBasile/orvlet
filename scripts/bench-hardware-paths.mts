// Repeatable benchmark of the paths rows 2833-2837 move closer to the metal (run: pnpm exec tsx scripts/bench-hardware-paths.mts
// [--out file.json] [--repo dir] [--only grep,image,background,vector,highlight]). Each case runs warm-up + N timed runs and
// reports min / median / max milliseconds. Inputs are generated deterministically except the code-search corpus (a real repo)
// and the highlighted source (real files from it). Vectors are random unit vectors of a real embedding width: it times the
// scoring loop, not an embedding model. Native ripgrep (when installed) is timed as a reference, not as the product path.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import os from "node:os";
import { encodePngRgba } from "../apps/orvlet-cli/packages/adapters/src/image/bitmap-codec.ts";

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined);
const repo = resolve(flag("repo") ?? process.cwd());
const only = new Set((flag("only") ?? "grep,image,background,vector,highlight").split(","));
const runs = Number(flag("runs") ?? 5);

interface Case { name: string; unit: string; min: number; median: number; max: number; detail?: unknown }
const cases: Case[] = [];

async function time(name: string, work: () => Promise<unknown> | unknown, detail?: () => unknown): Promise<void> {
  await work();
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    await work();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const entry: Case = { name, unit: "ms", min: round(samples[0]!), median: round(samples[Math.floor(samples.length / 2)]!), max: round(samples.at(-1)!) };
  if (detail) entry.detail = detail();
  cases.push(entry);
  console.log(`${name}: median ${entry.median} ms (min ${entry.min}, max ${entry.max})`);
}
const round = (value: number) => Math.round(value * 100) / 100;

// ── code search (the agent Grep path: ripgrep compiled to WASM in the CLI adapters)
if (only.has("grep")) {
  const { searchTextWithRipgrep } = await import("../apps/orvlet-cli/packages/adapters/src/fs/text-search.ts");
  for (const [label, pattern, extra] of [
    ["grep-literal-files", "createJsonFileStore", { outputMode: "files_with_matches" as const }],
    ["grep-regex-content", "function\\s+\\w+Service", { outputMode: "content" as const, headLimit: 200 }],
    ["grep-count-glob", "TODO|FIXME", { outputMode: "count" as const, glob: "*.ts" }],
  ] as const) {
    let found = 0;
    await time(label, async () => {
      const result = await searchTextWithRipgrep({ path: repo, pattern, ...extra });
      found = result.numMatches ?? result.files?.length ?? 0;
    }, () => ({ matches: found }));
    const native = spawnSync("rg", ["--version"]).status === 0;
    if (native) {
      const nativeArgs = extra.outputMode === "files_with_matches" ? ["-l"] : extra.outputMode === "count" ? ["-c"] : ["-n"];
      if ("glob" in extra) nativeArgs.push("-g", extra.glob);
      await time(`${label}-native-rg-reference`, () => spawnSync("rg", [...nativeArgs, pattern, repo], { maxBuffer: 1 << 30 }));
    }
  }
}

// -- image compress and background removal (first-party bitmap codec in CLI adapters)
async function noisePng(width: number, height: number, uniform = false): Promise<Buffer> {
  const data = new Uint8Array(width * height * 4);
  data.fill(255);
  if (!uniform) {
    let seed = 12345;
    for (let i = 0; i < width * height; i += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      data[i * 4] = seed & 255;
      data[i * 4 + 1] = (seed >>> 8) & 255;
      data[i * 4 + 2] = (seed >>> 16) & 255;
    }
  } else {
    for (let y = Math.floor(height / 4); y < Math.floor((height * 3) / 4); y += 1) {
      for (let x = Math.floor(width / 4); x < Math.floor((width * 3) / 4); x += 1) {
        const i = (y * width + x) * 4;
        data[i] = 200; data[i + 1] = 30; data[i + 2] = 30;
      }
    }
  }
  return encodePngRgba(width, height, data);
}
if (only.has("image")) {
  const { prepareJimpImageForModel } = await import("../apps/orvlet-cli/packages/adapters/src/image/jimp-compression.ts");
  const big = await noisePng(3000, 2000);
  let outBytes = 0;
  await time("image-compress-3000x2000-noise-png", async () => {
    const result = await prepareJimpImageForModel({ data: big, mediaType: "image/png", maxDimension: 2000, maxBase64Bytes: 5_000_000, maxRawBytes: 3_700_000 } as never);
    outBytes = result.transformedSizeBytes;
  }, () => ({ inputBytes: big.length, outputBytes: outBytes }));
  // Row 2835: the same request through the native helper (ORVLET_IMAGE_HELPER_PATH), when it is installed.
  const { createImageProcessorAdapter, resolveImageHelperPath } = await import("../apps/orvlet-cli/packages/adapters/src/image/index.ts");
  if (resolveImageHelperPath(process.env)) {
    const native = createImageProcessorAdapter();
    await time("image-compress-3000x2000-noise-png-native-helper", async () => {
      const result = await native.prepareForModel({ data: big, mediaType: "image/png", maxDimension: 2000, maxBase64Bytes: 5_000_000, maxRawBytes: 3_700_000 });
      outBytes = result.transformedSizeBytes;
    }, () => ({ inputBytes: big.length, outputBytes: outBytes }));
  }
}
if (only.has("background")) {
  const { removeUniformBackground } = await import("../apps/orvlet-cli/packages/adapters/src/image/background-removal.ts");
  const logo = await noisePng(2000, 2000, true);
  await time("background-removal-2000x2000", () => removeUniformBackground(logo), () => ({ inputBytes: logo.length }));
  // Row 2835: Vision foreground cut-out through the helper (falls back to the jimp path when it finds no subject).
  const { removeBackgroundWithHelper, resolveImageHelperPath: helperPath } = await import("../apps/orvlet-cli/packages/adapters/src/image/index.ts");
  if (helperPath(process.env)) {
    let found = false;
    await time("background-removal-2000x2000-native-helper", async () => {
      found = (await removeBackgroundWithHelper(logo, helperPath(process.env))) !== undefined;
    }, () => ({ inputBytes: logo.length, visionFoundSubject: found }));
  }
}

// ── vector search (cosine top-k over a knowledge base's embeddings)
if (only.has("vector")) {
  const { cosineSimilarity } = await import("../packages/services/src/knowledge/knowledgeRanking.ts");
  const dim = 768;
  for (const count of [10_000, 100_000]) {
    const vectors = new Float32Array(count * dim);
    let seed = 7;
    for (let i = 0; i < vectors.length; i += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      vectors[i] = seed / 4294967296 - 0.5;
    }
    const query = vectors.slice(0, dim);
    await time(`vector-cosine-top10-${count}x${dim}`, () => {
      const best: { score: number; index: number }[] = [];
      for (let i = 0; i < count; i += 1) {
        const score = cosineSimilarity(query, vectors.subarray(i * dim, (i + 1) * dim));
        if (best.length < 10 || score > best[best.length - 1]!.score) {
          best.push({ score, index: i });
          best.sort((a, b) => b.score - a.score);
          if (best.length > 10) best.pop();
        }
      }
      return best;
    });
    // Native helper (row 2836): end to end through the shared client, the way the callers use it. The first load (upload) is
    // timed once and reported; the timed runs are the resident-corpus query (query transfer, scoring, result transfer).
    const helperPath = process.env["ORVLET_COSINE_TOPK_HELPER_PATH"];
    if (helperPath) {
      const { NativeCosine, topKOf, jsCosineScores } = await import("../packages/services/src/knowledge/nativeCosine.ts");
      const rows = Array.from({ length: count }, (_, i) => vectors.subarray(i * dim, (i + 1) * dim));
      for (const engine of ["accelerate", "metal"] as const) {
        const native = new NativeCosine({ helperPath, minElements: 0, engine });
        const owner = {};
        const loadStart = performance.now();
        const ready = await native.preload({ owner, refs: rows, resolve: (ref) => ref as Float32Array, dim });
        const loadMs = round(performance.now() - loadStart);
        if (!ready) { console.log(`native ${engine}: helper not available`); continue; }
        let top: { index: number; score: number }[] = [];
        await time(`vector-cosine-top10-${count}x${dim}-native-${engine}-resident`, async () => {
          top = await native.topK({ owner, refs: rows, resolve: (ref) => ref as Float32Array, query, k: 10 });
        }, () => ({ firstLoadMs: loadMs, ids: top.map((hit) => hit.index) }));
        await time(`vector-cosine-scores-${count}x${dim}-native-${engine}-resident`, async () => {
          await native.scores({ owner, refs: rows, resolve: (ref) => ref as Float32Array, query });
        });
        const want = topKOf(jsCosineScores(rows, query), 10);
        const same = want.every((hit, i) => hit.index === top[i]?.index && Math.abs(hit.score - top[i]!.score) < 1e-5);
        console.log(`native ${engine} top10 equals JS: ${same}; first load ${loadMs} ms`);
        native.close();
      }
    }
  }
}

// -- highlight (first-party Orvlet native syntax tokenizer on real source)
if (only.has("highlight")) {
  const { createOrvletHighlighter } = await import("../packages/shared/src/native-syntax/orvletSyntax.ts");
  const files = ["packages/services/src/node.ts", "packages/ui/src/Terminal.tsx", "packages/shared/src/validationAppSettings.ts"].map((file) => readFileSync(join(repo, file), "utf8"));
  const code = files.join("\n");
  const lines = code.split("\n").length;
  const highlighter = await createOrvletHighlighter({ langs: ["typescript", "tsx"], themes: ["github-dark"] });
  await time(`highlight-orvlet-native-${lines}-lines`, () => highlighter.codeToTokens(code, { lang: "typescript", theme: "github-dark" }), () => ({ lines, bytes: code.length }));
}

const report = {
  schema: "orvlet.bench.hardware-paths/1",
  at: new Date().toISOString(),
  machine: { cpu: os.cpus()[0]?.model, cores: os.cpus().length, memoryGiB: Math.round(os.totalmem() / 2 ** 30), loadavg: os.loadavg().map(round), node: process.version },
  repo,
  runs,
  cases,
};
const out = flag("out");
if (out) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`wrote ${out}`);
}

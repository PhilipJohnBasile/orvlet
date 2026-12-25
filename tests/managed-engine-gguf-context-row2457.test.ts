// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/managed-engine-gguf-context-row2457.test.ts
// Row 2457: a managed llama.cpp server starts with a context fitted to this Mac's memory instead of the
// checkpoint's whole window, and refuses a model that cannot hold a short context.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findGgufProjector,
  fittedManagedContext,
  ggufKvBytesPerToken,
  parseGgufHeader,
} from "../packages/desktop/src/main/managedEngines/ggufContextFit.ts";
import { managedEngineStartArguments } from "../packages/desktop/src/main/managedEngines/managedEngineInstaller.ts";
import type { ManagedEngineRecipe } from "../packages/shared/src/managed-engine-installs.ts";

const GIB = 1024 ** 3;

/** A GGUF v3 header with the metadata Orvlet reads, and nothing else. */
function ggufHeader(metadata: Array<[string, number | string]>): Buffer {
  const parts: Buffer[] = [];
  const u32 = (value: number) => {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value);
    return buffer;
  };
  const u64 = (value: number) => {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(BigInt(value));
    return buffer;
  };
  const string = (value: string) => Buffer.concat([u64(Buffer.byteLength(value)), Buffer.from(value, "utf8")]);
  parts.push(Buffer.from("GGUF", "latin1"), u32(3), u64(0), u64(metadata.length));
  for (const [key, value] of metadata) {
    parts.push(string(key));
    if (typeof value === "string") {
      parts.push(u32(8), string(value));
    } else {
      parts.push(u32(4), u32(value));
    }
  }
  return Buffer.concat(parts);
}

const QWEN = ggufHeader([
  ["general.architecture", "qwen3"],
  ["qwen3.context_length", 32_768],
  ["qwen3.block_count", 28],
  ["qwen3.attention.head_count", 16],
  ["qwen3.attention.head_count_kv", 8],
  ["qwen3.embedding_length", 1024],
]);

test("row 2457: the GGUF header yields the geometry the context fit needs", () => {
  const geometry = parseGgufHeader(QWEN);
  assert.equal(geometry?.architecture, "qwen3");
  assert.equal(geometry?.contextTokens, 32_768);
  assert.equal(geometry?.blockCount, 28);
  assert.equal(geometry?.kvHeadCount, 8);
  // key and value length fall back to embedding / heads.
  assert.equal(ggufKvBytesPerToken(geometry!), 28 * 8 * (64 + 64) * 2);
  assert.equal(parseGgufHeader(Buffer.from("not a gguf file at all")), undefined);
});

test("row 2457: a tokenizer string array longer than 64 entries does not desync the header", () => {
  const u32 = (value: number) => { const buffer = Buffer.alloc(4); buffer.writeUInt32LE(value); return buffer; };
  const u64 = (value: number) => { const buffer = Buffer.alloc(8); buffer.writeBigUInt64LE(BigInt(value)); return buffer; };
  const string = (value: string) => Buffer.concat([u64(Buffer.byteLength(value)), Buffer.from(value, "utf8")]);
  const tokens = Array.from({ length: 200 }, (_, index) => `token-${index}`);
  const parts = [
    Buffer.from("GGUF", "latin1"), u32(3), u64(0), u64(3),
    string("tokenizer.ggml.tokens"), u32(9), u32(8), u64(tokens.length), ...tokens.map(string),
    string("general.architecture"), u32(8), string("qwen3"),
    string("qwen3.context_length"), u32(4), u32(16_384),
  ];
  const geometry = parseGgufHeader(Buffer.concat(parts));
  assert.equal(geometry?.architecture, "qwen3");
  assert.equal(geometry?.contextTokens, 16_384);
});

test("row 2457: the context is the trained window when memory allows and trimmed when it does not", () => {
  const geometry = parseGgufHeader(QWEN)!;
  const roomy = fittedManagedContext({ totalMemoryBytes: 128 * GIB, modelBytes: 2 * GIB, geometry });
  assert.equal(roomy.contextTokens, 32_768, "the whole trained window fits");
  assert.equal(roomy.refusal, undefined);

  const tight = fittedManagedContext({ totalMemoryBytes: 16 * GIB, modelBytes: 9 * GIB, geometry });
  assert.ok(tight.contextTokens !== undefined && tight.contextTokens < 32_768, `trimmed: ${tight.contextTokens}`);
  assert.equal(tight.contextTokens! % 512, 0);
  const perToken = ggufKvBytesPerToken(geometry)!;
  assert.ok(9 * GIB + perToken * tight.contextTokens! <= 16 * GIB * 0.8 + 1, "the fitted context fits the budget");
});

test("row 2457: a model whose weights alone exceed the budget is refused with a reason", () => {
  const geometry = parseGgufHeader(QWEN)!;
  const refused = fittedManagedContext({ totalMemoryBytes: 16 * GIB, modelBytes: 40 * GIB, geometry });
  assert.equal(refused.contextTokens, undefined);
  assert.match(refused.refusal ?? "", /more than/iu);
});

test("row 2457: the start command carries the fitted context", () => {
  const recipe = { name: "llama.cpp", buildKind: "cmake-llama-server" } as ManagedEngineRecipe;
  const args = managedEngineStartArguments(recipe, "/build", {
    modelPath: "/models/model.gguf",
    projectorPath: "/models/mmproj-F16.gguf",
    host: "127.0.0.1",
    port: 8181,
    ctxTokens: 8_192,
  });
  assert.deepEqual(args, [
    "-m", "/models/model.gguf", "--mmproj", "/models/mmproj-F16.gguf", "--jinja", "--ctx-size", "8192",
    "--host", "127.0.0.1", "--port", "8181",
  ]);
  // Without a fitted context the checkpoint's own window applies, as before.
  assert.ok(!managedEngineStartArguments(recipe, "/build", { modelPath: "/m.gguf", host: "h", port: 1 }).includes("--ctx-size"));
});

test("row 2457: a vision projector beside the GGUF is served with it", async () => {
  const folder = await mkdtemp(join(tmpdir(), "orvlet-mmproj-"));
  try {
    await writeFile(join(folder, "model.gguf"), "not a real model");
    await writeFile(join(folder, "mmproj-BF16.gguf"), "projector");
    await writeFile(join(folder, "mmproj-F16.gguf"), "projector");
    assert.equal(await findGgufProjector(join(folder, "model.gguf")), join(folder, "mmproj-F16.gguf"));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

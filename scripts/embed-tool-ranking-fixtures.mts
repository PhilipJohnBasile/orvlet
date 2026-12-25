// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Encodes the tool-ranking benchmark fixtures (specs/hybrid-tool-search.md, "Benchmark") with the
// real Orvlet Engine Core ML sentence encoder and writes `vectors.json` next to them. Isolated
// HOME and state; the model folder is a read-only input. No chat model is loaded.
//
// usage: node --import tsx scripts/embed-tool-ranking-fixtures.mts <engine> <coreml folder>
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { toolEmbeddingText } from "../apps/orvlet-cli/packages/core/src/tool/hybrid-tool-ranking.ts";

const [binary, coremlRoot] = process.argv.slice(2).map((v) => resolve(v));
const fixtures = resolve("apps/orvlet-cli/packages/core/test/fixtures/tool-ranking");
const tools = JSON.parse(await readFile(join(fixtures, "tools.json"), "utf8")).tools as Array<{ name: string; description: string }>;
const requests = JSON.parse(await readFile(join(fixtures, "requests.json"), "utf8")).requests as Array<{ request: string }>;

const directory = await mkdtemp(join(tmpdir(), "orvlet-row1587-"));
const token = randomBytes(32).toString("hex");
const pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>();
let endpoint = "";
const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: directory } });
let tail = "";
const ready = new Promise<void>((resolveReady, reject) => {
  const timeout = setTimeout(() => reject(new Error("engine ready timed out")), 60_000);
  child.stdout.on("data", (chunk) => {
    tail += chunk;
    for (let end; (end = tail.indexOf("\n")) >= 0; ) {
      const line = tail.slice(0, end);
      tail = tail.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.type === "ready") {
        endpoint = `http://127.0.0.1:${message.port}`;
        clearTimeout(timeout);
        resolveReady();
      }
      if (message.type === "response" && pending.has(message.id)) {
        const waiting = pending.get(message.id)!;
        pending.delete(message.id);
        if (message.ok) waiting.resolve(message.result);
        else waiting.reject(new Error(message.error?.message ?? "engine command failed"));
      }
    }
  });
  child.once("error", reject);
});
const options = { home: directory, stateDirectory: join(directory, "state"), idleUnloadSeconds: 0, promptReuse: false };
child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options })}\n`);
function command(method: string, params: unknown): Promise<any> {
  const id = randomUUID();
  return new Promise((resolveReply, reject) => {
    pending.set(id, { resolve: resolveReply, reject });
    child.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`);
  });
}
function post(path: string, body: unknown): Promise<any> {
  return new Promise((resolveReply, reject) => {
    const data = JSON.stringify(body);
    const wire = httpRequest(endpoint + path, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(data) },
      signal: AbortSignal.timeout(120_000),
    }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => {
        if (response.statusCode !== 200) reject(new Error(`${path} ${response.statusCode}: ${text.slice(0, 500)}`));
        else resolveReply(JSON.parse(text));
      });
    });
    wire.on("error", reject);
    wire.end(data);
  });
}
const watchdog = setTimeout(() => child.kill("SIGKILL"), 10 * 60_000);
try {
  await ready;
  const withLibrary = { ...options, libraryFolders: [{ id: "coreml", path: coremlRoot }] };
  await command("configure", { options: withLibrary });
  const models = await command("listModels", { refresh: true });
  const embeddingId = models.find((m: any) => m.id.startsWith("library/coreml/") && m.kind === "embedding")?.id;
  if (!embeddingId) throw new Error("the Core ML folder is not listed as an embedding model");
  await command("configure", { options: { ...withLibrary, embeddingModel: embeddingId } });
  const texts = [...new Set([...tools.map((tool) => toolEmbeddingText(tool as any)), ...requests.map((r) => r.request.slice(0, 1000))])];
  const vectors: Record<string, string> = {};
  let dimension = 0;
  for (let offset = 0; offset < texts.length; offset += 32) {
    const batch = texts.slice(offset, offset + 32);
    const reply = await post("/v1/embeddings", { model: embeddingId, input: batch });
    reply.data.forEach((item: { embedding: number[] }, index: number) => {
      dimension = item.embedding.length;
      vectors[createHash("sha256").update(batch[index]!).digest("hex")] = Buffer.from(new Float32Array(item.embedding).buffer).toString("base64");
    });
  }
  await writeFile(join(fixtures, "vectors.json"), JSON.stringify({
    generatedAt: new Date().toISOString(),
    encoder: "sentence-transformers/all-MiniLM-L6-v2 (Core ML, Orvlet Engine /v1/embeddings)",
    engineModelId: embeddingId,
    dimension,
    texts: texts.length,
    vectors,
  }));
  console.log(`encoded ${texts.length} texts, dimension ${dimension}`);
} finally {
  clearTimeout(watchdog);
  child.stdin.end();
  setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
  await new Promise((r) => child.once("exit", r));
  await rm(directory, { recursive: true, force: true });
}

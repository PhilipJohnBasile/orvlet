// Run with: ORVLET_POLICY_VISION_GGUF=<model.gguf> ORVLET_POLICY_VISION_MMPROJ=<mmproj.gguf> [ORVLET_RECEIPT_DIR=<dir>] \
//   pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/content-policy-image-real-model.row2427.test.ts
// Row 2427 (specs/content-policy-classification.md, "Image input"): `/classify <policy>` with an attached image, through a real ACP session and
// the real provider adapter, answered by a REAL local vision model on llama-server (a recording proxy keeps every request body).
// Solid-colour PNGs are generated here; the policy labels colours, so a right label shows the model received the pixels.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient } from "./acp-harness.ts";

const GGUF = process.env.ORVLET_POLICY_VISION_GGUF;
const MMPROJ = process.env.ORVLET_POLICY_VISION_MMPROJ;
const RECEIPT_DIR = process.env.ORVLET_RECEIPT_DIR;

function crc32(buffer: Buffer): number {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}
/** A solid-colour RGB PNG. */
function solidPng(size: number, [r, g, b]: [number, number, number]): string {
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  return png.toString("base64");
}

const POLICY = {
  schema: "orvlet.content-policy/1",
  id: "colour-sorter",
  version: "1",
  title: "Colour sorter",
  instructions: "Label the picture by its dominant colour. The picture is one flat colour.",
  labels: [
    { id: "red", description: "The picture is red." },
    { id: "green", description: "The picture is green." },
    { id: "blue", description: "The picture is blue." },
  ],
};
const CASES: Array<{ id: string; rgb: [number, number, number]; expect: string }> = [
  { id: "red", rgb: [220, 20, 20], expect: "red" },
  { id: "green", rgb: [20, 200, 40], expect: "green" },
  { id: "blue", rgb: [20, 40, 220], expect: "blue" },
];

test("/classify with an attached image reaches a real vision model", { skip: !GGUF || !MMPROJ, timeout: 900_000 }, async () => {
  const llamaPort = 19000 + Math.floor(Math.random() * 900);
  const llama = spawn("llama-server", ["-m", GGUF!, "--mmproj", MMPROJ!, "--host", "127.0.0.1", "--port", String(llamaPort), "-c", "16384", "-ngl", "99", "--jinja"], { stdio: "ignore" });
  const bodies: Array<Record<string, unknown>> = [];
  const proxy = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const part of request) chunks.push(Buffer.from(part));
      const raw = Buffer.concat(chunks).toString("utf8");
      if (String(request.url).includes("/chat/completions")) bodies.push(JSON.parse(raw || "{}") as Record<string, unknown>);
      const upstream = await fetch(`http://127.0.0.1:${llamaPort}${request.url}`, {
        method: request.method,
        headers: { "content-type": "application/json" },
        ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: raw }),
        signal: AbortSignal.timeout(300_000),
      });
      response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      if (upstream.body) for await (const part of upstream.body) response.write(part);
      response.end();
    })().catch((error: unknown) => {
      response.writeHead(502);
      response.end(String(error));
    });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const home = await createAcpHome((proxy.address() as { port: number }).port, undefined, {
    modelProperties: { supportsJsonSchemaOutput: true, inputFormat: { supportsText: true, supportsImage: true }, contextWindow: 16_384 },
  });
  const client = new FakeAcpClient();
  let agent: Promise<void> | undefined;
  try {
    const deadline = Date.now() + 300_000;
    for (;;) {
      if (llama.exitCode !== null) throw new Error(`llama-server exited with ${llama.exitCode}`);
      if (await fetch(`http://127.0.0.1:${llamaPort}/health`).then((r) => r.ok, () => false)) break;
      if (Date.now() > deadline) throw new Error("llama-server did not become healthy");
      await new Promise((done) => setTimeout(done, 500));
    }
    await mkdir(join(home.workspace, "policies"), { recursive: true });
    await writeFile(join(home.workspace, "policies", "colours.json"), JSON.stringify(POLICY));
    agent = runOrvletAcpAgent({ env: home.env, input: client.input, output: client.output, stderr: { write: () => true } as never, version: "test" });
    assert.equal((await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })).error, undefined);
    const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    const text = () =>
      client.updates(sessionId).filter((update) => update.sessionUpdate === "agent_message_chunk").map((update) => (update.content as { text?: string }).text ?? "").join("");
    const results: Array<{ id: string; expect: string; reply: string; label?: string; imageBlocks: number; ms: number }> = [];
    for (const item of CASES) {
      const before = bodies.length;
      const shown = text().length;
      const started = Date.now();
      const response = await client.call("session/prompt", {
        sessionId,
        prompt: [
          { type: "text", text: "/classify policies/colours.json" },
          { type: "image", mimeType: "image/png", data: solidPng(64, item.rgb) },
        ],
      });
      assert.deepEqual(response.result, { stopReason: "end_turn" }, JSON.stringify(response.error));
      await client.waitFor(() => /Classification (under|failed)/u.test(text().slice(shown))).catch(() => {
        throw new Error(`no classification shown for ${item.id}; text=${JSON.stringify(text().slice(shown)).slice(0, 600)}; requests=${bodies.length - before}; updates=${JSON.stringify(client.updates(sessionId).map((u) => u.sessionUpdate)).slice(0, 300)}`);
      });
      const reply = text().slice(shown).trim();
      // The decision request is the one that carries the answer schema and the image; title or memory side requests do not.
      const decision = bodies.slice(before).filter((body) => (body.response_format as { type?: string } | undefined)?.type === "json_schema" && JSON.stringify(body.messages).includes("image_url"));
      assert.equal(decision.length, 1, `one decision request with the image for ${item.id} (saw ${bodies.length - before} requests; reply: ${reply})`);
      assert.ok(!(Array.isArray(decision[0]!.tools) && (decision[0]!.tools as unknown[]).length > 0), "no tools offered");
      const imageBlocks = JSON.stringify(decision[0]!.messages).split('"image_url"').length - 1;
      assert.ok(imageBlocks >= 1, `the request carries the image: ${imageBlocks}`);
      const match = /Classification under \S+: ([a-z-]+) \((high|low) confidence/u.exec(reply);
      results.push({ id: item.id, expect: item.expect, reply, ...(match ? { label: match[1] } : {}), imageBlocks, ms: Date.now() - started });
    }
    const correct = results.filter((r) => r.label === r.expect).length;
    if (RECEIPT_DIR) {
      await mkdir(RECEIPT_DIR, { recursive: true });
      await writeFile(join(RECEIPT_DIR, "image-classify-real-model.json"), JSON.stringify({ gguf: GGUF!.split("/").at(-1), mmproj: MMPROJ!.split("/").at(-1), correct, total: results.length, results }, null, 2));
    }
    assert.ok(results.filter((r) => r.label !== undefined).length >= 2, `at least 2 cases produced a record (a failure is an explicit "Model request failed" reply): ${JSON.stringify(results)}`);
    assert.ok(correct >= 2, `the model labelled at least 2 of 3 flat colours correctly: ${correct}/3 ${JSON.stringify(results.map((r) => [r.expect, r.label]))}`);
  } finally {
    client.input.end();
    await agent?.catch(() => undefined);
    proxy.closeAllConnections();
    proxy.close();
    await home.cleanup();
    llama.kill("SIGTERM");
  }
});

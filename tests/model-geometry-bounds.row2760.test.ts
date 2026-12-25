import assert from "node:assert/strict";
import test from "node:test";
import { createModelGeometryService } from "../packages/services/src/model-geometry/modelGeometryService.ts";

const revision = "a".repeat(40);
const request = { repositoryId: "fixture/model", revision, files: [{ path: "part.gguf", size: 100 * 1024 ** 2 }] };
test("a large Range-ignoring response is cancelled before its payload is read", async () => {
  let reads = 0, cancelled = false;
  const fetcher = (async () => new Response(new ReadableStream({ pull(controller) { reads++; controller.enqueue(new Uint8Array(1024)); }, cancel() { cancelled = true; } }), { status: 200, headers: { "content-length": String(request.files[0]!.size) } })) as typeof fetch;
  assert.equal(await createModelGeometryService(fetcher).read(request), null);
  assert.ok(cancelled); assert.ok(reads <= 1);
});
test("range identity, body overflow and truncation refuse instead of publishing a geometry", async () => {
  for (const [contentRange, bytes] of [["bytes 1-8388608/104857600", 4], ["bytes 0-8388607/104857601", 4], ["bytes 0-8388607/104857600", 8 * 1024 ** 2 + 1], ["bytes 0-8388607/104857600", 10]] as const) {
    let cancelled = false;
    const fetcher = (async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(bytes)); if (bytes === 10) controller.close(); }, cancel() { cancelled = true; } }), { status: 206, headers: { "content-range": contentRange } })) as typeof fetch;
    assert.equal(await createModelGeometryService(fetcher).read(request), null);
    assert.ok(cancelled || bytes === 10);
  }
});
test("unsafe identities, duplicate shards and another source are refused before any request", async () => {
  let calls = 0;
  const service = createModelGeometryService((async () => { calls++; throw new Error("no request admitted"); }) as typeof fetch);
  for (const input of [{ ...request, revision: "main" }, { ...request, repositoryId: "../other" }, { ...request, files: [{ path: "../other.gguf", size: 10 }] }, { ...request, files: [request.files[0]!, request.files[0]!] }, { ...request, source: "modelscope" as const }]) assert.equal(await service.read(input), null);
  assert.equal(calls, 0);
});

test("valid bounded whole-file and partial prefixes yield the same exact tensor geometry", async () => {
  const parts: Buffer[] = [];
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); parts.push(b); };
  const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); parts.push(b); };
  const text = (s: string) => { const b = Buffer.from(s); u64(b.length); parts.push(b); };
  u32(0x46554747); u32(3); u64(2); u64(0);
  for (const [name, offset] of [["blk.0.ffn_gate_exps.weight", 0], ["blk.0.attn_q.weight", 100]] as const) { text(name); u32(1); u64(1); u32(0); u64(offset); }
  const header = Buffer.concat(parts), start = Math.ceil(header.length / 32) * 32;
  for (const fileSize of [start + 150, 100 * 1024 ** 2]) {
    const fetcher = (async (url, options) => {
      assert.equal(String(url), `https://huggingface.co/fixture/model/resolve/${revision}/part.gguf`);
      assert.equal(options?.credentials, "omit");
      const end = Math.min(fileSize, 8 * 1024 ** 2); const body = Buffer.alloc(end); header.copy(body);
      return new Response(body, { status: end === fileSize ? 200 : 206, headers: { "content-length": String(end), ...(end === fileSize ? {} : { "content-range": `bytes 0-${end - 1}/${fileSize}` }) } });
    }) as typeof fetch;
    const geometry = await createModelGeometryService(fetcher).read({ ...request, files: [{ path: "part.gguf", size: fileSize }] });
    assert.equal(geometry?.routedExpertBytes, 100);
    assert.equal(geometry?.denseBytes, fileSize - start - 100);
    assert.equal(geometry?.largestLayerExpertBytes, 100);
  }
});

test("explicit RPC request IDs cancel the Host-owned read and cannot cancel another reader", async () => {
  const { ProxyChannel } = await import("../packages/rpc/src/proxy-channel.ts");
  let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
  const fetcher = ((_url, options) => new Promise((_resolve, reject) => { started(); options!.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }); })) as typeof fetch;
  const service = createModelGeometryService(fetcher);
  const server = ProxyChannel.fromService(service);
  const remote = ProxyChannel.toService<typeof service>({ call: (method, args) => server.call(undefined, method, JSON.parse(JSON.stringify(args))), listen() { throw new Error("no event channel"); } });
  const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const read = remote.read({ ...request, requestId: id }); await ready;
  assert.equal(await remote.read({ ...request, requestId: id }), null);
  await remote.cancel("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
  await remote.cancel(id); assert.equal(await read, null);
  // Completion frees the ID; a subsequent cancelled request can reuse the now-vacant slot.
  const next = remote.read({ ...request, requestId: id }); await Promise.resolve(); await remote.cancel(id); assert.equal(await next, null);
});

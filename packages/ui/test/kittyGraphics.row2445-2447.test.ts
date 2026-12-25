// Kitty graphics protocol (specs/terminal-kitty-graphics.md, rows 2445 and 2447): the conformance fixture and the
// malicious-sequence fixture, against the pure protocol and store modules.
//   pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/kittyGraphics.row2445-2447.test.ts
import assert from "node:assert/strict";
import { deflateSync, inflateSync } from "node:zlib";
import test from "node:test";
import { KITTY_LIMITS, KittyGraphicsStore, type KittyCursorContext, type KittyGraphicsServices } from "../src/terminal/kitty/kittyGraphicsStore.ts";
import { KittyStreamSplitter, parseKittyCommand } from "../src/terminal/kitty/kittyGraphicsProtocol.ts";

const ESC = "\u001b";
const cursor = (row = 0, col = 0): KittyCursorContext => ({ row, col, cellWidth: 10, cellHeight: 20, bufferCols: 80 });
const fileReads: unknown[] = [];
const services: KittyGraphicsServices = {
  decodeBase64: (text) => (/^[A-Za-z0-9+/]*={0,2}$/u.test(text) ? new Uint8Array(Buffer.from(text, "base64")) : null),
  inflate: async (bytes, max) => {
    try {
      return new Uint8Array(inflateSync(bytes, { maxOutputLength: max }));
    } catch {
      return null;
    }
  },
  // A stand-in PNG: bytes 0-3 hold width and height (the real decoder is the browser's); enough to test limits.
  decodePng: async (bytes) => (bytes.length >= 4 && bytes[0] === 0x89 ? { width: bytes[1]!, height: bytes[2]!, rgba: new Uint8Array(bytes[1]! * bytes[2]! * 4).fill(255) } : null),
  readFile: async (request) => {
    fileReads.push(request);
    return request.path.startsWith("/tmp/ok") ? { ok: true, bytes: new Uint8Array(2 * 2 * 4).fill(7) } : { ok: false, error: "Only files in the temporary directory can be used." };
  },
};
const b64 = (bytes: Uint8Array | Buffer) => Buffer.from(bytes).toString("base64");
const rgba = (w: number, h: number, value: number) => new Uint8Array(w * h * 4).fill(value);
async function run(store: KittyGraphicsStore, body: string, at = cursor()) {
  const command = parseKittyCommand(body);
  assert.ok(command, `parses: ${body.slice(0, 40)}`);
  return store.handle(command!, at);
}

test("splitter: text passes, graphics are cut out, sequences split across chunks and other APC strings survive", () => {
  const splitter = new KittyStreamSplitter();
  const out = [...splitter.push(`a${ESC}_Gi=1,f=32`), ...splitter.push(`,s=1,v=1;AAAA${ESC}`), ...splitter.push(`\\b${ESC}_Xother${ESC}\\c`)];
  assert.deepEqual(out.map((s) => (s.kind === "text" ? `T:${s.text}` : s.kind === "graphics" ? `G:${s.body}` : "D")), ["T:a", "G:i=1,f=32,s=1,v=1;AAAA", `T:b${ESC}_`, `T:Xother${ESC}\\c`]);
});

test("splitter: an oversized or unterminated sequence is dropped with bounded memory and the stream recovers", () => {
  const splitter = new KittyStreamSplitter(1024);
  const first = splitter.push(`${ESC}_Gi=1;${"A".repeat(5000)}`);
  assert.ok(first.some((s) => s.kind === "dropped"));
  const second = splitter.push(`${"B".repeat(100_000)}${ESC}\\ok`);
  assert.deepEqual(second.filter((s) => s.kind === "text"), [{ kind: "text", text: "ok" }]);
  assert.ok((splitter as unknown as { pending: string }).pending.length <= 1);
});

test("control data: malformed keys, bad numbers and unknown actions are rejected", () => {
  for (const body of ["a=z", "i=abc", "f=7;", "ab=1", "i=99999999999;", "t=x"]) assert.equal(parseKittyCommand(body), null, body);
  const ok = parseKittyCommand("a=T,f=24,s=2,v=1,i=5,p=3,c=4,r=2,C=1,q=2,z=-3;AAAA");
  assert.equal(ok?.action, "T");
  assert.equal(ok?.cursorPolicy, 1);
  assert.equal(ok?.zIndex, -3);
});

test("conformance: transmit RGB and RGBA, replies, quiet modes, display and cursor advance", async () => {
  const store = new KittyGraphicsStore(services);
  const rgb = Buffer.from([255, 0, 0, 0, 255, 0]);
  const stored = await run(store, `a=t,f=24,s=2,v=1,i=7;${b64(rgb)}`);
  assert.deepEqual(stored.replies, [`${ESC}_Gi=7;OK${ESC}\\`]);
  assert.deepEqual([...store.images.get(7)!.frames[0]!.rgba.slice(0, 8)], [255, 0, 0, 255, 0, 255, 0, 255]);
  assert.deepEqual((await run(store, `a=t,f=24,s=2,v=1,i=8,q=1;${b64(rgb)}`)).replies, []);
  assert.equal((await run(store, `a=t,f=24,s=2,v=1,i=9,q=2;AAAA`)).replies.length, 0, "q=2 hides errors");
  assert.match((await run(store, `a=t,f=24,s=2,v=1,i=9;AAAA`)).replies[0]!, /EINVAL/u);
  assert.deepEqual((await run(store, `a=t,f=24,s=2,v=1;${b64(rgb)}`)).replies, [], "no id: no reply");
  const shown = await run(store, `a=p,i=7,p=1,c=3,r=2`, cursor(10, 4));
  assert.deepEqual(shown.advance, { cols: 3, rows: 2 });
  assert.equal([...store.placements.values()][0]!.row, 10);
  assert.equal((await run(store, `a=p,i=7,C=1`, cursor(11, 0))).advance, undefined, "C=1 keeps the cursor");
  assert.match((await run(store, `a=p,i=404`)).replies[0]!, /ENOENT/u);
  const direct = await run(store, `a=T,f=32,s=1,v=1,i=11;${b64(rgba(1, 1, 9))}`);
  assert.equal(direct.changed, true);
  assert.ok([...store.placements.values()].some((p) => p.imageId === 11));
});

test("conformance: chunked transmission, zlib, PNG and file media", async () => {
  const store = new KittyGraphicsStore(services);
  const data = b64(rgba(2, 2, 5));
  const half = Math.floor(data.length / 8) * 4;
  assert.deepEqual((await run(store, `a=t,f=32,s=2,v=2,i=1,m=1;${data.slice(0, half)}`)).replies, []);
  assert.deepEqual((await run(store, `m=1;${data.slice(half, half + 4)}`)).replies, []);
  assert.deepEqual((await run(store, `m=0;${data.slice(half + 4)}`)).replies, [`${ESC}_Gi=1;OK${ESC}\\`]);
  assert.equal(store.images.get(1)?.frames[0]?.rgba.length, 16);
  assert.deepEqual((await run(store, `a=t,f=32,s=2,v=2,i=2,o=z;${b64(deflateSync(rgba(2, 2, 3)))}`)).replies, [`${ESC}_Gi=2;OK${ESC}\\`]);
  assert.deepEqual((await run(store, `a=t,f=100,i=3;${b64(Buffer.from([0x89, 3, 2, 0]))}`)).replies, [`${ESC}_Gi=3;OK${ESC}\\`]);
  assert.equal(store.images.get(3)?.width, 3);
  assert.deepEqual((await run(store, `a=t,f=32,s=2,v=2,i=4,t=t;${b64(Buffer.from("/tmp/ok-tty-graphics-protocol"))}`)).replies, [`${ESC}_Gi=4;OK${ESC}\\`]);
  assert.deepEqual(fileReads.at(-1), { path: "/tmp/ok-tty-graphics-protocol", medium: "t", offset: 0, size: 0 });
});

test("conformance: delete variants free placements and, in capitals, image data", async () => {
  const store = new KittyGraphicsStore(services);
  for (const id of [1, 2, 3]) await run(store, `a=T,f=32,s=1,v=1,i=${id},q=2;${b64(rgba(1, 1, id))}`, cursor(id * 5, 0));
  await run(store, `a=d,d=i,i=1`);
  assert.equal([...store.placements.values()].some((p) => p.imageId === 1), false);
  assert.ok(store.images.has(1), "lowercase keeps the image data");
  await run(store, `a=d,d=I,i=2`);
  assert.equal(store.images.has(2), false);
  await run(store, `a=d,d=y,y=15`);
  assert.equal(store.placements.size, 0);
  await run(store, `a=T,f=32,s=1,v=1,i=4,q=2;${b64(rgba(1, 1, 4))}`);
  await run(store, `a=d,d=A`);
  assert.equal(store.placements.size, 0);
  assert.equal(store.images.has(4), false);
});

test("conformance: relative placement follows its parent, chains, cycles stop and a missing parent is refused", async () => {
  const store = new KittyGraphicsStore(services);
  await run(store, `a=T,f=32,s=1,v=1,i=1,p=1,q=2;${b64(rgba(1, 1, 1))}`, cursor(20, 10));
  await run(store, `a=T,f=32,s=1,v=1,i=2,p=1,P=1,Q=1,H=3,V=2,q=2;${b64(rgba(1, 1, 2))}`, cursor(0, 0));
  await run(store, `a=T,f=32,s=1,v=1,i=3,p=1,P=2,Q=1,H=-1,V=1,q=2;${b64(rgba(1, 1, 3))}`, cursor(0, 0));
  const byImage = (id: number) => [...store.placements.values()].find((p) => p.imageId === id)!;
  assert.deepEqual(store.resolvePosition(byImage(2)), { row: 22, col: 13 });
  assert.deepEqual(store.resolvePosition(byImage(3)), { row: 23, col: 12 });
  const miss = await run(store, `a=p,i=1,p=9,P=77,Q=1,i=1`);
  assert.match(miss.replies[0]!, /ENOPARENT/u);
  // A parent loop terminates.
  byImage(1).parent = { imageId: 3, placementId: 1, h: 0, v: 0 };
  assert.ok(Number.isFinite(store.resolvePosition(byImage(3)).row));
});

test("conformance: animation frames, composition, gaps, states and looping", async () => {
  const store = new KittyGraphicsStore(services);
  await run(store, `a=t,f=32,s=2,v=1,i=1,q=2;${b64(rgba(2, 1, 10))}`);
  assert.match((await run(store, `a=f,i=1,s=1,v=1,x=1,z=100;${b64(rgba(1, 1, 200))}`)).replies[0] ?? "OK", /OK|^$/u);
  const image = store.images.get(1)!;
  assert.equal(image.frames.length, 2);
  assert.equal(image.frames[1]!.gap, 100);
  assert.deepEqual([...image.frames[1]!.rgba.slice(4, 8)], [200, 200, 200, 200], "frame 2 draws at x=1 over a transparent base");
  await run(store, `a=f,i=1,c=1,s=1,v=1,x=0,X=1,z=50;${b64(rgba(1, 1, 99))}`);
  assert.equal(image.frames.length, 3);
  assert.deepEqual([...image.frames[2]!.rgba.slice(0, 4)], [99, 99, 99, 99], "overwrite mode on a copy of frame 1");
  assert.deepEqual([...image.frames[2]!.rgba.slice(4, 8)], [10, 10, 10, 10], "copied from base frame 1");
  await run(store, `a=c,i=1,r=2,c=1,x=1,y=0,w=1,h=1,X=0,Y=0,C=1`);
  assert.deepEqual([...image.frames[0]!.rgba.slice(0, 4)], [200, 200, 200, 200]);
  assert.equal(store.nextFrame(1), null, "stopped by default");
  await run(store, `a=a,i=1,s=3,v=3`);
  assert.deepEqual(store.nextFrame(1), { frame: 2, delayMs: 40 });
  store.advanceFrame(1, 2);
  assert.deepEqual(store.nextFrame(1), { frame: 3, delayMs: 100 });
  store.advanceFrame(1, 3);
  assert.deepEqual(store.nextFrame(1), { frame: 1, delayMs: 50 });
  await run(store, `a=a,i=1,s=1`);
  assert.equal(store.nextFrame(1), null);
  assert.match((await run(store, `a=f,i=1,s=1,v=1,x=5;${b64(rgba(1, 1, 1))}`)).replies[0] ?? "", /EINVAL/u);
  await run(store, `a=d,d=f,i=1`);
  assert.equal(store.images.get(1)!.frames.length, 1);
});

test("malicious: huge dimensions, negative and overflowing numbers, size lies and decompression bombs are refused without allocating", async () => {
  const store = new KittyGraphicsStore(services);
  const before = process.memoryUsage().arrayBuffers;
  for (const body of [
    `a=t,f=32,s=100000,v=100000,i=1;AAAA`,
    `a=t,f=32,s=4000,v=4001,i=1;AAAA`,
    `a=t,f=24,s=2147483647,v=2147483647,i=1;AAAA`,
    `a=t,f=32,s=0,v=0,i=1;AAAA`,
    `a=t,f=32,s=1,v=1,i=1;!!!notbase64`,
    `a=t,f=32,s=1,v=1,i=1,o=z;${b64(Buffer.from("not zlib"))}`,
    `a=t,f=32,s=1,v=1,i=1,t=s;AAAA`,
  ]) {
    const outcome = await run(store, body);
    assert.match(outcome.replies[0] ?? "", /_Gi=1;(ENOMEM|EINVAL|ENOTSUP)/u, body);
  }
  // A zip bomb: tiny input, 64 MiB of zeros out, claimed as a 1x1 image.
  const bomb = deflateSync(Buffer.alloc(64 * 1024 * 1024));
  assert.ok(bomb.length < 100_000);
  assert.match((await run(store, `a=t,f=32,s=1,v=1,i=1,o=z;${b64(bomb)}`)).replies[0]!, /EINVAL/u);
  assert.equal(store.images.size, 0);
  assert.ok(process.memoryUsage().arrayBuffers - before < 200 * 1024 * 1024, "nothing large stayed allocated");
});

test("malicious: files outside the temporary directory are refused by the store's reader, with the reason in the reply", async () => {
  fileReads.length = 0;
  const store = new KittyGraphicsStore(services);
  for (const [medium, path] of [["f", "/etc/passwd"], ["t", "/Users/someone/.ssh/id_rsa"], ["f", "../../etc/hosts"], ["t", "/tmp/../etc/hosts"]] as const) {
    const outcome = await run(store, `a=t,f=32,s=1,v=1,i=1,t=${medium};${b64(Buffer.from(path))}`);
    assert.match(outcome.replies[0]!, /EPERM/u, path);
  }
  assert.equal(store.images.size, 0);
  assert.match((await run(store, `a=t,f=32,s=1,v=1,i=1,t=f;${b64(Buffer.alloc(5000, 65))}`)).replies[0]!, /EINVAL/u, "an overlong path is refused before any read");
});

test("malicious: quotas evict old images, frames and placements are capped, chunk floods stop", async () => {
  const store = new KittyGraphicsStore(services);
  const piece = b64(rgba(2000, 2000, 1)); // 16 MB each
  for (let id = 1; id <= 30; id += 1) await run(store, `a=t,f=32,s=2000,v=2000,i=${id},q=2;${piece}`);
  assert.ok(store.totalBytes <= KITTY_LIMITS.maxTotalBytes, `total ${store.totalBytes}`);
  assert.ok(store.images.has(30) && !store.images.has(1), "the least recently used image went first");
  const flood = new KittyGraphicsStore(services);
  const chunk = "A".repeat(4096);
  await run(flood, `a=t,f=24,s=10,v=10,i=1,m=1;${chunk}`);
  let refused = "";
  for (let n = 0; n < 40_000 && !refused; n += 1) refused = (await run(flood, `m=1;${chunk}`)).replies.join("");
  assert.match(refused, /ENOMEM/u);
  const many = new KittyGraphicsStore(services);
  await run(many, `a=t,f=32,s=1,v=1,i=1,q=2;${b64(rgba(1, 1, 1))}`);
  for (let n = 0; n < KITTY_LIMITS.maxPlacements + 50; n += 1) await run(many, `a=p,i=1,q=2`, cursor(n, 0));
  assert.ok(many.placements.size <= KITTY_LIMITS.maxPlacements);
});

test("malicious: random and truncated sequences never throw or hang the splitter, parser or store", async () => {
  const store = new KittyGraphicsStore(services);
  const splitter = new KittyStreamSplitter(64 * 1024);
  let seed = 12345;
  const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const alphabet = `${ESC}_G\\;,=abcdefilmnopqrstvwxyzACDHIPQSTUVXYZ0123456789-+/ \n`;
  const started = Date.now();
  for (let n = 0; n < 3000; n += 1) {
    let text = "";
    for (let i = random() * 120; i > 0; i -= 1) text += alphabet[Math.floor(random() * alphabet.length)];
    for (const segment of splitter.push(text)) {
      if (segment.kind !== "graphics") continue;
      const command = parseKittyCommand(segment.body);
      if (command) await store.handle(command, cursor(n % 50, n % 80));
    }
  }
  assert.ok(Date.now() - started < 20_000, "the fuzz finished promptly");
});

test("Kitty file errors cannot end the reply early or inject bytes into the PTY (row 3476)", async () => {
  const store = new KittyGraphicsStore({
    ...services,
    readFile: async () => ({
      ok: false,
      error: "bad\x1b\\\x1b[31mfile\x1b]2;spoof\x07\r\n\x7f\u0085\u009b\u009c\u009d\u00e9",
    }),
  });
  const payload = b64(Buffer.from("/tmp/fixture.bin"));
  const reply = await run(store, "a=t,t=f,f=32,s=1,v=1,i=54,p=7;" + payload);
  assert.deepEqual(reply.replies, ["\x1b_Gi=54,p=7;EPERM:badfile\x1b\\"]);
  assert.deepEqual((await run(store, "a=t,t=f,f=32,s=1,v=1,i=54,q=2;" + payload)).replies, []);
});

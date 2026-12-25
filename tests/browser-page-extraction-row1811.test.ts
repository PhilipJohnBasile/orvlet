// Browser tool: every page image in one call and structured data through a read-only sandbox
// (specs/browser-pane-refresh-2026-10.md, row 1811). Run: pnpm exec tsx --test tests/browser-page-extraction-row1811.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import {
  PAGE_IMAGE_MAX_BYTES,
  handlePageImages,
  pageImagesScript,
  parsePageImageCandidates,
  sniffImageMimeType,
} from "../packages/desktop/src/main/browserView/browserPageImages.ts";
import {
  evaluateInSandbox,
  extractSnapshotScript,
  handleExtractData,
} from "../packages/desktop/src/main/browserView/browserPageExtraction.ts";
import type { ControlledView } from "../packages/desktop/src/main/browserView/browserCommandTypes.ts";
import { browserCommandSchema, browserCommandResultSchema } from "../packages/shared/src/browser-use/index.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const JPEG = Buffer.from("ffd8ffe000104a464946", "hex");
const PAGE = `<!doctype html><html lang="en"><head><title>Shop</title>
<meta property="og:image" content="/og.png"><meta name="description" content="A shop">
<link rel="icon" href="/favicon.ico">
<script type="application/ld+json">{"@type":"Product","name":"Mug","offers":{"price":"9.50"}}</script></head>
<body style="background-image:url('/bg.jpg')">
<h1>Mugs</h1><h2>Sale</h2>
<img src="/a.png" srcset="/a-1x.png 1x, /a-2x.png 2x" alt="A mug">
<picture><source srcset="/p-400.webp 400w, /p-800.webp 800w"><img src="/p.jpg" alt=""></picture>
<svg><image href="/logo.svg"></image></svg>
<a href="/cart">Cart</a>
<table><caption>Prices</caption><tr><th>Item</th><th>Price</th></tr><tr><td>Mug</td><td>9.50</td></tr><tr><td>Cup</td><td>7.00</td></tr></table>
<div class="card"><h3>Mug</h3></div><div class="card"><h3>Cup</h3></div>
</body></html>`;

function page() {
  const dom = new JSDOM(PAGE, { url: "https://shop.example/items", runScripts: "outside-only" });
  return { dom, run: (script: string): unknown => dom.window.eval(script) };
}

test("the image script lists every kind of image asset and the answer is validated", () => {
  const { run } = page();
  const found = parsePageImageCandidates(run(pageImagesScript(true)));
  const bySource = (source: string) => found.filter((item) => item.source === source).map((item) => item.url);
  assert.deepEqual(bySource("img"), ["https://shop.example/a.png", "https://shop.example/p.jpg"]);
  assert.ok(bySource("srcset").includes("https://shop.example/a-2x.png"), "the largest srcset candidate");
  assert.ok(bySource("srcset").includes("https://shop.example/p-800.webp"), "the largest picture source");
  assert.deepEqual(bySource("icon"), ["https://shop.example/favicon.ico"]);
  assert.deepEqual(bySource("meta"), ["https://shop.example/og.png"]);
  assert.deepEqual(bySource("svg"), ["https://shop.example/logo.svg"]);
  assert.deepEqual(bySource("background"), ["https://shop.example/bg.jpg"]);
  assert.ok(!parsePageImageCandidates(run(pageImagesScript(false))).some((item) => item.source === "background"));
  assert.deepEqual(parsePageImageCandidates([{ url: "x".repeat(5000), source: "img" }, { url: "https://a/b.png", source: "evil" }, null, 4, { url: "https://a/b.png", source: "img", width: -3, alt: 5 }]), [{ url: "https://a/b.png", source: "img" }]);
});

test("image types are read from the bytes", () => {
  assert.equal(sniffImageMimeType(PNG), "image/png");
  assert.equal(sniffImageMimeType(JPEG), "image/jpeg");
  assert.equal(sniffImageMimeType(Buffer.from("GIF89a....")), "image/gif");
  assert.equal(sniffImageMimeType(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")), "image/webp");
  assert.equal(sniffImageMimeType(Buffer.from('<?xml version="1.0"?><svg xmlns="x"/>')), "image/svg+xml");
  assert.equal(sniffImageMimeType(Buffer.from("<html>not an image</html>")), undefined);
});

interface Resource { status?: number; type?: string; body: Buffer; chunk?: number }

function fakeView(resources: Record<string, Resource>, candidates: unknown[], sent: string[] = []): ControlledView {
  const streams = new Map<string, { body: Buffer; offset: number; chunk: number }>();
  return {
    webContents: { executeJavaScript: async () => candidates } as unknown as ControlledView["webContents"],
    cdp: {
      send: async (method: string, params?: unknown) => {
        const p = (params ?? {}) as Record<string, any>;
        sent.push(method);
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1" } } };
        if (method === "Network.loadNetworkResource") {
          assert.equal(p.frameId, "frame-1");
          assert.equal(p.options.includeCredentials, true, "the page's cookies are sent");
          const resource = resources[p.url];
          if (!resource || (resource.status ?? 200) >= 400) return { resource: { success: false, httpStatusCode: resource?.status ?? 404 } };
          const stream = `s${streams.size}`;
          streams.set(stream, { body: resource.body, offset: 0, chunk: resource.chunk ?? 1 << 20 });
          return { resource: { success: true, httpStatusCode: 200, stream, headers: { "Content-Type": resource.type ?? "image/png" } } };
        }
        if (method === "IO.read") {
          const stream = streams.get(p.handle)!;
          const part = stream.body.subarray(stream.offset, stream.offset + stream.chunk);
          stream.offset += part.length;
          return { base64Encoded: true, data: part.toString("base64"), eof: stream.offset >= stream.body.length };
        }
        return {};
      },
    },
  };
}

const done = (partial: object) => ({ ...partial, elapsedMs: 1 }) as never;

test("every image is fetched through the page session, types are corrected and limits apply", async () => {
  const sent: string[] = [];
  const dataUrl = `data:image/png;base64,${PNG.toString("base64")}`;
  const resources: Record<string, Resource> = {
    "https://shop.example/a.png": { body: Buffer.concat([PNG, Buffer.alloc(2000)]), chunk: 700 },
    "https://shop.example/p.jpg": { body: JPEG, type: "application/octet-stream" },
    "https://shop.example/huge.png": { body: Buffer.alloc(PAGE_IMAGE_MAX_BYTES + 10, 1) },
    "https://shop.example/page.html": { body: Buffer.from("<html>login</html>"), type: "text/html" },
    "https://shop.example/gone.png": { body: PNG, status: 404 },
  };
  const candidates = [
    { url: "https://shop.example/a.png", source: "img", width: 400, height: 300, alt: "A mug" },
    { url: "https://shop.example/p.jpg", source: "img", width: 10, height: 10 },
    { url: "https://shop.example/huge.png", source: "background" },
    { url: "https://shop.example/page.html", source: "img" },
    { url: "https://shop.example/gone.png", source: "icon" },
    { url: dataUrl, source: "img", width: 64, height: 64 },
    { url: "ftp://shop.example/x.png", source: "img" },
    { url: "file:///etc/passwd", source: "img" },
  ];
  const result = await handlePageImages(fakeView(resources, candidates, sent), { method: "pageImages", minPixels: 32 }, done);
  assert.equal(result.ok, true);
  const out = result.pageImages!;
  assert.deepEqual(out.images.map((image) => [image.url, image.mimeType, image.bytes]), [
    ["https://shop.example/a.png", "image/png", 2016],
    ["data:", "image/png", PNG.length],
  ]);
  assert.equal(out.images[0]!.alt, "A mug");
  assert.deepEqual(Buffer.from(out.images[0]!.base64, "base64").subarray(0, 8), PNG.subarray(0, 8), "chunked reads are joined");
  const reasons = Object.fromEntries(out.skipped.map((item) => [item.url, item.reason]));
  assert.deepEqual(reasons, {
    "https://shop.example/p.jpg": "smaller_than_minPixels",
    "https://shop.example/huge.png": "too_large",
    "https://shop.example/page.html": "not_an_image",
    "https://shop.example/gone.png": "http_404",
    "ftp://shop.example/x.png": "unsupported_scheme",
    "file:///etc/passwd": "unsupported_scheme",
  });
  assert.equal(out.truncated, false);
  assert.ok(sent.filter((method) => method === "IO.close").length >= 2, "streams are closed");
  assert.ok(browserCommandResultSchema.safeParse(result).success, "the result matches the protocol schema");

  const limited = await handlePageImages(fakeView(resources, candidates), { method: "pageImages", maxImages: 1 }, done);
  assert.equal(limited.pageImages!.images.length, 1);
  assert.equal(limited.pageImages!.truncated, true);
});

test("data extraction runs in a sandbox that holds only a copy of the page data", () => {
  const { run } = page();
  const snapshot = String(run(extractSnapshotScript({ cards: ".card h3", broken: "[[" })));
  const read = (expression: string) => evaluateInSandbox(snapshot, expression);
  assert.deepEqual(read("data.tables[0].rows.slice(1).map(([name, price]) => ({ name, price: Number(price) }))"), { ok: true, value: [{ name: "Mug", price: 9.5 }, { name: "Cup", price: 7 }] });
  assert.deepEqual(read("(d) => d.selections.cards.map((card) => card.text)"), { ok: true, value: ["Mug", "Cup"] });
  assert.deepEqual(read("data.jsonLd[0].offers.price"), { ok: true, value: "9.50" });
  assert.deepEqual(read("[data.title, data.lang, data.meta.description, data.headings.map((h) => h.level)]"), { ok: true, value: ["Shop", "en", "A shop", [1, 2, 3, 3]] });
  assert.deepEqual(read("data.selections.broken"), { ok: true, value: { error: "invalid selector" } });
  assert.ok((read("data.links.length") as { value: number }).value >= 1);
  assert.deepEqual(read("data.text.includes('Mugs')"), { ok: true, value: true });
  // Nothing of the page, the app or Node is reachable.
  for (const probe of ["typeof document", "typeof window", "typeof process", "typeof require", "typeof fetch", "typeof setTimeout", "typeof console", "typeof globalThis.constructor.prototype.__proto__"]) {
    const result = read(probe) as { ok: boolean; value?: string };
    assert.ok(result.ok && result.value === "undefined" || probe.includes("__proto__"), `${probe} -> ${JSON.stringify(result)}`);
  }
  for (const escape of ["this.constructor.constructor('return process')()", "(function(){}).constructor('return process')()", "Function('return process')()", "eval('1+1')", "(0, eval)('process')", "import('node:fs')"]) {
    assert.equal(read(escape).ok, false, escape);
  }
  assert.deepEqual(read("(data.title = 'changed', data.title)"), { ok: true, value: "Shop" }, "the copy is frozen");
  assert.equal(read("while (true) {}").ok, false, "an endless loop is stopped");
  assert.match((read("Promise.resolve(1)") as { message: string }).message, /synchronously/u);
  assert.match((read("(() => { throw new Error('boom') })()") as { message: string }).message, /boom/u);
  assert.equal(read("1n").ok, false, "a BigInt cannot be serialized");
  assert.equal(read("'x'.repeat(2000000)").ok, false, "a huge result is refused");
  assert.deepEqual(read("undefined"), { ok: true, value: null });
  // The live page is untouched by extraction.
  assert.equal(page().dom.window.document.title, "Shop");
});

test("the extractData command reads the page once and returns only the sandbox result", async () => {
  const { run, dom } = page();
  const before = dom.window.document.documentElement.outerHTML;
  const scripts: string[] = [];
  const view = { webContents: { executeJavaScript: async (script: string) => { scripts.push(script); return run(script); } }, cdp: { send: async () => ({}) } } as unknown as ControlledView;
  const result = await handleExtractData(view, { method: "extractData", expression: "data.headings.map((h) => h.text)", selectors: { cards: ".card" } }, done);
  assert.deepEqual(result, { ok: true, value: ["Mugs", "Sale", "Mug", "Cup"], elapsedMs: 1 });
  assert.equal(scripts.length, 1);
  assert.equal(dom.window.document.documentElement.outerHTML, before, "the page is unchanged");
  const failed = await handleExtractData(view, { method: "extractData", expression: "document.title" }, done);
  assert.equal(failed.ok, false);
  assert.match(failed.error!.message, /^extractData: /u);
  const bad = await handleExtractData({ ...view, webContents: { executeJavaScript: async () => 5 } as never }, { method: "extractData", expression: "1" }, done);
  assert.equal(bad.ok, false);
});

test("the commands are part of the validated protocol", () => {
  assert.ok(browserCommandSchema.safeParse({ method: "pageImages", maxImages: 20, minPixels: 64, includeBackgrounds: false }).success);
  assert.ok(!browserCommandSchema.safeParse({ method: "pageImages", maxImages: 500 }).success);
  assert.ok(!browserCommandSchema.safeParse({ method: "pageImages", saveTo: "/etc" }).success, "the browser never writes files");
  assert.ok(browserCommandSchema.safeParse({ method: "extractData", expression: "data.title", selectors: { a: ".a" } }).success);
  assert.ok(!browserCommandSchema.safeParse({ method: "extractData", expression: "" }).success);
  assert.ok(!browserCommandSchema.safeParse({ method: "extractData", expression: "1", selectors: Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`s${index}`, "a"])) }).success);
});

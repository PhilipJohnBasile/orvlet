import assert from "node:assert/strict";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { gzip, deflate, brotliCompress } from "node:zlib";
import test, { type TestContext } from "node:test";
import { createLinkPreviewFetcher } from "../packages/desktop/src/main/linkPreview/linkPreviewFetcher.ts";
import type { LinkPreviewPolicy } from "../packages/shared/src/index.ts";
const compressors = {
  gzip: promisify(gzip),
  deflate: promisify(deflate),
  br: promisify(brotliCompress),
};
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function site(t: TestContext) {
  const started = deferred(),
    release = deferred();
  const server = createServer(async (request, response) => {
    const [path, encoding = "gzip"] = (request.url ?? "").slice(1).split("/");
    const compress = compressors[encoding as keyof typeof compressors] ?? compressors.gzip;
    let bytes = await compress(
      path === "image"
        ? PNG
        : Buffer.from(
            `<head><title>Compressed page</title><meta name="description" content="Safe decoded metadata"><meta property="og:image" content="/image/${encoding}"></head>${path === "bomb" ? "x".repeat(50_000) : ""}`,
          ),
    );
    if (path === "body-only")
      bytes = await compress(
        Buffer.from(
          '<html><head></head><body><meta property="og:title" content="Body spoof"><title>Body title</title><meta property="og:image" content="/image/gzip"></body></html>',
        ),
      );
    if (path === "bad") bytes = Buffer.from("not a compressed stream");
    if (path === "truncated") bytes = bytes.subarray(0, bytes.length - 8);
    response.writeHead(200, {
      "content-type": path === "image" ? "image/png" : "text/html",
      "content-encoding": path === "stacked" ? "gzip, br" : encoding,
      ...(path === "encoded-limit" ? { "content-length": String(bytes.length) } : {}),
    });
    if (path === "held") {
      response.write(bytes.subarray(0, 10));
      started.resolve();
      await release.promise;
      response.end(bytes.subarray(10));
    } else response.end(bytes);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    release.resolve();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as { port: number }).port;
  let policy: LinkPreviewPolicy = { mode: "all", allowedDomains: [] };
  const make = (extra: Partial<Parameters<typeof createLinkPreviewFetcher>[0]> = {}) =>
    createLinkPreviewFetcher({
      getPolicy: () => policy,
      resolve: async () => ({ address: "127.0.0.1", family: 4 }),
      isAddressAllowed: (address) => address === "127.0.0.1",
      ...extra,
    });
  return {
    make,
    url: (path: string) => `http://public.example:${port}/${path}`,
    started,
    release,
    off() {
      policy = { mode: "off", allowedDomains: [] };
    },
  };
}
test("gzip, deflate and br HTML and PNG decode through the same bounded Main path", async (t) => {
  const target = await site(t);
  for (const encoding of Object.keys(compressors)) {
    const result = await target.make().fetch(target.url(`page/${encoding}`));
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.card.title, "Compressed page");
    assert.equal(result.card.description, "Safe decoded metadata");
    assert.equal(result.card.image, `data:image/png;base64,${PNG.toString("base64")}`);
  }
});
test("malformed, truncated and stacked encodings never produce a card", async (t) => {
  const target = await site(t);
  for (const path of [
    "bad/gzip",
    "bad/deflate",
    "bad/br",
    "truncated/gzip",
    "truncated/deflate",
    "truncated/br",
    "stacked/gzip",
  ])
    assert.deepEqual(
      await target.make().fetch(target.url(path)),
      { ok: false, reason: "network" },
      path,
    );
});
test("both compressed and expanded limits reject, even after a valid metadata prefix", async (t) => {
  const target = await site(t);
  for (const encoding of Object.keys(compressors)) {
    assert.deepEqual(
      await target.make({ maxHtmlBytes: 512 }).fetch(target.url(`bomb/${encoding}`)),
      { ok: false, reason: "tooLarge" },
    );
    assert.deepEqual(
      await target.make({ maxHtmlBytes: 16 }).fetch(target.url(`encoded-limit/${encoding}`)),
      { ok: false, reason: "tooLarge" },
    );
  }
  const image = await target.make({ maxImageBytes: 32 }).fetch(target.url("page/gzip"));
  assert.ok(image.ok);
  assert.equal(
    image.card.image,
    undefined,
    "oversized image is omitted while valid page metadata survives",
  );
});
test("compressed response timeout and policy abort terminate before a late decoder result", async (t) => {
  const target = await site(t);
  assert.deepEqual(await target.make({ timeoutMs: 25 }).fetch(target.url("held/gzip")), {
    ok: false,
    reason: "timeout",
  });
  const second = await site(t);
  const owner = second.make(),
    pending = owner.fetch(second.url("held/br"));
  await second.started.promise;
  second.off();
  owner.clearCache();
  second.release.resolve();
  assert.deepEqual(await pending, { ok: false, reason: "off" });
});

test("compressed full-document decoding never admits metadata or title from body content", async (t) => {
  const target = await site(t);
  for (const encoding of Object.keys(compressors))
    assert.deepEqual(await target.make().fetch(target.url(`body-only/${encoding}`)), {
      ok: false,
      reason: "empty",
    });
});

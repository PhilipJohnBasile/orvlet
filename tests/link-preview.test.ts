// Run with: pnpm exec tsx --test tests/link-preview.test.ts
// specs/link-previews.md: a fake site on 127.0.0.1 (reached through a test-only address override),
// extraction, the image as a data URL, no cookies or referrer, the policy, redirects, private
// addresses, size and time limits, image type checks, the cache and URL extraction.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import {
  checkLinkPreviewUrl,
  extractLinkPreviewUrls,
  linkPreviewDomainListSchema,
  normalizeLinkPreviewDomain,
  type LinkPreviewPolicy,
} from "../packages/shared/src/index.ts";
import {
  createLinkPreviewFetcher,
  decodeHtmlEntities,
  parsePreviewMetadata,
  sniffPreviewImage,
} from "../packages/desktop/src/main/linkPreview/linkPreviewFetcher.ts";
import { isPublicUnicastAddress } from "../packages/desktop/src/main/linkPreview/linkPreviewAddress.ts";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest-of-png")]);

const PAGE = `<!doctype html><html><head>
<title>Fallback title</title>
<meta property="og:title" content="Fake &amp; Friendly Site">
<meta name="description" content="Plain description">
<meta property="og:description" content="  A page   about &quot;previews&quot; &#8212; nothing more.  ">
<meta property="og:site_name" content="Fake Site">
<meta property="og:image" content="/image.png">
<script>window.shouldNeverRun = true</script>
</head><body>body text</body></html>`;

let server: Server;
let port = 0;
const requests: Array<{ path: string; headers: IncomingHttpHeaders }> = [];

before(async () => {
  server = createServer((request, response) => {
    requests.push({ path: request.url ?? "", headers: request.headers });
    const path = request.url ?? "/";
    const html = (body: string) => {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": "tracker=1" });
      response.end(body);
    };
    if (path === "/page") return html(PAGE);
    if (path === "/image.png") {
      response.writeHead(200, { "Content-Type": "image/png" });
      return response.end(PNG);
    }
    if (path === "/svg-page") return html(`<head><title>SVG</title><meta property="og:image" content="/image.svg"></head>`);
    if (path === "/image.svg") {
      response.writeHead(200, { "Content-Type": "image/svg+xml" });
      return response.end(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
    }
    if (path === "/liar-page") return html(`<head><title>Liar</title><meta property="og:image" content="/liar.png"></head>`);
    if (path === "/liar.png") {
      response.writeHead(200, { "Content-Type": "image/png" });
      return response.end("<html>not an image</html>");
    }
    if (path === "/big-image-page") return html(`<head><title>Big</title><meta property="og:image" content="/big.png"></head>`);
    if (path === "/big.png") {
      response.writeHead(200, { "Content-Type": "image/png" });
      return response.end(Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]));
    }
    if (path === "/redirect-away") {
      response.writeHead(302, { Location: `http://evil.other.com:${port}/page` });
      return response.end();
    }
    if (path === "/redirect-ok") {
      response.writeHead(301, { Location: "/page" });
      return response.end();
    }
    if (path.startsWith("/loop")) {
      response.writeHead(302, { Location: `/loop${path.length}` });
      return response.end();
    }
    if (path === "/slow") {
      const slow = setTimeout(() => html(PAGE), 1_500);
      request.socket.once("close", () => clearTimeout(slow));
      return;
    }
    if (path === "/json") {
      response.writeHead(200, { "Content-Type": "application/json" });
      return response.end("{}");
    }
    if (path === "/empty") return html("<head></head><body>no metadata</body>");
    if (path === "/huge") {
      response.writeHead(200, { "Content-Type": "text/html" });
      return response.end(`<head><title>Huge</title>${"x".repeat(700 * 1024)}</head>`);
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Every name resolves to the fake site; only 127.0.0.1 may be contacted (test-only override). */
function fetcher(policy: LinkPreviewPolicy, extra: Partial<Parameters<typeof createLinkPreviewFetcher>[0]> = {}) {
  let current = policy;
  const instance = createLinkPreviewFetcher({
    getPolicy: () => current,
    resolve: async () => ({ address: "127.0.0.1", family: 4 }),
    isAddressAllowed: (address) => address === "127.0.0.1",
    ...extra,
  });
  return { instance, setPolicy: (next: LinkPreviewPolicy) => void (current = next) };
}

const ALL: LinkPreviewPolicy = { mode: "all", allowedDomains: [] };
const url = (host: string, path: string) => `http://${host}:${port}${path}`;

test("metadata parsing reads only head fields and decodes entities", () => {
  const parsed = parsePreviewMetadata(PAGE);
  assert.deepEqual(parsed, {
    title: "Fake & Friendly Site",
    description: 'A page about "previews" — nothing more.',
    siteName: "Fake Site",
    image: "/image.png",
  });
  assert.equal(parsePreviewMetadata("<title>Only &lt;title&gt;</title>").title, "Only <title>");
  assert.equal(decodeHtmlEntities("&#x41;&#66;&unknown;"), "AB&unknown;");
});

test("a preview has title, description and the image as a data URL; no cookies or referrer are sent", async () => {
  requests.length = 0;
  const { instance } = fetcher(ALL);
  const result = await instance.fetch(url("docs.example.com", "/page"));
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.equal(result.card.title, "Fake & Friendly Site");
  assert.equal(result.card.host, "docs.example.com");
  assert.equal(result.card.image, `data:image/png;base64,${PNG.toString("base64")}`);
  assert.deepEqual(requests.map((entry) => entry.path), ["/page", "/image.png"]);
  for (const { headers } of requests) {
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.referer, undefined);
    assert.equal(headers.authorization, undefined);
    assert.equal(headers["user-agent"], "Orvlet link preview");
  }
  // The cookie the site set is never sent back.
  await instance.fetch(url("docs.example.com", "/redirect-ok"));
  assert.equal(requests.at(-1)?.headers.cookie, undefined);
});

test("policy: off fetches nothing, allowed domains include subdomains, every redirect is checked", async () => {
  requests.length = 0;
  const off = fetcher({ mode: "off", allowedDomains: [] });
  assert.deepEqual(await off.instance.fetch(url("docs.example.com", "/page")), { ok: false, reason: "off" });
  const allowed = fetcher({ mode: "allowedDomains", allowedDomains: ["example.com"] });
  assert.deepEqual(await allowed.instance.fetch(url("other.com", "/page")), { ok: false, reason: "notAllowed" });
  assert.deepEqual(await allowed.instance.fetch(url("notexample.com", "/page")), { ok: false, reason: "notAllowed" });
  assert.equal(requests.length, 0);
  assert.equal((await allowed.instance.fetch(url("docs.example.com", "/page"))).ok, true);
  requests.length = 0;
  assert.deepEqual(await allowed.instance.fetch(url("example.com", "/redirect-away")), { ok: false, reason: "notAllowed" });
  assert.deepEqual(requests.map((entry) => entry.path), ["/redirect-away"]);
  assert.deepEqual(await fetcher(ALL).instance.fetch(url("a.example.com", "/loop")), { ok: false, reason: "tooManyRedirects" });
  // Credentials in the URL and other schemes are refused.
  assert.deepEqual(checkLinkPreviewUrl("http://user:pw@example.com/", ALL), { ok: false, reason: "invalid" });
  assert.deepEqual(checkLinkPreviewUrl("file:///etc/passwd", ALL), { ok: false, reason: "invalid" });
  assert.deepEqual(checkLinkPreviewUrl("javascript:alert(1)", ALL), { ok: false, reason: "invalid" });
});

test("local and private addresses are refused without the test override", async () => {
  requests.length = 0;
  const real = createLinkPreviewFetcher({ getPolicy: () => ALL });
  assert.deepEqual(await real.fetch(url("127.0.0.1", "/page")), { ok: false, reason: "blockedAddress" });
  const resolvedPrivate = createLinkPreviewFetcher({
    getPolicy: () => ALL,
    resolve: async () => ({ address: "192.168.1.10", family: 4 }),
  });
  assert.deepEqual(await resolvedPrivate.fetch("http://router.example.com/"), { ok: false, reason: "blockedAddress" });
  assert.equal(requests.length, 0);
  for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.1", "169.254.169.254", "100.100.1.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "ff02::1"]) {
    assert.equal(isPublicUnicastAddress(address), false, address);
  }
  for (const address of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isPublicUnicastAddress(address), true, address);
  }
});

test("limits: time, page size, non-HTML, empty pages and images", async () => {
  const { instance } = fetcher(ALL, { timeoutMs: 300 });
  assert.deepEqual(await instance.fetch(url("a.example.com", "/slow")), { ok: false, reason: "timeout" });
  assert.deepEqual(await instance.fetch(url("a.example.com", "/json")), { ok: false, reason: "notHtml" });
  assert.deepEqual(await instance.fetch(url("a.example.com", "/empty")), { ok: false, reason: "empty" });
  // A page larger than the limit is read only up to the limit (its title comes first).
  const huge = await instance.fetch(url("a.example.com", "/huge"));
  assert.ok(huge.ok && huge.card.title === "Huge");
  const svg = await instance.fetch(url("a.example.com", "/svg-page"));
  assert.ok(svg.ok && svg.card.image === undefined, "SVG images are never loaded");
  const liar = await instance.fetch(url("a.example.com", "/liar-page"));
  assert.ok(liar.ok && liar.card.image === undefined, "an image whose bytes do not match its type is dropped");
  const big = await instance.fetch(url("a.example.com", "/big-image-page"));
  assert.ok(big.ok && big.card.image === undefined, "an image over 1 MiB is dropped");
  assert.equal(sniffPreviewImage("image/png", PNG), "image/png");
  assert.equal(sniffPreviewImage("image/jpeg", PNG), null);
  assert.equal(sniffPreviewImage("image/svg+xml", Buffer.from("<svg")), null);
});

test("results are cached; turning previews off makes later fetches refuse", async () => {
  const { instance, setPolicy } = fetcher(ALL);
  requests.length = 0;
  await instance.fetch(url("cache.example.com", "/page"));
  const count = requests.length;
  const again = await instance.fetch(url("cache.example.com", "/page"));
  assert.equal(again.ok, true);
  assert.equal(requests.length, count, "the second fetch came from the cache");
  // Concurrent fetches of one URL share one request.
  requests.length = 0;
  await Promise.all([instance.fetch(url("same.example.com", "/page")), instance.fetch(url("same.example.com", "/page"))]);
  assert.equal(requests.filter((entry) => entry.path === "/page").length, 1);
  setPolicy({ mode: "off", allowedDomains: [] });
  assert.deepEqual(await instance.fetch(url("cache.example.com", "/page")), { ok: false, reason: "off" });
});

test("URL extraction: links and bare URLs outside code, distinct, at most 3", () => {
  const markdown = [
    "See [the docs](https://docs.example.com/guide \"Guide\") and https://example.org/a.",
    "```sh",
    "curl https://in-code.example.com/secret",
    "```",
    "Inline `https://inline-code.example.com` is skipped.",
    "Again https://example.org/a, then (https://third.example.net/x) and https://fourth.example.com/.",
  ].join("\n");
  assert.deepEqual(extractLinkPreviewUrls(markdown), [
    "https://docs.example.com/guide",
    "https://example.org/a",
    "https://third.example.net/x",
  ]);
  assert.deepEqual(extractLinkPreviewUrls("ftp://x.example.com http://ok.example.com/#frag"), ["http://ok.example.com/"]);
});

test("allowed domains are normalized and invalid entries dropped", () => {
  assert.equal(normalizeLinkPreviewDomain("*.GitHub.com"), "github.com");
  assert.equal(normalizeLinkPreviewDomain(".example.com."), "example.com");
  assert.equal(normalizeLinkPreviewDomain("https://example.com"), null);
  assert.equal(normalizeLinkPreviewDomain("com"), null);
  assert.deepEqual(linkPreviewDomainListSchema.parse(["Example.com", "example.com", "bad domain", "docs.rs"]), [
    "example.com",
    "docs.rs",
  ]);
});

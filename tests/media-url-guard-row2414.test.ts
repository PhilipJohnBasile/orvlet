// Run with: pnpm exec tsx --test tests/media-url-guard-row2414.test.ts
// specs/media-url-fetch-guard.md (row 2414): redirects validated per hop; private, CGNAT, zero-network refused.
import assert from "node:assert/strict";
import test from "node:test";
import { checkMediaUrl, fetchMediaUrlGuarded } from "../packages/desktop/src/main/mediaFetch/mediaUrlGuard.ts";

const dns: Record<string, string[]> = {
  "cdn.example.com": ["93.184.216.34"],
  "evil.example.com": ["10.0.0.5"],
  "mixed.example.com": ["93.184.216.34", "192.168.1.1"],
};
const resolve = async (host: string) => {
  const found = dns[host];
  if (!found) throw new Error("ENOTFOUND");
  return found;
};

test("literal and resolved private, CGNAT and zero-network addresses are refused", async () => {
  for (const url of ["http://127.0.0.1/a.png", "http://10.1.1.1/a.png", "http://100.64.0.1/a.mp3", "http://0.0.0.0/v.mp4", "http://169.254.169.254/", "http://[::1]/a", "http://[fd00::1]/a", "http://evil.example.com/a.png", "http://mixed.example.com/a.png"]) {
    assert.deepEqual(await checkMediaUrl(url, resolve), { ok: false, reason: "blockedAddress" }, url);
  }
  assert.equal((await checkMediaUrl("https://cdn.example.com/a.png", resolve)).ok, true);
  assert.deepEqual(await checkMediaUrl("ftp://cdn.example.com/a", resolve), { ok: false, reason: "invalid" });
  assert.deepEqual(await checkMediaUrl("http://u:p@cdn.example.com/a", resolve), { ok: false, reason: "invalid" });
  assert.deepEqual(await checkMediaUrl("http://nope.example.com/a", resolve), { ok: false, reason: "unresolved" });
});

test("a redirect to a private address is refused on that hop and never requested", async () => {
  const requested: string[] = [];
  const result = await fetchMediaUrlGuarded("https://cdn.example.com/a.png", {
    resolve,
    fetchHop: async (url) => {
      requested.push(url.toString());
      return new Response(null, { status: 302, headers: { location: "http://evil.example.com/x.png" } });
    },
  });
  assert.deepEqual(result, { ok: false, reason: "blockedAddress" });
  assert.deepEqual(requested, ["https://cdn.example.com/a.png"]);
});

test("public redirects are followed, relative locations resolve, loops are capped", async () => {
  let n = 0;
  const ok = await fetchMediaUrlGuarded("https://cdn.example.com/a", {
    resolve,
    fetchHop: async () => (n++ === 0 ? new Response(null, { status: 301, headers: { location: "/b.png" } }) : new Response("img")),
  });
  assert.ok(ok.ok && ok.finalUrl.pathname === "/b.png");
  const loop = await fetchMediaUrlGuarded("https://cdn.example.com/a", {
    resolve,
    fetchHop: async () => new Response(null, { status: 302, headers: { location: "/a" } }),
  });
  assert.deepEqual(loop, { ok: false, reason: "tooManyRedirects" });
});

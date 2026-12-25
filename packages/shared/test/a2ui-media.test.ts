// A2UI media source classification (specs/a2ui-surfaces.md, "Media and consented remote images"). No network.
// Run with: pnpm exec tsx --test packages/shared/test/a2ui-media.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { classifyA2uiImageUrl, classifyA2uiMediaUrl, normalizeA2uiHost, readA2uiHosts, withA2uiHost } from "../src/a2ui/index.js";

test("remote images must be https, credential-free and on a public name", () => {
  assert.deepEqual(classifyA2uiImageUrl("https://Images.Example.com/a.png?x=1"), { kind: "remote", url: "https://images.example.com/a.png?x=1", host: "images.example.com" });
  assert.equal(classifyA2uiImageUrl("data:image/png;base64,iVBORw0KGgo=").kind, "data");
  for (const url of [
    "http://images.example.com/a.png",
    "https://user:pw@images.example.com/a.png",
    "https://127.0.0.1/a.png",
    "https://[::1]/a.png",
    "https://10.0.0.5/a.png",
    "https://localhost/a.png",
    "https://printer.local/a.png",
    "https://intranet/a.png",
    "ftp://images.example.com/a.png",
    "//images.example.com/a.png",
    "javascript:alert(1)",
    "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    "",
    `https://example.com/${"a".repeat(2_000)}`,
  ])
    assert.equal(classifyA2uiImageUrl(url).kind, "refused", url.slice(0, 60));
  const local = classifyA2uiImageUrl("https://printer.local/a.png");
  assert.equal(local.kind === "refused" ? local.host : "", "printer.local");
});

test("hosts normalize and the stored list stays valid and bounded", () => {
  assert.equal(normalizeA2uiHost("CDN.Example.COM."), "cdn.example.com");
  assert.equal(normalizeA2uiHost("1.2.3.4"), null);
  assert.equal(normalizeA2uiHost("bad host.com"), null);
  assert.deepEqual(withA2uiHost(["a.example.com"], "B.example.com"), ["a.example.com", "b.example.com"]);
  assert.deepEqual(withA2uiHost(["a.example.com"], "a.example.com"), ["a.example.com"]);
  assert.deepEqual(withA2uiHost(["a.example.com"], "10.0.0.1"), ["a.example.com"]);
  assert.deepEqual(readA2uiHosts(["x.example.com", 5, "127.0.0.1", "X.example.com", "y.example.com"]), ["x.example.com", "y.example.com"]);
  assert.deepEqual(readA2uiHosts("nope"), []);
  const many = Array.from({ length: 80 }, (_, i) => `h${i}.example.com`);
  assert.equal(readA2uiHosts(many).length, 50);
  assert.equal(withA2uiHost(many.slice(0, 50), "new.example.com").length, 50);
});

test("video and audio: data of the right kind or a project file; never remote", () => {
  assert.deepEqual(classifyA2uiMediaUrl("data:video/mp4;base64,AAAA", "video"), { kind: "data", url: "data:video/mp4;base64,AAAA", mediaType: "video/mp4" });
  assert.equal(classifyA2uiMediaUrl("data:audio/mpeg;base64,AAAA", "audio").kind, "data");
  assert.equal(classifyA2uiMediaUrl("data:audio/mpeg;base64,AAAA", "video").kind, "refused");
  assert.equal(classifyA2uiMediaUrl("data:text/html;base64,AAAA", "video").kind, "refused");
  assert.deepEqual(classifyA2uiMediaUrl("media/clip.mp4", "video"), { kind: "project", path: "media/clip.mp4", mediaType: "video/mp4" });
  assert.equal(classifyA2uiMediaUrl("/abs/song.MP3", "audio").kind, "project");
  for (const [url, kind] of [
    ["https://example.com/clip.mp4", "video"],
    ["http://example.com/clip.mp4", "video"],
    ["file:///etc/clip.mp4", "video"],
    ["//example.com/clip.mp4", "video"],
    ["media/clip.txt", "video"],
    ["media/song.mp3", "video"],
    ["", "audio"],
  ] as const)
    assert.equal(classifyA2uiMediaUrl(url, kind).kind, "refused", url);
  assert.equal(classifyA2uiMediaUrl(`data:video/mp4;base64,${"A".repeat(700_001)}`, "video").kind, "refused");
});

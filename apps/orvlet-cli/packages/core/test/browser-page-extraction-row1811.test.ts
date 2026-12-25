// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/browser-page-extraction-row1811.test.ts
// Row 1811 (specs/browser-pane-refresh-2026-10.md): `tab.pageImages()` saves or returns every page image,
// `tab.extractData()` sends a read-only extraction, and both are part of the documented browser API.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BrowserCommand, BrowserCommandResult } from "@orvlet/contracts/browser-control";
import { Tab } from "../src/browser-client/facade.ts";
import { pageImageFileName, savePageImages } from "../src/browser-client/page-extraction.ts";
import { loadBrowserApiManifest } from "../src/browser-client/manifest.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const image = (url: string, mimeType = "image/png") => ({ url, source: "img" as const, mimeType, bytes: PNG.length, base64: PNG.toString("base64"), width: 20, height: 10, alt: "x" });

function tabWith(handler: (command: BrowserCommand) => BrowserCommandResult) {
  const commands: BrowserCommand[] = [];
  const tab = new Tab(async (command) => { commands.push(command); return handler(command); });
  return { tab, commands };
}

test("pageImages sends one command and returns the bytes; saveTo writes the files under the project folder", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "orvlet-page-images-"));
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    const result: BrowserCommandResult = {
      ok: true,
      elapsedMs: 1,
      pageImages: { images: [image("https://shop.example/img/a.png"), image("https://shop.example/img/a.png?v=2", "image/webp"), image("data:")], skipped: [{ url: "https://x/y.png", reason: "http_404" }], truncated: true },
    };
    const { tab, commands } = tabWith(() => result);
    const bytes = await tab.pageImages({ maxImages: 10, minPixels: 16 });
    assert.deepEqual(commands, [{ method: "pageImages", maxImages: 10, minPixels: 16 }]);
    assert.equal(bytes.images.length, 3);
    assert.deepEqual(Buffer.from(bytes.images[0]!.data!), PNG);
    assert.equal("base64" in bytes.images[0]!, false);
    assert.deepEqual(bytes.skipped, [{ url: "https://x/y.png", reason: "http_404" }]);
    assert.equal(bytes.truncated, true);

    const saved = await tab.pageImages({ saveTo: "assets/shop" });
    assert.deepEqual(saved.images.map((entry) => entry.path), ["assets/shop/001-a.png", "assets/shop/002-a.webp", "assets/shop/003-image.png"]);
    assert.equal(saved.images.every((entry) => entry.data === undefined), true);
    assert.deepEqual(await readFile(join(cwd, "assets/shop/001-a.png")), PNG);
    assert.deepEqual((await readdir(join(cwd, "assets/shop"))).sort(), ["001-a.png", "002-a.webp", "003-image.png"]);

    await assert.rejects(tab.pageImages({ saveTo: "../outside" }), /inside the working directory/u);
    await assert.rejects(tab.pageImages({ saveTo: "/tmp/elsewhere" }), /inside the working directory/u);
    const outside = await mkdtemp(join(tmpdir(), "orvlet-page-images-out-"));
    await mkdir(join(cwd, "links"));
    await symlink(outside, join(cwd, "links", "escape"));
    await assert.rejects(tab.pageImages({ saveTo: "links/escape" }), /inside the working directory/u);
    assert.deepEqual(await readdir(outside), [], "nothing is written through a symbolic link");
    await rm(outside, { recursive: true, force: true });
    await assert.rejects(tab.pageImages({ maxImages: 0 }), TypeError);
    await assert.rejects(tab.pageImages({ maxImages: 101 }), TypeError);
    await assert.rejects(tab.pageImages({ saveTo: "  " }), TypeError);
    await assert.rejects(tab.pageImages({ includeBackgrounds: "yes" as never }), TypeError);
  } finally {
    process.chdir(previous);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a failed pageImages command throws the browser error", async () => {
  const { tab } = tabWith(() => ({ ok: false, error: { code: "execution_error", message: "page images: gone" }, elapsedMs: 1 }));
  await assert.rejects(tab.pageImages(), /page images: gone/u);
});

test("file names are safe and ordered", () => {
  assert.equal(pageImageFileName(0, { url: "https://a.example/x/Hero Image (1).JPG?x=1", mimeType: "image/jpeg" }), "001-Hero-Image-1.jpg");
  assert.equal(pageImageFileName(11, { url: "https://a.example/", mimeType: "image/svg+xml" }), "012-image.svg");
  assert.equal(pageImageFileName(2, { url: "not a url", mimeType: "application/x-weird" }), "003-image.img");
  assert.equal(pageImageFileName(0, { url: "https://a.example/../../etc/passwd", mimeType: "image/png" }).includes("/"), false);
  void savePageImages;
});

test("extractData sends the expression, optional selectors, and returns only the value", async () => {
  const { tab, commands } = tabWith((command) => ({ ok: true, elapsedMs: 1, value: command.method === "extractData" ? ["a", "b"] : null }));
  assert.deepEqual(await tab.extractData("data.links.map((l) => l.text)"), ["a", "b"]);
  assert.deepEqual(await tab.extractData((data) => data.title, { selectors: { cards: ".card" } }), ["a", "b"]);
  assert.deepEqual(commands[0], { method: "extractData", expression: "data.links.map((l) => l.text)" });
  assert.equal(commands[1]!.method === "extractData" && commands[1]!.expression.includes("data.title"), true);
  assert.deepEqual(commands[1]!.method === "extractData" && commands[1]!.selectors, { cards: ".card" });
  await assert.rejects(tab.extractData("  "), TypeError);
  await assert.rejects(tab.extractData(5 as never), TypeError);
  await assert.rejects(tab.extractData("x".repeat(20_001)), TypeError);
  await assert.rejects(tab.extractData("1", { selectors: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`s${i}`, "a"])) }), TypeError);
});

test("both methods are in the documented API of the built-in browser, not of the extension or CDP backends", () => {
  const docs = join(import.meta.dirname, "../../browser-use-plugin/docs");
  for (const manifest of [loadBrowserApiManifest(), loadBrowserApiManifest(docs)]) {
    const members = manifest.objects.Tab?.members ?? [];
    for (const name of ["pageImages", "extractData"]) {
      const member = members.find((entry) => entry.name === name);
      assert.ok(member, name);
      assert.equal(member.command, name);
      assert.deepEqual(member.unsupportedByDefaultIn, ["extension", "cdp"]);
    }
  }
});

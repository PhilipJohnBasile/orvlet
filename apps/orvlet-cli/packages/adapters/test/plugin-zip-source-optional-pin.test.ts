// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/plugin-zip-source-optional-pin.test.ts
// specs/plugin-sources.md, "Zip archive sources" (row 1889): a plugin source can be a zip archive
// fetched over HTTPS (loopback http in tests), optionally pinned to a SHA-256 that must match before
// anything is extracted.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { describePluginEntrySource } from "../src/plugins/marketplace-preview.ts";
import { resolvePluginSourceRoot } from "../src/plugins/marketplace-sources.ts";
import { validateZipDownloadUrl } from "../src/plugins/zip-validation.ts";

async function serveZip(t: test.TestContext): Promise<{ url: string; sha256: string; requests: () => number }> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-zip-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, "demo");
  await mkdir(join(pkg, ".claude-plugin"), { recursive: true });
  await writeFile(join(pkg, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo", version: "1.2.3" }));
  await writeFile(join(pkg, "README.md"), "demo plugin\n");
  const zipPath = join(root, "demo.zip");
  execFileSync("zip", ["-qr", zipPath, "."], { cwd: pkg });
  const bytes = await readFile(zipPath);
  let count = 0;
  const server = createServer((_request, response) => {
    count += 1;
    response.writeHead(200, { "content-type": "application/zip" });
    response.end(bytes);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}/demo.zip`,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    requests: () => count,
  };
}

const entry = (source: Record<string, unknown>) => ({ name: "demo", source }) as never;

test("an unpinned zip source downloads and extracts", async (t) => {
  const zip = await serveZip(t);
  const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-zip-storage-"));
  t.after(() => rm(storageRoot, { recursive: true, force: true }));
  const resolved = await resolvePluginSourceRoot({
    entry: entry({ source: "url", type: "zip", url: zip.url }),
    marketplace: "m",
    storageRoot,
  });
  try {
    assert.equal(await readFile(join(resolved.path, "README.md"), "utf8"), "demo plugin\n");
  } finally {
    await resolved.cleanup?.();
  }
  assert.equal(describePluginEntrySource({ source: "url", type: "zip", url: zip.url }).includes("not pinned to a hash"), true);
});

test("a matching pin extracts, and the pin is shown", async (t) => {
  const zip = await serveZip(t);
  const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-zip-storage-"));
  t.after(() => rm(storageRoot, { recursive: true, force: true }));
  const source = { source: "url", type: "zip", url: zip.url, sha256: zip.sha256.toUpperCase() };
  const resolved = await resolvePluginSourceRoot({ entry: entry(source), marketplace: "m", storageRoot });
  try {
    assert.ok(existsSync(join(resolved.path, ".claude-plugin", "plugin.json")));
  } finally {
    await resolved.cleanup?.();
  }
  assert.match(describePluginEntrySource(source), new RegExp(`sha256 ${zip.sha256.toUpperCase()}`, "u"));
});

test("a mismatched pin is refused before anything is extracted", async (t) => {
  const zip = await serveZip(t);
  const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-zip-storage-"));
  t.after(() => rm(storageRoot, { recursive: true, force: true }));
  const before = new Set(await readdir(tmpdir()));
  await assert.rejects(
    resolvePluginSourceRoot({
      entry: entry({ source: "url", type: "zip", url: zip.url, sha256: "0".repeat(64) }),
      marketplace: "m",
      storageRoot,
    }),
    /sha256 mismatch/u,
  );
  assert.equal(zip.requests(), 1);
  // The staging folder is removed; nothing extracted is left behind.
  const leftover = (await readdir(tmpdir())).filter((name) => name.startsWith("orvlet-plugin-zip-") && !before.has(name));
  assert.deepEqual(leftover, []);
});

test("a malformed pin and a non-HTTPS URL are refused", async (t) => {
  const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-zip-storage-"));
  t.after(() => rm(storageRoot, { recursive: true, force: true }));
  await assert.rejects(
    resolvePluginSourceRoot({
      entry: entry({ source: "url", type: "zip", url: "https://example.invalid/x.zip", sha256: "abc" }),
      marketplace: "m",
      storageRoot,
    }),
    /64 character hex/u,
  );
  assert.throws(() => validateZipDownloadUrl("http://example.com/x.zip"), /must be HTTPS/u);
  assert.doesNotThrow(() => validateZipDownloadUrl("https://example.com/x.zip"));
});

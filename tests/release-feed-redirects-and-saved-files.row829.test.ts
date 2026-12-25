// Run with: pnpm exec tsx --test tests/release-feed-redirects-and-saved-files.row829.test.ts
// specs/manual-in-app-updates.md, "Redirects" and "Saved download": a feed, signature or asset
// request follows only trusted redirects (never https to http, plain http only on this Mac, at most
// five), refused before the target is contacted; a saved download is hashed again before it is
// reused, shown or opened. A signed feed is served on 127.0.0.1; no external network.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { acceptTestBuildReleaseFeed, isTrustedReleaseRedirect, OFFICIAL_RELEASE_FEED, RELEASE_MAX_REDIRECTS } from "../packages/shared/src/release-feed.ts";
import {
  copyVerifiedReleaseAsset,
  fetchReleaseUrl,
  fetchVerifiedReleaseFeed,
  verifySavedReleaseAsset,
  type FetchLike,
} from "../packages/shared/src/release-feed-node.ts";
import { CHANGED_DOWNLOAD_PROBLEM, createDesktopUpdates } from "../packages/desktop/src/main/updates/desktopUpdates.ts";
import {
  embeddedTestBuildReleaseFeed,
  resolveDesktopReleaseFeedConfig,
} from "../packages/desktop/src/main/updates/testBuildReleaseFeed.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC_KEY = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
const DMG = "verified disk image bytes";
const DMG_SHA = createHash("sha256").update(DMG).digest("hex");

let server: Server;
let base = "";
const routes = new Map<string, { status: number; body?: string; location?: string }>();
const hits: string[] = [];

before(async () => {
  server = createServer((request, response) => {
    hits.push(request.url ?? "");
    const route = routes.get(request.url ?? "");
    if (!route) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(route.status, route.location ? { location: route.location } : {}).end(route.body ?? "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

function publish(assetPath: string): void {
  const feed = JSON.stringify({
    schema: 1,
    product: "orvlet",
    releases: [
      {
        version: "2.0.0",
        publishedAt: "2026-10-06",
        assets: [
          { kind: "desktop-dmg", platform: "darwin-arm64", url: `${base}${assetPath}`, sha256: DMG_SHA, size: Buffer.byteLength(DMG) },
        ],
      },
    ],
  });
  routes.set("/feed.json", { status: 200, body: feed });
  routes.set("/feed.json.sig", { status: 200, body: sign(null, Buffer.from(feed), privateKey).toString("base64") });
  routes.set("/Orvlet-2.0.0-arm64.dmg", { status: 200, body: DMG });
}

async function controller(feedPath = "/feed.json") {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-updates-829-"));
  const warnings: string[] = [];
  const updates = createDesktopUpdates({
    currentVersion: () => "1.0.0",
    resolveConfig: () => ({ ok: true, config: { url: `${base}${feedPath}`, publicKey: PUBLIC_KEY } }),
    fetch: (url, init) => fetch(url, init),
    downloadsDirectory: () => dir,
    logger: { info() {}, warn: (message) => warnings.push(message) },
  });
  return { dir, updates, warnings };
}

test("redirect rule: https stays https; plain http only on this Mac; no credentials", () => {
  assert.equal(isTrustedReleaseRedirect("https://github.com/a", "https://objects.example.net/b"), true);
  assert.equal(isTrustedReleaseRedirect("https://github.com/a", "http://objects.example.net/b"), false);
  assert.equal(isTrustedReleaseRedirect("https://github.com/a", "http://127.0.0.1:9/b"), false, "never down to http");
  assert.equal(isTrustedReleaseRedirect("http://127.0.0.1:9/a", "http://127.0.0.1:10/b"), true);
  assert.equal(isTrustedReleaseRedirect("http://127.0.0.1:9/a", "https://mirror.example.net/b"), true);
  assert.equal(isTrustedReleaseRedirect("http://127.0.0.1:9/a", "http://mirror.example.net/b"), false);
  assert.equal(isTrustedReleaseRedirect("https://github.com/a", "https://user:pw@objects.example.net/b"), false);
  assert.equal(isTrustedReleaseRedirect("https://github.com/a", "file:///etc/passwd"), false);
  assert.equal(RELEASE_MAX_REDIRECTS, 5);
});

test("an https redirect down to http is refused before the target is contacted", async () => {
  const requested: string[] = [];
  const fake: FetchLike = async (url, init) => {
    requested.push(url);
    assert.equal(init?.redirect, "manual", "redirects are never followed automatically");
    if (url === "https://releases.example.net/feed.json") {
      return new Response(null, { status: 302, headers: { location: "http://mirror.example.net/feed.json" } });
    }
    return new Response("unexpected", { status: 200 });
  };
  await assert.rejects(
    fetchReleaseUrl(fake, "https://releases.example.net/feed.json"),
    /redirected to an address that is not trusted \(http:\/\/mirror\.example\.net\)/u,
  );
  assert.deepEqual(requested, ["https://releases.example.net/feed.json"]);
  const feed = await fetchVerifiedReleaseFeed({ config: { url: "https://releases.example.net/feed.json", publicKey: PUBLIC_KEY }, fetch: fake });
  assert.equal(feed.ok, false);
  assert.match(feed.ok ? "" : feed.problem, /^The release feed could not be read: the server redirected to an address that is not trusted/u);
});

test("an https to https redirect (a release host's file server) is followed", async () => {
  const requested: string[] = [];
  const fake: FetchLike = async (url) => {
    requested.push(url);
    if (url.endsWith("/latest/download/orvlet.dmg")) {
      return new Response(null, { status: 302, headers: { location: "https://objects.example.net/signed/orvlet.dmg?token=t" } });
    }
    return new Response("bytes", { status: 200 });
  };
  const response = await fetchReleaseUrl(fake, "https://github.example.net/latest/download/orvlet.dmg");
  assert.equal(await response.text(), "bytes");
  assert.deepEqual(requested, ["https://github.example.net/latest/download/orvlet.dmg", "https://objects.example.net/signed/orvlet.dmg?token=t"]);
});

test("loopback: the feed and the asset through relative redirects are verified and saved", async () => {
  publish("/moved/Orvlet-2.0.0-arm64.dmg");
  routes.set("/latest/feed.json", { status: 302, location: "/feed.json" });
  routes.set("/latest/feed.json.sig", { status: 307, location: "/feed.json.sig" });
  routes.set("/moved/Orvlet-2.0.0-arm64.dmg", { status: 301, location: "../Orvlet-2.0.0-arm64.dmg" });
  const { dir, updates } = await controller("/latest/feed.json");
  try {
    assert.equal((await updates.check()).status, "available");
    const download = await updates.download();
    assert.deepEqual(download, { ok: true, path: join(dir, "Orvlet-2.0.0-arm64.dmg"), version: "2.0.0" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loopback: a redirect loop, a redirect to plain http elsewhere and a redirect without an address are refused", async () => {
  routes.set("/loop", { status: 302, location: "/loop" });
  const before = hits.length;
  await assert.rejects(fetchReleaseUrl((url, init) => fetch(url, init), `${base}/loop`), /redirected too many times/u);
  assert.equal(hits.length - before, RELEASE_MAX_REDIRECTS + 1, "the first request plus five redirects, then it stops");
  routes.set("/away", { status: 302, location: "http://mirror.example.invalid/x.dmg" });
  await assert.rejects(fetchReleaseUrl((url, init) => fetch(url, init), `${base}/away`), /not trusted \(http:\/\/mirror\.example\.invalid\)/u);
  routes.set("/nowhere", { status: 302 });
  await assert.rejects(fetchReleaseUrl((url, init) => fetch(url, init), `${base}/nowhere`), /HTTP 302 without an address/u);
  // An asset whose redirect is refused leaves nothing behind.
  publish("/away");
  const { dir, updates } = await controller();
  try {
    assert.equal((await updates.check()).status, "available");
    const download = await updates.download();
    assert.equal(download.ok, false);
    assert.match(download.ok ? "" : download.problem, /^The update was not saved: the server redirected to an address that is not trusted/u);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("saved download: a changed file is downloaded again on the next click, never reused", async () => {
  publish("/Orvlet-2.0.0-arm64.dmg");
  const { dir, updates, warnings } = await controller();
  try {
    assert.equal((await updates.check()).status, "available");
    const first = await updates.download();
    assert.equal(first.ok, true);
    const path = join(dir, "Orvlet-2.0.0-arm64.dmg");
    // Unchanged: reused without a request.
    const before = hits.length;
    assert.deepEqual(await updates.download(), first);
    assert.equal(hits.length, before);
    assert.deepEqual(await updates.verifiedDownload(), { ok: true, path });
    // Same size, other bytes.
    await writeFile(path, DMG.replace("verified", "tampered"));
    assert.deepEqual(await updates.verifiedDownload(), { ok: false, problem: CHANGED_DOWNLOAD_PROBLEM });
    assert.equal(updates.downloadedPath(), null, "a changed file is forgotten");
    assert.ok(warnings.some((line) => line.includes("changed after verification")));
    const again = await updates.download();
    assert.equal(again.ok, true);
    assert.equal(again.ok ? again.path : "", join(dir, "Orvlet-2.0.0-arm64 (2).dmg"), "the changed file is left as it is");
    assert.ok(hits.length > before, "the new download was fetched");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("saved download: a cached file that changed before Download is fetched again", async () => {
  publish("/Orvlet-2.0.0-arm64.dmg");
  const { dir, updates } = await controller();
  try {
    await updates.check();
    assert.equal((await updates.download()).ok, true);
    await unlink(join(dir, "Orvlet-2.0.0-arm64.dmg"));
    const before = hits.length;
    const again = await updates.download();
    assert.deepEqual(again, { ok: true, path: join(dir, "Orvlet-2.0.0-arm64.dmg"), version: "2.0.0" });
    assert.equal(hits.length, before + 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("saved download: a missing file or a link in its place is never shown or opened", async () => {
  publish("/Orvlet-2.0.0-arm64.dmg");
  const asset = { kind: "desktop-dmg" as const, platform: "darwin-arm64" as const, url: `${base}/x.dmg`, sha256: DMG_SHA, size: Buffer.byteLength(DMG) };
  const { dir, updates } = await controller();
  try {
    assert.deepEqual(await updates.verifiedDownload(), { ok: false, problem: "Download the update first." });
    await updates.check();
    assert.equal((await updates.download()).ok, true);
    const path = join(dir, "Orvlet-2.0.0-arm64.dmg");
    const elsewhere = join(dir, "elsewhere.dmg");
    await writeFile(elsewhere, DMG);
    assert.equal(await verifySavedReleaseAsset(elsewhere, asset), true);
    await unlink(path);
    await symlink(elsewhere, path);
    assert.equal(await verifySavedReleaseAsset(path, asset), false, "a link is not the saved file, even to matching bytes");
    assert.deepEqual(await updates.verifiedDownload(), { ok: false, problem: CHANGED_DOWNLOAD_PROBLEM });
    assert.equal(await verifySavedReleaseAsset(join(dir, "missing.dmg"), asset), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loopback: exactly five redirects are followed; a sixth is refused", async () => {
  for (let index = 0; index < 6; index += 1) routes.set(`/hop${index}`, { status: 302, location: `/hop${index + 1}` });
  routes.set("/hop6", { status: 200, body: "arrived" });
  // /hop1 → … → /hop6 is five redirects.
  const five = await fetchReleaseUrl((url, init) => fetch(url, init), `${base}/hop1`);
  assert.equal(await five.text(), "arrived");
  // /hop0 → … → /hop6 is six.
  await assert.rejects(fetchReleaseUrl((url, init) => fetch(url, init), `${base}/hop0`), /redirected too many times/u);
});

test("Open disk image: a private copy made from the verified bytes; a changed file is never copied", async () => {
  publish("/Orvlet-2.0.0-arm64.dmg");
  const { dir, updates } = await controller();
  const openDir = join(dir, "private-open");
  const withCopy = createDesktopUpdates({
    currentVersion: () => "1.0.0",
    resolveConfig: () => ({ ok: true, config: { url: `${base}/feed.json`, publicKey: PUBLIC_KEY } }),
    fetch: (url, init) => fetch(url, init),
    downloadsDirectory: () => dir,
    openCopyDirectory: () => openDir,
  });
  try {
    assert.deepEqual(await updates.openableDownload(), { ok: false, problem: "Download the update first." });
    await withCopy.check();
    assert.equal((await withCopy.download()).ok, true);
    const first = await withCopy.openableDownload();
    assert.deepEqual(first, { ok: true, path: join(openDir, "Orvlet-2.0.0-arm64.dmg") });
    assert.equal(await readFile(join(openDir, "Orvlet-2.0.0-arm64.dmg"), "utf8"), DMG);
    assert.equal((await stat(openDir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(openDir, "Orvlet-2.0.0-arm64.dmg"))).mode & 0o777, 0o600);
    // A second open replaces the folder; nothing older stays behind.
    await writeFile(join(openDir, "leftover"), "x");
    assert.equal((await withCopy.openableDownload()).ok, true);
    assert.deepEqual(await readdir(openDir), ["Orvlet-2.0.0-arm64.dmg"]);
    // The user's file changes: no copy is made and the download is forgotten.
    await writeFile(join(dir, "Orvlet-2.0.0-arm64.dmg"), DMG.replace("verified", "tampered"));
    assert.deepEqual(await withCopy.openableDownload(), { ok: false, problem: CHANGED_DOWNLOAD_PROBLEM });
    assert.deepEqual(await readdir(openDir), []);
    assert.equal(withCopy.downloadedPath(), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("copyVerifiedReleaseAsset refuses a link and a wrong size", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-updates-829-copy-"));
  const asset = { kind: "desktop-dmg" as const, platform: "darwin-arm64" as const, url: `${base}/x.dmg`, sha256: DMG_SHA, size: Buffer.byteLength(DMG) };
  const copyTo = (source: string) => copyVerifiedReleaseAsset({ source, asset, directory: join(dir, "o"), fileName: "x.dmg" });
  try {
    await writeFile(join(dir, "real.dmg"), DMG);
    await symlink(join(dir, "real.dmg"), join(dir, "link.dmg"));
    assert.equal((await copyTo(join(dir, "link.dmg"))).ok, false, "a link is refused");
    await writeFile(join(dir, "short.dmg"), "short");
    assert.equal((await copyTo(join(dir, "short.dmg"))).ok, false, "a wrong size is refused");
    assert.deepEqual(await copyTo(join(dir, "real.dmg")), { ok: true, path: join(dir, "o", "x.dmg") });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("test-build feed seam: only plain http to this Mac, and only when embedded", () => {
  const loopback = { url: "http://127.0.0.1:9/feed.json", publicKey: PUBLIC_KEY };
  assert.deepEqual(acceptTestBuildReleaseFeed(loopback), loopback);
  assert.equal(acceptTestBuildReleaseFeed({ url: "https://releases.example.net/feed.json", publicKey: PUBLIC_KEY }), null);
  assert.equal(acceptTestBuildReleaseFeed({ url: "http://mirror.example.net/feed.json", publicKey: PUBLIC_KEY }), null);
  assert.equal(acceptTestBuildReleaseFeed({ url: loopback.url, publicKey: "short" }), null);
  assert.equal(acceptTestBuildReleaseFeed(null), null);
  const env = { ORVLET_UPDATE_FEED_URL: "http://127.0.0.1:9/f.json", ORVLET_UPDATE_PUBLIC_KEY: PUBLIC_KEY };
  // A normal packaged build ignores both environment overrides.
  const packaged = resolveDesktopReleaseFeedConfig({ isPackaged: true, env, embedded: null });
  assert.deepEqual(packaged, { ok: true, config: OFFICIAL_RELEASE_FEED });
  // Unpackaged development: the environment overrides apply.
  assert.equal(resolveDesktopReleaseFeedConfig({ isPackaged: false, env, embedded: null }).ok, true);
  // Test build: the embedded loopback feed is used even when packaged.
  assert.deepEqual(resolveDesktopReleaseFeedConfig({ isPackaged: true, env: {}, embedded: loopback }), { ok: true, config: loopback });
  // Source runs have no define at all.
  assert.equal(embeddedTestBuildReleaseFeed(), null);
});

test("update requests use Node's global fetch, never Electron's net.fetch", async () => {
  const main = await readFile(new URL("../packages/desktop/src/main/index.ts", import.meta.url), "utf8");
  const start = main.indexOf("const desktopUpdates = createDesktopUpdates({");
  const block = main.slice(start, main.indexOf("ipcMain.handle(PlatformChannels.UpdatesCheck", start));
  assert.ok(start > 0 && block.length > 0);
  assert.match(block, /fetch: \(url, init\) => globalThis\.fetch\(url, init\),/u);
  const code = block.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
  assert.equal(/net\.fetch|session\.fetch/u.test(code), false);
  for (const file of ["../packages/desktop/src/main/updates/desktopUpdates.ts", "../packages/shared/src/release-feed-node.ts"]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.equal(/from "electron"|net\.fetch/u.test(source), false, `${file} does not use Electron networking`);
  }
});

// Run with: pnpm exec tsx --test tests/release-feed.test.ts
// specs/manual-in-app-updates.md: version order, release selection, feed configuration, Ed25519
// signature checks, and the desktop update controller against a signed feed served on 127.0.0.1
// (verified download kept, checksum mismatch deleted). No external network.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  OFFICIAL_RELEASE_FEED,
  compareReleaseVersions,
  isAllowedReleaseUrl,
  releaseEntrySchema,
  releaseAssetFileName,
  resolveReleaseFeedConfig,
  selectAvailableUpdate,
  type ReleaseFeed,
} from "../packages/shared/src/release-feed.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { downloadVerifiedReleaseAsset, verifyReleaseFeedSignature } from "../packages/shared/src/release-feed-node.ts";
import { createDesktopUpdates } from "../packages/desktop/src/main/updates/desktopUpdates.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC_KEY = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
const other = generateKeyPairSync("ed25519");
const OTHER_KEY = other.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");

test("semantic version order", () => {
  assert.ok(compareReleaseVersions("1.2.10", "1.2.9") > 0);
  assert.ok(compareReleaseVersions("2.0.0", "2.0.0-beta.1") > 0);
  assert.ok(compareReleaseVersions("2.0.0-beta.2", "2.0.0-beta.10") < 0);
  assert.ok(compareReleaseVersions("2.0.0-alpha", "2.0.0-beta") < 0);
  assert.equal(compareReleaseVersions("v1.0.0", "1.0.0"), 0);
  assert.ok(compareReleaseVersions("garbage", "0.0.1") < 0);
});

test("calendar feed identities compare the daily ordinal and retain historical version ordering", () => {
  assert.ok(compareReleaseVersions("2026.10.3.10", "2026.10.3.2") > 0);
  assert.ok(compareReleaseVersions("2026.10.4.1", "2026.10.3.9999") > 0);
  assert.ok(compareReleaseVersions("2026.10.3.1", "3.14.0") > 0);
  assert.equal(compareReleaseVersions("v2026.10.3.1", "2026.10.3.1"), 0);
  assert.equal(releaseEntrySchema.safeParse({ version: "2026.10.3.1", publishedAt: "today", assets: [] }).success, true);
  for (const version of ["2026.2.30.1", "2026.10.3.0", "2026.010.3.1", "2026.10.3.10000"]) {
    assert.equal(releaseEntrySchema.safeParse({ version, publishedAt: "today", assets: [] }).success, false, version);
  }
  const releases = ["2026.10.3.2", "2026.10.3.10"].map((version) => ({
    version, publishedAt: "today", assets: [asset("darwin-arm64")],
  }));
  assert.equal(selectAvailableUpdate({ schema: 1, product: "orvlet", releases }, {
    currentVersion: "2026.10.3.1", kind: "desktop-dmg", platform: "darwin-arm64",
  })?.release.version, "2026.10.3.10");
});

const asset = (platform: "darwin-arm64" | "linux-x64", kind: "desktop-dmg" | "cli" = "desktop-dmg") => ({
  kind,
  platform,
  url: `https://example.invalid/Orvlet-${platform}.dmg`,
  sha256: "a".repeat(64),
  size: 10,
});

test("the newest newer release with a matching asset is offered; pre-releases only to pre-releases", () => {
  const feed: ReleaseFeed = {
    schema: 1,
    product: "orvlet",
    releases: [
      { version: "1.1.0", publishedAt: "a", assets: [asset("darwin-arm64")] },
      { version: "1.3.0", publishedAt: "b", assets: [asset("linux-x64")] },
      { version: "1.2.0", publishedAt: "c", assets: [asset("darwin-arm64"), asset("darwin-arm64", "cli")] },
      { version: "2.0.0-beta.1", publishedAt: "d", assets: [asset("darwin-arm64")] },
      { version: "0.9.0", publishedAt: "e", assets: [asset("darwin-arm64")] },
    ],
  };
  const pick = (currentVersion: string, kind: "desktop-dmg" | "cli" = "desktop-dmg") =>
    selectAvailableUpdate(feed, { currentVersion, kind, platform: "darwin-arm64" })?.release.version ?? null;
  assert.equal(pick("1.0.0"), "1.2.0");
  assert.equal(pick("1.2.0"), null);
  assert.equal(pick("1.0.0", "cli"), "1.2.0");
  assert.equal(pick("1.9.0-beta.1"), "2.0.0-beta.1");
});

test("feed configuration: official needs a key, overrides need both values, URLs are https or loopback", () => {
  assert.deepEqual(resolveReleaseFeedConfig({}), { ok: true, config: OFFICIAL_RELEASE_FEED });
  const none = resolveReleaseFeedConfig({}, { ...OFFICIAL_RELEASE_FEED, publicKey: "" }, false);
  assert.equal(none.ok, false);
  assert.match(none.ok ? "" : none.problem, /no release signing key/u);
  assert.equal(resolveReleaseFeedConfig({ ORVLET_UPDATE_FEED_URL: "https://x.test/f.json" }).ok, false);
  assert.equal(
    resolveReleaseFeedConfig({ ORVLET_UPDATE_FEED_URL: "http://example.com/f.json", ORVLET_UPDATE_PUBLIC_KEY: PUBLIC_KEY }).ok,
    false,
  );
  assert.equal(
    resolveReleaseFeedConfig({ ORVLET_UPDATE_FEED_URL: "https://x.test/f.json", ORVLET_UPDATE_PUBLIC_KEY: "short" }).ok,
    false,
  );
  const ok = resolveReleaseFeedConfig({ ORVLET_UPDATE_FEED_URL: "http://127.0.0.1:9/f.json", ORVLET_UPDATE_PUBLIC_KEY: PUBLIC_KEY });
  assert.equal(ok.ok, true);
  assert.equal(resolveReleaseFeedConfig({}, { url: "https://x.test/f.json", publicKey: PUBLIC_KEY }).ok, true);
  // Packaged apps and standalone binaries: the environment cannot replace the trust root.
  const locked = resolveReleaseFeedConfig(
    { ORVLET_UPDATE_FEED_URL: "http://127.0.0.1:9/f.json", ORVLET_UPDATE_PUBLIC_KEY: PUBLIC_KEY },
    undefined,
    false,
  );
  assert.deepEqual(locked, { ok: true, config: OFFICIAL_RELEASE_FEED });
  assert.equal(isAllowedReleaseUrl("https://user:pw@x.test/"), false);
  assert.equal(isAllowedReleaseUrl("file:///etc/passwd"), false);
});

test("the selected release channel persists and legacy settings remain Stable", () => {
  assert.equal(appSettingsSchema.parse({}).updateChannel, "stable");
  assert.equal(appSettingsSchema.parse({ updateChannel: "preview" }).updateChannel, "preview");
  assert.equal(appSettingsPatchSchema.parse({ updateChannel: "preview" }).updateChannel, "preview");
  assert.equal(appSettingsPatchSchema.safeParse({ updateChannel: "canary" }).success, false);
});

test("Ed25519 signatures: valid, tampered and wrong key", () => {
  const data = Buffer.from('{"schema":1}');
  const signature = sign(null, data, privateKey).toString("base64");
  assert.equal(verifyReleaseFeedSignature(data, signature, PUBLIC_KEY), true);
  assert.equal(verifyReleaseFeedSignature(Buffer.from('{"schema":2}'), signature, PUBLIC_KEY), false);
  assert.equal(verifyReleaseFeedSignature(data, signature, OTHER_KEY), false);
  assert.equal(verifyReleaseFeedSignature(data, "not base64!", PUBLIC_KEY), false);
});

test("asset file names are the URL's last segment, made safe", () => {
  assert.equal(releaseAssetFileName({ ...asset("darwin-arm64"), url: "https://x.test/a/Orvlet-2.0.0-arm64.dmg" }, "2.0.0"), "Orvlet-2.0.0-arm64.dmg");
  assert.equal(releaseAssetFileName({ ...asset("darwin-arm64"), url: "https://x.test/..%2F..%2Fevil" }, "2.0.0"), "_.._evil");
  assert.equal(releaseAssetFileName({ ...asset("darwin-arm64"), url: "https://x.test/" }, "2.0.0"), "Orvlet-2.0.0-darwin-arm64.dmg");
});

// Desktop controller against a local signed feed.
let server: Server;
let base = "";
const routes = new Map<string, string>();
let requests = 0;
const DMG = "fake disk image bytes";
const DMG_SHA = createHash("sha256").update(DMG).digest("hex");

before(async () => {
  server = createServer((request, response) => {
    requests += 1;
    const body = routes.get(request.url ?? "");
    if (body === undefined) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

function publish(options: { sha256?: string; signed?: boolean; wrongKey?: boolean } = {}): void {
  const feed = JSON.stringify({
    schema: 1,
    product: "orvlet",
    releases: [
      {
        version: "2.0.0",
        publishedAt: "2026-09-29",
        notes: "Faster startup.",
        assets: [
          {
            kind: "desktop-dmg",
            platform: "darwin-arm64",
            url: `${base}/Orvlet-2.0.0-arm64.dmg`,
            sha256: options.sha256 ?? DMG_SHA,
            size: Buffer.byteLength(DMG),
          },
        ],
      },
    ],
  });
  routes.set("/feed.json", feed);
  if (options.signed === false) routes.delete("/feed.json.sig");
  else {
    const signingKey = options.wrongKey ? other.privateKey : privateKey;
    routes.set("/feed.json.sig", sign(null, Buffer.from(feed), signingKey).toString("base64"));
  }
  routes.set("/Orvlet-2.0.0-arm64.dmg", DMG);
}

async function controller() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-updates-"));
  const updates = createDesktopUpdates({
    currentVersion: () => "1.0.0",
    resolveConfig: () => ({ ok: true, config: { url: `${base}/feed.json`, publicKey: PUBLIC_KEY } }),
    fetch: (url, init) => fetch(url, init),
    downloadsDirectory: () => dir,
  });
  return { dir, updates };
}

test("desktop: no key means no request", async () => {
  const before = requests;
  const updates = createDesktopUpdates({
    currentVersion: () => "1.0.0",
    resolveConfig: () => resolveReleaseFeedConfig({}, { ...OFFICIAL_RELEASE_FEED, publicKey: "" }, false),
    fetch: async () => {
      assert.fail("An unconfigured build must not request the feed");
    },
    downloadsDirectory: () => tmpdir(),
  });
  const result = await updates.check();
  assert.equal(result.status, "unavailable");
  assert.equal(requests, before);
  assert.deepEqual(await updates.download(), { ok: false, problem: "Check for updates first." });
});

test("desktop: check, then a verified download is kept", async () => {
  publish();
  const { dir, updates } = await controller();
  const result = await updates.check();
  assert.equal(result.status, "available");
  assert.equal(result.status === "available" ? result.version : "", "2.0.0");
  assert.equal(result.status === "available" ? result.notes : "", "Faster startup.");
  const download = await updates.download();
  assert.equal(download.ok, true);
  assert.equal(await readFile(join(dir, "Orvlet-2.0.0-arm64.dmg"), "utf8"), DMG);
  assert.equal(updates.downloadedPath(), join(dir, "Orvlet-2.0.0-arm64.dmg"));
  assert.deepEqual((await readdir(dir)).sort(), ["Orvlet-2.0.0-arm64.dmg"], "no .part file is left");
  await rm(dir, { recursive: true, force: true });
});

test("a download never overwrites an existing file; it gets a numbered name", async () => {
  publish();
  const dir = await mkdtemp(join(tmpdir(), "orvlet-updates-"));
  await writeFile(join(dir, "Orvlet-2.0.0-arm64.dmg"), "the user's own file");
  const asset = {
    kind: "desktop-dmg" as const,
    platform: "darwin-arm64" as const,
    url: `${base}/Orvlet-2.0.0-arm64.dmg`,
    sha256: DMG_SHA,
    size: Buffer.byteLength(DMG),
  };
  const result = await downloadVerifiedReleaseAsset({ asset, directory: dir, fileName: "Orvlet-2.0.0-arm64.dmg", fetch: (u, i) => fetch(u, i) });
  assert.deepEqual(result, { ok: true, path: join(dir, "Orvlet-2.0.0-arm64 (2).dmg") });
  assert.equal(await readFile(join(dir, "Orvlet-2.0.0-arm64.dmg"), "utf8"), "the user's own file");
  assert.equal(await readFile(join(dir, "Orvlet-2.0.0-arm64 (2).dmg"), "utf8"), DMG);
  await rm(dir, { recursive: true, force: true });
});

test("desktop: an unsigned feed is not trusted", async () => {
  publish({ signed: false });
  const { dir, updates } = await controller();
  const result = await updates.check();
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.problem : "", /signature answered HTTP 404/u);
  await rm(dir, { recursive: true, force: true });
});

test("desktop: a mismatched signature is refused before release data is trusted", async () => {
  publish({ wrongKey: true });
  const { dir, updates } = await controller();
  const result = await updates.check();
  assert.equal(result.status, "failed");
  assert.match(result.status === "failed" ? result.problem : "", /signature is not valid/u);
  assert.deepEqual(await readdir(dir), []);
  await rm(dir, { recursive: true, force: true });
});

test("desktop: Preview is unavailable without a request and cannot use Stable's result", async () => {
  publish();
  const { dir, updates } = await controller();
  const before = requests;
  assert.equal((await updates.check("stable")).status, "available");
  assert.equal(requests, before + 2, "Stable verifies its feed and detached signature");
  const afterStableCheck = requests;

  const preview = await updates.check("preview");
  assert.equal(preview.status, "unavailable");
  assert.match(preview.status === "unavailable" ? preview.problem : "", /no signed Preview release feed/u);
  assert.equal(requests, afterStableCheck, "Preview has no configured URL and must not make a request");
  assert.deepEqual(await updates.download("preview"), { ok: false, problem: "Check for updates first." });

  const stableDownload = await updates.download("stable");
  assert.equal(stableDownload.ok, true);
  await rm(dir, { recursive: true, force: true });
});

test("desktop: a checksum mismatch deletes the file", async () => {
  publish({ sha256: "b".repeat(64) });
  const { dir, updates } = await controller();
  assert.equal((await updates.check()).status, "available");
  const download = await updates.download();
  assert.equal(download.ok, false);
  assert.match(download.ok ? "" : download.problem, /checksum does not match/u);
  assert.deepEqual(await readdir(dir), []);
  assert.equal(updates.downloadedPath(), null);
  await rm(dir, { recursive: true, force: true });
});

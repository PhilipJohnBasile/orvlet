// Run with: pnpm exec tsx --test tests/release-update-client-staged-feed.test.ts
// Row 1605 (specs/release-distribution.md, specs/manual-in-app-updates.md): the desktop app's own
// update client (`createDesktopUpdates`, the object Main wires to Check for updates and Download)
// configured only through the existing ORVLET_UPDATE_FEED_URL / ORVLET_UPDATE_PUBLIC_KEY overrides
// reads a feed written by scripts/release-stage.mjs and signed with a throwaway key. The client
// permits a plain-http feed on this Mac, so the first case uses exactly Main's fetch with no
// mapping at all. The second follows GitHub-shaped redirects whose https origins are answered by
// loopback servers. Network-free; the throwaway key is never the project's release key.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createDesktopUpdates } from "../packages/desktop/src/main/updates/desktopUpdates.ts";
import { OFFICIAL_RELEASE_FEED, RELEASE_FEED_PUBLIC_KEY_ENV, RELEASE_FEED_URL_ENV } from "../packages/shared/src/release-feed.ts";
// @ts-expect-error -- plain ESM repository script without type declarations
import { stageRelease } from "../scripts/release-stage.mjs";
import { LOGICAL, startReleaseHosts } from "./fixtures/release-public-hosts.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "example-owner/orvlet-releases";
const FEED_PATH = `/${REPO}/releases/latest/download/orvlet-release-feed.json`;
let dir = "";
let stage = "";
let publicKey = "";
let version = "";
let tag = "";
let dmgName = "";
let dmgBytes = Buffer.alloc(0);

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-update-client-stage-"));
  dmgBytes = randomBytes(200 * 1024);
  dmgBytes.write("koly", dmgBytes.length - 512, "latin1");
  await writeFile(join(dir, "Orvlet.dmg"), dmgBytes);
  const pair = generateKeyPairSync("ed25519");
  await writeFile(join(dir, "throwaway-feed-key.pem"), pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  publicKey = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
  stage = join(dir, "stage");
  const provenance = await stageRelease({
    root: ROOT, out: stage, dmg: join(dir, "Orvlet.dmg"), feedKey: join(dir, "throwaway-feed-key.pem"), releasesRepo: REPO,
    sourceCommit: "0123456789abcdef0123456789abcdef01234567", dirty: false, skipLicenseCheck: true, allowReviewRequired: true,
    publishedAt: "2026-10-20T12:00:00.000Z",
  });
  version = provenance.version;
  tag = provenance.tag;
  dmgName = `Orvlet-${version}-darwin-arm64.dmg`;
  assert.equal(provenance.feed.publicKey, publicKey);
  assert.notEqual(OFFICIAL_RELEASE_FEED.publicKey, publicKey);
});
after(() => rm(dir, { recursive: true, force: true }));

async function withOverrides<T>(url: string, key: string, run: () => Promise<T>): Promise<T> {
  const saved = { url: process.env[RELEASE_FEED_URL_ENV], key: process.env[RELEASE_FEED_PUBLIC_KEY_ENV] };
  process.env[RELEASE_FEED_URL_ENV] = url;
  process.env[RELEASE_FEED_PUBLIC_KEY_ENV] = key;
  try {
    return await run();
  } finally {
    if (saved.url === undefined) delete process.env[RELEASE_FEED_URL_ENV];
    else process.env[RELEASE_FEED_URL_ENV] = saved.url;
    if (saved.key === undefined) delete process.env[RELEASE_FEED_PUBLIC_KEY_ENV];
    else process.env[RELEASE_FEED_PUBLIC_KEY_ENV] = saved.key;
  }
}

test("the update client, set only by the env overrides, accepts the staged feed on loopback and rejects it after one changed byte", async () => {
  const hosts = await startReleaseHosts({ dir: stage, repo: REPO, tag, mode: { githubDirect: true } });
  const downloads = join(dir, "downloads-direct");
  await mkdir(downloads);
  try {
    await withOverrides(`${hosts.loopback.github}${FEED_PATH}`, publicKey, async () => {
      // Exactly the fetch Main passes (Node's global fetch); nothing is mapped.
      const mainFetch = (url: string, init?: { signal?: AbortSignal; redirect?: "follow" | "manual" }) => globalThis.fetch(url, init);
      const client = (currentVersion: string, allowOverrides = true) =>
        createDesktopUpdates({ currentVersion: () => currentVersion, allowOverrides, fetch: mainFetch, downloadsDirectory: () => downloads });

      const available = await client("2026.1.1.1").check();
      assert.equal(available.status, "available", JSON.stringify(available));
      assert.ok(available.status === "available");
      assert.equal(available.version, version);
      assert.equal(available.size, dmgBytes.length);
      assert.equal(available.fileName, dmgName);

      const upToDate = await client(version).check();
      assert.equal(upToDate.status, "up-to-date", JSON.stringify(upToDate));

      // Replay the same bytes at the official addresses. The packaged client must reject the test signer.
      const requested: string[] = [];
      const packaged = await createDesktopUpdates({
        currentVersion: () => "2026.1.1.1",
        allowOverrides: false,
        fetch: (url, init) => {
          requested.push(url);
          return mainFetch(hosts.loopback.github + FEED_PATH + (url.endsWith(".sig") ? ".sig" : ""), init);
        },
        downloadsDirectory: () => downloads,
      }).check();
      assert.deepEqual(requested.sort(), [OFFICIAL_RELEASE_FEED.url, OFFICIAL_RELEASE_FEED.url + ".sig"]);
      assert.equal(packaged.status, "failed");
      assert.match(packaged.status === "failed" ? packaged.problem : "", /signature is not valid/u);

      hosts.mode.tamperFeed = true;
      const rejected = await client("2026.1.1.1").check();
      assert.deepEqual(rejected, {
        status: "failed",
        currentVersion: "2026.1.1.1",
        problem: "The release feed signature is not valid. Nothing was trusted.",
      });
    });
    const paths = hosts.requests.map((request) => request.url);
    assert.deepEqual([...new Set(paths)].sort(), [FEED_PATH, `${FEED_PATH}.sig`]);
    assert.deepEqual(await readdir(downloads), []);
  } finally {
    await hosts.close();
  }
});

test("through GitHub-shaped redirects the client downloads and verifies the staged disk image and refuses one changed byte", async () => {
  const hosts = await startReleaseHosts({ dir: stage, repo: REPO, tag });
  try {
    await withOverrides(`${LOGICAL.github}${FEED_PATH}`, publicKey, async () => {
      const good = join(dir, "downloads-good");
      const updates = createDesktopUpdates({ currentVersion: () => "2026.1.1.1", allowOverrides: true, fetch: hosts.fetch, downloadsDirectory: () => good });
      const checked = await updates.check();
      assert.equal(checked.status, "available", JSON.stringify(checked));
      const saved = await updates.download();
      assert.deepEqual(saved, { ok: true, path: join(good, dmgName), version });
      assert.deepEqual(await readFile(join(good, dmgName)), dmgBytes);
      assert.deepEqual(await readdir(good), [dmgName]);
      assert.deepEqual(await updates.verifiedDownload(), { ok: true, path: join(good, dmgName) });

      hosts.mode.tamperAsset = dmgName;
      const bad = join(dir, "downloads-tampered");
      const second = createDesktopUpdates({ currentVersion: () => "2026.1.1.1", allowOverrides: true, fetch: hosts.fetch, downloadsDirectory: () => bad });
      assert.equal((await second.check()).status, "available");
      const refused = await second.download();
      assert.deepEqual(refused, { ok: false, problem: "The update was not saved: the download checksum does not match the signed feed." });
      assert.deepEqual(await readdir(bad), [], "nothing, not even a partial file, is left");
      assert.equal((await stat(join(good, dmgName))).size, dmgBytes.length);
    });
    const hops = hosts.requests.map((request) => `${request.host}${request.url.split("?")[0]}`);
    assert.ok(hops.includes(`github.com/${REPO}/releases/download/${tag}/${dmgName}`));
    assert.ok(hops.some((hop) => hop.startsWith("release-assets.githubusercontent.com/github-production-release-asset/")));
  } finally {
    await hosts.close();
  }
});

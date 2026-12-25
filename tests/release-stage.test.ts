// Run with: pnpm exec tsx --test tests/release-stage.test.ts
// Row 1605/1607 (specs/release-distribution.md): scripts/release-stage.mjs stages a release locally
// — canonical names, SHA256SUMS, SBOM, provenance, owner publish command — and the staged feed is
// accepted by the app's own feed schema and Ed25519 verifier. Throwaway keys and fake disk images
// only; nothing is uploaded, tagged or notarized. No network.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { releaseFeedSchema } from "../packages/shared/src/release-feed.ts";
import { verifyReleaseFeedSignature } from "../packages/shared/src/release-feed-node.ts";
// @ts-expect-error -- plain ESM repository script without type declarations
import { checkAsset, mergeFeed, parseAssetBaseUrl, stageRelease } from "../scripts/release-stage.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
let dir = "";
let dmg = "";
let zip = "";
let keyPath = "";
let publicKey = "";
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-release-stage-"));
  const image = Buffer.alloc(4096, 7);
  image.write("koly", image.length - 512, "latin1");
  dmg = join(dir, "Orvlet.dmg");
  await writeFile(dmg, image);
  zip = join(dir, "Orvlet.zip");
  await writeFile(zip, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(100, 1)]));
  const pair = generateKeyPairSync("ed25519");
  keyPath = join(dir, "test-feed-key.pem");
  await writeFile(keyPath, pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  publicKey = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
});
after(() => rm(dir, { recursive: true, force: true }));

const base = (out: string) => ({
  root: ROOT, out, dmg, zip, sourceCommit: COMMIT, dirty: false, skipLicenseCheck: true,
  allowReviewRequired: true, allowUnmatchedFeedKey: true, publishedAt: "2026-10-20T12:00:00.000Z",
});

test("stages canonical assets, signed feed, SBOM, provenance and checksums", async () => {
  const out = join(dir, "stage-ok");
  const provenance = await stageRelease({ ...base(out), feedKey: keyPath });
  const manifest = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  const version = manifest.orvletReleaseVersion;
  assert.equal(provenance.version, version);
  assert.equal(provenance.tag, `v${version}`);
  assert.deepEqual((await readdir(out)).sort(), [
    `Orvlet-${version}-darwin-arm64.dmg`, `Orvlet-${version}-darwin-arm64.zip`, "OWNER-STEPS.md",
    "RELEASE-NOTES.md", "SHA256SUMS", "orvlet-release-feed.json", "orvlet-release-feed.json.sig",
    "release-provenance.json", "sbom.cdx.json",
  ].sort());

  const feedBytes = await readFile(join(out, "orvlet-release-feed.json"));
  const signature = await readFile(join(out, "orvlet-release-feed.json.sig"), "utf8");
  assert.equal(verifyReleaseFeedSignature(feedBytes, signature, publicKey), true);
  assert.equal(verifyReleaseFeedSignature(Buffer.concat([feedBytes, Buffer.from(" ")]), signature, publicKey), false);
  const feed = releaseFeedSchema.parse(JSON.parse(feedBytes.toString("utf8")));
  assert.equal(feed.releases[0].version, version);
  const dmgAsset = feed.releases[0].assets.find((asset) => asset.kind === "desktop-dmg")!;
  assert.equal(dmgAsset.platform, "darwin-arm64");
  assert.equal(dmgAsset.url, `https://github.com/PhilipJohnBasile/orvlet/releases/download/v${version}/Orvlet-${version}-darwin-arm64.dmg`);
  assert.equal(dmgAsset.sha256, sha(await readFile(dmg)));
  assert.equal(dmgAsset.size, (await stat(dmg)).size);

  const sums = (await readFile(join(out, "SHA256SUMS"), "utf8")).trim().split("\n");
  assert.equal(sums.length, 7);
  for (const line of sums) {
    const [hash, name] = line.split("  ");
    assert.equal(hash, sha(await readFile(join(out, name))), name);
  }
  const recorded = JSON.parse(await readFile(join(out, "release-provenance.json"), "utf8"));
  assert.equal(recorded.source.commit, COMMIT);
  assert.equal(recorded.feed.signed, true);
  assert.equal(recorded.licenseGate.status, "skipped");
  assert.equal(recorded.sbom.reviewRequired.length, JSON.parse(await readFile(join(ROOT, "third-party/inventory.json"), "utf8")).reviewRequired.length);
  assert.equal(recorded.notices["NOTICE.md"], sha(await readFile(join(ROOT, "NOTICE.md"))));
  const sbom = JSON.parse(await readFile(join(out, "sbom.cdx.json"), "utf8"));
  assert.equal(sbom.bomFormat, "CycloneDX");
  assert.equal(recorded.sbom.sha256, sha(await readFile(join(out, "sbom.cdx.json"))));

  assert.deepEqual(recorded.distribution, { channel: "github-releases", assetBaseUrl: null });
  assert.equal(recorded.feed.publicKey, publicKey);
  const steps = await readFile(join(out, "OWNER-STEPS.md"), "utf8");
  assert.match(steps, new RegExp(`gh release create "v${version.replaceAll(".", "\\.")}" --repo "PhilipJohnBasile/orvlet"`));
  assert.match(steps, /notarytool submit/);
  assert.doesNotMatch(steps, /sign the update feed/);
  assert.doesNotMatch(steps, /binary mirror/);
  assert.ok(steps.includes(`"${join(out, `Orvlet-${version}-darwin-arm64.dmg`)}"`), "the GitHub release carries the disk image");
  assert.ok(steps.includes(`pnpm release:verify-public --feed-url "https://github.com/PhilipJohnBasile/orvlet/releases/latest/download/orvlet-release-feed.json"`));
  assert.ok(steps.includes(`--public-key "${publicKey}" --version "${version}"`));
  assert.doesNotMatch(JSON.stringify(recorded) + steps, /linux/i);
});

test("the provenance names the public repository when it stages from the public source copy", async () => {
  const canonical = await stageRelease(base(join(dir, "stage-canonical")));
  const publicCopy = existsSync(join(ROOT, "export-manifest.json"));
  const expected = publicCopy ? "https://github.com/PhilipJohnBasile/orvlet" : "private canonical repository";
  assert.equal(canonical.source.repository, expected);

  const root = join(dir, "public-copy");
  await mkdir(join(root, "third-party"), { recursive: true });
  for (const file of ["LICENSE", "NOTICE.md", "THIRD-PARTY-NOTICES.md", "TRADEMARK.md", "package.json", "third-party/inventory.json"]) {
    await copyFile(join(ROOT, file), join(root, file));
  }
  await writeFile(join(root, "export-manifest.json"), "{}\n");
  const staged = await stageRelease({ ...base(join(dir, "stage-public-copy")), root });
  assert.equal(staged.source.repository, "https://github.com/PhilipJohnBasile/orvlet");
  assert.equal(staged.source.commit, COMMIT);
});

test("an unsigned stage says so and the owner steps ask for the key", async () => {
  const out = join(dir, "stage-unsigned");
  const provenance = await stageRelease({ ...base(out), zip: undefined });
  assert.equal(provenance.feed.signed, false);
  assert.equal(provenance.feed.publicKey, undefined);
  assert.equal(provenance.assets.length, 1);
  const steps = await readFile(join(out, "OWNER-STEPS.md"), "utf8");
  assert.match(steps, /sign the update feed/);
  assert.match(steps, /--public-key "<base64 release feed public key>"/);
});

test("a private stage has local verification instructions and no publication command", async () => {
  const out = join(dir, "stage-private");
  await stageRelease({ ...base(out), privateStage: true });
  const recorded = JSON.parse(await readFile(join(out, "release-provenance.json"), "utf8"));
  assert.equal(recorded.publication, "private-hold");
  const steps = await readFile(join(out, "OWNER-STEPS.md"), "utf8");
  assert.match(steps, /Hold for owner approval/);
  assert.match(steps, /unsigned/);
  assert.match(steps, /shasum -a 256 -c SHA256SUMS/);
  assert.doesNotMatch(steps, /gh release|rclone|git push|https?:\/\/|--feed-key/iu);
});

test("a mirror stage writes <base>/<tag>/<asset> URLs behind the same signed feed and checksums", async () => {
  const github = join(dir, "stage-for-mirror-compare");
  const out = join(dir, "stage-mirror");
  await stageRelease({ ...base(github), feedKey: keyPath });
  const provenance = await stageRelease({ ...base(out), feedKey: keyPath, assetBaseUrl: "https://downloads.example.org/orvlet" });
  const version = provenance.version;
  const feedBytes = await readFile(join(out, "orvlet-release-feed.json"));
  const signature = await readFile(join(out, "orvlet-release-feed.json.sig"), "utf8");
  assert.equal(verifyReleaseFeedSignature(feedBytes, signature, publicKey), true);
  const changed = Buffer.from(feedBytes);
  changed[Math.floor(changed.length / 2)] ^= 0x01;
  assert.equal(verifyReleaseFeedSignature(changed, signature, publicKey), false);
  const feed = releaseFeedSchema.parse(JSON.parse(feedBytes.toString("utf8")));
  const mirrorAssets = feed.releases[0].assets;
  assert.deepEqual(mirrorAssets.map((asset) => asset.url), [
    `https://downloads.example.org/orvlet/v${version}/Orvlet-${version}-darwin-arm64.dmg`,
    `https://downloads.example.org/orvlet/v${version}/Orvlet-${version}-darwin-arm64.zip`,
  ]);
  // Same bytes as the GitHub Releases stage: only the URLs differ.
  const githubFeed = releaseFeedSchema.parse(JSON.parse(await readFile(join(github, "orvlet-release-feed.json"), "utf8")));
  assert.deepEqual(mirrorAssets.map(({ sha256, size, kind }) => ({ sha256, size, kind })), githubFeed.releases[0].assets.map(({ sha256, size, kind }) => ({ sha256, size, kind })));
  assert.equal(mirrorAssets[0].sha256, sha(await readFile(dmg)));
  const sums = (await readFile(join(out, "SHA256SUMS"), "utf8")).trim().split("\n");
  assert.equal(sums.length, 7);
  for (const line of sums) {
    const [hash, name] = line.split("  ");
    assert.equal(hash, sha(await readFile(join(out, name))), name);
  }
  const recorded = JSON.parse(await readFile(join(out, "release-provenance.json"), "utf8"));
  assert.deepEqual(recorded.distribution, { channel: "mirror", assetBaseUrl: "https://downloads.example.org/orvlet/" });
  assert.equal(recorded.assets[0].url, mirrorAssets[0].url);
  assert.equal(recorded.feed.publicKey, publicKey);
  const steps = await readFile(join(out, "OWNER-STEPS.md"), "utf8");
  assert.match(steps, /## Upload to the binary mirror \(before publishing the feed\)/);
  assert.ok(steps.includes(`https://downloads.example.org/orvlet/v${version}/Orvlet-${version}-darwin-arm64.dmg`));
  assert.ok(steps.includes(`rclone copy "${out}" "<remote>:<bucket>/<prefix>/v${version}/" --exclude OWNER-STEPS.md`));
  const publish = steps.slice(steps.indexOf("gh release create"), steps.indexOf("## After publishing"));
  assert.doesNotMatch(publish, /darwin-arm64\.(?:dmg|zip)/, "the GitHub release of a mirror stage carries no binaries");
  assert.match(publish, /orvlet-release-feed\.json\.sig/);
  assert.match(publish, /SHA256SUMS/);
  assert.ok(steps.includes(`--public-key "${publicKey}"`));
  assert.match(steps, /--trust-host <host>/);
});

test("--asset-base-url accepts only https bases and normalizes the trailing slash", async () => {
  assert.equal(parseAssetBaseUrl("https://downloads.example.org/orvlet"), "https://downloads.example.org/orvlet/");
  assert.equal(parseAssetBaseUrl("https://downloads.example.org"), "https://downloads.example.org/");
  assert.equal(parseAssetBaseUrl(" https://pub-0123.r2.dev/orvlet/ "), "https://pub-0123.r2.dev/orvlet/");
  const refused: Array<[string, RegExp]> = [
    ["http://downloads.example.org/orvlet/", /must use https/],
    ["http://127.0.0.1:8080/orvlet/", /must use https/],
    ["ftp://downloads.example.org/", /must use https/],
    ["https://user:secret@downloads.example.org/", /user name or password/],
    ["https://downloads.example.org/orvlet/?token=1", /query or fragment/],
    ["https://downloads.example.org/orvlet/#x", /query or fragment/],
    ["downloads.example.org/orvlet", /not a valid URL/],
    ["", /needs an https URL/],
    [`https://downloads.example.org/${"a".repeat(1100)}`, /1,024 characters/],
  ];
  for (const [value, message] of refused) {
    assert.throws(() => parseAssetBaseUrl(value), message, value);
    const out = join(dir, `refused-base-${Math.random().toString(16).slice(2)}`);
    await assert.rejects(stageRelease({ ...base(out), assetBaseUrl: value }), message);
    assert.equal(await stat(out).catch(() => null), null, `${value} left output`);
  }
});

test("previous feed history is kept and a reused version is refused", () => {
  const entry = { version: "2026.10.20.1", publishedAt: "x", assets: [] };
  const merged = mergeFeed({ schema: 1, product: "orvlet", releases: [{ version: "2026.10.17.1", publishedAt: "y", assets: [] }] }, entry);
  assert.deepEqual(merged.releases.map((r: { version: string }) => r.version), ["2026.10.20.1", "2026.10.17.1"]);
  assert.throws(() => mergeFeed(merged, entry), /never reused/);
  assert.throws(() => mergeFeed({ schema: 2, product: "orvlet", releases: [] }, entry), /schema-1/);
});

test("refusals leave nothing staged", async () => {
  const reviewRoot = join(dir, "review-source");
  await mkdir(join(reviewRoot, "third-party"), { recursive: true });
  await writeFile(join(reviewRoot, "package.json"), await readFile(join(ROOT, "package.json")));
  await writeFile(join(reviewRoot, "third-party", "inventory.json"), JSON.stringify({ reviewRequired: [{ id: "fixture" }] }));
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ root: reviewRoot, allowReviewRequired: false }, /need license review/],
    [{ dirty: true }, /uncommitted changes/],
    [{ sourceCommit: "HEAD" }, /full SHA/],
    [{ releasesRepo: "not a repo" }, /owner\/name/],
    [{ dmg: zip }, /koly/],
    [{ zip: dmg }, /not a ZIP/],
    [{ dmg: join(dir, "missing.dmg") }, /not found/],
    [{ requireNotarized: true, readNotarization: () => ({ stapled: false, codesignValid: true }) }, /notarization/],
  ];
  for (const [override, message] of cases) {
    const out = join(dir, `refused-${Math.random().toString(16).slice(2)}`);
    await assert.rejects(stageRelease({ ...base(out), ...override }), message);
    assert.equal(await stat(out).catch(() => null), null, `${message} left output`);
  }
  await assert.rejects(stageRelease({ ...base(join(ROOT, "tmp-stage")) }), /outside the repository/);
  const link = join(dir, "link.dmg");
  await symlink(dmg, link);
  await assert.rejects(checkAsset(link, "desktop-dmg"), /regular file/);
});

test("a notarized stage records the verified ticket and drops the notarize step", async () => {
  const out = join(dir, "stage-notarized");
  const provenance = await stageRelease({
    ...base(out), feedKey: keyPath, requireNotarized: true,
    readNotarization: () => ({ stapled: true, codesignValid: true, teamIdentifier: "TEAMID1234", authority: "Developer ID Application: Example" }),
  });
  assert.equal(provenance.notarization.teamIdentifier, "TEAMID1234");
  assert.doesNotMatch(await readFile(join(out, "OWNER-STEPS.md"), "utf8"), /notarytool/);
});

test("refuses signing for the official repo when OFFICIAL_RELEASE_FEED.publicKey is empty or mismatched", async () => {
  const emptyRoot = join(dir, "empty-key-root");
  await mkdir(join(emptyRoot, "packages", "shared", "src"), { recursive: true });
  await mkdir(join(emptyRoot, "third-party"), { recursive: true });
  await writeFile(join(emptyRoot, "package.json"), await readFile(join(ROOT, "package.json")));
  await writeFile(join(emptyRoot, "third-party", "inventory.json"), JSON.stringify({ reviewRequired: [], packages: [] }));
  await writeFile(
    join(emptyRoot, "packages", "shared", "src", "release-feed.ts"),
    'export const OFFICIAL_RELEASE_FEED = { url: "https://example.invalid/feed.json", publicKey: "" } as const;\n',
  );
  await assert.rejects(
    stageRelease({ ...base(join(dir, "stage-empty-key")), root: emptyRoot, feedKey: keyPath, allowUnmatchedFeedKey: false }),
    /empty OFFICIAL_RELEASE_FEED\.publicKey/u,
  );

  const wrongKeyRoot = join(dir, "wrong-key-root");
  await mkdir(join(wrongKeyRoot, "packages", "shared", "src"), { recursive: true });
  await mkdir(join(wrongKeyRoot, "third-party"), { recursive: true });
  await writeFile(join(wrongKeyRoot, "package.json"), await readFile(join(ROOT, "package.json")));
  await writeFile(join(wrongKeyRoot, "third-party", "inventory.json"), JSON.stringify({ reviewRequired: [], packages: [] }));
  const otherPair = generateKeyPairSync("ed25519");
  const otherPublicKey = otherPair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
  await writeFile(
    join(wrongKeyRoot, "packages", "shared", "src", "release-feed.ts"),
    `export const OFFICIAL_RELEASE_FEED = { url: "https://example.invalid/feed.json", publicKey: "${otherPublicKey}" } as const;\n`,
  );
  await assert.rejects(
    stageRelease({ ...base(join(dir, "stage-wrong-key")), root: wrongKeyRoot, feedKey: keyPath, allowUnmatchedFeedKey: false }),
    /does not match OFFICIAL_RELEASE_FEED\.publicKey/u,
  );
});

test("strict license gate runs check --strict by default and refuses drifted inventory with nothing staged", async () => {
  const out = join(dir, "stage-strict-license");
  const provenance = await stageRelease({
    ...base(out),
    skipLicenseCheck: false,
    allowReviewRequired: false,
  });
  assert.deepEqual(provenance.licenseGate, {
    status: "passed",
    command: "node scripts/licenses.mjs check --strict",
  });

  const driftRoot = join(dir, "drift-source");
  await mkdir(join(driftRoot, "third-party"), { recursive: true });
  await mkdir(join(driftRoot, "scripts"), { recursive: true });
  await writeFile(join(driftRoot, "package.json"), await readFile(join(ROOT, "package.json")));
  await writeFile(join(driftRoot, "third-party", "inventory.json"), JSON.stringify({ reviewRequired: [], packages: [] }));
  await writeFile(
    join(driftRoot, "scripts", "licenses.mjs"),
    'if (!process.argv.includes("--strict")) process.exit(9);\nconsole.error("Error: Third-party input changed: fixture.ts. Run node scripts/licenses.mjs notices");\nprocess.exit(1);\n',
  );
  const driftOut = join(dir, "stage-drift-refused");
  await assert.rejects(
    stageRelease({
      ...base(driftOut),
      root: driftRoot,
      skipLicenseCheck: false,
      allowReviewRequired: false,
    }),
    /license gate failed \(node scripts\/licenses\.mjs check --strict\): Error: Third-party input changed: fixture\.ts/u,
  );
  assert.equal(await stat(driftOut).catch(() => null), null, "inventory drift refusal leaves no output");
});

test("CLI usage errors exit 2 and runtime refusals exit 1 with nothing staged", () => {
  const script = join(ROOT, "scripts", "release-stage.mjs");
  const usage = spawnSync(process.execPath, [script, "--out", join(dir, "cli-x")], { encoding: "utf8" });
  assert.equal(usage.status, 2);
  const refused = spawnSync(process.execPath, [script, "--dmg", zip, "--out", join(dir, "cli-y"), "--skip-license-check", "--allow-dirty", "--allow-review-required"], { encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /koly[\s\S]*Nothing was staged/);
  const plainHttp = spawnSync(process.execPath, [script, "--dmg", dmg, "--out", join(dir, "cli-z"), "--asset-base-url", "http://downloads.example.org/"], { encoding: "utf8" });
  assert.equal(plainHttp.status, 1);
  assert.match(plainHttp.stderr, /--asset-base-url must use https[\s\S]*Nothing was staged/);
  assert.equal(spawnSync(process.execPath, [script, "--dmg", dmg, "--out", join(dir, "cli-w"), "--asset-base-url"], { encoding: "utf8" }).status, 2);
});

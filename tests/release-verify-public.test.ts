// Run with: pnpm exec tsx --test tests/release-verify-public.test.ts
// Row 1605 (specs/release-distribution.md, "Anonymous post-publish verification"):
// scripts/release-verify-public.mjs checks a published release the way an anonymous visitor gets it.
// Every case runs against loopback servers that stand in for github.com, GitHub's release assets
// host, an object-storage mirror, its CDN and the website, serving a real `stageRelease` output
// signed with a throwaway key. Network-free: the verifier refuses any origin that is not mapped to
// this Mac in a local-fixture run, and the fixture fetch refuses unmapped origins too.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
// @ts-expect-error -- plain ESM repository script without type declarations
import { stageRelease } from "../scripts/release-stage.mjs";
import {
  USER_AGENT,
  UsageError,
  parseHeadersFile,
  parseOriginMap,
  parseSha256Sums,
  rangeWindow,
  verifyPublicRelease,
  // @ts-expect-error -- plain ESM repository script without type declarations
} from "../scripts/release-verify-public.mjs";
import { LOGICAL, startReleaseHosts, type FixtureMode, type RecordedRequest } from "./fixtures/release-public-hosts.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "example-owner/orvlet-releases";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const FEED_PATH = `/${REPO}/releases/latest/download/orvlet-release-feed.json`;
const FEED_URL = `${LOGICAL.github}${FEED_PATH}`;
let dir = "";
let githubStage = "";
let mirrorStage = "";
let publicKey = "";
let version = "";
let tag = "";
let dmgName = "";
let zipName = "";
let websiteHeaders: Record<string, string> = {};

interface Receipt {
  result: string;
  scope: string;
  failures: string[];
  warnings: string[];
  feed: { signatureValid: boolean; schemaValid: boolean; newestVersion: string } | null;
  release: { version: string } | null;
  sums: { feedMatches: boolean; signatureMatches: boolean; entries: number } | null;
  assets: Array<{
    name: string; status: number; size: number; finalHost: string; matchesFeed: boolean; matchesSums: boolean;
    acceptRanges: string | null;
    range?: { status: number; contentRange: string; bytesMatch: boolean; acceptRangesAdvertised: boolean };
  }>;
  files: Array<{ name: string; status: number; matchesSums: boolean; provenanceMatches?: boolean }>;
  website: { status: number; https: boolean; hsts: { source: string | null }; headersMissing: string[] } | null;
  requests: Array<{ purpose: string; url: string; hops: Array<{ url: string; status: number }>; refusedRedirect?: string; headerNames: string[] }>;
  anonymous: { headerNamesSetByTool: string[]; authorizationSent: boolean; cookieSent: boolean };
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-verify-public-"));
  // Random bytes so a misplaced range window could never match by accident.
  const image = randomBytes(300 * 1024);
  image.write("koly", image.length - 512, "latin1");
  await writeFile(join(dir, "Orvlet.dmg"), image);
  await writeFile(join(dir, "Orvlet.zip"), Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), randomBytes(150 * 1024)]));
  const pair = generateKeyPairSync("ed25519");
  await writeFile(join(dir, "throwaway-feed-key.pem"), pair.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  publicKey = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
  const common = {
    root: ROOT, dmg: join(dir, "Orvlet.dmg"), zip: join(dir, "Orvlet.zip"), feedKey: join(dir, "throwaway-feed-key.pem"),
    releasesRepo: REPO, sourceCommit: COMMIT, dirty: false, skipLicenseCheck: true, allowReviewRequired: true,
    publishedAt: "2026-10-20T12:00:00.000Z",
  };
  githubStage = join(dir, "stage-github");
  mirrorStage = join(dir, "stage-mirror");
  const provenance = await stageRelease({ ...common, out: githubStage });
  await stageRelease({ ...common, out: mirrorStage, assetBaseUrl: "https://mirror.example.test/orvlet/" });
  version = provenance.version;
  tag = provenance.tag;
  dmgName = `Orvlet-${version}-darwin-arm64.dmg`;
  zipName = `Orvlet-${version}-darwin-arm64.zip`;
  // The values the website's _headers file declares for every page (or canonical fallback in public source clones without website/).
  const fallbackHeaders: Record<string, string> = {
    "Cache-Control": "public, max-age=0, must-revalidate, no-transform",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
    "Cross-Origin-Opener-Policy": "same-origin",
  };
  const headersText = await readFile(join(ROOT, "website", "public", "_headers"), "utf8").catch(() => null);
  if (headersText) {
    const block = headersText.split(/\n(?=\S)/u).find((part) => part.startsWith("/*\n")) ?? "";
    for (const line of block.split("\n").slice(1)) {
      const match = /^\s+([A-Za-z-]+):\s*(.+)$/u.exec(line);
      if (match) websiteHeaders[match[1]] = match[2];
    }
  } else {
    Object.assign(websiteHeaders, fallbackHeaders);
  }
});
after(() => rm(dir, { recursive: true, force: true }));

async function verifyAgainst(
  stageDir: string,
  mode: FixtureMode = {},
  extra: Record<string, unknown> = {},
  githubFiles?: string[],
): Promise<{ receipt: Receipt; requests: RecordedRequest[]; physical: string[] }> {
  const hosts = await startReleaseHosts({ dir: stageDir, repo: REPO, tag, mode, ...(githubFiles ? { githubFiles } : {}) });
  const physical: string[] = [];
  try {
    const receipt = (await verifyPublicRelease({
      feedUrl: FEED_URL,
      publicKey,
      originMap: hosts.originMap,
      fetch: (url: string, init: RequestInit) => {
        physical.push(url);
        return globalThis.fetch(url, init);
      },
      ...extra,
    })) as Receipt;
    return { receipt, requests: hosts.requests, physical };
  } finally {
    await hosts.close();
  }
}

function assertAnonymous(requests: RecordedRequest[]): void {
  assert.ok(requests.length > 0);
  for (const request of requests) {
    assert.equal(request.method, "GET", request.url);
    for (const header of ["authorization", "cookie", "proxy-authorization"]) {
      assert.equal(request.headers[header], undefined, `${header} on ${request.host}${request.url}`);
    }
    assert.equal(request.headers["user-agent"], USER_AGENT);
  }
}

test("a GitHub-shaped release verifies anonymously: signed feed, checksums, every asset, ranges", async () => {
  const { receipt, requests } = await verifyAgainst(githubStage);
  assert.deepEqual(receipt.failures, []);
  assert.equal(receipt.result, "pass");
  assert.equal(receipt.scope, "local-fixture");
  assert.equal(receipt.feed?.signatureValid, true);
  assert.equal(receipt.feed?.schemaValid, true);
  assert.equal(receipt.release?.version, version);
  assert.equal(receipt.sums?.feedMatches, true);
  assert.equal(receipt.sums?.signatureMatches, true);
  assert.deepEqual(receipt.assets.map((asset) => asset.name).sort(), [dmgName, zipName].sort());
  for (const asset of receipt.assets) {
    assert.equal(asset.status, 200);
    assert.equal(asset.finalHost, "release-assets.githubusercontent.com");
    assert.equal(asset.matchesFeed && asset.matchesSums, true, asset.name);
    assert.equal(asset.acceptRanges, "bytes");
    assert.equal(asset.range?.status, 206);
    const window = rangeWindow(asset.size);
    assert.equal(asset.range?.contentRange, `bytes ${window.start}-${window.end}/${asset.size}`);
    assert.equal(asset.range?.bytesMatch, true);
  }
  assert.deepEqual(receipt.files.map((file) => file.name).sort(), ["RELEASE-NOTES.md", "release-provenance.json", "sbom.cdx.json"]);
  assert.ok(receipt.files.every((file) => file.status === 200 && file.matchesSums));
  assert.equal(receipt.files.find((file) => file.name === "release-provenance.json")?.provenanceMatches, true);
  // latest/download → releases/download/<tag> → the assets host, as GitHub does.
  const feedRequest = receipt.requests.find((request) => request.purpose === "feed")!;
  assert.deepEqual(feedRequest.hops.map((hop) => [new URL(hop.url).host, hop.status]), [
    ["github.com", 302], ["github.com", 302], ["release-assets.githubusercontent.com", 200],
  ]);
  assert.deepEqual(receipt.anonymous.headerNamesSetByTool, ["accept-encoding", "range", "user-agent"]);
  assert.equal(receipt.anonymous.authorizationSent, false);
  assert.equal(receipt.anonymous.cookieSent, false);
  assertAnonymous(requests);
});

test("one changed asset byte fails the signed SHA-256 and SHA256SUMS", async () => {
  const { receipt } = await verifyAgainst(githubStage, { tamperAsset: dmgName });
  assert.equal(receipt.result, "fail");
  const dmg = receipt.assets.find((asset) => asset.name === dmgName)!;
  assert.equal(dmg.matchesFeed, false);
  assert.equal(dmg.matchesSums, false);
  assert.ok(receipt.failures.some((failure) => new RegExp(`asset ${dmgName.replaceAll(".", "\\.")}: SHA-256 [0-9a-f]{64} does not match the signed feed`, "u").test(failure)), receipt.failures.join("\n"));
  assert.ok(receipt.failures.every((failure) => !failure.includes(zipName)), "the untouched asset still verifies");
});

test("one changed feed byte fails the signature and nothing in the feed is fetched", async () => {
  const { receipt, requests } = await verifyAgainst(githubStage, { tamperFeed: true });
  assert.equal(receipt.result, "fail");
  assert.equal(receipt.feed?.signatureValid, false);
  assert.match(receipt.failures.join("\n"), /signature does not verify with --public-key; nothing in the feed was trusted/u);
  assert.deepEqual(receipt.assets, []);
  assert.ok(requests.every((request) => !request.url.includes("darwin-arm64") && !request.url.includes(Buffer.from(dmgName).toString("hex"))));
});

test("a host that ignores Range fails resumable delivery for every asset", async () => {
  const { receipt } = await verifyAgainst(githubStage, { noRange: true });
  assert.equal(receipt.result, "fail");
  for (const asset of receipt.assets) {
    assert.equal(asset.matchesFeed, true, "the full download still verifies");
    assert.equal(asset.range?.status, 200);
    assert.ok(receipt.failures.includes(`asset ${asset.name}: a Range request answered HTTP 200, not 206: the host does not offer resumable downloads`), receipt.failures.join("\n"));
  }
  // A 206 with the right Content-Range but the wrong bytes is not resumable delivery either.
  const shifted = await verifyAgainst(githubStage, { rangeShift: 7 });
  assert.equal(shifted.receipt.result, "fail");
  for (const asset of shifted.receipt.assets) {
    assert.equal(asset.range?.status, 206);
    assert.equal(asset.range?.bytesMatch, false);
    assert.ok(shifted.receipt.failures.includes(`asset ${asset.name}: the 206 bytes differ from the same bytes of the verified download`), shifted.receipt.failures.join("\n"));
  }
});

test("a redirect to an untrusted host is refused before it is requested", async () => {
  const { receipt, physical } = await verifyAgainst(githubStage, { untrustedRedirect: dmgName });
  assert.equal(receipt.result, "fail");
  assert.ok(receipt.failures.includes(`asset ${dmgName}: redirect to an untrusted address (downloads.example.net) was refused and not requested`), receipt.failures.join("\n"));
  assert.ok(receipt.requests.some((request) => request.refusedRedirect?.startsWith("https://downloads.example.net/")));
  assert.ok(physical.every((url) => url.startsWith("http://127.0.0.1:")), "every request stayed on this Mac");
  assert.ok(physical.every((url) => !url.includes("downloads.example.net")));
});

test("a mirror stage verifies with the binaries from the mirror and the feed on GitHub", async () => {
  const githubFiles = (await readdir(mirrorStage)).filter((name) => !name.endsWith(".dmg") && !name.endsWith(".zip") && name !== "OWNER-STEPS.md");
  const { receipt, requests } = await verifyAgainst(mirrorStage, {}, {}, githubFiles);
  assert.deepEqual(receipt.failures, []);
  assert.equal(receipt.result, "pass");
  for (const asset of receipt.assets) {
    assert.equal(asset.finalHost, "mirror.example.test");
    assert.equal(asset.range?.bytesMatch, true);
  }
  assert.ok(requests.filter((request) => request.host === "mirror.example.test").length >= 4);
  assert.ok(requests.filter((request) => request.host === "github.com").every((request) => !/\.(?:dmg|zip)$/u.test(request.url)));
  assertAnonymous(requests);
});

test("a mirror that redirects to its CDN passes only with --trust-host", async () => {
  const githubFiles = (await readdir(mirrorStage)).filter((name) => !name.endsWith(".dmg") && !name.endsWith(".zip"));
  const refused = await verifyAgainst(mirrorStage, { mirrorCdnRedirect: true }, {}, githubFiles);
  assert.equal(refused.receipt.result, "fail");
  assert.match(refused.receipt.failures.join("\n"), /redirect to an untrusted address \(cdn\.example-cdn\.test\) was refused/u);
  const trusted = await verifyAgainst(mirrorStage, { mirrorCdnRedirect: true }, { trustHosts: ["cdn.example-cdn.test"] }, githubFiles);
  assert.deepEqual(trusted.receipt.failures, []);
  assert.ok(trusted.receipt.assets.every((asset) => asset.finalHost === "cdn.example-cdn.test"));
});

test("the website check: HTTPS, HSTS and the _headers security headers", async () => {
  const headersRaw = await readFile(join(ROOT, "website", "public", "_headers"), "utf8").catch(() => null);
  const declared = headersRaw
    ? parseHeadersFile(headersRaw)
    : Object.keys(websiteHeaders).map((name) => name.toLowerCase());
  assert.ok(declared.includes("strict-transport-security") && declared.includes("content-security-policy"));
  assert.deepEqual(Object.keys(websiteHeaders).map((name) => name.toLowerCase()).sort(), [...declared].sort());

  const served = await verifyAgainst(githubStage, { websiteHeaders }, { websiteUrl: "https://orvlet.app/" });
  assert.deepEqual(served.receipt.failures, []);
  assert.deepEqual(served.receipt.warnings, []);
  assert.equal(served.receipt.website?.status, 200);
  assert.equal(served.receipt.website?.hsts.source, "header");

  // GitHub Pages: no _headers applied; .app is HSTS-preloaded as a whole.
  const bare = await verifyAgainst(githubStage, { websiteHeaders: {} }, { websiteUrl: "https://orvlet.app/" });
  assert.equal(bare.receipt.result, "pass");
  assert.equal(bare.receipt.website?.hsts.source, "preloaded-tld");
  assert.deepEqual([...(bare.receipt.website?.headersMissing ?? [])].sort(), [...declared].sort());
  assert.match(bare.receipt.warnings.join("\n"), /GitHub Pages does not apply _headers/u);

  const strict = await verifyAgainst(githubStage, { websiteHeaders: {} }, { websiteUrl: "https://orvlet.app/", requireWebsiteHeaders: true });
  assert.equal(strict.receipt.result, "fail");
  assert.match(strict.receipt.failures.join("\n"), /website: headers declared in website\/public\/_headers are not served/u);
});

test("a loopback feed without any origin mapping is still recorded as a local-fixture run", async () => {
  const hosts = await startReleaseHosts({ dir: githubStage, repo: REPO, tag, mode: { githubDirect: true } });
  try {
    const receipt = (await verifyPublicRelease({ feedUrl: `${hosts.loopback.github}${FEED_PATH}`, publicKey, fetch: hosts.fetch })) as Receipt;
    assert.deepEqual(receipt.failures, []);
    assert.equal(receipt.scope, "local-fixture");
  } finally {
    await hosts.close();
  }
});

test("usage errors and parsers refuse bad input", async () => {
  const reject = (options: Record<string, unknown>, message: RegExp) =>
    assert.rejects(verifyPublicRelease({ feedUrl: FEED_URL, publicKey, ...options }), (error: unknown) => error instanceof UsageError && message.test((error as Error).message));
  await reject({ feedUrl: "http://example.com/feed.json" }, /--feed-url must be https/u);
  await reject({ feedUrl: "https://user:secret@example.com/feed.json" }, /--feed-url must be https/u);
  await reject({ publicKey: "not-a-key" }, /--public-key/u);
  await reject({ websiteUrl: "http://orvlet.app/" }, /--website-url must be an https URL/u);
  await reject({ trustHosts: ["https://cdn.example.com"] }, /--trust-host/u);
  await reject({ timeoutSeconds: 0 }, /--timeout-seconds/u);
  assert.throws(() => parseOriginMap(["https://github.com=http://example.com:8080"]), /loopback http origin/u);
  assert.throws(() => parseOriginMap(["http://github.com=http://127.0.0.1:9"]), /https origin/u);
  assert.throws(() => parseOriginMap(["https://github.com/path=http://127.0.0.1:9"]), /https origin with no path/u);
  assert.equal(parseOriginMap(["https://github.com=http://127.0.0.1:9"]).get("https://github.com"), "http://127.0.0.1:9");
  assert.throws(() => parseSha256Sums(`${"a".repeat(64)}  ../etc/passwd\n`), /unsafe file/u);
  assert.throws(() => parseSha256Sums(`${"a".repeat(64)}  x\n${"b".repeat(64)}  x\n`), /twice/u);
  assert.throws(() => parseSha256Sums("not a sum line\n"), /line 1/u);
  assert.equal(parseSha256Sums(`${"a".repeat(64)}  x\n${"b".repeat(64)} *y\n`).get("y"), "b".repeat(64));
  assert.deepEqual(rangeWindow(1), { start: 0, end: 0 });
  assert.deepEqual(rangeWindow(10), { start: 5, end: 9 });
  assert.deepEqual(rangeWindow(1_000_000), { start: 500_000, end: 565_535 });
});

function runCli(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--import", import.meta.resolve("tsx"), join(ROOT, "scripts", "release-verify-public.mjs"), ...args], {
      cwd: dir, env: { ...process.env, ...env }, encoding: "utf8",
    }, (error, stdout, stderr) => resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr }));
  });
}

test("CLI: exit 0 with a receipt, 1 on a failed check, 2 on usage; tokens in the environment are never sent", async () => {
  const hosts = await startReleaseHosts({ dir: githubStage, repo: REPO, tag });
  try {
    const receiptPath = join(dir, "cli-receipt.json");
    const maps = hosts.mapArgs.flatMap((value) => ["--map-origin", value]);
    const tokens = { GITHUB_TOKEN: "ghp_should_never_be_sent", GH_TOKEN: "gho_should_never_be_sent" };
    const ok = await runCli(["--feed-url", FEED_URL, "--public-key", publicKey, "--receipt", receiptPath, ...maps], tokens);
    assert.equal(ok.code, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, new RegExp(`PASS release ${version.replaceAll(".", "\\.")} \\(scope local-fixture\\)`, "u"));
    const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as Receipt;
    assert.equal(receipt.result, "pass");
    assert.equal(receipt.assets.length, 2);
    assertAnonymous(hosts.requests);
    assert.ok(!JSON.stringify(hosts.requests).includes("should_never_be_sent"));

    hosts.mode.tamperAsset = zipName;
    const failed = await runCli(["--feed-url", FEED_URL, "--public-key", publicKey, "--receipt", join(dir, "cli-failed.json"), ...maps]);
    assert.equal(failed.code, 1);
    assert.match(failed.stdout, new RegExp(`FAIL asset ${zipName.replaceAll(".", "\\.")}: SHA-256`, "u"));
    assert.equal(JSON.parse(await readFile(join(dir, "cli-failed.json"), "utf8")).result, "fail");

    const usage = await runCli(["--feed-url", FEED_URL]);
    assert.equal(usage.code, 2);
    const badMap = await runCli(["--feed-url", FEED_URL, "--public-key", publicKey, "--map-origin", "https://github.com=https://example.com"]);
    assert.equal(badMap.code, 2);
    assert.match(badMap.stderr, /loopback http origin/u);
    assert.equal(await stat(join(dir, "release-verify-public-receipt.json")).catch(() => null), null, "usage errors write no receipt");
  } finally {
    await hosts.close();
  }
});

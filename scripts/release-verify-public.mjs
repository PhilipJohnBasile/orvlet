#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Anonymous post-publish verification of one release (specs/release-distribution.md, "Anonymous
// post-publish verification"). Read-only: plain GET requests with no Authorization, Cookie or token,
// no retries, nothing uploaded or published. Writes only its JSON receipt.
//
//   pnpm release:verify-public --feed-url <url> --public-key <base64>
//     [--sums-url <url>] [--version <version>] [--trust-host <host>]...
//     [--website-url <https://...>] [--require-website-headers]
//     [--receipt <file.json>] [--timeout-seconds <n>]
//     [--map-origin <https://host>=<http://127.0.0.1:port>]...
//
// Exit 0 when every check passed, 1 when one failed, 2 for usage errors. Runs under tsx (the package
// script does this) because it uses the app's own feed verifier and schema from packages/shared.
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  USER_AGENT,
  UsageError,
  checkAsset,
  checkWebsite,
  createAnonymousClient,
  lastSegment,
  parseHeadersFile,
  parseOriginMap,
  parseSha256Sums,
  sha256,
} from "./release-verify-public-lib.mjs";

export {
  GITHUB_RELEASE_HOSTS,
  HSTS_PRELOADED_TLDS,
  USER_AGENT,
  UsageError,
  parseHeadersFile,
  parseOriginMap,
  parseSha256Sums,
  rangeWindow,
} from "./release-verify-public-lib.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SUMS_MAX_BYTES = 64 * 1024;
const OTHER_FILE_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_SECONDS = 1800;

let app;
try {
  const feedModule = await import("../packages/shared/src/release-feed.ts");
  const nodeModule = await import("../packages/shared/src/release-feed-node.ts");
  app = { ...feedModule, verifyReleaseFeedSignature: nodeModule.verifyReleaseFeedSignature };
} catch (error) {
  process.stderr.write(
    "release-verify-public: run it with `pnpm release:verify-public …` (or `pnpm exec tsx scripts/release-verify-public.mjs …`);\n" +
      `it loads the app's feed verifier from packages/shared/src (${error instanceof Error ? error.message : String(error)}).\n`,
  );
  process.exit(2);
}

function normalizeOptions(options) {
  const feedUrl = String(options.feedUrl ?? "").trim();
  const publicKey = String(options.publicKey ?? "").trim();
  if (!feedUrl) throw new UsageError("--feed-url is required");
  if (!publicKey) throw new UsageError("--public-key is required");
  if (!app.isAllowedReleaseUrl(feedUrl)) throw new UsageError("--feed-url must be https (or http to this Mac) with no user name or password");
  if (!app.isValidReleasePublicKey(publicKey)) throw new UsageError("--public-key must be the base64 raw 32-byte Ed25519 public key");
  const sumsUrl = options.sumsUrl ? String(options.sumsUrl).trim() : new URL("SHA256SUMS", feedUrl).toString();
  if (!app.isAllowedReleaseUrl(sumsUrl)) throw new UsageError("--sums-url must be https (or http to this Mac) with no user name or password");
  const trustHosts = [];
  for (const host of options.trustHosts ?? []) {
    const value = String(host).trim().toLowerCase();
    if (!/^[a-z0-9.-]+(?::\d{1,5})?$/.test(value) || !value.includes(".")) throw new UsageError(`--trust-host must be a host name, got ${host}`);
    trustHosts.push(value);
  }
  let websiteUrl = null;
  if (options.websiteUrl) {
    websiteUrl = String(options.websiteUrl).trim();
    let parsed;
    try {
      parsed = new URL(websiteUrl);
    } catch {
      throw new UsageError(`--website-url is not a valid URL: ${websiteUrl}`);
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new UsageError("--website-url must be an https URL with no user name or password");
  }
  const originMap = options.originMap instanceof Map ? options.originMap : parseOriginMap(options.mapOrigins);
  const timeoutSeconds = options.timeoutSeconds === undefined ? DEFAULT_TIMEOUT_SECONDS : Number(options.timeoutSeconds);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 86_400) throw new UsageError("--timeout-seconds must be between 1 and 86400");
  return {
    feedUrl, publicKey, sumsUrl, trustHosts, websiteUrl, originMap,
    version: options.version ? String(options.version).trim() : null,
    requireWebsiteHeaders: options.requireWebsiteHeaders === true,
    timeoutMs: timeoutSeconds * 1000,
  };
}

/** Fetch `<feed>` and `<feed>.sig`, verify the signature, parse, pick the release. Null on failure. */
async function checkFeed(client, options, receipt, fail, warn) {
  const signatureUrl = app.releaseFeedSignatureUrl(options.feedUrl);
  let feedBytes;
  let signatureBytes;
  try {
    ({ bytes: feedBytes } = await client.fetchSmall(options.feedUrl, "feed", app.RELEASE_FEED_MAX_BYTES));
    ({ bytes: signatureBytes } = await client.fetchSmall(signatureUrl, "feed signature", app.RELEASE_FEED_SIGNATURE_MAX_BYTES));
  } catch (error) {
    fail(`feed: ${error.message}`);
    return null;
  }
  const signatureValid = app.verifyReleaseFeedSignature(feedBytes, signatureBytes.toString("utf8"), options.publicKey);
  receipt.feed = { url: options.feedUrl, signatureUrl, bytes: feedBytes.length, sha256: sha256(feedBytes), signatureValid, schemaValid: false };
  if (!signatureValid) {
    fail("feed: the Ed25519 signature does not verify with --public-key; nothing in the feed was trusted and no asset was checked");
    return null;
  }
  let feed;
  try {
    const parsed = app.releaseFeedSchema.safeParse(JSON.parse(feedBytes.toString("utf8")));
    if (!parsed.success) throw new Error("it does not match the app's release feed schema");
    feed = parsed.data;
  } catch (error) {
    fail(`feed: the signed feed is not usable (${error.message})`);
    return null;
  }
  receipt.feed.schemaValid = true;
  receipt.feed.releases = feed.releases.length;
  const newest = feed.releases.reduce((best, entry) => (!best || app.compareReleaseVersions(entry.version, best.version) > 0 ? entry : best), null);
  receipt.feed.newestVersion = newest?.version ?? null;
  const release = options.version ? feed.releases.find((entry) => entry.version === options.version) : newest;
  if (!release) {
    fail(options.version ? `feed: no release ${options.version} in the signed feed` : "feed: the signed feed lists no releases");
    return null;
  }
  if (options.version && newest && newest.version !== release.version) {
    warn(`--version ${release.version} is not the newest release in the feed (${newest.version})`);
  }
  if (!release.assets.length) fail(`release ${release.version}: the signed feed lists no assets`);
  receipt.release = { version: release.version, publishedAt: release.publishedAt, assets: release.assets.length };
  return { release, feedBytes, signatureBytes };
}

/** SHA256SUMS must list the feed and its signature with the hashes of the bytes fetched. */
async function checkSums(client, options, feedName, feedBytes, signatureBytes, receipt, fail) {
  let sums;
  try {
    const { bytes } = await client.fetchSmall(options.sumsUrl, "SHA256SUMS", SUMS_MAX_BYTES);
    sums = parseSha256Sums(bytes.toString("utf8"));
    receipt.sums = { url: options.sumsUrl, sha256: sha256(bytes), entries: sums.size };
  } catch (error) {
    fail(`SHA256SUMS: ${error.message}`);
    return null;
  }
  for (const [name, bytes, key] of [[feedName, feedBytes, "feedMatches"], [`${feedName}.sig`, signatureBytes, "signatureMatches"]]) {
    receipt.sums[key] = sums.get(name) === sha256(bytes);
    if (!sums.has(name)) fail(`SHA256SUMS does not list ${name}`);
    else if (!receipt.sums[key]) fail(`SHA256SUMS: ${name} does not match the bytes that were fetched`);
  }
  return sums;
}

/** Every other file in SHA256SUMS, next to it: 200 and its hash; provenance must match the feed. */
async function checkOtherFiles(client, options, sums, skip, release, receipt, fail) {
  for (const [name, listed] of sums) {
    if (skip.has(name)) continue;
    const file = { name, url: new URL(encodeURIComponent(name), options.sumsUrl).toString() };
    receipt.files.push(file);
    try {
      const { bytes, response } = await client.fetchSmall(file.url, `file ${name}`, OTHER_FILE_MAX_BYTES);
      Object.assign(file, { status: response.status, size: bytes.length, sha256: sha256(bytes) });
      file.matchesSums = file.sha256 === listed;
      if (!file.matchesSums) fail(`file ${name}: SHA-256 does not match SHA256SUMS`);
      if (name !== "release-provenance.json" || !file.matchesSums) continue;
      const provenance = JSON.parse(bytes.toString("utf8"));
      const problems = provenance.version === release.version ? [] : [`names version ${provenance.version}`];
      for (const asset of release.assets) {
        const assetName = lastSegment(asset.url);
        const recorded = (provenance.assets ?? []).find((item) => item.name === assetName);
        if (!recorded || recorded.sha256 !== asset.sha256 || recorded.size !== asset.size) problems.push(`does not record ${assetName} as signed`);
      }
      file.provenanceMatches = problems.length === 0;
      if (problems.length) fail(`file ${name}: ${problems.join("; ")}`);
    } catch (error) {
      file.error = error.message;
      fail(`file ${name}: ${error.message}`);
    }
  }
}

const DEFAULT_WEBSITE_HEADERS = Object.freeze([
  "cache-control",
  "content-security-policy",
  "x-content-type-options",
  "x-frame-options",
  "referrer-policy",
  "permissions-policy",
  "strict-transport-security",
  "cross-origin-opener-policy",
]);

async function loadExpectedWebsiteHeaders() {
  try {
    return parseHeadersFile(await readFile(join(ROOT, "website", "public", "_headers"), "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return [...DEFAULT_WEBSITE_HEADERS];
    }
    throw error;
  }
}

/**
 * Verify one published release anonymously. Returns the receipt (a failed check never throws;
 * invalid options throw UsageError). `fetch` is injectable for tests; the default is Node's.
 */
export async function verifyPublicRelease(rawOptions) {
  const options = normalizeOptions(rawOptions);
  const now = rawOptions.now ?? (() => new Date());
  const expectedHeaders = rawOptions.expectedWebsiteHeaders ?? (options.websiteUrl ? await loadExpectedWebsiteHeaders() : [...DEFAULT_WEBSITE_HEADERS]);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timed out after ${options.timeoutMs / 1000} s`)), options.timeoutMs);
  const receipt = {
    schema: 1, tool: "scripts/release-verify-public.mjs", userAgent: USER_AGENT,
    startedAt: now().toISOString(), finishedAt: null, scope: null,
    originMap: Object.fromEntries(options.originMap), feedUrl: options.feedUrl, publicKey: options.publicKey,
    sumsUrl: options.sumsUrl, trustHosts: options.trustHosts, anonymous: null, feed: null, release: null,
    sums: null, assets: [], files: [], website: null, requests: [], failures: [], warnings: [], result: "fail",
  };
  const fail = (message) => receipt.failures.push(message);
  const warn = (message) => receipt.warnings.push(message);
  const client = createAnonymousClient({
    fetchImpl: rawOptions.fetch ?? ((url, init) => globalThis.fetch(url, init)),
    originMap: options.originMap,
    trustHosts: options.trustHosts,
    signal: controller.signal,
    isAllowedReleaseUrl: app.isAllowedReleaseUrl,
    requests: receipt.requests,
  });
  try {
    const checked = await checkFeed(client, options, receipt, fail, warn);
    if (!checked) return receipt;
    const feedName = lastSegment(options.feedUrl);
    const sums = await checkSums(client, options, feedName, checked.feedBytes, checked.signatureBytes, receipt, fail);
    const skip = new Set([feedName, `${feedName}.sig`]);
    for (const asset of checked.release.assets) {
      skip.add(lastSegment(asset.url));
      receipt.assets.push(await checkAsset(client, asset, sums, fail));
    }
    if (sums) await checkOtherFiles(client, options, sums, skip, checked.release, receipt, fail);
    if (options.websiteUrl) {
      receipt.website = await checkWebsite(client, options.websiteUrl, { expectedHeaders, requireHeaders: options.requireWebsiteHeaders, fail, warn });
    }
    return receipt;
  } finally {
    clearTimeout(timer);
    const names = client.headerNames;
    receipt.anonymous = {
      headerNamesSetByTool: [...names].sort(),
      authorizationSent: names.has("authorization") || names.has("proxy-authorization"),
      cookieSent: names.has("cookie"),
      note: "Node's fetch adds only standard request headers (accept, accept-language, sec-fetch-mode) and keeps no cookies.",
    };
    // Only a run that never touched this Mac is evidence about the public release.
    receipt.scope = options.originMap.size || client.reachedThisMac() ? "local-fixture" : "public";
    receipt.finishedAt = now().toISOString();
    receipt.result = receipt.failures.length === 0 && receipt.feed?.signatureValid === true ? "pass" : "fail";
  }
}

export function parseArgs(argv) {
  const options = { trustHosts: [], mapOrigins: [] };
  const values = {
    "feed-url": "feedUrl", "public-key": "publicKey", "sums-url": "sumsUrl", version: "version",
    "website-url": "websiteUrl", receipt: "receipt", "timeout-seconds": "timeoutSeconds",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new UsageError(`unexpected argument ${arg}`);
    const key = arg.slice(2);
    if (key === "require-website-headers") { options.requireWebsiteHeaders = true; continue; }
    if (key === "help") { options.help = true; continue; }
    const value = argv[i + 1];
    if (!["trust-host", "map-origin", ...Object.keys(values)].includes(key)) throw new UsageError(`unknown option ${arg}`);
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
    i += 1;
    if (key === "trust-host") options.trustHosts.push(value);
    else if (key === "map-origin") options.mapOrigins.push(value);
    else options[values[key]] = value;
  }
  return options;
}

const USAGE = `Usage: pnpm release:verify-public --feed-url <url> --public-key <base64>
  [--sums-url <url>] [--version <version>] [--trust-host <host>]...
  [--website-url <https://...>] [--require-website-headers]
  [--receipt <file.json>] [--timeout-seconds <n>]
  [--map-origin <https://host>=<http://127.0.0.1:port>]...
See specs/release-distribution.md, "Anonymous post-publish verification".
`;

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(USAGE);
      return 0;
    }
    if (!options.feedUrl || !options.publicKey) throw new UsageError("--feed-url and --public-key are required");
  } catch (error) {
    process.stderr.write(`release-verify-public: ${error.message}\n${USAGE}`);
    return 2;
  }
  let receipt;
  try {
    receipt = await verifyPublicRelease(options);
  } catch (error) {
    process.stderr.write(`release-verify-public: ${error.message}\n${error instanceof UsageError ? USAGE : ""}`);
    return error instanceof UsageError ? 2 : 1;
  }
  const receiptPath = resolve(options.receipt ?? "release-verify-public-receipt.json");
  for (const asset of receipt.assets) {
    const ok = asset.matchesFeed && asset.matchesSums && asset.range?.bytesMatch && asset.range?.acceptRangesAdvertised;
    process.stdout.write(`${ok ? "PASS" : "FAIL"} asset ${asset.name} (${asset.size ?? "?"} bytes${asset.finalHost ? ` from ${asset.finalHost}` : ""})\n`);
  }
  for (const failure of receipt.failures) process.stdout.write(`FAIL ${failure}\n`);
  for (const warning of receipt.warnings) process.stdout.write(`WARN ${warning}\n`);
  try {
    await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`release-verify-public: the receipt could not be written: ${error.message}\n`);
    return 1;
  }
  process.stdout.write(`${receipt.result === "pass" ? "PASS" : "FAIL"} release ${receipt.release?.version ?? "?"} (scope ${receipt.scope}); receipt ${receiptPath}\n`);
  return receipt.result === "pass" ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}

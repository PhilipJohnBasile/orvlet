// Run with: pnpm exec tsx --test tests/release-feed-script-loopback.test.ts
// Rows 829/979/995 (specs/manual-in-app-updates.md, specs/cli-self-update.md): the owner tooling in
// scripts/release-feed.mjs itself, driven end to end with a throwaway key in a temp dir — keygen,
// asset, sign — against a signed feed served on 127.0.0.1, through the desktop update controller
// and `orvlet update`. Each fixture creates an independent test key. No external network.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  OFFICIAL_RELEASE_FEED,
  isValidReleasePublicKey,
  resolveReleaseFeedConfig,
} from "../packages/shared/src/release-feed.ts";
import { verifyReleaseFeedSignature } from "../packages/shared/src/release-feed-node.ts";
import { createDesktopUpdates } from "../packages/desktop/src/main/updates/desktopUpdates.ts";
import { runUpdateCommand } from "../apps/orvlet-cli/packages/cli/src/update-command.ts";

const execFileAsync = promisify(execFile);
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "release-feed.mjs");

async function runScript(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(process.execPath, [SCRIPT, ...args]);
  return stdout;
}

let server: Server;
let base = "";
const routes = new Map<string, string | Buffer>();

before(async () => {
  server = createServer((request, response) => {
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

/** keygen into a fresh temp dir; returns the printed public key and the private key path. */
async function keygen(): Promise<{ dir: string; publicKey: string; privatePath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-feed-key-"));
  const out = await runScript("keygen", dir);
  const privatePath = /^Private key: (.+)$/mu.exec(out)?.[1] ?? "";
  const publicKey = /^Public key: (.+)$/mu.exec(out)?.[1]?.trim() ?? "";
  return { dir, publicKey, privatePath };
}

/** Builds a feed with one 2.0.0 release, hashes the asset with the script, signs with the script. */
async function scriptSignedFeed(input: {
  dir: string;
  privatePath: string;
  assetName: string;
  assetBody: string;
  kind: "desktop-dmg" | "cli";
}): Promise<string> {
  const assetPath = join(input.dir, input.assetName);
  await writeFile(assetPath, input.assetBody);
  const { sha256, size } = JSON.parse(await runScript("asset", assetPath)) as { sha256: string; size: number };
  assert.equal(sha256, createHash("sha256").update(input.assetBody).digest("hex"), "script asset hash matches");
  assert.equal(size, Buffer.byteLength(input.assetBody), "script asset size matches");
  const feed = JSON.stringify({
    schema: 1,
    product: "orvlet",
    releases: [
      {
        version: "2.0.0",
        publishedAt: "2026-10-18",
        assets: [
          { kind: input.kind, platform: "darwin-arm64", url: `${base}/${input.assetName}`, sha256, size },
        ],
      },
    ],
  });
  const feedPath = join(input.dir, "orvlet-release-feed.json");
  await writeFile(feedPath, feed);
  await runScript("sign", feedPath, input.privatePath);
  return feed;
}

test("keygen writes a 0600 throwaway key into the temp dir and refuses to overwrite it", async () => {
  const { dir, publicKey, privatePath } = await keygen();
  assert.equal(privatePath, join(dir, "release-feed-private.pem"));
  assert.equal(isValidReleasePublicKey(publicKey), true, "printed public key is a valid Ed25519 key");
  assert.notEqual(publicKey, OFFICIAL_RELEASE_FEED.publicKey);
  assert.equal((await stat(privatePath)).mode & 0o777, 0o600);
  const before = await readFile(privatePath, "utf8");
  await assert.rejects(runScript("keygen", dir), "a second keygen must not replace the key");
  assert.equal(await readFile(privatePath, "utf8"), before);
  assert.deepEqual(await readdir(dir), ["release-feed-private.pem"], "keygen writes only into the temp dir");
  await rm(dir, { recursive: true, force: true });
});

test("official builds include a verification key and keyless distributions fail closed", () => {
  assert.equal(isValidReleasePublicKey(OFFICIAL_RELEASE_FEED.publicKey), true);
  const resolved = resolveReleaseFeedConfig({}, { ...OFFICIAL_RELEASE_FEED, publicKey: "" });
  assert.equal(resolved.ok, false);
  assert.match(resolved.ok === false ? resolved.problem : "", /no release signing key/u);
});

const DMG = "fake disk image bytes (script-signed loopback fixture)";

test("desktop: check and verified download against a script-signed loopback feed", async () => {
  const { dir, publicKey, privatePath } = await keygen();
  const feed = await scriptSignedFeed({ dir, privatePath, assetName: "Orvlet-2.0.0-arm64.dmg", assetBody: DMG, kind: "desktop-dmg" });
  const signature = await readFile(join(dir, "orvlet-release-feed.json.sig"), "utf8");
  assert.equal(verifyReleaseFeedSignature(Buffer.from(feed), signature, publicKey), true, "product verifier accepts the script signature");
  routes.set("/feed.json", feed);
  routes.set("/feed.json.sig", signature);
  routes.set("/Orvlet-2.0.0-arm64.dmg", DMG);

  const downloads = await mkdtemp(join(tmpdir(), "orvlet-script-updates-"));
  const updates = createDesktopUpdates({
    currentVersion: () => "1.0.0",
    resolveConfig: () => ({ ok: true, config: { url: `${base}/feed.json`, publicKey } }),
    fetch: (url, init) => fetch(url, init),
    downloadsDirectory: () => downloads,
  });
  const check = await updates.check();
  assert.equal(check.status, "available");
  assert.equal(check.status === "available" ? check.version : "", "2.0.0");
  const download = await updates.download();
  assert.equal(download.ok, true);
  assert.equal(await readFile(join(downloads, "Orvlet-2.0.0-arm64.dmg"), "utf8"), DMG);
  assert.deepEqual((await readdir(downloads)).sort(), ["Orvlet-2.0.0-arm64.dmg"], "no .part file is left");
  await rm(dir, { recursive: true, force: true });
  await rm(downloads, { recursive: true, force: true });
});

test("desktop: a feed tampered after script signing is not trusted", async () => {
  const { dir, publicKey, privatePath } = await keygen();
  const feed = await scriptSignedFeed({ dir, privatePath, assetName: "Orvlet-2.0.0-arm64.dmg", assetBody: DMG, kind: "desktop-dmg" });
  routes.set("/feed.json", feed.replace("2.0.0", "9.9.9"));
  routes.set("/feed.json.sig", await readFile(join(dir, "orvlet-release-feed.json.sig"), "utf8"));
  routes.set("/Orvlet-2.0.0-arm64.dmg", DMG);

  const downloads = await mkdtemp(join(tmpdir(), "orvlet-script-updates-"));
  const updates = createDesktopUpdates({
    currentVersion: () => "1.0.0",
    resolveConfig: () => ({ ok: true, config: { url: `${base}/feed.json`, publicKey } }),
    fetch: (url, init) => fetch(url, init),
    downloadsDirectory: () => downloads,
  });
  const check = await updates.check();
  assert.equal(check.status, "failed");
  assert.match(check.status === "failed" ? check.problem : "", /signature is not valid/u);
  assert.deepEqual(await readdir(downloads), [], "nothing was downloaded");
  await rm(dir, { recursive: true, force: true });
  await rm(downloads, { recursive: true, force: true });
});

const NEW_BINARY = "#!/bin/sh\necho 'orvlet 2.0.0'\n";
const OLD_BINARY = "#!/bin/sh\necho 'orvlet 1.0.0'\n";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += String(chunk);
      callback();
    },
  });
  return { stream, text: () => value };
}

function cliContext(binary: string, publicKey: string) {
  const out = capture();
  const err = capture();
  const stdin = Readable.from([]) as NodeJS.ReadableStream & { isTTY?: boolean };
  stdin.isTTY = false;
  return {
    out,
    err,
    ctx: {
      argv: ["--yes"],
      stdin,
      stdout: out.stream,
      stderr: err.stream,
      env: {},
      version: "1.0.0",
      install: { isSea: true, execPath: binary, scriptPath: undefined, platform: "darwin", arch: "arm64" },
      feedConfig: { url: `${base}/feed.json`, publicKey },
    },
  };
}

test("cli: orvlet update --yes upgrades from a script-signed loopback feed and keeps the previous binary", async () => {
  const { dir, publicKey, privatePath } = await keygen();
  const feed = await scriptSignedFeed({ dir, privatePath, assetName: "orvlet-darwin-arm64", assetBody: NEW_BINARY, kind: "cli" });
  routes.set("/feed.json", feed);
  routes.set("/feed.json.sig", await readFile(join(dir, "orvlet-release-feed.json.sig"), "utf8"));
  routes.set("/orvlet-darwin-arm64", NEW_BINARY);

  const binDir = await mkdtemp(join(tmpdir(), "orvlet-script-cli-"));
  const binary = join(binDir, "orvlet");
  await writeFile(binary, OLD_BINARY);
  await chmod(binary, 0o755);
  const { ctx, err } = cliContext(binary, publicKey);
  assert.equal(await runUpdateCommand(ctx), 0, err.text());
  assert.equal(await readFile(binary, "utf8"), NEW_BINARY);
  assert.equal(await readFile(`${binary}.previous`, "utf8"), OLD_BINARY);
  await rm(dir, { recursive: true, force: true });
  await rm(binDir, { recursive: true, force: true });
});

test("cli: a bad signature refuses and leaves the installed binary byte-identical", async () => {
  const { dir, publicKey, privatePath } = await keygen();
  const feed = await scriptSignedFeed({ dir, privatePath, assetName: "orvlet-darwin-arm64", assetBody: NEW_BINARY, kind: "cli" });
  routes.set("/feed.json", feed.replace("2.0.0", "9.9.9"));
  routes.set("/feed.json.sig", await readFile(join(dir, "orvlet-release-feed.json.sig"), "utf8"));
  routes.set("/orvlet-darwin-arm64", NEW_BINARY);

  const binDir = await mkdtemp(join(tmpdir(), "orvlet-script-cli-"));
  const binary = join(binDir, "orvlet");
  await writeFile(binary, OLD_BINARY);
  await chmod(binary, 0o755);
  const { ctx } = cliContext(binary, publicKey);
  assert.equal(await runUpdateCommand(ctx), 1);
  assert.equal(await readFile(binary, "utf8"), OLD_BINARY);
  assert.deepEqual(await readdir(binDir), ["orvlet"], "no .previous or partial download is left");
  await rm(dir, { recursive: true, force: true });
  await rm(binDir, { recursive: true, force: true });
});

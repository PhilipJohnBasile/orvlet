// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/update-command.test.ts
// `orvlet update` (specs/cli-self-update.md) against a signed feed served on 127.0.0.1: plan,
// confirmation, verified download, health check, swap with a kept previous binary, rollback, and
// refusals that leave the binary untouched. No external network.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, readdir, readFile, rm, stat, writeFile, chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { after, before, test } from "node:test";
import { OFFICIAL_RELEASE_FEED } from "@orvlet/shared/release-feed";
import { detectCliInstallSource, reportsExactVersion, runUpdateCommand } from "../src/update-command.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";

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

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC_KEY = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
const NEW_BINARY = "#!/bin/sh\necho 'orvlet 2.0.0'\n";
const NEW_SHA = createHash("sha256").update(NEW_BINARY).digest("hex");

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

function publishFeed(options: { sha256?: string; tamper?: boolean; version?: string } = {}): void {
  const feed = JSON.stringify({
    schema: 1,
    product: "orvlet",
    releases: [
      {
        version: options.version ?? "2.0.0",
        publishedAt: "2026-09-29",
        assets: [
          {
            kind: "cli",
            platform: "darwin-arm64",
            url: `${base}/orvlet-darwin-arm64`,
            sha256: options.sha256 ?? NEW_SHA,
            size: Buffer.byteLength(NEW_BINARY),
          },
        ],
      },
    ],
  });
  const signature = sign(null, Buffer.from(feed), privateKey).toString("base64");
  routes.set("/feed.json", options.tamper ? feed.replace("2.0.0", "2.0.1") : feed);
  routes.set("/feed.json.sig", signature);
  routes.set("/orvlet-darwin-arm64", NEW_BINARY);
}

async function makeBinary(): Promise<{ dir: string; binary: string }> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-update-"));
  const binary = join(dir, "orvlet");
  await writeFile(binary, "#!/bin/sh\necho 'orvlet 1.0.0'\n");
  await chmod(binary, 0o755);
  return { dir, binary };
}

function context(binary: string, argv: string[], extra: { tty?: boolean; answer?: string } = {}) {
  const out = capture();
  const err = capture();
  const stdin = Readable.from(extra.answer ? [`${extra.answer}\n`] : []) as NodeJS.ReadableStream & { isTTY?: boolean };
  stdin.isTTY = extra.tty === true;
  return {
    out,
    err,
    ctx: {
      argv,
      stdin,
      stdout: out.stream,
      stderr: err.stream,
      env: {},
      version: "1.0.0",
      install: { isSea: true, execPath: binary, scriptPath: undefined, platform: "darwin", arch: "arm64" },
      feedConfig: { url: `${base}/feed.json`, publicKey: PUBLIC_KEY },
    },
  };
}

test("the health check needs the exact version", () => {
  assert.equal(reportsExactVersion("orvlet 2.0.0\n", "2.0.0"), true);
  assert.equal(reportsExactVersion("v2.0.0", "2.0.0"), true);
  assert.equal(reportsExactVersion("orvlet 2.0.01", "2.0.0"), false);
  assert.equal(reportsExactVersion("orvlet 12.0.0", "2.0.0"), false);
  assert.equal(reportsExactVersion("orvlet 2.0.0-beta", "2.0.0"), false);
});

test("update is a light command", () => {
  assert.equal(isLightCommandInvocation(["update"]), true);
});

test("install sources", () => {
  assert.equal(detectCliInstallSource({ isSea: true, execPath: "/usr/local/bin/orvlet", scriptPath: undefined }), "standalone");
  assert.equal(
    detectCliInstallSource({ isSea: true, execPath: "/Applications/Orvlet.app/Contents/Resources/bin/orvlet", scriptPath: undefined }),
    "app-bundle",
  );
  assert.equal(
    detectCliInstallSource({
      isSea: false,
      execPath: "/usr/bin/node",
      scriptPath: "/src/Orvlet/apps/orvlet-cli/packages/cli/dist/orvlet.cjs",
      exists: (path) => path === "/src/Orvlet/.git",
    }),
    "source",
  );
  assert.equal(detectCliInstallSource({ isSea: false, execPath: "/usr/bin/node", scriptPath: "/opt/x/orvlet.cjs", exists: () => false }), "script");
});

test("--check prints the plan and changes nothing", async () => {
  publishFeed();
  const { dir, binary } = await makeBinary();
  const { ctx, out } = context(binary, ["--check"]);
  assert.equal(await runUpdateCommand(ctx), 0);
  assert.match(out.text(), /Orvlet CLI 2\.0\.0 is available \(installed: 1\.0\.0\)/u);
  assert.match(out.text(), new RegExp(NEW_SHA, "u"));
  assert.match(await readFile(binary, "utf8"), /1\.0\.0/u);
  await rm(dir, { recursive: true, force: true });
});

test("without a terminal and without --yes nothing changes", async () => {
  publishFeed();
  const { dir, binary } = await makeBinary();
  const { ctx, err } = context(binary, []);
  assert.equal(await runUpdateCommand(ctx), 1);
  assert.match(err.text(), /Pass --yes/u);
  assert.match(await readFile(binary, "utf8"), /1\.0\.0/u);
  await rm(dir, { recursive: true, force: true });
});

test("a declined prompt changes nothing; a confirmed one updates, keeps .previous, and rollback restores", async () => {
  publishFeed();
  const { dir, binary } = await makeBinary();
  const declined = context(binary, [], { tty: true, answer: "n" });
  assert.equal(await runUpdateCommand(declined.ctx), 1);
  assert.match(await readFile(binary, "utf8"), /1\.0\.0/u);

  const confirmed = context(binary, [], { tty: true, answer: "y" });
  assert.equal(await runUpdateCommand(confirmed.ctx), 0, confirmed.err.text());
  assert.equal(await readFile(binary, "utf8"), NEW_BINARY);
  assert.match(await readFile(`${binary}.previous`, "utf8"), /1\.0\.0/u);
  assert.equal(((await stat(binary)).mode & 0o111) !== 0, true);
  assert.match(confirmed.out.text(), /Updated orvlet to 2\.0\.0/u);

  const back = context(binary, ["--rollback", "--yes"]);
  assert.equal(await runUpdateCommand(back.ctx), 0, back.err.text());
  assert.match(await readFile(binary, "utf8"), /1\.0\.0/u);
  assert.equal(await readFile(`${binary}.previous`, "utf8"), NEW_BINARY);
  await rm(dir, { recursive: true, force: true });
});

test("a tampered feed is refused and nothing changes", async () => {
  publishFeed({ tamper: true });
  const { dir, binary } = await makeBinary();
  const { ctx, err } = context(binary, ["--yes"]);
  assert.equal(await runUpdateCommand(ctx), 1);
  assert.match(err.text(), /signature is not valid/u);
  assert.match(await readFile(binary, "utf8"), /1\.0\.0/u);
  await rm(dir, { recursive: true, force: true });
});

test("a checksum mismatch deletes the download and leaves the binary", async () => {
  publishFeed({ sha256: "0".repeat(64) });
  const { dir, binary } = await makeBinary();
  const { ctx, err } = context(binary, ["--yes"]);
  assert.equal(await runUpdateCommand(ctx), 1);
  assert.match(err.text(), /checksum does not match/u);
  assert.match(await readFile(binary, "utf8"), /1\.0\.0/u);
  assert.deepEqual(await readdir(dir), ["orvlet"], "nothing but the original binary is left");
  await rm(dir, { recursive: true, force: true });
});

test("a binary that reports another version is not installed", async () => {
  publishFeed();
  const { dir, binary } = await makeBinary();
  const { ctx, err } = context(binary, ["--yes"]);
  assert.equal(await runUpdateCommand({ ...ctx, runVersion: async () => "orvlet 0.1.0" }), 1);
  assert.match(err.text(), /failed its check/u);
  assert.match(await readFile(binary, "utf8"), /1\.0\.0/u);
  await rm(dir, { recursive: true, force: true });
});

test("up to date when the feed has nothing newer", async () => {
  publishFeed({ version: "1.0.0" });
  const { dir, binary } = await makeBinary();
  const { ctx, out } = context(binary, []);
  assert.equal(await runUpdateCommand(ctx), 0);
  assert.match(out.text(), /is up to date/u);
  await rm(dir, { recursive: true, force: true });
});

test("a bundled CLI refuses updates and a standalone CLI keeps the official signer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-update-"));
  await mkdir(join(dir, "Orvlet.app"), { recursive: true });
  const bundled = context(join(dir, "Orvlet.app", "orvlet"), []);
  assert.equal(await runUpdateCommand(bundled.ctx), 1);
  assert.match(bundled.out.text(), /comes with the Orvlet app/u);
  const standalone = await makeBinary();
  try {
    publishFeed({});
    const { ctx, err } = context(standalone.binary, []);
    const requested: string[] = [];
    const result = await runUpdateCommand({
      ...ctx,
      feedConfig: undefined,
      env: { ORVLET_UPDATE_FEED_URL: ctx.feedConfig.url, ORVLET_UPDATE_PUBLIC_KEY: PUBLIC_KEY },
      fetch: (url, init) => {
        requested.push(url);
        return fetch(ctx.feedConfig.url + (url.endsWith(".sig") ? ".sig" : ""), init);
      },
    });
    assert.equal(result, 1);
    assert.deepEqual(requested.sort(), [OFFICIAL_RELEASE_FEED.url, OFFICIAL_RELEASE_FEED.url + ".sig"]);
    assert.match(err.text(), /signature is not valid/u);
  } finally {
    await rm(standalone.dir, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

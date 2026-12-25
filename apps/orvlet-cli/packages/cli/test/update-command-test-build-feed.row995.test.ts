// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/update-command-test-build-feed.row995.test.ts
// Standalone update test builds (specs/cli-self-update.md, "Test builds"): the build embeds a
// loopback test feed only when both variables are set, and `orvlet update` uses an embedded feed
// only as plain http to this Mac with a valid key; anything else falls back to the official feed.
// No external network: the only server listens on 127.0.0.1.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { Readable, Writable } from "node:stream";
import { after, before, test } from "node:test";
import { resolveTestBuildReleaseFeed } from "../scripts/build.mjs";
import { OFFICIAL_RELEASE_FEED } from "@orvlet/shared/release-feed";
import { runUpdateCommand } from "../src/update-command.ts";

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

let server: Server;
let base = "";
const requests: string[] = [];

before(async () => {
  server = createServer((request, response) => {
    requests.push(request.url ?? "");
    const feed = JSON.stringify({ schema: 1, product: "orvlet", releases: [] });
    if (request.url === "/feed.json") return void response.writeHead(200).end(feed);
    if (request.url === "/feed.json.sig") {
      return void response.writeHead(200).end(sign(null, Buffer.from(feed), privateKey).toString("base64"));
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

function run(embeddedTestFeed: unknown, env: NodeJS.ProcessEnv = {}, fetch?: (url: string) => Promise<never>) {
  const out = capture();
  const err = capture();
  const stdin = Readable.from([]) as NodeJS.ReadableStream & { isTTY?: boolean };
  stdin.isTTY = false;
  return {
    out,
    err,
    done: runUpdateCommand({
      argv: ["--check"],
      stdin,
      stdout: out.stream,
      stderr: err.stream,
      env,
      version: "1.0.0",
      install: { isSea: true, execPath: "/opt/orvlet/bin/orvlet", scriptPath: undefined, platform: "darwin", arch: "arm64" },
      embeddedTestFeed,
      ...(fetch ? { fetch: fetch as never } : {}),
    }),
  };
}

test("the build embeds a test feed only when both variables are set", () => {
  assert.equal(resolveTestBuildReleaseFeed({}), null);
  assert.equal(resolveTestBuildReleaseFeed({ ORVLET_TEST_BUILD_RELEASE_FEED_URL: "http://127.0.0.1:1/feed.json" }), null);
  assert.equal(resolveTestBuildReleaseFeed({ ORVLET_TEST_BUILD_RELEASE_FEED_KEY: PUBLIC_KEY }), null);
  assert.deepEqual(
    resolveTestBuildReleaseFeed({
      ORVLET_TEST_BUILD_RELEASE_FEED_URL: " http://127.0.0.1:1/feed.json ",
      ORVLET_TEST_BUILD_RELEASE_FEED_KEY: ` ${PUBLIC_KEY} `,
    }),
    { url: "http://127.0.0.1:1/feed.json", publicKey: PUBLIC_KEY },
  );
});

test("a standalone test build uses its embedded loopback feed and says so", async () => {
  requests.length = 0;
  const { out, err, done } = run({ url: `${base}/feed.json`, publicKey: PUBLIC_KEY });
  assert.equal(await done, 0, err.text());
  assert.match(err.text(), new RegExp(`^This is a test build: it uses the local test release feed ${base}/feed\\.json\\.\\n$`, "u"));
  assert.match(out.text(), /Orvlet CLI 1\.0\.0 is up to date\./u);
  assert.deepEqual(requests.sort(), ["/feed.json", "/feed.json.sig"]);
});

for (const [name, embedded] of [
  ["a remote https feed", { url: "https://example.com/feed.json", publicKey: PUBLIC_KEY }],
  ["a remote http feed", { url: "http://example.com/feed.json", publicKey: PUBLIC_KEY }],
  ["a feed without a valid key", { url: "http://127.0.0.1:1/feed.json", publicKey: "not-a-key" }],
  ["a malformed value", "http://127.0.0.1:1/feed.json"],
  ["no embedded feed", null],
] as const) {
  test(`a standalone binary ignores ${name} and keeps the official trust root`, async () => {
    requests.length = 0;
    // Any request that does not go to the loopback server is recorded and refused here, so the
    // test never reaches the network even after the release owner sets the official key.
    const elsewhere: string[] = [];
    // The environment cannot replace a standalone binary's trust root either.
    const { out, err, done } = run(
      embedded,
      { ORVLET_UPDATE_FEED_URL: `${base}/feed.json`, ORVLET_UPDATE_PUBLIC_KEY: PUBLIC_KEY },
      async (url: string) => {
        elsewhere.push(String(url));
        throw new Error("network refused in this test");
      },
    );
    assert.equal(await done, 1);
    assert.equal(out.text(), "");
    assert.doesNotMatch(err.text(), /test build/u);
    assert.deepEqual(elsewhere.sort(), [OFFICIAL_RELEASE_FEED.url, OFFICIAL_RELEASE_FEED.url + ".sig"]);
    assert.deepEqual(requests, []);
  });
}

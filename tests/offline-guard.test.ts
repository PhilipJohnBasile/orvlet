// Run with: pnpm exec tsx --test tests/offline-guard.test.ts
// specs/offline-mode.md: a Node process with the offline guard refuses fetch, DNS and child
// processes that would leave this Mac (the child through a real Seatbelt profile on macOS), keeps
// loopback working, records refusals in the audit file and follows the settings file without a
// restart. The Node guard is checked against this Mac's own LAN address; the child's Seatbelt
// profile against an RFC 5737 documentation address it refuses before sending anything.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import { isLocalOnlyUrl, isLoopbackHost, parseNetworkAuditLines } from "../packages/shared/src/offline-mode.ts";
import { offlineChildWrapper } from "../packages/shared/src/node/offline-guard.ts";

const lanAddress = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
const linux = process.platform === "linux";
const skip =
  !lanAddress
    ? "needs a non-loopback IPv4 address"
    : linux
      ? !existsSync("/usr/bin/bwrap") && "needs bubblewrap at /usr/bin/bwrap"
      : process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")
        ? "needs macOS sandbox-exec"
        : false;

let dir: string;
let server: Server;
let port: number;

before(async () => {
  if (skip) return;
  dir = await mkdtemp(join(tmpdir(), "orvlet-offline-"));
  server = createServer((_request, response) => response.end("served"));
  await new Promise<void>((done) => server.listen(0, "0.0.0.0", done));
  port = (server.address() as { port: number }).port;
});

after(async () => {
  if (skip) return;
  server.close();
  await rm(dir, { recursive: true, force: true });
});

test("offline children: Seatbelt on macOS, bubblewrap on Linux, refused without bubblewrap", () => {
  assert.equal(offlineChildWrapper("darwin")?.wrap("/usr/bin/git", ["fetch"])?.file, "/usr/bin/sandbox-exec");
  assert.deepEqual(offlineChildWrapper("linux", "/usr/bin/bwrap")?.wrap("/usr/bin/git", ["fetch"]), {
    file: "/usr/bin/bwrap",
    args: ["--dev-bind", "/", "/", "--unshare-net", "--die-with-parent", "--", "/usr/bin/git", "fetch"],
  });
  assert.equal(offlineChildWrapper("linux", "/usr/bin/bwrap")?.isSandbox("/usr/bin/bwrap"), true, "a command sandbox is not nested");
  assert.equal(offlineChildWrapper("linux", null)?.wrap("/usr/bin/git", ["fetch"]), null);
  assert.equal(offlineChildWrapper("win32"), null);
});

test("loopback detection", () => {
  for (const host of ["localhost", "127.0.0.1", "127.8.9.10", "::1", "[::1]", "app.localhost", "0.0.0.0"]) assert.equal(isLoopbackHost(host), true, host);
  for (const host of ["example.com", "192.168.1.2", "10.0.0.1", "localhost.example.com"]) assert.equal(isLoopbackHost(host), false, host);
  assert.equal(isLocalOnlyUrl("http://127.0.0.1:3000/x"), true);
  // An IPv4-mapped loopback URL: the parsed hostname is hex (`[::ffff:7f00:1]`).
  assert.equal(isLocalOnlyUrl("http://[::ffff:127.0.0.1]:3000/x"), true);
  assert.equal(isLocalOnlyUrl("http://[::ffff:192.168.1.2]:3000/x"), false);
  assert.equal(isLocalOnlyUrl("https://example.com/"), false);
  assert.equal(isLocalOnlyUrl("file:///tmp/a"), true);
  assert.equal(isLocalOnlyUrl("devtools://devtools/bundled"), true);
});

test("offline refuses fetch, DNS and child processes leaving the Mac; loopback works; off again restores", { skip, timeout: 60_000 }, async () => {
  const settingsFile = join(dir, "setting.json");
  await writeFile(settingsFile, JSON.stringify({ offlineMode: true }));
  const lanUrl = `http://${lanAddress}:${port}/`;
  const loopbackUrl = `http://127.0.0.1:${port}/`;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", resolve(import.meta.dirname, "fixtures/offline-guard-child.ts"), settingsFile, lanUrl, loopbackUrl],
    // curl must connect directly, not through a proxy named in the environment.
    { cwd: resolve(import.meta.dirname, ".."), timeout: 50_000, env: { ...process.env, NO_PROXY: "*", no_proxy: "*" } },
  );
  const [offline, online] = stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(offline, {
    offline: true,
    lanFetch: "error:EOFFLINE",
    loopbackFetch: "ok:served",
    lookup: "error:EOFFLINE",
    // curl exits 7 (could not connect): the sandbox refused the connection before any packet.
    outsideCurl: "error:7",
    // Seatbelt counts this Mac's own addresses as local (the traffic never leaves the Mac); the
    // Node guard is stricter and allows only loopback. On Linux the child's own network namespace
    // has no route anywhere, not even to the host's loopback.
    lanCurl: linux ? "error:7" : "ok:served",
    loopbackCurl: linux ? "error:7" : "ok:served",
  });
  assert.equal(online.offline, false);
  assert.equal(online.lanFetch, "ok:served");
  assert.equal(online.lanCurl, "ok:served");

  const audit = parseNetworkAuditLines(await readFile(join(dir, "network-audit.jsonl"), "utf8"));
  assert.ok(audit.some((entry) => entry.host === lanAddress && entry.port === port && entry.decision === "blocked" && entry.process === "test"));
  assert.ok(audit.some((entry) => entry.host === "example.invalid" && entry.decision === "blocked"));
  assert.equal(audit.some((entry) => entry.decision === "allowed"), false, "allowed connections are recorded only when the audit log is on");
});

// Run with: pnpm exec tsx --test tests/offline-seatbelt-dns.test.ts
// specs/offline-mode.md: a child process under the real offline Seatbelt profile cannot resolve an
// outside host name (getaddrinfo reaches mDNSResponder through its Unix socket on macOS 27), cannot
// open TCP to an outside address, and still resolves `localhost` and reaches a loopback server.
// The same lookup outside the sandbox is the control: without it a failure would prove nothing.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import { buildOfflineSeatbeltProfile, seatbeltCommandPrefix } from "../packages/shared/src/command-sandbox-spawn/seatbelt-profile.ts";

const run = promisify(execFile);
const skip = process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") ? "needs macOS sandbox-exec" : false;
// RFC 2606 reserved name with public DNS records; RFC 5737 documentation address for TCP.
const OUTSIDE_NAME = "example.com";
const OUTSIDE_ADDRESS = "192.0.2.10";

const PROBE = `
const dns = require("node:dns");
const net = require("node:net");
const [name, port] = process.argv.slice(1);
const lookup = (host) => new Promise((done) => dns.lookup(host, (error, address) => done(error ? "fail:" + error.code : "ok:" + address)));
const connect = (host, p) => new Promise((done) => {
  const socket = net.connect({ host, port: Number(p), timeout: 3000 });
  socket.once("connect", () => { socket.destroy(); done("ok"); });
  socket.once("timeout", () => { socket.destroy(); done("fail:TIMEOUT"); });
  socket.once("error", (error) => done("fail:" + error.code));
});
(async () => {
  const result = {
    outside: await lookup(name),
    localhost: await lookup("localhost"),
    outsideTcp: await connect(${JSON.stringify(OUTSIDE_ADDRESS)}, 443),
    loopbackTcp: port ? await connect("127.0.0.1", port) : "skipped",
  };
  process.stdout.write(JSON.stringify(result));
})();
`;

let server: Server;
let port = 0;

before(async () => {
  server = createServer((_request, response) => response.end("ok"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as { port: number }).port;
});

after(() => new Promise<void>((done) => server.close(() => done())));

async function probe(sandboxed: boolean): Promise<Record<string, string>> {
  const args = ["-e", PROBE, OUTSIDE_NAME, String(port)];
  const { stdout } = sandboxed
    ? await run("/usr/bin/sandbox-exec", [...seatbeltCommandPrefix(buildOfflineSeatbeltProfile()), process.execPath, ...args], { timeout: 30_000 })
    : await run(process.execPath, args, { timeout: 30_000 });
  return JSON.parse(stdout) as Record<string, string>;
}

test("the offline Seatbelt profile refuses name resolution and outside TCP but keeps loopback", { skip, timeout: 90_000 }, async (t) => {
  const control = await probe(false);
  if (!control.outside.startsWith("ok:")) {
    t.skip(`the control lookup of ${OUTSIDE_NAME} failed outside the sandbox (${control.outside}); no network to prove anything against`);
    return;
  }
  const offline = await probe(true);
  assert.match(offline.outside, /^fail:/u, `getaddrinfo of ${OUTSIDE_NAME} must fail offline: ${JSON.stringify(offline)}`);
  assert.match(offline.localhost, /^ok:/u, `localhost still resolves: ${JSON.stringify(offline)}`);
  assert.equal(offline.outsideTcp, "fail:EPERM", `outside TCP is refused by the profile: ${JSON.stringify(offline)}`);
  assert.equal(offline.loopbackTcp, "ok", `loopback stays reachable: ${JSON.stringify(offline)}`);
});

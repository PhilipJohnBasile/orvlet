// Row #3290 (specs/preview-loopback-tunnel.md): macOS lsof UID ownership check & IPv6 ::1 shadow avoidance.
// Run: pnpm exec tsx --test packages/desktop/test/loopbackTunnelSecurity.row3290.test.ts
import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import {
  connectionOwnerFromLsofOutput,
  isPortServedOverIpv6,
  verifyLocalOwnerOnDarwin,
} from "../src/main/peerEnvironments/loopbackTunnelManager.js";

test("connectionOwnerFromLsofOutput parses macOS lsof -F un and matches exact client->listener socket", () => {
  const sample = [
    "p1234",
    "u501",
    "n127.0.0.1:54321->127.0.0.1:8080",
    "n127.0.0.1:54322->127.0.0.1:3000",
    "p9999",
    "u502",
    "n[::1]:60000->[::1]:4000",
  ].join("\n");

  assert.equal(
    connectionOwnerFromLsofOutput(
      sample,
      { address: "127.0.0.1", port: 54322 },
      { address: "127.0.0.1", port: 3000 },
    ),
    501,
  );
  // IPv4-mapped IPv6 addresses normalize to IPv4 so they still match.
  assert.equal(
    connectionOwnerFromLsofOutput(
      sample,
      { address: "::ffff:127.0.0.1", port: 54321 },
      { address: "::ffff:127.0.0.1", port: 8080 },
    ),
    501,
  );
  // IPv6 loopback sockets match bracketed lsof form.
  assert.equal(
    connectionOwnerFromLsofOutput(
      sample,
      { address: "::1", port: 60000 },
      { address: "::1", port: 4000 },
    ),
    502,
  );
  // Unknown/other-user socket omitted by non-root lsof fails closed with undefined.
  assert.equal(
    connectionOwnerFromLsofOutput(
      sample,
      { address: "127.0.0.1", port: 55555 },
      { address: "127.0.0.1", port: 3000 },
    ),
    undefined,
  );
});

test("verifyLocalOwnerOnDarwin allows matching UID and fails closed on mismatch, omission, or lsof error", async () => {
  const seenArgs: string[][] = [];
  const allow = await verifyLocalOwnerOnDarwin(
    { address: "127.0.0.1", port: 51111 },
    { address: "127.0.0.1", port: 41111 },
    501,
    async (args) => {
      seenArgs.push(args);
      return "p100\nu501\nn127.0.0.1:51111->127.0.0.1:41111\n";
    },
  );
  assert.equal(allow, true);
  assert.deepEqual(seenArgs[0], ["-nP", "-iTCP@127.0.0.1:51111", "-F", "un"]);

  const wrongUid = await verifyLocalOwnerOnDarwin(
    { address: "127.0.0.1", port: 51111 },
    { address: "127.0.0.1", port: 41111 },
    501,
    async () => "p100\nu502\nn127.0.0.1:51111->127.0.0.1:41111\n",
  );
  assert.equal(wrongUid, false);

  const lsofError = await verifyLocalOwnerOnDarwin(
    { address: "127.0.0.1", port: 51111 },
    { address: "127.0.0.1", port: 41111 },
    501,
    async () => {
      throw new Error("lsof exited 1");
    },
  );
  assert.equal(lsofError, false);
});

test("isPortServedOverIpv6 detects ::1 listener shadowing localhost", async () => {
  const probedHosts: string[] = [];
  assert.equal(
    await isPortServedOverIpv6(3000, async (_port, host) => {
      probedHosts.push(host);
      return host !== "::1";
    }),
    true,
  );
  assert.deepEqual(probedHosts.sort(), ["::", "::1"]);

  // Live IPv6 loopback check when IPv6 is enabled on this host.
  const server = createServer();
  let boundPort: number | null = null;
  try {
    boundPort = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "::1", port: 0, ipv6Only: true }, () => {
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });
  } catch {
    boundPort = null;
  }
  if (boundPort) {
    try {
      assert.equal(await isPortServedOverIpv6(boundPort), true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    assert.equal(await isPortServedOverIpv6(boundPort), false);
  }
});

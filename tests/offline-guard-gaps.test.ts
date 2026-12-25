// Run with: pnpm exec tsx --test tests/offline-guard-gaps.test.ts
// specs/offline-mode.md: only the exact spawn a parent registered (its own agent) is exempt from
// the offline wrap, once; no environment variable exempts a child and the old marker never reaches
// one. c-ares DNS queries, reverse lookups, UDP connect,
// sends on a connected UDP socket and custom lookups are refused while offline. Nothing in this test
// leaves the Mac even when the guard fails: DNS servers are loopback, UDP sends go to a spy, the
// custom lookup answers with this Mac's own address, and curl targets an RFC 5737 address that the
// offline Seatbelt profile refuses before any packet.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { parseNetworkAuditLines } from "../packages/shared/src/offline-mode.ts";

const lanAddress = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
const skip =
  process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") || !lanAddress
    ? "needs macOS sandbox-exec and a non-loopback IPv4 address"
    : false;

test("offline: agent children are wrapped; resolver, UDP and custom lookup paths are refused", { skip, timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-offline-gaps-"));
  try {
    const settingsFile = join(dir, "setting.json");
    await writeFile(settingsFile, JSON.stringify({ offlineMode: true }));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", resolve(import.meta.dirname, "fixtures/offline-guard-gaps-child.ts"), settingsFile, lanAddress!],
      { cwd: resolve(import.meta.dirname, ".."), timeout: 50_000 },
    );
    const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
    assert.deepEqual(result, {
      offline: true,
      markerLeftInEnvironment: null,
      childInheritingEnvironment: "wrapped",
      childWithForgedMarker: "wrapped",
      registeredSpawn: "not-wrapped",
      sameSpawnAgain: "wrapped",
      markerInChildEnvironment: "[]",
      childCurl: 7,
      resolverResolve4: "error:EOFFLINE",
      promisesResolveTxt: "error:EOFFLINE",
      callbackResolve4: "error:EOFFLINE",
      lookupService: "error:EOFFLINE",
      callbackResolverReverse: "error:EOFFLINE",
      udpConnect: "error:EOFFLINE",
      udpSendOnConnectedSocket: "error:EOFFLINE",
      udpSendsReachingTheNetwork: 0,
      customLookup: "error:EOFFLINE",
    });
    const audit = parseNetworkAuditLines(await readFile(join(dir, "network-audit.jsonl"), "utf8"));
    assert.ok(audit.some((entry) => entry.host === lanAddress && entry.decision === "blocked"), "the custom lookup's answer is recorded");
    assert.ok(audit.some((entry) => entry.host === "192.0.2.1" && entry.decision === "blocked"), "the UDP peer is recorded");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Regression tests for the row 559 real-app fixture's helpers (specs/orvlet-engine-lan-sharing.md,
// "Verification"): every engine LAN event must be attributed, and a queued run never fails on, or
// overwrites, an earlier receipt in its output folder.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  attributeLanEvents,
  chooseFixtureOutput,
  clientRowMatches,
  expectedClientRowPrefix,
} from "./fixtures/engine-lan-bonjour-peer-row559-lib.mjs";

const thisMacAddresses = ["127.0.0.1", "192.168.1.50", "192.168.64.1"];
const refused = (client: string) => ({ event: "lan.refused", fields: { client, reason: "key", status: 401 } });
const request = (client: string) => ({ event: "lan.request", fields: { client, status: 200 } });

// The verifier's run (wf-r559-g1): the peer's requests plus one same-host refusal from this Mac's
// bridge address, made by the owner script's dns-sd branch run on this Mac without the key.
const verifierRun = [
  { event: "lan.started", fields: { address: "192.168.64.1", advertised: "_orvlet._tcp" } },
  refused("192.168.64.4"), request("192.168.64.4"), request("192.168.64.4"),
  refused("192.168.64.1"), request("192.168.64.1"), request("192.168.64.1"),
  { event: "lan.stopped", fields: { reason: "stopped by the user" } },
];

test("the same-host parser check's refusal from this Mac's bridge address is attributed to that check, apart from the peer", () => {
  const result = attributeLanEvents(verifierRun, { peerSource: "192.168.64.4", thisMacAddresses, sameHostParserCheck: true });
  assert.deepEqual(result.unexpected, []);
  assert.deepEqual(result.peer, { requests: 2, refused: 1 });
  assert.deepEqual(result.sameHostParserCheck, { "192.168.64.1": { requests: 2, refused: 1 } });
});

test("a request from this Mac's own address fails the run when no same-host check ran", () => {
  const result = attributeLanEvents(verifierRun, { peerSource: "192.168.64.4", thisMacAddresses, sameHostParserCheck: false });
  assert.equal(result.unexpected.length, 3);
  assert.ok(result.unexpected.every((entry) => entry.client === "192.168.64.1" && /did not run/u.test(entry.reason)));
  assert.deepEqual(result.peer, { requests: 2, refused: 1 }, "the peer's own events are still counted");
});

test("a client that is neither the peer nor this Mac is unexpected, with or without the same-host check", () => {
  for (const sameHostParserCheck of [true, false]) {
    const result = attributeLanEvents([request("192.168.64.4"), refused("192.168.64.9"), { event: "lan.request", fields: {} }],
      { peerSource: "192.168.64.4", thisMacAddresses, sameHostParserCheck });
    assert.deepEqual(result.unexpected.map((entry) => entry.client), ["192.168.64.9", null]);
    assert.ok(result.unexpected.every((entry) => entry.reason === "neither the peer nor this Mac"));
  }
});

test("a peer source that is one of this Mac's addresses is never counted as peer evidence", () => {
  const result = attributeLanEvents([request("192.168.64.1")], { peerSource: "192.168.64.1", thisMacAddresses, sameHostParserCheck: false });
  assert.deepEqual(result.peer, { requests: 0, refused: 0 });
  assert.equal(result.unexpected.length, 1);
});

test("the card row must show exactly the peer's attributed counts", () => {
  assert.equal(expectedClientRowPrefix("192.168.64.4", { requests: 4, refused: 2 }), "192.168.64.4 · 6 requests · 2 refused");
  assert.equal(expectedClientRowPrefix("192.168.64.4", { requests: 1, refused: 0 }), "192.168.64.4 · 1 request");
  // Recorded in run-vm-peer.json (run 4).
  assert.ok(clientRowMatches("192.168.64.4 · 6 requests · 2 refused · last seen 5:01:34 AM", "192.168.64.4", { requests: 4, refused: 2 }));
  assert.ok(clientRowMatches("192.168.64.4 · 3 requests · 1 refused · 1 open · last seen 5:01:34 AM", "192.168.64.4", { requests: 2, refused: 1 }));
  assert.ok(!clientRowMatches("192.168.64.4 · 6 requests · 2 refused · last seen 5:01:34 AM", "192.168.64.4", { requests: 6, refused: 0 }),
    "a prefix that drops the refused count does not match");
  assert.ok(!clientRowMatches("192.168.64.4 · 7 requests · 2 refused · last seen 5:01:34 AM", "192.168.64.4", { requests: 4, refused: 2 }));
});

test("an output folder that already holds a receipt is kept: the run gets a new subfolder", async () => {
  const base = await mkdtemp(join(tmpdir(), "row559-output-"));
  try {
    // Missing folder: created and used as is.
    const fresh = join(base, "run1");
    assert.equal(await chooseFixtureOutput(fresh), fresh);
    // Empty existing folder: used as is.
    assert.equal(await chooseFixtureOutput(fresh), fresh);
    // The verifier's case: an earlier run.json is already there.
    await writeFile(join(fresh, "run.json"), "{\"passed\":true}\n");
    const now = new Date("2026-10-14T05:01:34.567Z");
    const first = await chooseFixtureOutput(fresh, { now, pid: 4242 });
    assert.equal(first, join(fresh, "run-2026-10-14T05-01-34-567Z-4242"));
    assert.equal((await stat(first)).isDirectory(), true);
    assert.deepEqual(await readdir(first), []);
    // Same time and pid again (e.g. a retry): a different new folder, never the first one.
    const second = await chooseFixtureOutput(fresh, { now, pid: 4242 });
    assert.equal(second, join(fresh, "run-2026-10-14T05-01-34-567Z-4242-1"));
    assert.equal(await readFile(join(fresh, "run.json"), "utf8"), "{\"passed\":true}\n",
      "the earlier receipt is untouched");
    await assert.rejects(chooseFixtureOutput(""), /ORVLET_FIXTURE_OUTPUT is required/u);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

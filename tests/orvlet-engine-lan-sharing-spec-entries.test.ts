// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Regression for the row 476 verifier's round 3 defect: rebasing the row 476 branch onto main hit a
// conflict in specs/orvlet-engine-lan-sharing.md, where rows 604 and 666 and row 476 each document their
// own opt-in LAN acceptance tests and the HTTPS interface limit. A resolution that keeps only one side
// silently drops another row's test entry. This test reads the spec and the shipped Settings copy and
// fails when an entry, the interface-limit paragraph or the VM wording goes missing.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SPEC = readFileSync(join(ROOT, "specs/orvlet-engine-lan-sharing.md"), "utf8");
const CARD = readFileSync(join(ROOT, "packages/ui/src/settings/model-library/EngineLanSharingCard.tsx"), "utf8");

/**
 * Each LAN test the spec must keep, with the ledger row that owns it. `entry` tests have their own
 * bullet in the Tests list; the others are named inside another row's bullet.
 */
const DOCUMENTED_TESTS: ReadonlyArray<{ row: number; path: string; entry: boolean }> = [
  { row: 604, path: "tests/orvlet-engine-lan-sharing-https-peer.test.ts", entry: true },
  { row: 604, path: "tests/orvlet-engine-lan-https-peer-check-helper.test.ts", entry: true },
  { row: 666, path: "tests/orvlet-engine-lan-sharing-peer-host.row666.test.ts", entry: true },
  { row: 476, path: "tests/orvlet-engine-lan-sharing-peer-acceptance-vm.test.ts", entry: true },
  { row: 476, path: "tests/fixtures/engine-lan-sharing-real-app.row476.mjs", entry: true },
  { row: 476, path: "tests/orvlet-engine-lan-peer-vm-path.test.ts", entry: false },
  { row: 476, path: "tests/orvlet-engine-lan-sharing-spec-entries.test.ts", entry: false },
];

/** The spec text of the bullet that starts with the given test path, up to the next top-level bullet. */
function entryFor(path: string): string {
  const start = SPEC.indexOf(`- \`${path}\``);
  assert.notEqual(start, -1, `the spec has a test entry for ${path}`);
  const next = SPEC.indexOf("\n- ", start + 1);
  return SPEC.slice(start, next === -1 ? undefined : next);
}

test("the LAN sharing spec has no leftover merge markers", () => {
  assert.doesNotMatch(SPEC, /^(<{7}|={7}|>{7})( |$)/mu);
});

test("the spec keeps every row's opt-in LAN test entry, and each file exists", () => {
  for (const { row, path, entry } of DOCUMENTED_TESTS) {
    assert.ok(existsSync(join(ROOT, path)), `${path} (row ${row}) exists`);
    if (entry) assert.equal(SPEC.split(`- \`${path}\``).length - 1, 1, `${path} (row ${row}) is documented exactly once as a test entry`);
    else assert.ok(SPEC.includes(`\`${path}\``), `${path} (row ${row}) is named in the spec`);
  }
  assert.match(entryFor("tests/orvlet-engine-lan-sharing-peer-host.row666.test.ts"), /ledger row 666/u);
  assert.match(entryFor("tests/orvlet-engine-lan-sharing-peer-acceptance-vm.test.ts"), /ledger row 476/u);
  assert.match(entryFor("tests/fixtures/engine-lan-sharing-real-app.row476.mjs"), /ledger row 476/u);
});

test("the HTTPS interface limit is documented once, with the row 476 probe, and quotes the shipped Settings sentence", () => {
  assert.equal(SPEC.split("**Interface limit").length - 1, 1, "one Interface limit paragraph");
  assert.doesNotMatch(SPEC, /\*\*Interface scope\.\*\*/u, "no second, competing paragraph");
  assert.match(SPEC, /`requiredLocalEndpoint`/u);
  assert.match(SPEC, /`IP_BOUND_IF`/u);
  const quoted = /"(Devices must reach this Mac on the network that owns this address;[^"]+)"/u.exec(SPEC)?.[1];
  assert.ok(quoted, "the spec quotes the Settings sentence");
  assert.ok(CARD.includes(quoted.replace(/\s+/gu, " ")), "the quoted sentence is the one the Settings card ships");
});

test("VM evidence stays worded as a VM on the same Mac and never as a second device's pass", () => {
  const vm = entryFor("tests/orvlet-engine-lan-sharing-peer-acceptance-vm.test.ts");
  assert.match(vm, /"VM on the same Mac"/u);
  assert.match(vm, /does not clear a gate that names a\s+physical second device/u);
  const realApp = entryFor("tests/fixtures/engine-lan-sharing-real-app.row476.mjs");
  assert.match(realApp, /still a VM on the same Mac/u);
  assert.match(SPEC, /not an observation of HTTPS from a physical device/u);
});

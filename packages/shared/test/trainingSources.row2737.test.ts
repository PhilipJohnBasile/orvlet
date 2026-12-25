// Run with: pnpm exec tsx --test packages/shared/test/trainingSources.row2737.test.ts
// Row 2737: the training-source ledger on an adapter, its label and the shippable-export check.
import assert from "node:assert/strict";
import test from "node:test";
import { adapterSourceLabel, exportAsShippableCheck, trainingSourceRequestSchemas } from "../src/train-and-export/trainingSourcesRow2737.ts";

const ship = { id: "own-notes", license: "CC0-1.0", lane: "ship" as const, provenance: "Written by the owner" };
const research = { id: "scraped-forum", license: "unknown", lane: "research-only" as const, provenance: "Forum export, terms unclear" };
const held = { id: "vendor-set", license: "proprietary", lane: "held" as const, provenance: "Vendor sample under NDA" };

test("an adapter whose sources are all in the ship lane is shippable", () => {
  assert.equal(adapterSourceLabel([ship]).label, "shippable");
  assert.deepEqual(exportAsShippableCheck([ship]).allowed, true);
});

test("any research-only or held source makes the adapter research-only and refuses a shippable export", () => {
  for (const sources of [[ship, research], [held], [ship, research, held]]) {
    assert.equal(adapterSourceLabel(sources).label, "research-only");
    const check = exportAsShippableCheck(sources);
    assert.equal(check.allowed, false);
    assert.match(check.reason, /replace these sources/u);
  }
  assert.deepEqual(adapterSourceLabel([ship, research, held]).blockers, ["scraped-forum", "vendor-set"]);
});

test("no recorded sources is research-only and says to record them", () => {
  assert.equal(adapterSourceLabel(undefined).label, "research-only");
  const check = exportAsShippableCheck([]);
  assert.equal(check.allowed, false);
  assert.match(check.reason, /Record them first/u);
});

test("the request needs a licence and provenance and refuses a duplicate source name", () => {
  const schema = trainingSourceRequestSchemas[0];
  assert.equal(schema.safeParse({ op: "setAdapterSources", adapterId: "a-1", sources: [ship] }).success, true);
  assert.equal(schema.safeParse({ op: "setAdapterSources", adapterId: "a-1", sources: [{ ...ship, license: " " }] }).success, false);
  assert.equal(schema.safeParse({ op: "setAdapterSources", adapterId: "a-1", sources: [ship, ship] }).success, false);
  assert.equal(schema.safeParse({ op: "setAdapterSources", adapterId: "a-1", sources: [{ ...ship, lane: "gray" }] }).success, false);
});

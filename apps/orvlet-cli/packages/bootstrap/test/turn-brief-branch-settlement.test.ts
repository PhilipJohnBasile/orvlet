import assert from "node:assert/strict";
import test from "node:test";
import type { MessageWithParts } from "@orvlet/contracts";
import { generateTurnBrief } from "../../core/src/runtime/turn-briefs/generation.ts";
import { settleTurnBriefs } from "../../core/src/runtime/turn-briefs/settlement.ts";
import { fixture, success } from "../../core/test/fixtures/turn-brief-runtime.ts";
import { coldTurnBriefEvents } from "../src/orvlet-protocol-v4/turn-briefs.ts";

async function blockedReady() {
  const f = fixture(success);
  await generateTurnBrief(f.runtime, ["u", "a"]); await f.drain();
  const previous = [...f.entries.values()][0]!;
  let writing = false, release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const save = f.runtime.sessionStore!.saveSessionEntry!;
  f.runtime.sessionStore!.saveSessionEntry = async (entry) => {
    if ((entry.data as { status?: string }).status === "ready") { writing = true; await held; }
    await save(entry);
  };
  await generateTurnBrief(f.runtime, ["u", "a"]);
  while (!writing) await new Promise((resolve) => setImmediate(resolve));
  return { ...f, release, previous };
}

test("branch settlement cancels a blocked ready write before mutation; cold replay retains old ready history only", async () => {
  const f = await blockedReady();
  let mutated = false;
  const branch = (async () => { await settleTurnBriefs(f.runtime); f.runtime.branchGeneration += 1; mutated = true; })();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mutated, false, "branch must remain untouched while the old entry is being saved");
  f.release(); await branch;
  const entries = [...f.entries.values()];
  assert.deepEqual(entries.map((entry) => (entry.data as { status: string }).status), ["ready", "cancelled"]);
  const cold = coldTurnBriefEvents("s", f.messages as unknown as MessageWithParts[], entries, []);
  assert.deepEqual(cold.map((event) => (event.payload as { brief: { status: string } }).brief.status), ["ready", "cancelled"]);
  assert.deepEqual(entries[0], f.previous, "valid previously completed recap survives the branch change");
  assert.equal(f.requests.length, 2, "settlement and cold replay make no model calls");
});

test("settlement timeout refuses branch mutation while the existing writer remains owned", async () => {
  const f = await blockedReady();
  let mutated = false;
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    await assert.rejects((async () => { await settleTurnBriefs(f.runtime, 5); mutated = true; })(), /operation was not started/u);
    assert.equal(mutated, false);
  } finally { clearTimeout(keepAlive); f.release(); await f.drain(); }
  assert.equal((([...f.entries.values()].at(-1)!).data as { status: string }).status, "cancelled");
});

test("a failed terminal write refuses mutation even when the model job itself settled", async () => {
  const f = await blockedReady();
  const save = f.runtime.sessionStore!.saveSessionEntry!;
  f.runtime.sessionStore!.saveSessionEntry = async (entry) => {
    if ((entry.data as { status?: string }).status === "cancelled") throw Error("fixture storage refused");
    await save(entry);
  };
  let mutated = false;
  const branch = (async () => { await settleTurnBriefs(f.runtime); mutated = true; })();
  f.release();
  await assert.rejects(branch, /operation was not started/u);
  assert.equal(mutated, false);
  assert.equal(f.runtime.branchGeneration, 0);
});

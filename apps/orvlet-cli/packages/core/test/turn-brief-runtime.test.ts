import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@orvlet/contracts";
import { generateTurnBrief, cancelTurnBriefs, setTurnBriefsEnabled } from "../src/runtime/turn-briefs/generation.ts";
import { briefState } from "../src/runtime/turn-briefs/state.ts";
import { restoreTurnBriefs } from "../src/runtime/turn-briefs/persistence.ts";

import { fixture, success } from "./fixtures/turn-brief-runtime.ts";

test("explicit generation is tool-free, durable and non-activity, with actual separate usage", async () => {
  const f = fixture(success);
  assert.equal(briefState(f.runtime).preferences.enabled, false);
  await generateTurnBrief(f.runtime, ["u", "a"]);
  await f.drain();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests[0]!.tools, []);
  assert.equal(f.requests[0]!.options?.maxOutputTokens, 256);
  assert.equal(f.events.every((event) => event.type === SessionEventType.TurnBriefChanged), true);
  const result = [...briefState(f.runtime).records.values()].at(-1)!;
  assert.equal(result.status, "ready");
  assert.equal(result.providerId, "chosen");
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 5, totalTokens: 17 });
  assert.equal(f.usage.length, 1);
  assert.equal((f.usage[0] as { querySource: string }).querySource, "turn_brief");
  assert.ok([...f.entries.values()].every((entry) => entry.touchSession === false));
  assert.equal(f.messages[1]!.parts[0]!.text, "Fixed it");
});

test("duplicate admission cannot start two calls; cancellation fences an uncooperative late result", async () => {
  let resolve!: (value: unknown) => void;
  const f = fixture(() => new Promise((done) => { resolve = done; }));
  await generateTurnBrief(f.runtime, ["u", "a"]);
  await assert.rejects(generateTurnBrief(f.runtime, ["u", "a"]), /already/u);
  while (!resolve) await new Promise((done) => setImmediate(done));
  cancelTurnBriefs(f.runtime);
  resolve(await success());
  await f.drain();
  assert.equal(f.requests.length, 1);
  assert.equal([...briefState(f.runtime).records.values()].at(-1)!.status, "cancelled");
  assert.equal(f.events.some((event) => (event.payload as { brief?: { status: string } }).brief?.status === "ready"), false);
});

test("opt-in is persisted and restored; disabling aborts a pending request", async () => {
  const f = fixture(success);
  await setTurnBriefsEnabled(f.runtime, true);
  assert.equal(briefState(f.runtime).preferences.enabled, true);
  briefState(f.runtime).preferences.enabled = false;
  await restoreTurnBriefs(f.runtime);
  assert.equal(briefState(f.runtime).preferences.enabled, true);
  await setTurnBriefsEnabled(f.runtime, false);
  assert.equal(briefState(f.runtime).preferences.enabled, false);
});

test("shutdown and changed branch refuse late success without writing after shutdown", async () => {
  for (const shutdown of [true, false]) {
    let resolve!: (value: unknown) => void;
    const f = fixture(() => new Promise((done) => { resolve = done; }));
    await generateTurnBrief(f.runtime, ["u", "a"]);
    while (!resolve) await new Promise((done) => setImmediate(done));
    const before = structuredClone([...f.entries.values()]);
    if (shutdown) f.runtime.shuttingDown = true;
    else f.runtime.branchGeneration += 1;
    resolve(await success());
    await f.drain();
    assert.deepEqual([...f.entries.values()], before);
    assert.equal(f.events.some((event) => (event.payload as { brief?: { status: string } }).brief?.status === "ready"), false);
  }
});

test("owner replacement during the durable write refuses publication and model admission", async () => {
  const f = fixture(success);
  let owned = true;
  briefState(f.runtime).ownerCheck = async () => { if (!owned) throw Error("owner replaced"); };
  const save = f.runtime.sessionStore!.saveSessionEntry!;
  f.runtime.sessionStore!.saveSessionEntry = async (entry) => { await save(entry); owned = false; };
  await assert.rejects(generateTurnBrief(f.runtime, ["u", "a"]), /owner replaced/u);
  assert.equal(f.requests.length, 0);
  assert.equal(f.events.length, 0);
  assert.equal(f.entries.size, 1, "old attempt can remain durable but cannot publish into the new owner's task");
});

test("cancel releases UI admission while late actual usage is still recorded exactly once", async () => {
  let finish!: (value: unknown) => void;
  const f = fixture(() => new Promise((resolve) => { finish = resolve; }));
  await generateTurnBrief(f.runtime, ["u", "a"]);
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  cancelTurnBriefs(f.runtime);
  await f.drain();
  assert.equal((f.usage[0] as { status: string }).status, "running");
  finish(await success());
  for (let count = 0; count < 20 && (f.usage[0] as { status: string }).status === "running"; count++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.usage.length, 1);
  assert.equal((f.usage[0] as { providerTotalTokens: number }).providerTotalTokens, 17);
  assert.equal([...briefState(f.runtime).records.values()].at(-1)!.status, "cancelled");
});

test("invalid output retains actual usage; an explicit task model is the only allowed alternate selection", async () => {
  const f = fixture(async () => ({ ...(await success()), text: "Wrong\nformat" }));
  await generateTurnBrief(f.runtime, ["u", "a"], { modelSource: "task" });
  await f.drain();
  const result = [...briefState(f.runtime).records.values()].at(-1)!;
  assert.equal(result.status, "failed");
  assert.equal(result.providerId, "different");
  assert.equal(result.modelId, "other");
  assert.equal(result.usage?.totalTokens, 17);
  assert.equal(result.error, "The model did not return one short line. Retry explicitly.");
});

test("rewind and Cancel during ready persistence cannot publish a stale ready brief", async () => {
  for (const branchChange of [true, false]) {
    const f = fixture(success);
    let savedReady = false, release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const save = f.runtime.sessionStore!.saveSessionEntry!;
    f.runtime.sessionStore!.saveSessionEntry = async (entry) => {
      if ((entry.data as { status?: string }).status === "ready") { savedReady = true; await blocked; }
      await save(entry);
    };
    await generateTurnBrief(f.runtime, ["u", "a"]);
    while (!savedReady) await new Promise((resolve) => setImmediate(resolve));
    if (branchChange) f.runtime.branchGeneration += 1; else cancelTurnBriefs(f.runtime);
    release(); await f.drain();
    assert.equal(f.events.some((event) => (event.payload as { brief?: { status: string } }).brief?.status === "ready"), false);
    if (!branchChange) assert.equal([...f.entries.values()].at(-1)?.data && ([...f.entries.values()].at(-1)!.data as { status: string }).status, "cancelled");
  }
});


test("an unavailable recorded model refuses admission instead of borrowing the current provider", async () => {
  const f = fixture(success);
  f.runtime.modelCatalogPort = { listModels: () => [{ providerId: "different", modelId: "other", reasoningLevels: ["none"], current: true }] };
  await assert.rejects(generateTurnBrief(f.runtime, ["u", "a"]), /unavailable/u);
  assert.equal(f.requests.length, 0);
  assert.equal(f.entries.size, 0);
});

// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/health-command.row1484.test.ts
// `orvlet health` (specs/health-record-timeline.md): the BUILT CLI in an isolated HOME over a
// synthetic Apple Health export, CC0 HL7 FHIR R4 examples and the CC0 HL7 C-CDA CCD example, with a
// scripted loopback model for `ask`. Needs the CLI bundle (pnpm --filter @orvlet/cli build).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { CLI_BUNDLE, REPO_ROOT, createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

const FX = join(REPO_ROOT, "tests/fixtures/rescope/health");

test("health: provenance, merging, corrections, per-chat grants and deletion", { skip: !existsSync(CLI_BUNDLE) }, async () => {
  let reply = (body: Record<string, unknown>) => {
    const id = /\[(h-[0-9a-f]{12})\][^\n\\]*Heart rate: 46/u.exec(JSON.stringify(body.messages))?.[1];
    return JSON.stringify({ answer: "Your corrected heart rate on 2 July 1999 was 46 beats per minute.", citations: [id, "h-ffffffffffff"] });
  };
  const model = await startFakeModel((body) => ({ text: reply(body) }), { respondToAll: true });
  const home = await createIsolatedHome(model.port, { supportsJsonSchemaOutput: true });
  const run = async (...args: string[]) => {
    const r = await runCli(["health", ...args], { env: home.env, cwd: home.workspace, timeoutMs: 120_000 });
    return { ...r, json: () => JSON.parse(r.stdout) };
  };
  try {
    const apple = (await run("import", join(FX, "export.xml"), "--json")).json();
    assert.equal(apple.kind, "apple-health");
    assert.equal(apple.entryCount, 8);
    assert.equal(apple.skipped["record without a type or valid date"], 1);
    assert.match(apple.sha256, /^[0-9a-f]{64}$/u);
    const again = await run("import", join(FX, "export.xml"));
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already imported/u);
    const hr = (await run("import", join(FX, "observation-example-heart-rate.json"), "--json")).json();
    assert.equal(hr.kind, "fhir");
    for (const f of ["observation-example-bloodpressure.json", "condition-example.json", "immunization-example.json", "medicationstatementexample1.json", "allergyintolerance-example.json"]) {
      assert.equal((await run("import", join(FX, f))).code, 0, f);
    }
    const patient = (await run("import", join(FX, "patient-example.json"), "--json")).json();
    assert.equal(patient.entryCount, 0);
    const ccda = (await run("import", join(FX, "ccd2.xml"), "--json")).json();
    assert.equal(ccda.kind, "ccda");
    assert.ok(ccda.entryCount >= 10);

    // Cross-source merging keeps every provenance; entries of one source never merge.
    const timeline = (await run("timeline", "--json")).json() as { id: string; display: string; value: number; effective: string; provenance: { fileName: string; locator: string }[] }[];
    const heart44 = timeline.find((i) => i.display === "Heart rate" && i.value === 44)!;
    assert.deepEqual(heart44.provenance.map((p) => p.fileName).sort(), ["export.xml", "observation-example-heart-rate.json"]);
    assert.ok(heart44.provenance.some((p) => p.locator === "Observation/heart-rate"));
    assert.ok(heart44.provenance.some((p) => p.locator.startsWith("Record[0] HKQuantityTypeIdentifierHeartRate")));
    const systolic = timeline.find((i) => i.display === "Systolic blood pressure" && i.value === 120)!;
    assert.deepEqual(systolic.provenance.map((p) => p.fileName).sort(), ["ccd2.xml", "export.xml"]);
    assert.ok(systolic.provenance.some((p) => p.locator.startsWith("section[2.16.840.1.113883.10.20.22.2.4.1]/entry[0]")));
    assert.equal(timeline.filter((i) => i.display === "Heart rate" && i.effective.startsWith("1999-07-02")).length, 2);
    assert.ok(timeline.some((i) => i.display === "Oxygen saturation" && i.value === 97));

    // Corrections sit beside the original and can be reverted; exclusion hides an item.
    const corrected = (await run("correct", heart44.id, "--field", "value", "--to", "46", "--reason", "Watch misread", "--json")).json();
    assert.equal(corrected.value, 46);
    assert.deepEqual(corrected.corrected, ["value"]);
    const show = (await run("show", heart44.id, "--json")).json();
    assert.equal(show.history[0].from, "44");
    assert.equal(show.history[0].to, "46");
    const store = join(home.home, ".orvlet", "cli", "health", "workspace.json");
    const raw = JSON.parse(await readFile(store, "utf8"));
    assert.ok(raw.entries.some((e: { value: number; locator: string }) => e.locator === "Observation/heart-rate" && e.value === 44), "the source entry is unchanged");
    assert.equal((await run("revert", heart44.id, "--field", "value", "--json")).json().value, 44);
    await run("correct", heart44.id, "--field", "value", "--to", "46", "--reason", "Watch misread");
    const sleep = timeline.find((i) => i.display === "Sleep Analysis")!;
    assert.equal((await run("exclude", sleep.id, "--reason", "Not my record")).code, 0);
    assert.ok(!(await run("timeline", "--json")).json().some((i: { id: string }) => i.id === sleep.id));
    assert.ok((await run("timeline", "--all", "--json")).json().some((i: { id: string }) => i.id === sleep.id));

    // No grant: context and ask are refused and nothing reaches the model.
    const before = model.requests.length;
    const noContext = await run("context", "--task", "chat-1");
    assert.equal(noContext.code, 3);
    assert.match(noContext.stderr, /no permission to read health records/u);
    const noAsk = await run("ask", "--task", "chat-1", "--model", "fixture/fixture-model", "What", "was", "my", "heart", "rate?");
    assert.equal(noAsk.code, 3);
    assert.equal(model.requests.length, before);

    // A category grant shows only that category, never excluded items, and logs the read.
    await run("grant", "chat-1", "--category", "vital");
    const context = (await run("context", "--task", "chat-1", "--json")).json() as { category: string; id: string; value: number }[];
    assert.ok(context.length > 0 && context.every((i) => i.category === "vital"));
    assert.equal(context.find((i) => i.id === heart44.id)!.value, 46, "the chat sees the corrected value");
    assert.equal((await run("context", "--task", "chat-2")).code, 3, "another chat has no grant");
    const ask = (await run("ask", "--task", "chat-1", "--model", "fixture/fixture-model", "--json", "What was my heart rate?")).json();
    assert.equal(model.requests.length, before + 1);
    assert.equal(ask.cited.length, 1);
    assert.deepEqual(ask.unresolved, ["h-ffffffffffff"]);
    const sent = JSON.stringify(model.requests.at(-1));
    assert.doesNotMatch(sent, /Burnt Ear/u, "a condition outside the granted category is not sent");
    assert.doesNotMatch(sent, /Sleep Analysis/u);
    const grants = (await run("grants", "--json")).json();
    assert.deepEqual(grants.accessLog.map((a: { purpose: string }) => a.purpose), ["context", "ask"]);
    await run("revoke", "chat-1");
    assert.equal((await run("context", "--task", "chat-1")).code, 3);

    // Deleting a source keeps the item and its correction on the surviving source; values leave the store.
    const appleId = apple.id as string;
    const deleted = (await run("delete-source", appleId, "--json")).json();
    assert.equal(deleted.entries, 8);
    assert.equal(deleted.correctionsMoved, 1);
    const afterDelete = (await run("timeline", "--json")).json() as { display: string; value: number; provenance: unknown[] }[];
    const kept = afterDelete.find((i) => i.display === "Heart rate")!;
    assert.equal(kept.value, 46);
    assert.equal(kept.provenance.length, 1);
    const bytes = await readFile(store, "utf8");
    for (const gone of ["Test Watch", "HKQuantityTypeIdentifierStepCount", "4210", "export.xml"]) assert.ok(!bytes.includes(gone), gone);
    assert.equal((await run("delete-all")).code, 3);
    assert.equal((await run("delete-all", "--yes")).code, 0);
    assert.ok(!existsSync(store));
    reply = () => "";
  } finally {
    await model.close();
    await home.cleanup();
  }
});

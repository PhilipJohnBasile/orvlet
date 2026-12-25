// Row 2742 (specs/model-studio-verified-data-row2742.md): the gate, scoring, grounding rows and the builder with a fake writer model.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gateProblem, groundingChatRow, verifiedDataRequestSchemas, verifyCandidate } from "../packages/shared/src/train-and-export/index.ts";
import { VerifiedDataBuilder } from "../packages/desktop/src/main/training/studioVerifiedDataRow2742.ts";

const schema = verifiedDataRequestSchemas[0];

test("the gate requires every condition and the score is overlap with the reference", () => {
  assert.equal(gateProblem("", {}), "empty answer");
  assert.match(gateProblem("one two three", { maxWords: 2 })!, /longer than 2/u);
  assert.match(gateProblem("hello", { mustMatch: "world" })!, /does not match/u);
  assert.match(gateProblem("a secret", { forbid: "secret" })!, /forbidden/u);
  assert.equal(gateProblem("Hello World", { mustMatch: "world", forbid: "bad", maxWords: 5 }), undefined);
  assert.deepEqual(verifyCandidate("bad", "good", { mustMatch: "good" }), { passesGate: false, score: 0 });
  assert.equal(verifyCandidate("the codeword is amber", "the codeword is amber", {}).score, 1);
  assert.equal(schema.safeParse({ op: "buildVerifiedData", model: "m", briefsPath: "/b.jsonl", name: "x", gate: { mustMatch: "(" } }).success, false);
});

test("grounding rows ask for the supported option among three", () => {
  const row = groundingChatRow({ question: "Where is the note?", gold: "In the drawer", distractors: ["On the roof", "In the sea"] }, 1);
  assert.equal(row.messages[1]!.content, "In the drawer");
  assert.match(row.messages[0]!.content, /A\. .*\nB\. .*\nC\. /u);
  assert.ok(row.messages[0]!.content.includes("In the drawer") && row.messages[0]!.content.includes("On the roof"));
});

test("the builder keeps the best gated answer, drops briefs with no survivor and writes train.jsonl", async () => {
  const dir = await mkdtemp(join(tmpdir(), "verified-"));
  try {
    await writeFile(join(dir, "briefs.jsonl"), [{ brief: "say amber", reference: "the codeword is amber" }, { brief: "say nothing useful" }].map((r) => JSON.stringify(r)).join("\n"));
    await writeFile(join(dir, "facts.jsonl"), ["a", "b", "c"].map((x) => JSON.stringify({ question: `q${x}`, gold: `fact ${x}` })).join("\n"));
    let n = 0;
    const generator = { async generate(r: { prompt: string }) { n += 1; return { modelId: "m", text: r.prompt === "say amber" ? ["nope", "the codeword is amber", "codeword amber"][n % 3]! : "no luck" }; } };
    const builder = new VerifiedDataBuilder(join(dir, "v.json"), join(dir, "out"), generator as never, () => 5);
    const record = await builder.build(schema.parse({ op: "buildVerifiedData", model: "m", briefsPath: join(dir, "briefs.jsonl"), groundingPath: join(dir, "facts.jsonl"), name: "vd", samples: 3, gate: { mustMatch: "amber" } }), "m", new AbortController().signal);
    assert.equal(record.kept, 1);
    assert.equal(record.dropped.length, 1);
    assert.equal(record.groundingPairs, 3);
    assert.equal(record.candidates, 6);
    const train = (await readFile(join(dir, "out", "vd", "train.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(train.length, 4);
    assert.equal(train[0].messages[1].content, "the codeword is amber");
    assert.equal((await builder.list()).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

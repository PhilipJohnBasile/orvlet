// Run with: pnpm exec tsx --test packages/shared/test/research-coding.row1522.test.ts
// Structured qualitative research coding and dataset reconciliation
// (specs/qualitative-research-coding.md): project/label schemas and refusals, the prompt and output
// contract, reply parsing, human-label agreement (kappa, calibration, unknown labels), duplicate
// proposals (exact, normalized, near), join review (ambiguous, unmatched, column types) and the
// delimited decoder. Pure: no I/O, no model.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ABSTAIN_VALUE,
  canonicalJson,
  codingOutputContract,
  codingRequestMessages,
  entryIsUncertain,
  modalityOf,
  parseCodingReply,
  researchCodingEntrySchema,
  researchCodingJournalEntrySchema,
  researchCodingProjectSchema,
} from "../src/research-coding.ts";
import { cohensKappa, compareCodingLabels } from "../src/research-coding-agreement.ts";
import {
  analyzeReconcile,
  applyNormalize,
  columnType,
  decodeDelimited,
  trigramSimilarity,
} from "../src/research-reconcile.ts";

const codes = [
  { id: "tone", label: "Tone", description: "The tone of the item.", values: ["warm", "cold"] },
  { id: "topic", label: "Topic", description: "The topic of the item.", values: ["cats", "dogs"] },
];

const project = {
  name: "study",
  corpus: {
    license: { name: "CC0 test corpus", note: "Synthetic." },
    items: [{ id: "a", text: "hello" }],
  },
  rubric: { instructions: "Code each item.", codes },
  model: { id: "fixture/fixture-model" },
};

test("project schema refuses a missing licence, duplicate ids and text+image together", () => {
  assert.equal(researchCodingProjectSchema.safeParse(project).success, true);
  const noLicence = structuredClone(project) as Record<string, unknown>;
  delete (noLicence.corpus as Record<string, unknown>).license;
  assert.equal(researchCodingProjectSchema.safeParse(noLicence).success, false);
  const dupes = structuredClone(project);
  dupes.corpus.items.push({ id: "a", text: "again" });
  assert.equal(researchCodingProjectSchema.safeParse(dupes).success, false);
  const both = structuredClone(project);
  both.corpus.items = [{ id: "a", text: "x", image: "pic.png" }];
  assert.equal(researchCodingProjectSchema.safeParse(both).success, false);
  const badValues = structuredClone(project);
  badValues.rubric.codes[0].values = ["warm", "warm"];
  assert.equal(researchCodingProjectSchema.safeParse(badValues).success, false);
  const abstain = structuredClone(project);
  abstain.rubric.codes[0].values = ["warm", "abstain"];
  assert.equal(researchCodingProjectSchema.safeParse(abstain).success, false);
});

test("prompt carries the rubric and one item; the contract names every code", () => {
  const contract = codingOutputContract(codes);
  assert.match(contract.contractText, /"tone"/u);
  assert.match(contract.contractText, /"topic"/u);
  const messages = codingRequestMessages({
    project: { rubric: project.rubric },
    item: { id: "a", text: "hello cats" },
    modality: "text",
    contractText: contract.contractText,
  });
  assert.match(messages.system, /Code each item/u);
  assert.match(messages.system, /Allowed values/u);
  assert.equal(messages.user.length, 1);
  const observation = codingRequestMessages({
    project: { rubric: project.rubric },
    item: { id: "p", image: "pic.png", observation: "A cat sits." },
    modality: "observation",
    contractText: contract.contractText,
  });
  assert.match(String((observation.user[0] as { text: string }).text), /A cat sits/u);
  assert.equal(modalityOf({ id: "a", text: "x" }, "vision"), "text");
  assert.equal(modalityOf({ id: "p", image: "pic.png" }, "vision"), "image");
  assert.equal(modalityOf({ id: "p", image: "pic.png" }, "observations"), "observation");
});

test("reply parsing accepts fenced JSON with abstain and refuses bad values", () => {
  const good = parseCodingReply(
    '```json\n{"codes": {"tone": {"value": "warm", "confidence": 0.9, "evidence": "hi"}, "topic": {"value": "abstain", "confidence": 0, "evidence": ""}}}\n```',
    codes,
  );
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.codes.tone?.value, "warm");
    assert.equal(entryIsUncertain(good.codes), true);
  }
  const missing = parseCodingReply('{"codes": {"tone": {"value": "warm", "confidence": 0.9, "evidence": "hi"}}}', codes);
  assert.deepEqual(missing, { ok: false, reason: "parse", detail: 'code "topic" is missing' });
  const invalid = parseCodingReply(
    '{"codes": {"tone": {"value": "lukewarm", "confidence": 0.9, "evidence": "hi"}, "topic": {"value": "cats", "confidence": 0.5, "evidence": "x"}}}',
    codes,
  );
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.reason, "invalid-value");
  assert.equal(parseCodingReply("no json here", codes).ok, false);
  assert.equal(entryIsUncertain({ tone: { value: "warm", confidence: 0.9, evidence: "x" }, topic: { value: "cats", confidence: 0.8, evidence: "y" } }), false);
  assert.equal(entryIsUncertain({ tone: { value: "warm", confidence: 0.2, evidence: "x" }, topic: { value: "cats", confidence: 0.8, evidence: "y" } }), true);
});

test("entry and journal schemas keep coded/failed outcomes consistent", () => {
  const coded = {
    id: "a",
    sourceSha256: "0".repeat(64),
    modality: "text",
    requestKey: "1".repeat(64),
    replySha256: "2".repeat(64),
    codes: { tone: { value: "warm", confidence: 0.9, evidence: "hi" } },
    uncertain: false,
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    costUsd: null,
    durationMs: 3,
    status: "coded",
  };
  assert.equal(researchCodingEntrySchema.safeParse(coded).success, true);
  assert.equal(researchCodingEntrySchema.safeParse({ ...coded, failure: { reason: "parse", detail: "x" } }).success, false);
  const journal = {
    requestKey: "1".repeat(64),
    itemId: "a",
    codingIdentitySha256: "3".repeat(64),
    entry: coded,
    recordedAt: "2026-10-12T00:00:00Z",
  };
  assert.equal(researchCodingJournalEntrySchema.safeParse(journal).success, true);
  assert.equal(ABSTAIN_VALUE, "abstain");
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
});

test("agreement compares labels, computes kappa and keeps unknown labels", () => {
  const items = [
    { id: "a", status: "coded", codes: { tone: { value: "warm", confidence: 0.9, evidence: "x" } } },
    { id: "b", status: "coded", codes: { tone: { value: "cold", confidence: 0.4, evidence: "y" } } },
    { id: "c", status: "failed", codes: null },
  ] as unknown as Parameters<typeof compareCodingLabels>[0]["items"];
  const labels = [
    { item: "a", code: "tone", value: "warm", rater: "r1" },
    { item: "b", code: "tone", value: "warm", rater: "r1" },
    { item: "c", code: "tone", value: "cold", rater: "r2" },
    { item: "zzz", code: "tone", value: "warm", rater: "r1" },
    { item: "a", code: "nope", value: "warm", rater: "r1" },
  ];
  const agreement = compareCodingLabels({ labels, items, codes: [{ id: "tone" }] });
  assert.equal(agreement.labels, 5);
  assert.deepEqual(agreement.raters, ["r1", "r2"]);
  const tone = agreement.codes[0]!;
  assert.equal(tone.labelled, 3);
  assert.equal(tone.compared, 2);
  assert.equal(tone.agreed, 1);
  assert.equal(tone.agreement, 0.5);
  assert.deepEqual(tone.confusion, { warm: { warm: 1, cold: 1 } });
  assert.equal(tone.uncompared.length, 1);
  assert.equal(tone.uncompared[0]?.reason, "item-failed");
  assert.equal(agreement.unknown.length, 2);
  assert.equal(agreement.calibration.high.compared, 1);
  assert.equal(agreement.calibration.below.compared, 1);
  assert.equal(agreement.comparisons.length, 2);
});

test("kappa is null when undefined and 1 on perfect agreement", () => {
  assert.equal(cohensKappa([]), null);
  assert.equal(cohensKappa([{ label: "a", coded: "a" }]), null);
  assert.equal(cohensKappa([{ label: "a", coded: "a" }, { label: "b", coded: "b" }]), 1);
  const partial = cohensKappa([
    { label: "a", coded: "a" },
    { label: "a", coded: "b" },
    { label: "b", coded: "a" },
    { label: "b", coded: "b" },
  ]);
  assert.ok(partial !== null && Math.abs(partial - 0) < 1e-9);
});

test("dedupe proposes exact, normalized and near groups with review flags", () => {
  const datasets = [
    {
      id: "people",
      columns: ["name", "mail"],
      rows: [
        { name: "Ann Lee", mail: "ann@example.com" },
        { name: "Ann Lee", mail: "ann@example.com" },
        { name: " ann  lee ", mail: "ANN@example.com" },
        { name: "Jon Smith", mail: "jon.smith@example.com" },
        { name: "Jon Smyth", mail: "jon.smyth@example.com" },
      ],
    },
  ];
  const analysis = analyzeReconcile({
    datasets,
    input: {
      dedupe: [
        { dataset: "people", keys: ["name", "mail"], normalize: ["trim", "lowercase", "collapseWhitespace"] },
        { dataset: "people", keys: ["mail"], near: { column: "name", minSimilarity: 0.5 } },
      ],
      joins: [],
    },
  });
  const kinds = analysis.dedupe[0]!.groups.map((group) => group.kind);
  assert.ok(kinds.includes("exact"), JSON.stringify(kinds));
  assert.ok(kinds.includes("normalized"), JSON.stringify(kinds));
  const exact = analysis.dedupe[0]!.groups.find((group) => group.kind === "exact")!;
  assert.equal(exact.review, false);
  const normalized = analysis.dedupe[0]!.groups.find((group) => group.kind === "normalized")!;
  assert.equal(normalized.review, true);
  assert.match(normalized.evidence, /normalization/u);
  const near = analysis.dedupe[1]!.groups.filter((group) => group.kind === "near");
  assert.ok(near.length > 0, "Jon Smith ≈ Jon Smyth is proposed");
  assert.equal(near[0]!.review, true);
  assert.ok(trigramSimilarity("Jon Smith", "Jon Smyth") >= 0.5);
  assert.equal(trigramSimilarity("same", "same"), 1);
  assert.deepEqual(applyNormalize("  Hi,  YOU! ", ["trim", "lowercase", "collapseWhitespace", "stripPunctuation"]), "hi you");
  assert.equal(applyNormalize("(555) 123-4567", ["digitsOnly"]), "5551234567");
});

test("joins report matched, ambiguous, unmatched and mismatched columns", () => {
  const datasets = [
    { id: "left", columns: ["id", "Age"], rows: [{ id: "1", Age: "30" }, { id: "2", Age: "40" }, { id: "3", Age: "x" }] },
    { id: "right", columns: ["ID", "age"], rows: [{ ID: "1", age: "30" }, { ID: "1", age: "31" }, { ID: "9", age: "50" }] },
  ];
  const analysis = analyzeReconcile({
    datasets,
    input: { dedupe: [], joins: [{ id: "j", left: { dataset: "left", column: "id" }, right: { dataset: "right", column: "ID" } }] },
  });
  const join = analysis.joins[0]!;
  assert.equal(join.matched.length, 2);
  assert.ok(join.ambiguous.some((entry) => entry.side === "left" && entry.row === 1 && entry.matches.length === 2));
  assert.deepEqual(join.unmatchedLeft, [2, 3]);
  assert.deepEqual(join.unmatchedRight, [3]);
  assert.deepEqual(join.columns.shared, []);
  const mapped = join.columns.mapped.find((entry) => entry.left === "Age")!;
  assert.equal(mapped.right, "age");
  assert.equal(mapped.sameName, false);
  assert.equal(mapped.typeMismatch, true);
  assert.equal(columnType(["1", "2.5", ""]), "number");
  assert.equal(columnType(["a", ""]), "text");
  assert.equal(columnType(["", " "]), "empty");
  assert.equal(columnType(["1", "x"]), "mixed");
});

test("delimited decoder handles quotes, CRLF, BOM and refuses bad headers", () => {
  const csv = decodeDelimited({ text: 'a,b\r\n"x, y",2\r\n', format: "csv" });
  assert.deepEqual(csv.columns, ["a", "b"]);
  assert.deepEqual(csv.rows, [{ a: "x, y", b: "2" }]);
  assert.deepEqual(csv.errors, []);
  const bom = decodeDelimited({ text: "﻿a\tb\n1\t2\n", format: "tsv" });
  assert.deepEqual(bom.columns, ["a", "b"]);
  const dupe = decodeDelimited({ text: "a,a\n1,2\n", format: "csv" });
  assert.equal(dupe.errors.length, 1);
  assert.equal(dupe.rows.length, 0);
  const unclosed = decodeDelimited({ text: 'a\n"x\n', format: "csv" });
  assert.equal(unclosed.errors.length, 1);
  const json = decodeDelimited({ text: '[{"a":1,"b":"x"},{"a":2}]', format: "json" });
  assert.deepEqual(json.columns, ["a", "b"]);
  assert.equal(json.rows.length, 2);
  const lines = decodeDelimited({ text: '{"a":"1"}\nnot json\n{"a":"2"}\n', format: "jsonl" });
  assert.equal(lines.rows.length, 2);
  assert.equal(lines.errors.length, 1);
});

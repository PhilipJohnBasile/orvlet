// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/cards-command.row1956.test.ts
// `orvlet cards schema|guidance` (specs/headless-cli.md, "`orvlet cards`"): the printed schema is
// the production AnswerCard tool schema, the guidance is the exact Full/Compact prompt text, and
// an example record from the guidance is accepted by the production input adapter.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  ANSWER_CARD_TOOL_DESCRIPTION,
  ANSWER_CARD_TOOL_INPUT_SCHEMA,
  ANSWER_CARD_TOOL_NAME,
  answerCardFromToolInput,
  answerCardSource,
} from "@orvlet/shared/answer-card-tool";
import {
  COMPACT_INTERACTIVE_ANSWERS_TEXT,
  INTERACTIVE_ANSWERS_TEXT,
} from "@orvlet/shared/prompt-templates";
import { runCardsCommand } from "../src/cards-command.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";

function run(...argv: string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
  const code = runCardsCommand({ argv, stdout, stderr, version: "test-version" });
  return { code, stdout: out, stderr: err };
}

test("cards is a light command (no runtime is loaded)", () => {
  assert.equal(isLightCommandInvocation(["cards", "schema"]), true);
  assert.equal(isLightCommandInvocation(["cards"]), true);
});

test("schema prints the versioned production AnswerCard schema", () => {
  const { code, stdout, stderr } = run("schema");
  assert.equal(code, 0);
  assert.equal(stderr, "");
  const doc = JSON.parse(stdout) as Record<string, unknown>;
  assert.equal(doc.kind, "orvlet-answer-card-schema");
  assert.equal(doc.schemaVersion, 1);
  assert.equal(doc.orvletVersion, "test-version");
  const tool = doc.tool as Record<string, unknown>;
  assert.equal(tool.name, ANSWER_CARD_TOOL_NAME);
  assert.equal(tool.description, ANSWER_CARD_TOOL_DESCRIPTION);
  // The printed input schema is byte-identical to the production one (round-tripped).
  assert.deepEqual(tool.inputSchema, JSON.parse(JSON.stringify(ANSWER_CARD_TOOL_INPUT_SCHEMA)));
  assert.ok((tool.cardTypes as string[]).includes("whatif"));
});

test("an example record from the printed contract passes the production adapter", () => {
  // The what-if example the Compact guidance teaches, as an AnswerCard tool input.
  const card = {
    id: "grow",
    type: "whatif",
    title: "Savings",
    inputs: [{ id: "rate", kind: "range", label: "Return %", value: 5, min: 0, max: 12 }],
    steps: 10,
    state: [{ id: "b", label: "Balance", initial: 1000, next: ["mul", "b", ["add", 1, ["div", "rate", 100]]] }],
    x: { label: "Year" },
    series: [{ label: "Balance", expression: "b" }],
    outputs: [{ label: "Final", expression: "b" }],
  };
  const accepted = answerCardFromToolInput({ card });
  assert.deepEqual(accepted, card);
  // Its orvlet-ui source is one JSON line that parses back to the same record.
  assert.deepEqual(JSON.parse(answerCardSource(accepted as Record<string, unknown>)), card);
  // And an unoffered type is refused, so the adapter is really checking.
  assert.equal(answerCardFromToolInput({ card: { type: "quiz" } }), null);
});

test("guidance prints the exact Full and Compact texts", () => {
  const full = run("guidance");
  assert.equal(full.code, 0);
  assert.equal(full.stdout, `${INTERACTIVE_ANSWERS_TEXT}\n`);
  assert.match(full.stdout, /orvlet-ui/);
  const compact = run("guidance", "--profile", "compact");
  assert.equal(compact.code, 0);
  assert.equal(compact.stdout, `${COMPACT_INTERACTIVE_ANSWERS_TEXT}\n`);
  assert.notEqual(full.stdout, compact.stdout);
});

test("usage paths: help exits 0, errors exit 1 with usage on stderr", () => {
  const help = run("--help");
  assert.equal(help.code, 0);
  assert.match(help.stdout, /orvlet cards schema/);
  for (const argv of [[], ["bogus"], ["guidance", "--profile", "mini"], ["schema", "extra"]]) {
    const result = run(...argv);
    assert.equal(result.code, 1, argv.join(" "));
    assert.match(result.stderr, /Usage:/);
  }
});

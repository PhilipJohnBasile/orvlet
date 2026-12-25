// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/answer-card-tool-cards.test.ts
// AnswerCard with composable tool cards (specs/answer-tools.md): accepted cards are shown, invalid ones
// are refused with the renderer parser's field paths so the model can correct them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ANSWER_CARD_TOOL_DESCRIPTION, ANSWER_CARD_TOOL_INPUT_SCHEMA } from "@orvlet/shared/answer-card-tool";
import { answerCardToolEntry } from "../src/tool/handlers/answer-card.ts";

const cards = readFileSync(new URL("../../../../../tests/fixtures/answer-tools.jsonl", import.meta.url), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Record<string, unknown>);

const call = (card: unknown) => answerCardToolEntry.handler({ card }, { workspaceRoot: undefined } as never) as Promise<unknown>;

test("every known-good tool card is shown", async () => {
  for (const card of cards) assert.deepEqual(await call(card), { status: "shown", type: "tool", id: card.id });
});

test("an invalid tool card is refused with its field path and the parser's message", async () => {
  const [shopping] = cards;
  const unknownKind = { ...shopping, root: { kind: "map", children: [] } };
  await assert.rejects(call(unknownKind), /The tool card was not shown: root\.kind: unknown component "map"; use one of stack, row/u);
  const unknownFunction = { ...shopping, root: { kind: "text", text: ["eval", "1+1"] } };
  await assert.rejects(call(unknownFunction), /root\.text: unknown function "eval"/u);
  const wrongBind = { ...shopping, root: { kind: "toggle", label: "Done", bind: "items" } };
  await assert.rejects(call(wrongBind), /root\.bind: toggle binds a boolean variable, but items is list/u);
});

test("the tool type is offered with its recursive definitions and a short guide", () => {
  // The Full schema is flattened (specs/provider-neutral-models.md, "Prompt size"): one recursive
  // expression definition serves every slot, beside the flattened component and action definitions.
  const defs = (ANSWER_CARD_TOOL_INPUT_SCHEMA as unknown as { $defs: Record<string, unknown> }).$defs;
  assert.ok(defs.toolComponent && defs.toolExpression && defs.toolAction && defs.field && defs.output);
  assert.match(ANSWER_CARD_TOOL_DESCRIPTION, /A tool card builds a small working tool/u);
});
